/** Only one reflection cycle per account, including outstanding tool writes.
 * Foreground tasks run independently. The host can still cancel the cycle.
 * The registry is shared by the CJS host and ESM-loaded host adapters. */
interface ReflectionLease {
  signal: AbortSignal;
  runTool<T>(execute: () => Promise<T>, signal?: AbortSignal): Promise<T>;
  close(): Promise<void>;
}
interface ActiveReflection {
  controller: AbortController;
  tools: Set<Promise<unknown>>;
}
const key = Symbol.for('orkas.reflection-coordination');
const root = globalThis as typeof globalThis & { [key]?: Map<string, ActiveReflection> };
const active = root[key] ??= new Map<string, ActiveReflection>();

/** Keep the lease until already-running tools drain, even after a quick re-enable. */
export function cancelReflection(uid: string): void {
  active.get(uid)?.controller.abort();
}

export function beginReflection(uid: string, parent?: AbortSignal): ReflectionLease | null {
  if (active.has(uid) || parent?.aborted) return null;
  const entry: ActiveReflection = { controller: new AbortController(), tools: new Set() };
  const abort = () => entry.controller.abort(parent?.reason);
  parent?.addEventListener('abort', abort, { once: true });
  active.set(uid, entry);
  let closed = false;
  return {
    signal: entry.controller.signal,
    async runTool(execute, signal) {
      const check = () => {
        if (entry.controller.signal.aborted) throw entry.controller.signal.reason;
        if (signal?.aborted) throw signal.reason;
        if (closed) throw new Error('Reflection already closed');
      };
      check();
      const work = Promise.resolve().then(() => { check(); return execute(); });
      entry.tools.add(work);
      try { return await work; }
      finally { entry.tools.delete(work); }
    },
    async close() {
      closed = true;
      parent?.removeEventListener('abort', abort);
      // A timed-out provider may return later; closed leases deny new tools.
      await Promise.allSettled([...entry.tools]);
      if (active.get(uid) === entry) active.delete(uid);
    },
  };
}
