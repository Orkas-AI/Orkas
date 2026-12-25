import { composerAccessorSource } from './composer-test-source';
import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import ts from 'typescript';

const readRenderer = (name: string) => readFileSync(path.join(__dirname, '../../src/renderer/modules', name), 'utf8');
const autoSource = readRenderer('auto.js');
const conversationSource = ts.createSourceFile('conversation.js', readRenderer('conversation.js'), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
const availableAgentsSource = conversationSource.statements.find(node =>
  ts.isFunctionDeclaration(node) && node.name?.text === 'projectAvailableAgentIds')!.getText(conversationSource);

const agentA = { kind: 'agent', id: 'agent-a', name: 'Agent A' };
const agentB = { kind: 'agent', id: 'agent-b', name: 'Agent B' };
const available = (...ids: string[]) => ({ ok: true, availableAgents: ids.map(agent_id => ({ agent_id })) });

/** Exercise the real form lifecycle, project-change callback, recipient chip
 * and save payload. Only native controls and IPC delivery are controlled. */
function harness() {
  const requests: Array<{ projectId: string; resolve: (result: unknown) => void; reject: (error: Error) => void }> = [];
  const saves: any[] = [];
  const invoke = vi.fn(async (channel: string, payload: any) => {
    if (channel === 'projects.bindings.list') {
      return new Promise((resolve, reject) => requests.push({ projectId: payload.projectId, resolve, reject }));
    }
    if (channel === 'autoTasks.create' || channel === 'autoTasks.update') {
      saves.push({ channel, payload });
      return { task: { id: 'saved' } };
    }
    throw new Error('Unexpected IPC: ' + channel);
  });
  const controls = new Map<string, (value: string) => void>();
  const elements: Record<string, any> = {
    'panel-auto': {},
    'auto-row-project': { hidden: false },
    'auto-title-input': { value: '' },
    'auto-recipient-name': { textContent: '', setAttribute() {}, removeAttribute() {} },
    'auto-task-input': { value: '', closest: () => null, dispatchEvent() {} },
    'auto-submit-btn': { dataset: {}, disabled: false, addEventListener() {} },
    'auto-dialog-cancel-btn': { dataset: {}, addEventListener() {} },
  };
  for (const id of ['freq', 'end', 'weekday', 'monthly-day', 'hour', 'minute', 'project', 'run-device']) {
    elements['auto-' + id + '-select'] = { id, dataset: {} };
  }
  const context = vm.createContext({
    document: { readyState: 'loading', addEventListener() {}, getElementById: (id: string) => elements[id] || null },
    window: { addEventListener() {}, orkas: { invoke } },
    _projectsCache: ['p1', 'p2', 'p3'].map(project_id => ({ project_id })),
    _aiSelectMount: (el: any, config: any) => {
      let value = config.value;
      let selection: string[] = [];
      let multiple = false;
      controls.set(el.id, next => { value = next; config.onChange?.(next); });
      return {
        getValue: () => value, setValue: (next: string) => { value = next; },
        setOptions(_options: unknown, opts?: { value?: string }) {
          if (opts?.value !== undefined) value = opts.value;
        },
        setSelection(values: string[], multi: boolean) { selection = values; multiple = multi; },
        getValues: () => selection, isMultiple: () => multiple, close() {},
      };
    },
    _autoDatePickerMount: () => null,
    t: (key: string) => key === 'chat.recipient_commander' ? 'Commander' : key,
    uiAlert: vi.fn(async () => {}),
    performance, setTimeout, clearTimeout,
  });
  vm.runInContext(composerAccessorSource, context);
  vm.runInContext(availableAgentsSource, context);
  vm.runInContext(autoSource, context, { filename: 'auto.js' });
  vm.runInContext('loadAutoList = async () => {};', context);
  const open = (opts: any = { initialProjectId: 'p1' }) => context.openAutoTaskDialog(opts);
  open();
  return {
    open, close: () => context._hideAutoDialog(),
    pick: (recipient: typeof agentA) => context.window._autoOnRecipientPicked(recipient),
    project: (id: string) => controls.get('project')!(id),
    refreshProjects(ids: string[], removed = '') {
      context._projectsCache = ids.map(project_id => ({ project_id }));
      context.window.refreshAutoProjectOptions(removed);
    },
    scope: () => context.window._autoGetProjectId(),
    projectVisible: () => !elements['auto-row-project'].hidden,
    rename: (title: string) => { elements['auto-title-input'].value = title; },
    name: () => elements['auto-recipient-name'].textContent,
    requests, saves,
    async settle(index: number, result: unknown) {
      requests[index].resolve(result);
      await new Promise<void>(resolve => setImmediate(resolve));
    },
    async reject(index: number) {
      requests[index].reject(new Error('Unavailable'));
      await new Promise<void>(resolve => setImmediate(resolve));
    },
    async save() {
      elements['auto-task-input'].value = 'Review the project';
      await context._autoSubmitForm();
    },
  };
}

describe('Automation project edits', () => {
  const task = { id: 'task1', project_id: 'p2', title: 'Original', content: 'Review the project',
    schedule: { type: 'daily', hour: 9, minute: 0 }, created_at: '2026-10-18T12:00:00Z' };

  it.each([
    { projects: [], entry: 'empty list' },
    { projects: ['p1'], entry: 'partial list' },
    { projects: ['p2'], entry: 'full list' },
    { projects: ['p2'], entry: 'project detail', projectId: 'p2' },
  ])('renames without rewriting the project from $entry', async ({ projects, projectId }) => {
    const form = harness();
    form.refreshProjects(projects);
    form.open({ task, projectId });
    form.rename('Renamed');
    expect(form.scope()).toBe('p2');
    await form.save();
    expect(form.saves[0].payload.updates).toEqual({
      title: 'Renamed', editorBase: { title: 'Original', created_at: task.created_at },
    });
    expect(form.saves[0].payload.updates).not.toHaveProperty('project_id');
  });

  it.each([
    { type: 'weekly', weekdays: [5, 2] },
    { type: 'monthly', days: [20, 1] },
  ])('does not resubmit an unchanged $type selection sorted by the picker', async schedule => {
    const form = harness();
    form.open({ task: { ...task, schedule: { ...schedule, hour: 9, minute: 0 } } });
    form.rename('Renamed');
    await form.save();
    expect(form.saves[0].payload.updates).toEqual({
      title: 'Renamed', editorBase: { title: 'Original', created_at: task.created_at },
    });
  });

  it.each([['p3', 'p3'], ['', null]] as const)('saves an explicit choice of "%s" across refresh', async (choice, saved) => {
    const form = harness();
    form.open({ task });
    form.project(choice);
    form.refreshProjects([]);
    await form.save();
    expect(form.saves[0].payload.updates).toHaveProperty('project_id', saved);
  });

  it('drops a deleted destination without moving the task to Global', async () => {
    const form = harness();
    form.open({ task });
    form.project('p3');
    form.refreshProjects(['p2'], 'p3');
    expect(form.scope()).toBe('p2');
    await form.save();
    expect(form.saves[0].payload.updates).not.toHaveProperty('project_id');
  });

  it('keeps a new destination visible on a Global task when the list becomes unavailable', async () => {
    const form = harness();
    form.open({ task: { ...task, project_id: null } });
    form.project('p3');
    form.refreshProjects([]);
    expect(form.projectVisible()).toBe(true);
    expect(form.scope()).toBe('p3');
    form.project('');
    await form.save();
    expect(form.saves[0].payload.updates).not.toHaveProperty('project_id');
  });
});

describe('Automation recipient project changes', () => {
  it('saves the newly chosen Agent when an earlier scope check returns late', async () => {
    const form = harness();
    form.pick(agentA);
    form.project('p2');
    form.pick(agentB);
    await form.settle(0, available(agentB.id));
    expect(form.name()).toBe(agentB.name);
    await form.save();
    expect(form.saves).toEqual([expect.objectContaining({
      channel: 'autoTasks.create',
      payload: expect.objectContaining({ project_id: 'p2', recipient: agentB }),
    })]);
  });

  it('preserves selection when returning to the same project before an outdated check settles', async () => {
    const form = harness();
    form.pick(agentA);
    form.project('p2');
    form.project('p3');
    form.project('p2');
    await form.settle(2, available(agentA.id));
    await form.settle(0, available(agentB.id));
    await form.settle(1, available(agentB.id));
    expect(form.name()).toBe(agentA.name);
  });

  it('does not alter a reopened edit of the same task with a previous draft check', async () => {
    const form = harness();
    const task = { id: 'task1', project_id: 'p2', recipient: agentA, content: 'Review the project' };
    form.open({ task });
    form.project('p1');
    form.project('p2');
    form.close();
    form.open({ task });
    await form.settle(1, available(agentB.id));
    await form.settle(0, available(agentB.id));
    expect(form.name()).toBe(agentA.name);
    await form.save();
    expect(form.saves[0]).toMatchObject({ channel: 'autoTasks.update', payload: {
      taskId: task.id,
    } });
    // The selected Agent survives locally and must not overwrite a newer saved choice.
    expect(form.saves[0].payload.updates).not.toHaveProperty('recipient');
    expect(form.saves[0].payload.updates).not.toHaveProperty('project_id');
    form.open({ task });
    form.pick(agentB);
    await form.save();
    expect(form.saves[1].payload.updates).toMatchObject({ recipient: agentB, editorBase: { recipient: agentA } });
  });

  it('retains the Agent on a failed lookup, but clears it on a later confirmed absence', async () => {
    const form = harness();
    form.pick(agentA);
    form.project('p2');
    await form.settle(0, { ok: false, error: 'Unavailable' });
    expect(form.name()).toBe(agentA.name);
    form.project('p3');
    await form.reject(1);
    expect(form.name()).toBe(agentA.name);
    form.project('p2');
    await form.settle(2, { ok: true });
    expect(form.name()).toBe(agentA.name);
    form.project('p3');
    await form.settle(3, available(agentA.id));
    expect(form.name()).toBe(agentA.name);
    form.project('p2');
    await form.settle(4, available());
    expect(form.name()).toBe('Commander');
  });

  it('keeps the Agent when switching back to Global while a project check is pending', async () => {
    const form = harness();
    form.pick(agentA);
    form.project('p2');
    form.project('');
    await form.settle(0, available());
    expect(form.name()).toBe(agentA.name);
    expect(form.requests.map(request => request.projectId)).toEqual(['p2']);
  });
});
