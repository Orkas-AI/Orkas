// Host-only notification for a committed replacement of a saved app bundle.
type Listener = (uid: string, appId: string) => void;
const listeners = new Set<Listener>();

export function onSavedAppReplaced(listener: Listener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function notifySavedAppReplaced(uid: string, appId: string): void {
  for (const listener of listeners) listener(uid, appId);
}
