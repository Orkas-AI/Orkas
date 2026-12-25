import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vm from 'node:vm';

function loadProjectsRenderer(options: {
  afterProjects: any[];
  afterConversations: any[];
  createdProject?: any;
  createProjectResult?: Promise<any>;
  listProjectsError?: Error;
  listProjectResults?: Array<Promise<any>>;
}) {
  const setViewCalls: any[] = [];
  const refreshAutoProjectCalls: string[] = [];
  const invokeCalls: any[] = [];
  const alerts: any[] = [];
  const context: any = {
    AbortController,
    console,
    setTimeout,
    clearTimeout,
    AbortController,
    performance: { now: () => 1000 },
    currentView: 'project',
    currentCid: null,
    conversations: [],
    _projectDetailPid: '',
    createLogger: () => ({ warn() {}, info() {}, error() {}, debug() {} }),
    escapeHtml: (value: unknown) => String(value ?? ''),
    t: (key: string) => key,
    uiConfirmDanger: async () => true,
    uiAlert: async (message: any) => { alerts.push(message); },
    setView: (view: string, id?: string | null, opts?: any) => {
      setViewCalls.push({ view, id, opts });
      context.currentView = view;
      context.currentCid = view === 'conversation' ? id : null;
      context._projectDetailPid = view === 'project' ? id : '';
    },
    loadConversations: async () => {
      context.conversations = options.afterConversations;
    },
    localStorage: {
      getItem: () => null,
      setItem() {},
      removeItem() {},
    },
    document: {
      addEventListener() {},
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
    },
    window: {
      addEventListener() {},
      uiIconHtml: () => '',
      refreshAutoProjectOptions: (pid: string) => { refreshAutoProjectCalls.push(pid); },
      orkas: {
        invoke: async (channel: string) => {
          invokeCalls.push({ channel });
          if (channel === 'autoTasks.list') return { tasks: [] };
          if (channel === 'projects.delete') return { ok: true };
          if (channel === 'projects.create') {
            return options.createProjectResult
              ? await options.createProjectResult
              : { ok: true, project: options.createdProject };
          }
          if (channel === 'projects.list') {
            if (options.listProjectsError) throw options.listProjectsError;
            if (options.listProjectResults?.length) return await options.listProjectResults.shift();
            return { ok: true, projects: options.afterProjects };
          }
          throw new Error(`unexpected invoke: ${channel}`);
        },
      },
    },
  };
  context.window.window = context.window;
  context.__setProjectsCache = (projects: any[]) => {
    vm.runInContext(`_projectsCache = ${JSON.stringify(projects)}`, context);
  };
  context.__setViewCalls = setViewCalls;
  context.__refreshAutoProjectCalls = refreshAutoProjectCalls;
  context.__invokeCalls = invokeCalls;
  context.__alerts = alerts;
  vm.createContext(context);
  const source = fs.readFileSync(path.join(__dirname, '../../src/renderer/modules/projects.js'), 'utf8');
  vm.runInContext(source, context);
  return context;
}

describe('project delete navigation', () => {
  it('offers member invitation, explains the commercial membership, and opens the localized download page only on consent', async () => {
    const context = loadProjectsRenderer({ afterProjects: [], afterConversations: [] });
    const dialogs: any[] = [];
    const opened: any[] = [];
    context.getLang = () => 'zh';
    context.uiConfirm = async (options: any) => { dialogs.push(options); return true; };
    context.window.orkas.invoke = async (channel: string, payload: any) => {
      opened.push({ channel, payload });
      return { ok: true };
    };
    const item: any = {
      dataset: { action: 'invite-members' },
      addEventListener(_type: string, listener: (event: any) => void) { this.click = listener; },
    };
    const menu: any = {
      dataset: {}, style: { display: 'none' }, innerHTML: '',
      querySelectorAll: () => [item],
      getBoundingClientRect: () => ({ width: 160, height: 90 }),
    };
    context.document.getElementById = () => menu;
    context.document.querySelectorAll = () => [];
    context.window.innerWidth = 1024;
    context.window.innerHeight = 768;
    const anchor = {
      closest: () => null,
      getBoundingClientRect: () => ({ left: 100, right: 140, top: 100, bottom: 120 }),
    };

    context._openProjectRowMenu(anchor, 'private-project');
    expect(menu.innerHTML).toContain('data-action="invite-members"');
    expect(menu.innerHTML).toContain('project.menu.invite_members');
    await item.click({ stopPropagation() {} });

    expect(dialogs).toEqual([{
      message: 'project.invite_members.commercial_only',
      okLabel: 'project.invite_members.download',
      cancelLabel: 'common.cancel',
    }]);
    expect(opened).toEqual([{
      channel: 'auth.openExternal',
      payload: { url: 'https://orkas.ai/download/?lang=zh' },
    }]);
    for (const lang of ['en', 'zh', 'ja', 'pt', 'es', 'fr', 'ko', 'de', 'ru', 'it']) {
      const locale = JSON.parse(fs.readFileSync(path.join(__dirname, `../../src/renderer/locales/${lang}.json`), 'utf8'));
      expect(locale['project.menu.invite_members']).toBeTruthy();
      expect(locale['project.invite_members.commercial_only']).toBeTruthy();
      expect(locale['project.invite_members.download']).toBeTruthy();
      expect(locale['project.invite_members.open_failed']).toBeTruthy();
    }
  });

  it('does not open a commercial page on cancel and reports an open failure', async () => {
    const context = loadProjectsRenderer({ afterProjects: [], afterConversations: [] });
    const opened: any[] = [];
    const alerts: string[] = [];
    context.getLang = () => 'en';
    context.uiAlert = async (message: string) => { alerts.push(message); };
    context.uiConfirm = async () => false;
    context.window.orkas.invoke = async (channel: string, payload: any) => {
      opened.push({ channel, payload });
      return { ok: false };
    };

    await context._runProjectMenuAction('invite-members', 'private-project');
    expect(opened).toEqual([]);
    context.uiConfirm = async () => true;
    await context._runProjectMenuAction('invite-members', 'private-project');
    expect(opened).toEqual([{
      channel: 'auth.openExternal',
      payload: { url: 'https://orkas.ai/download/?lang=en' },
    }]);
    expect(alerts).toEqual(['project.invite_members.open_failed']);
  });

  it('renders a running-count mount beside each idle Project title', () => {
    const context = loadProjectsRenderer({
      afterProjects: [],
      afterConversations: [],
    });

    const html = context._renderProjectRow(
      { project_id: 'p1', name: 'Alpha' },
      [],
    );

    expect(html).toContain('class="sidebar-btn-running-chip project-running-chip"');
    expect(html).toContain('data-project-running-chip="p1" hidden');
  });

  it.each([
    [{ tasks: [{ id: 'one' }], partial: false }, 'project.delete_confirm_auto_suffix:1'],
    [{ tasks: [{ id: 'one' }], partial: true }, 'project.delete_confirm_auto_unknown'],
    [{ tasks: [], partial: true }, 'project.delete_confirm_auto_unknown'],
    [{ ok: false }, 'project.delete_confirm_auto_unknown'],
  ] as const)('warns about all project automations without inventing counts for %j', async (response, suffix) => {
    const context = loadProjectsRenderer({ afterProjects: [], afterConversations: [] });
    context.__setProjectsCache([{ project_id: 'p_delete', name: 'Reports' }]);
    context.t = (key: string, values: any) => values?.n ? key + ':' + values.n : key;
    const calls: string[] = [];
    context.window.orkas.invoke = async (channel: string) => { calls.push(channel); return response; };
    let message = '';
    context.uiConfirmDanger = async (options: any) => { message = options.message; return false; };
    await context._confirmDeleteProject('p_delete');
    expect(message).toBe('project.delete_confirm_body_empty ' + suffix);
    expect(calls).toEqual(['autoTasks.list']);
  });

  it('moves from the deleted detail page to the next project', async () => {
    const context = loadProjectsRenderer({
      afterProjects: [
        { project_id: 'p2', name: 'Beta', conv_count: 0 },
        { project_id: 'p3', name: 'Gamma', conv_count: 0 },
      ],
      afterConversations: [
        { conversation_id: 'c-global', project_id: '', last_active_at: '2026-06-01T00:00:00.000Z' },
      ],
    });
    context._projectDetailPid = 'p1';
    context.conversations = [
      { conversation_id: 'c-deleted', project_id: 'p1' },
      { conversation_id: 'c-global', project_id: '' },
    ];
    context.__setProjectsCache([
      { project_id: 'p1', name: 'Alpha', conv_count: 1 },
      { project_id: 'p2', name: 'Beta', conv_count: 0 },
      { project_id: 'p3', name: 'Gamma', conv_count: 0 },
    ]);

    await context._confirmDeleteProject('p1');

    expect(context.__setViewCalls).toEqual([
      {
        view: 'project',
        id: 'p2',
        opts: { entryPoint: 'project_delete_fallback' },
      },
    ]);
    expect(context.__refreshAutoProjectCalls).toEqual(['p1']);
  });

  it('moves from the deleted detail page to a remaining task when no projects remain', async () => {
    const context = loadProjectsRenderer({
      afterProjects: [],
      afterConversations: [
        { conversation_id: 'c-global', project_id: '', last_active_at: '2026-06-01T00:00:00.000Z' },
      ],
    });
    context._projectDetailPid = 'p1';
    context.conversations = [
      { conversation_id: 'c-deleted', project_id: 'p1' },
      { conversation_id: 'c-global', project_id: '' },
    ];
    context.__setProjectsCache([
      { project_id: 'p1', name: 'Alpha', conv_count: 1 },
    ]);

    await context._confirmDeleteProject('p1');

    expect(context.__setViewCalls).toEqual([
      {
        view: 'conversation',
        id: 'c-global',
        opts: { entryPoint: 'project_delete_fallback' },
      },
    ]);
    expect(context.__refreshAutoProjectCalls).toEqual(['p1']);
  });

  it('keeps a successful delete authoritative when post-mutation refresh fails', async () => {
    const context = loadProjectsRenderer({
      afterProjects: [],
      afterConversations: [],
    });
    context.__setProjectsCache([{ project_id: 'p-private', name: 'Private', conv_count: 0 }]);
    context.loadConversations = async () => { throw new Error('refresh failed'); };

    await context._confirmDeleteProject('p-private', 'detail');

    expect(context.__invokeCalls.filter((call: any) => call.channel === 'projects.delete')).toHaveLength(1);
    expect(context.__alerts).toEqual([]);
  });
});

describe('project create navigation', () => {
  it('paints the local project shell without a network-style loading animation', () => {
    const context = loadProjectsRenderer({ afterProjects: [], afterConversations: [] });
    context.__setProjectsCache([{ project_id: 'p-local', name: 'Local project' }]);
    const classes = new Set<string>();
    const attributes = new Map<string, string>();
    const title = { textContent: '' };
    const content = {
      classList: { add: (name: string) => classes.add(name) },
      setAttribute: (name: string, value: string) => attributes.set(name, value),
      querySelector: () => null,
    };
    context.document.getElementById = (id: string) => id === 'project-detail-title'
      ? title : id === 'project-detail-content' ? content : null;

    context.primeProjectDetailShell('p-local');

    expect(title.textContent).toBe('Local project');
    expect(attributes.get('aria-busy')).toBe('true');
    expect(classes.has('is-loading')).toBe(false);
  });

  it('keeps the last successful project list when a background refresh fails', async () => {
    const cached = [{ project_id: 'p-existing', name: 'Alpha', conv_count: 0 }];
    const context = loadProjectsRenderer({
      afterProjects: [],
      afterConversations: [],
      listProjectsError: new Error('temporary IPC failure'),
    });
    context.__setProjectsCache(cached);

    await expect(context.loadProjects(true)).resolves.toEqual(cached);
    expect(vm.runInContext('_projectsCache', context)).toEqual(cached);
  });

  it('does not let an older project-list response replace a newer refresh', async () => {
    let resolveOlder!: (result: any) => void;
    let resolveNewer!: (result: any) => void;
    const older = new Promise<any>((resolve) => { resolveOlder = resolve; });
    const newer = new Promise<any>((resolve) => { resolveNewer = resolve; });
    const context = loadProjectsRenderer({
      afterProjects: [],
      afterConversations: [],
      listProjectResults: [older, newer],
    });
    context.__setProjectsCache([
      { project_id: 'p-initial', name: 'Initial', conv_count: 0 },
    ]);

    const olderRefresh = context.loadProjects(true);
    const newerRefresh = context.loadProjects(true);
    resolveNewer({
      ok: true,
      projects: [{ project_id: 'p-newer', name: 'Newer', conv_count: 0 }],
    });
    await newerRefresh;
    resolveOlder({
      ok: true,
      projects: [{ project_id: 'p-older', name: 'Older', conv_count: 0 }],
    });
    await olderRefresh;

    expect(vm.runInContext('_projectsCache', context)).toEqual([
      { project_id: 'p-newer', name: 'Newer', conv_count: 0 },
    ]);
  });

  it('selects the new project and opens its detail page after creation', async () => {
    const createdProject = { project_id: 'p-new', name: 'Alpha', conv_count: 0 };
    const context = loadProjectsRenderer({
      afterProjects: [createdProject],
      afterConversations: [],
      createdProject,
    });
    context.currentView = 'new-chat';
    context._projectDetailPid = '';
    context._startProjectInlineCreate();

    const listeners = new Map<string, (...args: any[]) => any>();
    const input = {
      value: 'Alpha',
      addEventListener(type: string, listener: (...args: any[]) => any) {
        listeners.set(type, listener);
      },
    };
    context._bindInlineCreateInput(input);

    await listeners.get('blur')?.();

    expect(context.__setViewCalls).toEqual([
      {
        view: 'project',
        id: 'p-new',
        opts: { entryPoint: 'project_create' },
      },
    ]);
    expect(context.currentView).toBe('project');
    expect(context._projectDetailPid).toBe('p-new');
  });

  it('keeps the create draft and duplicate error across a background rerender', async () => {
    let resolveCreate!: (result: any) => void;
    const createProjectResult = new Promise<any>((resolve) => {
      resolveCreate = resolve;
    });
    const context = loadProjectsRenderer({
      afterProjects: [{ project_id: 'p-existing', name: 'Alpha', conv_count: 0 }],
      afterConversations: [],
      createProjectResult,
    });
    context._startProjectInlineCreate();

    const listeners = new Map<string, (...args: any[]) => any>();
    const input = {
      value: 'Alpha',
      disabled: false,
      addEventListener(type: string, listener: (...args: any[]) => any) {
        listeners.set(type, listener);
      },
    };
    context._bindInlineCreateInput(input);
    const pendingCreate = listeners.get('blur')?.();

    context.renderProjectsSection();
    resolveCreate({ ok: false, error: 'name_dup' });
    await pendingCreate;

    const html = context._renderInlineCreateRow();
    expect(html).toContain('value="Alpha"');
    expect(html).toContain('project-rename-input is-error');
    expect(html).toContain('project-inline-error');
    expect(html).toContain('project.name_dup_inline');
    expect(context.__invokeCalls.filter((call: any) => call.channel === 'projects.create')).toHaveLength(1);
    expect(context.__alerts).toEqual([]);
  });

  it('freezes an in-flight create and does not discard its result by starting a rename', async () => {
    let resolveCreate!: (result: any) => void;
    const createProjectResult = new Promise<any>((resolve) => {
      resolveCreate = resolve;
    });
    const createdProject = { project_id: 'p-new', name: 'Alpha', conv_count: 0 };
    const context = loadProjectsRenderer({
      afterProjects: [createdProject],
      afterConversations: [],
      createdProject,
      createProjectResult,
    });
    context._startProjectInlineCreate();

    const listeners = new Map<string, (...args: any[]) => any>();
    const input = {
      value: 'Alpha',
      disabled: false,
      addEventListener(type: string, listener: (...args: any[]) => any) {
        listeners.set(type, listener);
      },
    };
    context._bindInlineCreateInput(input);
    const pendingCreate = listeners.get('blur')?.();

    expect(input.disabled).toBe(true);
    expect(context._renderInlineCreateRow()).toContain('disabled');
    context._startProjectInlineRename('p-existing');
    expect(vm.runInContext('_projectsInlineCreate', context)).toBe(true);
    expect(vm.runInContext('_projectsInlineRenamePid', context)).toBeNull();

    resolveCreate({ ok: true, project: createdProject });
    await pendingCreate;
    expect(context.__setViewCalls).toEqual([
      {
        view: 'project',
        id: 'p-new',
        opts: { entryPoint: 'project_create' },
      },
    ]);
  });
});
