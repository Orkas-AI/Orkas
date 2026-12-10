import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

// 2026-11-27 (browser proposal D4): Settings > General "Links in chat" picks
// whether a plain click on a web link in a task opens the Orkas browser or the
// default browser. Main reads the choice at click time; this control shows and
// saves it.
const rendererRoot = resolve(__dirname, '../../src/renderer');
const settingsSource = readFileSync(resolve(rendererRoot, 'modules/settings.js'), 'utf8');
const htmlSource = readFileSync(resolve(rendererRoot, 'index.html'), 'utf8');
const KEYS = ['title', 'sub', 'orkas', 'default', 'save_failed'].map(key => `settings.chat_links.${key}`);

function loadHarness(invoke: (channel: string, payload?: any) => Promise<any>) {
  const windowListeners = new Map<string, () => void>();
  const selects: any[] = [];
  const toast = vi.fn();
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const sandbox: any = {
    console,
    createLogger: () => logger,
    t: (key: string) => `${sandbox.lang}:${key}`,
    lang: 'en',
    uiToast: toast,
    _aiSelectMount(el: unknown, config: any) {
      const api: any = {
        el, value: config.value, options: config.options, ariaLabel: config.ariaLabel, change: () => {},
        setValue(value: string) { api.value = value; },
        setOptions(options: unknown[]) { api.options = options; },
        setAriaLabel(label: string) { api.ariaLabel = label; },
        onChange(fn: (value: string) => unknown) { api.change = fn; },
      };
      selects.push(api);
      return api;
    },
    document: {
      getElementById: (id: string) => (id === 'settings-chat-links-select' ? { id } : null),
      querySelectorAll: () => [],
    },
    Monitor: { click: vi.fn(), event: vi.fn(), error: vi.fn() },
    window: {
      addEventListener(type: string, listener: () => void) { windowListeners.set(type, listener); },
      Monitor: true,
      orkas: { invoke: vi.fn(invoke) },
    },
    setTimeout, clearTimeout, setInterval, clearInterval, URL,
  };
  vm.runInNewContext(settingsSource, sandbox, { filename: 'settings.js' });
  sandbox._settingsBindChatLinksOnce();
  return { sandbox, select: selects[0], toast, logger, windowListeners, invoke: sandbox.window.orkas.invoke };
}

describe('Settings > General links in chat', () => {
  it('shows the saved choice and saves the user\'s change', async () => {
    let stored = 'default';
    const { sandbox, select, invoke, toast } = loadHarness(async (channel, payload) => {
      if (channel === 'prefs.getChatLinkBrowser') return { ok: true, browser: stored };
      if (channel === 'prefs.setChatLinkBrowser') { stored = payload.browser; return { ok: true, browser: stored }; }
      return { ok: true };
    });
    expect(select.options.map((option: any) => option.value)).toEqual(['orkas', 'default']);
    expect(select.value).toBe('orkas');
    await sandbox._settingsRefreshChatLinks();
    expect(select.value).toBe('default');
    await select.change('orkas');
    expect(invoke).toHaveBeenCalledWith('prefs.setChatLinkBrowser', { browser: 'orkas' });
    expect(stored).toBe('orkas');
    await select.change('anything-else');
    expect(invoke.mock.calls.filter(([channel]: any[]) => channel === 'prefs.setChatLinkBrowser')).toHaveLength(1);
    expect(toast).not.toHaveBeenCalled();
  });

  it('tells the user when the choice was not saved and shows what is still in effect', async () => {
    const { select, toast, logger } = loadHarness(async channel => {
      if (channel === 'prefs.getChatLinkBrowser') return { ok: true, browser: 'orkas' };
      if (channel === 'prefs.setChatLinkBrowser') return { ok: false, code: 'E_WRITE', error: 'disk full' };
      return { ok: true };
    });
    select.setValue('default');
    await select.change('default');
    expect(toast).toHaveBeenCalledExactlyOnceWith('en:settings.chat_links.save_failed', { variant: 'error' });
    expect(select.value).toBe('orkas');
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('disk full');
  });

  it('relabels its options when the language changes', () => {
    const { sandbox, select, windowListeners } = loadHarness(async () => ({ ok: true, browser: 'orkas' }));
    sandbox.lang = 'ja';
    windowListeners.get('i18n-change')!();
    expect(select.options).toEqual([
      { value: 'orkas', label: 'ja:settings.chat_links.orkas' },
      { value: 'default', label: 'ja:settings.chat_links.default' },
    ]);
    expect(select.ariaLabel).toBe('ja:settings.chat_links.title');
  });

  it('sits in the preferences sheet with copy in every renderer locale', () => {
    const row = htmlSource.slice(htmlSource.indexOf('id="settings-chat-links-row"'));
    expect(row.slice(0, 600)).toMatch(/data-i18n="settings\.chat_links\.title"[\s\S]*data-i18n="settings\.chat_links\.sub"[\s\S]*class="ai-select settings-row-select" id="settings-chat-links-select"/);
    const preferences = htmlSource.slice(htmlSource.indexOf('data-i18n="settings.general.preferences_title"'), htmlSource.indexOf('data-i18n="settings.general.agent_title"'));
    expect(preferences).toContain('id="settings-chat-links-row"');
    const locales = readdirSync(resolve(rendererRoot, 'locales')).filter(name => name.endsWith('.json'));
    expect(locales).toHaveLength(19);
    for (const name of locales) {
      const table = JSON.parse(readFileSync(resolve(rendererRoot, 'locales', name), 'utf8'));
      for (const key of KEYS) expect(String(table[key] || '').trim(), `${name} ${key}`).not.toBe('');
    }
  });
});
