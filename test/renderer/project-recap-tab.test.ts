import { describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vm from 'node:vm';

const renderer = path.join(__dirname, '../../src/renderer/modules');
const EMPTY = { ok: true, attention: [], recent: [], totals: { attention: 0, recent: 0 }, hasNew: false };
const NEWS = { ...EMPTY, hasNew: true, computedAt: '2026-11-16T16:00:00', totals: { attention: 1, recent: 0 },
  counts: { review: 1 }, attention: [{ id: 't_1', kind: 'todo', status: 'review',
    title: 'Q4 review', projectId: 'p_a', projectName: 'Do not repeat me', at: Date.now() }] };

function mount(answers: any[]) {
  let onClick: (event: unknown) => void = () => {};
  const nodes = { 'project-recap-tab': { hidden: false }, 'project-recap-count': { textContent: '' },
    'project-recap-list': { innerHTML: '', addEventListener: (_: string, handler: typeof onClick) => { onClick = handler; } } };
  const calls: Array<[string, any]> = [];
  const push = new Map<string, (payload: unknown) => void>();
  const context = vm.createContext({
    currentUserId: 'u_1', currentView: 'project', _projectDetailPid: 'p_a', _projectDetailActiveTab: 'todo',
    setTimeout, clearTimeout, performance,
    _focusProjectTodo: vi.fn(),
    escapeHtml: (value: string) => String(value),
    t: (key: string) => key,
    getLang: () => 'en', getLocaleMeta: () => ({ intlLocale: 'en' }),
    document: { visibilityState: 'visible', hasFocus: () => true, addEventListener() {},
      getElementById: (id: string) => nodes[id as keyof typeof nodes] },
    window: { addEventListener() {}, uiIconHtml: (name: string) => '[' + name + ']',
      orkas: { onPushEvent: (channel: string, handler: (payload: unknown) => void) => push.set(channel, handler),
        invoke: async (channel: string, args: any) => {
        calls.push([channel, args]);
        if (channel === 'projects.recap.markSeen') return { ok: true };
        const answer = answers.shift();
        return typeof answer === 'function' ? answer(args) : answer;
      } },
    },
  });
  for (const file of ['project-updates.js', 'project-recap.js']) {
    vm.runInContext(fs.readFileSync(path.join(renderer, file), 'utf8'), context);
  }
  const click = (dataset: Record<string, string>) => onClick({ target: { closest: () => ({ dataset }) } });
  return { run: (code: string) => vm.runInContext(code, context), context, nodes, calls, push, click };
}

describe("Project What's new", () => {
  it('shows a missed schedule with an automation destination', () => {
    const { run } = mount([]);
    const row = run("_updatesRow({ id: 'at_12345678', kind: 'automation', status: 'failed', title: 'Report', at: Date.now(), launchFailure: 'schedule_failed' }, true)");
    expect(row).toContain('auto.launch_schedule_failed');
    expect(row).toContain('updates.view_automation');
  });
  it('refreshes only the matching project for a scoped automation run end', async () => {
    vi.useFakeTimers();
    try {
      const view = mount([EMPTY, EMPTY, EMPTY]);
      await view.run('loadProjectRecap("p_a")');
      const ended = view.push.get('conversations:automation_run_ended')!;
      ended({ projectId: 'p_b' });
      ended({ projectId: null });
      await vi.advanceTimersByTimeAsync(300);
      expect(view.calls).toHaveLength(1);
      ended({ projectId: 'p_a' });
      await vi.advanceTimersByTimeAsync(300);
      expect(view.calls).toHaveLength(2);
      ended({ cid: 'unknown_scope' });
      await vi.advanceTimersByTimeAsync(300);
      expect(view.calls).toHaveLength(3);
    } finally { vi.useRealTimers(); }
  });
  it('renders empty and populated updates without recording that the user viewed them', async () => {
    const view = mount([EMPTY, NEWS, NEWS]);
    await view.run('loadProjectRecap("p_a")');
    expect(view.nodes['project-recap-tab'].hidden).toBe(false);
    expect(view.nodes['project-recap-list'].innerHTML).toContain('updates.empty');
    expect(view.context._projectDetailActiveTab).toBe('todo');
    await view.run('loadProjectRecap("p_a")');
    expect(view.context._projectDetailActiveTab).toBe('todo');
    expect(view.calls.map(([channel]) => channel)).not.toContain('projects.recap.markSeen');
    expect(view.nodes['project-recap-list'].innerHTML).toContain('Q4 review');
    expect(view.nodes['project-recap-list'].innerHTML).not.toContain('Do not repeat me');
    view.run('_projectDetailActiveTab = "recap"');
    view.click({ updateRow: JSON.stringify(['todo', 'p_a', 't_1']) });
    await view.run('loadProjectRecap("p_a")');
    expect(view.nodes['project-recap-list'].innerHTML).toContain('Q4 review');
    expect(view.calls.map(([channel]) => channel)).not.toContain('projects.recap.markSeen');
    expect(view.context._focusProjectTodo).toHaveBeenCalledWith("p_a", "t_1");
  });

  it('shows available project cards but no misleading complete count until the partial feed recovers', async () => {
    const view = mount([{ ...NEWS, incomplete: true }, NEWS]);
    await view.run('loadProjectRecap("p_a")');
    expect(view.nodes['project-recap-list'].innerHTML).toContain('Q4 review');
    expect(view.nodes['project-recap-list'].innerHTML).toContain('updates.partial_unavailable');
    expect(view.nodes['project-recap-count'].textContent).toBe('');
    view.click({ updateRetry: '1' });
    await new Promise(resolve => setImmediate(resolve));
    expect(view.nodes['project-recap-count'].textContent).toBe('1');
    expect(view.nodes['project-recap-list'].innerHTML).not.toContain('data-update-retry');
  });

  it('honors an explicit destination and rejects a stale project result after switching', async () => {
    let settle: (news: unknown) => void = () => {};
    const late = new Promise(resolve => { settle = resolve; });
    const view = mount([late, EMPTY]);
    const first = view.run('loadProjectRecap("p_a")');
    await view.run('_projectDetailPid = "p_b"; loadProjectRecap("p_b")');
    settle(NEWS);
    await first;
    expect(view.context._projectDetailActiveTab).toBe('todo');
    expect(view.nodes['project-recap-list'].innerHTML).toContain('updates.empty');
    expect(view.calls).toEqual([['projects.updates.list', { projectId: 'p_a' }], ['projects.updates.list', { projectId: 'p_b' }]]);
  });

  it('starts the next project in preview even if the old project had a queued refresh and expansion', async () => {
    const a = { ...NEWS, totals: { attention: 6, recent: 0 }, attention: Array.from({ length: 5 }, (_, i) =>
      ({ ...NEWS.attention[0], id: `t_${i}`, title: `Project A ${i + 1}` })) };
    const b = { ...a, attention: a.attention.map(row => ({ ...row, projectId: 'p_b', title: row.title.replace('A', 'B') })) };
    const page = Promise.withResolvers<object>();
    const scopedPreview = ({ projectId }: { projectId: string }) => projectId === 'p_b' ? b : a;
    const view = mount([a, page.promise, scopedPreview, scopedPreview]);
    await view.run('loadProjectRecap("p_a")');
    view.click({ updateMore: 'attention' });
    void view.run('loadProjectRecap("p_a")');
    const opening = view.run('_projectDetailPid = "p_b"; loadProjectRecap("p_b")');
    await opening;
    page.resolve({ ...a, attention: [{ ...NEWS.attention[0], title: 'Old page from project A' }] });
    await new Promise(resolve => setImmediate(resolve));

    const markup = view.nodes['project-recap-list'].innerHTML;
    expect(markup).toContain('Project B 5');
    expect(markup).not.toContain('Project A');
    expect(markup).not.toContain('data-update-collapse');
    expect(view.calls.filter(([, args]) => args.projectId === 'p_b')).toEqual([
      ['projects.updates.list', { projectId: 'p_b' }],
    ]);
  });
});
