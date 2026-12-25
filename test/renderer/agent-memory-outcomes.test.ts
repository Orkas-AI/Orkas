import { readFileSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

const renderer = path.join(__dirname, '../../src/renderer');
const source = readFileSync(path.join(renderer, 'modules/agents.js'), 'utf8');
const locales = Object.fromEntries(['en', 'zh'].map(locale => [locale,
  JSON.parse(readFileSync(path.join(renderer, `locales/${locale}.json`), 'utf8'))]));

function memoryAction(action: 'remove', options: { locale?: 'en' | 'zh'; commander?: boolean } = {}) {
  const locale = options.locale || 'en';
  let click: ((event: any) => Promise<void>) | undefined;
  let removeAttribute = JSON.stringify('Synthetic saved fact');
  const alerts: string[] = [], warnings: any[] = [], events: any[] = [];
  const invoke = vi.fn<(channel: string, payload?: any) => Promise<any>>(async () => ({ ok: true }));
  const host = { innerHTML: '', querySelectorAll: (selector: string) => selector === `[data-agent-memory-${action}]` ? [{
    getAttribute: () => removeAttribute,
    addEventListener: (_type: string, listener: any) => { click = listener; },
  }] : [] };
  const context: any = {
    console, setTimeout, clearTimeout,
    createLogger: () => ({ warn: (...args: any[]) => warnings.push(args), info() {}, error() {} }),
    document: { readyState: 'loading', addEventListener() {}, querySelector: () => null, querySelectorAll: () => [], getElementById: () => null },
    window: { addEventListener() {}, orkas: { invoke }, Monitor: { event: (...args: any[]) => events.push(args) } },
    getLang: () => locale,
    t: (key: string) => locales[locale][key] || key,
    normalizeCatalogSource: (value: string) => value || '',
    uiPrompt: vi.fn(async () => 'Synthetic new fact'),
    uiConfirm: vi.fn(async () => true),
    uiAlert: (message: string) => { alerts.push(message); },
  };
  context.Monitor = context.window.Monitor;
  vm.createContext(context); vm.runInContext(source, context, { filename: 'agents.js' });
  const utils = readFileSync(path.join(renderer, 'modules/utils.js'), 'utf8');
  vm.runInContext(utils.slice(utils.indexOf('function normalizeDisplayText'), utils.indexOf('function pickLocalizedField')), context);
  const refresh = vi.fn(async () => {});
  context.loadAgents = refresh; context._refreshAgentDetail = vi.fn(async () => {});
  context.host = host; context.agent = { agent_id: options.commander ? 'commander' : 'fixture-agent', source: 'custom' };
  vm.runInContext('_wireAgentMemoryControls(host, agent)', context);
  if (!click) throw new Error('Memory action was not wired');
  return { context, invoke, alerts, warnings, events, refresh, run: () => click!({ preventDefault() {} }),
    prepareMemory: async (raw: string) => {
      if (options.commander) {
        invoke.mockResolvedValue({ entries: [raw] });
        await vm.runInContext('_refreshCommanderAgentState()', context);
        context.agent = vm.runInContext('_buildCommanderAgent()', context);
      } else context.agent.profile = { memory: [{ title: raw, source: 'agent_memory' }] };
      context.escapeHtml = (value: string) => String(value).replace(/[&<>"']/g, ch =>
        ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!);
      const section = { style: {}, querySelectorAll: host.querySelectorAll };
      context.document.getElementById = (id: string) => id === 'agents-detail-memory' ? host
        : id === 'agents-detail-memory-section' ? section : null;
      vm.runInContext('_renderAgentDetailMemory(agent, true)', context);
      const attribute = host.innerHTML.match(/data-agent-memory-remove="([^"]*)"/);
      if (!attribute) throw new Error('Memory remove control missing');
      // HTML's standard attribute entity decoding; the native case exercises
      // the browser parser and the real stored-entry deletion independently.
      removeAttribute = attribute[1].replace(/&(?:amp|lt|gt|quot|#39);/g, entity =>
        ({ '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'" })[entity]!);
      invoke.mockClear(); invoke.mockResolvedValue({ ok: true });
    },
    failureText: locales[locale]['memory.error_generic'], fullText: locales[locale]['memory.error_full'] };
}

describe('Agent memory action outcomes', () => {
  for (const commander of [false, true]) {
    it.each(['First line\n  Second line', String.raw`Keep C:\\work\\file, "quoted" & 100% 中文`])
    (`removes the original stored entry without normalizing its selector (commander=${commander}, %j)`, async raw => {
      const h = memoryAction('remove', { commander });
      await h.prepareMemory(raw); await h.run();
      expect(h.invoke).toHaveBeenCalledExactlyOnceWith(commander ? 'memory.remove' : 'agents.memory.remove',
        commander ? { target: 'agent', agentId: 'commander', oldText: raw }
          : { agent_id: 'fixture-agent', old_text: raw });
      expect(h.alerts).toEqual([]);
    });
  }

  it('has the shared recovery message in every registered locale', () => {
    const supported = vm.runInNewContext(readFileSync(path.join(renderer, 'modules/i18n.js'), 'utf8')
      + '; getSupportedLanguages()', { createLogger: () => ({ warn() {} }), window: {} }) as Array<{ code:string }>;
    expect(supported.length).toBeGreaterThan(0);
    for (const { code } of supported) {
      const table = JSON.parse(readFileSync(path.join(renderer, `locales/${code}.json`), 'utf8'));
      expect(typeof table['memory.error_generic'], code).toBe('string');
      expect(table['memory.error_generic'].trim(), code).not.toBe('');
      expect(table['memory.error_generic'], code).not.toBe('memory.error_generic');
    }
  });

  // Since the 2026-11-26 memory redesign the per-Agent memory is read-only
  // to the model; the page keeps only removal.
  for (const action of ['remove'] as const) {
    it.each([
      { locale:'en' as const, thrown:false }, { locale:'zh' as const, thrown:false },
      { locale:'en' as const, thrown:true }, { locale:'zh' as const, thrown:true },
    ])(`${action} hides raw errors ($locale, thrown=$thrown)`, async ({ locale, thrown }) => {
      const h = memoryAction(action, { locale });
      const marker = 'PRIVATE_AGENT_MEMORY_DIAGNOSTIC';
      h.invoke.mockImplementation(async () => { if (thrown) throw new Error(marker); return { ok: false, error: marker }; });
      await h.run();
      expect(h.alerts).toEqual([h.failureText]);
      expect(JSON.stringify([h.alerts, h.events, h.warnings])).not.toContain(marker);
      expect(h.events).toEqual([]);
    });

    it.each(['list', 'detail'])(`${action} preserves a successful write when %s refresh fails`, async phase => {
      const h = memoryAction(action);
      (phase === 'list' ? h.refresh : h.context._refreshAgentDetail).mockRejectedValue(new Error('PRIVATE_REFRESH_DIAGNOSTIC'));
      await h.run();
      expect(h.alerts).toEqual([]);
      expect(h.events).toEqual([]);
      expect(h.warnings).toEqual([['agent memory refresh failed', { error_code: 'refresh_failed' }]]);
    });

    it.each([null, undefined])(`${action} reports a missing IPC reply without refreshing (%s)`, async response => {
      const h = memoryAction(action); h.invoke.mockResolvedValue(response); await h.run();
      expect(h.alerts).toEqual([h.failureText]); expect(h.refresh).not.toHaveBeenCalled();
      expect(h.events).toEqual([]);
    });

    it(`${action} preserves the full-store message`, async () => {
      const h = memoryAction(action);
      h.invoke.mockResolvedValue({ ok: false, error: 'memory full: synthetic capacity refusal' } as any);
      await h.run();
      expect(h.alerts).toEqual([h.fullText]); expect(h.refresh).not.toHaveBeenCalled();
    });

    it.each([false, true])(`${action} preserves the ordinary IPC route (commander=%s)`, async commander => {
      const h = memoryAction(action, { commander }); await h.run();
      const channel = commander ? 'memory.remove' : 'agents.memory.remove';
      const content = {};
      const selector = commander ? { oldText:'Synthetic saved fact' } : { old_text:'Synthetic saved fact' };
      const identity = commander ? { target:'agent', agentId:'commander' } : { agent_id:'fixture-agent' };
      expect(h.invoke).toHaveBeenCalledExactlyOnceWith(channel, { ...identity, ...content, ...selector });
      expect(h.alerts).toEqual([]); expect(h.refresh).toHaveBeenCalledOnce();
      expect(h.events).toEqual([]);
    });
  }

  it('does not write when the deletion confirmation is cancelled', async () => {
    const h = memoryAction('remove'); h.context.uiConfirm.mockResolvedValue(false);
    await h.run(); expect(h.invoke).not.toHaveBeenCalled(); expect(h.events).toEqual([]);
  });

  it('offers no add or edit control for the per-Agent memory', () => {
    const context: any = {
      console, setTimeout, clearTimeout, createLogger: () => ({ warn() {}, info() {}, error() {} }),
      document: { readyState: 'loading', addEventListener() {}, querySelector: () => null, querySelectorAll: () => [], getElementById: () => null },
      window: { addEventListener() {}, orkas: { invoke: vi.fn() } }, getLang: () => 'en',
      t: (key: string) => locales.en[key] || key, normalizeCatalogSource: (value: string) => value || '',
      escapeHtml: (value: string) => String(value),
    };
    vm.createContext(context); vm.runInContext(source, context, { filename: 'agents.js' });
    const html = vm.runInContext("_agentMemoryListItemHtml('Synthetic saved fact', true)", context) as string;
    expect(html).toContain('data-agent-memory-remove');
    expect(html).not.toContain('data-agent-memory-edit');
    expect(source).not.toContain('data-agent-memory-add');
  });
});
