import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vm from 'node:vm';

const root = path.join(__dirname, '../../src/renderer');
const zh = JSON.parse(fs.readFileSync(path.join(root, 'locales/zh.json'), 'utf8')) as Record<string, string>;

const toDo = { kind: 'todo', status: 'review', id: 't_1', projectId: 'p_1',
  projectName: '新品上市', title: '<报价单>', note: '折扣待确认', at: Date.now() - 600000 };
const recent = { kind: 'automation', status: 'completed', id: 'cid_1', projectId: '',
  projectName: '', title: '销售日报', at: Date.now() - 3600000 };
const empty = { ok: true, attention: [], recent: [], totals: { attention: 0, recent: 0 },
  byKind: { todos: 0, tasks: 0, automations: 0 } };
const populated = { ...empty, attention: [toDo], recent: [recent], totals: { attention: 1, recent: 1 },
  byKind: { todos: 1, tasks: 0, automations: 1 } };
const quotes = (first: number, length: number) => Array.from({ length }, (_, i) =>
  ({ ...toDo, id: 't_' + (first + i), title: '报价 ' + (first + i), priority: 1 }));
const quoteFeed = (first: number, length: number) => ({ ...populated, attention: quotes(first, length),
  totals: { attention: 21, recent: 1 } });

function home(answers: any[]) {
  const listeners: Record<string, (event: any) => void> = {};
  let markup = '';
  let writes = 0;
  const host = {
    get innerHTML() { return markup; },
    set innerHTML(value: string) { markup = value; writes++; },
    addEventListener: (_type: string, handler: (event: any) => void) => { listeners.feed = handler; },
  };
  const panel = { dataset: { homeState: 'pending' } };
  const guidance = { innerHTML: '', addEventListener: (_type: string, handler: (event: any) => void) => { listeners.guidance = handler; } };
  const views: any[] = [];
  const requests: any[] = [];
  const context = vm.createContext({
    currentUserId: 'u_1', currentView: 'new-chat', performance: { now: () => 1 }, setTimeout, clearTimeout,
    escapeHtml: (val: string) => String(val).replace(/[&<>"']/g, ch => '&#' + ch.charCodeAt(0) + ';'),
    t: (key: string, vars: any) => (zh[key] || key).replace('{count}', String(vars?.count ?? '')),
    uiToast: () => {},
    getLocaleMeta: () => ({ intlLocale: 'zh-CN' }), getLang: () => 'zh',
    setView: (...args: any[]) => views.push(args),
    focusTodo: (...args: any[]) => views.push(['todo', ...args]),
    document: {
      getElementById: (id: string) => ({ 'home-groups': host, 'panel-new-chat': panel, 'home-explore-context': guidance })[id],
      querySelectorAll: () => [],
    },
    window: {
        uiIconHtml: (name: string) => '[' + name + ']',
      addEventListener() {},
      orkas: { invoke: async (channel: string, payload: any) => {
        requests.push([channel, payload]);
        const answer = answers.shift();
        if (typeof answer === 'function') return answer(payload);
        return answer;
      } },
    },
  });
  for (const module of ['project-updates.js', 'home.js']) {
    vm.runInContext(fs.readFileSync(path.join(root, 'modules', module), 'utf8'), context);
  }
  const run = (code: string) => vm.runInContext(code, context);
  const click = (dataset: any, key = 'feed') => listeners[key]({ target: { closest: () => ({ dataset }) } });
  const settle = () => new Promise(resolve => setImmediate(resolve));
  return { run, click, settle, host, panel, guidance, requests, views, get writes() { return writes; } };
}

describe('New task updates', () => {
  it('shows available updates with a partial-read retry and removes the warning when recovered', async () => {
    const view = home([{ ...populated, incomplete: true }, populated]);
    view.run('homeOnEnter()');
    await view.settle();
    expect(view.host.innerHTML).toContain('报价单');
    expect(view.host.innerHTML).toContain('销售日报');
    expect(view.host.innerHTML).toContain('部分动态暂时无法加载。');
    expect(view.host.innerHTML).toContain('data-update-retry');
    view.click({ updateRetry: '1' });
    await view.settle();
    expect(view.host.innerHTML).not.toContain('data-update-retry');
    expect(view.host.innerHTML).toContain('销售日报');
  });
  it('does not present a partial empty feed as an empty account', async () => {
    const view = home([{ ...empty, incomplete: true }]);
    view.run('homeOnEnter()');
    await view.settle();
    expect(view.panel.dataset.homeState).toBe('error');
    expect(view.host.innerHTML).toContain('data-update-retry');
  });
  it('rebuilds the expanded feed when a cursor page arrives incomplete', async () => {
    const view = home([quoteFeed(1, 5), { ...quoteFeed(6, 15), incomplete: true, recent: [] }, { ...quoteFeed(2, 20), incomplete: true }, quoteFeed(1, 20)]);
    view.run('homeOnEnter()');
    await view.settle();
    view.click({ updateMore: 'attention' });
    await view.settle();
    expect(view.host.innerHTML).not.toContain('报价 1"');
    expect(view.host.innerHTML).toContain('报价 21"');
    expect(view.host.innerHTML).toContain('data-update-retry');
    expect(view.requests.at(-1)).toEqual(['projects.updates.list', { limits: { attention: 20 } }]);
    view.click({ updateRetry: '1' });
    await view.settle();
    expect(view.host.innerHTML).toContain('报价 1"');
    expect(view.host.innerHTML).not.toContain('data-update-retry');
  });

  it('shows initial guidance with no updates and keeps the Connectors shortcut', async () => {
    const view = home([empty]);
    view.run('homeOnEnter()');
    await view.settle();
    expect(view.panel.dataset.homeState).toBe('empty');
    expect(view.run('_homeTab')).toBe('home');
    expect(view.host.innerHTML).toBe('');
    expect(view.guidance.innerHTML).toContain('连接邮箱');
    view.click({ homeConnect: '1' }, 'guidance');
    expect(view.views).toEqual([['connectors', null, { entryPoint: 'home' }]]);
  });

  it('groups personal and project updates from one account list and opens their source', async () => {
    const view = home([populated]);
    view.run('homeOnEnter()');
    await view.settle();
    expect(view.requests).toEqual([['projects.updates.list', {}]]);
    expect(view.panel.dataset.homeState).toBe('populated');
    expect(view.run('_homeTab')).toBe('activity');
    expect(view.host.innerHTML.indexOf('需我关注')).toBeLessThan(view.host.innerHTML.indexOf('近期进展'));
    expect(view.host.innerHTML).toContain('新品上市');
    expect(view.host.innerHTML).toContain('自动化');
    expect(view.host.innerHTML).toContain('[clipboard-list]');
    expect(view.host.innerHTML).toContain('[clock]');
    expect(view.host.innerHTML).toContain('&#60;报价单&#62;');
    view.click({ updateRow: JSON.stringify(['todo', 'p_1', 't_1']) });
    view.click({ updateRow: JSON.stringify(['automation', '', 'cid_1']) });
    expect(view.views).toEqual([
      ['todo', 'p_1', 't_1', { entryPoint: 'home', reportMissing: true }],
      ['conversation', 'cid_1', { entryPoint: 'home' }],
    ]);
  });

  it('keeps the current list on refresh failure and clears it when the account changes', async () => {
    const view = home([populated, { ok: false }, empty]);
    view.run('homeOnEnter()');
    await view.settle();
    await view.run('_homeUpdates.load()');
    expect(view.host.innerHTML).toContain('新品上市');
    expect(view.host.innerHTML).toContain('暂时无法加载动态');
    view.run('currentUserId = "u_2"; homeOnEnter()');
    expect(view.host.innerHTML).not.toContain('新品上市');
    await view.settle();
    expect(view.panel.dataset.homeState).toBe('empty');
  });

  it('retains the list nodes on an identical refresh and updates them when a visible row changes', async () => {
    const row = { ...toDo, at: Date.now() - 630000 };
    const first = { ...populated, attention: [row], recent: [{ ...recent, at: row.at - 3600000 }] };
    const revised = { ...first, attention: [{ ...row, title: 'Updated quote' }] };
    const view = home([first, { ...first, computedAt: '2026-11-30T17:00:00' }, revised]);
    view.run('homeOnEnter()');
    await view.settle();
    const writes = view.writes;
    await view.run('_homeUpdates.load()');
    expect(view.writes).toBe(writes);
    await view.run('_homeUpdates.load()');
    expect(view.host.innerHTML).toContain('Updated quote');
    expect(view.writes).toBe(writes + 1);
  });

  it('distinguishes an unavailable first load from a genuinely empty list', async () => {
    const view = home([() => { throw new Error('read failed'); }, empty]);
    view.run('homeOnEnter()');
    await view.settle();
    expect(view.panel.dataset.homeState).toBe('error');
    view.click({ updateRetry: '1' });
    await view.settle();
    expect(view.panel.dataset.homeState).toBe('empty');
  });

  it('loads only the next page and keeps the expanded group through refresh failures', async () => {
    const view = home([
      quoteFeed(1, 5),
      { ...quoteFeed(6, 15), recent: [] },
      { ok: false },
      { ...quoteFeed(3, 20), totals: { attention: 22, recent: 1 } },
    ]);
    view.run('homeOnEnter()');
    await view.settle();
    view.click({ updateMore: 'attention' });
    await view.settle();
    expect(view.requests.at(-1)).toEqual(['projects.updates.list', { page: {
      group: 'attention', after: { at: toDo.at, key: JSON.stringify(['todo', 'p_1', 't_5']), priority: 1 },
    } }]);
    expect(view.host.innerHTML).toContain('报价 20');
    expect(view.host.innerHTML).toContain('报价 1"');
    expect(view.host.innerHTML).not.toContain('报价 21');
    expect(view.host.innerHTML).toContain('销售日报');
    expect(view.host.innerHTML).toContain('展开其余 1 条');
    expect(view.host.innerHTML).toContain('收起');
    await view.run('_homeUpdates.load()');
    expect(view.host.innerHTML).toContain('报价 20');
    expect(view.host.innerHTML).toContain('暂时无法加载动态');
    view.click({ updateRetry: '1' });
    await view.settle();
    expect(view.requests.at(-1)).toEqual(['projects.updates.list', { limits: { attention: 20 } }]);
    expect(view.host.innerHTML).toContain('报价 22');
    expect(view.host.innerHTML).not.toContain('报价 2"');
    expect(view.host.innerHTML).toContain('展开其余 2 条');
  });

  it.each(['refresh', 'page'])('keeps 20 rows and applies new updates when the %s result becomes available first', async first => {
    const page = Promise.withResolvers<object>();
    const refresh = Promise.withResolvers<void>();
    const latest = async ({ limits }: { limits?: { attention?: number } }) => {
      await refresh.promise;
      return quoteFeed(2, limits?.attention ?? 5);
    };
    const view = home([quoteFeed(1, 5), page.promise, latest, latest]);
    view.run('homeOnEnter()');
    await view.settle();
    view.click({ updateMore: 'attention' });
    void view.run('_homeUpdates.load()');
    void view.run('_homeUpdates.load()');
    const releasePage = () => page.resolve({ ...quoteFeed(6, 15), recent: [] });
    if (first === 'refresh') refresh.resolve();
    else releasePage();
    await view.settle();
    if (first === 'refresh') releasePage();
    else refresh.resolve();
    await view.settle();

    expect(view.host.innerHTML).toContain('报价 21"');
    expect(view.host.innerHTML).not.toContain('报价 1"');
    expect(view.host.innerHTML).toContain('销售日报');
    expect(view.host.innerHTML).toContain('收起');
    expect(view.requests.slice(2)).toEqual([['projects.updates.list', { limits: { attention: 20 } }]]);
  });

  it('does not let a background preview started before expansion overwrite the expanded list', async () => {
    const oldPreview = Promise.withResolvers<object>();
    const view = home([quoteFeed(1, 5), oldPreview.promise, { ...quoteFeed(6, 15), recent: [] }, quoteFeed(2, 20)]);
    view.run('homeOnEnter()');
    await view.settle();
    const refreshing = view.run('_homeUpdates.load()');
    view.click({ updateMore: 'attention' });
    await view.settle();
    oldPreview.resolve(quoteFeed(1, 5));
    await refreshing;

    expect(view.host.innerHTML).toContain('报价 21"');
    expect(view.host.innerHTML).not.toContain('报价 1"');
  });

  it('honors collapse during the first expansion and can expand again from the latest preview', async () => {
    const page = Promise.withResolvers<object>();
    const view = home([quoteFeed(1, 5), page.promise, quoteFeed(2, 5), { ...quoteFeed(7, 15), recent: [] }]);
    view.run('homeOnEnter()');
    await view.settle();
    view.click({ updateMore: 'attention' });
    void view.run('_homeUpdates.load()');
    expect(view.host.innerHTML).toContain('收起');
    view.click({ updateCollapse: 'attention' });
    await view.settle();
    page.resolve({ ...quoteFeed(6, 15), recent: [] });
    await view.settle();
    expect(view.host.innerHTML).toContain('报价 6"');
    expect(view.host.innerHTML).not.toContain('报价 7"');
    expect(view.host.innerHTML).not.toContain('收起');

    view.click({ updateMore: 'attention' });
    await view.settle();
    expect(view.host.innerHTML).toContain('报价 21"');
    expect(view.requests.at(-1)?.[1].page.after.key).toBe(JSON.stringify(['todo', 'p_1', 't_6']));
  });

  it('identifies the status and type independently with icons and text in a project', () => {
    const view = home([]);
    const rows = [
      ['todo', 'review', 'todo-review', 'clipboard-list', '待办', '待确认', '查看待办'],
      ['todo', 'blocked', 'warning', 'clipboard-list', '待办', '受阻', '查看待办'],
      ['task', 'waiting_input', 'message-circle-more', 'message-square', '任务', '待回复', '去回复'],
      ['automation', 'failed', 'x-circle', 'clock', '自动化', '已失败', '查看任务'],
      ['task', 'stopped', 'stop', 'message-square', '任务', '已停止', '查看任务'],
      ['task', 'completed', 'check-circle', 'message-square', '任务', '已完成', '查看结果'],
      ['todo', 'completed', 'check-circle', 'clipboard-list', '待办', '已完成', '查看待办'],
      ['todo', 'todo', 'todo-pending', 'clipboard-list', '待办', '待处理', '查看待办'],
      ['todo', 'in_progress', 'todo-progress', 'clipboard-list', '待办', '处理中', '查看待办'],
    ];
    const realIcons = vm.createContext({ window: {} });
    vm.runInContext(fs.readFileSync(path.join(root, 'modules/icons.js'), 'utf8'), realIcons);
    for (const [kind, status, statusIcon, typeIcon, type, label, action] of rows) {
      const row = view.run('_updatesRow(' + JSON.stringify({ ...toDo, kind, status }) + ', true)');
      expect(row).toContain('class="updates-row-status is-' + status + '">[' + statusIcon + ']');
      expect(row).toContain('class="updates-row-status-label">' + label + '</span>');
      expect(row).toContain('class="updates-row-kind">[' + typeIcon + ']' + type + '</span>');
      expect(row).toContain(action + '[chevron-right]');
      expect(realIcons.window.uiIconHtml(statusIcon)).toContain('is-' + statusIcon + '"');
      expect(realIcons.window.uiIconHtml(typeIcon)).toContain('is-' + typeIcon + '"');
    }
    const pendingIcon = realIcons.window.uiIconHtml('todo-pending');
    expect(pendingIcon).toMatch(/<svg[^>]*><circle[^>]*><\/circle><\/svg>$/);
    expect(realIcons.window.uiIconHtml('chevron-right')).toMatch(/<svg/);
  });
});
