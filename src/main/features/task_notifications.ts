import { t, type Lang } from '../i18n';
import { appConversationOwner } from '../paths';
import { createLogger } from '../logger';
import {
  subscribeTaskTerminals,
  type TaskTerminalEvent,
  type TaskTerminalListener,
  type TaskTerminalStatus,
} from './group_chat/bus';
import {
  subscribeTaskInterventions,
  type TaskInterventionEvent,
  type TaskInterventionListener,
} from '../util/task-intervention-events';

import { subscribeActivityNotifications, type ActivityNotificationEvent } from '../util/activity-notification-events';
import { registerUserSwitchHook } from './user-switch-hooks';
const log = createLogger('task-notifications');

export interface TaskNotificationHandle {
  onShow(listener: () => void): void;
  onClick(listener: () => void): void;
  onClose(listener: (reason?: string) => void): void;
  onFailed(listener: () => void): void;
  show(): void;
  close(): void;
}

export interface TaskNotificationRuntime {
  getActiveUserId(): string;
  isEnabled(): boolean;
  isForeground(): boolean;
  isSupported(): boolean;
  resolveLanguageForUser(userId: string): Lang;
  setBadgeCount(count: number): void;
  onDidEnterForeground(listener: () => void): () => void;
  onDidEnterBackground(listener: () => void): () => void;
  watchBashPermission(requestId: string, uid: string, cid: string, onResolved: () => void): (() => void) | undefined;
  createNotification(options: { title: string; body: string }): TaskNotificationHandle;
  openConversation(conversationId: string, status: TaskTerminalStatus, userId: string): void;
  focusApp(): void;
}

type ForegroundEvent = 'browser-window-focus' | 'did-become-active' | 'browser-window-blur' | 'did-resign-active';
interface TaskNotificationApp {
  isActive(): boolean;
  on(event: ForegroundEvent, listener: () => void): unknown;
  off(event: ForegroundEvent, listener: () => void): unknown;
}
interface TaskNotificationWindow {
  isDestroyed(): boolean;
  isFocused(): boolean;
  isVisible(): boolean;
  isMinimized(): boolean;
}

export function createTaskNotificationForeground(
  app: TaskNotificationApp,
  getWindows: () => readonly TaskNotificationWindow[],
  platform: NodeJS.Platform = process.platform,
): Pick<TaskNotificationRuntime, 'isForeground' | 'onDidEnterForeground' | 'onDidEnterBackground'> {
  const isMac = platform === 'darwin';
  const isForeground = isMac
    // A native sheet can take window focus while Orkas stays active. An
    // active app with only hidden or minimized windows still needs alerts.
    ? () => app.isActive() && getWindows().some(win => !win.isDestroyed() && win.isVisible() && !win.isMinimized())
    : () => getWindows().some(win => !win.isDestroyed() && win.isFocused());
  return {
    isForeground,
    onDidEnterForeground(listener) {
      const acknowledge = () => {
        if (!isMac || isForeground()) listener();
      };
      // A window can also be restored while the macOS app is already active.
      app.on('browser-window-focus', acknowledge);
      if (isMac) app.on('did-become-active', acknowledge);
      return () => {
        app.off('browser-window-focus', acknowledge);
        if (isMac) app.off('did-become-active', acknowledge);
      };
    },
    onDidEnterBackground(listener) {
      let scheduled: ReturnType<typeof setImmediate> | undefined;
      const check = () => {
        if (scheduled !== undefined) return;
        // A blur can be the first half of a switch between Orkas windows.
        scheduled = setImmediate(() => {
          scheduled = undefined;
          if (!isForeground()) listener();
        });
      };
      app.on('browser-window-blur', check);
      if (isMac) app.on('did-resign-active', check);
      return () => {
        app.off('browser-window-blur', check);
        if (isMac) app.off('did-resign-active', check);
        if (scheduled !== undefined) clearImmediate(scheduled);
      };
    },
  };
}

type TaskTerminalSubscribe = (listener: TaskTerminalListener) => () => void;
type TaskInterventionSubscribe = (listener: TaskInterventionListener) => () => void;
type TaskNotificationStatus = Exclude<TaskTerminalStatus, 'cancelled'>;
/** Name the kind and count of unread work, never its private content. */
type TaskNotificationKind = 'task' | 'automation';
type TaskNotificationEvent =
  | (Pick<TaskTerminalEvent, 'user_id' | 'conversation_id'> & { status: TaskNotificationStatus; kind: TaskNotificationKind })
  | ({ kind: 'activity' } & ActivityNotificationEvent);
const INTERVENTION_TERMINAL_COALESCE_MS = 2 * 60_000;
const MAX_RECENT_INTERVENTIONS = 256;
const SHOW_CONFIRMATION_MS = 5_000;

interface InterventionReceipt {
  key: string;
  offeredAt: number;
  batch?: NotificationBatch;
  terminal?: TaskNotificationEvent;
}

interface NotificationBatch {
  target: TaskNotificationEvent;
  increment: number;
  interventions?: Set<InterventionReceipt>;
}

interface NativeDelivery {
  batch: NotificationBatch;
  count: number;
  handle: TaskNotificationHandle;
  deadline?: ReturnType<typeof setTimeout>;
}

interface NotificationGroup {
  shown?: NativeDelivery;
  pending?: NativeDelivery;
  queued?: NotificationBatch;
}

function runKey(event: Pick<TaskInterventionEvent, 'user_id' | 'conversation_id' | 'run_id'>): string | undefined {
  if (event.run_id) return `${event.user_id}\0${event.conversation_id}\0${event.run_id}`;
}

/** Unread notifications of one kind and status for one account collapse into
 *  a single counted one, so three overnight automation failures read as
 *  "3 automation runs failed" instead of three identical alerts. */
function groupKey(event: TaskNotificationEvent): string {
  return `${event.user_id}\0${event.kind}\0${event.status}`;
}

function kindFor(event: Pick<TaskTerminalEvent, 'kind'>): TaskNotificationKind {
  return event.kind === 'automation' ? 'automation' : 'task';
}

function copyFor(
  { kind, status }: TaskNotificationEvent,
  count: number,
  lang: Lang,
): { title: string; body: string } {
  if (kind === 'activity') return {
    title: t(`notification.activity.${status}.title`, undefined, lang),
    body: t('notification.task.completed.body', undefined, lang),
  };
  return {
    title: count > 1
      ? t(`notification.${kind}.${status}.title_many`, { count }, lang)
      : t(`notification.${kind}.${status}.title`, undefined, lang),
    body: t(`notification.task.${status}.body`, undefined, lang),
  };
}

/**
 * Bridge privacy-safe bus terminal events to the operating system. The caller
 * owns all Electron dependencies so this feature stays independently testable.
 */
export function startTaskNotifications(
  runtime: TaskNotificationRuntime,
  subscribeTerminals: TaskTerminalSubscribe = subscribeTaskTerminals,
  subscribeInterventions: TaskInterventionSubscribe = subscribeTaskInterventions,
): () => void {
  let unreadCount = 0;
  const activeNotifications = new Set<TaskNotificationHandle>();
  const recentInterventions = new Map<string, InterventionReceipt>();
  const bashReminders = new Map<string, { stopWatching: () => void; remind: () => void }>();
  const groups = new Map<string, NotificationGroup>();

  const updateBadge = (nextCount: number): void => {
    unreadCount = Math.max(0, Math.trunc(nextCount));
    try {
      runtime.setBadgeCount(unreadCount);
    } catch (err) {
      // The badge is an additional best-effort attention layer. A platform
      // integration failure must not suppress the native notification.
      log.warn('task notification badge update failed', { error: (err as Error)?.message || String(err) });
    }
  };
  const closeNotification = (notification: TaskNotificationHandle): void => {
    try {
      notification.close();
    } catch (err) {
      log.warn('native task notification close failed', {
        error: (err as Error)?.message || String(err),
      });
    }
  };
  const markNotificationsRead = (): void => {
    if (unreadCount > 0) updateBadge(0);
    recentInterventions.clear();
    const notifications = [...activeNotifications];
    activeNotifications.clear();
    for (const group of groups.values()) clearTimeout(group.pending?.deadline);
    groups.clear();
    for (const notification of notifications) closeNotification(notification);
  };
  const clearBashReminders = (): void => {
    for (const reminder of bashReminders.values()) reminder.stopWatching();
    bashReminders.clear();
  };

  // Clear any stale OS-owned badge left behind by an unclean prior exit.
  updateBadge(0);
  const stopForegroundListener = runtime.onDidEnterForeground(markNotificationsRead);
  const stopUserSwitchListener = registerUserSwitchHook('task-notifications', () => {
    markNotificationsRead();
    clearBashReminders();
  });
  const canDeliver = (event: TaskNotificationEvent): boolean =>
    runtime.getActiveUserId() === event.user_id && runtime.isEnabled()
    && !runtime.isForeground() && runtime.isSupported();

  const forgetIntervention = (receipt: InterventionReceipt): void => {
    if (recentInterventions.get(receipt.key) === receipt) recentInterventions.delete(receipt.key);
  };

  const addIntervention = (batch: NotificationBatch, key: string): void => {
    const now = Date.now();
    for (const oldest of recentInterventions.values()) {
      if (now - oldest.offeredAt <= INTERVENTION_TERMINAL_COALESCE_MS) break;
      // A pending receipt still owns any deferred terminal until delivery settles.
      recentInterventions.delete(oldest.key);
    }
    if (recentInterventions.has(key) || recentInterventions.size >= MAX_RECENT_INTERVENTIONS) return;
    const receipt: InterventionReceipt = { key, offeredAt: now, batch };
    (batch.interventions ??= new Set()).add(receipt);
    recentInterventions.set(key, receipt);
  };

  const present = (
    key: string, group: NotificationGroup, batch: NotificationBatch, bashRequestId?: string,
  ): void => {
    const { target } = batch;
    let delivery: NativeDelivery | undefined;
    const discardEmptyGroup = (): void => {
      if (!group.shown && !group.pending && !group.queued && groups.get(key) === group) groups.delete(key);
    };
    const showQueued = (): void => {
      if (groups.get(key) !== group) return;
      const next = group.queued;
      group.queued = undefined;
      if (next) present(key, group, next, bashRequestId);
      discardEmptyGroup();
    };
    const settleInterventions = (shown: boolean): void => {
      for (const receipt of batch.interventions ?? []) {
        receipt.batch = undefined;
        const terminal = receipt.terminal;
        receipt.terminal = undefined;
        if (!shown) {
          forgetIntervention(receipt);
          if (terminal) deliver(terminal);
        }
      }
    };
    const reject = (close: boolean): void => {
      if (groups.get(key) !== group) return;
      if (delivery) {
        const { handle } = delivery;
        if (!activeNotifications.delete(handle)) return;
        if (group.pending === delivery) group.pending = undefined;
        if (group.shown === delivery) group.shown = undefined;
        clearTimeout(delivery.deadline);
        if (close) closeNotification(handle);
      }
      updateBadge(unreadCount - batch.increment);
      settleInterventions(false);
      if (!group.pending) showQueued();
    };

    try {
      if (!canDeliver(target)) {
        reject(false);
        return;
      }
      const lang = runtime.resolveLanguageForUser(target.user_id);
      const count = (group.shown?.count ?? 0) + batch.increment;
      const handle = runtime.createNotification(copyFor(target, count, lang));
      const candidate: NativeDelivery = { handle, batch, count };
      delivery = candidate;
      group.pending = candidate;
      activeNotifications.add(handle);
      handle.onShow(() => {
        if (groups.get(key) !== group || group.pending !== candidate) return;
        clearTimeout(candidate.deadline);
        const previous = group.shown;
        group.pending = undefined;
        group.shown = candidate;
        settleInterventions(true);
        if (previous && activeNotifications.delete(previous.handle)) closeNotification(previous.handle);
        showQueued();
      });
      handle.onFailed(() => reject(false));
      handle.onClose((reason) => {
        // A timed-out Windows toast can still be clicked in Action Center.
        if (reason === 'timedOut' || !activeNotifications.has(handle)) return;
        if (group.pending === candidate) {
          reject(false);
          return;
        }
        activeNotifications.delete(handle);
        // Keep a dismissed Bash approval's badge until its request settles.
        if (!bashRequestId && group.shown === candidate) group.shown = undefined;
        discardEmptyGroup();
      });
      handle.onClick(() => {
        try {
          if (!activeNotifications.has(handle)) return;
          if (bashRequestId && !bashReminders.has(bashRequestId)) return;
          if (runtime.getActiveUserId() !== target.user_id) {
            markNotificationsRead();
            return;
          }
          // A counted notification opens the latest item represented by this handle.
          markNotificationsRead();
          if (target.kind === 'activity') runtime.focusApp();
          else runtime.openConversation(target.conversation_id, target.status, target.user_id);
        } catch (err) {
          log.warn('task notification click failed', { error: (err as Error)?.message || String(err) });
        }
      });
      candidate.deadline = setTimeout(() => reject(true), SHOW_CONFIRMATION_MS);
      candidate.deadline.unref();
      handle.show();
    } catch (err) {
      // Native notification failures must never affect task settlement.
      reject(true);
      log.warn('native task notification failed', { error: (err as Error)?.message || String(err) });
    }
  };

  function deliver(event: TaskNotificationEvent, interventionKey?: string, bashRequestId?: string): (() => void) | undefined {
    if (('conversation_id' in event && appConversationOwner(event.conversation_id)) || !canDeliver(event)) return;
    const key = bashRequestId ? `${groupKey(event)}\0${bashRequestId}` : groupKey(event);
    const count = event.kind === 'activity' ? event.count : undefined;
    const increment = Math.max(1, Math.min(10_000, Math.trunc(count || 1)));
    let group = groups.get(key);
    if (!group) {
      group = {};
      groups.set(key, group);
    }
    const batch = group.queued ?? { target: event, increment: 0 };
    batch.target = event;
    batch.increment += increment;
    if (interventionKey) addIntervention(batch, interventionKey);
    updateBadge(unreadCount + increment);
    if (group.pending) group.queued = batch;
    else {
      group.queued = undefined;
      present(key, group, batch, bashRequestId);
    }

    if (!bashRequestId || groups.get(key) !== group) return;
    return () => {
      if (groups.get(key) !== group) return;
      const delivery = group.pending ?? group.shown;
      if (!delivery) return;
      groups.delete(key);
      clearTimeout(delivery.deadline);
      for (const receipt of delivery.batch.interventions ?? []) forgetIntervention(receipt);
      if (activeNotifications.delete(delivery.handle)) closeNotification(delivery.handle);
      updateBadge(unreadCount - delivery.batch.increment);
    };
  }

  const unsubscribeTerminals = subscribeTerminals((event: TaskTerminalEvent) => {
    if (event.status === 'cancelled') return;
    const target = {
      user_id: event.user_id,
      conversation_id: event.conversation_id,
      status: event.status,
      kind: kindFor(event),
    };
    const key = runKey(event);
    const receipt = key ? recentInterventions.get(key) : undefined;
    if (receipt) {
      if (Date.now() - receipt.offeredAt <= INTERVENTION_TERMINAL_COALESCE_MS) {
        if (receipt.batch) receipt.terminal = target;
        return;
      }
      forgetIntervention(receipt);
    }
    deliver(target);
  });
  const unsubscribeInterventions = subscribeInterventions((event: TaskInterventionEvent) => {
    const target = {
      user_id: event.user_id,
      conversation_id: event.conversation_id,
      status: 'waiting_input',
      kind: 'task',
    } as const;
    const requestId = event.bash_request_id;
    const key = runKey(event);
    if (!requestId) {
      deliver(target, key);
      return;
    }
    if (bashReminders.has(requestId) || runtime.getActiveUserId() !== event.user_id) return;
    let retract: (() => void) | undefined;
    const stopWatching = runtime.watchBashPermission(requestId, event.user_id, event.conversation_id, () => {
      bashReminders.delete(requestId);
      retract?.();
    });
    if (!stopWatching) return;
    const remind = () => { retract ??= deliver(target, key, requestId); };
    bashReminders.set(requestId, { stopWatching, remind });
    remind();
  });
  const stopBackgroundListener = runtime.onDidEnterBackground(() => {
    for (const reminder of bashReminders.values()) reminder.remind();
  });

  const unsubscribeActivity = subscribeActivityNotifications(event => deliver({ ...event, kind: 'activity' }));
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    unsubscribeActivity();
    unsubscribeTerminals();
    unsubscribeInterventions();
    stopForegroundListener();
    stopBackgroundListener();
    stopUserSwitchListener();
    clearBashReminders();
    markNotificationsRead();
  };
}
