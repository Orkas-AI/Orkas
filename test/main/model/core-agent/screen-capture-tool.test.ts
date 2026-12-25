import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import { createCaptureService, type CaptureResult } from '../../../../src/main/features/screen_capture';
import { readProducedFileVersion } from '../../../../src/main/model/core-agent/task-file-ownership';
import { createScreenCaptureTool } from '../../../../src/main/model/core-agent/screen-capture-tool';
import { isToolVisibleToAgent } from '../../../../src/main/model/core-agent/tool-catalog';

const commander = { userId: 'owner', cid: 'task', kind: 'gconv', agentId: '' };
const video = { ...commander, kind: 'gmember', agentId: '79df9cc89f5f' };
const ctx = { state: {} };
describe('screen_capture', () => {
  it('a panel click before the last chunk reaches main wins a concurrent tool stop', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'capture-race-'));
    try {
      const path = join(dir, 'clip.mp4');
      const deliver = vi.fn();
      const onFileWritten = vi.fn();
      let finish: (result: CaptureResult) => void;
      const done = new Promise<CaptureResult>((resolve) => { finish = resolve; });
      const service = createCaptureService({
        current: () => true,
        permission: async () => ({}),
        pending: () => undefined,
        open: async () => ({
          stop: vi.fn(), done, deliver, saving: () => false, stoppedFromPanel: () => true,
        }),
      });
      const tool = createScreenCaptureTool({ ...commander, onFileWritten }, service.call);
      await tool.execute({ op: 'start_recording' }, ctx);
      const joined = tool.execute({ op: 'stop_recording' }, ctx);
      writeFileSync(path, 'original');
      finish!({ path });
      expect(JSON.parse((await joined).content)).toEqual({ status: 'saved', path });
      expect(deliver).toHaveBeenCalledWith(path, readProducedFileVersion(path));
      expect(onFileWritten).not.toHaveBeenCalled();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it('offers a panel-stopped clip for explicit delivery on the next turn only while it is the original file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'capture-receipt-'));
    try {
      const path = join(dir, 'clip.mp4');
      let finish: (result: CaptureResult) => void;
      const done = new Promise<CaptureResult>((resolve) => { finish = resolve; });
      const service = createCaptureService({
        current: () => true,
        permission: async () => ({}),
        pending: () => undefined,
        open: async () => ({ stop: vi.fn(), done }),
      });
      const onFileWritten = vi.fn();
      const onRecordingObserved = vi.fn();
      const nextTurn = (owner: typeof video) =>
        createScreenCaptureTool({ ...owner, onFileWritten, onRecordingObserved }, service.call);
      await nextTurn(video).execute({ op: 'start_recording' }, ctx);
      writeFileSync(path, 'original');
      finish!({ path, duration_seconds: 2 });
      await new Promise((resolve) => setImmediate(resolve));
      for (const owner of [commander, { ...video, cid: 'different' }, { ...video, userId: 'other' }]) {
        await nextTurn(owner).execute({ op: 'status' }, ctx);
      }
      expect(onRecordingObserved).not.toHaveBeenCalled();
      const receipt = await nextTurn(video).execute({ op: 'status' }, ctx);
      expect(JSON.parse(receipt.content)).toEqual({ status: 'saved', path, duration_seconds: 2 });
      expect(onRecordingObserved).toHaveBeenCalledWith(path, readProducedFileVersion(path));
      writeFileSync(path, 'a replacement');
      await nextTurn(video).execute({ op: 'status' }, ctx);
      rmSync(path);
      await nextTurn(video).execute({ op: 'status' }, ctx);
      expect(onRecordingObserved).toHaveBeenCalledTimes(1);
      expect(onFileWritten).not.toHaveBeenCalled();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it('keeps OS access behind the task identity even with a forged or stale invocation', async () => {
    const host = vi.fn();
    for (const opts of [
      { ...commander, kind: 'gworker' },
      { ...video, kind: 'agent' },
      { ...video, agentId: '' },
      { ...commander, agentId: video.agentId },
      { ...video, agentId: 'VideoStudio' },
      { ...video, agentId: '814b61b027f0' },
      { ...commander, cid: '' },
    ]) {
      expect((await createScreenCaptureTool(opts, host).execute({ op: 'screenshot' }, ctx)).isError).toBe(true);
    }
    expect(host).not.toHaveBeenCalled();
    expect(isToolVisibleToAgent('screen_capture', '814b61b027f0')).toBe(false);
  });
  it('rejects paths, raw OS identities, caller labels and extra selectors before opening a window', async () => {
    const host = vi.fn();
    const tool = createScreenCaptureTool(commander, host);
    for (const input of [
      {},
      { op: 'desktop' },
      { op: 'status', window_id: 'bad' },
      { op: 'screenshot', window_id: 'window:4' },
      { op: 'start_recording', output_path: '../a' },
      { op: 'list_windows', actor: 'video' },
      { op: 'screenshot', audio: true },
    ]) {
      expect((await tool.execute(input, ctx)).isError).toBe(true);
    }
    expect(host).not.toHaveBeenCalled();
  });
  it('the parent turn can still cancel recording once the per-call tool is done', async () => {
    const parent = new AbortController();
    const child = new AbortController();
    let scope: AbortSignal;
    const tool = createScreenCaptureTool({ ...commander, turnSignal: parent.signal }, async (_input, signal) => {
      scope = signal;
      return { status: 'recording' };
    });
    await tool.execute({ op: 'start_recording' }, { ...ctx, signal: child.signal });
    expect(scope.aborted).toBe(false);
    parent.abort();
    expect(scope.aborted).toBe(true);
    expect(child.signal.aborted).toBe(false);
  });
  it('uses the six direct operations and closes on user cancellation or required restart', async () => {
    for (const opts of [commander, video]) {
      const host = vi.fn(async () => ({ status: 'ok' }));
      const tool = createScreenCaptureTool(opts, host);
      for (const op of [
        'check_permission',
        'list_windows',
        'screenshot',
        'start_recording',
        'status',
        'stop_recording',
      ]) {
        const result = await tool.execute({ op }, ctx);
        expect(JSON.parse(result.content)).toEqual({ status: 'ok' });
        expect(host.mock.lastCall?.[0]).toMatchObject({
          userId: 'owner',
          cid: 'task',
          actor: opts === video ? 'video' : 'commander',
          op,
        });
      }
      for (const error of ['cancelled', 'restart_required', 'window_lost', 'encoder_unavailable', 'invalid_video']) {
        host.mockResolvedValueOnce({ error } as any);
        expect(await tool.execute({ op: 'screenshot' }, ctx)).toMatchObject({
          isError: true,
          synthesizeAndEndTurn: true,
        });
      }
    }
  });
});
