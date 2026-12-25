import { composerAccessorSource } from './composer-test-source';
import { describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vm from 'node:vm';
import { performance } from 'node:perf_hooks';
import { webcrypto } from 'node:crypto';

const autoSource = fs.readFileSync(
  path.join(__dirname, '../../src/renderer/modules/auto.js'),
  'utf8',
);
function createHarness(
  invokeImpl: (channel: string, payload?: unknown) => Promise<unknown>,
  refreshImpl: () => Promise<void> = async () => {},
): { context: vm.Context } {
  const elements: Record<string, Record<string, unknown>> = {
    'auto-submit-btn': { disabled: false },
    'auto-task-input': { value: 'Run the daily summary' },
    'auto-title-input': { value: 'Daily summary' },
    'auto-enabled-input': { checked: true },
    'auto-date-input': { value: '2026-08-06' },
    'auto-hourly-interval-input': { value: '6' },
    'auto-end-date-input': { value: '2026-12-31' },
    'auto-end-count-input': { value: '4' },
  };
  const document = {
    readyState: 'loading',
    addEventListener: vi.fn(),
    getElementById: vi.fn((id: string) => elements[id] || null),
  };
  const window = {
    orkas: { invoke: vi.fn(invokeImpl) },
    addEventListener: vi.fn(),
  } as Record<string, unknown>;
  const context = vm.createContext({
    window,
    document,
    performance,
    crypto: webcrypto,
    createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
    t: (key: string) => key,
    uiAlert: vi.fn(async () => {}),
    Promise,
    Date,
    Math,
    Set,
    Array,
    String,
    Number,
    Object,
    RegExp,
    setTimeout,
    clearTimeout,
  });
  vm.runInContext(composerAccessorSource, context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../../src/renderer/shared/auto-attachment-names.js'), 'utf8'), context);
  vm.runInContext(autoSource, context, { filename: 'auto.js' });
  context.__refreshImpl = refreshImpl;
  vm.runInContext(`
    _autoFreqSel = { getValue: () => 'daily' };
    _autoEndSel = { getValue: () => 'none' };
    _autoHourSel = { getValue: () => '9' };
    _autoMinuteSel = { getValue: () => '30' };
    _autoWeekdaySel = { getValue: () => '1' };
    _autoMonthlyDaySel = { getValue: () => '1' };
    _autoCurrentRecipient = { kind: 'commander' };
    _autoCurrentAttachments = [];
    _autoEditingTaskId = null;
    _autoCurrentTaskId = '';
    _autoOnSaved = null;
    _autoResetForm = () => {};
    loadAutoList = (...args) => __refreshImpl(...args);
  `, context);
  return { context };
}

describe('Automation create IPC contract', () => {
  it.each([
    ['unconfirmed', 'auto.launch_unconfirmed'],
    ['agent_disabled', 'auto.launch_agent_disabled'],
    ['not_sent', 'auto.launch_not_sent'],
    ['create_failed', 'auto.launch_create_failed'],
    [undefined, 'auto.run_failed'],
  ])('reports manual launch failure %s once without retrying or exposing diagnostics', async (reason, message) => {
    const invoke = vi.fn(async () => ({ ok: false, reason, error: 'private-diagnostic' }));
    const { context } = createHarness(invoke);
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../../src/renderer/modules/project-updates.js'), 'utf8'), context);
    let click!: (event: object) => Promise<void>;
    context._ensureAutoMenu = () => ({
      style: {}, dataset: {}, setAttribute() {}, querySelector: () => null,
      querySelectorAll: () => [{ dataset: { action: 'run-now' }, addEventListener(_: string, fn: typeof click) { click = fn; } }],
    });
    context.document.querySelectorAll = () => [];
    context._closeAutoRowMenu = () => {};
    context.escapeHtml = String;
    context._openAutoRowMenu({ closest() {}, setAttribute() {}, getAttribute() {}, getBoundingClientRect: () => ({}) },
      { id: 'task', enabled: true });
    await click({ stopPropagation() {} });
    expect(context.uiAlert).toHaveBeenCalledExactlyOnceWith(message);
    expect(invoke).toHaveBeenCalledExactlyOnceWith('autoTasks.runNow', { taskId: 'task' });
  });

  it.each([
    ['toggle-enabled', false, 'auto.enable_failed'],
    ['toggle-enabled', true, 'auto.disable_failed'],
    ['delete', true, 'auto.delete_failed'],
  ] as const)('shows a safe failure for %s on enabled=%s', async (action, enabled, message) => {
    for (const rejects of [true, false]) {
      const invoke = vi.fn(async () => {
        if (rejects) throw new Error('private-diagnostic');
        return { ok: false, error: 'private-diagnostic' };
      });
      const { context } = createHarness(invoke);
      let click!: (event: object) => Promise<void>;
      context._ensureAutoMenu = () => ({
        style: {}, dataset: {}, setAttribute() {}, querySelector: () => null,
        querySelectorAll: () => [{ dataset: { action }, addEventListener(_: string, fn: typeof click) { click = fn; } }],
      });
      context.document.querySelectorAll = () => [];
      context._closeAutoRowMenu = () => {};
      context.uiConfirm = async () => true;
      context.uiToast = vi.fn();
      context.escapeHtml = String;
      const afterChange = vi.fn();
      const task = { id: 'task', enabled };
      context._openAutoRowMenu({ closest() {}, setAttribute() {}, getAttribute() {}, getBoundingClientRect: () => ({}) },
        task, { afterChange });
      await click({ stopPropagation() {} });
      expect(context.uiToast).toHaveBeenCalledExactlyOnceWith(message, { variant: 'error' });
      expect(context.uiAlert).not.toHaveBeenCalled();
      expect(task.enabled).toBe(enabled);
      expect(afterChange).not.toHaveBeenCalled();
      expect(invoke).toHaveBeenCalledTimes(1);
    }
  });

  it('keeps a late error out of the next dialog and leaves its pending save locked', async () => {
    let failFirst!: (error: Error) => void;
    let finishSecond!: (result: unknown) => void;
    const invoke = vi.fn<() => Promise<unknown>>()
      .mockImplementationOnce(() => new Promise((_, reject) => { failFirst = reject; }))
      .mockImplementationOnce(() => new Promise(resolve => { finishSecond = resolve; }));
    const { context } = createHarness(invoke);
    const first = context._autoSubmitForm();
    context._hideAutoDialog();
    context.document.getElementById('auto-title-input').value = 'Next draft';
    const second = context._autoSubmitForm();
    failFirst(new Error('old request failed'));
    await first;
    expect(context.uiAlert).not.toHaveBeenCalled();
    expect(context.document.getElementById('auto-submit-btn').disabled).toBe(true);
    await context._autoSubmitForm();
    expect(invoke).toHaveBeenCalledTimes(2);
    finishSecond({ task: { id: 'second' } });
    await second;
    expect(context.document.getElementById('auto-submit-btn').disabled).toBe(false);
  });

  it.each(['import', 'paste'])('reserves explicit names before numbering duplicate files on %s', async source => {
    const invoke = vi.fn(async (channel: string, input: any) => {
      if (channel === 'autoTasks.allocateDraftId') return { id: 'at_order' };
      return { name: input?.name, task: { id: 'at_order' } };
    });
    const { context } = createHarness(invoke);
    const names = ['report.txt', 'report.txt', 'report (2).txt', 'REPORT.txt'];
    if (source === 'import') {
      await context._autoImportPaths(names.map((name, i) => ({ path: '/' + i + '/' + name, name })));
    } else {
      context._arrayBufferToBase64 = () => 'YQ==';
      await context._autoUploadFiles(names.map(name => ({
        name, size: 1, arrayBuffer: async () => new Uint8Array([1]).buffer,
      })), 'paste');
    }
    await context._autoSubmitForm();
    expect(invoke).toHaveBeenCalledWith('autoTasks.create', expect.objectContaining({
      attachments: ['report.txt', 'report (3).txt', 'report (2).txt', 'REPORT (4).txt'],
    }));
  });

  it('retries draft allocation and shares it across imports and the native picker until both finish', async () => {
    let allocations = 0;
    let finish!: (value: unknown) => void;
    const invoke = vi.fn(async (channel: string, input: any) => {
      if (channel === 'autoTasks.allocateDraftId') {
        if (++allocations === 1) throw new Error('unavailable');
        return { id: 'at_' + allocations };
      }
      if (channel.endsWith('.import')) return { name: input.name };
      if (channel.endsWith('.pickAndUpload')) return new Promise(resolve => { finish = resolve; });
      return { task: { id: input.id } };
    });
    const { context } = createHarness(invoke);
    const add = () => context._autoImportPaths([{ path: '/fixture/notes.txt', name: 'notes.txt' }]);
    await add();
    expect(context.uiAlert).toHaveBeenCalledWith('auto.save_failed');
    expect(invoke.mock.calls.map(([channel]) => channel)).toEqual(['autoTasks.allocateDraftId']);
    const imported = add();
    const picked = context._autoPickAndUploadFiles();
    await imported;
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    await context._autoSubmitForm();
    expect(context.uiAlert).toHaveBeenCalledWith('chat.attach_still_uploading');
    expect(invoke.mock.calls.some(([channel]) => channel === 'autoTasks.create')).toBe(false);
    finish({ items: ['plan.md'] });
    await picked;
    await context._autoSubmitForm();
    const writes = invoke.mock.calls.filter(([channel]) => channel.startsWith('autoTasks.attachments.'));
    expect(writes).toHaveLength(2);
    const { draftId } = writes[0][1];
    expect(draftId).toBeTruthy();
    for (const [, input] of writes) expect(input).toMatchObject({ taskId: 'at_2', draftId });
    expect(invoke).toHaveBeenCalledWith('autoTasks.create', expect.objectContaining({
      id: 'at_2', attachments: ['notes.txt', 'plan.md'],
      attachmentEdit: { draftId, added: ['notes.txt', 'plan.md'], removed: [] },
    }));
  });

  it('ignores a cancelled draft allocation even after another new task has files', async () => {
    let finish!: (value: { id: string }) => void;
    const invoke = vi.fn(async (channel: string, input: any) => {
      if (channel === 'autoTasks.allocateDraftId') {
        if (!finish) return new Promise<{ id: string }>(resolve => { finish = resolve; });
        return { id: 'at_new' };
      }
      if (channel.endsWith('.attachContext')) return { name: input.relPath };
      return { task: { id: input.id } };
    });
    const { context } = createHarness(invoke);
    const pending = context._autoPickAndUploadFiles();
    context._hideAutoDialog();
    await context._autoAttachLibraryFile({ rel: 'keep.md' });
    finish({ id: 'at_old' });
    await pending;
    await context._autoSubmitForm();
    expect(invoke.mock.calls.some(([channel]) => channel.endsWith('.pickAndUpload'))).toBe(false);
    expect(context.uiAlert).not.toHaveBeenCalled();
    expect(invoke).toHaveBeenCalledWith('autoTasks.create', expect.objectContaining({
      id: 'at_new', attachments: ['keep.md'],
    }));
  });

  it('does not apply a late Library response to a new form after cancellation', async () => {
    let finish!: (value: unknown) => void;
    const invoke = vi.fn(async (channel: string, _input: any) => {
      if (channel.endsWith('.attachContext')) return new Promise(resolve => { finish = resolve; });
      return { id: 'at_first' };
    });
    const { context } = createHarness(invoke);
    const pending = context._autoAttachLibraryFile({ rel: 'old.md' });
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    context._hideAutoDialog();
    vm.runInContext("_autoCurrentTaskId = ''; _autoCurrentAttachments = []", context);
    expect(invoke.mock.calls.some(([channel]) => channel.endsWith('discardDraft'))).toBe(false);
    finish({ name: 'old.md' });
    expect(await pending).toBe(false);
    expect(vm.runInContext('_autoCurrentAttachments', context)).toEqual([]);
    expect(invoke).toHaveBeenCalledWith('autoTasks.attachments.discardDraft', {
      taskId: 'at_first', draftId: expect.any(String),
    });
  });

  it('removes a new input locally and discards the empty selection after save', async () => {
    const invoke = vi.fn(async (channel: string, input: any) => {
      if (channel === 'autoTasks.allocateDraftId') return { id: 'at_old' };
      if (channel.endsWith('.attachContext')) return { name: input.relPath };
      return { task: { id: input.id } };
    });
    const { context } = createHarness(invoke);
    let remove!: () => Promise<void>;
    const button = { dataset: { idx: '0' }, addEventListener: (_: string, fn: typeof remove) => { remove = fn; } };
    const wrap = { style: {}, querySelectorAll: () => [{ querySelector: () => button }] };
    const lookup = context.document.getElementById;
    context.document.getElementById = (id: string) => id === 'auto-task-attachments' ? wrap : lookup(id);
    context.escapeHtml = String;
    await context._autoAttachLibraryFile({ rel: 'old.txt' });
    await remove();
    await context._autoSubmitForm();
    expect(invoke.mock.calls.some(([channel]) => channel.endsWith('.delete'))).toBe(false);
    const payload = invoke.mock.calls.find(([channel]) => channel === 'autoTasks.create')?.[1];
    expect(payload.id).toBe('at_old');
    expect(payload.attachments).toBeUndefined();
    expect(payload.attachmentEdit).toBeUndefined();
    expect(invoke).toHaveBeenCalledWith('autoTasks.attachments.discardDraft', {
      taskId: 'at_old', draftId: expect.any(String),
    });
  });

  it('discards a late picker result without attaching it to the reopened editor', async () => {
    let finish!: (value: unknown) => void;
    const invoke = vi.fn(async (channel: string, payload: any) => {
      if (channel.endsWith('pickAndUpload')) return new Promise(resolve => { finish = resolve; });
      return { ok: true };
    });
    const { context } = createHarness(invoke);
    const reopen = () => vm.runInContext(`
      _autoCurrentTaskId = _autoEditingTaskId = 'at_12345678';
      _autoCurrentAttachments = [{ name: 'keep.txt', status: 'ready' }];
    `, context);
    reopen();
    const pending = context._autoPickAndUploadFiles();
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    await context._autoSubmitForm();
    expect(invoke.mock.calls.some(([channel]) => channel === 'autoTasks.update')).toBe(false);
    context._hideAutoDialog();
    reopen();
    finish({ items: ['other.txt'] });
    await pending;
    expect(vm.runInContext('_autoCurrentAttachments.map(a => a.name)', context)).toEqual(['keep.txt']);
    const request = invoke.mock.calls[0][1];
    expect(request.draftId).toBeTruthy();
    expect(invoke).toHaveBeenCalledWith('autoTasks.attachments.discardDraft', {
      taskId: 'at_12345678', draftId: request.draftId,
    });
  });
  it('retains the first position after a repeated attachment finishes before its original upload', async () => {
    const invoke = vi.fn(async () => ({ task: { id: 'at_order' } }));
    const { context } = createHarness(invoke);
    vm.runInContext(`
      _autoCurrentTaskId = 'at_order';
      _autoSetAttachmentItems([
        { tempId: 'first', name: 'z-first.txt', status: 'uploading' },
        { tempId: 'middle', name: 'a-middle.txt', status: 'ready' },
        { tempId: 'last', name: 'duplicate.txt', status: 'uploading' },
      ]);
      _autoReplaceAttachmentByTempId('last', { name: 'z-first.txt', status: 'ready' });
      _autoReplaceAttachmentByTempId('first', { name: 'z-first.txt', status: 'ready' });
    `, context);
    await context._autoSubmitForm();
    expect(invoke).toHaveBeenCalledWith('autoTasks.create', expect.objectContaining({ attachments: ['z-first.txt', 'a-middle.txt'] }));
  });

  it('appends new selections after an existing automation attachment list', async () => {
    const invoke = vi.fn(async (channel: string, input: any) => channel.endsWith('upload')
      ? { name: input.name } : { task: { id: 'at_order' } });
    const { context } = createHarness(invoke);
    context._arrayBufferToBase64 = () => 'YQ==';
    vm.runInContext(`
      _autoCurrentTaskId = 'at_order';
      _autoEditingTaskId = 'at_order';
      _autoCurrentAttachments = ['z-old.txt', 'a-old.txt'].map(name => ({ name, status: 'ready' }));
    `, context);
    await context._autoUploadFiles([{ name: 'm-new.txt', size: 1, arrayBuffer: async () => new Uint8Array([2]).buffer }], 'paste');
    await context._autoSubmitForm();
    expect(invoke).toHaveBeenCalledWith('autoTasks.update', expect.objectContaining({
      updates: expect.objectContaining({ attachments: ['z-old.txt', 'a-old.txt', 'm-new.txt'] }),
    }));
  });

  it('saves consecutive additions in user order despite reversed file-read completion', async () => {
    const invoke = vi.fn(async (channel: string, input: any) => channel.endsWith('upload')
      ? { name: input.name } : { task: { id: 'at_order' } });
    const { context } = createHarness(invoke);
    context._arrayBufferToBase64 = () => 'YQ==';
    vm.runInContext("_autoCurrentTaskId = 'at_order'", context);
    let release!: () => void;
    const first = { name: 'z-first.txt', size: 1, arrayBuffer: () => new Promise<ArrayBuffer>((resolve) => {
      release = () => resolve(new Uint8Array([1]).buffer);
    }) };
    const pending = context._autoUploadFiles([first], 'paste');
    await Promise.resolve();
    await context._autoUploadFiles([{ name: 'a-second.txt', size: 1, arrayBuffer: async () => new Uint8Array([2]).buffer }], 'paste');
    release();
    await pending;
    expect(vm.runInContext('_autoCurrentAttachments.map(item => item.name)', context)).toEqual(['z-first.txt', 'a-second.txt']);
    await context._autoSubmitForm();
    expect(invoke).toHaveBeenCalledWith('autoTasks.create', expect.objectContaining({ attachments: ['z-first.txt', 'a-second.txt'] }));
  });


  it('submits hourly cadence and a scheduled-run cutoff through the canonical create IPC', async () => {
    const invoke = vi.fn(async () => ({ task: { id: 'at_hourly' } }));
    const harness = createHarness(invoke);
    vm.runInContext(`
      _autoFreqSel = { getValue: () => 'hourly' };
      _autoEndSel = { getValue: () => 'count' };
    `, harness.context);

    await vm.runInContext('_autoSubmitForm()', harness.context);

    expect(invoke).toHaveBeenCalledWith('autoTasks.create', expect.objectContaining({
      schedule: { type: 'hourly', interval_hours: 6 },
      end_condition: { type: 'count', max_runs: 4 },
    }));
  });

});
