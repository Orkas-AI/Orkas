import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { atomicTmpPath, linkWithRetry } from '../storage';
import { isPathAllowed } from '../util/path-sandbox';
import { bundledFfmpegPaths } from '../util/bundled-runtime';
import type { CaptureResult } from './screen_capture';

export type Chunk = { bytes?: Uint8Array; error?: string; end?: boolean };
export type Destination = { root: string; directory: string; current(): Promise<boolean> };

// Stage on the same filesystem, never overwrite or expose an unfinished file
// as output. All names are generated here, not chosen by the model.
export async function saveCapture(
  dest: Destination,
  signal: AbortSignal,
  source: Buffer | (() => Promise<Chunk>),
): Promise<CaptureResult> {
  const still = Buffer.isBuffer(source);
  const output = path.join(dest.directory, 'capture-' + randomUUID() + (still ? '.png' : '.mp4'));
  const raw = atomicTmpPath(output);
  const ready = still ? raw : atomicTmpPath(output);
  const valid = async () =>
    !signal.aborted &&
    (await dest.current()) &&
    !signal.aborted &&
    isPathAllowed(output, [dest.root]) &&
    isPathAllowed(output, [dest.directory]);
  if (!(await valid())) return { error: 'workspace_unavailable' };
  await fs.mkdir(dest.directory, { recursive: true });
  if (!(await valid())) return { error: 'workspace_unavailable' };
  const dir = await fs.realpath(dest.directory);
  const file = await fs.open(raw, 'wx', 0o600);
  let duration: number | undefined;
  let recordedMs = 0;
  try {
    try {
      if (still) {
        if (source.length < 32 || source.length > 32 * 1024 * 1024 || source.readUInt32BE() !== 0x89504e47)
          return { error: 'invalid_frame' };
        await file.writeFile(source);
      } else {
        let bytes = 0;
        const began = performance.now();
        while (!signal.aborted) {
          const next = await source();
          if (next.error) return { error: next.error };
          if (next.end) break;
          if (!next.bytes?.length || (bytes += next.bytes.length) > 256 * 1024 * 1024) return { error: 'size_limit' };
          await file.writeFile(next.bytes);
        }
        if (signal.aborted) return { error: 'cancelled' };
        if (!bytes) return { error: 'invalid_video' };
        recordedMs = performance.now() - began;
      }
    } finally {
      await file.close();
    }
    if (!still) {
      const { ffmpeg, ffprobe } = bundledFfmpegPaths();
      if (!ffmpeg || !ffprobe) return { error: 'encoder_unavailable' };
      // Reuse the VideoStudio process supervisor used for its production transcodes.
      const { runVideoProcessForTest: run, probeMedia } = await import('./video_studio');
      if (!(await valid()) || (await fs.realpath(dest.directory)) !== dir) return { error: 'workspace_unavailable' };
      const encoded = await run(
        ffmpeg,
        [
          '-nostdin',
          '-v',
          'error',
          '-xerror',
          '-n',
          '-protocol_whitelist',
          'file',
          '-f',
          'webm',
          '-i',
          raw,
          '-an',
          '-vf',
          // Irregular screen updates can make FFmpeg infer 1000 fps from
          // WebM's millisecond clock. Sample by timestamp at the capture cap.
          'fps=30:eof_action=pass,pad=ceil(iw/2)*2:ceil(ih/2)*2',
          '-c:v',
          'libx264',
          '-threads',
          '3',
          '-preset',
          'veryfast',
          '-pix_fmt',
          'yuv420p',
          '-crf',
          '20',
          '-movflags',
          '+faststart',
          '-f',
          'mp4',
          ready,
        ],
        // A timed-out encode discards the recording. Ten minutes of 4K take about
        // five on a fast laptop (2026-12-21), so allow twice the recorded time.
        { signal, timeoutMs: 120_000 + 2 * recordedMs, maxOutputBytes: 4096 },
      );
      if (encoded.code !== 0 || signal.aborted) return { error: 'encoding_failed' };
      await fs.chmod(ready, 0o600);
      const media = await probeMedia(ffprobe, ready, signal);
      if (!media?.duration_seconds || !media.video?.width || !media.video.height || media.audio)
        return { error: 'invalid_video' };
      duration = media.duration_seconds;
    }
    if (!(await valid()) || (await fs.realpath(dest.directory)) !== dir) return { error: 'workspace_unavailable' };
    await linkWithRetry(ready, output);
    return { status: 'saved', path: output, ...(duration ? { duration_seconds: duration } : {}) };
  } finally {
    if ((await fs.realpath(dest.directory).catch(() => '')) === dir) {
      for (const temp of new Set([raw, ready])) await fs.rm(temp, { force: true }).catch(() => {});
    }
  }
}
