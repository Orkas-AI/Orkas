import { describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vm from 'node:vm';

const marketplaceSource = fs.readFileSync(
  path.join(__dirname, '../../src/renderer/modules/marketplace.js'),
  'utf8',
);

function loadMarketplaceRenderer(loadMarketplace = true): any {
  const userErrorCode = fs.readFileSync(
    path.join(__dirname, '../../src/renderer/modules/user-error.js'),
    'utf8',
  );
  const semverCode = fs.readFileSync(
    path.join(__dirname, '../../src/renderer/modules/semver.js'),
    'utf8',
  );
  const storage = new Map<string, string>();
  const monitorEvents: Array<{ action: string; data: Record<string, unknown> }> = [];
  const monitor = {
    event: (action: string, data: Record<string, unknown>) => { monitorEvents.push({ action, data }); },
  };
  const context: any = {
    console,
    clearTimeout: () => {},
    setTimeout: () => 0,
    localStorage: {
      getItem: (key: string) => storage.get(key) || null,
      setItem: (key: string, value: string) => { storage.set(key, value); },
    },
    document: {
      hidden: false,
      addEventListener: () => {},
      getElementById: () => null,
      querySelectorAll: () => [],
    },
    window: {
      addEventListener: () => {},
      orkas: {
        invoke: async () => ({ list: [] }),
      },
      Monitor: monitor,
    },
    Monitor: monitor,
    _monitorEvents: monitorEvents,
    t: (key: string) => ({
      'marketplace.install_failed': 'Install failed: {reason}',
      'marketplace.install_failed_resource': 'Install failed: {kind}: {name}. {reason}',
      'marketplace.action_failed_retry_later': 'Marketplace is temporarily unavailable. Please try again later.',
      'marketplace.app_update_required': 'Requires Orkas {minimum} or newer (current {current}). Update Orkas, then install.',
      'marketplace.account_changed': 'The active account changed. Reopen Marketplace and try again.',
      'marketplace.requires_app': 'Needs Orkas {version}+',
      'marketplace.version': 'v{version}',
      'marketplace.install': 'Install',
      'marketplace.installing': 'Installing',
      'marketplace.update': 'Update',
      'marketplace.updating': 'Updating',
      'marketplace.installed': 'Installed',
      'marketplace_request.kind_agent': 'Agent',
      'marketplace_request.kind_skill': 'Skill',
    } as Record<string, string>)[key] || key,
  };
  vm.createContext(context);
  vm.runInContext(semverCode, context, { filename: 'semver.js' });
  vm.runInContext(userErrorCode, context, { filename: 'user-error.js' });
  if (loadMarketplace) vm.runInContext(marketplaceSource, context, { filename: 'marketplace.js' });
  return context;
}

// Use the real isolated preload bridge: this notification must cross its
// allow-list and IPC payload projection, not a renderer-only fake subscriber.
function preloadPushBridge(invoke: (channel: string) => unknown) {
  const listeners = new Map<string, (event: unknown, payload: unknown) => void>();
  let api: any;
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../../src/main/preload.js'), 'utf8'), {
    require: () => ({
      contextBridge: { exposeInMainWorld: (key: string, value: unknown) => { if (key === 'orkas') api = value; } },
      ipcRenderer: {
        sendSync: () => null,
        invoke: async (_channel: string, envelope: { channel: string }) => invoke(envelope.channel),
        on: (channel: string, handler: (event: unknown, payload: unknown) => void) => listeners.set(channel, handler),
        removeListener: (channel: string) => listeners.delete(channel),
      },
    }),
    process: { argv: [] }, window: { addEventListener: () => {} }, document: { readyState: 'complete' },
    console, Date, Error, Promise, Object, setTimeout, clearTimeout,
  }, { filename: 'preload.js' });
  return { api, emit: (channel: string, payload: unknown) => listeners.get(channel)?.({}, payload), listeners };
}

function loadEagerAgents(ctx: any) {
  const warnings = vi.fn();
  const errors = vi.fn();
  ctx.createLogger = () => ({ info: vi.fn(), debug: vi.fn(), warn: warnings, error: errors });
  ctx.URLSearchParams = URLSearchParams;
  ctx.pinyinSortKey = (value: string) => value;
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../../src/renderer/modules/agents.js'), 'utf8'), ctx, { filename: 'agents.js' });
  vm.runInContext('_refreshCommanderAgentState = async () => {}; renderAgentsList = rows => { presentedAgents = rows; };', ctx);
  return { warnings, errors };
}

describe('marketplace install error display', () => {
  it('keeps the origin tab selected and returns directly to New Task for nested marketplace entry', () => {
    const ctx = loadMarketplaceRenderer();
    const selected = new Set<string>();
    const newTaskButton = {
      classList: { add: (name: string) => selected.add(name) },
    };
    const panel = {
      classList: { contains: (name: string) => name === 'active' },
      querySelector: () => null,
    };
    ctx.document.getElementById = (id: string) => {
      if (id === 'panel-marketplace') return panel;
      if (id === 'new-chat-btn') return newTaskButton;
      return null;
    };
    const views: string[] = [];
    ctx.currentView = 'new-chat';
    ctx.setView = (view: string) => views.push(view);
    vm.runInContext(`
      _mpInitReconcileWatch = () => {};
      _mpBindPanel = () => {};
      _mpShowGridView = () => {};
      _mpRender = () => {};
      _mpLoadAll = () => Promise.resolve();
      _mpLoadOss = () => Promise.resolve();
    `, ctx);

    ctx.openMarketplace('oss', { returnView: 'new-chat', preserveReturnTab: true });
    ctx.closeMarketplace();

    expect(selected.has('active')).toBe(true);
    expect(views).toEqual(['marketplace', 'new-chat']);
  });

  it('hides the dev review status filter and clears any selected status', () => {
    const ctx = loadMarketplaceRenderer();
    ctx.isDevMode = () => true;
    vm.runInContext('_mpState = { status: "approved" }', ctx);
    const host = { style: {} as Record<string, string> };
    const panel = {
      querySelector: (selector: string) => (
        selector === '.marketplace-status-filter' ? host : null
      ),
    };

    ctx._mpRenderStatusSelect(panel);

    expect(ctx._mpShowReviewStatusUi()).toBe(false);
    expect(host.style.display).toBe('none');
    expect(vm.runInContext('_mpState.status', ctx)).toBe('');
  });

  it('uses the dependency skill name instead of the agent name for cascade failures', () => {
    const ctx = loadMarketplaceRenderer();
    const text = ctx._mpInstallFailedText(
      'agent',
      { id: 'agent-1', name: 'ResearchTutor' },
      {
        marketplaceKind: 'skill',
        marketplaceId: 'stale-skill-id',
        marketplaceName: 'missing-friendly-skill',
        marketplaceReason: 'not_found',
      },
    );

    expect(text).toBe('Install failed: Skill: missing-friendly-skill. not_found');
    expect(text).not.toContain('Skill: ResearchTutor');
    expect(text).not.toContain('stale-skill-id');
  });

  it('shows a localized update prompt for a min-app-version block, not a raw string', () => {
    const ctx = loadMarketplaceRenderer();
    const text = ctx._mpInstallFailedText(
      'agent',
      { id: 'agent-1', name: 'VideoStudio' },
      {
        marketplaceKind: 'agent',
        marketplaceAppUpdateRequired: true,
        marketplaceMinAppVersion: '1.6.0',
        marketplaceCurrentAppVersion: '1.5.1',
        message: 'requires Orkas >= 1.6.0; current 1.5.1',
      },
    );

    expect(text).toBe(
      'Install failed: Agent: VideoStudio. Requires Orkas 1.6.0 or newer (current 1.5.1). Update Orkas, then install.',
    );
    expect(text).not.toContain('requires Orkas >= 1.6.0');
  });

  it('gates the install button by client app version', () => {
    const ctx = loadMarketplaceRenderer();
    expect(ctx._mpCompareVersions('1.5.1', '1.6.0')).toBeLessThan(0);
    expect(ctx._mpCompareVersions('1.6.0', '1.6.0')).toBe(0);
    expect(ctx._mpCompareVersions('1.7.0', '1.6.0')).toBeGreaterThan(0);

    vm.runInContext('_mpState = { appVersion: "1.5.1" }', ctx);
    expect(ctx._mpItemAppCompatible({ min_app_version: '1.6.0' })).toBe(false);
    expect(ctx._mpItemAppCompatible({ min_app_version: '1.5.0' })).toBe(true);
    expect(ctx._mpItemAppCompatible({ min_app_version: '' })).toBe(true);

    // A declared minimum fails closed until the PC provides its current version.
    vm.runInContext('_mpState = { appVersion: "" }', ctx);
    expect(ctx._mpItemAppCompatible({ kind: 'agent', min_app_version: '1.6.0' })).toBe(false);
    expect(ctx._mpItemAppCompatible({ kind: 'skill', min_app_version: '1.6.0' })).toBe(false);
    expect(ctx._mpItemAppCompatible({ min_app_version: '' })).toBe(true);
  });

  it('offers a marketplace update only for a strictly higher resource version', () => {
    const ctx = loadMarketplaceRenderer();
    const local = { version: '1.2.0', published_at: 100, updated_at: 100 };

    expect(ctx._mpMarketplaceItemIsNewer({
      version: '1.2.1', published_at: 50, updated_at: 50,
    }, local)).toBe(true);
    expect(ctx._mpMarketplaceItemIsNewer({
      version: '1.2.0', published_at: 200, updated_at: 200,
    }, local)).toBe(false);
    expect(ctx._mpMarketplaceItemIsNewer({
      version: '1.1.9', published_at: 300, updated_at: 300,
    }, local)).toBe(false);
  });

  it('disables an installed update when the remote resource requires a newer app', () => {
    const ctx = loadMarketplaceRenderer();
    ctx.escapeHtml = (value: unknown) => String(value ?? '');
    ctx.pickDesc = () => '';
    ctx.renderAvatarHtml = () => '';
    ctx.testState = {
      tab: 'agent',
      appVersion: '1.6.2',
      installing: new Set(),
      installedAgentIds: new Set(['content-writer']),
      installedAgentMeta: new Map([['content-writer', { version: '1.0.23' }]]),
      installedSkillIds: new Set(),
      installedSkillMeta: new Map(),
    };
    vm.runInContext('_mpState = testState', ctx);

    const html = ctx._mpCardHtml({
      id: 'content-writer',
      name: 'ContentWriter',
      version: '1.0.24',
      min_app_version: '1.7.0',
    }, 'en');

    expect(html).toContain('Needs Orkas 1.7.0+');
    expect(html).toContain('disabled');
    expect(html).not.toContain('>Update</button>');
  });

  it('keeps an installed resource manageable when no update is available', () => {
    const ctx = loadMarketplaceRenderer();
    ctx.escapeHtml = (value: unknown) => String(value ?? '');
    ctx.pickDesc = () => '';
    ctx.renderAvatarHtml = () => '';
    ctx.testState = {
      tab: 'agent',
      appVersion: '1.6.2',
      installing: new Set(),
      installedAgentIds: new Set(['content-writer']),
      installedAgentMeta: new Map([['content-writer', { version: '1.0.24' }]]),
      installedSkillIds: new Set(),
      installedSkillMeta: new Map(),
    };
    vm.runInContext('_mpState = testState', ctx);

    const html = ctx._mpCardHtml({
      id: 'content-writer',
      name: 'ContentWriter',
      version: '1.0.24',
      min_app_version: '1.7.0',
    }, 'en');

    expect(html).toContain('>Installed</button>');
    expect(html).not.toContain('Needs Orkas 1.7.0+');
  });

  it('maps transport failures to user-facing marketplace copy', () => {
    const ctx = loadMarketplaceRenderer();
    const text = ctx._mpInstallFailedText(
      'agent',
      { id: 'agent-1', name: 'ResearchTutor' },
      {
        message: 'marketplace:/marketplace/agents/detail timed out after 60s',
        code: ctx.window.USER_ERROR_CODE.NETWORK_TIMEOUT,
      },
    );

    expect(text).toBe('Install failed: Agent: ResearchTutor. Marketplace is temporarily unavailable. Please try again later.');
    expect(text).not.toContain('marketplace:/marketplace/agents/detail');
    expect(text).not.toContain('timed out after 60s');
  });

  it('does not expose missing dependency skill telemetry in the open build', () => {
    const ctx = loadMarketplaceRenderer();

    expect(ctx._mpTrackInstallFailure).toBeUndefined();
    expect(ctx._monitorEvents).toEqual([]);
  });

  it('does not promote raw failure text into the error-code dimension', () => {
    const ctx = loadMarketplaceRenderer();
    expect(ctx._mpActionErrorCode({
      message: 'failed to install /Users/test/secret-skill for alice@example.test',
    })).toBe('operation_failed');
    expect(ctx._mpActionErrorCode({
      marketplaceReason: 'new_dynamic_backend_code',
    })).toBe('operation_failed');
    expect(ctx._mpActionErrorCode({
      marketplaceReason: 'requires Orkas >= 1.7.0',
      marketplaceAppUpdateRequired: true,
    })).toBe('app_update_required');
  });

  it('uses persistence as the success boundary and keeps refresh presentation-only', () => {
    const installStart = marketplaceSource.indexOf('async function _mpInstall(');
    const uninstallStart = marketplaceSource.indexOf('async function _mpUninstall(');
    const normalInstall = marketplaceSource.indexOf('const installed = await invokeInstall(false);', installStart);
    const normalState = marketplaceSource.indexOf('_mpApplyInstalledState(kind, item, installed);', normalInstall);
    const normalRefresh = marketplaceSource.indexOf('await _mpRefreshAfterAction(kind);', normalInstall);
    const uninstallInvoke = marketplaceSource.indexOf("window.orkas.invoke(channel, { id })", uninstallStart);
    const uninstallState = marketplaceSource.indexOf('_mpApplyUninstalledState(kind, id);', uninstallInvoke);
    const uninstallRefresh = marketplaceSource.indexOf('await _mpRefreshAfterAction(kind);', uninstallInvoke);

    expect(normalInstall).toBeGreaterThan(installStart);
    expect(normalInstall).toBeLessThan(normalState);
    expect(normalState).toBeLessThan(normalRefresh);
    expect(uninstallInvoke).toBeGreaterThan(uninstallStart);
    expect(uninstallInvoke).toBeLessThan(uninstallState);
    expect(uninstallState).toBeLessThan(uninstallRefresh);
  });

  it.each(['prune', 'restore', 'patch'] as const)('refreshes real installed-card state after local %s without pulled progress', async change => {
    const ctx = loadMarketplaceRenderer();
    const item = { id: 'content-writer', name: 'Writer', version: '1.0.2' };
    let agents = change === 'restore' ? [] : [{ agent_id: item.id, source: 'marketplace', version: '1.0.1' }];
    let skills: Array<{ id: string; source: string; version: string }> = [];
    const bridge = preloadPushBridge(channel => {
      if (channel === 'agents.list') return { agents };
      if (channel === 'skills.list') return { skills };
      return { state: 'idle', list: [] };
    });
    ctx.window.orkas = bridge.api;
    loadEagerAgents(ctx);
    vm.runInContext('_agentsCache = [];', ctx);
    ctx._skillsCache = [];
    ctx.refreshAgentsAfterMarketplaceReconcile = vi.fn(async () => {});
    ctx.refreshSkillsAfterMarketplaceReconcile = vi.fn(async () => {});
    ctx.escapeHtml = (value: unknown) => String(value ?? '');
    ctx.pickDesc = () => '';
    ctx.renderAvatarHtml = () => '';
    ctx.document.getElementById = (id: string) => id === 'panel-marketplace'
      ? { classList: { contains: (name: string) => name === 'active' } } : null;
    ctx.testState = {
      tab: 'agent', appVersion: '1.9.5', installing: new Set(),
      installedAgentIds: new Set(), installedAgentMeta: new Map(),
      installedSkillIds: new Set(), installedSkillMeta: new Map(),
    };
    vm.runInContext('_mpState = testState; _mpRender = () => {};', ctx);
    await ctx._mpRefreshInstalledState();
    const before = ctx._mpCardHtml(item, 'en');
    expect(before).toContain(change === 'restore' ? '>Install</button>' : '>Update</button>');
    await ctx._mpInitReconcileWatch();
    agents = change === 'prune' ? [] : [{ agent_id: item.id, source: 'marketplace', version: '1.0.2' }];
    skills = [{ id: 'restored-skill', source: 'marketplace', version: '2.0.0' }];
    bridge.emit('marketplace:content-changed', {});
    await vi.waitFor(() => {
      expect(vm.runInContext('_mpState.installedAgentIds.has("content-writer")', ctx)).toBe(change !== 'prune');
      expect(vm.runInContext('_mpState.installedSkillIds.has("restored-skill")', ctx)).toBe(true);
      if (change !== 'prune') expect(vm.runInContext('_mpState.installedAgentMeta.get("content-writer").version', ctx)).toBe('1.0.2');
    });
    expect(ctx._mpCardHtml(item, 'en')).toContain(change === 'prune' ? '>Install</button>' : '>Installed</button>');
    expect(ctx.refreshAgentsAfterMarketplaceReconcile).toHaveBeenCalledOnce();
    expect(ctx.refreshSkillsAfterMarketplaceReconcile).toHaveBeenCalledOnce();
    expect(vm.runInContext('_mpReconcileStatus.state', ctx)).toBe('idle');
  });

  it('refreshes a downloaded catalog once without using progress as another invalidation', async () => {
    const ctx = loadMarketplaceRenderer();
    const bridge = preloadPushBridge(() => ({ state: 'idle', list: [] }));
    ctx.window.orkas = bridge.api;
    loadEagerAgents(ctx);
    vm.runInContext('_agentsCache = [];', ctx);
    ctx._skillsCache = [];
    ctx.refreshAgentsAfterMarketplaceReconcile = vi.fn(async () => {});
    ctx.refreshSkillsAfterMarketplaceReconcile = vi.fn(async () => {});
    await ctx._mpInitReconcileWatch();
    bridge.emit('marketplace:reconcile-status', { state: 'running', pulled: 0 });
    bridge.emit('marketplace:reconcile-status', { state: 'done', pulled: 1 });
    bridge.emit('marketplace:content-changed', {});
    await vi.waitFor(() => expect(ctx.refreshSkillsAfterMarketplaceReconcile).toHaveBeenCalledOnce());
    expect(ctx.refreshAgentsAfterMarketplaceReconcile).toHaveBeenCalledOnce();
    expect(vm.runInContext('_mpReconcileStatus.pulled', ctx)).toBe(1);
  });

  it.each(['prune', 'restore', 'patch'] as const)('updates the picker full cache on %s before any lazy marketplace load', async change => {
    const ctx = loadMarketplaceRenderer(false);
    let agents = change === 'restore' ? [] : [{ agent_id: 'writer', name: 'Writer', source: 'marketplace', version: '1.0.1' }];
    const bridge = preloadPushBridge(() => ({}));
    ctx.window.orkas = bridge.api;
    const logs = loadEagerAgents(ctx);
    ctx.loadRendererFeature = vi.fn();
    ctx.apiFetch = vi.fn(async () => ({ json: async () => ({ ok: true, agents }) }));
    await ctx._ensureAgentPickerTabData('agents', 0);
    expect(vm.runInContext('_agentsCacheIsSummary', ctx)).toBe(false);
    expect(vm.runInContext('_agentsCache.map(row => row.version)', ctx)).toEqual(change === 'restore' ? [] : ['1.0.1']);
    expect(vm.runInContext('typeof _mpState', ctx)).toBe('undefined');
    agents = change === 'prune' ? [] : [{ agent_id: 'writer', name: 'Writer', source: 'marketplace', version: '1.0.2' }];
    bridge.emit('marketplace:content-changed', {});
    await vi.waitFor(() => expect(vm.runInContext('_agentsCache.map(row => row.version)', ctx)).toEqual(change === 'prune' ? [] : ['1.0.2']));
    expect(ctx.apiFetch).toHaveBeenCalledWith('/api/agents/list?force=1');
    const reads = ctx.apiFetch.mock.calls.length;
    await ctx.loadAgents(false);
    expect(ctx.apiFetch).toHaveBeenCalledTimes(reads);
    expect(ctx.presentedAgents.map((row: any) => row.version)).toEqual(change === 'prune' ? [] : ['1.0.2']);
    expect(ctx.loadRendererFeature).not.toHaveBeenCalled();
    expect(vm.runInContext('typeof _mpState', ctx)).toBe('undefined');
    expect(logs.warnings).not.toHaveBeenCalled();
    expect(logs.errors).not.toHaveBeenCalled();
  });

  it('does not populate unused catalogs or load lazy features for an early content event', async () => {
    const ctx = loadMarketplaceRenderer(false);
    const bridge = preloadPushBridge(() => ({}));
    ctx.window.orkas = bridge.api;
    const logs = loadEagerAgents(ctx);
    ctx.loadRendererFeature = vi.fn();
    ctx.apiFetch = vi.fn();
    bridge.emit('marketplace:content-changed', {});
    await Promise.resolve();
    await Promise.resolve();
    expect(ctx.apiFetch).not.toHaveBeenCalled();
    expect(ctx.loadRendererFeature).not.toHaveBeenCalled();
    expect(vm.runInContext('_agentsCache', ctx)).toBeNull();
    expect(vm.runInContext('typeof _mpState', ctx)).toBe('undefined');
    expect(logs.warnings).not.toHaveBeenCalled();
  });
  it('diagnoses a failed Agent presentation refresh while keeping other loaded catalogs current', async () => {
    const ctx = loadMarketplaceRenderer();
    const bridge = preloadPushBridge(channel => channel === 'skills.list' ? { skills: [] } : { agents: [] });
    ctx.window.orkas = bridge.api;
    const logs = loadEagerAgents(ctx);
    vm.runInContext('_agentsCache = [];', ctx);
    ctx._skillsCache = [];
    ctx.refreshAgentsAfterMarketplaceReconcile = vi.fn(async () => { throw new Error('CONFIDENTIAL'); });
    ctx.refreshSkillsAfterMarketplaceReconcile = vi.fn(async () => {});
    bridge.emit('marketplace:content-changed', {});
    await vi.waitFor(() => expect(logs.warnings).toHaveBeenCalledExactlyOnceWith('marketplace content refresh failed', { resource_kind: 'agents' }));
    expect(ctx.refreshSkillsAfterMarketplaceReconcile).toHaveBeenCalledOnce();
    expect(JSON.stringify(logs.warnings.mock.calls)).not.toContain('CONFIDENTIAL');
    expect(logs.errors).not.toHaveBeenCalled();
  });

});

function deferred<T>() {
  let resolve!: (result: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function marketplaceSearchHarness(tab: 'agent' | 'skill' | 'oss') {
  const ctx = loadMarketplaceRenderer();
  const body = { innerHTML: '', querySelectorAll: (_selector: string): unknown[] => [], querySelector: () => null };
  const categories = { innerHTML: '', querySelectorAll: () => [] };
  const search = { value: '', focus: () => {}, setAttribute: () => {} };
  const button = { disabled: false };
  const elements = new Map<string, unknown>([
    ['[data-mp-body]', body],
    ['[data-mp-categories]', categories],
    ['[data-mp-search]', search],
    ['[data-mp-search-btn]', button],
  ]);
  ctx.document.activeElement = search;
  ctx.document.getElementById = (id: string) => id === 'panel-marketplace' ? {
    classList: { contains: () => true, toggle: () => {} },
    querySelector: (selector: string) => elements.get(selector) || null,
    querySelectorAll: () => [],
  } : null;
  ctx.getLang = () => 'en';
  ctx.escapeHtml = (value: unknown) => String(value ?? '');
  ctx.pickDesc = () => '';
  ctx.renderAvatarHtml = () => '';
  ctx.uiIconHtml = () => '';
  ctx.loadOssInstalled = async () => new Set();
  vm.runInContext(`
    _mpState = {
      view: 'grid', tab: '${tab}', category: '', status: '', q: '', categories: [],
      agents: [], skills: [], installing: new Set(),
      installedAgentIds: new Set(), installedSkillIds: new Set(),
      installedAgentMeta: new Map(), installedSkillMeta: new Map(),
      ossProjects: [], ossCategories: [], ossQ: '',
    };
  `, ctx);
  return { ctx, body, search, button };
}

const emptyListings = { list: [], total: 0 };
const matchingSkill = { list: [{ id: 'flat-skill', name: 'Flat Skill' }], total: 1 };
const settleSearch = () => new Promise<void>((resolve) => setImmediate(resolve));

describe('marketplace search results', () => {
  it.each([
    { tab: 'agent', listChannel: 'marketplace.listAgents', name: 'Flat Agent' },
    { tab: 'skill', listChannel: 'marketplace.listSkills', name: 'Flat Skill' },
  ] as const)('keeps the $tab search loading after an older refresh completes', async ({ tab, listChannel, name }) => {
    const { ctx, body, search, button } = marketplaceSearchHarness(tab);
    const background = deferred<typeof emptyListings>();
    const results = deferred<typeof matchingSkill>();
    ctx.window.orkas.invoke = async (channel: string, args?: { q: string | null }) => {
      if (channel !== listChannel) return emptyListings;
      return args?.q === 'flat' ? results.promise : background.promise;
    };

    ctx.refreshMarketplaceIfActive();
    search.value = 'flat';
    ctx._mpRunSearch();
    background.resolve(emptyListings);
    await settleSearch();

    expect(button.disabled).toBe(true);
    expect(body.innerHTML).toContain('marketplace.list_loading');
    expect(body.innerHTML).not.toContain('marketplace.empty');

    results.resolve({ list: [{ id: `flat-${tab}`, name }], total: 1 });
    await settleSearch();
    expect(body.innerHTML).toContain(name);
    expect(button.disabled).toBe(false);
  });

  it('ignores a superseded search after clearing the query and showing the unfiltered list', async () => {
    const { ctx, body, search, button } = marketplaceSearchHarness('skill');
    const previous = deferred<typeof emptyListings>();
    const unfiltered = deferred<typeof matchingSkill>();
    ctx.window.orkas.invoke = async (channel: string, args?: { q: string | null }) => {
      if (channel !== 'marketplace.listSkills') return emptyListings;
      return args?.q ? previous.promise : unfiltered.promise;
    };

    search.value = 'no matches';
    ctx._mpRunSearch();
    ctx._mpClearSearch();
    unfiltered.resolve(matchingSkill);
    await settleSearch();
    expect(search.value).toBe('');
    expect(body.innerHTML).toContain('Flat Skill');
    expect(button.disabled).toBe(false);

    previous.resolve(emptyListings);
    await settleSearch();
    expect(body.innerHTML).toContain('Flat Skill');
    expect(body.innerHTML).not.toContain('marketplace.empty');
  });

  it('keeps cached matches visible and paginates after the refreshed first page', async () => {
    const { ctx, body, search } = marketplaceSearchHarness('skill');
    const firstPage = {
      list: Array.from({ length: 50 }, (_, index) => ({ id: `flat-${index}`, name: `Flat ${index}` })),
      total: 51,
    };
    const refreshed = deferred<typeof firstPage>();
    const loadSkillPage = async (channel: string, args?: { page: number }) => {
      if (channel !== 'marketplace.listSkills') return emptyListings;
      return args?.page === 1 ? refreshed.promise : matchingSkill;
    };
    ctx.window.orkas.invoke = async (channel: string) => (
      channel === 'marketplace.listSkills' ? firstPage : emptyListings
    );
    search.value = 'flat';
    ctx._mpRunSearch();
    await settleSearch();

    ctx.window.orkas.invoke = loadSkillPage;
    ctx._mpRunSearch();
    expect(body.innerHTML).toContain('Flat 49');
    await ctx._mpLoadMoreCurrentKind();
    expect(body.innerHTML).not.toContain('Flat Skill');

    refreshed.resolve(firstPage);
    await settleSearch();
    await ctx._mpLoadMoreCurrentKind();
    expect(body.innerHTML).toContain('Flat 49');
    expect(body.innerHTML).toContain('Flat Skill');
  });

  it('shows a load failure on the active tab and allows retrying to a confirmed empty result', async () => {
    const { ctx, body, search, button } = marketplaceSearchHarness('skill');
    const failedSearch = deferred<typeof emptyListings>();
    ctx.window.orkas.invoke = async (channel: string) => {
      if (channel === 'marketplace.listAgents') return matchingSkill;
      if (channel === 'marketplace.listSkills') return failedSearch.promise;
      return emptyListings;
    };
    search.value = 'flat';
    ctx._mpRunSearch();
    await settleSearch();
    failedSearch.reject(new Error('Fixture unavailable'));
    await settleSearch();
    expect(button.disabled).toBe(false);
    expect(body.innerHTML).toContain('marketplace.load_failed');
    expect(body.innerHTML).not.toContain('marketplace.empty');

    ctx.window.orkas.invoke = async () => emptyListings;
    ctx._mpRunSearch();
    await settleSearch();
    expect(body.innerHTML).toContain('marketplace.empty');
    expect(body.innerHTML).not.toContain('marketplace.load_failed');
  });

  it('shows loading when retrying an empty open-source search, even during a background refresh', async () => {
    const { ctx, body, search, button } = marketplaceSearchHarness('oss');
    const empty = { projects: [], categories: [] };
    ctx.loadOssCatalog = async () => empty;
    search.value = 'flat';
    ctx._mpRunSearch();
    await settleSearch();
    expect(body.innerHTML).toContain('marketplace.empty');

    const results = deferred<typeof empty>();
    ctx.loadOssCatalog = ({ force }: { force: boolean }) => force ? results.promise : Promise.resolve(empty);
    ctx._mpRunSearch();
    ctx.refreshMarketplaceIfActive();
    await settleSearch();
    expect(body.innerHTML).toContain('marketplace.list_loading');
    expect(body.innerHTML).not.toContain('marketplace.empty');
    expect(button.disabled).toBe(true);

    results.resolve(empty);
    await settleSearch();
    expect(body.innerHTML).toContain('marketplace.empty');
    expect(button.disabled).toBe(false);
  });

  it.each(['bundled catalog', 'saved cache'])('waits for open-source search results after filtering an empty %s', async (source) => {
    const { ctx, body, search } = marketplaceSearchHarness('oss');
    ctx.createLogger = () => ({ warn() {} });
    ctx.pickLocalizedName = (category: { name_en: string }) => category.name_en;
    const ossSource = fs.readFileSync(path.join(__dirname, '../../src/renderer/modules/oss.js'), 'utf8');
    vm.runInContext(ossSource, ctx, { filename: 'oss.js' });

    const category = { code: 'office', name_en: 'Office' };
    const project = { id: 'flat-office', name: 'Flat Office', category: 'office', repo: 'example/flat-office' };
    const match = { source: 'server', list: [project], categories: [category] };
    const remote = deferred<typeof match>();
    const key = ctx.ossCatalogCacheKey({ category: 'office', q: 'flat', size: 100 });
    ctx.window.orkas.invoke = async (channel: string, args?: { local_only?: boolean; category?: string }) => {
      if (channel === 'marketplace.getListingsCache') {
        return { entries: source === 'saved cache' ? { [key]: { items: [], categories: [category], ts: Date.now() } } : {} };
      }
      if (channel !== 'marketplace.listProjects') return {};
      if (args?.local_only) return { source: 'bundled', list: [], categories: [category] };
      return args?.category === 'office' ? remote.promise : match;
    };
    let selectOffice!: () => void;
    body.querySelectorAll = (selector?: string) => selector === '[data-oss-cat]' ? [{
      dataset: { ossCat: 'office' },
      addEventListener: (_event: string, listener: () => void) => { selectOffice = listener; },
    }] : [];

    search.value = 'flat';
    ctx._mpRunSearch();
    await settleSearch();
    expect(body.innerHTML).toContain('Flat Office');

    selectOffice();
    await settleSearch();
    expect(body.innerHTML).toContain('marketplace.list_loading');
    expect(body.innerHTML).not.toContain('marketplace.empty');

    remote.resolve(match);
    await settleSearch();
    expect(body.innerHTML).toContain('Flat Office');
  });
});
