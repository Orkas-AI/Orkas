import { describe, it, expect, vi } from 'vitest';
import { withWindowAccess, captureJournal, type AccessPort } from '../../../src/main/features/screen_capture_access';

const scope = { cid: 'task_a', actor: 'commander' as const, op: 'start_recording' as const };
function setup() {
  let now = 100;
  let data: unknown;
  const store = () =>
    captureJournal(
      () => data,
      (v) => {
        data = JSON.parse(JSON.stringify(v));
      },
      () => now,
    );
  const pending = store();
  const abort = new AbortController();
  const port: AccessPort<string> = {
    status: vi.fn(() => 'denied' as const),
    windows: vi.fn(async () => []),
    decide: vi.fn(async () => 'settings' as const),
    open: vi.fn(async () => {}),
    signal: abort.signal,
  };
  return {
    pending,
    store,
    port,
    abort,
    expire: () => {
      now += 24 * 3600_000 + 1;
    },
  };
}
describe('user-controlled screen access', () => {
  it('holds the original operation while settings are open and retries an actual window lookup', async () => {
    const { pending, store, port } = setup();
    vi.mocked(port.decide)
      .mockResolvedValueOnce('settings')
      .mockImplementationOnce(async () => {
        expect(store().get(scope)).toMatchObject(scope);
        port.status = () => 'granted';
        return 'retry';
      });
    vi.mocked(port.windows).mockRejectedValueOnce(new Error('no access')).mockResolvedValueOnce(['window:2']);
    expect(await withWindowAccess(scope, pending, port)).toEqual({ windows: ['window:2'] });
    expect(port.open).toHaveBeenCalledOnce();
    expect(store().get(scope)).toBeUndefined();
  });
  it('restores only the pending intent after restart, never a selection or grant', async () => {
    const { pending, store, port, expire } = setup();
    vi.mocked(port.decide)
      .mockResolvedValueOnce('settings')
      .mockResolvedValueOnce('retry')
      .mockResolvedValueOnce('restart');
    expect(await withWindowAccess(scope, pending, port)).toEqual({ error: 'restart_required' });
    expect(port.windows).toHaveBeenCalledTimes(2);
    expect(store().get({ ...scope, cid: 'other' })).toBeUndefined();
    expect(store().get({ ...scope, actor: 'video' })).toBeUndefined();
    expect(store().latest()).toEqual({ ...scope, created_at_ms: 100 });
    expire();
    expect(store().latest()).toBeUndefined();
  });
  it('does not present a granted flag with a failed source read as success or as denial', async () => {
    const { pending, store, port } = setup();
    port.status = () => 'granted';
    expect(await withWindowAccess(scope, pending, port)).toEqual({ error: 'no_windows' });
    expect(port.open).not.toHaveBeenCalled();
    expect(store().latest()).toBeUndefined();
  });
  it('offers a bounded retry when enumeration fails despite a granted switch', async () => {
    const { pending, store, port } = setup();
    port.status = () => 'granted';
    vi.mocked(port.windows).mockRejectedValueOnce(Error('stale')).mockResolvedValueOnce(['window:3']);
    vi.mocked(port.decide).mockResolvedValueOnce('retry');
    expect(await withWindowAccess(scope, pending, port)).toEqual({ windows: ['window:3'] });
    expect(port.decide).toHaveBeenCalledWith('unavailable');
    expect(port.open).not.toHaveBeenCalled();
    expect(store().latest()).toBeUndefined();
  });
  it('blocks restricted access even when a source can be enumerated', async () => {
    const { pending, store, port } = setup();
    port.status = () => 'restricted';
    port.windows = async () => ['window:2'];
    expect(await withWindowAccess(scope, pending, port)).toEqual({ error: 'restricted' });
    expect(port.decide).not.toHaveBeenCalled();
    expect(store().latest()).toBeUndefined();
  });
  it('leaves no grant on cancel and never retries after an aborted wait', async () => {
    const { pending, store, port, abort } = setup();
    vi.mocked(port.decide).mockResolvedValueOnce('cancel');
    expect(await withWindowAccess(scope, pending, port)).toEqual({ error: 'cancelled' });
    vi.mocked(port.decide).mockImplementationOnce(async () => {
      abort.abort();
      return 'retry';
    });
    expect(await withWindowAccess(scope, pending, port)).toEqual({ error: 'cancelled' });
    expect(port.windows).toHaveBeenCalledTimes(2);
    expect(port.open).not.toHaveBeenCalled();
    expect(store().latest()).toBeUndefined();
  });
  it('bounds waiting even when the platform fails to return a source list', async () => {
    const { pending, port, abort } = setup();
    port.windows = () => new Promise(() => {});
    const wait = withWindowAccess(scope, pending, port);
    abort.abort();
    expect(await wait).toEqual({ error: 'cancelled' });
  });
  it('preserves only the pending step when the user stays in Settings past the timeout', async () => {
    vi.useFakeTimers();
    try {
      const { pending, store, port } = setup();
      vi.mocked(port.decide)
        .mockResolvedValueOnce('settings')
        .mockImplementationOnce(() => new Promise(() => {}));
      const wait = withWindowAccess(scope, pending, port);
      await vi.advanceTimersByTimeAsync(301_000);
      expect(await wait).toEqual({ error: 'restart_required' });
      expect(store().latest()).toEqual({ ...scope, created_at_ms: 100 });
    } finally {
      vi.useRealTimers();
    }
  });
  it('keeps another conversation intact and ignores malformed state', () => {
    const { pending, store } = setup();
    pending.save(scope);
    pending.save({ ...scope, cid: 'next' });
    pending.clear(scope);
    expect(store().latest()?.cid).toBe('next');
    expect(
      captureJournal(
        () => [{ ...scope, actor: 'any', created_at_ms: 1 }],
        () => {},
        () => 2,
      ).latest(),
    ).toBeUndefined();
  });
});
