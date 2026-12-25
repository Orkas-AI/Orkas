import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vm from 'node:vm';

import { describe, expect, it, vi } from 'vitest';

const rendererRoot = path.resolve(__dirname, '../../src/renderer');
const webAssistSource = fs.readFileSync(path.join(rendererRoot, 'modules/web-assist.js'), 'utf8');
const connectorsSource = fs.readFileSync(path.join(rendererRoot, 'modules/connectors.js'), 'utf8');
const indexSource = fs.readFileSync(path.join(rendererRoot, 'index.html'), 'utf8');
const styleSource = fs.readFileSync(path.join(rendererRoot, 'style.css'), 'utf8');
const preloadSource = fs.readFileSync(path.resolve(__dirname, '../../src/main/preload.js'), 'utf8');

function visibilityLayers(context: any) {
  context.host ||= { hidden: false };
  context.window ||= {};
  context.window.OverlayManager = {
    setBrowserTarget: vi.fn(),
    isBrowserOccluded: () => context.occluded === true,
  };
}

describe('Web Assist renderer wiring', () => {
  it.each(['initial read', 'load more', 'delete'])('recovers from a browser history %s failure', async operation => {
    const settings = fs.readFileSync(path.join(rendererRoot, 'modules/settings.js'), 'utf8');
    function element() {
      const handlers = new Map<string, (event?: unknown) => void | Promise<void>>();
      const attributes = new Map<string, string>();
      return {
        dataset: {}, hidden: true, textContent: '', value: '', focus() {},
        addEventListener: (name: string, handler: (event?: unknown) => void | Promise<void>) => handlers.set(name, handler),
        setAttribute: (name: string, value: string) => attributes.set(name, value),
        getAttribute: (name: string) => attributes.get(name),
        removeAttribute: (name: string) => attributes.delete(name),
        dispatch: (name: string, event?: unknown) => handlers.get(name)?.(event),
      };
    }
    const list = {
      ...element(), innerHTML: '',
      get childElementCount() { return this.innerHTML ? 1 : 0; },
      replaceChildren() { this.innerHTML = ''; },
      insertAdjacentHTML(_position: string, html: string) { this.innerHTML += html; },
    };
    const control = element();
    const status = element();
    const error = element();
    const more = element();
    const scroll = { ...element(), querySelector: (selector: string) => selector === '[role="list"]' ? list : status };
    const controls = new Map<string, unknown>([
      ['.settings-browser-history-scroll', scroll], ['[role="alert"]', error], ['[data-act="more"]', more],
    ]);
    const overlay = { isConnected: true, querySelector: (selector: string) => controls.get(selector) || control };
    const row = { id: 'one', title: 'Example', url: 'https://example.test/', at: 1 };
    const invoke = vi.fn().mockResolvedValue({ ok: true, entries: [row] });
    const toast = vi.fn();
    const context = vm.createContext({
      window: { orkas: { invoke } }, t: (key: string) => key, escapeHtml: (value: string) => value,
      _settingsBrowserDialog: () => ({ overlay, close() {} }), _settingsBrowserTime: () => '',
      _settingsLog: { warn: vi.fn() }, uiToast: toast, applyDomI18n() {},
      document: { activeElement: control }, clearTimeout,
    });
    vm.runInContext(settings.slice(settings.indexOf('async function _settingsOpenBrowserHistory()'),
      settings.indexOf('async function _settingsOpenSitePermissions()')), context);
    if (operation === 'initial read') {
      invoke.mockRejectedValueOnce(new Error('read failed'));
      await context._settingsOpenBrowserHistory();
      expect(error.hidden).toBe(false);
      expect(more.textContent).toBe('settings.browser.history_retry');
      await more.dispatch('click');
      expect(list.innerHTML).toContain(row.title);
      expect(error.hidden).toBe(true);
      return;
    }
    if (operation === 'load more') {
      invoke.mockResolvedValueOnce({ ok: true, entries: [row], nextCursor: 50 });
      await context._settingsOpenBrowserHistory();
      invoke.mockRejectedValueOnce(new Error('page failed'));
      await more.dispatch('click');
      expect(error.hidden).toBe(false);
      expect(list.innerHTML).toContain(row.title);
      expect(more.textContent).toBe('settings.browser.history_retry');
      invoke.mockResolvedValueOnce({ ok: true, entries: [{ ...row, id: 'two', title: 'Older page' }] });
      await more.dispatch('click');
      expect(invoke).toHaveBeenLastCalledWith('webAssist.history', { query: '', limit: 50, before: 50 });
      expect(list.innerHTML).toContain(row.title);
      expect(list.innerHTML).toContain('Older page');
      expect(error.hidden).toBe(true);
      expect(more.hidden).toBe(true);
      return;
    }
    await context._settingsOpenBrowserHistory();
    expect(list.innerHTML).toContain(row.title);
    const button = { dataset: { delete: row.id }, disabled: false };
    for (const failure of ['rejection', 'negative receipt']) {
      if (failure === 'rejection') invoke.mockRejectedValueOnce(new Error('write failed'));
      else invoke.mockResolvedValueOnce({ ok: false });
      await list.dispatch('click', { target: { closest: () => button } });
      expect(toast).toHaveBeenLastCalledWith('settings.browser.clear_failed', { variant: 'error' });
      expect(list.innerHTML).toContain(row.title);
      expect(button.disabled).toBe(false);
      toast.mockClear();
    }
  });

  it.each(['another task', 'settings', 'leave and return'])('ignores a late browser reveal after navigating to %s', async destination => {
    let resolve: (value: unknown) => void = () => {};
    const invoke = vi.fn(() => new Promise(done => { resolve = done; }));
    const openAndSetTab = vi.fn(() => true);
    const renderState = vi.fn();
    const context = vm.createContext({
      activeView: 'conversation', activeCid: 'a', contextEpoch: 0,
      activeTabByCid: new Map(), revealedTasks: new Set(),
      ensureShell() {}, renderState, log: { warn: vi.fn() },
      window: { orkas: { invoke }, ConversationInfo: { openAndSetTab } },
    });
    vm.runInContext(webAssistSource.slice(webAssistSource.indexOf('  async function openForModel('),
      webAssistSource.indexOf('  function showFromMain(')), context);
    const pending = context.openForModel({ url: 'https://example.com/' });
    expect(invoke).toHaveBeenCalledWith('webAssist.open', expect.objectContaining({ conversationId: 'a' }));
    context.activeCid = destination === 'another task' ? 'b' : 'a';
    context.activeView = destination === 'settings' ? 'settings' : 'conversation';
    context.contextEpoch++;
    resolve({ ok: true, state: { conversation_id: 'a', active_tab_id: 'tab-a' } });
    expect(await pending).toBe(true);
    expect(openAndSetTab).not.toHaveBeenCalled();
    expect(renderState).not.toHaveBeenCalled();
    expect(context.activeTabByCid.get('a')).toBe('tab-a');
    expect(context.activeTabByCid.has('b')).toBe(false);
    expect(context.revealedTasks.size).toBe(0);

    context.activeView = 'conversation';
    context.activeCid = 'b';
    context.contextEpoch++;
    const current = context.openForModel({ url: 'https://example.com/current' });
    resolve({ ok: true, state: { conversation_id: 'b', active_tab_id: 'tab-b' } });
    expect(await current).toBe(true);
    expect(openAndSetTab).toHaveBeenCalledExactlyOnceWith('browser', 'b');
  });

  // 2026-11-27 (browser proposal D4): a transcript link opens in this task's
  // browser, or resolves false so the click handler uses the default browser.
  it('opens a transcript link in this task\'s browser and hands every other outcome back to the default browser', async () => {
    const invoke = vi.fn();
    const openAndSetTab = vi.fn(() => true);
    const renderState = vi.fn();
    const ensureShell = vi.fn();
    const context = vm.createContext({
      activeView: 'conversation', activeCid: 'a', contextEpoch: 0,
      activeTabByCid: new Map(), revealedTasks: new Set(),
      ensureShell, renderState, log: { warn: vi.fn() },
      window: { orkas: { invoke }, ConversationInfo: { openAndSetTab } },
    });
    vm.runInContext(webAssistSource.slice(webAssistSource.indexOf('  async function openForModel('),
      webAssistSource.indexOf('  function showFromMain(')), context);
    invoke.mockResolvedValueOnce({ ok: true, target: 'browser', state: { active_tab_id: 'tab-a' } });
    expect(await context.openChatLink(' https://example.com/docs ')).toBe(true);
    expect(invoke).toHaveBeenLastCalledWith('webAssist.openChatLink', { url: 'https://example.com/docs', conversationId: 'a' });
    expect(renderState).toHaveBeenCalledOnce();
    expect(openAndSetTab).toHaveBeenCalledExactlyOnceWith('browser', 'a');
    expect(context.activeTabByCid.get('a')).toBe('tab-a');
    // The user's setting, a refusal and a failure all hand the link back.
    for (const reply of [{ ok: true, target: 'external' }, { ok: false, code: 'invalid_conversation', error: 'Open Web Assist from a valid task.' }]) {
      invoke.mockResolvedValueOnce(reply);
      expect(await context.openChatLink('https://example.com/x')).toBe(false);
    }
    invoke.mockRejectedValueOnce(new Error('ipc unavailable'));
    expect(await context.openChatLink('https://example.com/x')).toBe(false);
    expect(ensureShell).toHaveBeenCalledOnce();
    expect(renderState).toHaveBeenCalledOnce();
    expect(openAndSetTab).toHaveBeenCalledOnce();
    // A late result after the user left still counts as opened in its task,
    // so the link is not opened twice, but it does not reveal another view.
    let resolve: (value: unknown) => void = () => {};
    invoke.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    const late = context.openChatLink('https://example.com/late');
    context.contextEpoch++;
    resolve({ ok: true, target: 'browser', state: { active_tab_id: 'tab-late' } });
    expect(await late).toBe(true);
    expect(context.activeTabByCid.get('a')).toBe('tab-late');
    expect(openAndSetTab).toHaveBeenCalledOnce();
    // Outside a task there is no task browser to open it in.
    context.activeView = 'settings';
    expect(await context.openChatLink('https://example.com/x')).toBe(false);
    expect(invoke).toHaveBeenCalledTimes(5);
  });

  // 2026-11-30: a local HTML page from its preview opens in this task's browser.
  it('opens a previewed local page in this task\'s browser and reports anything else as not opened', async () => {
    const invoke = vi.fn();
    const openAndSetTab = vi.fn(() => true);
    const renderState = vi.fn();
    const ensureShell = vi.fn();
    const warn = vi.fn();
    const context = vm.createContext({
      activeView: 'conversation', activeCid: 'a', contextEpoch: 0,
      activeTabByCid: new Map(), revealedTasks: new Set(),
      ensureShell, renderState, log: { warn },
      window: { orkas: { invoke }, ConversationInfo: { openAndSetTab } },
    });
    vm.runInContext(webAssistSource.slice(webAssistSource.indexOf('  async function openForModel('),
      webAssistSource.indexOf('  function showFromMain(')), context);
    invoke.mockResolvedValueOnce({ ok: true, tab_id: 'tab-page', state: { active_tab_id: 'tab-page' } });
    expect(await context.openLocalPage('/work/site/index.html')).toBe(true);
    expect(invoke).toHaveBeenLastCalledWith('webAssist.openLocalPage', { path: '/work/site/index.html', conversationId: 'a' });
    expect(renderState).toHaveBeenCalledOnce();
    expect(openAndSetTab).toHaveBeenCalledExactlyOnceWith('browser', 'a');
    expect(context.activeTabByCid.get('a')).toBe('tab-page');
    invoke.mockResolvedValueOnce({ ok: false, code: 'not_found', error: 'The page file was not found.' });
    expect(await context.openLocalPage('/work/site/gone.html')).toBe(false);
    invoke.mockRejectedValueOnce(new Error('ipc unavailable'));
    expect(await context.openLocalPage('/work/site/index.html')).toBe(false);
    expect(openAndSetTab).toHaveBeenCalledOnce();
    // The failure log names the outcome, never the user's file.
    expect(JSON.stringify(warn.mock.calls)).not.toContain('/work/site');
    expect(await context.openLocalPage('')).toBe(false);
    expect(await context.openLocalPage({ artifactId: '', path: '/unrelated.html' })).toBe(false);
    invoke.mockResolvedValueOnce({ ok: true, tab_id: 'tab-design', state: { active_tab_id: 'tab-design' } });
    expect(await context.openLocalPage({ artifactId: 'draft', conversationId: 'other', path: '/unrelated.html' })).toBe(true);
    expect(invoke).toHaveBeenLastCalledWith('webAssist.openLocalPage', { artifactId: 'draft', conversationId: 'a' });
    expect(context.activeTabByCid.get('a')).toBe('tab-design');
    context.activeView = 'settings';
    expect(await context.openLocalPage('/work/site/index.html')).toBe(false);
    expect(await context.openLocalPage({ artifactId: 'draft' })).toBe(false);
    expect(invoke).toHaveBeenCalledTimes(4);
  });

  function activityContext(invoke: ReturnType<typeof vi.fn>) {
    function node() {
      let text = '';
      const el: any = { children: [], listeners: {}, dataset: {}, attributes: {},
        append: (...children: any[]) => el.children.push(...children),
        appendChild: (child: any) => el.children.push(child),
        addEventListener: (event: string, fn: any) => { el.listeners[event] = fn; },
        setAttribute: (name: string, value: string) => { el.attributes[name] = String(value); },
      };
      // As in the DOM, an element's text includes its children's text.
      Object.defineProperty(el, 'textContent', {
        get: () => text || el.children.map((child: any) => child.textContent ?? '').join(''),
        set: value => { text = value; el.children.length = 0; },
      });
      return el;
    }
    const context = vm.createContext({
      activeView: 'conversation', activeCid: 'a', contextEpoch: 0, activityRequest: 0, activityRefresh: null,
      activityEl: { hidden: false }, activityListEl: node(),
      window: { orkas: { invoke } }, label: (_key: string, fallback: string) => fallback,
      openChatFileViewer: vi.fn(async () => {}), uiToast: vi.fn(),
      measureActivityGroups: vi.fn(),
      icon: (name: string) => name, document: { createElement: node }, Date, URL,
    });
    vm.runInContext(webAssistSource.slice(webAssistSource.indexOf('  function refreshActivity(event) {'),
      webAssistSource.indexOf('  function ensureMainActiveTab(')), context);
    return context;
  }

  // Records without the day headings, which the list places before each day.
  const rowsOf = (context: any) => context.activityListEl.children.filter((item: any) => item.className !== 'web-assist-trail-day');

  it('merges visits and downloads newest first, identifies their meaning, and offers no site grants', async () => {
    const invoke = vi.fn(async (method: string) => {
      if (method === 'webAssist.navigations') return { ok: true, navigations: [
        { at: 2, url: 'https://example.com/linked', from_link: true },
        { at: 5, url: 'https://example.com/<script>', from_link: false },
      ] };
      return { ok: true, downloads: [
        { at: 0, origin: 'https://a.example', filename: 'saved.csv', state: 'saved' },
        { at: 1, origin: 'https://b.example', filename: 'ask.csv', state: 'failed' },
        { at: 3, origin: 'https://b.example', filename: 'tool.exe', state: 'failed' },
        { at: 4, origin: 'https://b.example', filename: 'large.csv', state: 'failed' },
      ] };
    });
    const context = activityContext(invoke);
    await context.renderActivity();
    const rows = rowsOf(context);
    expect(rows.map((row: any) => row.children[2].textContent)).toEqual([
      'example.com/<script>', 'large.csv', 'tool.exe', 'example.com/linked', 'ask.csv', 'saved.csv',
    ]);
    expect(rows[0].children[2].innerHTML).toBeUndefined();
    expect(rows[0].children[2].children.map((part: any) => [part.className, part.textContent])).toEqual([
      ['web-assist-trail-host', 'example.com'], ['web-assist-trail-path', '/<script>'],
    ]);
    expect(rows[0].children[2].title).toBe('https://example.com/<script>');
    // One heading before the records of each day.
    const headings = context.activityListEl.children.filter((item: any) => item.className === 'web-assist-trail-day');
    expect(headings).toHaveLength(1);
    expect(context.activityListEl.children[0]).toBe(headings[0]);
    // The day label is not a record: assistive technology counts only records.
    expect(headings[0].attributes.role).toBe('none');
    expect(rows.map((row: any) => row.children[0].innerHTML)).toEqual(['globe', 'download', 'download', 'globe', 'download', 'download']);
    // Visits have no provenance label, regardless of how the URL was obtained.
    expect(rows[0].children).toHaveLength(3);
    expect(rows[3].children).toHaveLength(3);
    expect(rows[5].children[3].textContent).toBe('saved to attachments');
    expect([rows[1], rows[2], rows[4]].map((row: any) => row.children[3].textContent)).toEqual(['failed', 'failed', 'failed']);
    expect(rows[5].children[4].children.map((button: any) => button.textContent)).toEqual(['View file', 'Open in folder']);
    expect(rows.slice(0, 5).flatMap((row: any) => row.children).some((child: any) => child.className === 'web-assist-download-actions')).toBe(false);
    expect(rows.slice(0, 5).every((row: any) => row.children.length <= 4)).toBe(true);
    context.activityEl.hidden = true;
    invoke.mockClear();
    await context.renderActivity();
    expect(invoke).not.toHaveBeenCalled();
  });

  it('shows an unfinished download as loading without offering file actions', async () => {
    const invoke = vi.fn(async (method: string) => method === 'webAssist.navigations'
      ? { ok: true, navigations: [] }
      : { ok: true, downloads: [{ at: 1, filename: 'report.csv', state: 'downloading' }] });
    const context = activityContext(invoke);
    await context.renderActivity();
    const row = rowsOf(context)[0];
    expect(row.children[3].textContent).toBe('Loading…');
    expect(row.children.some((child: any) => child.className === 'web-assist-download-actions')).toBe(false);
  });

  it.each(['view', 'reveal'])('opens a saved download through %s in its own task, and suppresses duplicate clicks', async (action) => {
    let resolveFile!: (value: unknown) => void;
    const invoke = vi.fn(async (method: string) => {
      if (method === 'webAssist.navigations') return { ok: true, navigations: [] };
      if (method === 'webAssist.downloads') return { ok: true, downloads: [{ at: 1, filename: 'report (1).csv', state: 'saved' }] };
      if (method === 'attachments.absPath') return new Promise(resolve => { resolveFile = resolve; });
      return { ok: true };
    });
    const context = activityContext(invoke);
    await context.renderActivity();
    const buttons = rowsOf(context)[0].children[4].children;
    const button = buttons.find((item: any) => item.dataset.downloadAction === action);
    const pending = button.listeners.click();
    expect(buttons.every((item: any) => item.disabled)).toBe(true);
    await button.listeners.click();
    expect(invoke.mock.calls.filter(([method]) => method === 'attachments.absPath')).toHaveLength(1);
    expect(invoke).toHaveBeenCalledWith('attachments.absPath', { cid: 'a', name: 'report (1).csv' });
    resolveFile({ ok: true, path: '/task-attachments/a/report (1).csv' });
    await pending;
    if (action === 'view') {
      expect(context.openChatFileViewer).toHaveBeenCalledExactlyOnceWith('/task-attachments/a/report (1).csv', 'report (1).csv', { cid: 'a' });
      expect(invoke.mock.calls.some(([method]) => method === 'workspace.revealPath')).toBe(false);
    } else {
      expect(invoke).toHaveBeenCalledWith('workspace.revealPath', { path: '/task-attachments/a/report (1).csv', cid: 'a' });
      expect(context.openChatFileViewer).not.toHaveBeenCalled();
    }
    expect(buttons.every((item: any) => !item.disabled)).toBe(true);
    expect(context.uiToast).not.toHaveBeenCalled();
  });

  it.each(['view', 'reveal'])('does not %s a stale download after leaving and returning to the task', async (action) => {
    let resolveFile!: (value: unknown) => void;
    const invoke = vi.fn(async (method: string) => {
      if (method === 'webAssist.navigations') return { ok: true, navigations: [] };
      if (method === 'webAssist.downloads') return { ok: true, downloads: [{ at: 1, filename: 'report.csv', state: 'saved' }] };
      return new Promise(resolve => { resolveFile = resolve; });
    });
    const context = activityContext(invoke);
    await context.renderActivity();
    const button = rowsOf(context)[0].children[4].children.find((item: any) => item.dataset.downloadAction === action);
    const pending = button.listeners.click();
    context.contextEpoch += 2;
    resolveFile({ ok: true, path: '/task-attachments/a/report.csv' });
    await pending;
    expect(context.openChatFileViewer).not.toHaveBeenCalled();
    expect(invoke.mock.calls.some(([method]) => method === 'workspace.revealPath')).toBe(false);
    expect(context.uiToast).not.toHaveBeenCalled();
    invoke.mockClear();
    await button.listeners.click();
    expect(invoke).not.toHaveBeenCalled();
  });

  it.each(['missing', 'reveal-failed'])('keeps the download action retryable with useful feedback when %s', async (failure) => {
    let recover = false;
    const invoke = vi.fn(async (method: string) => {
      if (method === 'webAssist.navigations') return { ok: true, navigations: [] };
      if (method === 'webAssist.downloads') return { ok: true, downloads: [{ at: 1, filename: 'report.csv', state: 'saved' }] };
      if (method === 'attachments.absPath') return failure === 'missing' && !recover ? { ok: false } : { ok: true, path: '/task-attachments/a/report.csv' };
      return { ok: recover };
    });
    const context = activityContext(invoke);
    await context.renderActivity();
    const button = rowsOf(context)[0].children[4].children.find((item: any) => item.dataset.downloadAction === 'reveal');
    await button.listeners.click();
    expect(context.uiToast).toHaveBeenCalledWith(expect.any(String), { variant: 'warning' });
    expect(context.openChatFileViewer).not.toHaveBeenCalled();
    if (failure === 'missing') expect(invoke.mock.calls.some(([method]) => method === 'workspace.revealPath')).toBe(false);
    expect(button.disabled).toBe(false);
    recover = true;
    context.uiToast.mockClear();
    await button.listeners.click();
    expect(context.uiToast).not.toHaveBeenCalled();
    expect(invoke).toHaveBeenCalledWith('workspace.revealPath', { path: '/task-attachments/a/report.csv', cid: 'a' });
  });

  it('retains readable records when one ledger fails and distinguishes unavailable activity from empty activity', async () => {
    let fail = true;
    const invoke = vi.fn(async (method: string) => {
      if (fail && method === 'webAssist.navigations') throw new Error('fixture unavailable');
      return { ok: true, navigations: [], downloads: fail ? [{ at: 1, filename: 'saved.csv', state: 'saved' }] : [] };
    });
    const context = activityContext(invoke);
    await context.renderActivity();
    expect(rowsOf(context)).toHaveLength(2);
    expect(rowsOf(context)[0].textContent).toContain('Close and reopen to retry');
    expect(rowsOf(context)[1].children[2].textContent).toBe('saved.csv');
    fail = false;
    await context.renderActivity();
    expect(rowsOf(context)).toHaveLength(1);
    expect(rowsOf(context)[0].textContent).toBe('No visits or downloads in this task yet.');
  });

  it.each([
    ['webAssist.setContext', 'context update failed'],
    ['webAssist.state', 'state reload failed'],
  ])('reports a rejected %s without private payloads and recovers on the next update', async (failedMethod, warning) => {
    const start = webAssistSource.indexOf('  function setContext(view, cid) {');
    const end = webAssistSource.indexOf('  function setPanelState(', start);
    const state = { tabs: [] };
    let failing = true;
    const invoke = vi.fn(async (method: string) => {
      if (failing && method === failedMethod) throw new Error('private-cid https://private.invalid/?token=fixture-secret');
      return { ok: true, state };
    });
    const warn = vi.fn();
    const renderState = vi.fn();
    const ensureDefaultTab = vi.fn();
    const context = vm.createContext({
      activeView: '', activeCid: '', currentState: null, contextEpoch: 0,
      window: { orkas: { invoke } }, log: { warn }, renderState, ensureDefaultTab, revealCurrentTask() {},
    });
    context.updateContext = (view: string, cid: string) => {
      context.activeView = view;
      context.activeCid = cid;
      context.contextEpoch += 1;
    };
    vm.runInContext(webAssistSource.slice(start, end), context);
    context.setContext('conversation', 'private-cid');
    await new Promise(resolve => setImmediate(resolve));
    expect(warn).toHaveBeenCalledExactlyOnceWith(warning);
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/private|token|fixture-secret/);
    expect(invoke).toHaveBeenCalledWith('webAssist.setContext', { conversationId: 'private-cid' });
    expect(invoke).toHaveBeenCalledWith('webAssist.state', {});
    if (failedMethod === 'webAssist.state') expect(ensureDefaultTab).not.toHaveBeenCalled();
    failing = false;
    renderState.mockClear();
    ensureDefaultTab.mockClear();
    context.setContext('conversation', 'next-cid');
    await new Promise(resolve => setImmediate(resolve));
    expect(renderState).toHaveBeenLastCalledWith(state);
    expect(ensureDefaultTab).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledOnce();
    invoke.mockClear();
    context.setContext('connectors', 'next-cid');
    await new Promise(resolve => setImmediate(resolve));
    expect(invoke).toHaveBeenCalledExactlyOnceWith('webAssist.setContext', { conversationId: '' });
    expect(warn).toHaveBeenCalledOnce();
  });

  it('refreshes only an open matching task, coalesces bursts, and retains rows and scrolling during reads', async () => {
    const pending: Array<(value: unknown) => void> = [];
    let delayed = false;
    const response = { ok: true, navigations: [{ at: 1, url: 'first' }], downloads: [] };
    const invoke = vi.fn(() => delayed ? new Promise(resolve => pending.push(resolve)) : Promise.resolve(response));
    const context = activityContext(invoke);
    await context.renderActivity();
    const row = rowsOf(context)[0];
    invoke.mockClear();
    context.refreshActivity({ conversation_id: 'other' });
    context.activityEl.hidden = true;
    context.refreshActivity({ conversation_id: 'a' });
    await Promise.resolve();
    expect(invoke).not.toHaveBeenCalled();
    context.activityEl.hidden = false;
    delayed = true;
    const refresh = context.refreshActivity({ conversation_id: 'a' });
    for (let i = 0; i < 100; i++) context.refreshActivity({ conversation_id: 'a' });
    await Promise.resolve();
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(rowsOf(context)[0]).toBe(row);
    context.activityListEl.scrollTop = 137;
    for (let i = 0; i < 100; i++) context.refreshActivity({ conversation_id: 'a' });
    pending.splice(0).forEach(resolve => resolve(response));
    await new Promise(resolve => setImmediate(resolve));
    expect(invoke).toHaveBeenCalledTimes(4);
    expect(context.activityListEl.scrollTop).toBe(137);
    pending.splice(0).forEach(resolve => resolve({ ok: true, navigations: [], downloads: [{ at: 2, filename: 'new.csv', state: 'saved' }] }));
    await refresh;
    expect(rowsOf(context)[0].children[2].textContent).toBe('new.csv');
    expect(context.activityListEl.scrollTop).toBe(137);
    expect(context.activityRefresh).toBeNull();
    expect(webAssistSource).toContain("onPushEvent('web-assist:activity', refreshActivity)");
  });

  it('keeps combined records bound to their task across late responses and reopening', async () => {
    const pending: Array<{ method: string; cid: string; resolve: (value: unknown) => void }> = [];
    const invoke = vi.fn((method: string, args: any) => new Promise(resolve => pending.push({ method, cid: args.conversation_id, resolve })));
    const context = activityContext(invoke);
    const response = (name: string) => ({ ok: true,
      downloads: [{ at: 1, filename: name, origin: `https://${name}.example`, state: 'failed' }],
      navigations: [{ at: 0, url: name, from_link: true }],
    });
    const resolvePair = (name: string, offset = 0) => pending.splice(offset, 2).forEach(item => item.resolve(response(name)));
    const first = context.renderActivity();
    resolvePair('a');
    await first;
    const late = context.renderActivity();
    context.activeCid = 'b';
    context.contextEpoch++;
    const next = context.renderActivity();
    expect(pending.map(request => request.cid)).toEqual(['a', 'a', 'b', 'b']);
    resolvePair('b', 2);
    await next;
    resolvePair('old-a');
    await late;
    expect(rowsOf(context).map((row: any) => row.children[2].textContent)).toEqual(['b', 'b']);
    context.activeCid = 'a';
    context.contextEpoch++;
    const older = context.renderActivity();
    const newer = context.renderActivity();
    resolvePair('newest-a', 2);
    await newer;
    resolvePair('stale-a');
    await older;
    expect(rowsOf(context).map((row: any) => row.children[2].textContent)).toEqual(['newest-a', 'newest-a']);
    const closing = context.renderActivity();
    context.activityEl.hidden = true;
    context.activityRequest++;
    resolvePair('closed-a');
    await closing;
    expect(rowsOf(context)[0].textContent).toBe('Loading…');
  });

  it.each(['open', 'connector activity'])('reveals current-turn background %s on return without reopening a manually dismissed browser', activity => {
    const openAndSetTab = vi.fn(() => true);
    const context = vm.createContext({
      activeView: 'conversation', activeCid: 'foreground', revealedTasks: new Set(), browserActivityTasks: new Set(), takeoverTasks: new Set(),
      ensureShell: vi.fn(), rememberMainActiveTab: vi.fn(), renderState: vi.fn(),
      tabsForConversation: () => ['foreground', 'background'].map(conversation_id => ({ conversation_id, assistant_controlled: true }))
        .filter(tab => tab.conversation_id === context.activeCid),
      panelOpen: false, panelTab: 'files',
      window: { OverlayManager: { hasOpenLayers: () => false }, ConversationInfo: { openAndSetTab } },
    });
    vm.runInContext(webAssistSource.slice(webAssistSource.indexOf('  function revealCurrentTask() {'),
      webAssistSource.indexOf('  function updateContext(')), context);
    context.revealCurrentTask();
    expect(openAndSetTab).not.toHaveBeenCalled();
    context.showFromMain(activity === 'open' ? { browser_activity_conversation_id: 'background' }
      : { conversation_id: 'foreground', tabs: [{ conversation_id: 'background', assistant_controlled: true,
        assistant_action: 'observing' }] }, activity === 'open' ? 'background' : undefined);
    if (activity === 'open') {
      expect(context.ensureShell).not.toHaveBeenCalled();
      expect(context.renderState).not.toHaveBeenCalled();
      expect(context.rememberMainActiveTab).not.toHaveBeenCalled();
    }
    expect(openAndSetTab).not.toHaveBeenCalled();
    context.activeCid = 'background';
    context.revealCurrentTask();
    expect(openAndSetTab).toHaveBeenCalledExactlyOnceWith('browser', 'background');
    context.activeView = 'connectors';
    context.revealCurrentTask();
    context.activeView = 'conversation';
    context.revealCurrentTask();
    expect(openAndSetTab).toHaveBeenCalledOnce();
    // Starting a later turn must discard pending activity, including for a
    // background task that has not been revisited yet.
    context.activeCid = 'foreground';
    context.beginTaskTurn('background');
    context.activeCid = 'background';
    context.revealCurrentTask();
    expect(openAndSetTab).toHaveBeenCalledOnce();
  });

  it('keeps retained pages hidden on task return until this turn actually uses its browser', async () => {
    const state = { conversation_id: 'c1', tabs: [{ conversation_id: 'c1', assistant_controlled: true }] };
    const openAndSetTab = vi.fn(() => true);
    const context = vm.createContext({
      activeView: 'conversation', activeCid: 'c1', contextEpoch: 0, layoutRevision: 0,
      currentState: state, revealedTasks: new Set(['c1']), browserActivityTasks: new Set(['c1']), takeoverTasks: new Set(),
      panelOpen: false, panelTab: 'files', activityListEl: null, cancelAnnotation() {}, closeFind() {},
      tabsForConversation: () => context.currentState.tabs.filter((tab: any) => tab.conversation_id === context.activeCid),
      ensureShell() {}, rememberMainActiveTab() {}, ensureDefaultTab() {}, setActivityOpen() {}, setExpanded() {},
      renderState: (next: any) => { context.currentState = next; }, log: { warn: vi.fn() },
      window: { orkas: { invoke: vi.fn(async () => ({ ok: true, state })) },
        OverlayManager: { hasOpenLayers: () => false }, ConversationInfo: { openAndSetTab } },
    });
    vm.runInContext(webAssistSource.slice(webAssistSource.indexOf('  function revealCurrentTask() {'),
      webAssistSource.indexOf('  function setPanelState(')), context);
    context.beginTaskTurn('c1');
    context.setContext('settings', '');
    context.setContext('conversation', 'c1');
    await new Promise(resolve => setImmediate(resolve));
    expect(openAndSetTab).not.toHaveBeenCalled();
    context.showFromMain({ ...state, assistant_action: 'observing' });
    expect(openAndSetTab).toHaveBeenCalledExactlyOnceWith('browser', 'c1');
    // A manual close still survives repeated activity and ordinary state reads.
    context.setContext('conversation', 'c1');
    context.showFromMain({ ...state, assistant_action: 'acting' });
    await new Promise(resolve => setImmediate(resolve));
    expect(openAndSetTab).toHaveBeenCalledOnce();
  });

  it('keeps full screen tied to the visible Browser tab and restores the button copy', () => {
    const start = webAssistSource.indexOf('  function refreshExpandCopy() {');
    const end = webAssistSource.indexOf('  function ensureDefaultTab() {', start);
    const classes = new Set<string>();
    const span = { textContent: '' };
    const focus = vi.fn();
    const attributes: Record<string, string> = {};
    const expandBtn = {
      innerHTML: '', focus,
      querySelector: () => span,
      setAttribute: (name: string, value: string) => { attributes[name] = value; },
    };
    const panel = { classList: { toggle: (name: string, on: boolean) => {
      if (on) classes.add(name); else classes.delete(name);
    } }, closest: () => app, parentElement: null as any };
    const background = { inert: false };
    const alreadyInert = { inert: true };
    const app = { children: [panel, background, alreadyInert] };
    panel.parentElement = app;
    const scheduleLayout = vi.fn();
    const syncVisibility = vi.fn();
    const context = vm.createContext({
      expanded: false, expandedInerted: new Set(), expandBtn,
      panelOpen: true, panelTab: 'browser', activeView: 'conversation',
      document: { getElementById: () => panel }, icon: (name: string) => name,
      label: (_key: string, fallback: string) => fallback, scheduleLayout, syncVisibility,
    });
    vm.runInContext(webAssistSource.slice(start, end), context);

    context.setExpanded(true);
    expect(classes.has('is-web-assist-expanded')).toBe(true);
    expect(background.inert).toBe(true);
    expect(alreadyInert.inert).toBe(true);
    // The accessible name also supplies the visible button hint.
    expect([expandBtn.innerHTML, attributes['aria-label'], attributes['aria-pressed']])
      .toEqual(['minimize', 'Exit full screen', 'true']);
    // The page is placed by rectangle, so the native view must follow.
    expect(scheduleLayout).toHaveBeenCalledOnce();
    expect(syncVisibility).toHaveBeenCalledOnce();
    context.setExpanded(true);
    expect(scheduleLayout).toHaveBeenCalledOnce();

    // Closing task details, selecting another tab or leaving the task must
    // never leave a full-screen drawer covering the app.
    for (const leave of [
      () => { context.panelOpen = false; },
      () => { context.panelTab = 'files'; },
      () => { context.activeView = 'connectors'; },
    ]) {
      context.expanded = true;
      classes.add('is-web-assist-expanded');
      leave();
      context.setExpanded(true);
      expect(classes.has('is-web-assist-expanded')).toBe(false);
      expect(context.expanded).toBe(false);
      expect(background.inert).toBe(false);
      expect(alreadyInert.inert).toBe(true);
      context.panelOpen = true;
      context.panelTab = 'browser';
      context.activeView = 'conversation';
    }

    expect([expandBtn.innerHTML, attributes['aria-label']]).toEqual(['maximize', 'Full screen']);
    expect(attributes['aria-pressed']).toBe('false');
    expect(focus).not.toHaveBeenCalled();
    context.setExpanded(true);
    context.setExpanded(false, true);
    expect(background.inert).toBe(false);
    expect(alreadyInert.inert).toBe(true);
    expect(focus).toHaveBeenCalledOnce();
  });

  it('creates default tabs only in visible empty task browsers, deduplicates requests, and permits failure recovery', async () => {
    const start = webAssistSource.indexOf('  function ensureDefaultTab() {');
    const end = webAssistSource.indexOf('  async function addTab()', start);
    let resolve: (value: unknown) => void = () => {};
    const invoke = vi.fn(() => new Promise(done => { resolve = done; }));
    const renderState = vi.fn();
    const warn = vi.fn();
    const uiToast = vi.fn();
    const context = vm.createContext({
      activeCid: 'c1', activeView: 'conversation', panelOpen: false, panelTab: 'browser',
      defaultTabRequests: new Map(), tabsForConversation: () => [], renderState,
      window: { orkas: { invoke } }, log: { warn }, uiToast, label: (_key: string, fallback: string) => fallback,
    });
    vm.runInContext(webAssistSource.slice(start, end), context);
    await context.ensureDefaultTab();
    context.panelOpen = true;
    context.panelTab = 'files';
    await context.ensureDefaultTab();
    expect(invoke).not.toHaveBeenCalled();
    context.panelTab = 'browser';
    const first = context.ensureDefaultTab();
    expect(context.ensureDefaultTab()).toBe(first);
    expect(invoke).toHaveBeenCalledExactlyOnceWith('webAssist.addTab', { conversationId: 'c1', ifEmpty: true });
    context.activeCid = 'c2';
    resolve({ ok: true, state: { tabs: [{ conversation_id: 'c1' }] } });
    await expect(first).resolves.toBe(true);
    expect(renderState).not.toHaveBeenCalled();
    const failed = context.ensureDefaultTab();
    resolve({ ok: false });
    await expect(failed).resolves.toBe(false);
    expect(uiToast).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledExactlyOnceWith('default tab creation failed');
    const retry = context.ensureDefaultTab();
    const state = { tabs: [{ conversation_id: 'c2', tab_id: 'tab-2' }] };
    resolve({ ok: true, state });
    await expect(retry).resolves.toBe(true);
    expect(renderState).toHaveBeenCalledExactlyOnceWith(state);
    context.tabsForConversation = () => state.tabs;
    await context.ensureDefaultTab();
    expect(invoke).toHaveBeenCalledTimes(3);
  });

  it('shows the full current address and preserves an editing draft only in its own tab', () => {
    const start = webAssistSource.indexOf('  function renderState(state) {');
    const end = webAssistSource.indexOf('  function ensureShell()', start);
    const first = { tab_id: 'first', display_url: 'https://example.com/work', address_url: 'https://example.com/work?x=one&x=two#section' };
    const input = { value: '' };
    const context = vm.createContext({
      window: { OverlayManager: { setBrowserOpen() {} } },
      currentState: {}, shell: { querySelector: () => null, classList: { toggle() {} } },
      renderTabs() {}, refreshBrowserCount() {}, selectedTab: () => first,
      renderedTabId: '', addressDirty: false, addressInput: input,
      emptyEl: {}, host: {}, backBtn: {}, forwardBtn: {}, reloadBtn: {}, moreBtn: {}, errorEl: {}, pageActionsEl: {},
      stateErrorText: () => '', pageErrorCode: () => '', renderAddressDisplay() {}, renderStrip() {},
      renderPermissionPrompt() {}, renderPageDialog() {}, ensureMainActiveTab() {}, syncVisibility() {},
      pageSizeBtn: { classList: { toggle() {} } }, pageSizeEl: {}, pageSizeText: () => '',
      pageSizeMenuOpen: false,
      annotating: null, cancelAnnotation() {}, annotateBtn: { setAttribute() {} }, addToChatBtn: {}, label: (_k: string, fallback: string) => fallback,
      finding: null, closeFind() {},
    });
    vm.runInContext(webAssistSource.slice(start, end), context);
    context.renderState({});
    expect(input.value).toBe(first.address_url);
    first.address_url = 'https://example.com/redirected?keep=1#new';
    context.renderState({});
    expect(input.value).toBe(first.address_url);
    input.value = 'https://example.com/edit?draft=1';
    context.addressDirty = true;
    context.renderState({});
    expect(input.value).toBe('https://example.com/edit?draft=1');
    first.tab_id = 'second';
    first.address_url = 'https://example.com/other?tab=2#other';
    context.renderState({});
    expect(input.value).toBe(first.address_url);
    expect(context.addressDirty).toBe(false);
  });
  it('replaces a tab closed in a task that was not in front with its neighbor', () => {
    const start = webAssistSource.indexOf('  function tabsForConversation() {');
    const end = webAssistSource.indexOf('  function refreshBrowserCount()', start);
    const tab = (id: string, cid = 'task') => ({ tab_id: id, conversation_id: cid });
    const context = vm.createContext({ activeCid: 'task', activeTabByCid: new Map([['task', 'c']]), tabOrderByCid: new Map(),
      currentState: { active_tab_id: 'other', tabs: [tab('a'), tab('b'), tab('c'), tab('d'), tab('other', 'elsewhere')] } });
    vm.runInContext(webAssistSource.slice(start, end), context);
    const close = (id: string) => {
      context.currentState = { ...context.currentState, tabs: context.currentState.tabs.filter((item: any) => item.tab_id !== id) };
      return context.selectedTab()?.tab_id;
    };
    expect(context.selectedTab().tab_id).toBe('c');
    expect(close('c')).toBe('d');
    expect(close('d')).toBe('b');
    expect(close('a')).toBe('b');
    expect(close('b')).toBeUndefined();
  });

  it('scrolls the strip to the current tab on change and keeps the user\'s own scroll otherwise', () => {
    const start = webAssistSource.indexOf('  function activeTabOverflow() {');
    const end = webAssistSource.indexOf('  /** Leading tab state', start);
    const strip = { left: 100, right: 500 };
    const tabsEl: any = { clientWidth: 400, scrollLeft: 0, getBoundingClientRect: () => strip,
      querySelector: () => ({ dataset: { tabId: tabsEl.active }, getBoundingClientRect: () => ({ left: 100 + tabsEl.index * 100 - tabsEl.scrollLeft, right: 200 + tabsEl.index * 100 - tabsEl.scrollLeft }) }) };
    const context = vm.createContext({ tabsEl, revealedTabKey: '' });
    vm.runInContext(webAssistSource.slice(start, end), context);
    const show = (id: string, index: number) => { tabsEl.active = id; tabsEl.index = index; context.revealActiveTab(); return tabsEl.scrollLeft; };
    expect(show('first', 0)).toBe(0);
    expect(show('eighth', 7)).toBe(400);
    expect(show('sixth', 5)).toBe(400);
    expect(show('second', 1)).toBe(100);
    tabsEl.scrollLeft = 330;
    expect(show('second', 1)).toBe(330);
    // Tabs closing before a current tab that was in view shift it; it stays in view.
    tabsEl.scrollLeft = 200;
    tabsEl.index = 1; context.revealActiveTab(true);
    expect(tabsEl.scrollLeft).toBe(100);
    tabsEl.clientWidth = 300; strip.right = 400;
    expect(show('second', 1)).toBe(100);
    tabsEl.clientWidth = 0;
    expect(show('eighth', 7)).toBe(100);
  });

  it('says a page with an open prompt waits for an answer, over who else holds it', () => {
    const start = webAssistSource.indexOf('  function assistantStatusText(tab) {');
    const end = webAssistSource.indexOf('  function rememberMainActiveTab(state) {', start);
    const from = webAssistSource.indexOf('  function stripState(tab) {');
    const to = webAssistSource.indexOf('  function renderStrip(tab, pageSize) {', from);
    const context = vm.createContext({ annotating: null, label: (_key: string, fallback: string) => fallback, stateErrorText: () => '' });
    vm.runInContext(webAssistSource.slice(start, end) + webAssistSource.slice(from, to), context);
    for (const open of [{ page_dialog: { id: 'd' } }, { permission_request: { id: 'p' } }]) {
      for (const held of [{}, { assistant_controlled: true }, { assistant_controlled: true, assistant_action: 'acting' }, { user_controlled: true, assistant_controlled: true }, { loading: true }]) {
        expect(context.stripState({ ...held, ...open })).toMatchObject({ text: 'Waiting for you', icon: 'bell' });
      }
    }
    expect(context.stripState({ assistant_controlled: true })).toMatchObject({ text: 'AI can operate this page' });
    expect(context.stripState({})).toBeNull();
  });

  function taskPanelContext() {
    const { context } = browserVisibilityContext();
    context.window.orkas = {};
    Object.assign(context, {
      panelCid: '', contextEpoch: 0, activationInFlight: null, windowPresented: true,
      activityListEl: null, setActivityOpen() {}, setExpanded() {}, ensureShell() {},
      ensureDefaultTab() {}, cancelAnnotation() {}, closeFind() {}, revealCurrentTask() {},
      log: { warn: vi.fn() },
    });
    vm.runInContext(webAssistSource.slice(webAssistSource.indexOf('  function updateContext('),
      webAssistSource.indexOf('  function setResizing()')), context);
    vm.runInContext(webAssistSource.slice(webAssistSource.indexOf('  function ensureMainActiveTab('),
      webAssistSource.indexOf('  function modalIsOpen()')), context);
    return context;
  }

  it.each(['closed', 'files', 'attachments', 'browser'])('waits for the destination panel (%s) before waking a task page', async destination => {
    const context = taskPanelContext();
    const calls: string[] = [];
    Object.assign(context, {
      selectedTab: () => context.activeCid === 'b' ? { tab_id: 'sleeping', suspended: true } : null,
      renderState() { context.ensureMainActiveTab(); context.syncVisibility(); },
    });
    context.window.orkas.invoke = vi.fn((method: string) => {
      if (method === 'webAssist.activateTab') calls.push(context.activeCid);
      return new Promise(() => {});
    });
    context.setPanelState(true, 'browser', 'a', 'user');
    // boot.setView publishes the new task before ConversationInfo.bind restores its drawer.
    context.setContext('conversation', 'b');
    expect(calls).toEqual([]);
    context.setPanelState(destination !== 'closed', destination, 'b', 'resume');
    expect(calls).toEqual(destination === 'browser' ? ['b'] : []);
  });

  it('ignores a late tab activation after a rapid switch away and back', async () => {
    const context = taskPanelContext();
    const pending: Array<(result: unknown) => void> = [];
    const render = vi.fn();
    Object.assign(context, {
      selectedTab: () => ({ tab_id: 'same', suspended: true }), renderState: render });
    context.window.orkas.invoke = (method: string) => new Promise(resolve => {
      if (method === 'webAssist.activateTab') pending.push(resolve);
    });
    context.setPanelState(true, 'browser', 'a', 'resume');
    context.ensureMainActiveTab();
    context.setContext('conversation', 'b');
    context.setPanelState(false, 'files', 'b', 'resume');
    context.setContext('conversation', 'a');
    context.setPanelState(true, 'browser', 'a', 'resume');
    context.ensureMainActiveTab();
    render.mockClear();
    pending[0]({ ok: true, state: { old: true } });
    await new Promise(resolve => setImmediate(resolve));
    expect(render).not.toHaveBeenCalled();
    expect(pending).toHaveLength(2);
    pending[1]({ ok: true, state: { latest: true } });
    await new Promise(resolve => setImmediate(resolve));
    expect(render).toHaveBeenCalledExactlyOnceWith({ latest: true });
  });

  it('wakes an inactive selection only when the user actually shows the task browser', async () => {
    const start = webAssistSource.indexOf('  function ensureMainActiveTab(retry = false) {');
    const end = webAssistSource.indexOf('  function modalIsOpen()', start);
    const invoke = vi.fn(async () => ({ ok: true }));
    const context = vm.createContext({
      selectedTab: () => ({ tab_id: 'same-tab', suspended: true }),
      currentState: { active_tab_id: 'same-tab' }, activationInFlight: '',
      panelOpen: false, panelTab: 'browser', activeView: 'conversation',
      windowPresented: true,
      panelResizing: false, modalIsOpen: () => false,
      window: { orkas: { invoke } }, renderState() {}, syncVisibility() {}, log: { warn() {} },
    });
    vm.runInContext(webAssistSource.slice(start, end), context);
    context.ensureMainActiveTab();
    context.panelOpen = true;
    context.panelTab = 'attachments';
    context.ensureMainActiveTab();
    expect(invoke).not.toHaveBeenCalled();
    context.panelTab = 'browser';
    context.modalIsOpen = () => true;
    // Existing floating UI must not prevent selection from reaching the
    // common geometry gate when the browser is subsequently requested.
    context.selectedTab = () => ({ tab_id: 'same-tab', suspended: true, error_code: 'page_load_failed' });
    context.ensureMainActiveTab();
    expect(invoke).not.toHaveBeenCalled();
    context.ensureMainActiveTab(true);
    context.ensureMainActiveTab();
    context.ensureMainActiveTab();
    expect(invoke).toHaveBeenCalledExactlyOnceWith('webAssist.activateTab', { tabId: 'same-tab' });
    await Promise.resolve();
  });

  it('keeps a released selection inactive until the native window returns', async () => {
    const start = webAssistSource.indexOf('  function ensureMainActiveTab(retry = false) {');
    const end = webAssistSource.indexOf('  function modalIsOpen()', start);
    const invoke = vi.fn(async () => ({ ok: true }));
    const context = vm.createContext({
      selectedTab: () => ({ tab_id: 'same-tab', suspended: true }),
      currentState: { active_tab_id: 'same-tab' }, activationInFlight: '',
      panelOpen: true, panelTab: 'browser', activeView: 'conversation',
      windowPresented: false,
      window: { orkas: { invoke } }, renderState() {}, syncVisibility() {}, log: { warn() {} },
    });
    vm.runInContext(webAssistSource.slice(start, end), context);
    context.ensureMainActiveTab();
    expect(invoke).not.toHaveBeenCalled();
    context.setWindowPresentation({ active: true });
    expect(invoke).toHaveBeenCalledExactlyOnceWith('webAssist.activateTab', { tabId: 'same-tab' });
    await Promise.resolve();
  });

  it('reveals the browser once per task turn while retaining manual close/tab choices and task isolation', () => {
    const start = webAssistSource.indexOf('  function showFromMain(');
    const end = webAssistSource.indexOf('  function setContext(', start);
    const openAndSetTab = vi.fn(() => true);
    const renderState = vi.fn();
    const context = vm.createContext({
      ensureShell() {}, rememberMainActiveTab() {}, renderState,
      activeView: 'conversation', activeCid: 'c1', currentState: null,
      panelOpen: false, panelTab: 'files',
      tabsForConversation: () => context.currentState?.tabs || [],
      revealedTasks: new Set(), browserActivityTasks: new Set(), takeoverTasks: new Set(), window: { OverlayManager: { hasOpenLayers: () => false }, ConversationInfo: { openAndSetTab } },
    });
    vm.runInContext(webAssistSource.slice(webAssistSource.indexOf('  function revealCurrentTask() {'), start) + webAssistSource.slice(start, end), context);
    const state = { conversation_id: 'c1', active_tab_id: 'tab-1', assistant_action: 'observing', tabs: [{ conversation_id: 'c1', tab_id: 'tab-1', assistant_controlled: true }] };
    context.showFromMain(state);
    expect(openAndSetTab).toHaveBeenCalledExactlyOnceWith('browser', 'c1');
    // Closing details or selecting Attachments must survive all subsequent
    // browser operations, including operations that create another page.
    openAndSetTab.mockClear();
    for (const assistant_action of ['acting', 'waiting', 'observing']) {
      context.showFromMain({ ...state, active_tab_id: 'tab-2', assistant_action });
    }
    expect(openAndSetTab).not.toHaveBeenCalled();
    expect(renderState).toHaveBeenCalledTimes(4);
    context.showFromMain({ ...state, conversation_id: 'background-task' });
    expect(openAndSetTab).not.toHaveBeenCalled();
    context.beginTaskTurn('background-task');
    context.showFromMain(state);
    expect(openAndSetTab).not.toHaveBeenCalled();
    context.beginTaskTurn('c1');
    context.showFromMain(state);
    expect(openAndSetTab).toHaveBeenCalledExactlyOnceWith('browser', 'c1');
    openAndSetTab.mockClear();
    context.beginTaskTurn('c1');
    context.activeView = 'connectors';
    context.showFromMain(state);
    expect(openAndSetTab).not.toHaveBeenCalled();
    context.activeView = 'conversation';
    context.showFromMain(state);
    expect(openAndSetTab).toHaveBeenCalledExactlyOnceWith('browser', 'c1');

    // A panel still bound to the previous task rejects the reveal. The next
    // update must be able to reveal once the matching task is bound.
    openAndSetTab.mockClear();
    context.beginTaskTurn('c1');
    openAndSetTab.mockReturnValueOnce(false);
    context.showFromMain(state);
    expect(context.revealedTasks.has('c1')).toBe(false);
    context.showFromMain(state);
    context.showFromMain(state);
    expect(openAndSetTab).toHaveBeenCalledTimes(2);
    expect(context.revealedTasks.has('c1')).toBe(true);
  });

  it('reveals model activity from connector state events but not ordinary page updates', () => {
    const handlers = new Map<string, (state: unknown) => void>();
    const showFromMain = vi.fn();
    const renderState = vi.fn();
    const start = webAssistSource.indexOf("  window.orkas.onPushEvent('web-assist:state'");
    const end = webAssistSource.indexOf('  window.WebAssist =', start);
    vm.runInNewContext(webAssistSource.slice(start, end), {
      window: { orkas: { onPushEvent: (name: string, handler: (state: unknown) => void) => handlers.set(name, handler) } },
      showFromMain, renderState, rememberMainActiveTab() {},
    });
    const state = { conversation_id: 'c1', loading: true };
    handlers.get('web-assist:state')!(state);
    expect(showFromMain).not.toHaveBeenCalled();
    expect(renderState).toHaveBeenCalledWith(state);
    const activity = { ...state, assistant_action: 'waiting' };
    handlers.get('web-assist:state')!(activity);
    expect(showFromMain).toHaveBeenCalledWith(activity);
    handlers.get('web-assist:show')!(state);
    expect(showFromMain).toHaveBeenLastCalledWith(state, 'c1');
    expect(showFromMain).toHaveBeenCalledTimes(2);
    const backgroundActivity = { ...state, tabs: [{ conversation_id: 'background', assistant_action: 'observing' }] };
    handlers.get('web-assist:state')!(backgroundActivity);
    expect(showFromMain).toHaveBeenLastCalledWith(backgroundActivity);
    handlers.get('web-assist:show')!({ ...state, browser_activity_conversation_id: 'background' });
    expect(showFromMain).toHaveBeenLastCalledWith(expect.objectContaining({ conversation_id: 'c1' }), 'background');
    expect(handlers.has('web-assist:failure')).toBe(false);
  });

  it('dismisses an emptied task only on model closure events, including while another task is active', () => {
    const handlers = new Map<string, (state: unknown) => void>();
    const closeBrowserForTask = vi.fn(() => true);
    const revealedTasks = new Set(['c1', 'c2']);
    const renderState = vi.fn();
    const showFromMain = vi.fn();
    const start = webAssistSource.indexOf("  window.orkas.onPushEvent('web-assist:state'");
    const end = webAssistSource.indexOf('  window.WebAssist =', start);
    vm.runInNewContext(webAssistSource.slice(start, end), {
      window: {
        orkas: { onPushEvent: (name: string, handler: (state: unknown) => void) => handlers.set(name, handler) },
        ConversationInfo: { closeBrowserForTask },
      },
      showFromMain, renderState, revealedTasks, browserActivityTasks: new Set(['c1', 'c2']), rememberMainActiveTab() {},
    });
    const state = handlers.get('web-assist:state')!;
    state({ open: false, tabs: [] });
    expect(closeBrowserForTask).not.toHaveBeenCalled();
    state({ model_closed_conversation_id: 'c1', tabs: [{ conversation_id: 'c1' }] });
    expect(closeBrowserForTask).not.toHaveBeenCalled();
    state({ open: false, model_closed_conversation_id: 'c1', tabs: [] });
    expect(closeBrowserForTask).toHaveBeenLastCalledWith('c1');
    expect(revealedTasks.has('c1')).toBe(false);
    expect(revealedTasks.has('c2')).toBe(true);
    closeBrowserForTask.mockClear();
    const otherTask = {
      open: true, assistant_action: 'observing', conversation_id: 'c2',
      model_closed_conversation_id: 'c1', tabs: [{ conversation_id: 'c2' }],
    };
    state(otherTask);
    expect(showFromMain).toHaveBeenLastCalledWith(otherTask);
    expect(closeBrowserForTask).toHaveBeenCalledExactlyOnceWith('c1');
    closeBrowserForTask.mockReturnValue(false);
    state({ open: false, model_closed_conversation_id: 'c2', tabs: [] });
    expect(revealedTasks.has('c2')).toBe(true);
  });

  it('hides closed browser chrome immediately without capturing or replacing its page', async () => {
    const invoke = vi.fn(async () => ({ ok: true }));
    const context = vm.createContext({ window: { orkas: { invoke }, OverlayManager: { version: () => 4, epoch: () => 1 } }, log: { warn: vi.fn() } });
    vm.runInContext(webAssistSource.slice(webAssistSource.indexOf('  async function hideNativeView()'),
      webAssistSource.indexOf('  function syncVisibility()')), context);
    await context.hideNativeView();
    expect(invoke).toHaveBeenCalledExactlyOnceWith('webAssist.layout', { visible: false, overlayRevision: 4, overlayEpoch: 1 });
  });

  it('waits for native layer synchronization and discards a layout invalidated while waiting', async () => {
    let acknowledge!: (value: boolean) => void;
    let frame!: () => Promise<void>;
    const settled = new Promise<boolean>(resolve => { acknowledge = resolve; });
    const invoke = vi.fn(async () => ({ ok: true }));
    const context = vm.createContext({ nativeVisible: true, layoutFrame: 0, layoutRevision: 0,
      host: { hidden: false, getBoundingClientRect: () => ({ left: 600, top: 100, width: 400, height: 500 }) },
      window: { requestAnimationFrame: (fn: any) => { frame = fn; return 1; },
        OverlayManager: { refresh: vi.fn(), settled: () => settled, version: () => 2, epoch: () => 1,
          setPresentedBounds: vi.fn() }, orkas: { invoke } },
      log: { warn: vi.fn() }, renderState: vi.fn(),
    });
    vm.runInContext(webAssistSource.slice(webAssistSource.indexOf('  function scheduleLayout()'),
      webAssistSource.indexOf('  // In-app full screen.')), context);
    context.scheduleLayout(); const waiting = frame();
    expect(invoke).not.toHaveBeenCalled();
    context.nativeVisible = false; context.layoutRevision++;
    acknowledge(true); await waiting;
    expect(invoke).not.toHaveBeenCalled();
    context.nativeVisible = true; context.scheduleLayout(); await frame();
    expect(invoke).toHaveBeenCalledExactlyOnceWith('webAssist.layout', {
      x: 600, y: 100, width: 400, height: 500, overlayRevision: 2, overlayEpoch: 1,
    });
  });

  function browserVisibilityContext() {
    const context = vm.createContext({
      shell: { hidden: true }, panelOpen: false, panelTab: 'browser',
      activeView: 'conversation', activeCid: 'c1', tab: null,
      selectedTab: () => context.tab, currentState: { open: true, active_tab_id: 'tab-1' },
      nativeVisible: false, nativeTabId: '', layoutRevision: 0,
      modalIsOpen: () => false, ensureMainActiveTab: vi.fn(),
      scheduleLayout: vi.fn(), hideNativeView: vi.fn(), window: {},
    });
    visibilityLayers(context);
    vm.runInContext(webAssistSource.slice(webAssistSource.indexOf('  function syncVisibility() {'),
      webAssistSource.indexOf('  function scheduleLayout()')), context);
    return { context };
  }

  it.each(['page_load_failed', 'page_unresponsive'])('keeps the native page hidden while it shows %s', (code) => {
    const { context } = browserVisibilityContext();
    context.panelOpen = true;
    context.tab = { tab_id: 'tab-1', display_url: 'https://example.com/' };
    context.syncVisibility();
    expect(context.window.OverlayManager.setBrowserTarget).toHaveBeenLastCalledWith(context.host);
    context.tab = { ...context.tab, error_code: code };
    context.syncVisibility();
    expect(context.window.OverlayManager.setBrowserTarget).toHaveBeenLastCalledWith(null);
    expect(context.hideNativeView).toHaveBeenCalledOnce();
    context.tab = { ...context.tab, loading: true };
    context.syncVisibility();
    expect(context.window.OverlayManager.setBrowserTarget).toHaveBeenLastCalledWith(context.host);
    context.tab = { tab_id: 'tab-1', display_url: 'https://example.com/', error_code: 'download_blocked' };
    context.syncVisibility();
    expect(context.window.OverlayManager.setBrowserTarget).toHaveBeenLastCalledWith(context.host);
  });

  function chromeButton(rect: Record<string, number>, expandable = false) {
    const classes = new Set<string>();
    const attributes: Record<string, string> = expandable ? { 'aria-expanded': 'false' } : {};
    return {
      classes, attributes,
      getBoundingClientRect: () => rect,
      classList: { toggle: (name: string, on: boolean) => { if (on) classes.add(name); else classes.delete(name); } },
      hasAttribute: (name: string) => name in attributes,
      setAttribute: (name: string, value: string) => { attributes[name] = value; },
    };
  }

  function pageSizeContext(tab: Record<string, unknown> | null, { compact = false } = {}) {
    const invoke = vi.fn(async () => ({ ok: true, state: { tabs: [] } }));
    const showContextMenu = vi.fn();
    const context = vm.createContext({
      selectedTab: () => tab, renderState: vi.fn(), log: { warn: vi.fn() },
      label: (_key: string, fallback: string) => fallback, showContextMenu,
      pageSizeBtn: chromeButton({ left: 900, right: 924, bottom: 120 }),
      moreBtn: chromeButton({ left: 930, right: 958, bottom: 120 }, true),
      shell: { classList: { contains: (name: string) => compact && name === 'is-compact' } },
      pageSizeMenuOpen: false, annotating: null, currentState: { active_tab_id: 'tab-1' },
      toggleAnnotate: vi.fn(), addPageToChat: vi.fn(), openExternal: vi.fn(), activateTab: vi.fn(),
      navigate: vi.fn(), uiToast: vi.fn(),
      window: { orkas: { invoke } }, navigator: { platform: 'MacIntel' },
    });
    vm.runInContext(webAssistSource.slice(webAssistSource.indexOf('  const PAGE_SIZES = ['),
      webAssistSource.indexOf('  async function openExternal()')), context);
    // The slice declares the real capture actions; the menu tests observe calls.
    context.toggleAnnotate = vi.fn();
    context.addPageToChat = vi.fn();
    return { context, invoke, showContextMenu };
  }

  it('offers every page size, marks the current one and applies the choice to the selected tab', async () => {
    const { context, invoke, showContextMenu } = pageSizeContext({ tab_id: 'tab-1', display_url: 'https://example.com/', page_size: '1920x1080' });
    context.openPageSizeMenu();
    const [, items] = showContextMenu.mock.calls[0];
    expect(items.map((item: any) => item.label)).toEqual([
      'Auto (desktop layout)', 'Zoom in', 'Zoom out',
      'Phone · 390 × 844', 'Tablet · 768 × 1024', 'Desktop · 1280 × 800', 'Wide screen · 1920 × 1080',
    ]);
    expect(items.filter((item: any) => item.trailingIcon === 'check').map((item: any) => item.label)).toEqual(['Wide screen · 1920 × 1080']);
    await items[3].onClick();
    expect(invoke).toHaveBeenLastCalledWith('webAssist.setPageSize', { tabId: 'tab-1', size: '390x844' });
    expect(context.renderState).toHaveBeenCalledWith({ tabs: [] });
    await items[1].onClick();
    expect(invoke).toHaveBeenLastCalledWith('webAssist.setPageSize', { tabId: 'tab-1', size: 'zoom_in' });
  });

  // 2026-11-28 browser redesign: the size menu groups Auto | zoom | sizes, and
  // its button stays pressed while the menu is open or a size is in use.
  it('groups the page size menu and keeps the button pressed while open or sized', () => {
    const tab: Record<string, unknown> = { tab_id: 'tab-1', display_url: 'https://example.com/' };
    const { context, showContextMenu } = pageSizeContext(tab);
    context.openPageSizeMenu();
    const [, items, options] = showContextMenu.mock.calls[0];
    expect(items.filter((item: any) => item.separatorBefore).map((item: any) => item.label)).toEqual(['Zoom in', 'Phone · 390 × 844']);
    expect(context.pageSizeBtn.classes.has('is-active')).toBe(true);
    options.onClose();
    expect(context.pageSizeBtn.classes.has('is-active')).toBe(false);
    tab.page_size = '390x844';
    context.openPageSizeMenu();
    showContextMenu.mock.calls[1][2].onClose();
    expect(context.pageSizeBtn.classes.has('is-active')).toBe(true);
  });

  it('keeps the less frequent page actions in More, with every action available in a narrow panel', async () => {
    const tab: Record<string, unknown> = { tab_id: 'tab-1', display_url: 'https://example.com/' };
    const wide = pageSizeContext(tab);
    wide.context.openMoreMenu();
    let [, items, options] = wide.showContextMenu.mock.calls[0];
    expect(items.map((item: any) => [item.label, item.icon, !!item.disabled])).toEqual([
      ['Open in default browser', 'external', false], ["Reset this site's permissions", 'undo', false],
    ]);
    expect(wide.context.moreBtn.attributes['aria-expanded']).toBe('true');
    options.onClose();
    expect(wide.context.moreBtn.attributes['aria-expanded']).toBe('false');
    expect(wide.context.moreBtn.classes.has('is-active')).toBe(false);
    items[0].onClick();
    expect(wide.context.openExternal).toHaveBeenCalledOnce();

    const narrow = pageSizeContext(tab, { compact: true });
    narrow.context.openMoreMenu();
    [, items] = narrow.showContextMenu.mock.calls[0];
    expect(items.map((item: any) => item.label)).toEqual([
      'Annotate', 'Add to chat', 'Page size', 'Open in default browser', "Reset this site's permissions",
    ]);
    expect(items.filter((item: any) => item.separatorBefore).map((item: any) => item.label)).toEqual(['Open in default browser']);
    items[0].onClick();
    items[1].onClick();
    expect(narrow.context.toggleAnnotate).toHaveBeenCalledOnce();
    expect(narrow.context.addPageToChat).toHaveBeenCalledOnce();
    items[2].onClick();
    // Page size opens its own menu from the More button.
    expect(narrow.showContextMenu.mock.calls[1][0]).toEqual({ clientX: 958, clientY: 124 });

    // A blank page cannot open externally; a new tab has no More menu.
    tab.display_url = 'about:blank';
    wide.context.openMoreMenu();
    expect(wide.showContextMenu.mock.calls[1][1][0].disabled).toBe(true);
    tab.display_url = '';
    wide.context.openMoreMenu();
    expect(wide.showContextMenu).toHaveBeenCalledTimes(2);
  });

  it('confirms a site permission reset only after main applied it', async () => {
    const { context, invoke } = pageSizeContext({ tab_id: 'tab-1', display_url: 'https://example.com/' });
    await context.resetSitePermissions();
    expect(invoke).toHaveBeenLastCalledWith('webAssist.resetPermissions', { tabId: 'tab-1' });
    expect(context.uiToast).toHaveBeenCalledExactlyOnceWith("This site's permissions were reset.", { variant: 'success' });
    invoke.mockResolvedValueOnce({ ok: false, code: 'unknown_tab' } as any);
    await context.resetSitePermissions();
    invoke.mockRejectedValueOnce(new Error('ipc'));
    await context.resetSitePermissions();
    expect(context.uiToast).toHaveBeenCalledOnce();
    expect(context.log.warn).toHaveBeenCalledTimes(2);
  });

  it('retries a failed page in place, or by reactivating a suspended or unselected tab', () => {
    const tab: Record<string, unknown> = { tab_id: 'tab-1', display_url: 'https://example.com/', error_code: 'page_load_failed' };
    const { context } = pageSizeContext(tab);
    context.retryFailedPage();
    expect(context.navigate).toHaveBeenCalledExactlyOnceWith('reload');
    tab.suspended = true;
    context.retryFailedPage();
    delete tab.suspended;
    context.currentState.active_tab_id = 'other';
    context.retryFailedPage();
    expect(context.activateTab.mock.calls).toEqual([['tab-1'], ['tab-1']]);
    expect(context.navigate).toHaveBeenCalledOnce();
  });

  it('shows a non-default page size in the browser chrome and nothing for the desktop layout', () => {
    const text = (tab: Record<string, unknown> | null) => pageSizeContext(tab).context.pageSizeText(tab);
    expect(text({ tab_id: 'tab-1', page_size: '1920x1080', page_zoom: 31 })).toBe('1920 × 1080 · 31%');
    // A narrow panel limits the layout; the chrome shows what was laid out.
    expect(text({ tab_id: 'tab-1', page_size: '1920x1080', page_zoom: 25, page_viewport: [1600, 1080] })).toBe('1600 × 1080 · 25%');
    expect(text({ tab_id: 'tab-1', page_size: 'scale', page_zoom: 50 })).toBe('50%');
    expect(text({ tab_id: 'tab-1' })).toBe('');
    expect(text(null)).toBe('');
    // An empty tab has no page to size.
    const { context, showContextMenu } = pageSizeContext({ tab_id: 'tab-1' });
    context.openPageSizeMenu();
    expect(showContextMenu).not.toHaveBeenCalled();
  });

  it('maps Chrome zoom shortcuts in browser chrome and ignores composition and other keys', () => {
    const { context } = pageSizeContext({ tab_id: 'tab-1', display_url: 'https://example.com/' });
    const size = (event: Record<string, unknown>) => context.pageZoomKey({ isComposing: false, keyCode: 0, ...event });
    expect(size({ metaKey: true, key: '=' })).toBe('zoom_in');
    expect(size({ metaKey: true, key: '+' })).toBe('zoom_in');
    expect(size({ metaKey: true, key: '-' })).toBe('zoom_out');
    expect(size({ metaKey: true, key: '0' })).toBe('auto');
    expect(size({ ctrlKey: true, key: '=' })).toBe('');
    expect(size({ metaKey: true, key: '=', isComposing: true })).toBe('');
    expect(size({ metaKey: true, key: '=', keyCode: 229 })).toBe('');
    expect(size({ metaKey: true, altKey: true, key: '=' })).toBe('');
    expect(size({ key: '=' })).toBe('');
    context.navigator.platform = 'Win32';
    expect(size({ ctrlKey: true, key: '=' })).toBe('zoom_in');
    expect(size({ metaKey: true, key: '=' })).toBe('');
  });

  it('settles visibility mutations so the renderer can finish booting and accept input', () => {
    const start = webAssistSource.indexOf('  function syncVisibility() {');
    const end = webAssistSource.indexOf('  function scheduleLayout()', start);
    const pending: Array<() => void> = [];
    let hidden = false;
    const shell = {
      get hidden() { return hidden; },
      set hidden(value) { hidden = value; pending.push(() => context.syncVisibility()); },
    };
    const context = vm.createContext({
      layoutRevision: 0,
      hideNativeView: () => context.window.orkas.invoke('webAssist.layout', { visible: false }),
      shell, selectedTab: () => null, panelOpen: false, panelTab: 'files',
      activeView: 'new-chat', activeCid: '', nativeVisible: false, nativeTabId: '', currentState: null,
    });
    visibilityLayers(context);
    vm.runInContext(webAssistSource.slice(start, end), context);
    context.syncVisibility();
    // Browsers enqueue an attribute mutation even when a setter repeats its
    // current value. A bounded drain detects starvation without hanging CI.
    for (let i = 0; i < 10 && pending.length; i++) pending.shift()!();
    expect(shell.hidden).toBe(true);
    expect(pending).toHaveLength(0);
  });

  it('lays out a newly selected native tab even when the previous tab was visible', () => {
    const start = webAssistSource.indexOf('  function syncVisibility() {');
    const end = webAssistSource.indexOf('  function scheduleLayout()', start);
    let layoutCalls = 0;
    const context = vm.createContext({
      layoutRevision: 0,
      hideNativeView: () => context.window.orkas.invoke('webAssist.layout', { visible: false }),
      shell: { hidden: false },
      selectedTab: () => ({ tab_id: 'new-tab', display_url: 'https://example.com/new' }),
      panelOpen: true,
      panelTab: 'browser',
      activeView: 'conversation',
      activeCid: 'c1',
      panelResizing: false,
      nativeVisible: true,
      nativeTabId: 'old-tab',
      currentState: { open: true, active_tab_id: 'new-tab' },
      modalIsOpen: () => false,
      scheduleLayout: () => { layoutCalls += 1; },
      window: { orkas: { invoke: () => Promise.resolve({ ok: true }) } },
      log: { warn() {} },
    });
    visibilityLayers(context);
    vm.runInContext(webAssistSource.slice(start, end), context);
    context.syncVisibility();
    expect(context.nativeVisible).toBe(true);
    expect(context.nativeTabId).toBe('new-tab');
    expect(layoutCalls).toBe(1);
  });

  it('keeps the page visible and schedules its new bounds throughout a resize', () => {
    const start = webAssistSource.indexOf('  function syncVisibility() {');
    const end = webAssistSource.indexOf('  function scheduleLayout()', start);
    const resizeStart = webAssistSource.indexOf('  function setResizing(');
    const resizeEnd = webAssistSource.indexOf('  function isOpen()', resizeStart);
    const invoke = vi.fn(async () => ({ ok: true }));
    const scheduleLayout = vi.fn();
    const context = vm.createContext({
      layoutRevision: 0,
      hideNativeView: () => context.window.orkas.invoke('webAssist.layout', { visible: false }),
      shell: { hidden: false }, selectedTab: () => ({ tab_id: 'tab', display_url: 'https://example.com' }),
      panelOpen: true, panelTab: 'browser', activeView: 'conversation', activeCid: 'c1',
      nativeVisible: true, nativeTabId: 'tab', currentState: { open: true, active_tab_id: 'tab' },
      modalIsOpen: () => false, scheduleLayout, window: { orkas: { invoke } },
    });
    visibilityLayers(context);
    vm.runInContext(webAssistSource.slice(start, end) + webAssistSource.slice(resizeStart, resizeEnd), context);
    context.setResizing(true);
    expect(context.nativeVisible).toBe(true);
    expect(scheduleLayout).toHaveBeenCalledOnce();
    context.setResizing(false);
    expect(context.nativeVisible).toBe(true);
    expect(scheduleLayout).toHaveBeenCalledTimes(2);
    expect(invoke).not.toHaveBeenCalled();
  });

  it.each([
    { reason: 'closed details', open: false, tab: 'browser', modal: false, resizing: false },
    { reason: 'Files selected', open: true, tab: 'files', modal: false, resizing: false },
    { reason: 'Attachments selected', open: true, tab: 'attachments', modal: false, resizing: false },
    { reason: 'overlapping layer open', open: true, tab: 'browser', modal: true, resizing: false },
  ])('hides native content for $reason and restores it without closing the browser session', async (scenario) => {
    const start = webAssistSource.indexOf('  function syncVisibility() {');
    const end = webAssistSource.indexOf('  function scheduleLayout()', start);
    const invoke = vi.fn(async () => ({ ok: true }));
    const scheduleLayout = vi.fn();
    const context = vm.createContext({
      layoutRevision: 0,
      hideNativeView: () => context.window.orkas.invoke('webAssist.layout', { visible: false }),
      shell: { hidden: false },
      selectedTab: () => ({ tab_id: 'tab-1', display_url: 'https://example.com/setup' }),
      panelOpen: scenario.open, panelTab: scenario.tab, panelResizing: scenario.resizing,
      activeView: 'conversation', activeCid: 'c1', nativeVisible: true, nativeTabId: 'tab-1',
      currentState: { open: true, active_tab_id: 'tab-1' },
      modalIsOpen: () => scenario.modal, scheduleLayout, showTrigger: '', panelReason: '',
      window: { orkas: { invoke } }, log: { warn() {} },
    });
    visibilityLayers(context);
    context.occluded = scenario.modal;
    vm.runInContext(webAssistSource.slice(start, end), context);
    context.syncVisibility();
    context.syncVisibility(); // Repeated page/status events must settle.
    if (scenario.modal) expect(invoke).not.toHaveBeenCalled();
    else expect(invoke).toHaveBeenCalledExactlyOnceWith('webAssist.layout', { visible: false });
    expect(context.nativeVisible).toBe(false);
    expect(scheduleLayout).not.toHaveBeenCalled();
    expect(context.currentState.open).toBe(true);
    context.panelOpen = true;
    context.panelTab = 'browser';
    context.panelResizing = false;
    context.occluded = false;
    context.syncVisibility();
    expect(context.shell.hidden).toBe(false);
    expect(context.nativeVisible).toBe(true);
    expect(context.nativeTabId).toBe('tab-1');
    expect(scheduleLayout).toHaveBeenCalledOnce();
    // Hiding is layout-only: no close, navigation, or loss of browser state.
    expect(invoke).toHaveBeenCalledTimes(scenario.modal ? 0 : 1);
  });

  it('loads trusted browser chrome after icons and before connector callers', () => {
    const iconsIndex = indexSource.indexOf('./modules/icons.js');
    const webAssistIndex = indexSource.indexOf('./modules/web-assist.js');
    const connectorsIndex = indexSource.indexOf('./modules/connectors.js');
    expect(iconsIndex).toBeGreaterThan(-1);
    expect(webAssistIndex).toBeGreaterThan(iconsIndex);
    expect(connectorsIndex).toBeGreaterThan(webAssistIndex);
    expect(styleSource).toContain('.web-assist-native-host');
    expect(indexSource).toContain('data-info-tab="browser"');
    expect(indexSource).toContain('id="conversation-info-resize"');
  });

  it('offers only the supported task-detail destinations in the shipped page', () => {
    // A leftover Tasks tab renders the Files empty state under the wrong label.
    // Read the real page: synthetic controller fixtures cannot catch that drift.
    const tabs = [...indexSource.matchAll(/<button\b[^>]*\bdata-info-tab="([^"]+)"[^>]*>/g)];
    expect(tabs.map((match) => match[1])).toEqual(['files', 'attachments', 'browser']);
    expect(tabs.filter((match) => /\bis-active\b/.test(match[0])).map((match) => match[1])).toEqual(['files']);
  });

  it('keeps the current URL in main when opening the system browser', () => {
    expect(webAssistSource).toContain("invoke('webAssist.openExternal', {})");
    expect(webAssistSource).not.toMatch(/webAssist\.openExternal'\s*,\s*\{\s*url/);
    expect(preloadSource).toContain("'web-assist:'");
  });

  it('wires task browser chrome while keeping user guide clicks external', () => {
    const userClickStart = connectorsSource.indexOf("guideBtn.addEventListener('click'");
    const userClickEnd = connectorsSource.indexOf("document.addEventListener('keydown'", userClickStart);
    const userClickBlock = connectorsSource.slice(userClickStart, userClickEnd);
    expect(webAssistSource).toContain('setPanelState,');
    expect(webAssistSource).toContain('setResizing,');
    expect(webAssistSource).toContain("invoke('webAssist.addTab'");
    expect(webAssistSource).toContain("invoke('webAssist.navigateTo'");
    expect(webAssistSource).toContain("invoke('webAssist.closeTab'");
    expect(webAssistSource).toContain("invoke('webAssist.setContext'");
    expect(webAssistSource).toContain('inputmode="search"');
    expect(userClickBlock).toContain("window.orkas.invoke('auth.openExternal', { url })");
    expect(userClickBlock).not.toContain('WebAssist');
    expect(webAssistSource).toContain("onPushEvent('web-assist:show'");
    expect(webAssistSource).toContain('assistantStatusText(tab)');
  });

  it('reuses Commander app navigation to begin unconfigured connector guidance', () => {
    const conversationSource = fs.readFileSync(path.join(rendererRoot, 'modules/conversation.js'), 'utf8');
    expect(connectorsSource).toContain('window.openConnectorSetupById = async function');
    expect(conversationSource).toContain('window.openConnectorSetupById(req.target_id)');
  });

  it('ships every visible Web Assist label in all renderer locales', () => {
    for (const language of ['en', 'zh', 'ja', 'pt']) {
      const table = JSON.parse(fs.readFileSync(path.join(rendererRoot, `locales/${language}.json`), 'utf8'));
      for (const key of [
        'web_assist.title',
        'web_assist.new_tab',
        'web_assist.add_tab',
        'web_assist.close_tab',
        'web_assist.address_placeholder',
        'web_assist.empty_title',
        'web_assist.empty_hint',
        'web_assist.add_tab_failed',
        'web_assist.invalid_url',
        'web_assist.resize',
        'conversation_info.resize',
        'conversation_info.tab_browser',
        'web_assist.back',
        'web_assist.forward',
        'web_assist.reload',
        'web_assist.open_external',
        'web_assist.close',
        'web_assist.loading',
        'web_assist.assistant_ready',
        'web_assist.assistant_observing',
        'web_assist.assistant_acting',
        'web_assist.assistant_waiting',
        'web_assist.page_load_failed',
        'web_assist.page_unresponsive',
        'web_assist.download_blocked',
        'web_assist.download_unavailable',
        'chat.process.action_view_file',
        'chat.preview_reveal_title',
        'web_assist.open_failed',
        'web_assist.open_external_failed',
        'web_assist.close_failed',
        'web_assist.permissions',
        'web_assist.permissions_reset',
        'web_assist.annotate_exit',
        'web_assist.waiting_for_you',
        'web_assist.page_dialog_title',
        'common.more',
        'sidebar.bucket.today',
        'sidebar.bucket.yesterday',
      ]) {
        expect(table[key], `${language}:${key}`).toBeTruthy();
      }
    }
  });
});


describe('Browser assistant status wording', () => {
  it.each(['en', 'zh', 'fallback'])('distinguishes idle control from reading, acting and waiting (%s)', language => {
    const messages = language === 'fallback' ? {} : JSON.parse(fs.readFileSync(path.join(rendererRoot, 'locales', language + '.json'), 'utf8'));
    const context = vm.createContext({ label: (key: string, fallback: string) => messages[key] || fallback });
    const start = webAssistSource.indexOf('  function assistantStatusText(');
    vm.runInContext(webAssistSource.slice(start, webAssistSource.indexOf('  function rememberMainActiveTab(', start)), context);
    const expected = language === 'zh'
      ? ['AI 可操作此页面', 'AI 正在读取此页面…', 'AI 正在操作此页面…', 'AI 正在等待页面变化…']
      : ['AI can operate this page', 'AI is reading this page…', 'AI is operating this page…', 'AI is waiting for the page to change…'];
    for (const [index, assistant_action] of ['', 'observing', 'acting', 'waiting'].entries()) {
      expect(context.assistantStatusText({ assistant_controlled: true, assistant_action })).toBe(expected[index]);
      expect(context.assistantStatusText({ assistant_controlled: false, assistant_action })).toBe('');
      const user = context.assistantStatusText({ user_controlled: true, assistant_controlled: true, assistant_action });
      expect(user).toBe(language === 'zh' ? '你正在操作此页面，停止操作后 AI 将自动继续' : 'You are using this page; AI will resume after you stop');
    }
  });
});

// 2026-11-28 browser redesign (requester-approved design and copy): states
// in the chrome are told apart, and nothing the page area shows moves the page.
describe('browser chrome states', () => {
  function el(extra: Record<string, unknown> = {}) {
    const classes = new Set<string>();
    return {
      hidden: false, textContent: '', innerHTML: '', title: '', dataset: {} as Record<string, string>, classes,
      classList: {
        toggle: (name: string, on: boolean) => { if (on) classes.add(name); else classes.delete(name); },
        contains: (name: string) => classes.has(name),
      },
      ...extra,
    };
  }

  function chromeContext() {
    const host = el(); const rest = el();
    const handback = el();
    const context: any = vm.createContext({
      annotating: null, addressDirty: false, URL,
      label: (_key: string, fallback: string) => fallback,
      icon: (name: string, cls = 'ui-icon') => `${name}|${cls}`,
      stripEl: el(), stripIconEl: el(), statusEl: el(), annotateExitBtn: el(),
      shell: el({ clientWidth: 580, querySelector: () => handback }),
      addressForm: el(), addressIconEl: el(), addressInput: { value: '' },
      addressDisplayEl: { firstElementChild: host, lastElementChild: rest },
      document: { activeElement: null },
    });
    vm.runInContext(webAssistSource.slice(webAssistSource.indexOf('  /** Leading tab state:'),
      webAssistSource.indexOf('  function rememberMainActiveTab(')) + webAssistSource.slice(
      webAssistSource.indexOf('  /** One line under the toolbar,'), webAssistSource.indexOf('  function renderState(state) {')), context);
    return { context, handback, host, rest };
  }

  it('keeps one status line in the existing order and offers hand-back whenever the user holds the page', () => {
    const { context, handback } = chromeContext();
    const strip = (tab: any, size = '') => {
      context.renderStrip(tab, size);
      return [context.stripEl.hidden, context.stripEl.dataset.kind, context.stripIconEl.dataset.icon, context.statusEl.textContent, handback.hidden];
    };
    expect(strip({ assistant_controlled: true, assistant_action: 'acting' })).toEqual([false, 'running', 'loader', 'AI is operating this page…', true]);
    expect(context.stripIconEl.innerHTML).toBe('loader|ui-icon web-assist-spin');
    expect(strip({ assistant_controlled: true })).toEqual([false, 'idle', 'sparkles', 'AI can operate this page', true]);
    // Loading outranks user control, as before; the hand-back button stays.
    expect(strip({ assistant_controlled: true, user_controlled: true, loading: true })).toEqual([false, 'running', 'loader', 'Loading…', false]);
    expect(strip({ assistant_controlled: true, user_controlled: true })[1]).toBe('user');
    expect(strip({ assistant_controlled: true, error_code: 'download_blocked' }).slice(1, 4)).toEqual(['warning', 'warning', 'Downloads are not available here']);
    // A failed page explains itself in the page area, not in this line.
    expect(strip({ assistant_controlled: true, error_code: 'page_load_failed' })[1]).toBe('idle');
    // A tab the user opened has no line until something is happening there.
    expect(strip({})).toEqual([true, '', '', '', true]);
    expect(strip({}, '390 × 844 · 75%').slice(0, 2)).toEqual([false, '']);
    context.annotating = { tabId: 'tab-1' };
    expect(strip({ assistant_controlled: true, assistant_action: 'acting' }).slice(1, 3)).toEqual(['annotate', 'edit-pencil']);
    expect(context.annotateExitBtn.hidden).toBe(false);
    context.annotating = null;
    strip({ assistant_controlled: true });
    expect(context.annotateExitBtn.hidden).toBe(true);
  });

  it('marks busy, AI-controlled and plain tabs, rewriting the icon only when its kind changes', () => {
    const { context } = chromeContext();
    let writes = 0;
    let markup = '';
    const glyph: any = { dataset: {}, title: '' };
    Object.defineProperty(glyph, 'innerHTML', { get: () => markup, set: (value) => { writes++; markup = value; } });
    context.renderTabGlyph(glyph, { loading: true });
    expect([glyph.dataset.kind, glyph.innerHTML]).toEqual(['busy', 'loader|ui-icon web-assist-spin']);
    context.renderTabGlyph(glyph, { assistant_controlled: true, assistant_action: 'observing' });
    expect(writes).toBe(1);
    context.renderTabGlyph(glyph, { assistant_controlled: true });
    expect([glyph.dataset.kind, glyph.innerHTML, glyph.title]).toEqual(['ai', 'sparkles|ui-icon', 'AI can operate this page']);
    context.renderTabGlyph(glyph, {});
    expect([glyph.dataset.kind, glyph.innerHTML, glyph.title]).toEqual(['', '', '']);
  });

  it.each([
    ['https://shop.example.com/orders?id=1#items', 'shop.example.com', '/orders?id=1#items'],
    ['http://127.0.0.1:62300/', '127.0.0.1:62300', ''],
    ['https://example.com/%E8%AE%A2%E5%8D%95?q=%E5%8F%91%E8%B4%A7', 'example.com', '/订单?q=发货'],
    ['https://example.com/%E0%A4%A', 'example.com', '/%E0%A4%A'],
    ['about:blank', 'about:blank', ''],
  ])('reads %s as the site and the rest of the address', (value, site, rest) => {
    const { context, host, rest: restEl } = chromeContext();
    context.addressInput.value = value;
    context.renderAddressDisplay({ display_url: value });
    expect(context.addressForm.classes.has('is-formatted')).toBe(true);
    expect([host.textContent, restEl.textContent]).toEqual([site, rest]);
    expect(context.addressIconEl.dataset.icon).toBe('globe');
  });

  it('shows the editable address while focused, edited or empty', () => {
    const { context } = chromeContext();
    context.addressInput.value = 'https://example.com/a';
    context.document.activeElement = context.addressInput;
    context.renderAddressDisplay({ display_url: 'https://example.com/a' });
    expect(context.addressForm.classes.has('is-formatted')).toBe(false);
    context.document.activeElement = null;
    context.addressDirty = true;
    context.renderAddressDisplay({ display_url: 'https://example.com/a' });
    expect(context.addressForm.classes.has('is-formatted')).toBe(false);
    context.addressDirty = false;
    context.addressInput.value = '';
    context.renderAddressDisplay(null);
    expect(context.addressForm.classes.has('is-formatted')).toBe(false);
    expect(context.addressIconEl.dataset.icon).toBe('search');
  });

  it.each([[580, false], [480, false], [479, true], [400, true], [0, false]])('folds page actions into More in a %ipx browser: %s', (width, compact) => {
    const { context } = chromeContext();
    context.shell.clientWidth = width;
    context.applyCompactLayout();
    expect(context.shell.classes.has('is-compact')).toBe(compact);
  });
});

// 2026-11-28 (requester-approved, browser review item 9): Annotate and Add to
// chat put a capture into this task's chat input as one attachment chip plus
// one line the user finishes. The Chinese line format is the approved one.
describe('bringing the browser page into the chat input', () => {
  const labelSource = webAssistSource.slice(webAssistSource.indexOf('  function label('), webAssistSource.indexOf('  function setButtonCopy('));
  const captureSource = webAssistSource.slice(webAssistSource.indexOf('  // ── Bringing the page into this task\'s chat ──'),
    webAssistSource.indexOf('  async function openExternal() {'));
  const zh: Record<string, string> = {
    'web_assist.page_line': '【网页】{title}（{url}）',
    'web_assist.annotation_element_line': '【网页标注 {n}】{title}（{url}）中的{target}：',
    'web_assist.annotation_area_line': '【网页标注 {n}】{title}（{url}）中框选的区域：',
    'web_assist.target_labeled': '{type}“{label}”',
    'web_assist.target_button': '按钮',
    'web_assist.target_element': '元素',
    'web_assist.add_to_chat_failed': '无法把这个页面添加到对话。',
  };
  function harness(table: Record<string, string> = {}) {
    let text = '';
    const invoke = vi.fn();
    const context: any = vm.createContext({
      t: (key: string, vars?: Record<string, unknown>) => {
        const raw = table[key] ?? key;
        return vars ? raw.replace(/\{(\w+)\}/g, (m, name) => (vars[name] != null ? String(vars[name]) : m)) : raw;
      },
      document: { getElementById: (id: string) => (id === 'chat-input' ? {} : null) },
      composerText: () => text,
      composerSetText: (_id: string, next: string) => { text = next; },
      composerSetSelection: vi.fn(), composerNotify: vi.fn(), _composerApi: () => ({ focus: vi.fn() }),
      uiToast: vi.fn(), log: { warn: vi.fn() }, renderState: vi.fn(),
      activeCid: 'task-a', activeView: 'conversation', currentState: null, annotating: null,
      addToChatBtn: { disabled: false },
      _chatAttachBeginOperation: () => () => {},
      _queueAttachmentOptions: () => ({}),
      selectedTab: () => ({ tab_id: 'tab-1', display_url: 'https://shop.example.com/orders' }),
      window: {
        orkas: { invoke },
        addChatDraftAttachment: vi.fn(),
        chatDraftAttachmentNames: vi.fn(() => [] as string[]),
      },
    });
    vm.runInContext(`let annotating = null;\n${labelSource}\n${captureSource}`, context);
    return { context, invoke, text: () => text, setText: (value: string) => { text = value; } };
  }

  it('writes the approved line for an element, an area and a whole page', () => {
    const { context } = harness(zh);
    const element = { kind: 'element', title: '订单管理', display_url: 'https://shop.example.com/orders', target: { type: 'button', label: '发货' } };
    expect(context.captureLine(element, 1)).toBe('【网页标注 1】订单管理（shop.example.com/orders）中的按钮“发货”：');
    expect(context.captureLine({ ...element, kind: 'area', target: undefined }, 2)).toBe('【网页标注 2】订单管理（shop.example.com/orders）中框选的区域：');
    expect(context.captureLine({ kind: 'page', title: '', display_url: 'http://localhost:5173/' }, 0)).toBe('【网页】localhost:5173（localhost:5173）');
    // An unknown or unlabeled target falls back to the generic noun.
    expect(context.captureLine({ ...element, target: { type: 'script', label: '' } }, 3)).toBe('【网页标注 3】订单管理（shop.example.com/orders）中的元素：');
    const en = harness().context;
    expect(en.captureLine(element, 1)).toBe('[Page note 1] button "发货" on 订单管理 (shop.example.com/orders): ');
  });

  // 2026-11-30 (requested): an element note carries its CSS selector, a
  // literal in every language, so the Agent can find it in the page source.
  // A local page reads as its file.
  it('adds the element selector as code and names a local page by its file', () => {
    const { context } = harness(zh);
    const element = { kind: 'element', title: '订单管理', display_url: 'https://shop.example.com/orders',
      target: { type: 'button', label: '发货', selector: '#orders > button.ship:nth-of-type(2)' } };
    expect(context.captureLine(element, 1)).toBe('【网页标注 1】订单管理（shop.example.com/orders）中的按钮“发货” `#orders > button.ship:nth-of-type(2)`：');
    expect(harness().context.captureLine(element, 1))
      .toBe('[Page note 1] button "发货" `#orders > button.ship:nth-of-type(2)` on 订单管理 (shop.example.com/orders): ');
    // A selector that would break the code span is left out.
    expect(context.captureLine({ ...element, target: { type: 'element', label: '', selector: 'div[title="`x`"]' } }, 2))
      .toBe('【网页标注 2】订单管理（shop.example.com/orders）中的元素：');
    const local = { kind: 'element', title: '', display_url: '/Users/user/design/landing page.html', target: { type: 'heading', label: '', selector: 'h1' } };
    expect(harness({ ...zh, 'web_assist.target_heading': '标题' }).context.captureLine(local, 3))
      .toBe('【网页标注 3】landing page.html（/Users/user/design/landing page.html）中的标题 `h1`：');
    expect(context.captureLine({ kind: 'page', title: '', display_url: 'C:\\Work\\site\\index.html' }, 0))
      .toBe('【网页】index.html（C:\\Work\\site\\index.html）');
  });

  it('numbers annotations after the ones already in the input', () => {
    const { context } = harness();
    expect(context.nextAnnotationNumber('task-a')).toBe(1);
    context.window.chatDraftAttachmentNames.mockReturnValue(['page-annotation-1.png', 'page-annotation-3 (1).png', 'notes.pdf']);
    expect(context.nextAnnotationNumber('task-a')).toBe(4);
    context.window.chatDraftAttachmentNames.mockReturnValue(['page-annotation-99.png']);
    expect(context.nextAnnotationNumber('task-a')).toBe(99);
  });

  it('appends the line on its own line after what the user already wrote', () => {
    const h = harness();
    expect(h.context.appendToChatInput('LINE')).toBe(true);
    expect(h.text()).toBe('LINE');
    h.setText('Please fix these');
    h.context.appendToChatInput('LINE');
    expect(h.text()).toBe('Please fix these\nLINE');
    h.setText('First\n');
    h.context.appendToChatInput('LINE');
    expect(h.text()).toBe('First\nLINE');
    expect(h.context.composerNotify).toHaveBeenCalledTimes(3);
  });

  it.each(['toggleAnnotate', 'addPageToChat'])('guards %s like a file import until capture settles', async action => {
    const h = harness();
    const release = vi.fn();
    h.context._chatAttachBeginOperation = vi.fn().mockReturnValueOnce(null).mockReturnValue(release);
    h.context._queueAttachmentOptions = () => ({ displacedNames: ['other.png'] });
    await h.context[action]();
    expect(h.invoke).not.toHaveBeenCalled();
    expect(h.context.uiToast).toHaveBeenCalled();
    h.invoke.mockResolvedValueOnce({ ok: false, code: 'capture_failed' });
    await h.context[action]();
    expect(h.invoke.mock.calls[0][1]).toMatchObject({ conversationId: 'task-a', displacedNames: ['other.png'] });
    expect(release).toHaveBeenCalledOnce();
    expect(h.context.window.addChatDraftAttachment).not.toHaveBeenCalled();
  });

  it('adds a picked element as a chip and a line, and nothing when the pick is cancelled', async () => {
    const h = harness(zh);
    h.invoke.mockResolvedValueOnce({ ok: true, kind: 'element', title: '订单管理', display_url: 'https://shop.example.com/orders',
      target: { type: 'button', label: '发货' }, info: { name: 'page-annotation-1.png', kind: 'image', bytes: 10 } });
    await h.context.toggleAnnotate();
    expect(h.invoke).toHaveBeenCalledWith('webAssist.annotate', { conversationId: 'task-a', tabId: 'tab-1', number: 1 });
    expect(h.context.window.addChatDraftAttachment).toHaveBeenCalledWith('task-a', { name: 'page-annotation-1.png', kind: 'image', bytes: 10 });
    expect(h.text()).toBe('【网页标注 1】订单管理（shop.example.com/orders）中的按钮“发货”：');

    h.invoke.mockResolvedValueOnce({ ok: true, cancelled: true });
    await h.context.toggleAnnotate();
    expect(h.context.window.addChatDraftAttachment).toHaveBeenCalledTimes(1);
  });

  it('tells the user when the page could not be added, with the store\'s own reason for its limits', async () => {
    const h = harness(zh);
    h.invoke.mockResolvedValueOnce({ ok: false, code: 'capture_failed', error: 'The page could not be captured.' });
    await h.context.addPageToChat();
    expect(h.context.uiToast).toHaveBeenLastCalledWith('无法把这个页面添加到对话。', { variant: 'warning' });
    h.invoke.mockResolvedValueOnce({ ok: false, code: 'too_many_attachments', error: '每条消息最多 20 个附件。' });
    await h.context.addPageToChat();
    expect(h.context.uiToast).toHaveBeenLastCalledWith('每条消息最多 20 个附件。', { variant: 'warning' });
    h.invoke.mockResolvedValueOnce({ ok: false, code: 'something_new', error: 'x' });
    await h.context.addPageToChat();
    expect(h.context.window.addChatDraftAttachment).not.toHaveBeenCalled();
    expect(h.text()).toBe('');
  });
});

// 2026-11-28 (browser review item 10; the requester delegated the design):
// shortcuts typed in the browser chrome match those main forwards from the
// page, and find runs as one session per selected tab.
describe('browser shortcuts and find in the browser chrome', () => {
  const shortcutSource = webAssistSource.slice(webAssistSource.indexOf('  // ── Browser shortcuts and find (Chrome\'s bindings) ──'),
    webAssistSource.indexOf('  async function openExternal() {'));
  function harness(platform = 'MacIntel') {
    const invoke = vi.fn(async () => ({ ok: true }));
    const findInput: any = { value: '', focus: vi.fn(), select: vi.fn() };
    const context: any = vm.createContext({
      navigator: { platform }, setTimeout, clearTimeout,
      window: { orkas: { invoke } }, log: { warn: vi.fn() },
      label: (_key: string, fallback: string) => fallback,
      activeView: 'conversation', activeCid: 'task-a', activeTabByCid: new Map(),
      selectedTab: () => ({ tab_id: 'tab-1', display_url: 'https://shop.example.com/' }),
      addressInput: { focus: vi.fn(), select: vi.fn() },
      addTab: vi.fn(), closeTab: vi.fn(), navigate: vi.fn(), renderState: vi.fn(),
      findEl: { hidden: true }, findInput, findCountEl: { textContent: '' },
    });
    vm.runInContext(`let finding = null;\n${shortcutSource}`, context);
    return { context, invoke, findInput };
  }
  const key = (k: string, code: string, mods: Record<string, boolean> = {}) => ({ key: k, code, isComposing: false, keyCode: 0, ...mods });

  it('matches main\'s bindings for every listed key on both platforms', async () => {
    const { webAssistShortcut } = await import('../../src/main/features/web_assist_shortcuts');
    const keys = [['t', 'KeyT'], ['w', 'KeyW'], ['l', 'KeyL'], ['r', 'KeyR'], ['f', 'KeyF'], ['g', 'KeyG'], ['a', 'KeyA'], ['[', 'BracketLeft'],
      [']', 'BracketRight'], ['ArrowLeft', 'ArrowLeft'], ['ArrowRight', 'ArrowRight'], ['F5', 'F5'], ['F3', 'F3'], ['е', 'KeyT']];
    const mods = [{}, { metaKey: true }, { ctrlKey: true }, { altKey: true }, { shiftKey: true }, { metaKey: true, shiftKey: true },
      { ctrlKey: true, shiftKey: true }, { metaKey: true, ctrlKey: true }, { altKey: true, shiftKey: true }, { ctrlKey: true, altKey: true }];
    for (const [platform, mainPlatform] of [['MacIntel', 'darwin'], ['Win32', 'win32']]) {
      const { context } = harness(platform);
      for (const [k, code] of keys) for (const m of mods) {
        const event = key(k, code, m);
        const expected = webAssistShortcut({ type: 'keyDown', key: k, code, meta: !!(m as any).metaKey, control: !!(m as any).ctrlKey,
          alt: !!(m as any).altKey, shift: !!(m as any).shiftKey }, mainPlatform) || '';
        expect(context.browserShortcutKey(event), `${platform} ${k} ${JSON.stringify(m)}`).toBe(expected);
      }
      expect(context.browserShortcutKey({ ...key('t', 'KeyT', { metaKey: true, ctrlKey: platform !== 'MacIntel' }), isComposing: true })).toBe('');
      expect(context.browserShortcutKey({ ...key('t', 'KeyT', { metaKey: true }), keyCode: 229 })).toBe('');
    }
  });

  it('runs each shortcut on the selected tab of this task', async () => {
    const { context, invoke } = harness();
    context.runShortcut('new_tab');
    context.runShortcut('close_tab');
    context.runShortcut('reload');
    context.runShortcut('focus_address');
    expect(context.addTab).toHaveBeenCalledOnce();
    expect(context.closeTab).toHaveBeenCalledWith('tab-1');
    expect(context.navigate).toHaveBeenCalledWith('reload');
    expect(context.addressInput.select).toHaveBeenCalledOnce();
    invoke.mockResolvedValueOnce({ ok: true, reopened: true, state: { active_tab_id: 'tab-2' } } as any);
    context.runShortcut('reopen_tab');
    await vi.waitFor(() => expect(context.renderState).toHaveBeenCalledWith({ active_tab_id: 'tab-2' }));
    expect(invoke).toHaveBeenCalledWith('webAssist.reopenTab', { conversationId: 'task-a' });
    // Nothing acts outside a task.
    context.activeView = 'settings';
    context.runShortcut('close_tab');
    expect(context.closeTab).toHaveBeenCalledOnce();
  });

  it('finds as one session: new search on typing, next and previous, counts, and stop on close', () => {
    vi.useFakeTimers();
    try {
      const { context, invoke, findInput } = harness();
      context.runShortcut('find');
      expect(context.findEl.hidden).toBe(false);
      expect(findInput.focus).toHaveBeenCalled();
      findInput.value = 'order';
      context.scheduleFind();
      vi.advanceTimersByTime(150);
      expect(invoke).toHaveBeenLastCalledWith('webAssist.find', { tabId: 'tab-1', text: 'order', forward: true, newSearch: true });
      context.stepFind(true);
      expect(invoke).toHaveBeenLastCalledWith('webAssist.find', { tabId: 'tab-1', text: 'order', forward: true, newSearch: false });
      context.runShortcut('find_previous');
      expect(invoke).toHaveBeenLastCalledWith('webAssist.find', { tabId: 'tab-1', text: 'order', forward: false, newSearch: false });
      context.showFindResult({ tab_id: 'tab-1', active: 2, matches: 5, final: true });
      expect(context.findCountEl.textContent).toBe('2/5');
      context.showFindResult({ tab_id: 'other', active: 1, matches: 1, final: true });
      expect(context.findCountEl.textContent).toBe('2/5');
      context.showFindResult({ tab_id: 'tab-1', active: 0, matches: 0, final: true });
      expect(context.findCountEl.textContent).toBe('No results');
      context.closeFind();
      expect(context.findEl.hidden).toBe(true);
      expect(invoke).toHaveBeenLastCalledWith('webAssist.stopFind', { tabId: 'tab-1' });
      expect(vm.runInContext('finding', context)).toBe(null);
    } finally {
      vi.useRealTimers();
    }
  });
});

// 2026-11-28 (browser review item 12): address-bar suggestions from local
// history. Typing asks once after a pause, a stale answer is dropped, arrows
// cycle through the typed text and each suggestion, Enter opens the choice.
describe('address-bar history suggestions', () => {
  const source = webAssistSource.slice(webAssistSource.indexOf('  // ── Address-bar suggestions from local browsing history ──'),
    webAssistSource.indexOf('  // ── Browser shortcuts and find (Chrome\'s bindings) ──'));
  function harness() {
    const invoke = vi.fn();
    const addressInput: any = { value: '', setAttribute: vi.fn(), getBoundingClientRect: () => ({ left: 0, bottom: 0, width: 300 }) };
    const context: any = vm.createContext({
      setTimeout, clearTimeout, window: { orkas: { invoke } }, document: { activeElement: addressInput },
      addressInput, addressDirty: false, navigateToAddress: vi.fn(), escapeHtml: (v: string) => v, captureAddress: (v: string) => v,
    });
    vm.runInContext(`let suggestEl = null; let suggestions = []; let suggestIndex = -1; let suggestTimer = 0; let suggestRequest = 0;\n${source}`, context);
    context.renderSuggestions = vi.fn();
    return { context, invoke, addressInput, state: (name: string) => vm.runInContext(name, context) };
  }
  const key = (name: string) => ({ key: name, preventDefault: vi.fn() });

  it('asks once after typing pauses and drops an answer to older text', async () => {
    vi.useFakeTimers();
    try {
      const { context, invoke, addressInput, state } = harness();
      let answer!: (value: unknown) => void;
      invoke.mockImplementation(() => new Promise(resolve => { answer = resolve; }));
      addressInput.value = 'sho';
      context.requestSuggestions();
      addressInput.value = 'shop';
      context.requestSuggestions();
      await vi.advanceTimersByTimeAsync(120);
      expect(invoke).toHaveBeenCalledExactlyOnceWith('webAssist.suggest', { query: 'shop' });
      addressInput.value = 'shop orders';
      answer({ ok: true, suggestions: [{ url: 'https://shop.example.com/', title: 'Shop' }] });
      await vi.advanceTimersByTimeAsync(0);
      expect(state('suggestions.length')).toBe(0);
      expect(context.renderSuggestions).not.toHaveBeenCalled();
      addressInput.value = '';
      context.requestSuggestions();
      expect(invoke).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('cycles with the arrow keys, opens the choice with Enter, and closes with Escape', () => {
    const { context, addressInput, state } = harness();
    vm.runInContext(`suggestions = [{ url: 'https://a.example/', title: 'A' }, { url: 'https://b.example/', title: 'B' }];`, context);
    expect(context.suggestKey(key('ArrowDown'))).toBe(true);
    expect(state('suggestIndex')).toBe(0);
    context.suggestKey(key('ArrowDown'));
    context.suggestKey(key('ArrowDown'));
    expect(state('suggestIndex')).toBe(-1);
    context.suggestKey(key('ArrowUp'));
    expect(state('suggestIndex')).toBe(1);
    expect(context.suggestKey(key('Enter'))).toBe(true);
    expect(addressInput.value).toBe('https://b.example/');
    expect(context.navigateToAddress).toHaveBeenCalledOnce();
    expect(state('suggestions.length')).toBe(0);
    vm.runInContext(`suggestions = [{ url: 'https://a.example/', title: 'A' }];`, context);
    // Enter with no choice submits the typed text through the form instead.
    expect(context.suggestKey(key('Enter'))).toBe(false);
    expect(context.suggestKey(key('Escape'))).toBe(true);
    expect(state('suggestions.length')).toBe(0);
  });
});
