/** Activity notifications carry only a local owner, count and type of update. */
export type ActivityNotificationStatus =
  | 'task_blocked'
  | 'todo_added' | 'todo_updated' | 'todo_review' | 'todo_blocked' | 'todo_completed';

export interface ActivityNotificationEvent {
  user_id: string;
  status: ActivityNotificationStatus;
  count?: number;
}

type Listener = (event: ActivityNotificationEvent) => void;
const key = Symbol.for('orkas.activity_notification.listeners');
const listeners: Set<Listener> = ((globalThis as any)[key] ??= new Set<Listener>());

export function subscribeActivityNotifications(listener: Listener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function emitActivityNotification(event: ActivityNotificationEvent): void {
  for (const listener of listeners) {
    try { listener(event); } catch { /* Attention must not fail the originating operation. */ }
  }
}

// Feed refresh is separate from native notifications and scheduler startup.
type ActivityChangeListener = (uid: string) => void;
const changeKey = Symbol.for('orkas.connector_activity.changed');
const changeListeners: Set<ActivityChangeListener> = ((globalThis as any)[changeKey] ??= new Set<ActivityChangeListener>());

export function onConnectorActivityChanged(listener: ActivityChangeListener): () => void {
  changeListeners.add(listener);
  return () => { changeListeners.delete(listener); };
}

export function notifyConnectorActivityChanged(uid: string): void {
  for (const listener of changeListeners) {
    try { listener(uid); } catch { /* Feed refresh must not fail a committed operation. */ }
  }
}
