import { spawnSync } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  capturedPictureKinds,
  checkVideoTimeline,
  loadVideoProject,
  noteTimelineBeforeChange,
  timelineAheadOfDelivery,
  parseVisualReview,
  visualReview,
  productRectOnCanvas,
  renderVideoTimeline,
  sheetVideoTimeline,
  shareOnProduct,
} from '../../../src/main/features/video_timeline_render';
import { shipVideoFile } from '../../../src/main/features/video_timeline_ship';
import { deriveVideoTimeline, timelineAudioTracks } from '../../../src/main/features/video_timeline';
import { buildVideoTrackRemuxArgs, pruneSegmentCache } from '../../../src/main/features/video_studio';
import { bundledFfmpegPaths } from '../../../src/main/util/bundled-runtime';
import type { Issue } from '../../../src/main/features/video_studio_qa';
import * as studio from '../../../src/main/features/video_studio';

// The window is faked here so the suite runs everywhere; ffmpeg is real, so frame
// extraction, encoding, joining and mixing are the real thing. Real-window pixels
// are covered by the timeline canary (test:video-timeline-canary).

const WIDTH = 160;
const HEIGHT = 284;

const electronFake = vi.hoisted(() => {
  const state: {
    captures: number;
    /** Frames the page was asked to show. */
    shown: number;
    /** Captures that still see the previous picture after the next frame shown. */
    lateCaptures: number;
    /** When set, the picture changes with every frame shown instead of staying the same. */
    moving: boolean;
    textured: boolean;
    /** A capture fails while the page shows this scene. */
    failScene: string;
    currentScene: string;
    failAtCapture: number;
    timelineKeys: string[];
    pageSections: string[];
    consoleError: string;
    calls: string[];
    previewTiles: Buffer[];
    /** What the page reports, scene by scene, as lines of words lying on a marked product. */
    productCover: Record<string, Array<{ text: string; share: number }>>;
    inspectIssues: Issue[];
  } = { captures: 0, shown: 0, lateCaptures: 0, moving: false, textured: false, failScene: '', currentScene: '', failAtCapture: -1, timelineKeys: [], pageSections: [], consoleError: '', calls: [], previewTiles: [], productCover: {}, inspectIssues: [] };
  let lateLeft = 0;
  class FakeBrowserWindow {
    private consoleHandler: ((event: { level: string; message: string }) => void) | null = null;
    webContents = {
      once: (event: string, callback: () => void) => {
        if (event === 'did-finish-load') {
          setImmediate(() => {
            if (state.consoleError) this.consoleHandler?.({ level: 'error', message: state.consoleError });
            callback();
          });
        }
      },
      on: (event: string, callback: (event: { level: string; message: string }) => void) => {
        if (event === 'console-message') this.consoleHandler = callback;
      },
      executeJavaScript: async (script: string) => {
        state.calls.push(script);
        const shownScene = /renderFrame\("([^"]+)"/.exec(script)?.[1];
        if (shownScene) {
          state.currentScene = shownScene;
          state.shown += 1;
          lateLeft = state.lateCaptures;
          state.lateCaptures = 0;
        }
        if (script.includes('productRectOnCanvas')) return state.productCover[state.currentScene] ?? [];
        if (script.includes('const issues = [];')) {
          const sampleTimeSec = Number(/const tSec = ([\d.e+-]+);/.exec(script)?.[1]);
          return state.inspectIssues.filter(issue => !issue.sceneId || issue.sceneId === state.currentScene)
            .map(issue => ({ ...issue, sampleTimeSec }));
        }
        if (script.includes('querySelectorAll') && script.includes('map((section)')) return state.pageSections;
        return script.includes('timelineKeys') ? state.timelineKeys : undefined;
      },
      capturePage: async () => {
        state.captures += 1;
        if (state.captures === state.failAtCapture) throw new Error('capture blew up');
        if (state.failScene && state.currentScene === state.failScene) throw new Error('capture blew up');
        const onSurface = lateLeft > 0 ? state.shown - 1 : state.shown;
        if (lateLeft > 0) lateLeft -= 1;
        const shade = state.moving ? (onSurface % 2 ? 0xc0 : 0x40) : 0x80;
        const bitmap = (width: number, height: number) => {
          const bytes = Buffer.alloc(width * height * 4, shade);
          if (state.textured) bytes.fill(0x10, 0, Math.floor(height / 2) * width * 4);
          return bytes;
        };
        return {
          getSize: () => ({ width: 160, height: 284 }),
          toBitmap: () => bitmap(160, 284),
          toPNG: () => Buffer.alloc(0),
          // video.check samples a smaller copy to see how empty a frame is.
          resize: ({ width }: { width: number }) => {
            const height = Math.max(1, Math.round((width * 284) / 160));
            return {
              getSize: () => ({ width, height }),
              toBitmap: () => bitmap(width, height),
              toPNG: () => state.previewTiles[onSurface - 1] ?? Buffer.alloc(0),
            };
          },
        };
      },
      invalidate: () => {},
      setFrameRate: () => {},
    };
    setContentSize() {}
    loadURL = async () => {};
    destroy() {}
  }
  return { state, FakeBrowserWindow };
});

vi.mock('electron', () => ({
  app: { commandLine: { hasSwitch: () => false }, getPath: () => os.tmpdir(), isPackaged: false },
  BrowserWindow: electronFake.FakeBrowserWindow,
  session: { fromPartition: () => ({ webRequest: { onBeforeRequest: () => {} } }) },
}));

/** What the renderer logs at info level, which is where a slow redo is looked up. */
const infoLog = vi.hoisted(() => [] as unknown[][]);
vi.mock('../../../src/main/logger', async (load) => {
  const real = await load<typeof import('../../../src/main/logger')>();
  return { ...real, createLogger: (scope: string) => {
    const log = real.createLogger(scope);
    return { ...log, info: (message: string, ...args: unknown[]) => { infoLog.push([message, ...args]); log.info(message, ...args); } };
  } };
});
const sceneCounts = () => infoLog.filter(([message]) => message === 'render scenes').map(([, counts]) => counts);

const roots: string[] = [];

function makeRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-video-timeline-'));
  roots.push(root);
  return root;
}

function ffmpeg(args: string[]): void {
  const { ffmpeg: bin } = bundledFfmpegPaths();
  const run = spawnSync(bin as string, ['-y', '-hide_banner', '-loglevel', 'error', ...args], { encoding: 'utf8' });
  if (run.status !== 0) throw new Error(run.stderr);
}

function probe(file: string): { duration: number; streams: Array<Record<string, unknown>> } {
  const { ffprobe: bin } = bundledFfmpegPaths();
  const run = spawnSync(bin as string, ['-v', 'error', '-count_frames', '-show_entries', 'format=duration:stream=codec_type,nb_read_frames,width,height,duration', '-of', 'json', file], { encoding: 'utf8' });
  const parsed = JSON.parse(run.stdout) as { format: { duration: string }; streams: Array<Record<string, unknown>> };
  return { duration: Number(parsed.format.duration), streams: parsed.streams };
}

function audioSampleRate(file: string): number {
  const { ffprobe: bin } = bundledFfmpegPaths();
  const run = spawnSync(bin as string, ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=sample_rate', '-of', 'csv=p=0', file], { encoding: 'utf8' });
  return Number(run.stdout.trim());
}

function sourceClip(file: string, seconds = 3): void {
  ffmpeg(['-f', 'lavfi', '-i', `testsrc2=s=${WIDTH}x${HEIGHT}:r=30:d=${seconds}`, '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', file]);
}

function setup(root: string, overrides: { assets?: unknown[]; manifest?: unknown; page?: string | null } = {}) {
  const production = path.join(root, 'production');
  const video = path.join(production, 'videos', 'main');
  fs.mkdirSync(path.join(production, 'media'), { recursive: true });
  fs.mkdirSync(video, { recursive: true });
  const clip = path.join(production, 'media', 'clip.mp4');
  if (!fs.existsSync(clip)) sourceClip(clip);
  const assets = overrides.assets ?? [{ id: 'clip', kind: 'video', label: 'Clip', path: 'media/clip.mp4', origin: 'upload' }];
  fs.writeFileSync(path.join(production, 'assets.json'), JSON.stringify({ assets }));
  const writeManifest = (manifest: unknown) => fs.writeFileSync(path.join(video, 'manifest.json'), JSON.stringify(manifest));
  writeManifest(overrides.manifest ?? timeline());
  if (overrides.page) fs.writeFileSync(path.join(video, 'index.html'), overrides.page);
  const output = path.join(production, 'render', 'out.mp4');
  return {
    production,
    video,
    clip,
    output,
    writeManifest,
    options: () => ({
      productionDirAbs: production,
      videoDirAbs: video,
      allowedRoots: [root],
      outputAbsPath: output,
      segmentCacheDirAbs: path.join(root, 'cache'),
      quality: 'standard' as const,
    }),
  };
}

function timeline(scenes: unknown[] = [
  { id: 'a', clips: [{ id: 'c1', asset: 'clip', in: 0, dur: 0.5 }] },
  { id: 'b', clips: [{ id: 'c2', asset: 'clip', in: 1, dur: 0.5 }] },
], extra: Record<string, unknown> = {}) {
  return {
    schema_version: 3,
    id: 'main',
    label: 'Test',
    canvas: { width: WIDTH, height: HEIGHT, fps: 30 },
    scenes,
    ...extra,
  };
}

function sha(file: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

afterEach(() => {
  electronFake.state.captures = 0;
  electronFake.state.shown = 0;
  electronFake.state.lateCaptures = 0;
  electronFake.state.moving = false;
  electronFake.state.textured = false;
  electronFake.state.failScene = '';
  electronFake.state.currentScene = '';
  electronFake.state.failAtCapture = -1;
  electronFake.state.timelineKeys = [];
  electronFake.state.pageSections = [];
  electronFake.state.consoleError = '';
  electronFake.state.calls = [];
  electronFake.state.previewTiles = [];
  electronFake.state.productCover = {};
  electronFake.state.inspectIssues = [];
  infoLog.length = 0;
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

it('keeps valid screen and photo capture evidence alongside unreadable entries', async () => {
  const root = makeRoot();
  const folder = path.join(root, 'assets', 'product', 'capture-1');
  fs.mkdirSync(folder, { recursive: true });
  const pictures = [['screen.png', 'screen bytes'], ['photo.png', 'photo bytes']] as const;
  for (const [name, bytes] of pictures) fs.writeFileSync(path.join(folder, name), bytes);
  fs.writeFileSync(path.join(folder, 'capture.json'), JSON.stringify({
    tiles: [null, { path: 'screen.png' }],
    images: [null, { path: 'photo.png', content: 'media' }, { path: 'other.png' }],
  }));
  const kinds = await capturedPictureKinds(root);
  const digest = (value: string) => crypto.createHash('sha256').update(value).digest('hex');
  expect(kinds).toEqual(new Map([[digest('screen bytes'), true], [digest('photo bytes'), false]]));
});

describe('renderVideoTimeline', () => {
  it.each([
    ['at the same size', WIDTH, HEIGHT],
    ['scaled up', WIDTH / 2, HEIGHT / 2],
    ['scaled down', WIDTH * 2, HEIGHT * 2],
  ])('cuts eligible clips %s without a page, then reuses the segments for a new mix', async (_label, sourceWidth, sourceHeight) => {
    const p = setup(makeRoot(), { manifest: timeline() });
    ffmpeg(['-f', 'lavfi', '-i', `testsrc2=s=${sourceWidth}x${sourceHeight}:r=30:d=2`, '-vf', 'setsar=1',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-color_range', 'tv', '-colorspace', 'bt709',
      '-color_primaries', 'bt709', '-color_trc', 'bt709', p.clip]);
    electronFake.state.failScene = 'a';
    const first = await renderVideoTimeline(p.options());
    expect(first).toMatchObject({ ok: true, scene_segments: { rendered: 2, reused: 0 } });
    expect(electronFake.state.captures).toBe(0);
    expect(probe(p.output).streams).toEqual([expect.objectContaining({
      codec_type: 'video', nb_read_frames: '30', width: WIDTH, height: HEIGHT,
    })]);

    const music = path.join(p.production, 'media', 'music.wav');
    ffmpeg(['-f', 'lavfi', '-i', 'sine=f=440:d=1', music]);
    const ledger = path.join(p.production, 'assets.json');
    const { assets } = JSON.parse(fs.readFileSync(ledger, 'utf8'));
    fs.writeFileSync(ledger, JSON.stringify({ assets: [...assets, {
      id: 'music', kind: 'audio', label: 'Music', path: 'media/music.wav', origin: 'upload',
    }] }));
    p.writeManifest({ ...timeline(), tracks: [{ kind: 'music', asset: 'music', volume: 1 }] });
    const mixed = await renderVideoTimeline(p.options());
    expect(mixed).toMatchObject({ ok: true, scene_segments: { rendered: 0, reused: 2 } });
    expect(electronFake.state.captures).toBe(0);
    expect(probe(p.output).streams.map((stream) => stream.codec_type)).toEqual(['video', 'audio']);
  });

  it('keeps the page composition for a clip with a different aspect ratio', async () => {
    const p = setup(makeRoot());
    ffmpeg(['-f', 'lavfi', '-i', `testsrc2=s=${WIDTH / 2}x${HEIGHT / 2 + 2}:r=30:d=2`, '-vf', 'setsar=1',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-color_range', 'tv', '-colorspace', 'bt709',
      '-color_primaries', 'bt709', '-color_trc', 'bt709', p.clip]);
    const result = await renderVideoTimeline(p.options());
    expect(result).toMatchObject({ ok: true, scene_segments: { rendered: 2, reused: 0 } });
    expect(electronFake.state.captures).toBeGreaterThan(0);
    expect(probe(p.output).streams).toEqual([expect.objectContaining({
      codec_type: 'video', nb_read_frames: '30', width: WIDTH, height: HEIGHT,
    })]);
  });

  it('falls back and caches a complete scene when the selected source frames have uneven timestamps', async () => {
    const p = setup(makeRoot(), { manifest: timeline([
      { id: 'a', clips: [{ id: 'c1', asset: 'clip', in: 4, dur: 0.5 }] },
    ]) });
    // A few late timestamps move by 1/240s. The early samples and overall
    // duration still make both ffprobe stream rates appear to be 30 fps.
    ffmpeg(['-f', 'lavfi', '-i', `testsrc2=s=${WIDTH}x${HEIGHT}:r=30:d=5`,
      '-vf', "setsar=1,settb=1/15360,setpts='PTS+if(between(N,121,126)*mod(N,2),64,0)'",
      '-fps_mode', 'passthrough', '-enc_time_base', '1:15360', '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
      '-color_range', 'tv', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', p.clip]);
    const fallbacks: unknown[] = [];
    const first = await renderVideoTimeline({ ...p.options(), onProgress: (event) => {
      if (event.data?.directCutFallback) fallbacks.push(event.data.sceneId);
    } });
    expect(first).toMatchObject({ ok: true, scene_segments: { rendered: 1, reused: 0 } });
    expect(fallbacks).toEqual(['a']);
    expect(probe(p.output).streams).toEqual([expect.objectContaining({ codec_type: 'video', nb_read_frames: '15' })]);
    const original = sha(p.output);
    electronFake.state.failScene = 'a';
    const second = await renderVideoTimeline(p.options());
    expect(second).toMatchObject({ ok: true, scene_segments: { rendered: 0, reused: 1 } });
    expect(sha(p.output)).toBe(original);
  });

  it.each(['manifest.json', 'index.html', 'assets.json', 'product.json'])('does not load an out-of-scope symlink for %s', async name => {
    const p = setup(makeRoot());
    const file = path.join(name === 'manifest.json' || name === 'index.html' ? p.video : p.production, name);
    const foreign = path.join(makeRoot(), name);
    fs.writeFileSync(foreign, name === 'manifest.json' ? JSON.stringify(timeline())
      : name === 'assets.json' ? JSON.stringify({ assets: [] })
      : name === 'product.json' ? JSON.stringify({ name: 'Foreign material', facts: [], images: [] }) : '<div>Foreign material</div>');
    fs.rmSync(file, { force: true });
    fs.symlinkSync(foreign, file);
    const project = await loadVideoProject(p.options());
    expect(project.issues.map(i => i.code)).toContain('RESOURCE_OUT_OF_SCOPE');
    expect(project.product?.name).not.toBe('Foreign material');
    expect(project.html ?? '').not.toContain('Foreign material');
  });

  it('tells an Agent with no timeline that a file it cut itself goes straight to delivery', async () => {
    // 2026-11-14: a montage cut with ffmpeg ran video.check, read "No manifest.json" as a
    // missing setting and handed the work back unfinished.
    const p = setup(makeRoot(), { manifest: timeline() });
    fs.rmSync(path.join(p.video, 'manifest.json'));
    const project = await loadVideoProject(p.options());
    const missing = project.issues.find((issue) => issue.code === 'TIMELINE_MANIFEST_MISSING');
    expect(missing?.message).toContain('production_dir is the folder that holds videos/<video_id>/manifest.json');
    expect(missing?.message).toContain('a video made with edit_video or ffmpeg needs no check or render');
    expect(missing?.message).toContain('video.ship, its path and expect_duration_sec');
  });

  it('validates clip frame ranges at the selected draft frame rate before rendering', async () => {
    const p = setup(makeRoot(), { manifest: timeline([{ id: 'a', clips: [
      { id: 'c1', asset: 'clip', in: 0, dur: 0.04 },
      { id: 'c2', asset: 'clip', in: 1, dur: 0.04 },
    ] }]) });
    const result = await renderVideoTimeline({ ...p.options(), quality: 'draft' });
    expect(result).toMatchObject({ ok: false, errorCode: 'E_VIDEO_CHECK_BLOCKED' });
    expect((result as { issues?: Array<{ code: string }> }).issues?.map(i => i.code)).toContain('TIMELINE_CLIP_TOO_SHORT');
    expect(electronFake.state.shown).toBe(0);
    expect(fs.existsSync(p.output)).toBe(false);
  });

  it('renders the desktop cut and leaves the editable motion design on disk', async () => {
    const design = { action: 'Lamp on', camera: 'Push in' };
    const manifest = { ...timeline(), schema_version: 4, scenes: timeline().scenes.map(scene => ({ ...(scene as object), design })) };
    const p = setup(makeRoot(), { manifest });
    const result = await renderVideoTimeline(p.options());
    expect(result).toMatchObject({ ok: true, frames: 30 });
    expect(probe(p.output).streams.find(s => s.codec_type === 'video')?.nb_read_frames).toBe('30');
    expect(JSON.parse(fs.readFileSync(path.join(p.options().videoDirAbs, 'manifest.json'), 'utf8'))).toEqual(manifest);
  });

  it('renders exactly the frames the timeline asks for and leaves the source untouched', async () => {
    const p = setup(makeRoot());
    const before = sha(p.clip);
    const result = await renderVideoTimeline(p.options());
    expect(result).toMatchObject({ ok: true, frames: 30, scene_segments: { total: 2, rendered: 2, reused: 0 } });
    const { streams } = probe(p.output);
    expect(streams.find((stream) => stream.codec_type === 'video')?.nb_read_frames).toBe('30');
    expect(streams.some((stream) => stream.codec_type === 'audio')).toBe(false);
    expect(sha(p.clip)).toBe(before);
    expect(electronFake.state.shown).toBe(30);
  });

  it('takes a scene\'s first frame only once the picture has changed and holds', async () => {
    const p = setup(makeRoot());
    electronFake.state.moving = true;
    electronFake.state.lateCaptures = 2;
    const result = await renderVideoTimeline(p.options());
    expect(result).toMatchObject({ ok: true, frames: 30 });
    const { ffmpeg: bin } = bundledFfmpegPaths();
    const decoded = spawnSync(bin as string, ['-hide_banner', '-loglevel', 'error', '-i', p.output, '-frames:v', '1', '-vf', 'scale=1:1', '-f', 'rawvideo', '-pix_fmt', 'gray', 'pipe:1']);
    // The first frame shown is bright; what was on the surface before it is dark.
    expect(decoded.stdout[0]).toBeGreaterThan(0x80);
  });

  it('stops waiting on a first frame that really matches what came before it', async () => {
    const p = setup(makeRoot());
    const result = await renderVideoTimeline(p.options());
    expect(result).toMatchObject({ ok: true, frames: 30 });
    expect(electronFake.state.shown).toBe(30);
    expect(electronFake.state.captures).toBeLessThanOrEqual(30 + 2 * 7);
  });

  it('captures nothing when only the order changed', async () => {
    const p = setup(makeRoot());
    await renderVideoTimeline(p.options());
    electronFake.state.captures = 0;
    p.writeManifest(timeline([
      { id: 'b', clips: [{ id: 'c2', asset: 'clip', in: 1, dur: 0.5 }] },
      { id: 'a', clips: [{ id: 'c1', asset: 'clip', in: 0, dur: 0.5 }] },
    ]));
    const result = await renderVideoTimeline(p.options());
    expect(result).toMatchObject({ ok: true, scene_segments: { rendered: 0, reused: 2 } });
    expect(electronFake.state.captures).toBe(0);
  });

  it('renders only the scene whose clip range changed', async () => {
    const p = setup(makeRoot());
    await renderVideoTimeline(p.options());
    electronFake.state.shown = 0;
    p.writeManifest(timeline([
      { id: 'a', clips: [{ id: 'c1', asset: 'clip', in: 0, dur: 0.5 }] },
      { id: 'b', clips: [{ id: 'c2', asset: 'clip', in: 2, dur: 0.5 }] },
    ]));
    const result = await renderVideoTimeline(p.options());
    expect(result).toMatchObject({ ok: true, scene_segments: { rendered: 1, reused: 1 } });
    expect(electronFake.state.shown).toBe(15);
  });

  it('re-renders when the source file changes behind the same path', async () => {
    const p = setup(makeRoot());
    await renderVideoTimeline(p.options());
    fs.rmSync(p.clip);
    ffmpeg(['-f', 'lavfi', '-i', `color=c=red:s=${WIDTH}x${HEIGHT}:r=30:d=3`, '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', p.clip]);
    const result = await renderVideoTimeline(p.options());
    expect(result).toMatchObject({ ok: true, scene_segments: { rendered: 2, reused: 0 } });
  });

  it.each(['same frame', 'different frames', 'both scenes'])('targets only repeat capture timeouts (%s)', async mode => {
    const both = mode === 'both scenes';
    const p = setup(makeRoot());
    const targets = both ? ['a', 'b'] : ['b'];
    const timeout = studio.withVideoStudioTimeout;
    let failures = 0;
    const capture = vi.spyOn(studio, 'withVideoStudioTimeout').mockImplementation((promise, ms, code, message, stop) => {
      const frame = failures && mode === 'different frames' ? 5 : 4;
      if (code === 'E_RENDER_CAPTURE_TIMEOUT' && targets.some(id => message === `scene "${id}" timed out capturing frame ${frame}.`)) {
        failures++;
        return timeout(new Promise<never>(() => {}), 1, code, message, stop);
      }
      return timeout(promise, ms, code, message, stop);
    });
    try {
      const result = await renderVideoTimeline(p.options());
      expect(failures).toBe(2 * targets.length);
      expect(result).toMatchObject({
        ok: false, errorCode: 'E_SEGMENT_ASSEMBLY_INCOMPLETE',
        failed_scenes: targets.map(scene_id => ({ scene_id, attempts: 2 })),
        scene_segments: { rendered: 2 - targets.length, failed: targets.length, resumable: true },
      });
      if (mode !== 'different frames') {
        for (const id of targets) expect(result.message).toContain(`"${id}"`);
        expect(result.message).toMatch(/same frame.*repair/i);
        expect(result.message).not.toContain('unchanged inputs');
      } else {
        expect(result.message).toContain('unchanged inputs');
      }
    } finally {
      capture.mockRestore();
    }
    expect(await renderVideoTimeline(p.options())).toMatchObject({ ok: true, scene_segments: { rendered: targets.length, reused: 2 - targets.length } });
  }, 60000);

  it('keeps finished scenes when one fails, says so, and finishes on the next call', async () => {
    const p = setup(makeRoot());
    // Both attempts at scene b die on its first frame.
    electronFake.state.failScene = 'b';
    const first = await renderVideoTimeline(p.options());
    expect(first).toMatchObject({
      ok: false,
      errorCode: 'E_SEGMENT_ASSEMBLY_INCOMPLETE',
      scene_segments: { total: 2, rendered: 1, failed: 1, resumable: true },
    });
    expect((first as { failed_scenes?: Array<{ scene_id: string }> }).failed_scenes?.[0]?.scene_id).toBe('b');
    expect(fs.existsSync(p.output)).toBe(false);

    electronFake.state.failScene = '';
    electronFake.state.shown = 0;
    const second = await renderVideoTimeline(p.options());
    expect(second).toMatchObject({ ok: true, scene_segments: { rendered: 1, reused: 1 } });
    expect(electronFake.state.shown).toBe(15);
  });

  it('logs how many scenes each render drew and reused, counts only', async () => {
    const p = setup(makeRoot());
    const ms = expect.any(Number);
    await renderVideoTimeline(p.options());
    // One scene changes, then one that fails to draw.
    p.writeManifest(timeline([
      { id: 'a', clips: [{ id: 'c1', asset: 'clip', in: 0, dur: 0.5 }] },
      { id: 'b', clips: [{ id: 'c2', asset: 'clip', in: 2, dur: 0.5 }] },
    ]));
    await renderVideoTimeline(p.options());
    p.writeManifest(timeline([
      { id: 'a', clips: [{ id: 'c1', asset: 'clip', in: 0, dur: 0.5 }] },
      { id: 'b', clips: [{ id: 'c2', asset: 'clip', in: 1.5, dur: 0.5 }] },
    ]));
    electronFake.state.failScene = 'b';
    await renderVideoTimeline(p.options());
    expect(sceneCounts()).toEqual([
      { ok: true, total: 2, rendered: 2, reused: 0, failed: 0, ms },
      { ok: true, total: 2, rendered: 1, reused: 1, failed: 0, ms },
      { ok: false, total: 2, rendered: 0, reused: 1, failed: 1, ms },
    ]);
    // A render refused before any scene has nothing to count.
    p.writeManifest({ schema_version: 3 });
    expect(await renderVideoTimeline(p.options())).toMatchObject({ ok: false });
    expect(sceneCounts()).toHaveLength(3);
  });

  it('leaves no frames or staging behind', async () => {
    const root = makeRoot();
    const p = setup(root);
    await renderVideoTimeline(p.options());
    const cache = fs.readdirSync(path.join(root, 'cache'));
    expect(cache.filter((name) => name.startsWith('.'))).toEqual([]);
    expect(fs.readdirSync(path.join(p.production, 'render')).filter((name) => name.startsWith('.'))).toEqual([]);
  });

  it('refuses an asset that points outside the files the task may use, without touching it', async () => {
    const root = makeRoot();
    const outside = makeRoot();
    const secret = path.join(outside, 'secret.mp4');
    sourceClip(secret, 1);
    const p = setup(root, {
      assets: [{ id: 'clip', kind: 'video', label: 'Clip', path: secret, origin: 'upload' }],
    });
    const result = await renderVideoTimeline(p.options());
    expect(result).toMatchObject({ ok: false, errorCode: 'E_VIDEO_CHECK_BLOCKED' });
    expect(JSON.stringify(result)).toContain('TIMELINE_ASSET_OUT_OF_SCOPE');
    expect(JSON.stringify(result)).not.toContain(outside);
    expect(electronFake.state.captures).toBe(0);
  });

  it('refuses a ledger traversal the same way', async () => {
    const root = makeRoot();
    const p = setup(root, {
      assets: [{ id: 'clip', kind: 'video', label: 'Clip', path: '../../../../../etc/hosts', origin: 'upload' }],
    });
    const result = await renderVideoTimeline(p.options());
    expect(JSON.stringify(result)).toContain('TIMELINE_ASSET_OUT_OF_SCOPE');
  });

  it('names a missing file and a clip past the end of its media', async () => {
    const root = makeRoot();
    const missing = setup(root, {
      assets: [{ id: 'clip', kind: 'video', label: 'Clip', path: 'media/nope.mp4', origin: 'upload' }],
    });
    expect(JSON.stringify(await renderVideoTimeline(missing.options()))).toContain('TIMELINE_ASSET_MISSING');

    const pastEnd = setup(makeRoot(), {
      manifest: timeline([{ id: 'a', clips: [{ id: 'c1', asset: 'clip', in: 2.5, dur: 1 }] }]),
    });
    expect(JSON.stringify(await renderVideoTimeline(pastEnd.options()))).toContain('TIMELINE_CLIP_PAST_MEDIA_END');
  });

  it('never reports a wrong measured length from the ledger', async () => {
    const p = setup(makeRoot(), {
      assets: [{ id: 'clip', kind: 'video', label: 'Clip', path: 'media/clip.mp4', origin: 'upload', duration: 999 }],
      manifest: timeline([{ id: 'a', clips: [{ id: 'c1', asset: 'clip', in: 2.5, dur: 1 }] }]),
    });
    expect(JSON.stringify(await renderVideoTimeline(p.options()))).toContain('TIMELINE_CLIP_PAST_MEDIA_END');
  });

  it('reports broken project files by name', async () => {
    const p = setup(makeRoot());
    fs.writeFileSync(path.join(p.production, 'assets.json'), '{ not json');
    const result = await renderVideoTimeline(p.options());
    expect(result).toMatchObject({ ok: false, errorCode: 'E_VIDEO_CHECK_BLOCKED' });
    expect(JSON.stringify(result)).toContain('PROJECT_FILE_NOT_JSON');
  });

  it('refuses a timeline under a name that is not a scene', async () => {
    const p = setup(makeRoot());
    electronFake.state.timelineKeys = ['main'];
    const result = await renderVideoTimeline(p.options());
    expect(result).toMatchObject({ ok: false, errorCode: 'E_PAGE_TIMELINE_NOT_PER_SCENE' });
    expect(electronFake.state.captures).toBe(0);
  });

  it('renders a page that still holds a scene taken off the timeline', async () => {
    const p = setup(makeRoot());
    electronFake.state.timelineKeys = ['removed'];
    electronFake.state.pageSections = ['removed'];

    expect(await renderVideoTimeline(p.options())).toMatchObject({ ok: true });
  });

  it('refuses a page that threw while loading, and only for an uncaught error', async () => {
    const page = '<!doctype html><html><head></head><body><main data-composition-id="main"><section data-scene-id="a"></section></main></body></html>';
    const manifest = timeline([{ id: 'a', duration: 0.2 }]);
    const thrown = setup(makeRoot(), { manifest, page });
    electronFake.state.consoleError = 'Uncaught ReferenceError: gsap is not defined';
    expect(await renderVideoTimeline(thrown.options())).toMatchObject({ ok: false, errorCode: 'E_PAGE_SCRIPT_ERROR' });
    expect(electronFake.state.captures).toBe(0);

    const noise = setup(makeRoot(), { manifest, page });
    electronFake.state.consoleError = 'A harmless console.error from the page';
    expect(await renderVideoTimeline(noise.options())).toMatchObject({ ok: true });
  });

  it('mixes narration, a kept clip sound and music into the delivered file', async () => {
    const root = makeRoot();
    const p = setup(root);
    const media = path.join(p.production, 'media');
    ffmpeg(['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=1', '-c:a', 'aac', path.join(media, 'voice.m4a')]);
    ffmpeg(['-f', 'lavfi', '-i', 'sine=frequency=220:sample_rate=48000:duration=30', '-c:a', 'aac', path.join(media, 'song.m4a')]);
    ffmpeg([
      '-f', 'lavfi', '-i', `testsrc2=s=${WIDTH}x${HEIGHT}:r=30:d=3`,
      '-f', 'lavfi', '-i', 'sine=frequency=880:sample_rate=48000:duration=3',
      '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', path.join(media, 'talk.mp4'),
    ]);
    fs.writeFileSync(path.join(p.production, 'assets.json'), JSON.stringify({ assets: [
      { id: 'clip', kind: 'video', label: 'Clip', path: 'media/clip.mp4', origin: 'upload' },
      { id: 'talk', kind: 'video', label: 'Talk', path: 'media/talk.mp4', origin: 'upload' },
      { id: 'voice', kind: 'audio', label: 'Voice', path: 'media/voice.m4a', origin: 'generated' },
      { id: 'song', kind: 'audio', label: 'Song', path: 'media/song.m4a', origin: 'generated' },
    ] }));
    p.writeManifest(timeline([
      { id: 'a', clips: [{ id: 'c1', asset: 'clip', in: 0, dur: 1 }], narration: { text: 'Hi', asset: 'voice' } },
      { id: 'b', clips: [{ id: 'c2', asset: 'talk', in: 1, dur: 1, audio: 'keep' }] },
    ], { tracks: [{ kind: 'music', asset: 'song', volume: 0.3, fade_out: 0.5, duck: true }] }));
    const result = await renderVideoTimeline(p.options());
    expect(result).toMatchObject({ ok: true, media_qa: { ok: true } });
    const probed = probe(p.output);
    expect(probed.streams.some((stream) => stream.codec_type === 'audio')).toBe(true);
    expect(Math.abs(probed.duration - 2)).toBeLessThan(0.1);
  });

  it.each([0, 0.3])('does not claim a silent render is normalized, and enforces the declared volume %s at delivery', async (volume) => {
    const root = makeRoot();
    const p = setup(root);
    ffmpeg(['-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo:d=1', '-c:a', 'aac', path.join(p.production, 'media', 'silent.m4a')]);
    fs.writeFileSync(path.join(p.production, 'assets.json'), JSON.stringify({ assets: [
      { id: 'clip', kind: 'video', label: 'Clip', path: 'media/clip.mp4', origin: 'upload' },
      { id: 'sound', kind: 'audio', label: 'Sound', path: 'media/silent.m4a', origin: 'upload' },
    ] }));
    p.writeManifest(timeline([{ id: 'a', clips: [{ id: 'c1', asset: 'clip', in: 0, dur: 1 }] }], {
      tracks: [{ kind: 'music', asset: 'sound', volume }],
    }));
    const rendered = await renderVideoTimeline({ ...p.options(), quality: 'high' });
    expect(rendered).toMatchObject({ ok: true, loudness: {
      before: { input_i: null, input_tp: null },
      decision: { normalize: false, reason: 'loudness analysis unavailable' },
    } });
    expect(rendered).not.toHaveProperty('loudness.normalize');
    const shipped = await shipVideoFile({ productionDirAbs: p.production, videoDirAbs: p.video, allowedRoots: [root], videoPathAbs: p.output });
    if (volume === 0) expect(shipped).toMatchObject({ ok: true });
    else expect(shipped).toMatchObject({ ok: false, errorCode: 'E_VIDEO_SHIP_BLOCKED', issues: [{ code: 'DELIVERY_AUDIO_SILENT' }] });
  });

  it('keeps the AAC clock continuous and on the last video frame after loudness normalization', async () => {
    // A 250-frame canvas export played for 10.1 s. A gap near the final three seconds
    // shifted the remaining sound, so checking only the end of the file would miss a cut tail.
    const p = setup(makeRoot(), {
      assets: [
        { id: 'clip', kind: 'video', label: 'Clip', path: 'media/clip.mp4', origin: 'upload' },
        { id: 'mix', kind: 'audio', label: 'Mix', path: 'media/mix.wav', origin: 'upload' },
      ],
      manifest: timeline([{ id: 'a', clips: [{ id: 'c1', asset: 'clip', in: 0, dur: 10 }] }], {
        canvas: { width: WIDTH, height: HEIGHT, fps: 25 },
        tracks: [{ kind: 'music', asset: 'mix', volume: 1 }],
      }),
    });
    ffmpeg(['-f', 'lavfi', '-i', `testsrc2=s=${WIDTH}x${HEIGHT}:r=25:d=10`, '-c:v', 'libx264', '-preset', 'veryfast', p.clip]);
    ffmpeg(['-f', 'lavfi', '-i', 'sine=f=713:r=48000:d=10', '-ac', '2', path.join(p.production, 'media/mix.wav')]);
    const result = await renderVideoTimeline({ ...p.options(), quality: 'high' });
    expect(result).toMatchObject({ ok: true, loudness: { normalize: { skipped: false } } });
    const { streams, duration } = probe(p.output);
    expect(streams.find(s => s.codec_type === 'video')?.nb_read_frames).toBe('250');
    expect.soft(duration).toBeCloseTo(10, 3);
    expect.soft(Number(streams.find(s => s.codec_type === 'audio')?.duration)).toBeCloseTo(10, 3);
    const packets = spawnSync(bundledFfmpegPaths().ffprobe!, [
      '-v', 'error', '-select_streams', 'a:0', '-show_entries', 'packet=duration_time', '-of', 'json', p.output,
    ], { encoding: 'utf8' });
    expect(packets.status).toBe(0);
    const spans = JSON.parse(packets.stdout).packets.map((packet: { duration_time: string }) => Number(packet.duration_time));
    // An AAC frame at 48 kHz spans at most 1024 samples (21.33 ms).
    expect(Math.max(...spans)).toBeCloseTo(1024 / 48000, 5);
  }, 30_000);

  it('delivers 48 kHz sound when it evens out the loudness of a 24 kHz voice', async () => {
    // loudnorm works at 192 kHz: without an output rate, the 2026-11-08 renders delivered 96 kHz.
    const root = makeRoot();
    const p = setup(root);
    ffmpeg(['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=24000:duration=1', '-ac', '1', '-c:a', 'aac', path.join(p.production, 'media', 'voice.m4a')]);
    fs.writeFileSync(path.join(p.production, 'assets.json'), JSON.stringify({ assets: [
      { id: 'clip', kind: 'video', label: 'Clip', path: 'media/clip.mp4', origin: 'upload' },
      { id: 'voice', kind: 'audio', label: 'Voice', path: 'media/voice.m4a', origin: 'generated' },
    ] }));
    p.writeManifest(timeline([
      { id: 'a', clips: [{ id: 'c1', asset: 'clip', in: 0, dur: 1 }], narration: { text: 'Hi', asset: 'voice' } },
    ]));
    const result = await renderVideoTimeline({ ...p.options(), quality: 'high' });
    expect(result).toMatchObject({ ok: true, loudness: { normalize: { skipped: false } } });
    expect(audioSampleRate(p.output)).toBe(48000);
  });

  it('refuses when a declared track\'s file has no sound', async () => {
    const root = makeRoot();
    const p = setup(root);
    fs.writeFileSync(path.join(p.production, 'assets.json'), JSON.stringify({ assets: [
      { id: 'clip', kind: 'video', label: 'Clip', path: 'media/clip.mp4', origin: 'upload' },
      { id: 'song', kind: 'audio', label: 'Song', path: 'media/clip.mp4', origin: 'generated' },
    ] }));
    p.writeManifest(timeline(
      [{ id: 'a', clips: [{ id: 'c1', asset: 'clip', in: 0, dur: 0.5 }] }],
      { tracks: [{ kind: 'music', asset: 'song', volume: 0.3 }] },
    ));
    const result = await renderVideoTimeline(p.options());
    expect(JSON.stringify(result)).toContain('TIMELINE_ASSET_UNREADABLE');
    expect(fs.existsSync(p.output)).toBe(false);
  });

  it('passes each frame only the clips visible on it', async () => {
    const p = setup(makeRoot(), {
      manifest: timeline([{
        id: 'a',
        clips: [
          { id: 'first', asset: 'clip', in: 0, dur: 0.2 },
          { id: 'second', asset: 'clip', in: 1, dur: 0.2 },
          { id: 'corner', asset: 'clip', in: 2, dur: 0.1, at: 0.2 },
        ],
      }]),
    });
    await renderVideoTimeline(p.options());
    const frames = electronFake.state.calls.filter((call) => call.includes('renderFrame('));
    expect(frames).toHaveLength(12);
    expect(frames[0]).toContain('"first":');
    expect(frames[0]).not.toContain('"second":');
    expect(frames[6]).toContain('"second":');
    expect(frames[6]).toContain('"corner":');
    expect(frames[11]).not.toContain('"corner":');
  });
});


describe('a narrated video that would go silent', () => {
  // 2026-11-17: explainers made without a requested length voiced their first scenes,
  // rendered the rest silent and found out only at delivery.
  function silentAfterTheHook(withMusic: boolean) {
    const p = setup(makeRoot());
    const media = path.join(p.production, 'media');
    ffmpeg(['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=1', '-c:a', 'aac', path.join(media, 'voice.m4a')]);
    ffmpeg(['-f', 'lavfi', '-i', 'sine=frequency=220:sample_rate=48000:duration=30', '-c:a', 'aac', path.join(media, 'song.m4a')]);
    fs.writeFileSync(path.join(p.production, 'assets.json'), JSON.stringify({ assets: [
      { id: 'clip', kind: 'video', label: 'Clip', path: 'media/clip.mp4', origin: 'upload' },
      { id: 'voice', kind: 'audio', label: 'Voice', path: 'media/voice.m4a', origin: 'generated' },
      { id: 'song', kind: 'audio', label: 'Song', path: 'media/song.m4a', origin: 'generated' },
    ] }));
    p.writeManifest(timeline([
      { id: 'hook', clips: [{ id: 'c1', asset: 'clip', in: 0, dur: 1 }], narration: { text: 'Hi', asset: 'voice' } },
      { id: 'pressure', clips: [{ id: 'c2', asset: 'clip', in: 1, dur: 1.5 }] },
      { id: 'close', clips: [{ id: 'c3', asset: 'clip', in: 1.5, dur: 1.5 }] },
    ], withMusic ? { tracks: [{ kind: 'music', asset: 'song', volume: 0.3 }] } : {}));
    return p;
  }

  it('is named by the check and not rendered until each scene has sound', async () => {
    const p = silentAfterTheHook(false);
    const checked = await checkVideoTimeline(p.options()) as { ok: boolean; issues?: Array<{ code: string; message: string }> };
    const silent = checked.issues?.find((issue) => issue.code === 'TIMELINE_SCENES_SILENT');
    expect(silent?.message).toBe('Scenes pressure and close (3.0s) have no narration and nothing else plays under them, so they would be silent. Give each a line with generate_speech, or put music under the video, then check again.');
    const rendered = await renderVideoTimeline({ ...p.options(), requireSound: true });
    expect(rendered).toMatchObject({ ok: false, errorCode: 'E_VIDEO_CHECK_BLOCKED' });
    expect((rendered as { issues?: Array<{ code: string }> }).issues?.map((issue) => issue.code)).toContain('TIMELINE_SCENES_SILENT');
    expect(electronFake.state.shown).toBe(0);
    expect(fs.existsSync(p.output)).toBe(false);
  });

  it('still renders a user\'s own canvas edit, which asks for no such check', async () => {
    const p = silentAfterTheHook(false);
    expect(await renderVideoTimeline(p.options())).toMatchObject({ ok: true });
  });

  it('is named when its lines were written and never voiced, and not rendered', async () => {
    const p = silentAfterTheHook(false);
    p.writeManifest(timeline([
      { id: 'hook', clips: [{ id: 'c1', asset: 'clip', in: 0, dur: 1.5 }], narration: { text: 'Why do planes fly?' } },
      { id: 'close', clips: [{ id: 'c2', asset: 'clip', in: 1.5, dur: 1.5 }], narration: { text: 'Wings push air down.' } },
    ]));
    const checked = await checkVideoTimeline(p.options()) as { issues?: Array<{ code: string; message: string }> };
    expect(checked.issues?.find((issue) => issue.code === 'TIMELINE_NARRATION_UNVOICED')?.message)
      .toMatch(/^Scenes hook and close \(3\.0s\) have narration text but no voice/);
    expect(await renderVideoTimeline({ ...p.options(), requireSound: true })).toMatchObject({ ok: false, errorCode: 'E_VIDEO_CHECK_BLOCKED' });
    expect(fs.existsSync(p.output)).toBe(false);
  });

  it('renders once music plays under it', async () => {
    const p = silentAfterTheHook(true);
    const checked = await checkVideoTimeline(p.options()) as { issues?: Array<{ code: string }> };
    expect((checked.issues ?? []).map((issue) => issue.code)).not.toContain('TIMELINE_SCENES_SILENT');
    expect(await renderVideoTimeline({ ...p.options(), requireSound: true })).toMatchObject({ ok: true });
  });
});

describe('timeline audio mix', () => {
  // Levels are measured from the mixed file, independent of the filter text.
  function rmsAt(file: string, startSec: number, durSec: number): number {
    const { ffmpeg: bin } = bundledFfmpegPaths();
    const run = spawnSync(bin as string, ['-hide_banner', '-ss', String(startSec), '-t', String(durSec), '-i', file, '-af', 'volumedetect', '-f', 'null', '-'], { encoding: 'utf8' });
    const match = /mean_volume:\s*(-?[\d.]+) dB/.exec(run.stderr);
    if (!match) return Number.NEGATIVE_INFINITY;
    return Number(match[1]);
  }

  function tone(file: string, seconds: number, frequency = 440): void {
    ffmpeg(['-f', 'lavfi', '-i', `sine=frequency=${frequency}:sample_rate=48000:duration=${seconds}`, '-c:a', 'aac', file]);
  }

  function video(file: string, seconds: number): void {
    ffmpeg(['-f', 'lavfi', '-i', `color=c=black:s=${WIDTH}x${HEIGHT}:r=30:d=${seconds}`, '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', file]);
  }

  function mix(root: string, durationSec: number, audioTracks: Parameters<typeof buildVideoTrackRemuxArgs>[0]['audioTracks']): string {
    const base = path.join(root, 'base.mp4');
    if (!fs.existsSync(base)) video(base, durationSec);
    const out = path.join(root, 'mixed.mp4');
    const { ffmpeg: bin } = bundledFfmpegPaths();
    const run = spawnSync(bin as string, ['-hide_banner', '-loglevel', 'error', ...buildVideoTrackRemuxArgs({
      priorVideoAbsPath: base,
      outputAbsPath: out,
      durationSec,
      format: 'mp4',
      audioTracks,
    })], { encoding: 'utf8', timeout: 10_000, killSignal: 'SIGKILL' });
    if (run.status !== 0) throw new Error(run.stderr);
    return out;
  }

  it('keeps only requested clip audio across silent, mixed and dubbed revisions of the same footage', async () => {
    const p = setup(makeRoot(), { assets: [
      { id: 'clip', kind: 'video', label: 'Talk', path: 'media/clip.mp4', origin: 'upload' },
      { id: 'dub', kind: 'audio', label: 'Dub', path: 'media/dub.m4a', origin: 'upload' },
    ] });
    ffmpeg(['-f', 'lavfi', '-i', `testsrc2=s=${WIDTH}x${HEIGHT}:r=30:d=2`,
      '-f', 'lavfi', '-i', 'sine=frequency=880:sample_rate=48000:duration=2',
      '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', p.clip]);
    tone(path.join(p.production, 'media/dub.m4a'), 0.5);
    // Both source ranges have sound. Notes alone must never unmute them.
    const render = async (mode: 'silent' | 'keep' | 'dub') => {
      p.writeManifest(timeline([
        { id: 'first', design: { sound: 'Original sound' },
          clips: [{ id: 'first', asset: 'clip', in: 0, dur: 1, audio: mode === 'keep' ? 'keep' : undefined }],
          ...(mode === 'dub' ? { narration: { text: 'Hello', asset: 'dub' } } : {}) },
        { id: 'second', clips: [{ id: 'second', asset: 'clip', in: 1, dur: 1, audio: 'mute' }] },
      ], { schema_version: 4 }));
      expect(await renderVideoTimeline(p.options())).toMatchObject({ ok: true });
    };
    await render('silent');
    expect(probe(p.output).streams.some(s => s.codec_type === 'audio')).toBe(false);
    await render('keep');
    expect(rmsAt(p.output, 0.1, 0.8)).toBeGreaterThan(-35);
    expect(rmsAt(p.output, 1.1, 0.8)).toBeLessThan(-60);
    await render('dub');
    expect(rmsAt(p.output, 0.1, 0.3)).toBeGreaterThan(-35);
    expect(rmsAt(p.output, 0.6, 0.3)).toBeLessThan(-60);
    expect(rmsAt(p.output, 1.1, 0.8)).toBeLessThan(-60);
  });

  it('reads a kept clip from its in point and only for its length', () => {
    const root = makeRoot();
    // Silence for 2s, then tone: the source's sound starts at 2s.
    const source = path.join(root, 'source.m4a');
    ffmpeg(['-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono:d=2', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=4', '-filter_complex', '[0:a][1:a]concat=n=2:v=0:a=1', '-c:a', 'aac', source]);
    const out = mix(root, 4, [{ absPath: source, startSec: 1, inSec: 2, durSec: 1, volume: 1, voice: true }]);
    expect(rmsAt(out, 0.1, 0.7)).toBeLessThan(-60);
    expect(rmsAt(out, 1.1, 0.7)).toBeGreaterThan(-30);
    expect(rmsAt(out, 2.3, 1.5)).toBeLessThan(-60);
  });

  it('fades a track out at the end of the video when the source runs longer', () => {
    const root = makeRoot();
    const music = path.join(root, 'music.m4a');
    tone(music, 10);
    const out = mix(root, 4, [{ absPath: music, startSec: 0, volume: 1, fadeInSec: 1, fadeOutSec: 1, declaredDurationSec: 10 }]);
    const start = rmsAt(out, 0, 0.2);
    const middle = rmsAt(out, 1.5, 1);
    const end = rmsAt(out, 3.8, 0.2);
    expect(start).toBeLessThan(middle - 6);
    expect(end).toBeLessThan(middle - 6);
  });

  it.each(['m4a', 'wav'])('repeats short %s music through the video and fades only at its end', async (extension) => {
    const root = makeRoot();
    const p = setup(root);
    sourceClip(p.clip, 4);
    const music = path.join(p.production, 'media', `music.${extension}`);
    ffmpeg(['-f', 'lavfi', '-i', 'sine=frequency=220:sample_rate=48000:duration=0.75',
      '-c:a', extension === 'wav' ? 'pcm_s16le' : 'aac', music]);
    fs.writeFileSync(path.join(p.production, 'assets.json'), JSON.stringify({ assets: [
      { id: 'clip', kind: 'video', label: 'Clip', path: 'media/clip.mp4', origin: 'upload' },
      { id: 'song', kind: 'audio', label: 'Song', path: `media/music.${extension}`, origin: 'upload' },
    ] }));
    p.writeManifest(timeline([{ id: 'a', clips: [{ id: 'c1', asset: 'clip', in: 0, dur: 4 }] }], {
      tracks: [{ kind: 'music', asset: 'song', volume: 0.5, fade_in: 0.2, fade_out: 0.5 }],
    }));
    expect(await renderVideoTimeline(p.options())).toMatchObject({ ok: true,
      media_qa: { expected_audio_end_seconds: 4, source_audio_tracks: [expect.objectContaining({ source_duration_seconds: 4 })] } });
    const out = p.output;
    const measured = probe(out);
    // The existing loudness/remux pass may retain encoder timestamp padding.
    expect(Math.abs(measured.duration - 4)).toBeLessThan(0.15);
    expect(Math.abs(Number(measured.streams.find(stream => stream.codec_type === 'audio')?.duration) - 4)).toBeLessThan(0.15);
    // Includes both sides of repeated source boundaries, well beyond the original file.
    for (const start of [0.4, 0.72, 1.5, 2.4, 3.2]) expect(rmsAt(out, start, 0.15)).toBeGreaterThan(-35);
    expect(rmsAt(out, 3.9, 0.1)).toBeLessThan(rmsAt(out, 3.2, 0.15) - 10);
  });

  // Reported 2026-12-23: surf ran under a whole film, and the shot added after it was silent.
  it.each([[2.5, true], [1, false]])('carries on a %ds sound under a 4s video to its end: %s', async (seconds, goesOn) => {
    const root = makeRoot();
    const p = setup(root);
    sourceClip(p.clip, 4);
    ffmpeg(['-f', 'lavfi', '-i', `sine=frequency=220:sample_rate=48000:duration=${seconds}`, path.join(p.production, 'media', 'surf.wav')]);
    fs.writeFileSync(path.join(p.production, 'assets.json'), JSON.stringify({ assets: [
      { id: 'clip', kind: 'video', label: 'Clip', path: 'media/clip.mp4', origin: 'upload' },
      { id: 'surf', kind: 'audio', label: 'Surf', path: 'media/surf.wav', origin: 'upload' },
    ] }));
    p.writeManifest(timeline([{ id: 'a', clips: [{ id: 'c1', asset: 'clip', in: 0, dur: 4 }] }], { tracks: [{ kind: 'sfx', asset: 'surf', volume: 1 }] }));
    expect(await renderVideoTimeline(p.options())).toMatchObject({ ok: true });
    expect(rmsAt(p.output, 0.4, 0.3)).toBeGreaterThan(-35);
    if (goesOn) for (const start of [2.4, 3, 3.6]) expect(rmsAt(p.output, start, 0.3)).toBeGreaterThan(-35);
    else expect(rmsAt(p.output, 2, 1.8)).toBeLessThan(-60);
  });

  it.each(['narration', 'sfx'] as const)('does not repeat a short %s track', (kind) => {
    const root = makeRoot();
    const audio = path.join(root, 'once.m4a');
    tone(audio, 0.5);
    const manifest = timeline([{ id: 'a', duration: 3 }], {
      tracks: [{ kind, asset: 'once', volume: 1 }],
    });
    const out = mix(root, 3, timelineAudioTracks({ manifest, timeline: deriveVideoTimeline(manifest), resolve: () => audio }));
    expect(rmsAt(out, 0.1, 0.2)).toBeGreaterThan(-30);
    expect(rmsAt(out, 1, 1.5)).toBeLessThan(-60);
    expect(probe(out).duration).toBeCloseTo(3, 1);
  });

  it('keeps short music audible in full and cached timeline renders without rewriting its source', async () => {
    const root = makeRoot();
    const p = setup(root);
    const music = path.join(p.production, 'media', 'song.m4a');
    const voice = path.join(p.production, 'media', 'voice.wav');
    tone(music, 0.5);
    ffmpeg(['-f', 'lavfi', '-i', 'sine=frequency=880:sample_rate=48000:duration=0.3', '-ac', '2', '-c:a', 'pcm_s16le', voice]);
    const original = sha(music);
    fs.writeFileSync(path.join(p.production, 'assets.json'), JSON.stringify({ assets: [
      { id: 'clip', kind: 'video', label: 'Clip', path: 'media/clip.mp4', origin: 'upload' },
      { id: 'song', kind: 'audio', label: 'Song', path: 'media/song.m4a', origin: 'upload' },
      { id: 'voice', kind: 'audio', label: 'Voice', path: 'media/voice.wav', origin: 'upload' },
    ] }));
    p.writeManifest(timeline([{ id: 'a', clips: [{ id: 'c1', asset: 'clip', in: 0, dur: 2 }], narration: { text: 'Hi', asset: 'voice' } }], {
      tracks: [{ kind: 'music', asset: 'song', volume: 0.5, fade_out: 0.3, duck: true }],
    }));
    for (const rendered of [1, 0]) {
      expect(await renderVideoTimeline(p.options())).toMatchObject({ ok: true,
        scene_segments: { rendered, reused: 1 - rendered }, media_qa: { ok: true, expected_audio_end_seconds: 2 } });
      expect(rmsAt(p.output, 1.3, 0.2)).toBeGreaterThan(-35);
      const measured = probe(p.output);
      expect(Math.abs(measured.duration - 2)).toBeLessThan(0.15);
      expect(Number(measured.streams.find(stream => stream.codec_type === 'audio')?.duration)).toBeCloseTo(2, 2);
      expect(fs.readdirSync(path.join(root, 'cache')).filter(name => name.startsWith('.'))).toEqual([]);
      expect(fs.readdirSync(path.dirname(p.output)).filter(name => name.startsWith('.'))).toEqual([]);
    }
    expect(sha(music)).toBe(original);
  });

  it('lowers ducked music while someone speaks and restores it afterwards', () => {
    const root = makeRoot();
    const music = path.join(root, 'music.m4a');
    const voice = path.join(root, 'voice.m4a');
    tone(music, 8, 220);
    tone(voice, 2, 880);
    const plain = mix(root, 6, [
      { absPath: music, startSec: 0, volume: 0.5 },
    ]);
    const plainDuring = rmsAt(plain, 2.5, 1);
    const ducked = mix(root, 6, [
      { absPath: music, startSec: 0, volume: 0.5, duck: true },
      { absPath: voice, startSec: 2, volume: 1, voice: true },
    ]);
    const { ffmpeg: bin } = bundledFfmpegPaths();
    const musicOnly = (start: number, dur: number) => {
      // Only the 220 Hz band: the voice's 880 Hz tone would hide what the music did.
      const run = spawnSync(bin as string, ['-hide_banner', '-ss', String(start), '-t', String(dur), '-i', ducked, '-af', 'lowpass=f=300,lowpass=f=300,volumedetect', '-f', 'null', '-'], { encoding: 'utf8' });
      return Number(/mean_volume:\s*(-?[\d.]+) dB/.exec(run.stderr)?.[1]);
    };
    expect(musicOnly(2.5, 1)).toBeLessThan(musicOnly(0.5, 1) - 6);
    expect(musicOnly(5, 0.8)).toBeGreaterThan(musicOnly(2.5, 1) + 6);
    expect(plainDuring).toBeGreaterThan(-40);
  });

  it('builds the same filter as before for a track with none of the new fields', () => {
    const root = makeRoot();
    const audio = path.join(root, 'voice.m4a');
    tone(audio, 1);
    const args = buildVideoTrackRemuxArgs({
      priorVideoAbsPath: '/a.mp4',
      outputAbsPath: '/b.mp4',
      durationSec: 4,
      audioTracks: [{ absPath: audio, startSec: 1, volume: 0.8 }],
    });
    expect(args[args.indexOf('-filter_complex') + 1]).toBe('[1:a]volume=0.8,adelay=1000|1000,apad,atrim=0:4.000[a0];[a0]anull[aout]');
  });
});

describe('rendering across volumes', () => {
  // A 2026-11-03 Windows render failed every segment with EXDEV: the project sat on C:,
  // Orkas had its data root on D:, and each segment was staged beside the output and
  // renamed into the cache. Staging lives inside the cache, so this never spans volumes.
  function acrossVolumes(side: 'project-on-other-volume' | 'cache-on-other-volume') {
    const root = makeRoot();
    const projectVolume = path.join(root, side === 'project-on-other-volume' ? 'volume-b' : 'volume-a');
    const cacheVolume = path.join(root, side === 'project-on-other-volume' ? 'volume-a' : 'volume-b');
    fs.mkdirSync(projectVolume, { recursive: true });
    const p = setup(projectVolume);
    const realRename = fsPromises.rename;
    const volumeOf = (target: unknown) => path.relative(root, String(target)).split(path.sep)[0];
    const rename = vi.spyOn(fsPromises, 'rename').mockImplementation(async (from, to) => {
      if (volumeOf(from) !== volumeOf(to)) {
        throw Object.assign(new Error(`EXDEV: cross-device link not permitted, rename '${from}' -> '${to}'`), { code: 'EXDEV' });
      }
      return realRename(from, to);
    });
    syncBuiltinESMExports();
    return { p, cacheDir: path.join(cacheVolume, 'cache'), rename };
  }

  afterEach(() => {
    vi.restoreAllMocks();
    syncBuiltinESMExports();
  });

  it.each(['cache-on-other-volume', 'project-on-other-volume'] as const)('renders every scene when the %s', async (side) => {
    const { p, cacheDir } = acrossVolumes(side);
    const result = await renderVideoTimeline({ ...p.options(), segmentCacheDirAbs: cacheDir });
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true, scene_segments: { total: 2, rendered: 2, reused: 0 } });
    expect(fs.existsSync(p.output)).toBe(true);
    const entries = fs.readdirSync(cacheDir);
    expect(entries).toHaveLength(2);
    for (const entry of entries) expect(fs.existsSync(path.join(cacheDir, entry, 'segment.mp4'))).toBe(true);
  });

  it('clears staging when a scene fails mid-render', async () => {
    const { p, cacheDir } = acrossVolumes('cache-on-other-volume');
    electronFake.state.failAtCapture = 1;
    const result = await renderVideoTimeline({
      ...p.options(),
      segmentCacheDirAbs: cacheDir,
      // Fail the fresh-window retry too.
      onProgress: (event) => {
        if (String(event.message).includes('retrying')) electronFake.state.failAtCapture = electronFake.state.captures + 1;
      },
    });
    expect(result).toMatchObject({ ok: false, errorCode: 'E_SEGMENT_ASSEMBLY_INCOMPLETE' });
    expect(fs.existsSync(path.join(cacheDir, '.staging'))).toBe(false);
  });

  // Review 2026-11-16 S4-7: each production's cache is capped on its own, so a render clears
  // other productions' caches unused for 30 days, and the ones the 2.0.0 flow left under keys
  // nothing reads; nothing else in the folder.
  describe('caches of other productions', () => {
    const DAY_MS = 24 * 60 * 60 * 1000;
    const key = (n: number) => crypto.createHash('sha256').update(`production-${n}`).digest('hex').slice(0, 32);
    const cache = (cacheRoot: string, name: string, ageDays: number) => {
      const dir = path.join(cacheRoot, name);
      fs.mkdirSync(path.join(dir, 'scene'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'scene', 'segment.mp4'), 'cached');
      const at = new Date(Date.now() - ageDays * DAY_MS);
      fs.utimesSync(dir, at, at);
      return dir;
    };

    it('removes one unused for over 30 days and keeps one used since, an unknown folder and its own', async () => {
      const root = makeRoot();
      const p = setup(root);
      const cacheRoot = path.join(root, 'segment_cache');
      const idle = cache(cacheRoot, key(1), 31);
      const recent = cache(cacheRoot, key(2), 29);
      const unknown = cache(cacheRoot, 'not-a-cache', 400);
      const interrupted = cache(cacheRoot, '.expired-left-behind', 0);
      const result = await renderVideoTimeline({ ...p.options(), segmentCacheDirAbs: path.join(cacheRoot, key(0)) });
      expect(result, JSON.stringify(result)).toMatchObject({ ok: true, scene_segments: { rendered: 2 } });
      expect(fs.existsSync(idle)).toBe(false);
      expect(fs.existsSync(interrupted)).toBe(false);
      expect(fs.existsSync(recent)).toBe(true);
      expect(fs.existsSync(unknown)).toBe(true);
      expect(fs.readdirSync(cacheRoot).sort()).toEqual([key(0), key(2), 'not-a-cache'].sort());
    });

    it('keeps an old cache in use while another production sweeps unused caches', async () => {
      const root = makeRoot();
      const current = setup(root);
      const cacheRoot = path.join(root, 'segment_cache');
      const oldCache = path.join(cacheRoot, key(1));
      const reuseOptions = { ...current.options(), segmentCacheDirAbs: oldCache };
      expect(await renderVideoTimeline(reuseOptions)).toMatchObject({ ok: true, scene_segments: { rendered: 2 } });
      const oldDate = new Date(Date.now() - 31 * DAY_MS);
      fs.utimesSync(oldCache, oldDate, oldDate);
      const unused = cache(cacheRoot, key(2), 31);

      let entered!: () => void;
      const inspecting = new Promise<void>(resolve => { entered = resolve; });
      let release!: () => void;
      const held = new Promise<void>(resolve => { release = resolve; });
      const realStat = fsPromises.stat.bind(fsPromises);
      const stat = vi.spyOn(fsPromises, 'stat').mockImplementation(async (file, options) => {
        if (typeof file === 'string' && file.startsWith(oldCache + path.sep) && path.basename(file) === 'segment.mp4') {
          entered();
          await held;
        }
        return realStat(file, options as never);
      });
      syncBuiltinESMExports();
      const active = renderVideoTimeline({ ...reuseOptions, outputAbsPath: path.join(root, 'active-cache.mp4') });
      try {
        await Promise.race([
          inspecting,
          active.then(() => { throw new Error('The active render did not reach its cached segment.'); }),
        ]);
        const swept = await renderVideoTimeline({ ...current.options(), segmentCacheDirAbs: path.join(cacheRoot, key(0)) });
        expect(swept).toMatchObject({ ok: true });
        expect(fs.existsSync(unused)).toBe(false);
        expect(fs.existsSync(oldCache)).toBe(true);
        release();
        expect(await active).toMatchObject({ ok: true, scene_segments: { rendered: 0, reused: 2 } });
      } finally {
        release();
        await Promise.allSettled([active]);
        stat.mockRestore();
        syncBuiltinESMExports();
      }
    });

    it('removes at most 16 in one render and the rest at the next', async () => {
      const root = makeRoot();
      const p = setup(root);
      const cacheRoot = path.join(root, 'segment_cache');
      for (let n = 1; n <= 17; n += 1) cache(cacheRoot, key(n), 40);
      expect(await renderVideoTimeline({ ...p.options(), segmentCacheDirAbs: path.join(cacheRoot, key(0)) })).toMatchObject({ ok: true });
      expect(fs.readdirSync(cacheRoot).filter((name) => name !== key(0))).toHaveLength(1);
      expect(await renderVideoTimeline({ ...p.options(), segmentCacheDirAbs: path.join(cacheRoot, key(100)) })).toMatchObject({ ok: true });
      expect(fs.readdirSync(cacheRoot).sort()).toEqual([key(0), key(100)].sort());
    });
  });

  it('neither counts nor evicts staging when pruning the cache', async () => {
    const root = makeRoot();
    const sized = (dir: string, bytes: number, mtimeMs: number) => {
      const file = path.join(dir, 'segment.mp4');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(file, '');
      fs.truncateSync(file, bytes);
      fs.utimesSync(file, new Date(mtimeMs), new Date(mtimeMs));
    };
    const entry = path.join(root, 'entry');
    const staging = path.join(root, '.staging', 'in-flight');
    // Staging is oldest and large enough to push the total past the 2 GiB cap; counted
    // or evicted, it would either delete the entry or be deleted itself.
    sized(entry, 1024 ** 3, 1_700_000_001_000);
    sized(staging, 2 * 1024 ** 3, 1_700_000_000_000);
    await pruneSegmentCache(root);
    expect(fs.existsSync(entry)).toBe(true);
    expect(fs.existsSync(staging)).toBe(true);
  });
});

describe('delivering a file the timeline has moved on from', () => {
  const reordered = () => timeline([
    { id: 'b', clips: [{ id: 'c2', asset: 'clip', in: 1, dur: 0.5 }] },
    { id: 'a', clips: [{ id: 'c1', asset: 'clip', in: 0, dur: 0.5 }] },
  ]);
  const deliver = (p: ReturnType<typeof setup>, root: string, extra: Record<string, unknown> = {}) => shipVideoFile({
    productionDirAbs: p.production, allowedRoots: [root], videoPathAbs: p.output, videoDirAbs: p.video, ...extra,
  });
  const findings = (result: unknown) => ((result as { issues?: Array<{ code: string }> }).issues ?? []).map((issue) => issue.code);

  const audio = (file: string, hz: number, seconds = 2) => ffmpeg([
    '-f', 'lavfi', '-i', `sine=frequency=${hz}:sample_rate=48000:duration=${seconds}`, '-c:a', 'pcm_s16le', file,
  ]);

  function decoded(file: string, args: string[]): Buffer {
    const run = spawnSync(bundledFfmpegPaths().ffmpeg!, ['-hide_banner', '-loglevel', 'error', '-i', file, ...args, 'pipe:1']);
    expect(run.status, run.stderr.toString()).toBe(0);
    return run.stdout;
  }

  function trackLevels(file: string, rates: number[]): number[] {
    const pcm = decoded(file, ['-ss', '0.25', '-t', '0.5', '-map', '0:a:0', '-ac', '1', '-ar', '8000', '-f', 's16le']);
    expect(pcm.length).toBe(8000);
    return rates.map(hz => {
      let sine = 0;
      let cosine = 0;
      for (let i = 0; i < pcm.length / 2; i += 1) {
        const frame = pcm.readInt16LE(i * 2);
        const phase = 2 * Math.PI * hz * i / 8000;
        sine += frame * Math.sin(phase);
        cosine += frame * Math.cos(phase);
      }
      return Math.hypot(sine, cosine) / (pcm.length / 2);
    });
  }

  // 2026-12-23 review: every read of the canvas read the whole file of every clip that is heard.
  it('reads the sound of a delivered film again only when its file changed', async () => {
    const root = makeRoot();
    const p = setup(root, { manifest: timeline([{ id: 'a', clips: [{ id: 'c1', asset: 'clip', in: 0, dur: 1, audio: 'keep' }] }]) });
    const silent = path.join(root, 'silent.mp4');
    fs.renameSync(p.clip, silent);
    ffmpeg(['-i', silent, '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=2', '-c:v', 'copy', '-c:a', 'aac', '-shortest', p.clip]);
    expect(await renderVideoTimeline(p.options())).toMatchObject({ ok: true });
    expect(await deliver(p, root)).toMatchObject({ ok: true });
    const nodeFs = createRequire(import.meta.url)('node:fs') as typeof fs;
    const streams = nodeFs.createReadStream;
    let reads = 0;
    const spy = vi.spyOn(nodeFs, 'createReadStream').mockImplementation(((file: fs.PathLike, ...rest: unknown[]) => {
      if (String(file) === p.clip) reads += 1;
      return (streams as (...args: unknown[]) => fs.ReadStream)(file, ...rest);
    }) as typeof streams);
    syncBuiltinESMExports();
    try {
      for (let time = 0; time < 3; time += 1) expect(await timelineAheadOfDelivery(p.options())).toBe(false);
      expect(reads).toBe(1);
      // Same size and time, other bytes.
      const { mtime } = fs.statSync(p.clip);
      const bytes = fs.readFileSync(p.clip);
      bytes[bytes.length - 1] ^= 1;
      fs.writeFileSync(p.clip, bytes);
      fs.utimesSync(p.clip, mtime, mtime);
      expect(await timelineAheadOfDelivery(p.options())).toBe(true);
      expect(reads).toBe(2);
    } finally { spy.mockRestore(); syncBuiltinESMExports(); }
  });

  it('cancels an in-progress asset fingerprint before rendering any frames', async () => {
    const root = makeRoot();
    const p = setup(root);
    const hashing = await import('../../../src/main/util/sha256');
    const original = hashing.sha256OfFileStream;
    const controller = new AbortController();
    let signalled = false;
    const hash = vi.spyOn(hashing, 'sha256OfFileStream').mockImplementation((file, signal) => {
      if (file === p.clip) {
        signalled = signal === controller.signal;
        controller.abort();
      }
      return original(file, signal);
    });
    try {
      const result = await renderVideoTimeline({ ...p.options(), signal: controller.signal });
      expect({ signalled, result: result.ok ? 'published' : result.errorCode, published: fs.existsSync(p.output) })
        .toEqual({ signalled: true, result: 'E_RENDER_ABORTED', published: false });
      expect(electronFake.state.captures).toBe(0);
    } finally {
      hash.mockRestore();
      // Keep cancellation cleanup asynchronous so Windows can finish filesystem work.
      await fsPromises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  it('requires a new mix after an interrupted same-name music replacement, even when the timeline stayed the same', async () => {
    const { importProductionAttachments } = await import('../../../src/main/features/video_production_spend');
    const { videoUpToDate } = await import('../../../src/main/features/video_canvas');
    const root = makeRoot();
    const p = setup(root);
    const initial = path.join(root, 'attachments-original');
    const later = path.join(root, 'attachments-replacement');
    fs.mkdirSync(initial);
    fs.mkdirSync(later);
    const importMusic = async (attachmentDirAbs: string) => (await importProductionAttachments({
      productionDirAbs: p.production, attachmentDirAbs, names: ['music.wav'],
    })).imported[0];
    audio(path.join(initial, 'music.wav'), 280);
    audio(path.join(initial, 'voice.wav'), 1000, 1.25);
    const music = await importMusic(initial);
    const { imported: [voice] } = await importProductionAttachments({
      productionDirAbs: p.production, attachmentDirAbs: initial, names: ['voice.wav'],
    });
    const original = timeline([{ id: 'a', clips: [{ id: 'c1', asset: 'clip', in: 0, dur: 2 }],
      narration: { text: 'Keep this original line.', asset: voice.asset_id } }], {
      tracks: [{ kind: 'music', asset: music.asset_id, volume: 0.5 }],
    });
    p.writeManifest(original);
    expect(await renderVideoTimeline(p.options())).toMatchObject({ ok: true });
    const v1 = await deliver(p, root);
    expect(v1).toMatchObject({ ok: true, version: { id: 'v1' } });
    const prior = path.resolve(p.production, (v1.version as { path: string }).path);
    const priorHash = sha(prior);
    const versions = path.join(p.production, 'versions.json');
    const before = fs.readFileSync(versions, 'utf8');
    const [oldBefore, newBefore, voiceBefore] = trackLevels(prior, [280, 570, 1000]);
    expect(oldBefore).toBeGreaterThan(newBefore * 20);
    expect(voiceBefore).toBeGreaterThan(100);

    audio(path.join(later, 'music.wav'), 570);
    expect((await importMusic(later)).asset_id).toBe(music.asset_id);
    const controller = new AbortController();
    const runProcess = studio.runVideoProcessForTest;
    const stopMix = vi.spyOn(studio, 'runVideoProcessForTest').mockImplementation((cmd, args, opts) => {
      if (args.some(arg => arg.includes('.assembling-'))) controller.abort();
      return runProcess(cmd, args, opts);
    });
    try {
      expect(await renderVideoTimeline({ ...p.options(), signal: controller.signal }))
        .toMatchObject({ ok: false, errorCode: 'E_RENDER_ABORTED' });
    } finally {
      stopMix.mockRestore();
    }
    expect(sha(p.output)).toBe(priorHash);
    const upToDate = await videoUpToDate(p.production, 'main');
    const stale = await deliver(p, root);
    const afterAttempt = fs.readFileSync(versions, 'utf8');

    expect(await renderVideoTimeline(p.options())).toMatchObject({ ok: true, scene_segments: { rendered: 0, reused: 1 } });
    const fresh = await deliver(p, root);
    expect(fresh).toMatchObject({ ok: true, version: { id: 'v2' } });
    const delivered = path.resolve(p.production, (fresh.version as { path: string }).path);
    const [oldAfter, newAfter, voiceAfter] = trackLevels(delivered, [280, 570, 1000]);
    expect(newAfter).toBeGreaterThan(oldAfter * 20);
    expect(voiceAfter).toBeGreaterThan(100);
    const frameHash = (file: string) => decoded(file, ['-map', '0:v:0', '-f', 'hash', '-hash', 'sha256']).toString();
    expect(frameHash(delivered)).toBe(frameHash(prior));
    expect(sha(prior)).toBe(priorHash);
    expect(JSON.parse(fs.readFileSync(path.join(p.video, 'manifest.json'), 'utf8'))).toEqual(original);
    expect(await videoUpToDate(p.production, 'main')).toBe(true);
    expect({ stale: stale.ok, issues: findings(stale), upToDate, versionLedgerUnchanged: before === afterAttempt })
      .toEqual({ stale: false, issues: ['DELIVERY_TIMELINE_CHANGED'], upToDate: false, versionLedgerUnchanged: true });
  }, 30_000);

  it('refreshes legacy audio renders once and ignores changes to unused audio thereafter', async () => {
    const root = makeRoot();
    const p = setup(root, { assets: [
      { id: 'clip', kind: 'video', label: 'Clip', path: 'media/clip.mp4', origin: 'upload' },
      { id: 'active', kind: 'audio', label: 'Active', path: 'media/active.wav', origin: 'upload' },
      { id: 'unused', kind: 'audio', label: 'Unused', path: 'media/unused.wav', origin: 'upload' },
    ], manifest: timeline(undefined, { tracks: [{ kind: 'music', asset: 'active', volume: 0.5 }] }) });
    const active = path.join(p.production, 'media', 'active.wav');
    const unused = path.join(p.production, 'media', 'unused.wav');
    audio(active, 280);
    audio(unused, 570);
    expect(await renderVideoTimeline(p.options())).toMatchObject({ ok: true });
    const latest = path.join(p.video, '.last-render.json');
    const { output, source_sha256 } = JSON.parse(fs.readFileSync(latest, 'utf8'));
    fs.writeFileSync(latest, JSON.stringify({ output, source_sha256 }));
    expect(await deliver(p, root, { override: { codes: ['DELIVERY_TIMELINE_CHANGED'], reason: 'Keep the timeline edit for later.' } }))
      .toMatchObject({ ok: false, errorCode: 'E_VIDEO_SHIP_BLOCKED' });
    expect(fs.existsSync(path.join(p.production, 'versions.json'))).toBe(false);

    expect(await renderVideoTimeline(p.options())).toMatchObject({ ok: true, scene_segments: { rendered: 0, reused: 2 } });
    audio(unused, 1000);
    expect(await deliver(p, root)).toMatchObject({ ok: true, version: { id: 'v1' } });
    expect(await deliver(p, root)).toMatchObject({ ok: true, version: { id: 'v1' } });
    fs.rmSync(active);
    expect(await deliver(p, root)).toMatchObject({ ok: false, errorCode: 'E_VIDEO_SHIP_BLOCKED' });
  }, 25_000);

  it.each(['rendering', 'finalizing', 'replacing a render'] as const)('publishes only a matching render when an audio source changes while %s', async phase => {
    const root = makeRoot();
    const p = setup(root, { assets: [
      { id: 'clip', kind: 'video', label: 'Clip', path: 'media/clip.mp4', origin: 'upload' },
      { id: 'music', kind: 'audio', label: 'Music', path: 'media/music.wav', origin: 'upload' },
    ], manifest: timeline(undefined, { tracks: [{ kind: 'music', asset: 'music', volume: 0.5 }] }) });
    const music = path.join(p.production, 'media', 'music.wav');
    audio(music, 280);
    expect(await renderVideoTimeline(p.options())).toMatchObject({ ok: true });
    const previous = sha(p.output);
    const lastRender = path.join(p.video, '.last-render.json');
    const before = fs.readFileSync(lastRender, 'utf8');
    if (phase === 'rendering') {
      const runProcess = studio.runVideoProcessForTest;
      const replaceDuringMix = vi.spyOn(studio, 'runVideoProcessForTest').mockImplementation((cmd, args, opts) => {
        if (args.some(arg => arg.includes('.assembling-'))) audio(music, 570);
        return runProcess(cmd, args, opts);
      });
      try {
        expect(await renderVideoTimeline(p.options())).toMatchObject({ ok: false, errorCode: 'E_RENDER_AUDIO_CHANGED' });
      } finally {
        replaceDuringMix.mockRestore();
      }
    } else {
      expect(await deliver(p, root, { finalize: async () => {
        audio(music, 570);
        if (phase === 'replacing a render') expect(await renderVideoTimeline(p.options())).toMatchObject({ ok: true });
      } }))
        .toMatchObject({ ok: false, errorCode: 'E_VIDEO_SHIP_BLOCKED', issues: [expect.objectContaining({ code: 'DELIVERY_TIMELINE_CHANGED' })] });
      expect(fs.readdirSync(path.join(p.production, 'versions'))).toEqual([]);
    }
    if (phase === 'replacing a render') {
      expect(sha(p.output)).not.toBe(previous);
    } else {
      expect(sha(p.output)).toBe(previous);
      expect(fs.readFileSync(lastRender, 'utf8')).toBe(before);
      expect(await renderVideoTimeline(p.options())).toMatchObject({ ok: true });
    }
    expect(fs.existsSync(path.join(p.production, 'versions.json'))).toBe(false);
    expect(await deliver(p, root)).toMatchObject({ ok: true, version: { id: 'v1' } });
  }, 25_000);

  it('refuses it until it is rendered again, and then delivers the new one', async () => {
    const root = makeRoot();
    const p = setup(root);
    await renderVideoTimeline(p.options());
    expect(await deliver(p, root)).toMatchObject({ ok: true, version: { id: 'v1' } });
    expect(JSON.parse(fs.readFileSync(path.join(p.video, '.last-render.json'), 'utf8')))
      .toMatchObject({ delivered_version_id: 'v1' });

    p.writeManifest(reordered());
    const stale = await deliver(p, root);
    expect(stale).toMatchObject({ ok: false, errorCode: 'E_VIDEO_SHIP_BLOCKED' });
    expect(findings(stale)).toEqual(['DELIVERY_TIMELINE_CHANGED']);

    await renderVideoTimeline(p.options());
    // The fake window paints every frame alike, so the file itself comes out the same.
    expect(await deliver(p, root)).toMatchObject({ ok: true });
  });

  it('checks a known render without a video id and delivers it after a fresh render', async () => {
    const root = makeRoot();
    const p = setup(root);
    expect(await renderVideoTimeline(p.options())).toMatchObject({ ok: true });
    p.writeManifest(reordered());
    const ship = () => shipVideoFile({ productionDirAbs: p.production, allowedRoots: [root], videoPathAbs: p.output });
    expect(await ship()).toMatchObject({
      ok: false, errorCode: 'E_VIDEO_SHIP_BLOCKED', issues: [expect.objectContaining({ code: 'DELIVERY_TIMELINE_CHANGED' })],
    });
    expect(fs.existsSync(path.join(p.production, 'versions.json'))).toBe(false);

    expect(await renderVideoTimeline(p.options())).toMatchObject({ ok: true });
    expect(await ship()).toMatchObject({ ok: true, version: { id: 'v1', video_id: 'main' } });
    expect(await deliver(p, root)).toMatchObject({ ok: true, version: { id: 'v1', video_id: 'main' } });
    expect(JSON.parse(fs.readFileSync(path.join(p.production, 'versions.json'), 'utf8')).versions).toHaveLength(1);
  });

  it('does not publish through an inferred timeline if the source is replaced during delivery', async () => {
    const root = makeRoot();
    const p = setup(root);
    expect(await renderVideoTimeline(p.options())).toMatchObject({ ok: true });

    expect(await shipVideoFile({
      productionDirAbs: p.production, allowedRoots: [root], videoPathAbs: p.output,
      finalize: async () => { fs.copyFileSync(p.clip, p.output); },
    })).toMatchObject({
      ok: false, errorCode: 'E_VIDEO_SHIP_BLOCKED', issues: [expect.objectContaining({ code: 'DELIVERY_TIMELINE_CHANGED' })],
    });
    expect(fs.existsSync(path.join(p.production, 'versions.json'))).toBe(false);
    expect(fs.readdirSync(path.join(p.production, 'versions'))).toEqual([]);
  });

  it.each(['different path', 'different bytes', 'ambiguous records', 'legacy record'] as const)(
    'keeps standalone delivery when the render identity is uncertain (%s)', async (reason) => {
      const root = makeRoot();
      const p = setup(root);
      expect(await renderVideoTimeline(p.options())).toMatchObject({ ok: true });
      p.writeManifest(reordered());
      const record = path.join(p.video, '.last-render.json');
      let videoPathAbs = p.output;
      if (reason === 'different path') {
        videoPathAbs = path.join(path.dirname(p.output), 'standalone.mp4');
        fs.copyFileSync(p.output, videoPathAbs);
      } else if (reason === 'different bytes') {
        fs.copyFileSync(p.clip, p.output);
      } else if (reason === 'ambiguous records') {
        const sibling = path.join(path.dirname(p.video), 'second');
        fs.mkdirSync(sibling);
        fs.copyFileSync(record, path.join(sibling, '.last-render.json'));
      } else {
        const { visual_render: _visual, ...legacy } = JSON.parse(fs.readFileSync(record, 'utf8'));
        fs.writeFileSync(record, JSON.stringify(legacy));
      }
      const result = await shipVideoFile({ productionDirAbs: p.production, allowedRoots: [root], videoPathAbs });
      expect(result).toMatchObject({ ok: true, version: { id: 'v1', sha256: sha(videoPathAbs) } });
      expect(result.version).not.toHaveProperty('video_id');
    },
  );

  it('requires a fresh render when a linked script changes, even during delivery', async () => {
    const root = makeRoot();
    const p = setup(root, { page: '<html><head><script src="./look.js"></script></head><body><main data-composition-id="main"><section data-scene-id="a"></section><section data-scene-id="b"></section></main></body></html>' });
    const script = path.join(p.video, 'look.js');
    fs.writeFileSync(script, 'window.theme = "red";');
    expect(await renderVideoTimeline(p.options())).toMatchObject({ ok: true });
    expect(await deliver(p, root, { finalize: async () => { fs.writeFileSync(script, 'window.theme = "blue";'); } }))
      .toMatchObject({ ok: false, issues: [expect.objectContaining({ code: 'DELIVERY_TIMELINE_CHANGED' })] });
    expect(fs.existsSync(path.join(p.production, 'versions.json'))).toBe(false);
    expect(findings(await deliver(p, root))).toEqual(['DELIVERY_TIMELINE_CHANGED']);
    expect(await renderVideoTimeline(p.options())).toMatchObject({ ok: true });
    expect(await deliver(p, root)).toMatchObject({ ok: true, version: { id: 'v1' } });
    expect(await timelineAheadOfDelivery(p.options())).toBe(false);
    fs.unlinkSync(script);
    expect(await timelineAheadOfDelivery(p.options())).toBe(true);
  });

  // Review 2026-11-16 S4-8: only development builds from 2026-11-05 to 11-09 hashed the whole
  // product.json, with no prefix. No release wrote it, so such a record says nothing, and the file
  // is rendered again before it goes out.
  it('treats a render recorded in a form no release wrote as rendered before a change', async () => {
    const root = makeRoot();
    const p = setup(root);
    await renderVideoTimeline(p.options());
    const recordPath = path.join(p.video, '.last-render.json');
    const record = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
    const whole = crypto.createHash('sha256');
    for (const file of [path.join(p.video, 'manifest.json'), path.join(p.video, 'index.html'), path.join(p.production, 'product.json')]) {
      whole.update(fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '').update('\0');
    }
    fs.writeFileSync(recordPath, JSON.stringify({ ...record, source_sha256: whole.digest('hex') }));
    expect(findings(await deliver(p, root))).toEqual(['DELIVERY_TIMELINE_CHANGED']);
  });

  // Revised on 2026-11-09: only the facts a scene quotes reach the screen, so a fact noted after
  // the render, such as a selling point the video does not show, does not hold the file back.
  it('counts a change to the page or to a fact a scene quotes, not to one no scene quotes', async () => {
    const root = makeRoot();
    const page = (extra = '') => '<!doctype html><html><head></head><body><main data-composition-id="main">'
      + `<section data-scene-id="a"><h1 data-slot="amount">x</h1>${extra}</section><section data-scene-id="b"></section></main></body></html>`;
    const p = setup(root, {
      manifest: timeline([
        { id: 'a', clips: [{ id: 'c1', asset: 'clip', in: 0, dur: 0.5 }], text: { amount: { fact_id: 'price' } } },
        { id: 'b', clips: [{ id: 'c2', asset: 'clip', in: 1, dur: 0.5 }] },
      ]),
      page: page(),
    });
    const product = (facts: unknown[]) => fs.writeFileSync(path.join(p.production, 'product.json'), JSON.stringify({ name: 'Lamp', facts, images: [] }));
    const price = (text: string) => ({ id: 'price', text, source: 'user' });
    product([price('79')]);
    expect(await renderVideoTimeline(p.options())).toMatchObject({ ok: true });
    product([price('79'), { id: 'wireless', text: 'Wireless base', source: 'page' }]);
    const delivered = await deliver(p, root);
    expect(findings(delivered)).toEqual([]);
    expect(delivered).toMatchObject({ ok: true });

    product([price('69'), { id: 'wireless', text: 'Wireless base', source: 'page' }]);
    expect(findings(await deliver(p, root))).toEqual(['DELIVERY_TIMELINE_CHANGED']);

    await renderVideoTimeline(p.options());
    expect((await deliver(p, root)).ok).toBe(true);
    fs.writeFileSync(path.join(p.video, 'index.html'), page('<p>new</p>'));
    expect(findings(await deliver(p, root))).toEqual(['DELIVERY_TIMELINE_CHANGED']);
  });

  it.each(['first delivery', 'repeat delivery'])('keeps the edited timeline pending when the user delivers the old file (%s)', async (mode) => {
    const { videoUpToDate } = await import('../../../src/main/features/video_canvas');
    const { productChangesSinceDelivery } = await import('../../../src/main/features/video_timeline_render');
    const root = makeRoot();
    const p = setup(root);
    // Use direct cuts so the old and new scene orders produce distinct video bytes.
    ffmpeg(['-f', 'lavfi', '-i', `testsrc2=s=${WIDTH}x${HEIGHT}:r=30:d=2`, '-vf', 'setsar=1',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-color_range', 'tv', '-colorspace', 'bt709',
      '-color_primaries', 'bt709', '-color_trc', 'bt709', p.clip]);
    electronFake.state.failScene = 'a';
    const writePrice = (text: string) => fs.writeFileSync(path.join(p.production, 'product.json'), JSON.stringify({
      name: 'Lamp', facts: [{ id: 'price', text, source: 'user' }], images: [],
    }));
    writePrice('$29');
    expect(await renderVideoTimeline(p.options())).toMatchObject({ ok: true });
    const originalHash = sha(p.output);
    if (mode === 'repeat delivery') {
      expect(await deliver(p, root)).toMatchObject({ ok: true, version: { id: 'v1', sha256: originalHash } });
      expect(await videoUpToDate(p.production, 'main')).toBe(true);
    }
    p.writeManifest(reordered());
    writePrice('$19');
    const kept = await deliver(p, root, { override: { codes: ['DELIVERY_TIMELINE_CHANGED'], reason: 'keep the old order for now' } });
    expect(kept).toMatchObject({ ok: true, accepted_issues: [expect.objectContaining({ code: 'DELIVERY_TIMELINE_CHANGED' })],
      version: { id: 'v1', sha256: originalHash },
    });
    const oldVersion = path.resolve(p.production, (kept.version as { path: string }).path);
    expect(sha(oldVersion)).toBe(originalHash);
    expect(JSON.parse(fs.readFileSync(path.join(p.video, 'manifest.json'), 'utf8'))).toEqual(reordered());
    expect(await videoUpToDate(p.production, 'main')).toBe(false);
    expect(await productChangesSinceDelivery(p.options())).toEqual(mode === 'repeat delivery'
      ? [{ before: '$29', after: '$19' }] : []);

    expect(await renderVideoTimeline(p.options())).toMatchObject({ ok: true });
    expect(sha(p.output)).not.toBe(originalHash);
    expect(await deliver(p, root)).toMatchObject({ ok: true, version: { id: 'v2', sha256: sha(p.output) } });
    expect(sha(oldVersion)).toBe(originalHash);
    expect(await videoUpToDate(p.production, 'main')).toBe(true);
  });

  it('does not judge a file that did not come from the last render, such as one made from it with ffmpeg', async () => {
    const root = makeRoot();
    const p = setup(root);
    await renderVideoTimeline(p.options());
    const edited = path.join(p.production, 'render', 'with-subtitles.mp4');
    fs.copyFileSync(p.output, edited);
    p.writeManifest(reordered());
    const result = await shipVideoFile({ productionDirAbs: p.production, allowedRoots: [root], videoPathAbs: edited, videoDirAbs: p.video });
    expect(findings(result)).not.toContain('DELIVERY_TIMELINE_CHANGED');
  });

  it('does not judge a video that was never rendered here', async () => {
    const root = makeRoot();
    const p = setup(root);
    fs.mkdirSync(path.dirname(p.output), { recursive: true });
    ffmpeg(['-f', 'lavfi', '-i', `testsrc2=s=${WIDTH}x${HEIGHT}:r=30:d=1`, '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', p.output]);
    expect(findings(await deliver(p, root))).not.toContain('DELIVERY_TIMELINE_CHANGED');
  });

  it('notices a change made while it was rendering', async () => {
    const root = makeRoot();
    const p = setup(root);
    await renderVideoTimeline({
      ...p.options(),
      onProgress: (event) => { if (event.phase === 'video.render.capture') p.writeManifest(reordered()); },
    });
    expect(findings(await deliver(p, root))).toEqual(['DELIVERY_TIMELINE_CHANGED']);
  });
});

// On 2026-11-08 headlines sat on the lamp in a real run, and in twelve retests Luna still put words
// on the product in five; asking in the skill and at delivery was not enough.
describe('words on a marked product', () => {
  const cover = {
    box: { left: 0, top: 0, width: 1080, height: 1920 },
    layout: { width: 1080, height: 1920 },
    natural: { width: 1536, height: 1024 },
    fit: 'cover',
    position: '78% 50%',
  };

  it('places the marked part of a cover-fitted image where the page shows it', () => {
    // 1536x1024 covering 1080x1920 is drawn 2880 wide; 78% of the 1800 left over moves it 1404 left.
    expect(productRectOnCanvas(cover, [0.6, 0, 0.9, 1])).toEqual({ left: 324, top: 0, right: 1188, bottom: 1920 });
  });

  it('follows a push-in that scales the image', () => {
    const zoomed = { ...cover, box: { left: -50, top: -50, width: 1100, height: 1100 }, layout: { width: 1000, height: 1000 }, natural: { width: 1000, height: 1000 }, fit: 'fill', position: '50% 50%' };
    expect(productRectOnCanvas(zoomed, [0.5, 0.5, 1, 1])).toEqual({ left: 500, top: 500, right: 1050, bottom: 1050 });
  });

  it('letterboxes a contained image, and reads a position given in pixels', () => {
    const contained = { ...cover, box: { left: 0, top: 0, width: 400, height: 400 }, layout: { width: 400, height: 400 }, natural: { width: 800, height: 400 }, fit: 'contain', position: '50% 50%' };
    expect(productRectOnCanvas(contained, [0, 0, 1, 1])).toEqual({ left: 0, top: 100, right: 400, bottom: 300 });
    expect(productRectOnCanvas({ ...contained, position: '0px 30px' }, [0, 0, 1, 1])).toEqual({ left: 0, top: 30, right: 400, bottom: 230 });
  });

  it('reads a region given right to left the same, and ignores one with no area', () => {
    expect(productRectOnCanvas(cover, [0.9, 1, 0.6, 0])).toEqual(productRectOnCanvas(cover, [0.6, 0, 0.9, 1]));
    expect(productRectOnCanvas(cover, [0.5, 0.2, 0.5, 0.8])).toBeNull();
    expect(productRectOnCanvas({ ...cover, natural: { width: 0, height: 0 } }, [0, 0, 1, 1])).toBeNull();
  });

  it('measures how much of a line lies on the product', () => {
    expect(shareOnProduct({ left: 0, top: 0, right: 100, bottom: 20 }, { left: 50, top: 0, right: 200, bottom: 100 })).toBe(0.5);
    expect(shareOnProduct({ left: 0, top: 0, right: 100, bottom: 20 }, { left: 100, top: 0, right: 200, bottom: 100 })).toBe(0);
  });

  function marked(root: string, subject?: unknown) {
    const p = setup(root, {
      assets: [{ id: 'photo', kind: 'image', label: 'Lamp', path: 'media/photo.png', origin: 'upload', ...(subject ? { subject } : {}) }],
      manifest: timeline([
        { id: 'light', clips: [{ id: 'c1', asset: 'photo', in: 0, dur: 0.5 }] },
        { id: 'price', clips: [{ id: 'c2', asset: 'photo', in: 0, dur: 0.5 }] },
      ]),
    });
    ffmpeg(['-f', 'lavfi', '-i', 'color=c=gray:s=300x200', '-frames:v', '1', path.join(p.production, 'media', 'photo.png')]);
    return { ...p, check: (extra: Record<string, unknown> = {}) => checkVideoTimeline({ ...p.options(), ...extra }) };
  }
  it('asks for a fix before rendering when words sit on a marked product, naming each line once', async () => {
    const p = marked(makeRoot(), [0.5, 0, 1, 1]);
    // A line well on it at every frame of the scene, and small print that only grazes it.
    electronFake.state.productCover = { light: [{ text: '无频闪', share: 0.6 }, { text: 'Small print', share: 0.1 }] };
    const asked = vi.fn();
    const result = await p.check({ onWordsOnProductAsked: asked });
    // The fake frames are one flat colour, so the empty-scene request comes first.
    expect(result).toMatchObject({ ok: true, visual_review: { status: 'has_findings', advisory: true } });
    expect(result.message).toContain('Words cover the product in "无频闪" (light). Move the copy or the crop until the product is clear, then check again before rendering.');
    expect(result.message).not.toContain('Small print');
    expect(asked).toHaveBeenCalledTimes(1);
  });

  it('names at most three lines, in the order the scenes play', async () => {
    const p = marked(makeRoot(), [0.5, 0, 1, 1]);
    electronFake.state.productCover = {
      light: [{ text: '无频闪', share: 0.6 }, { text: '三档色温', share: 0.4 }],
      price: [{ text: '¥199', share: 0.9 }, { text: '点击了解', share: 0.5 }],
    };
    expect((await p.check()).message).toContain('Words cover the product in "无频闪" (light), "三档色温" (light), "¥199" (price). Move the copy or the crop until the product is clear, then check again before rendering.');
  });

  it('looks for nothing when no image marks where its product is', async () => {
    const p = marked(makeRoot());
    electronFake.state.productCover = { light: [{ text: '无频闪', share: 0.9 }] };
    const result = await p.check();
    expect(result.ok).toBe(true);
    expect(String(result.message ?? '')).not.toContain('Words cover the product');
    expect(electronFake.state.calls.some((script) => script.includes('productRectOnCanvas'))).toBe(false);
  });

  it('after asking three times in a run, lists it among the warnings instead', async () => {
    const p = marked(makeRoot(), [0.5, 0, 1, 1]);
    electronFake.state.productCover = { light: [{ text: '无频闪', share: 0.6 }] };
    const asked = vi.fn();
    const result = await p.check({ wordsOnProductAsked: 3, onWordsOnProductAsked: asked });
    expect(result.ok).toBe(true);
    expect(String(result.message ?? '')).not.toContain('Words cover the product');
    expect(result.visual_review.findings).toContainEqual(expect.objectContaining({ code: 'TEXT_OVER_PRODUCT' }));
    expect(asked).not.toHaveBeenCalled();
  });

  // Review 2026-11-16 S4-3: the check commanded a fix on every run while the Skill and
  // delivery treat these findings as advice.
  it('points out still scenes as advice, and only on the first check and two more', async () => {
    const p = marked(makeRoot());
    const asked = vi.fn();
    const first = await p.check({ onStillScenesAsked: asked });
    expect(first.ok).toBe(true);
    expect(first.message).toContain('look mostly empty or do not move');
    expect(first.message).toContain('say why you keep the rest');
    expect(first.message).not.toContain('Before rendering');
    expect(asked).toHaveBeenCalledTimes(1);
    const later = vi.fn();
    const fourth = await p.check({ stillScenesAsked: 3, onStillScenesAsked: later });
    expect(fourth.ok).toBe(true);
    expect(String(fourth.message ?? '')).not.toContain('mostly empty');
    expect(fourth.visual_review.findings.map((issue: { code: string }) => issue.code)).toEqual(expect.arrayContaining([expect.stringMatching(/^SCENE_(MOSTLY_EMPTY|STATIC)$/)]));
    expect(later).not.toHaveBeenCalled();
  });

  it('refuses a marked region that is not four numbers', async () => {
    const p = marked(makeRoot(), [0.5, 0]);
    const result = await p.check();
    expect(result).toMatchObject({ ok: false, errorCode: 'E_VIDEO_CHECK_BLOCKED' });
    expect(String(result.message)).toContain('assets.json does not match its schema');
  });
});

describe('advisory visual review follows the checked input and delivered version', () => {
  it('reuses sampled scene endpoints in order, including a one-frame scene', async () => {
    const { default: sharp } = await import('sharp');
    const colors = ['#ff0000', '#ffffff', '#00ff00', '#0000ff'];
    electronFake.state.previewTiles = await Promise.all(colors.map((background) =>
      sharp({ create: { width: WIDTH, height: HEIGHT, channels: 3, background } }).png().toBuffer()));
    const p = setup(makeRoot(), { manifest: timeline([
      { id: 'a', clips: [{ id: 'c1', asset: 'clip', in: 0, dur: 0.5 }] },
      { id: 'b', clips: [{ id: 'c2', asset: 'clip', in: 1, dur: 1 / 30 }] },
    ]) });
    const diagnostics = await checkVideoTimeline(p.options());
    const captureCount = electronFake.state.captures;
    expect(electronFake.state.shown).toBe(4);
    expect(diagnostics).not.toHaveProperty('contact_sheet');

    electronFake.state.shown = 0;
    const previewOutputDirAbs = fs.mkdtempSync(path.join(p.production, 'preview-'));
    const preview = await checkVideoTimeline({ ...p.options(), previewOutputDirAbs });
    expect(preview).toMatchObject(diagnostics);
    expect(electronFake.state.captures).toBe(2 * captureCount);
    expect(preview.contact_sheet).toBe(path.join(previewOutputDirAbs, 'contact-sheet.png'));
    const { data, info } = await sharp(String(preview.contact_sheet)).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    const pixels = [0, 1, 2, 3].map((cell) => {
      const x = Math.round(info.width * (cell + 0.5) / 4);
      return [...data.subarray((32 * info.width + x) * info.channels, (32 * info.width + x) * info.channels + 3)];
    });
    expect(pixels).toEqual([[255, 0, 0], [0, 255, 0], [0, 0, 255], [0, 0, 255]]);

    // A later failure must not attach this earlier preview.
    electronFake.state.failScene = 'b';
    const failure = await checkVideoTimeline({ ...p.options(), previewOutputDirAbs });
    expect(failure).toMatchObject({ ok: false, visual_review: { status: 'unavailable' } });
    expect(failure).not.toHaveProperty('contact_sheet');
  });

  it('round-trips measured facts while preserving legacy records and discarding untrusted optional evidence', () => {
    const legacy = { code: 'LOW_CONTRAST', count: 1, scenes: ['a'], examples: [{ scene_id: 'a', selector: '.title', message: 'Low contrast' }] };
    expect(parseVisualReview(visualReview('has_findings', [legacy]))).toEqual(visualReview('has_findings', [legacy]));
    const row = { ...legacy, count: 3, target_count: 1, unlocated_count: 0, examples: [{ ...legacy.examples[0], occurrences: 3, scene_time_sec: 0,
      evidence: { contrast_ratio: 1.2, minimum_ratio: 4.5, private: 'private-data' } }] };
    const review = visualReview('has_findings', [row]);
    const parsed = parseVisualReview(JSON.parse(JSON.stringify(review)));
    expect(parsed).toMatchObject({ status: 'has_findings', findings: [{ target_count: 1, unlocated_count: 0,
      examples: [{ occurrences: 3, scene_time_sec: 0, evidence: { contrast_ratio: 1.2, minimum_ratio: 4.5 } }] }] });
    expect(JSON.stringify(parsed)).not.toContain('private-data');
    const malformed = parseVisualReview({ ...review, findings: [{ ...row, examples: [{ ...row.examples[0],
      evidence: { contrast_ratio: 'private-data', minimum_ratio: Number.NaN, arbitrary: 'private-data' } }] }] });
    expect(malformed).toMatchObject({ status: 'has_findings', findings: [{ examples: [{ message: 'Low contrast' }] }] });
    expect(malformed?.findings[0].examples[0]).not.toHaveProperty('evidence');
  });

  it('rejects impossible counts or sample times without turning broken records into a clean check', () => {
    const row = { code: 'LOW_CONTRAST', count: 3, scenes: ['a'], examples: [{ scene_id: 'a', selector: '.title', message: 'Low contrast' }] };
    for (const invalid of [
      { ...row, target_count: 4 }, { ...row, unlocated_count: -1 }, { ...row, target_count: 2, unlocated_count: 2 },
      { ...row, target_count: 1, omitted_targets: 2 },
      { ...row, examples: [{ ...row.examples[0], occurrences: 4 }] },
      { ...row, examples: [{ ...row.examples[0], scene_time_sec: -1 }] },
    ]) expect(parseVisualReview({ status: 'has_findings', scope: 'sampled_page', advisory: true, findings: [invalid] })).toBeNull();
  });

  it('keeps review unavailable for an escaping resource without an additional binary read', async () => {
    const p = setup(makeRoot(), { page: '<html><head><link rel="stylesheet" href="assets/foreign.css"></head><body><main data-composition-id="main"><section data-scene-id="a"><img data-clip="c1"></section><section data-scene-id="b"><img data-clip="c2"></section></main></body></html>' });
    const foreign = path.join(makeRoot(), 'foreign.css');
    fs.writeFileSync(foreign, 'body{color:red}');
    fs.mkdirSync(path.join(p.video, 'assets'), { recursive: true });
    fs.symlinkSync(foreign, path.join(p.video, 'assets/foreign.css'));
    const reads = vi.spyOn(fsPromises, 'readFile');
    syncBuiltinESMExports();
    try {
      const result = await checkVideoTimeline(p.options());
      expect(result).toMatchObject({ ok: true, visual_review: { status: 'unavailable' } });
      expect(reads.mock.calls.filter(([file, options]) => String(file) === path.join(p.video, 'assets/foreign.css') && options === undefined)).toEqual([]);
      expect(fs.readFileSync(foreign, 'utf8')).toBe('body{color:red}');
    } finally { reads.mockRestore(); syncBuiltinESMExports(); }
  });

  it('does not count a check as a render or a pending timeline edit', async () => {
    const p = setup(makeRoot());
    await checkVideoTimeline(p.options());
    expect(await timelineAheadOfDelivery(p.options())).toBe(false);
    await noteTimelineBeforeChange(p.options());
    p.writeManifest({ ...timeline(), label: 'Changed' });
    expect(await timelineAheadOfDelivery(p.options())).toBe(true);
  });

  it('keeps advisory results bounded without silently calling omitted findings clean', () => {
    const findings = Array.from({ length: 17 }, (_, index) => ({
      code: `FINDING_${index}`, count: 30, scenes: Array.from({ length: 30 }, (_v, at) => `scene-${at}`),
      examples: Array.from({ length: 30 }, () => ({ message: 'x'.repeat(400), selector: 'p'.repeat(400) })),
    }));
    const bounded = visualReview('has_findings', findings);
    expect(bounded).toMatchObject({ status: 'has_findings', omitted_finding_types: 1 });
    expect(bounded.findings).toHaveLength(16);
    expect(bounded.findings[0].scenes).toHaveLength(12);
    expect(bounded.findings[0].examples).toHaveLength(2);
    expect(bounded.findings[0].examples[0].message).toHaveLength(200);
    expect(bounded.findings[0].examples[0].selector).toHaveLength(200);
    expect(parseVisualReview(bounded)).toEqual(bounded);
    expect(parseVisualReview({ ...bounded, status: 'no_findings' })).toBeNull();
    expect(parseVisualReview({ ...bounded, advisory: false })).toBeNull();
  });

  it('keeps malformed or legacy review records unknown rather than inventing a pass', async () => {
    const p = setup(makeRoot());
    await checkVideoTimeline(p.options());
    const file = path.join(p.video, '.last-render.json');
    const record = JSON.parse(fs.readFileSync(file, 'utf8'));
    record.visual_check.review = { status: 'no_findings' };
    fs.writeFileSync(file, JSON.stringify(record));
    expect(await renderVideoTimeline(p.options())).toMatchObject({ ok: true, visual_review: { status: 'unavailable' } });
    fs.writeFileSync(file, JSON.stringify({ output: 'render/old.mp4', source_sha256: 'old-format' }));
    expect(await renderVideoTimeline(p.options())).toMatchObject({ ok: true, visual_review: { status: 'not_checked' } });
  });

  it('does not turn unavailable review storage into a render gate or write outside the production', async () => {
    const p = setup(makeRoot());
    const foreign = path.join(makeRoot(), 'record.json');
    fs.writeFileSync(foreign, '{}');
    fs.symlinkSync(foreign, path.join(p.video, '.last-render.json'));
    const options = { ...p.options(), allowedRoots: [...roots] };
    expect(await checkVideoTimeline(options)).toMatchObject({ ok: true });
    expect(await renderVideoTimeline(options)).toMatchObject({ ok: true, visual_review: { status: 'unavailable' } });
    expect(fs.readFileSync(foreign, 'utf8')).toBe('{}');
    expect(fs.existsSync(p.output)).toBe(true);
  });

  it('keeps execution successful while carrying unresolved findings from check through render and delivery', async () => {
    const root = makeRoot();
    const p = setup(root);
    electronFake.state.inspectIssues = [
      { code: 'LOW_CONTRAST', severity: 'warning', sceneId: 'a', selector: '.title', message: 'Low contrast',
        evidence: { contrast_ratio: 1.2, minimum_ratio: 4.5 } },
      { code: 'LOW_CONTRAST', severity: 'warning', sceneId: 'a', selector: '.caption', message: 'Low contrast',
        evidence: { contrast_ratio: 2.2, minimum_ratio: 4.5 } },
    ];
    const checked = await checkVideoTimeline(p.options());
    expect(checked).toMatchObject({ ok: true, visual_review: {
      status: 'has_findings', scope: 'sampled_page', advisory: true,
      findings: expect.arrayContaining([expect.objectContaining({ code: 'SCENE_MOSTLY_EMPTY' })]),
    } });
    const finding = (checked.visual_review as ReturnType<typeof visualReview>).findings.find(row => row.code === 'LOW_CONTRAST');
    expect(finding).toMatchObject({ count: 6, target_count: 2, unlocated_count: 0,
      examples: [
        { scene_id: 'a', selector: '.title', occurrences: 3, scene_time_sec: 0, evidence: { contrast_ratio: 1.2, minimum_ratio: 4.5 } },
        { scene_id: 'a', selector: '.caption', occurrences: 3, scene_time_sec: 0, evidence: { contrast_ratio: 2.2, minimum_ratio: 4.5 } },
      ] });
    expect(electronFake.state.calls.filter(script => script.includes('const issues = [];'))).toHaveLength(6);
    const rendered = await renderVideoTimeline(p.options());
    expect(rendered).toMatchObject({ ok: true, visual_review: checked.visual_review });
    const shipped = await shipVideoFile({ productionDirAbs: p.production, videoDirAbs: p.video, allowedRoots: [root], videoPathAbs: p.output });
    // Shown once at the top of the reply; the stored version keeps it.
    expect(shipped).toMatchObject({ ok: true, visual_review: checked.visual_review });
    expect((shipped as { version: object }).version).not.toHaveProperty('visual_review');
    expect(JSON.parse(fs.readFileSync(path.join(p.production, 'versions.json'), 'utf8')).versions[0].visual_review).toEqual(checked.visual_review);
  });

  it('does not promote an unchecked render when a later check finds no issues', async () => {
    const root = makeRoot();
    const p = setup(root);
    expect(await renderVideoTimeline(p.options())).toMatchObject({ ok: true, visual_review: { status: 'not_checked' } });
    electronFake.state.textured = true;
    electronFake.state.moving = true;
    expect(await checkVideoTimeline(p.options())).toMatchObject({ ok: true, visual_review: { status: 'no_findings', findings: [] } });
    expect(await shipVideoFile({ productionDirAbs: p.production, videoDirAbs: p.video, allowedRoots: [root], videoPathAbs: p.output }))
      .toMatchObject({ ok: true, visual_review: { status: 'not_checked' } });
  });

  it.each(['manifest', 'page', 'ledger', 'asset', 'stylesheet'])('marks the prior review stale after a change to %s and still renders', async (changed) => {
    const root = makeRoot();
    const p = setup(root, { page: '<html><head><link rel="stylesheet" href="assets/look.css"></head><body><main data-composition-id="main"><section data-scene-id="a"><img data-clip="c1"></section><section data-scene-id="b"><img data-clip="c2"></section></main></body></html>' });
    fs.mkdirSync(path.join(p.video, 'assets'), { recursive: true });
    const css = path.join(p.video, 'assets/look.css');
    fs.writeFileSync(css, 'body{color:red}');
    expect(await checkVideoTimeline(p.options())).toMatchObject({ ok: true });
    if (changed === 'manifest') p.writeManifest({ ...timeline(), label: 'Updated' });
    if (changed === 'page') fs.appendFileSync(path.join(p.video, 'index.html'), '<!-- changed -->');
    if (changed === 'ledger') {
      const file = path.join(p.production, 'assets.json');
      const ledger = JSON.parse(fs.readFileSync(file, 'utf8'));
      ledger.assets[0].label = 'New source label';
      fs.writeFileSync(file, JSON.stringify(ledger));
    }
    if (changed === 'asset') sourceClip(p.clip, 4);
    if (changed === 'stylesheet') fs.writeFileSync(css, 'body{color:blue}');
    expect(await renderVideoTimeline(p.options())).toMatchObject({ ok: true, visual_review: { status: 'stale' } });
  });

  it('clears findings only with a fresh check and preserves the earlier delivered review', async () => {
    const root = makeRoot();
    const p = setup(root);
    const paths = { productionDirAbs: p.production, videoDirAbs: p.video, allowedRoots: [root], videoPathAbs: p.output };
    await checkVideoTimeline(p.options());
    await renderVideoTimeline(p.options());
    const first = await shipVideoFile(paths);
    expect(first).toMatchObject({ ok: true, visual_review: { status: 'has_findings' } });
    // Change a visible source window, so the cache must render new pixels;
    // changing only a label correctly reuses the old video and its old review.
    p.writeManifest(timeline([
      { id: 'a', clips: [{ id: 'c1', asset: 'clip', in: 0.1, dur: 0.5 }] },
      { id: 'b', clips: [{ id: 'c2', asset: 'clip', in: 1, dur: 0.5 }] },
    ]));
    electronFake.state.textured = true;
    electronFake.state.moving = true;
    expect(await checkVideoTimeline(p.options())).toMatchObject({ ok: true, visual_review: { status: 'no_findings' } });
    expect(await renderVideoTimeline(p.options())).toMatchObject({ ok: true, visual_review: { status: 'no_findings' } });
    expect(await shipVideoFile(paths)).toMatchObject({ ok: true, visual_review: { status: 'no_findings' }, version: { id: 'v2' } });
    expect(JSON.parse(fs.readFileSync(path.join(p.production, 'versions.json'), 'utf8')).versions[0].visual_review.status).toBe('has_findings');
  });

  it('does not apply a timeline review to a different output or a changed finalized copy', async () => {
    const root = makeRoot();
    const p = setup(root);
    await checkVideoTimeline(p.options());
    await renderVideoTimeline(p.options());
    const paths = { productionDirAbs: p.production, videoDirAbs: p.video, allowedRoots: [root] };
    const other = path.join(p.production, 'other.mp4');
    sourceClip(other, 1);
    expect(await shipVideoFile({ ...paths, videoPathAbs: other })).toMatchObject({ ok: true, visual_review: { status: 'not_checked' } });
    expect(await shipVideoFile({ ...paths, videoPathAbs: p.output, finalize: async (file) => { fs.appendFileSync(file, 'marked'); } }))
      .toMatchObject({ ok: true, visual_review: { status: 'stale' } });
    expect(JSON.parse(fs.readFileSync(path.join(p.production, 'versions.json'), 'utf8')).versions.at(-1).visual_review)
      .toMatchObject({ status: 'stale' });
  });

  it('replaces a prior clear result with unavailable after a failed check', async () => {
    const root = makeRoot();
    const p = setup(root);
    electronFake.state.textured = true;
    electronFake.state.moving = true;
    expect(await checkVideoTimeline(p.options())).toMatchObject({ ok: true });
    electronFake.state.failAtCapture = electronFake.state.captures + 1;
    expect(await checkVideoTimeline(p.options())).toMatchObject({ ok: false, visual_review: { status: 'unavailable' } });
    electronFake.state.failAtCapture = -1;
    expect(await renderVideoTimeline(p.options())).toMatchObject({ ok: true, visual_review: { status: 'unavailable' } });
  });
});

describe('pictures a page places by file', () => {
  it('asks for clips in video.check without stopping it, and leaves the page around the scenes alone', async () => {
    const p = setup(makeRoot(), {
      assets: [
        { id: 'clip', kind: 'video', label: 'Clip', path: 'media/clip.mp4', origin: 'upload' },
        { id: 'r18', kind: 'image', label: 'Site', path: 'videos/main/assets/r18.png', origin: 'page' },
        { id: 'logo', kind: 'image', label: 'Logo', path: 'videos/main/assets/logo.png', origin: 'upload' },
      ],
      manifest: timeline([
        { id: 'a', clips: [{ id: 'c1', asset: 'clip', in: 0, dur: 0.5 }] },
        { id: 'memory', duration: 0.5 },
      ]),
      page: '<!doctype html><html><head></head><body><main data-composition-id="main"><img src="assets/logo.png">'
        + '<section data-scene-id="memory"><img src="assets/r18.png"></section></main></body></html>',
    });
    fs.mkdirSync(path.join(p.video, 'assets'), { recursive: true });
    ffmpeg(['-f', 'lavfi', '-i', 'color=c=gray:s=300x200', '-frames:v', '1', path.join(p.video, 'assets', 'r18.png')]);
    fs.copyFileSync(path.join(p.video, 'assets', 'r18.png'), path.join(p.video, 'assets', 'logo.png'));

    const result = await checkVideoTimeline(p.options());

    expect(result.ok).toBe(true);
    // The findings are in visual_review only; the result has no second copy.
    expect(result.warnings).toBeUndefined();
    expect(result.visual_review.findings).toContainEqual({
      code: 'PAGE_PICTURE_NOT_A_CLIP',
      count: 1,
      target_count: 1,
      unlocated_count: 0,
      scenes: ['memory'],
      examples: [{
        scene_id: 'memory',
        selector: '[data-scene-id="memory"]',
        occurrences: 1,
        message: 'Scene "memory" places "r18" from assets.json straight in its page markup, so the canvas cannot show or swap it. Add it to the scene\'s "clips" and show it with <img data-clip="id">.',
      }],
    });
  });
});
