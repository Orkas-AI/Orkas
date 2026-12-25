import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { createCaptureService, type CaptureInput, type CaptureHost } from '../../../src/main/features/screen_capture';

const task: CaptureInput = { userId: 'one', cid: 'first', actor: 'video', op: 'start_recording' };
function setup() {
  let end: (v: any) => void;
  const done = new Promise<any>((resolve) => {
    end = resolve;
  });
  const stop = vi.fn(() => end({ path: '/test/clip.mp4', duration_seconds: 1.5 }));
  const open = vi.fn(async () => ({ stop, done }));
  const host: CaptureHost = {
    current: () => true,
    permission: async () => ({ permission: 'denied' }),
    pending: () => undefined,
    open,
  };
  const service = createCaptureService(host);
  return { service, stop, open, host, end };
}
describe('window capture lifecycle', () => {
  it.each(['panel', 'tool', 'save failed', 'reset', 'delivery failed', 'already saving'])(
    'hands off a completed panel recording once without a new invocation (%s)', async (mode) => {
      const { service, host, open, end, stop } = setup();
      const file = fileURLToPath(import.meta.url);
      const deliver = vi.fn(async () => {
        if (mode === 'delivery failed') throw Error('unavailable');
      });
      host.open = async () => ({ ...await open(), deliver, saving: () => mode === 'already saving' });
      await service.call(task);
      if (mode === 'reset') service.reset();
      if (mode === 'tool' || mode === 'already saving') {
        stop.mockImplementation(() => end({ path: file }));
        const stopping = service.call({ ...task, op: 'stop_recording' });
        if (mode === 'already saving') end({ path: file });
        await stopping;
      } else {
        end(mode === 'save failed' ? { error: 'recording_failed' } : { path: file });
      }
      await new Promise((resolve) => setImmediate(resolve));
      const count = ['panel', 'delivery failed', 'already saving'].includes(mode) ? 1 : 0;
      expect(deliver).toHaveBeenCalledTimes(count);
      expect(stop).toHaveBeenCalledTimes(mode === 'tool' ? 1 : 0);
      if (count) {
        expect(await service.call({ ...task, op: 'status' })).toMatchObject({ status: 'saved', path: file });
        expect(deliver).toHaveBeenCalledTimes(1);
      }
    },
  );
  it('prevents two simultaneous opens and keeps controls and results with their owner', async () => {
    const { service, stop, open } = setup();
    const started = service.call(task);
    expect((await service.call(task)).error).toBe('busy');
    expect((await started).status).toBe('recording');
    for (const other of [{ cid: 'other' }, { userId: 'two' }, { actor: 'commander' as const }]) {
      expect((await service.call({ ...task, ...other, op: 'stop_recording' })).error).toBe('not_recording');
      expect((await service.call({ ...task, ...other, op: 'status' })).status).toBe('idle');
    }
    expect(stop).not.toHaveBeenCalled();
    expect(await service.call({ ...task, op: 'stop_recording' })).toMatchObject({
      status: 'saved',
      path: '/test/clip.mp4',
    });
    expect(stop).toHaveBeenCalledOnce();
    expect(open).toHaveBeenCalledOnce();
    expect((await service.call({ ...task, op: 'status' })).path).toBe('/test/clip.mp4');
    expect((await service.call({ ...task, cid: 'other', op: 'status' })).path).toBeUndefined();
  });
  it('does not mistake a failed or cancelled recording for a saved file', async () => {
    const { service, end } = setup();
    await service.call(task);
    end({ error: 'window_lost' });
    await new Promise((resolve) => setImmediate(resolve));
    expect(await service.call({ ...task, op: 'status' })).toMatchObject({ error: 'window_lost' });
    expect((await service.call({ ...task, op: 'stop_recording' })).path).toBeUndefined();
  });
  it('a second start cannot return an earlier saved path after cancellation', async () => {
    const { service, host } = setup();
    await service.call(task);
    expect((await service.call({ ...task, op: 'stop_recording' })).path).toBeTruthy();
    host.open = async () => ({ error: 'cancelled' });
    expect((await service.call(task)).error).toBe('cancelled');
    expect(await service.call({ ...task, op: 'status' })).toEqual({ status: 'idle' });
  });
  it('invalidates an in-flight request on account change and rejects stale calls', async () => {
    const { service, host, open, end } = setup();
    await service.call(task);
    service.reset();
    expect(open.mock.calls[0][1].aborted).toBe(true);
    end({ path: 'stale' });
    host.current = () => false;
    expect((await service.call({ ...task, op: 'status' })).error).toBe('unavailable');
    expect(open).toHaveBeenCalledOnce();
  });
  it('check does not trigger permission prompts and status reports a recoverable operation', async () => {
    const { service, host, open } = setup();
    host.pending = () => 'screenshot';
    expect((await service.call({ ...task, op: 'check_permission' })).permission).toBe('denied');
    expect(await service.call({ ...task, op: 'status' })).toMatchObject({ status: 'pending', op: 'screenshot' });
    expect(open).not.toHaveBeenCalled();
  });
});
