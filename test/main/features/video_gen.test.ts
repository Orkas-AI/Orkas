import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { bundledFfmpegPaths } from '../../../src/main/util/bundled-runtime';

const mocks = vi.hoisted(() => ({
  profiles: [] as Array<{
    id: string;
    provider: string;
    model: string;
    apiKey: string;
    label: string;
    createdAt: number;
    workspaceId?: string;
    region?: string;
  }>,
  registerGeneratedMediaUrl: vi.fn(),
  downloadBinaryWithProxyPolicy: vi.fn(),
  warn: vi.fn(),
}));

vi.mock('../../../src/main/features/auth', () => ({
  loadVideoProfiles: () => mocks.profiles.map((profile) => ({ ...profile })),
}));

vi.mock('../../../src/main/features/generation_reference_assets', () => ({
  withReferencePreparation: async (signal: AbortSignal | undefined, work: (signal: AbortSignal | undefined) => unknown) => work(signal),
  prepareReferenceUrls: vi.fn(async ({ urls }: { urls?: string[] }) => [...(urls || [])]),
  registerGeneratedMediaUrl: mocks.registerGeneratedMediaUrl,
}));

vi.mock('../../../src/main/util/proxy-dispatcher', () => ({
  downloadBinaryWithProxyPolicy: mocks.downloadBinaryWithProxyPolicy,
}));

vi.mock('../../../src/main/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: mocks.warn, error: vi.fn() }),
}));

import { generateVideo, validateDownloadedVideo } from '../../../src/main/features/video_gen';

let tmpDir: string;

function mp4Fixture(): Buffer {
  const out = Buffer.alloc(24);
  out.writeUInt32BE(24, 0);
  out.write('ftyp', 4, 'ascii');
  out.write('isom', 8, 'ascii');
  out.writeUInt32BE(0, 12);
  out.write('isom', 16, 'ascii');
  out.write('mp42', 20, 'ascii');
  return out;
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-video-gen-'));
  mocks.profiles = [{
    id: 'vid-orkas',
    provider: 'orkas-api',
    model: 'orkas-video',
    apiKey: 'orkas-user-key',
    label: 'Orkas',
    createdAt: 1,
  }];
  mocks.registerGeneratedMediaUrl.mockReset();
  mocks.warn.mockReset();
  mocks.downloadBinaryWithProxyPolicy.mockReset();
  mocks.downloadBinaryWithProxyPolicy.mockImplementation(async (_url, options) => {
    const body = mp4Fixture();
    options?.validate?.(body);
    return { body, finalUrl: 'https://cdn.example.test/video.mp4' };
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});


it('uses the Model Studio async header only to create the configured Wan task', async () => {
  const profile = {
    id: 'own-wan', provider: 'aliyun', model: 'wan3.0-video', apiKey: 'fixture-key',
    label: 'Own Wan', createdAt: 1, workspaceId: 'workspace123', region: 'ap-southeast-1',
  };
  mocks.profiles = [profile];
  const base = 'https://workspace123.ap-southeast-1.maas.aliyuncs.com/api/v1';
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') {
      expect(url).toBe(base + '/services/aigc/video-generation/video-synthesis');
      expect(new Headers(init.headers).get('x-dashscope-async')).toBe('enable');
      return Response.json({ output: { task_id: 'wan-task' } });
    }
    expect(url).toBe(base + '/tasks/wan-task');
    expect(init?.method).toBe('GET');
    const headers = new Headers(init?.headers);
    expect(headers.get('authorization')).toBe('Bearer fixture-key');
    expect(headers.has('x-dashscope-async')).toBe(false);
    return Response.json({ output: { task_status: 'SUCCEEDED', video_url: 'https://media.example/wan.mp4' } });
  });
  vi.stubGlobal('fetch', fetch);
  const outputAbsPath = path.join(tmpDir, 'wan.mp4');
  const result = await generateVideo({ profileId: profile.id, prompt: 'A quiet landscape', outputAbsPath, pollIntervalMs: 1 });
  expect(result).toMatchObject({ ok: true });
  expect(fetch.mock.calls.map(([, init]) => init?.method)).toEqual(['POST', 'GET']);
  expect(fs.readFileSync(outputAbsPath)).toEqual(mp4Fixture());
});

describe('configured HappyWan', () => {
  const profile = {
    id: 'own-happywan', provider: 'aliyun', model: 'happywan-prime', apiKey: 'fixture-key',
    label: 'Own HappyWan', createdAt: 1, workspaceId: 'workspace123', region: 'ap-southeast-1',
  };

  it.each([['happywan', '720p'], ['happywan-prime', '4k']])(
    'sends %s edits to the configured workspace and reads the produced duration', async (model, resolution) => {
    mocks.profiles = [{ ...profile, model }];
    const source = 'https://media.example.test/input.mp4';
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        expect(url).toBe('https://workspace123.ap-southeast-1.maas.aliyuncs.com/api/v1/services/aigc/video-generation/video-synthesis');
        expect(new Headers(init.headers).get('x-dashscope-async')).toBe('enable');
        expect(JSON.parse(String(init.body))).toMatchObject({
          model,
          input: { media: [{ type: 'reference_video', url: source }] },
          parameters: { duration: -1, ratio: 'adaptive', resolution: resolution.toUpperCase(), reference_task_type: 'edit', watermark: false },
        });
        return Response.json({ output: { task_id: 'happywan-task' } });
      }
      expect(url).toBe('https://workspace123.ap-southeast-1.maas.aliyuncs.com/api/v1/tasks/happywan-task');
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer fixture-key');
      expect(new Headers(init?.headers).has('x-dashscope-async')).toBe(false);
      return Response.json({
        output: { task_status: 'SUCCEEDED', video_url: 'https://media.example.test/output.mp4' },
        usage: { duration: 9.8, input_video_duration: 5, output_video_duration: 4.8 },
      });
    });
    vi.stubGlobal('fetch', fetch);
    const outputAbsPath = path.join(tmpDir, 'happywan.mp4');
    const result = await generateVideo({
      profileId: profile.id, prompt: 'Change the sky', operation: 'edit',
      referenceVideoUrls: [source], resolution, watermark: false, outputAbsPath, pollIntervalMs: 1,
    });
    expect(result).toMatchObject({ ok: true, duration: 4.8 });
    expect(fetch.mock.calls.map(([, init]) => init?.method)).toEqual(['POST', 'GET']);
    expect(fs.readFileSync(outputAbsPath)).toEqual(mp4Fixture());
  });

  it.each([
    [{ duration: 46 }, '2-45 seconds'],
    [{ firstFrameUrl: 'https://media.example.test/frame.png', resolution: '4k' }, 'framed video up to 1080p'],
    [{ seed: 17 }, 'does not expose a seed parameter'],
  ] as const)('refuses unsupported native settings %j before contacting the provider', async (input, reason) => {
    mocks.profiles = [profile];
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const result = await generateVideo({
      profileId: profile.id, prompt: 'A stream', outputAbsPath: path.join(tmpDir, 'refusal.mp4'), ...input,
    });
    expect(result).toMatchObject({ ok: false, dispatched: false, errorCode: 'BAD_INPUT', message: expect.stringContaining(reason) });
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('native Doubao model serialization', () => {
  it.each([
    ['doubao-seedance-2-5-flash', 'doubao-seedance-2-5-flash-261115', '720p'],
    ['doubao-seedance-2-6-261215', 'doubao-seedance-2-6-261215', '4k'],
  ])('serializes the selected %s model with native edit parameters', async (model, wireModel, resolution) => {
    const posts: any[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') { posts.push(JSON.parse(String(init.body))); return Response.json({ id: 'flash-task' }); }
      if (url.includes('/contents/generations/tasks/')) return Response.json({ status: 'succeeded', content: { video_url: 'https://media.example/result.mp4' } });
      return new Response(new Uint8Array(mp4Fixture()));
    }));
    const { callDoubaoVideo } = await import('../../../src/main/features/video_gen');
    const result = await callDoubaoVideo({ model, apiKey: 'fixture', prompt: 'Edit the sky',
      operation: 'edit', duration: -1, ratio: 'adaptive', resolution, generateAudio: true, watermark: false,
      referenceImageUrls: [], referenceVideoUrls: ['https://media.example/source.mp4'], pollIntervalMs: 1, timeoutMs: 5000 });
    expect(result.taskId).toBe('flash-task');
    expect(result.buffer).toEqual(mp4Fixture());
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({ model: wireModel, resolution, omni_reference_task_type: 'edit', duration: -1, ratio: 'adaptive',
      content: expect.arrayContaining([expect.objectContaining({ type: 'video_url', role: 'reference_video' })]) });
  });
});

it('dispatches the configured Seedance 2.6 profile with all references and local edit defaults', async () => {
  const model = 'doubao-seedance-2-6-261215';
  mocks.profiles = [{ id: 'own-video', provider: 'doubao', model, apiKey: 'fixture', label: 'Mine', createdAt: 1 }];
  const images = Array.from({ length: 30 }, (_, index) => 'https://images.example/' + index + '.png');
  const videos = Array.from({ length: 10 }, (_, index) => 'https://video.example/' + index + '.mp4');
  const posts: any[] = [];
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') {
      posts.push(JSON.parse(String(init.body)));
      return Response.json({ id: 'configured-task' });
    }
    if (url.includes('/contents/generations/tasks/')) {
      return Response.json({ status: 'succeeded', content: { video_url: 'https://media.example/result.mp4' } });
    }
    throw new Error('Unexpected fixture request');
  });
  vi.stubGlobal('fetch', fetch);
  const outputAbsPath = path.join(tmpDir, 'selected.mp4');
  const result = await generateVideo({
    profileId: 'own-video', prompt: 'Edit the video', outputAbsPath, resolution: '4k',
    operation: 'edit', referenceImageUrls: images, referenceVideoUrls: videos, pollIntervalMs: 1,
  });
  expect(result).toMatchObject({ ok: true });
  expect(posts).toHaveLength(1);
  expect(posts[0]).toMatchObject({ model, resolution: '4k', duration: -1, ratio: 'adaptive', omni_reference_task_type: 'edit' });
  expect(posts[0].content.filter((part: any) => part.role === 'reference_image').map((part: any) => part.image_url.url)).toEqual(images);
  expect(posts[0].content.filter((part: any) => part.role === 'reference_video').map((part: any) => part.video_url.url)).toEqual(videos);
  expect(fs.readFileSync(outputAbsPath)).toEqual(mp4Fixture());
});

describe('native Wan video request lifecycle', () => {
  it.each(['cn-beijing', 'ap-southeast-1'])('polls the accepted Wan job with query headers in %s', async region => {
    const base = `https://workspace123.${region}.maas.aliyuncs.com/api/v1`;
    const videoUrl = 'https://video.example/wan.mp4';
    mocks.profiles = [
      { id: 'wan', label: 'Wan', provider: 'aliyun', model: 'wan3.0-video', apiKey: 'fixture-key',
        region, workspaceId: 'workspace123', createdAt: 1 },
    ];
    const input = path.join(tmpDir, 'wan-fixture.mp4');
    const { ffmpeg, ffprobe } = bundledFfmpegPaths();
    const media = spawnSync(ffmpeg!, ['-nostdin', '-v', 'error',
      '-f', 'lavfi', '-i', 'color=c=teal:s=1280x720:r=8:d=1', '-c:v', 'libx264',
      '-threads', '2', '-pix_fmt', 'yuv420p', input], { encoding: 'utf8', timeout: 30_000 });
    expect(media.stderr).toBe('');
    expect(media.status).toBe(0);
    const clip = fs.readFileSync(input);
    mocks.downloadBinaryWithProxyPolicy.mockImplementation(async (url, options) => {
      expect(url).toBe(videoUrl);
      expect(new Headers(options?.headers).has('authorization')).toBe(false);
      options?.validate?.(clip);
      return { body: clip, finalUrl: videoUrl };
    });
    let queries = 0;
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      if (url === base + '/services/aigc/video-generation/video-synthesis' && init?.method === 'POST') {
        expect(headers.get('authorization')).toBe('Bearer fixture-key');
        expect(headers.get('x-dashscope-async')).toBe('enable');
        expect(headers.get('content-type')).toBe('application/json');
        expect(JSON.parse(String(init.body))).toMatchObject({ model: 'wan3.0-video' });
        return Response.json({ output: { task_id: 'wan-job' } });
      }
      if (url === base + '/tasks/wan-job' && init?.method === 'GET') {
        if (headers.has('x-dashscope-async') || headers.has('content-type')
          || headers.get('authorization') !== 'Bearer fixture-key') {
          return Response.json({ code: 'InvalidHeader' }, { status: 400 });
        }
        if (++queries === 1) return Response.json({ output: { task_status: 'RUNNING' } });
        return Response.json({ output: { task_status: 'SUCCEEDED', video_url: videoUrl } });
      }
      throw new Error(`unexpected fixture request: ${url}`);
    });
    vi.stubGlobal('fetch', fetch);
    const output = path.join(tmpDir, 'wan-output.mp4');
    const result = await generateVideo({ prompt: 'A quiet landscape', outputAbsPath: output,
      resolution: '720p', pollIntervalMs: 1, timeoutMs: 5000 });
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true, provider: 'aliyun', taskId: 'wan-job' });
    expect(fetch.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
    expect(queries).toBe(2);
    const probe = spawnSync(ffprobe!, ['-v', 'error', '-select_streams', 'v:0',
      '-show_entries', 'stream=width,height', '-of', 'json', output], { encoding: 'utf8', timeout: 30_000 });
    expect(probe.stderr).toBe('');
    expect(probe.status).toBe(0);
    expect(JSON.parse(probe.stdout).streams).toEqual([{ width: 1280, height: 720 }]);
  });
});

describe('video_gen › Orkas public API', () => {
  it('creates, downloads, and saves a public API video without sending a model', async () => {
    const fetchStub = vi.fn(async () => new Response(JSON.stringify({
      id: 'video_public_test',
      status: 'succeeded',
      url: 'https://cdn.example.test/video.mp4',
      duration: 5,
      ratio: '16:9',
      resolution: '720p',
    }), { status: 202 }));
    vi.stubGlobal('fetch', fetchStub);
    const requestedPath = path.join(tmpDir, 'result.mov');

    const result = await generateVideo({
      prompt: 'a paper boat crosses a pond',
      outputAbsPath: requestedPath,
      quality: 'economy',
      generateAudio: false,
      usageContext: { conversationId: 'conv_123', turnId: 'turn-456' },
    });

    expect(result).toMatchObject({
      ok: true,
      path: path.join(tmpDir, 'result.mp4'),
      provider: 'orkas-api',
      model: 'orkas-video',
      taskId: 'video_public_test',
    });
    expect(fs.readFileSync(path.join(tmpDir, 'result.mp4'))).toEqual(mp4Fixture());
    expect(fetchStub).toHaveBeenCalledTimes(1);
    expect(fetchStub).toHaveBeenCalledWith(
      'https://orkas.ai/v1/videos',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          'X-Orkas-Conversation-Id': 'conv_123',
          'X-Orkas-Turn-Id': 'turn-456',
        }),
      }),
    );
    const body = JSON.parse(String(fetchStub.mock.calls[0]?.[1]?.body));
    expect(body).toMatchObject({
      prompt: 'a paper boat crosses a pond',
      quality: 'balanced',
      generate_audio: false,
    });
    expect(body).not.toHaveProperty('model');
    expect(mocks.registerGeneratedMediaUrl).toHaveBeenCalledWith(
      path.join(tmpDir, 'result.mp4'),
      'https://cdn.example.test/video.mp4',
    );
  });

  it('fails before dispatch when edit mode has no reference video', async () => {
    const fetchStub = vi.fn();
    vi.stubGlobal('fetch', fetchStub);

    await expect(generateVideo({
      prompt: 'change the ending',
      outputAbsPath: path.join(tmpDir, 'edit.mp4'),
      operation: 'edit',
    })).resolves.toMatchObject({
      ok: false,
      errorCode: 'BAD_INPUT',
      message: expect.stringContaining('requires at least one reference video'),
    });
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it('returns NO_CAPABLE_MODEL when no Orkas public video profile exists', async () => {
    mocks.profiles = [];
    await expect(generateVideo({
      prompt: 'a quiet landscape',
      outputAbsPath: path.join(tmpDir, 'missing.mp4'),
    })).resolves.toMatchObject({ ok: false, errorCode: 'NO_CAPABLE_MODEL' });
  });

  it('rejects non-MP4 downloads', () => {
    expect(() => validateDownloadedVideo(Buffer.from('not a video'))).toThrow(/invalid or unsupported MP4/);
  });
});

describe('video request body lifetime', () => {
  it.each(['cancel', 'deadline'] as const)('keeps %s active after create response headers arrive', async (mode) => {
    vi.useFakeTimers();
    const controller = new AbortController();
    let bodyRead!: () => void;
    const reading = new Promise<void>((resolve) => { bodyRead = resolve; });
    const fetchStub = vi.fn(async (_url, init) => ({
      ok: true,
      status: 202,
      text: () => new Promise<string>((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
        bodyRead();
      }),
    }));
    vi.stubGlobal('fetch', fetchStub);
    try {
      const pending = generateVideo({ prompt: 'test', outputAbsPath: path.join(tmpDir, 'pending.mp4'), signal: controller.signal });
      await reading;
      if (mode === 'cancel') controller.abort();
      else await vi.advanceTimersByTimeAsync(60_001);
      expect(await pending).toMatchObject({ ok: false, message: expect.stringMatching(mode === 'cancel' ? /abort/i : /timed out/i) });
      expect(fetchStub).toHaveBeenCalledTimes(1);
      expect(mocks.downloadBinaryWithProxyPolicy).not.toHaveBeenCalled();
      expect(fs.existsSync(path.join(tmpDir, 'pending.mp4'))).toBe(false);
    } finally { vi.useRealTimers(); }
  });
});


describe('video_gen expired provider tasks', () => {
  const adapterRequest = {
    model: 'doubao-seedance-2-0-260128', prompt: 'x', referenceImageUrls: [], referenceVideoUrls: [],
    operation: 'generate', ratio: '16:9', duration: 5, resolution: '720p', generateAudio: false,
    watermark: false, pollIntervalMs: 1, timeoutMs: 600_000,
  } as any;
  it('stops the user-key Doubao tracker on the first expired status', async () => {
    let polls = 0;
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'POST') return new Response(JSON.stringify({ id: 'expired-task', status: 'queued' }));
      polls += 1;
      return new Response(JSON.stringify({ status: polls < 3 ? 'expired' : 'failed' }));
    }));
    const { callDoubaoVideo } = await import('../../../src/main/features/video_gen');
    await expect(callDoubaoVideo({ ...adapterRequest, apiKey: 'sk-user' })).rejects.toThrow(/expired-task expired/);
    expect(polls).toBe(1);
  });
  it.each(['created', 'polled'])('stops an expired public API task at the %s response without downloading or creating again', async stage => {
    let polls = 0;
    const fetch = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'POST') return new Response(JSON.stringify({ id: 'expired-public-task', status: stage === 'created' ? 'expired' : 'queued' }));
      polls += 1;
      return new Response(JSON.stringify({ id: 'expired-public-task', status: polls < 3 ? 'expired' : 'failed', url: 'https://cdn.example.test/must-not-download.mp4' }));
    });
    vi.stubGlobal('fetch', fetch);
    const output = path.join(tmpDir, 'preserved.mp4');
    fs.writeFileSync(output, 'previous usable video');
    const result = await generateVideo({ prompt: 'A quiet landscape', outputAbsPath: output, pollIntervalMs: 1 });
    expect(result).toMatchObject({ ok: false, errorCode: 'PROVIDER_API_ERROR' });
    expect(result.message).toContain('expired-public-task expired');
    expect(polls).toBe(stage === 'created' ? 0 : 1);
    expect(fetch.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
    expect(mocks.downloadBinaryWithProxyPolicy).not.toHaveBeenCalled();
    expect(mocks.registerGeneratedMediaUrl).not.toHaveBeenCalled();
    expect(fs.readFileSync(output, 'utf8')).toBe('previous usable video');
  });
});

describe('video_gen › transient status failures on an accepted task', () => {
  // The accepted task keeps running whether or not this client is watching. One failed status read must not abandon it, and a
  // new creation request would pay twice. Rejections stay immediate: repeating them
  // cannot help, and they must not wait out a retry budget.
  const VIDEO_URL = 'https://video.example/accepted.mp4';
  const request = (extra: Record<string, unknown> = {}) => ({
    model: 'doubao-seedance-2-0-260128', prompt: 'x', referenceImageUrls: [], referenceVideoUrls: [],
    operation: 'generate', ratio: '16:9', duration: 5, resolution: '720p', generateAudio: true,
    watermark: false, pollIntervalMs: 1, timeoutMs: 600_000, apiKey: 'fixture-key', ...extra,
  }) as any;
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const adapters = {
    doubao: {
      call: 'callDoubaoVideo',
      create: () => json({ id: 'accepted-task', status: 'queued' }),
      processing: () => json({ status: 'running' }),
      done: () => json({ status: 'succeeded', content: { video_url: VIDEO_URL } }),
    },
    kling: {
      call: 'callKlingVideo',
      create: () => json({ code: 0, data: { id: 'accepted-task' } }),
      processing: () => json({ code: 0, data: [{ id: 'accepted-task', status: 'processing' }] }),
      done: () => json({ code: 0, data: [{ id: 'accepted-task', status: 'succeeded', outputs: [{ type: 'video', url: VIDEO_URL }] }] }),
    },
  } as const;
  const names = Object.keys(adapters) as Array<keyof typeof adapters>;
  type Step = () => Response;
  const upstream = (status: number, body = 'SYNTHETIC_UPSTREAM_BODY'): Step => () => new Response(body, { status });
  const thrown = (message: string, Type: new (m: string) => Error = Error): Step => () => { throw new Type(message); };

  /** Replays one scripted answer per status read; the last answer repeats. */
  function stub(name: keyof typeof adapters, steps: Step[]) {
    const counts = { creates: 0, polls: 0 };
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === VIDEO_URL) return new Response(new Uint8Array(mp4Fixture()));
      if (init?.method === 'POST') { counts.creates += 1; return adapters[name].create(); }
      const step = steps[Math.min(counts.polls, steps.length - 1)];
      counts.polls += 1;
      return step();
    }));
    return counts;
  }
  const run = async (name: keyof typeof adapters, extra?: Record<string, unknown>) => {
    const m: any = await import('../../../src/main/features/video_gen');
    return m[adapters[name].call](request(extra));
  };

  it.each(names)('%s: delivers after server errors, rate limits and dropped connections', async name => {
    const counts = stub(name, [upstream(503), thrown('fetch failed', TypeError), upstream(429), thrown('read ECONNRESET'), adapters[name].done]);
    const result = await run(name);
    expect(result).toMatchObject({ taskId: 'accepted-task', videoUrl: VIDEO_URL });
    expect(Buffer.compare(result.buffer, mp4Fixture())).toBe(0);
    expect(counts).toEqual({ creates: 1, polls: 5 });
  });

  it.each(names)('%s: a successful read restarts the failure budget', async name => {
    const four = [upstream(503), upstream(502), upstream(500), upstream(504)];
    const counts = stub(name, [...four, adapters[name].processing, ...four, adapters[name].done]);
    expect(await run(name)).toMatchObject({ taskId: 'accepted-task' });
    expect(counts).toEqual({ creates: 1, polls: 10 });
  });

  it.each(names)('%s: stops at the fifth consecutive failure on the same task', async name => {
    const counts = stub(name, [upstream(503)]);
    await expect(run(name)).rejects.toThrow();
    expect(counts).toEqual({ creates: 1, polls: 5 });
  });

  it.each(names.flatMap(name => [401, 403, 404, 400].map(status => [name, status] as const)))(
    '%s: HTTP %i ends tracking on the first read', async (name, status) => {
      const counts = stub(name, [upstream(status)]);
      await expect(run(name)).rejects.toThrow();
      expect(counts).toEqual({ creates: 1, polls: 1 });
    });

  it.each(names.flatMap(name => [401, 404].map(status => [name, status] as const)))(
    '%s: HTTP %i stays a rejection when its body reads like a transient failure', async (name, status) => {
      const counts = stub(name, [upstream(status, '系统繁忙，请稍后重试 503 timed out ECONNRESET')]);
      await expect(run(name)).rejects.toThrow();
      expect(counts).toEqual({ creates: 1, polls: 1 });
    });

  it('kling: a native business rejection stays terminal', async () => {
    const counts = stub('kling', [() => json({ code: 1102, message: 'SYNTHETIC_UPSTREAM_BODY' })]);
    await expect(run('kling')).rejects.toMatchObject({ taskId: 'accepted-task' });
    expect(counts).toEqual({ creates: 1, polls: 1 });
  });

  it.each(names)('%s: cancelling during a failing read stops without another request', async name => {
    const controller = new AbortController();
    const counts = stub(name, [() => { controller.abort(); throw new TypeError('fetch failed'); }]);
    await expect(run(name, { signal: controller.signal })).rejects.toThrow();
    expect(counts).toEqual({ creates: 1, polls: 1 });
  });

  it.each(['doubao'] as const)('%s: the stop reason names what actually failed', async name => {
    stub(name, [upstream(503)]);
    const persistent: Error = await run(name).catch((err: Error) => err);
    expect(persistent.message).toMatch(/persistently interrupted/i);
    expect(persistent.message).toContain('accepted-task');
    expect(persistent.message).not.toContain('timed out');

    stub(name, [upstream(503), upstream(503), upstream(503), upstream(503), thrown('query timed out after 20s')]);
    const mixed: Error = await run(name).catch((err: Error) => err);
    expect(mixed.message).not.toMatch(/connection timed out/i);

    stub(name, [thrown('query timed out after 20s')]);
    const timedOut: Error = await run(name).catch((err: Error) => err);
    expect(timedOut.message).toMatch(/the connection timed out 5 times in a row/);
  });

  it.each(names)('%s: retry progress is truthful and carries no upstream body', async name => {
    const events: Array<{ phase: string; message: string; data?: unknown }> = [];
    stub(name, [upstream(503), thrown('query timed out after 20s'), adapters[name].done]);
    await run(name, { onProgress: (event: any) => events.push(event) });
    const retries = events.filter(event => /retry/i.test(event.message));
    expect(retries).toHaveLength(2);
    expect(retries[0].message).not.toMatch(/timed out/i);
    expect(retries[1].phase).toBe('poll_timeout');
    expect(retries[1].message).toMatch(/timed out/i);
    expect(JSON.stringify(events)).not.toContain('SYNTHETIC_UPSTREAM_BODY');
  });

});

describe('video_gen › classifyVideoGenError (transient vs bad-input)', () => {
  it('classifies a transient backend "系统繁忙" / 5xx / rate-limit / dropped connection as a retryable provider error', async () => {
    const { classifyVideoGenError } = await import('../../../src/main/features/video_gen');
    for (const msg of [
      '系统繁忙，请稍后重试',          // the reported generate_video failure (log)
      '系统繁忙，请稍后再试',          // the live-probe variant
      'DouBao video create API 503: upstream down',
      'account:/account/me http 503',
      'HTTP 502 Bad Gateway',
      'Too Many Requests',
      'service unavailable',
      'temporarily unavailable',
      'fetch failed',
      'ECONNRESET',
      'EAI_AGAIN getaddrinfo',
      // Chromium's own messages on the system-proxy route.
      'net::ERR_CONNECTION_RESET',
      'net::ERR_CONNECTION_CLOSED',
      'net::ERR_PROXY_CONNECTION_FAILED',
      'net::ERR_TUNNEL_CONNECTION_FAILED',
      'net::ERR_NAME_NOT_RESOLVED',
      'net::ERR_INTERNET_DISCONNECTED',
      'net::ERR_NETWORK_CHANGED',
    ]) {
      expect(classifyVideoGenError(msg), msg).toBe('PROVIDER_API_ERROR');
    }
  });

  it('classifies a timeout as TIMEOUT', async () => {
    const { classifyVideoGenError } = await import('../../../src/main/features/video_gen');
    for (const msg of ['Orkas · Video request timed out', 'request timeout after 60s', 'socket timed out',
      'net::ERR_TIMED_OUT', 'net::ERR_CONNECTION_TIMED_OUT']) {
      expect(classifyVideoGenError(msg), msg).toBe('TIMEOUT');
    }
  });

  it('keeps genuine bad input as BAD_INPUT (look-alikes that must NOT read as a transient server error)', async () => {
    const { classifyVideoGenError } = await import('../../../src/main/features/video_gen');
    for (const msg of [
      'ENOENT: no such file or directory, open /tmp/ref.png',
      'unsupported image format',
      'prompt is required',
      'outputAbsPath is required',
      'reference image not found',
      'operation aborted',
      '',
      // Look-alikes of Chromium's net errors: names, and Node's programming errors.
      'unsupported reference image type: net_err_connection.png',
      'internet::ERR_CONNECTION_RESET',
      'reference net::err.png is empty',
      'ERR_INVALID_ARG_TYPE: path must be a string',
    ]) {
      expect(classifyVideoGenError(msg), msg).toBe('BAD_INPUT');
    }
  });
});


describe('public reference upload transport boundary', () => {
  it('keeps a Chromium reference upload failure retryable and undispatched', async () => {
    mocks.profiles = [{ id: 'direct', provider: 'doubao', model: 'doubao-seedance-2-0-260128', apiKey: 'fixture', label: 'Direct', createdAt: 1 }];
    const references = await import('../../../src/main/features/generation_reference_assets');
    vi.mocked(references.prepareReferenceUrls).mockRejectedValueOnce(new Error('net::ERR_CONNECTION_RESET'));
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const result = await generateVideo({ prompt: 'extend', outputAbsPath: path.join(tmpDir, 'reference.mp4'), referenceVideoPaths: [path.join(tmpDir, 'input.mp4')] });
    expect(result).toMatchObject({ ok: false, errorCode: 'PROVIDER_API_ERROR', dispatched: false });
    expect(fetch).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(tmpDir, 'reference.mp4'))).toBe(false);
  });
});

describe('public Orkas API poll timeout budget', () => {
  it('preserves the existing five-timeout bound without creating another task', async () => {
    vi.useFakeTimers();
    let creations = 0, reads = 0;
    vi.stubGlobal('fetch', vi.fn(async (_url, init) => {
      if (init?.method === 'POST') { creations++; return new Response(JSON.stringify({ id: 'public-accepted', status: 'processing' })); }
      reads++; throw new Error('fixture status timed out');
    }));
    try {
      const pending = generateVideo({ prompt: 'fixture', outputAbsPath: path.join(tmpDir, 'timed-out.mp4'), pollIntervalMs: 1, timeoutMs: 600000 });
      await vi.advanceTimersByTimeAsync(6000);
      expect(await pending).toMatchObject({ ok: false, errorCode: 'TIMEOUT', message: expect.stringContaining('fixture status timed out') });
      expect({ creations, reads }).toEqual({ creations: 1, reads: 5 });
      expect(mocks.downloadBinaryWithProxyPolicy).not.toHaveBeenCalled();
      expect(fs.existsSync(path.join(tmpDir, 'timed-out.mp4'))).toBe(false);
    } finally { vi.useRealTimers(); }
  });
});

describe('video_gen public provider rejection reason', () => {
  const output = path.join(os.tmpdir(), 'uncreated-video-rejection.mp4');
  it('reports a user-key Doubao input rejection by its code and never its prose', async () => {
    mocks.profiles = [{ id: 'primary', provider: 'doubao', model: 'doubao-seedance-2-0-260128', apiKey: 'fixture-key', label: 'Fixture', createdAt: 1 }];
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      error: { code: 'InputImageSensitiveContentDetected.PrivacyInformation', message: 'private-generation-prompt' },
    }), { status: 400 })));
    const { generateVideo } = await import('../../../src/main/features/video_gen');
    const result = await generateVideo({ prompt: 'A quiet landscape', outputAbsPath: output });
    expect(result).toMatchObject({ ok: false, errorCode: 'BAD_INPUT' });
    expect(JSON.stringify(result)).toContain('InputImageSensitiveContentDetected.PrivacyInformation');
    expect(JSON.stringify(result)).not.toContain('private-generation-prompt');
  });

  it.each([
    [{ error: { code: 'AuthenticationError', message: 'private-generation-prompt' } }, 401, 'AuthenticationError'],
    [{ error: { code: 'private-generation-prompt and more words' } }, 400, null],
    [{ error: { code: 1613 } }, 400, null],
    ['private-generation-prompt', 400, null],
  ])('does not treat a user-key response as an input rejection: %j', async (body, status, code) => {
    mocks.profiles = [{ id: 'primary', provider: 'doubao', model: 'doubao-seedance-2-0-260128', apiKey: 'fixture-key', label: 'Fixture', createdAt: 1 }];
    vi.stubGlobal('fetch', vi.fn(async () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status })));
    const { generateVideo } = await import('../../../src/main/features/video_gen');
    const result = await generateVideo({ prompt: 'A quiet landscape', outputAbsPath: output });
    expect(result).toMatchObject({ ok: false, errorCode: 'PROVIDER_API_ERROR' });
    expect(JSON.stringify(result)).not.toContain('private-generation-prompt');
    if (code) expect(JSON.stringify(result)).toContain(code);
  });

  it('reports why a user-key Doubao task failed by its code', async () => {
    mocks.profiles = [{ id: 'primary', provider: 'doubao', model: 'doubao-seedance-2-0-260128', apiKey: 'fixture-key', label: 'Fixture', createdAt: 1 }];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => (init?.method === 'POST'
      ? new Response(JSON.stringify({ id: 'byok-task' }))
      : new Response(JSON.stringify({ status: 'failed', error: { code: 'OutputVideoSensitiveContentDetected', message: 'private-generation-prompt' } })))));
    const { generateVideo } = await import('../../../src/main/features/video_gen');
    const result = await generateVideo({ prompt: 'A quiet landscape', outputAbsPath: output, pollIntervalMs: 1 });
    expect(result).toMatchObject({ ok: false, errorCode: 'PROVIDER_API_ERROR', postDispatch: true, taskId: 'byok-task' });
    expect(JSON.stringify(result)).toContain('OutputVideoSensitiveContentDetected');
    expect(JSON.stringify(result)).not.toContain('private-generation-prompt');
  });
});

// A terminal task and a rejected create have different replay and billing facts.
describe('public video rejection recovery boundaries', () => {
  const primary = { id: 'primary', provider: 'doubao', model: 'doubao-seedance-2-0-260128', apiKey: 'fixture-key', label: 'Fixture', createdAt: 1 };
  it.each([
    ['InputImageSensitiveContentDetected.PrivacyInformation', 'BAD_INPUT'],
    ['UpstreamFailure', 'PROVIDER_API_ERROR'],
    ['InvalidParameter and private prose', 'PROVIDER_API_ERROR'],
    [null, 'PROVIDER_API_ERROR'],
  ])('preserves terminal failure and no replay for code %s', async (code, errorCode) => {
    mocks.profiles = [primary, { ...primary, id: 'fallback' }];
    const fetch = vi.fn(async (_url: unknown, init?: RequestInit) => new Response(JSON.stringify(init?.method === 'POST'
      ? { id: 'terminal-task' }
      : { status: 'failed', error: { code, message: 'private-provider-prose' } })));
    vi.stubGlobal('fetch', fetch);
    const result = await generateVideo({ prompt: 'A quiet landscape', outputAbsPath: path.join(tmpDir, 'failed.mp4'), pollIntervalMs: 1 });
    expect(result).toMatchObject({ ok: false, errorCode, postDispatch: true, taskId: 'terminal-task' });
    expect(fetch.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
    expect(mocks.downloadBinaryWithProxyPolicy).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(tmpDir, 'failed.mp4'))).toBe(false);
    expect(JSON.stringify([result, mocks.warn.mock.calls])).not.toContain('private-provider-prose');
    expect(JSON.stringify(result)).not.toMatch(/nothing was charged|no credits were charged/i);
    expect((result as {message: string}).message).toContain('video task');
  });
  it('uses the configured fallback only after an explicitly rejected creation', async () => {
    mocks.profiles = [primary, { ...primary, id: 'fallback' }];
    let creations = 0;
    const fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      if (init?.method === 'POST') return ++creations === 1
        ? new Response(JSON.stringify({error: {code: 'InvalidParameter', message: 'private-provider-prose'}}), {status: 400})
        : new Response(JSON.stringify({id: 'fallback-task'}));
      return new Response(JSON.stringify({status: 'succeeded', content: {video_url: 'https://cdn.example.test/video.mp4'}}));
    });
    vi.stubGlobal('fetch', fetch);
    const output = path.join(tmpDir, 'fallback.mp4');
    expect(await generateVideo({prompt: 'A quiet landscape', outputAbsPath: output, pollIntervalMs: 1}))
      .toMatchObject({ok: true, taskId: 'fallback-task'});
    expect(creations).toBe(2);
    expect(fs.readFileSync(output)).toEqual(mp4Fixture());
    expect(JSON.stringify(mocks.warn.mock.calls)).not.toContain('private-provider-prose');
  });
  it.each(['InvalidParameterLookalike', 'Prefix.InvalidImageURL', 'InputImageSensitiveContentDetected.PrivacyInformation.extra'])('keeps an unrecognized structured code a provider error: %s', async code => {
    mocks.profiles = [primary];
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({error: {code}}), {status: 400})));
    expect(await generateVideo({prompt: 'A quiet landscape', outputAbsPath: path.join(tmpDir, 'unknown.mp4')}))
      .toMatchObject({ok: false, errorCode: 'PROVIDER_API_ERROR'});
  });
});

// Shared concurrency cases from video_generation_spend, adapted to configured user keys.
describe('configured videos share four admission slots', () => {
  it.each([false, true])('bounds a five-shot batch and cancels a waiting shot without sending it (cancel=%s)', async cancel => {
    let open = 0, peak = 0, creates = 0;
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    vi.stubGlobal('fetch', vi.fn(async () => {
      const id = ++creates;
      open++; peak = Math.max(peak, open);
      try { await held; } finally { open--; }
      return new Response(JSON.stringify({ id: `batch-${id}`, status: 'succeeded', url: 'https://cdn.example.test/video.mp4' }), { status: 202 });
    }));
    const run = (name: string, signal?: AbortSignal) => generateVideo({ prompt: name, outputAbsPath: path.join(tmpDir, `${name}.mp4`), ...(signal ? { signal } : {}) });
    const runs = ['a', 'b', 'c', 'd'].map(name => run(name));
    let last: Promise<Awaited<ReturnType<typeof generateVideo>>> | undefined;
    try {
      await vi.waitFor(() => expect(open).toBe(4));
      const stop = new AbortController(); last = run('e', stop.signal);
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(creates).toBe(4);
      if (cancel) {
        stop.abort();
        expect(await last).toMatchObject({ ok: false, dispatched: false });
        expect(fs.existsSync(path.join(tmpDir, 'e.mp4'))).toBe(false);
      }
    } finally {
      release();
      const outcomes = await Promise.all([...runs, ...(last ? [last] : [])]);
      expect(outcomes.filter(result => result.ok)).toHaveLength(cancel ? 4 : 5);
    }
    expect(peak).toBe(4); expect(creates).toBe(cancel ? 4 : 5);
    expect(fs.readdirSync(tmpDir).sort()).toEqual((cancel ? ['a','b','c','d'] : ['a','b','c','d','e']).map(name => `${name}.mp4`));
  });
});
