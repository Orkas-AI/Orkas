import { execFileSync } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { saveCapture, type Destination } from '../../../src/main/features/screen_capture_output';
import { bundledFfmpegPaths } from '../../../src/main/util/bundled-runtime';

let root: string;
let dest: Destination;
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'capture-output-'));
  dest = { root, directory: root, current: async () => true };
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});
it('rejects a destination outside the task root without reading frames', async () => {
  const read = vi.fn();
  const res = await saveCapture({ ...dest, directory: path.dirname(root) }, new AbortController().signal, read);
  expect(res.error).toBe('workspace_unavailable');
  expect(read).not.toHaveBeenCalled();
});
it('discards an invalid screenshot or empty recording, and cleans temporary files', async () => {
  const { signal } = new AbortController();
  expect((await saveCapture(dest, signal, Buffer.alloc(32))).error).toBe('invalid_frame');
  expect((await saveCapture(dest, signal, async () => ({ end: true }))).error).toBe('invalid_video');
  expect(await readdir(root)).toEqual([]);
});
it('discards partial frames on source loss or task cancellation', async () => {
  for (const stop of ['window_lost', 'cancelled']) {
    const cancel = new AbortController();
    let calls = 0;
    const res = await saveCapture(dest, cancel.signal, async () => {
      if (!calls++) return { bytes: Buffer.alloc(512) };
      if (stop === 'window_lost') return { error: stop };
      cancel.abort();
      return { end: true };
    });
    expect(res).toEqual({ error: stop });
    expect(await readdir(root)).toEqual([]);
  }
});
it('keeps screen timing without encoding a frame for every millisecond between UI changes', async () => {
  const { ffmpeg, ffprobe } = bundledFfmpegPaths();
  if (!ffmpeg || !ffprobe) throw Error('Window capture requires ffmpeg and ffprobe');
  // A burst of typing, then irregular repaints. Live WebM uses a millisecond
  // time base and has no known frame rate or duration in the header.
  const times = [0, 40, 80, 120, 160, 200, 240, 542, 797, 851, 1002];
  const webm = execFileSync(ffmpeg, [
    '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=64x48:r=1000:d=1.1',
    '-vf', 'select=' + times.map((ms) => 'eq(n\\,' + ms + ')').join('+'),
    '-fps_mode', 'vfr', '-c:v', 'libvpx', '-f', 'webm', '-live', '1', 'pipe:1',
  ]);
  let sent = false;
  const result = await saveCapture(dest, new AbortController().signal, async () => {
    if (sent) return { end: true };
    sent = true;
    return { bytes: webm };
  });
  expect(result.status).toBe('saved');
  const { streams } = JSON.parse(execFileSync(ffprobe, [
    '-v', 'error', '-count_frames', '-show_entries', 'stream=codec_type,nb_read_frames,duration',
    '-of', 'json', result.path!,
  ], { encoding: 'utf8' }));
  expect(streams.map((stream: { codec_type: string }) => stream.codec_type)).toEqual(['video']);
  const duration = Number(streams[0].duration);
  expect(Number(streams[0].nb_read_frames)).toBeLessThanOrEqual(Math.ceil(duration * 30));
  expect(Math.abs(duration - times.at(-1)! / 1000)).toBeLessThan(0.1);
});
// 2026-12-20 review: encoding had a fixed 120 s limit while a recording may last 600 s.
// A ten-minute 4K recording needs about 300 s on a fast laptop, and a timed-out
// encode deletes the raw recording with nothing left to recover.
it('gives the encoder at least as long as the recording lasted, and no less than before for a short one', async () => {
  const { ffmpeg } = bundledFfmpegPaths();
  if (!ffmpeg) throw Error('Window capture requires ffmpeg');
  const webm = execFileSync(ffmpeg, [
    '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=64x48:r=10:d=1', '-c:v', 'libvpx', '-f', 'webm', '-live', '1', 'pipe:1',
  ]);
  const studio = await import('../../../src/main/features/video_studio');
  const run = vi.spyOn(studio, 'runVideoProcessForTest');
  vi.useFakeTimers({ toFake: ['Date', 'performance'] });
  try {
    for (const [recordedMs, clockChange] of [[1_000, 0], [600_000, 0], [600_000, -900_000]]) {
      run.mockClear();
      let sent = false;
      const result = await saveCapture(dest, new AbortController().signal, async () => {
        if (sent) return { end: true };
        sent = true;
        // The recorder hands over its data as the recording goes on.
        vi.advanceTimersByTime(recordedMs);
        if (clockChange) vi.setSystemTime(Date.now() + clockChange);
        return { bytes: webm };
      });
      expect(result.status).toBe('saved');
      const limit = run.mock.calls[0][2]!.timeoutMs!;
      expect(limit).toBeGreaterThanOrEqual(Math.max(120_000, recordedMs));
    }
  } finally {
    vi.useRealTimers();
    run.mockRestore();
  }
});
it('refuses a workspace revoked before publishing the screenshot', async () => {
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64',
  );
  let n = 0;
  dest.current = async () => ++n < 3;
  const result = await saveCapture(dest, new AbortController().signal, png);
  expect(result).toEqual({ error: 'workspace_unavailable' });
  expect(await readdir(root)).toEqual([]);
});
