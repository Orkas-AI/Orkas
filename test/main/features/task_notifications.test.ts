import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../src/main/i18n', () => ({
  // Default to a stale English process locale. Production must pass the
  // event user's current persisted locale explicitly. A count rides the key
  // so counted copy is distinguishable from the single form.
  t: (key: string, vars?: Record<string, string | number>, lang = 'en') =>
    `${lang}:${key}${vars?.count !== undefined ? `:${vars.count}` : ''}`,
}));

vi.mock('../../../src/main/logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn() }),
}));

vi.mock('../../../src/main/features/group_chat/bus', () => ({
  subscribeTaskTerminals: vi.fn(),
}));

import {
  createTaskNotificationForeground,
  startTaskNotifications,
  type TaskNotificationRuntime,
} from '../../../src/main/features/task_notifications';
import type { TaskTerminalEvent, TaskTerminalListener } from '../../../src/main/features/group_chat/bus';
import { notifyUserSwitch } from '../../../src/main/features/user-switch-hooks';
import * as bashPermissions from '../../../src/main/model/core-agent/bash-permissions';
import {
  _resetTaskInterventionsForTest,
  captureDeliveredTaskIntervention,
  emitTaskIntervention,
  type TaskInterventionListener,
} from '../../../src/main/util/task-intervention-events';

function terminal(status: TaskTerminalEvent['status']): TaskTerminalEvent {
  return {
    run_id: 'run-1',
    user_id: 'u1',
    conversation_id: 'c1',
    kind: 'task',
    status,
    started_at_ms: 10,
    finished_at_ms: 20,
  };
}

describe('task completion notifications', () => {
  let listener: TaskTerminalListener;
  let interventionListener: TaskInterventionListener;
  let clickListener: (() => void) | null;
  let closeListener: ((reason?: string) => void) | null;
  let failedListener: (() => void) | null;
  let runtime: TaskNotificationRuntime;
  let createNotification: ReturnType<typeof vi.fn>;
  let closeNotification: ReturnType<typeof vi.fn>;
  let showNotification: ReturnType<typeof vi.fn>;
  let openConversation: ReturnType<typeof vi.fn>;
  let setBadgeCount: ReturnType<typeof vi.fn>;
  let resolveLanguageForUser: ReturnType<typeof vi.fn>;
  let stopFocusListener: ReturnType<typeof vi.fn>;
  let focusListener: (() => void) | null;
  let backgroundListener: (() => void) | null;
  let resolvePermission: (() => void) | null;
  let stopTaskNotifications: () => void;
  let unsubscribe: ReturnType<typeof vi.fn>;
  let unsubscribeInterventions: ReturnType<typeof vi.fn>;
  let activeUserId: string;
  let enabled: boolean;
  let focused: boolean;
  let supported: boolean;

  afterEach(() => { stopTaskNotifications?.(); vi.useRealTimers(); });

  beforeEach(() => {
    clickListener = null;
    closeListener = null;
    failedListener = null;
    activeUserId = 'u1';
    enabled = true;
    focused = false;
    supported = true;
    focusListener = null;
    backgroundListener = null;
    resolvePermission = null;
    closeNotification = vi.fn();
    showNotification = vi.fn();
    openConversation = vi.fn();
    setBadgeCount = vi.fn();
    resolveLanguageForUser = vi.fn(() => 'zh');
    stopFocusListener = vi.fn();
    unsubscribe = vi.fn();
    unsubscribeInterventions = vi.fn();
    createNotification = vi.fn(() => {
      let onShow: (() => void) | undefined;
      return {
        onShow: (next: () => void) => { onShow = next; },
        onClick: (next: () => void) => { clickListener = next; },
        onClose: (next: (reason?: string) => void) => { closeListener = next; },
        onFailed: (next: () => void) => { failedListener = next; },
        show: () => { showNotification(); onShow?.(); },
        close: closeNotification,
      };
    });
    runtime = {
      getActiveUserId: () => activeUserId,
      isEnabled: () => enabled,
      isForeground: () => focused,
      isSupported: () => supported,
      resolveLanguageForUser,
      setBadgeCount,
      onDidEnterForeground: (next) => {
        focusListener = next;
        return stopFocusListener;
      },
      onDidEnterBackground: (next) => {
        backgroundListener = next;
        return () => { backgroundListener = null; };
      },
      watchBashPermission: (_requestId, _uid, _cid, resolved) => {
        resolvePermission = resolved;
        return () => { resolvePermission = null; };
      },
      createNotification,
      openConversation,
      focusApp: vi.fn(),
    };
    stopTaskNotifications = startTaskNotifications(runtime, (next) => {
      listener = next;
      return unsubscribe;
    }, (next) => {
      interventionListener = next;
      return unsubscribeInterventions;
    });
  });

  it('alerts for a background update and restores Orkas while respecting account, focus and preference', async () => {
    const { emitActivityNotification } = await import('../../../src/main/util/activity-notification-events');
    const event = { user_id: 'u1', status: 'todo_review' } as const;
    emitActivityNotification({ ...event, user_id: 'other' });
    focused = true;
    emitActivityNotification(event);
    focused = false;
    enabled = false;
    emitActivityNotification(event);
    expect(createNotification).not.toHaveBeenCalled();

    enabled = true;
    emitActivityNotification(event);
    expect(createNotification).toHaveBeenCalledWith({
      title: 'zh:notification.activity.todo_review.title',
      body: 'zh:notification.task.completed.body',
    });
    expect(setBadgeCount).toHaveBeenLastCalledWith(1);
    clickListener!();
    expect(runtime.focusApp).toHaveBeenCalledOnce();
    expect(openConversation).not.toHaveBeenCalled();
  });

  it.each([
    ['completed', 'notification.task.completed.title', 'notification.task.completed.body'],
    ['stopped', 'notification.task.stopped.title', 'notification.task.stopped.body'],
    ['failed', 'notification.task.failed.title', 'notification.task.failed.body'],
    ['waiting_input', 'notification.task.waiting_input.title', 'notification.task.waiting_input.body'],
  ] as const)('shows generic localized copy for %s and routes clicks to the conversation', (status, title, body) => {
    listener(terminal(status));

    expect(createNotification).toHaveBeenCalledWith({ title: `zh:${title}`, body: `zh:${body}` });
    expect(resolveLanguageForUser).toHaveBeenLastCalledWith('u1');
    expect(setBadgeCount).toHaveBeenLastCalledWith(1);
    expect(clickListener).toBeTypeOf('function');
    clickListener!();
    expect(setBadgeCount).toHaveBeenLastCalledWith(0);
    expect(openConversation).toHaveBeenCalledWith('c1', status, 'u1');
  });

  it.each(['once', 'retain'])('keeps %s app execution terminals and interventions private while ordinary app-named tasks still notify', (mode) => {
    const conversation_id = `app_${'a'.repeat(64)}_${mode}_${'b'.repeat(32)}`;
    for (const status of ['completed', 'stopped', 'failed', 'waiting_input'] as const) {
      listener({ ...terminal(status), conversation_id });
    }
    interventionListener({ attention_id: 'connector_permission:app-scope', user_id: 'u1', conversation_id, kind: 'connector_permission' });
    expect(createNotification).not.toHaveBeenCalled();
    expect(setBadgeCount.mock.calls.map(([count]) => count)).toEqual([0]);
    listener({ ...terminal('completed'), conversation_id: 'app_notes' });
    expect(createNotification).toHaveBeenCalledOnce();
    expect(setBadgeCount).toHaveBeenLastCalledWith(1);
    clickListener!();
    expect(openConversation).toHaveBeenCalledWith('app_notes', 'completed', 'u1');
  });

  it('names an automation run by kind so it is not mistaken for a chat task', () => {
    listener({ ...terminal('failed'), kind: 'automation' });

    expect(createNotification).toHaveBeenCalledWith({
      title: 'zh:notification.automation.failed.title',
      body: 'zh:notification.task.failed.body',
    });
    clickListener!();
    expect(openConversation).toHaveBeenCalledWith('c1', 'failed', 'u1');
  });

  it('collapses unread events of one kind and status into one counted notification that opens the latest', () => {
    const handles: Array<{ close: ReturnType<typeof vi.fn>; onClose: ((reason?: string) => void) | null; onClick: (() => void) | null }> = [];
    createNotification.mockImplementation(() => {
      const handle = { close: vi.fn(), onClose: null as ((reason?: string) => void) | null, onClick: null as (() => void) | null };
      let onShow: (() => void) | undefined;
      handles.push(handle);
      return {
        onShow: (next: () => void) => { onShow = next; },
        onClick: (next: () => void) => { handle.onClick = next; },
        onClose: (next: (reason?: string) => void) => { handle.onClose = next; },
        onFailed: () => {},
        show: () => { showNotification(); onShow?.(); },
        close: handle.close,
      };
    });

    listener({ ...terminal('failed'), kind: 'automation', conversation_id: 'c-first' });
    listener({ ...terminal('failed'), kind: 'automation', conversation_id: 'c-second', run_id: 'run-2' });
    // A different status of the same kind stays its own notification.
    listener({ ...terminal('completed'), kind: 'automation', conversation_id: 'c-third', run_id: 'run-3' });

    expect(createNotification.mock.calls.map(([options]) => options.title)).toEqual([
      'zh:notification.automation.failed.title',
      'zh:notification.automation.failed.title_many:2',
      'zh:notification.automation.completed.title',
    ]);
    // The counted notification replaced the one it absorbed; every event still
    // counts toward the badge.
    expect(handles[0].close).toHaveBeenCalledOnce();
    expect(handles[1].close).not.toHaveBeenCalled();
    expect(setBadgeCount).toHaveBeenLastCalledWith(3);
    handles[1].onClick!();
    expect(openConversation).toHaveBeenCalledWith('c-second', 'failed', 'u1');
    // Reading clears every group: the next failure is a single one again.
    expect(setBadgeCount).toHaveBeenLastCalledWith(0);
    listener({ ...terminal('failed'), kind: 'automation', conversation_id: 'c-fourth', run_id: 'run-4' });
    expect(createNotification.mock.calls.at(-1)![0].title).toBe('zh:notification.automation.failed.title');

    // A toast the user dismissed starts a fresh count; one that merely timed
    // out of the screen keeps counting, since it was never acted on.
    handles.at(-1)!.onClose!();
    listener({ ...terminal('failed'), kind: 'automation', conversation_id: 'c-fifth', run_id: 'run-5' });
    expect(createNotification.mock.calls.at(-1)![0].title).toBe('zh:notification.automation.failed.title');
    handles.at(-1)!.onClose!('timedOut');
    listener({ ...terminal('failed'), kind: 'automation', conversation_id: 'c-sixth', run_id: 'run-6' });
    expect(createNotification.mock.calls.at(-1)![0].title).toBe('zh:notification.automation.failed.title_many:2');
    // Chat tasks and automation runs never share a count.
    listener({ ...terminal('failed'), conversation_id: 'c-chat', run_id: 'run-7' });
    expect(createNotification.mock.calls.at(-1)![0].title).toBe('zh:notification.task.failed.title');
  });

  function controlledNotifications() {
    const handles: Array<EventEmitter & { close: ReturnType<typeof vi.fn> }> = [];
    createNotification.mockImplementation(() => {
      const events = Object.assign(new EventEmitter(), { close: vi.fn() });
      handles.push(events);
      return {
        onShow: (next: () => void) => events.on('shown', next),
        onClick: (next: () => void) => events.on('click', next),
        onClose: (next: (reason?: string) => void) => events.on('dismissed', next),
        onFailed: (next: () => void) => events.on('failed', next),
        show: showNotification,
        close: events.close,
      };
    });
    return handles;
  }

  it.each(['rejected', 'timed out'] as const)('keeps the previous alert clickable when its replacement %s', disposition => {
    vi.useFakeTimers();
    const handles = controlledNotifications();
    listener({ ...terminal('failed'), kind: 'automation', conversation_id: 'older' });
    handles[0].emit('shown');
    listener({ ...terminal('failed'), kind: 'automation', conversation_id: 'newer', run_id: 'run-2' });
    expect(handles).toHaveLength(2);
    expect(handles[0].close).not.toHaveBeenCalled();

    if (disposition === 'rejected') handles[1].emit('failed');
    else vi.advanceTimersByTime(6_000);
    handles[1].emit('shown'); // An old platform callback cannot take over the group.
    handles[1].emit('click');
    expect(openConversation).not.toHaveBeenCalled();
    expect(setBadgeCount).toHaveBeenLastCalledWith(1);
    expect(handles[0].close).not.toHaveBeenCalled();
    handles[0].emit('click');
    expect(openConversation).toHaveBeenCalledWith('older', 'failed', 'u1');
    expect(setBadgeCount).toHaveBeenLastCalledWith(0);
  });

  it('groups new arrivals while the OS is confirming a replacement', () => {
    const handles = controlledNotifications();
    const failAutomation = (id: string) => listener({
      ...terminal('failed'), kind: 'automation', conversation_id: id, run_id: id,
    });
    failAutomation('one');
    handles[0].emit('shown');
    failAutomation('two');
    failAutomation('three');
    failAutomation('four');
    expect(handles).toHaveLength(2);
    expect(handles[0].close).not.toHaveBeenCalled();
    expect(setBadgeCount).toHaveBeenLastCalledWith(4);

    handles[1].emit('shown');
    expect(handles[0].close).toHaveBeenCalledOnce();
    handles[0].emit('click');
    expect(openConversation).not.toHaveBeenCalled();
    expect(handles).toHaveLength(3);
    expect(createNotification.mock.calls.at(-1)![0].title).toBe('zh:notification.automation.failed.title_many:4');
    handles[2].emit('shown');
    handles[2].emit('click');
    expect(openConversation).toHaveBeenCalledWith('four', 'failed', 'u1');
  });

  it.each(['foreground', 'account switch and return'] as const)('ignores late OS callbacks after %s', cleanup => {
    const handles = controlledNotifications();
    listener(terminal('completed'));
    handles[0].emit('shown');
    listener({ ...terminal('completed'), run_id: 'run-2', conversation_id: 'second' });
    listener({ ...terminal('completed'), run_id: 'run-3', conversation_id: 'third' });
    if (cleanup === 'foreground') focusListener!();
    else {
      notifyUserSwitch('u1', 'u2');
      activeUserId = 'u2';
      notifyUserSwitch('u2', 'u1');
      activeUserId = 'u1';
    }
    for (const handle of handles.slice()) {
      expect(handle.close).toHaveBeenCalledOnce();
      handle.emit('shown');
      handle.emit('click');
      handle.emit('failed');
    }
    expect(handles).toHaveLength(2);
    expect(openConversation).not.toHaveBeenCalled();
    expect(setBadgeCount).toHaveBeenLastCalledWith(0);
    listener({ ...terminal('completed'), run_id: 'run-4', conversation_id: 'fourth' });
    expect(createNotification.mock.calls.at(-1)![0].title).toBe('zh:notification.task.completed.title');
  });

  it.each(['sensitive_operation', 'interactive_cli_input'] as const)('uses background notification and waiting-input navigation for %s', kind => {
    interventionListener({
      attention_id: `${kind}:req-1`,
      user_id: 'u1',
      conversation_id: 'c1',
      kind,
    });

    expect(createNotification).toHaveBeenCalledWith({
      title: 'zh:notification.task.waiting_input.title',
      body: 'zh:notification.task.waiting_input.body',
    });
    expect(setBadgeCount).toHaveBeenLastCalledWith(1);
    clickListener!();
    expect(openConversation).toHaveBeenCalledWith('c1', 'waiting_input', 'u1');
  });

  it('receives intervention signals through the production default subscription', () => {
    stopTaskNotifications();
    _resetTaskInterventionsForTest();
    const stopDefaultSubscription = startTaskNotifications(runtime, (next) => {
      listener = next;
      return unsubscribe;
    });

    try {
      emitTaskIntervention({
        attention_id: 'delete_confirmation:req-default',
        user_id: 'u1',
        conversation_id: 'c1',
        kind: 'delete_confirmation',
      });

      expect(createNotification).toHaveBeenCalledWith({
        title: 'zh:notification.task.waiting_input.title',
        body: 'zh:notification.task.waiting_input.body',
      });
      expect(showNotification).toHaveBeenCalledOnce();
    } finally {
      stopDefaultSubscription();
      _resetTaskInterventionsForTest();
    }
  });

  it.each([false, true])('releases only the resolved Bash badge after native dismissal (focus reset=%s)', reset => {
    interventionListener({
      attention_id: 'sensitive_operation:dismissed', bash_request_id: 'dismissed',
      user_id: 'u1', conversation_id: 'c1', kind: 'sensitive_operation',
    });
    closeListener!('dismissed');
    if (reset) focusListener!();
    listener({ ...terminal('completed'), conversation_id: 'other' });
    expect(setBadgeCount).toHaveBeenLastCalledWith(reset ? 1 : 2);
    resolvePermission!();
    expect(setBadgeCount).toHaveBeenLastCalledWith(1);
  });

  it('reminds once when a foreground Bash approval is still pending on leaving Orkas', () => {
    focused = true;
    const delivered = {
      attention_id: 'sensitive_operation:request-1', bash_request_id: 'request-1',
      user_id: 'u1', conversation_id: 'c1', kind: 'sensitive_operation' as const,
    };
    interventionListener(delivered);
    expect(showNotification).not.toHaveBeenCalled();

    focused = false;
    backgroundListener?.();
    backgroundListener?.();
    expect(showNotification).toHaveBeenCalledOnce();
    clickListener!();
    expect(openConversation).toHaveBeenCalledWith('c1', 'waiting_input', 'u1');

    focused = true;
    focusListener?.();
    focused = false;
    interventionListener(delivered);
    backgroundListener?.();
    expect(showNotification).toHaveBeenCalledOnce();
  });

  it.each(['answered in the foreground', 'account switched'] as const)('skips a deferred approval after it was %s', reason => {
    focused = true;
    interventionListener({
      attention_id: 'sensitive_operation:request-2', bash_request_id: 'request-2',
      user_id: 'u1', conversation_id: 'c1', kind: 'sensitive_operation',
    });
    if (reason === 'answered in the foreground') resolvePermission?.();
    else activeUserId = 'u2';
    focused = false;
    backgroundListener?.();
    expect(showNotification).not.toHaveBeenCalled();
    expect(openConversation).not.toHaveBeenCalled();
  });

  it.each(['responded', 'task cancelled', 'account cancelled'] as const)('withdraws a background prompt that was %s at the Bash gate', async reason => {
    stopTaskNotifications();
    runtime.watchBashPermission = bashPermissions.watchBashPermission;
    _resetTaskInterventionsForTest();
    stopTaskNotifications = startTaskNotifications(runtime, () => unsubscribe);
    let requestId = '';
    bashPermissions._setBroadcastForTest((channel, payload) => {
      if (channel === 'bash:permission') {
        requestId = (payload as { request_id: string }).request_id;
        captureDeliveredTaskIntervention(channel, payload, 'u1');
      }
    });
    try {
      const decision = bashPermissions.requestBashDecision({
        uid: 'u1', cid: 'c1', agentId: 'agent-1', agentName: 'Reviewer',
        command: 'scoped approval fixture', reasons: ['sensitive_path'],
      });
      expect(showNotification).toHaveBeenCalledOnce();
      const staleClick = clickListener;
      if (reason === 'responded') bashPermissions.respond(requestId, 'allow_once');
      else if (reason === 'task cancelled') bashPermissions.cancelForCid('c1');
      else bashPermissions.cancelForUid('u1');

      expect(await decision).toBe(reason === 'responded' ? 'allow_once' : 'deny');
      expect(closeNotification).toHaveBeenCalledOnce();
      expect(setBadgeCount).toHaveBeenLastCalledWith(0);
      staleClick?.();
      expect(openConversation).not.toHaveBeenCalled();
    } finally {
      bashPermissions._resetForTest();
      bashPermissions._setBroadcastForTest(null);
      _resetTaskInterventionsForTest();
    }
  });

  it('ignores a background intervention owned by another account', () => {
    interventionListener({
      attention_id: 'connector_permission:req-u2',
      user_id: 'u2',
      conversation_id: 'c1',
      kind: 'connector_permission',
    });

    expect(createNotification).not.toHaveBeenCalled();
    expect(resolveLanguageForUser).not.toHaveBeenCalled();
    expect(setBadgeCount.mock.calls.map(([count]) => count)).toEqual([0]);
  });

  it('coalesces the same run but reports the next automation failure in the same conversation', () => {
    interventionListener({
      attention_id: 'delete_confirmation:req-1',
      user_id: 'u1',
      conversation_id: 'c1',
      kind: 'delete_confirmation',
      run_id: 'run-1',
    });
    listener(terminal('completed'));

    expect(createNotification).toHaveBeenCalledTimes(1);
    expect(showNotification).toHaveBeenCalledTimes(1);
    expect(setBadgeCount).toHaveBeenLastCalledWith(1);

    listener({ ...terminal('failed'), kind: 'automation', run_id: 'run-2' });
    expect(createNotification.mock.calls.at(-1)![0].title).toBe('zh:notification.automation.failed.title');
    expect(setBadgeCount).toHaveBeenLastCalledWith(2);

    focusListener!();
    focused = false;
    listener({ ...terminal('completed'), run_id: 'run-3' });
    expect(createNotification).toHaveBeenCalledTimes(3);
  });

  it('keeps the automation failure visible when the intervention has no proven run identity', () => {
    interventionListener({
      attention_id: 'interactive_cli_input:legacy', user_id: 'u1', conversation_id: 'c1', kind: 'interactive_cli_input',
    });
    listener({ ...terminal('failed'), kind: 'automation' });
    expect(createNotification.mock.calls.map(([options]) => options.title)).toEqual([
      'zh:notification.task.waiting_input.title', 'zh:notification.automation.failed.title',
    ]);
  });

  it.each([true, false])('settles a same-run terminal after a pending intervention is confirmed=%s', confirmed => {
    const handles = controlledNotifications();
    interventionListener({
      attention_id: 'delete_confirmation:pending', user_id: 'u1', conversation_id: 'c1',
      kind: 'delete_confirmation', run_id: 'run-1',
    });
    listener(terminal('completed'));
    expect(handles).toHaveLength(1);
    handles[0].emit(confirmed ? 'shown' : 'failed');
    expect(handles).toHaveLength(confirmed ? 1 : 2);
    if (!confirmed) expect(createNotification.mock.calls.at(-1)![0].title).toBe('zh:notification.task.completed.title');
    expect(setBadgeCount).toHaveBeenLastCalledWith(1);
  });

  it('delivers a terminal after the intervention coalescing window expires', () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    interventionListener({
      attention_id: 'connector_permission:req-1',
      user_id: 'u1',
      conversation_id: 'c1',
      kind: 'connector_permission',
      run_id: 'run-1',
    });

    now.mockReturnValue(1_000 + 2 * 60_000 + 1);
    listener(terminal('failed'));

    expect(createNotification).toHaveBeenCalledTimes(2);
    expect(showNotification).toHaveBeenCalledTimes(2);
    now.mockRestore();
  });

  it('does not coalesce another account terminal with a colliding conversation id', () => {
    interventionListener({
      attention_id: 'sensitive_operation:req-u1',
      user_id: 'u1',
      conversation_id: 'c1',
      kind: 'sensitive_operation',
    });

    activeUserId = 'u2';
    listener({ ...terminal('completed'), user_id: 'u2' });

    expect(createNotification).toHaveBeenCalledTimes(2);
    expect(showNotification).toHaveBeenCalledTimes(2);
  });

  it('does not suppress a later terminal when the intervention notification was rejected', () => {
    showNotification.mockImplementationOnce(() => {
      throw new Error('native notification unavailable');
    });
    interventionListener({
      attention_id: 'interactive_cli_input:session-1',
      user_id: 'u1',
      conversation_id: 'c1',
      kind: 'interactive_cli_input',
      run_id: 'run-1',
    });

    listener(terminal('completed'));

    expect(createNotification).toHaveBeenCalledTimes(2);
    expect(showNotification).toHaveBeenCalledTimes(2);
    expect(setBadgeCount).toHaveBeenLastCalledWith(1);
  });

  it('restores later terminal delivery after an asynchronous intervention notification failure', () => {
    interventionListener({
      attention_id: 'connector_install:req-async-failure',
      user_id: 'u1',
      conversation_id: 'c1',
      kind: 'connector_install',
      run_id: 'run-1',
    });

    expect(failedListener).toBeTypeOf('function');
    failedListener!();
    listener(terminal('failed'));

    expect(createNotification).toHaveBeenCalledTimes(2);
    expect(showNotification).toHaveBeenCalledTimes(2);
    expect(setBadgeCount.mock.calls.map(([count]) => count)).toEqual([0, 1, 0, 1]);
  });

  it('suppresses disabled, foreground, unsupported, cancelled, and other-user events', () => {
    enabled = false;
    listener(terminal('completed'));
    enabled = true;
    focused = true;
    listener(terminal('completed'));
    interventionListener({
      attention_id: 'sensitive_operation:req-focused',
      user_id: 'u1',
      conversation_id: 'c1',
      kind: 'sensitive_operation',
    });
    focused = false;
    supported = false;
    listener(terminal('failed'));
    supported = true;
    listener(terminal('cancelled'));
    listener({ ...terminal('completed'), user_id: 'u2' });

    expect(createNotification).not.toHaveBeenCalled();
    expect(resolveLanguageForUser).not.toHaveBeenCalled();
    expect(setBadgeCount).toHaveBeenCalledTimes(1);
    expect(setBadgeCount).toHaveBeenLastCalledWith(0);
  });

  it('keeps background notifications managed until focus, then closes them and clears the badge', () => {
    listener(terminal('completed'));
    listener({ ...terminal('failed'), run_id: 'run-2' });

    expect(setBadgeCount).toHaveBeenLastCalledWith(2);
    expect(showNotification).toHaveBeenCalledTimes(2);
    expect(closeNotification).not.toHaveBeenCalled();
    expect(closeListener).toBeTypeOf('function');
    closeListener!('timedOut');
    expect(focusListener).toBeTypeOf('function');
    focusListener!();
    expect(setBadgeCount).toHaveBeenLastCalledWith(0);
    expect(closeNotification).toHaveBeenCalledTimes(2);
  });

  it('does not open a stale notification after the active user changes', () => {
    listener(terminal('completed'));
    activeUserId = 'u2';
    clickListener!();

    expect(openConversation).not.toHaveBeenCalled();
    expect(setBadgeCount).toHaveBeenLastCalledWith(0);
  });

  it('releases a synchronously rejected notification and rolls back its badge', () => {
    showNotification.mockImplementationOnce(() => {
      throw new Error('native notification unavailable');
    });

    expect(() => listener(terminal('completed'))).not.toThrow();
    expect(setBadgeCount.mock.calls.map(([count]) => count)).toEqual([0, 1, 0]);
    expect(closeNotification).toHaveBeenCalledOnce();

    listener({ ...terminal('failed'), run_id: 'run-2' });
    expect(setBadgeCount).toHaveBeenLastCalledWith(1);
  });

  it('rolls back only the matching badge when native delivery fails asynchronously', () => {
    listener(terminal('completed'));

    expect(failedListener).toBeTypeOf('function');
    failedListener!();
    expect(setBadgeCount.mock.calls.map(([count]) => count)).toEqual([0, 1, 0]);

    listener({ ...terminal('failed'), run_id: 'run-2' });
    expect(setBadgeCount).toHaveBeenLastCalledWith(1);
    expect(closeNotification).not.toHaveBeenCalled();
  });

  it('removes listeners and clears the badge when stopped', () => {
    listener(terminal('completed'));

    stopTaskNotifications();

    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(unsubscribeInterventions).toHaveBeenCalledOnce();
    expect(stopFocusListener).toHaveBeenCalledOnce();
    expect(setBadgeCount).toHaveBeenLastCalledWith(0);
    expect(closeNotification).toHaveBeenCalledOnce();
  });
});

describe('task notification foreground on the desktop', () => {
  function desktop(platform: NodeJS.Platform) {
    const app = Object.assign(new EventEmitter(), { isActive: vi.fn(() => true) });
    const state = { focused: false, visible: true, minimized: false, destroyed: false };
    const window = {
      isFocused: () => state.focused,
      isVisible: () => state.visible,
      isMinimized: () => state.minimized,
      isDestroyed: () => state.destroyed,
    };
    const windows = [window];
    return { app, state, windows, ...createTaskNotificationForeground(app, () => windows, platform) };
  }

  it('treats a visible macOS app with a native sheet as foreground even without window focus', () => {
    const { app, state, isForeground } = desktop('darwin');
    expect(isForeground()).toBe(true);

    app.isActive.mockReturnValue(false);
    state.focused = true;
    expect(isForeground()).toBe(false);
  });

  it('allows macOS background notifications when the active app has no usable window', () => {
    const { state, windows, isForeground } = desktop('darwin');
    state.visible = false;
    expect(isForeground()).toBe(false);

    state.visible = true;
    state.minimized = true;
    expect(isForeground()).toBe(false);

    state.minimized = false;
    state.destroyed = true;
    expect(isForeground()).toBe(false);

    windows.length = 0;
    expect(isForeground()).toBe(false);
  });

  it('acknowledges macOS foreground return without a window focus event', () => {
    const { app, onDidEnterForeground } = desktop('darwin');
    const acknowledge = vi.fn();
    const unsubscribe = onDidEnterForeground(acknowledge);

    app.emit('did-become-active');
    expect(acknowledge).toHaveBeenCalledOnce();

    unsubscribe();
    app.emit('did-become-active');
    app.emit('browser-window-focus');
    expect(acknowledge).toHaveBeenCalledOnce();
  });

  it('keeps the macOS badge until a hidden window is restored or the app becomes active', () => {
    const { app, state, onDidEnterForeground } = desktop('darwin');
    const acknowledge = vi.fn();
    const unsubscribe = onDidEnterForeground(acknowledge);

    state.visible = false;
    app.emit('did-become-active');
    expect(acknowledge).not.toHaveBeenCalled();

    state.visible = true;
    app.isActive.mockReturnValue(false);
    app.emit('browser-window-focus');
    expect(acknowledge).not.toHaveBeenCalled();

    app.isActive.mockReturnValue(true);
    state.focused = true;
    app.emit('browser-window-focus');
    expect(acknowledge).toHaveBeenCalledOnce();
    unsubscribe();
  });

  it.each(['darwin', 'win32'] as const)('rechecks desktop foreground after a window switch on %s', async platform => {
    const { app, state, onDidEnterBackground } = desktop(platform);
    const background = vi.fn();
    const unsubscribe = onDidEnterBackground(background);
    state.focused = false;
    app.emit('browser-window-blur');
    state.focused = true;
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(background).not.toHaveBeenCalled();

    state.focused = false;
    app.isActive.mockReturnValue(false);
    app.emit(platform === 'darwin' ? 'did-resign-active' : 'browser-window-blur');
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(background).toHaveBeenCalledOnce();

    app.emit('browser-window-blur');
    unsubscribe();
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(background).toHaveBeenCalledOnce();
  });

  it.each(['win32', 'linux'] as const)('uses window focus for notification delivery and cleanup on %s', platform => {
    const { app, state, isForeground, onDidEnterForeground } = desktop(platform);
    const acknowledge = vi.fn();
    const unsubscribe = onDidEnterForeground(acknowledge);

    expect(isForeground()).toBe(false);
    app.emit('did-become-active');
    expect(acknowledge).not.toHaveBeenCalled();

    state.focused = true;
    app.emit('browser-window-focus');
    expect(isForeground()).toBe(true);
    expect(acknowledge).toHaveBeenCalledOnce();
    expect(app.isActive).not.toHaveBeenCalled();
    unsubscribe();
  });
});
