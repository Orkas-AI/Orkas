import { safeId, readJsonSync, writeJsonSync } from '../storage';
import { userCaptureRequestsFile } from '../paths';

export type CaptureOwner = { cid: string; actor: 'commander' | 'video' };
export type CaptureRequest = CaptureOwner & { op: 'list_windows' | 'screenshot' | 'start_recording' };
type Checkpoint = CaptureRequest & { created_at_ms: number };
const MAX_AGE = 24 * 3600_000;
const matches = (a: CaptureOwner, b: CaptureOwner) => a.cid === b.cid && a.actor === b.actor;

// A local restart bookmark only. Never serialize window handles, titles, pixels or consent.
export function captureJournal(read: () => unknown, write: (v: Checkpoint[]) => void, now = Date.now) {
  function rows(): Checkpoint[] {
    const saved = read();
    if (!Array.isArray(saved)) return [];
    const time = now();
    return saved
      .slice(-16)
      .filter(
        (v) =>
          v &&
          safeId(v.cid) &&
          v.cid.length <= 128 &&
          (v.actor === 'commander' || v.actor === 'video') &&
          ['list_windows', 'screenshot', 'start_recording'].includes(v.op) &&
          Number.isSafeInteger(v.created_at_ms) &&
          time >= v.created_at_ms &&
          time - v.created_at_ms < MAX_AGE,
      )
      .map(({ cid, actor, op, created_at_ms }) => ({ cid, actor, op, created_at_ms }));
  }
  return {
    latest: () => rows().at(-1),
    get: (owner: CaptureOwner) => rows().find((v) => matches(owner, v)),
    clear(owner: CaptureOwner) {
      const current = rows();
      if (current.some((v) => matches(owner, v))) write(current.filter((v) => !matches(owner, v)));
    },
    save({ cid, actor, op }: CaptureRequest) {
      const rest = rows().filter((v) => !matches({ cid, actor }, v));
      write([...rest.slice(-15), { cid, actor, op, created_at_ms: now() }]);
    },
  };
}

export function pendingCapture(userId: string) {
  const file = userCaptureRequestsFile(userId);
  return captureJournal(
    () => readJsonSync(file),
    (entries) => writeJsonSync(file, entries),
  );
}

export interface AccessPort<T> {
  status(): string;
  windows(): Promise<T[]>;
  decide(
    stage: 'permission' | 'waiting' | 'still_blocked' | 'unavailable',
  ): Promise<'settings' | 'retry' | 'cancel' | 'restart'>;
  open(): Promise<void>;
  signal: AbortSignal;
}

// Bound OS calls that may not settle even after the window closes. The caller
// owns the signal and dismisses its UI on timeout, account switch or task stop.
export function interruptible<T>(work: Promise<T>, signal: AbortSignal, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
    };
    const cancel = () => {
      done();
      reject(new Error('cancelled'));
    };
    const timer = setTimeout(() => {
      done();
      reject(new Error('timeout'));
    }, ms);
    signal.addEventListener('abort', cancel, { once: true });
    work.then(
      (value) => {
        done();
        resolve(value);
      },
      (error) => {
        done();
        reject(error);
      },
    );
    if (signal.aborted) cancel();
  });
}

export async function withWindowAccess<T>(
  request: CaptureRequest,
  journal: ReturnType<typeof captureJournal>,
  port: AccessPort<T>,
): Promise<{ windows: T[] } | { error: string }> {
  let keep = false;
  const { signal } = port;
  try {
    if (signal.aborted) return { error: 'cancelled' };
    // macOS can quit the requester during the very first authorization prompt.
    const initial = port.status();
    if (initial === 'restricted') return { error: 'restricted' };
    if (initial !== 'granted') journal.save(request);
    for (let attempt = 0; attempt < 2; attempt++) {
      if (signal.aborted) return { error: 'cancelled' };
      const windows = await interruptible(port.windows(), signal, 12_000).catch(() => null);
      if (signal.aborted) return { error: 'cancelled' };
      const state = port.status();
      const allowed = state === 'granted' || state === 'unknown';
      if (allowed && windows?.length) return { windows };
      if (allowed && windows) return { error: 'no_windows' };
      if (state === 'restricted') return { error: 'restricted' };
      if (!journal.get(request)) journal.save(request);
      let choice = await interruptible(
        port.decide(attempt ? 'still_blocked' : allowed ? 'unavailable' : 'permission'),
        signal,
        60_000,
      );
      if (choice === 'settings' && !allowed && !attempt && !signal.aborted) {
        await interruptible(port.open(), signal, 5_000);
        // A timeout in Settings is not a denial. Keep the checkpoint and
        // let the user explicitly restart or retry when they return.
        choice = await interruptible(port.decide('waiting'), signal, 5 * 60_000).catch(() =>
          signal.aborted ? ('cancel' as const) : ('restart' as const),
        );
      }
      if (signal.aborted || choice === 'cancel') return { error: 'cancelled' };
      if (choice === 'restart' || attempt) {
        keep = true;
        return { error: 'restart_required' };
      }
    }
    return { error: 'source_unavailable' };
  } catch {
    return { error: signal.aborted ? 'cancelled' : 'permission_check_failed' };
  } finally {
    if (!keep) journal.clear(request);
  }
}
