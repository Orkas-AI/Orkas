/** Local Blender asset search and import through the real desktop tool with an isolated mock transport. */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { VideoStudioToolOpts } from '../../../../src/main/model/core-agent/video-studio-tool';

// The request carries the app's ordinary client headers, which read the (dev) app identity.
vi.mock('electron', () => ({ app: { isPackaged: false, getAppPath: () => '', getVersion: () => '0.0.0-test' } }));

const net = vi.hoisted(() => ({
  fetch: vi.fn(() => { throw new Error('Unexpected network call'); }),
  files: new Map<string, Buffer>(),
  downloads: [] as string[],
  downloadHeaders: [] as Array<Record<string, string> | undefined>,
  /** Hosts that accept these requests and never answer. */
  stalled: new Set<string>(),
}));


vi.mock('../../../../src/main/util/proxy-dispatcher', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/main/util/proxy-dispatcher')>();
  return {
    ...actual,
    downloadBinaryWithProxyPolicy: vi.fn(async (url: string, options: { maxBytes?: number; headers?: Record<string, string>; validate?: (b: Buffer) => void; signal?: AbortSignal }) => {
      net.downloads.push(url);
      net.downloadHeaders.push(options.headers);
      if (net.stalled.has(url)) {
        return await new Promise<never>((_resolve, reject) => {
          options.signal?.addEventListener('abort', () => reject(options.signal!.reason), { once: true });
        });
      }
      const body = net.files.get(url);
      if (!body) throw new Error('fixture: no such file');
      if (options.maxBytes && body.length > options.maxBytes) throw new Error('fixture: too large');
      options.validate?.(body);
      return { status: 200, body };
    }),
  };
});

const UID = 'stock-tool';
let root: string;
let workspace: string;
let previous: Record<string, string | undefined>;

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-stock-tool-'));
  previous = { ORKAS_WORKSPACE_ROOT: process.env.ORKAS_WORKSPACE_ROOT };
  process.env.ORKAS_WORKSPACE_ROOT = root;
  vi.resetModules();
  net.fetch.mockClear();
  net.files = new Map();
  net.downloads = [];
  net.downloadHeaders = [];
  net.stalled = new Set();
  vi.stubGlobal('fetch', net.fetch);
  (await import('../../../../src/main/features/users')).activateUser(UID);
  workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  (await import('../../../../src/main/features/user_workspace')).setWorkspacePath(UID, workspace);
});

afterEach(() => {
  vi.unstubAllGlobals();
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(root, { recursive: true, force: true });
});

async function makeTool(callbacks: Pick<VideoStudioToolOpts, 'onFileWritten' | 'onOutputsPublished'> = {}) {
  const { createVideoTimelineTool } = await import('../../../../src/main/model/core-agent/video-timeline-tool');
  return createVideoTimelineTool({ userId: UID, cid: 'stock-chat', turnId: 'turn-1', ...callbacks } as any, { name: 'video_studio', execute: vi.fn() } as any);
}
const ctx = () => ({ workingDir: workspace, state: {} } as any);
const body = (result: any) => JSON.parse(result.content);
async function png(color = '#3a7'): Promise<Buffer> {
  const { encodeImage } = await import('../../../../src/main/util/sharp-runtime');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="36"><rect width="64" height="36" fill="${color}"/></svg>`;
  return (await encodeImage(Buffer.from(svg), { format: 'png' })).data;
}

describe('Poly Haven skies and textures', () => {
  it.each(['stock.search', 'stock.import'])('requires a production before %s and makes no request otherwise', async op => {
    const tool = await makeTool();
    const input = op === 'stock.search' ? { query: 'sky', kind: 'hdri' } : { ids: ['polyhaven-hdri-sky'] };
    expect(body(await tool.execute({ op, ...input }, ctx()))).toMatchObject({
      ok: false, errorCode: 'E_PRODUCTION_DIR',
    });
    expect(net.downloads).toEqual([]);
  });

  it('rejects hosted stock kinds and result IDs without a request', async () => {
    const tool = await makeTool();
    expect(body(await tool.execute({
      op: 'stock.search', production_dir: 'ad', query: 'clip', kind: 'video',
    }, ctx()))).toMatchObject({ ok: false, errorCode: 'E_STOCK_INPUT' });
    expect(body(await tool.execute({
      op: 'stock.import', production_dir: 'ad', ids: ['pixabay-video-1'],
    }, ctx()))).toMatchObject({ ok: false, errorCode: 'E_STOCK_INPUT' });
    expect(net.downloads).toEqual([]);
    expect(net.fetch).not.toHaveBeenCalled();
  });

  const API = 'https://api.polyhaven.com';
  const DL = 'https://dl.polyhaven.org/file/ph-assets';
  const md5 = (bytes: Buffer) => createHash('md5').update(bytes).digest('hex');
  const hdr = (tag: string) => Buffer.concat([Buffer.from(`#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y 1 +X 1\n`), Buffer.from(tag)]);
  const jpg = (tag: string) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(tag)]);
  const listed = (url: string, bytes: Buffer, extra: Record<string, unknown> = {}) => {
    net.files.set(url, bytes);
    return { url, md5: md5(bytes), size: bytes.length, ...extra };
  };
  const put = (url: string, payload: unknown) => net.files.set(url, Buffer.from(JSON.stringify(payload)));

  async function skies() {
    put(`${API}/assets?t=hdris`, {
      kloofendal_48d_partly_cloudy_puresky: {
        name: 'Kloofendal 48d Partly Cloudy (Pure Sky)', categories: ['outdoor', 'skies', 'partly cloudy'], tags: ['pure skies'],
        description: 'Midday partly-cloudy pure sky with bright sun', download_count: 900_000,
        thumbnail_url: 'https://cdn.polyhaven.com/asset_img/thumbs/kloofendal.png?width=256',
      },
      // Matches every word, but less often downloaded; its thumbnail is off Poly Haven's CDN.
      glasshouse_sunset: {
        name: 'Glasshouse Sunset', categories: ['partly cloudy'], tags: ['pastel sky'], download_count: 2_000,
        thumbnail_url: 'https://evil.example.com/glasshouse.png',
      },
      studio_small_09: { name: 'Studio Small 09', categories: ['studio', 'indoor'], tags: ['softbox'], download_count: 500_000 },
      'Not A Slug': { name: 'Partly cloudy sky', categories: ['skies'] },
    });
    net.files.set('https://cdn.polyhaven.com/asset_img/thumbs/kloofendal.png?width=256', await png('#68a'));
  }

  function woodFloor(extra: Record<string, unknown> = {}) {
    put(`${API}/assets?t=textures`, {
      wood_floor: {
        name: 'Wood Floor', categories: ['wood', 'floor'], tags: ['planks', 'oak'], dimensions: [1700, 1700], download_count: 10,
        thumbnail_url: 'https://cdn.polyhaven.com/asset_img/thumbs/wood_floor.png?width=256',
      },
    });
    put(`${API}/files/wood_floor`, {
      Diffuse: { '1k': { jpg: listed(`${DL}/Textures/jpg/1k/wood_floor/wood_floor_diff_1k.jpg`, jpg('diff1')) },
        '2k': { jpg: listed(`${DL}/Textures/jpg/2k/wood_floor/wood_floor_diff_2k.jpg`, jpg('diff2')) } },
      Rough: { '2k': { jpg: listed(`${DL}/Textures/jpg/2k/wood_floor/wood_floor_rough_2k.jpg`, jpg('rough2')) } },
      Displacement: { '2k': { png: listed(`${DL}/Textures/png/2k/wood_floor/wood_floor_disp_2k.png`, jpg('disp2')) } },
      nor_gl: { '2k': { jpg: listed(`${DL}/Textures/jpg/2k/wood_floor/wood_floor_nor_gl_2k.jpg`, jpg('nor2')) } },
      AO: { '2k': { jpg: listed(`${DL}/Textures/jpg/2k/wood_floor/wood_floor_ao_2k.jpg`, jpg('ao2')) } },
      ...extra,
    });
  }

  async function searchedHaven(kind: 'hdri' | 'texture', query: string) {
    const tool = await makeTool();
    const result = await tool.execute({ op: 'stock.search', production_dir: 'ad', query, kind }, ctx());
    net.downloads = [];
    net.downloadHeaders = [];
    return { tool, result };
  }

  it('searches the public list on this computer, best match first, with a labelled sheet and no account', async () => {
    await skies();
    const { tool, result } = await searchedHaven('hdri', 'partly cloudy skies');
    expect(result.isError).toBeFalsy();
    expect(body(result)).toMatchObject({
      ok: true, op: 'stock.search',
      results: [
        { id: 'polyhaven-hdri-kloofendal_48d_partly_cloudy_puresky', kind: 'hdri', name: 'Kloofendal 48d Partly Cloudy (Pure Sky)', source: 'Poly Haven', license: 'CC0' },
        { id: 'polyhaven-hdri-glasshouse_sunset', kind: 'hdri', source: 'Poly Haven', license: 'CC0' },
      ],
      visual_evidence: { attached: true, role: 'stock_previews' },
    });
    expect(body(result).results).toHaveLength(2);
    expect(result.images).toHaveLength(1);
    expect(result.content).not.toContain('polyhaven.com/asset_img');
    // Only Poly Haven was asked: no Orkas server call, and an app name, not the user, in each request.
    expect(net.fetch).not.toHaveBeenCalled();
    // The list is fetched once for both searches.
    const again = await tool.execute({ op: 'stock.search', production_dir: 'ad', query: 'studio', kind: 'hdri' }, ctx());
    expect(body(again).results.map((row: any) => row.id)).toEqual(['polyhaven-hdri-studio_small_09']);
    expect(net.downloads).toEqual([]);
    const nothing = await tool.execute({ op: 'stock.search', production_dir: 'ad', query: 'volcano', kind: 'hdri' }, ctx());
    expect(body(nothing)).toMatchObject({ ok: true, results: [], message: expect.stringContaining('Nothing matched') });
  });

  it('sends the app name as the User-Agent and nothing about the user', async () => {
    await skies();
    const tool = await makeTool();
    await tool.execute({ op: 'stock.search', production_dir: 'ad', query: 'cloudy', kind: 'hdri' }, ctx());
    // The list and a preview.
    expect(net.downloadHeaders).toHaveLength(2);
    for (const headers of net.downloadHeaders) expect(headers).toEqual({ 'User-Agent': 'OrkasVideoStudio/1.0 (https://orkas.ai/)' });
  });

  it('imports a sky at the size asked, or the largest below it, for a scene script and not the timeline', async () => {
    await skies();
    const sky = listed(`${DL}/HDRIs/hdr/2k/kloofendal_48d_partly_cloudy_puresky_2k.hdr`, hdr('2k'));
    put(`${API}/files/kloofendal_48d_partly_cloudy_puresky`, {
      hdri: { '1k': { hdr: listed(`${DL}/HDRIs/hdr/1k/kloofendal_48d_partly_cloudy_puresky_1k.hdr`, hdr('1k')) }, '2k': { hdr: sky, exr: listed(`${DL}/HDRIs/exr/2k/k_2k.exr`, hdr('exr')) } },
    });
    const written = vi.fn();
    const tool = await makeTool({ onFileWritten: written });
    await tool.execute({ op: 'stock.search', production_dir: 'ad', query: 'cloudy sky', kind: 'hdri' }, ctx());
    net.downloads = [];
    // 4k is the default for a sky; this one goes up to 2k.
    const result = await tool.execute({ op: 'stock.import', production_dir: 'ad', ids: ['polyhaven-hdri-kloofendal_48d_partly_cloudy_puresky'] }, ctx());
    const folder = 'media/polyhaven/kloofendal_48d_partly_cloudy_puresky';
    expect(body(result)).toMatchObject({
      ok: true, op: 'stock.import',
      polyhaven: [{
        id: 'polyhaven-hdri-kloofendal_48d_partly_cloudy_puresky', kind: 'hdri', folder, resolution: '2k',
        files: [`${folder}/kloofendal_48d_partly_cloudy_puresky_2k.hdr`],
        use: `kit.sky("${folder}/kloofendal_48d_partly_cloudy_puresky_2k.hdr")`, source: 'Poly Haven', license: 'CC0',
      }],
    });
    expect(body(result).message).toContain('say the sky or texture comes from Poly Haven');
    expect(net.downloads).toEqual([`${API}/files/kloofendal_48d_partly_cloudy_puresky`, sky.url]);
    expect(fs.readFileSync(path.join(workspace, 'ad', folder, 'kloofendal_48d_partly_cloudy_puresky_2k.hdr'))).toEqual(hdr('2k'));
    expect(JSON.parse(fs.readFileSync(path.join(workspace, 'ad', folder, 'polyhaven.json'), 'utf8'))).toMatchObject({
      kind: 'hdri', resolution: '2k', maps: { sky: 'kloofendal_48d_partly_cloudy_puresky_2k.hdr' }, source: 'Poly Haven', license: 'CC0',
      page_url: 'https://polyhaven.com/a/kloofendal_48d_partly_cloudy_puresky',
    });
    expect(fs.existsSync(path.join(workspace, 'ad', 'assets.json'))).toBe(false);
    expect(written).toHaveBeenCalled();
    // An explicit 1k takes the 1k file; the same import again downloads only the listing.
    const small = await tool.execute({ op: 'stock.import', production_dir: 'ad', ids: ['polyhaven-hdri-kloofendal_48d_partly_cloudy_puresky'], resolution: '1k' }, ctx());
    expect(body(small).polyhaven[0].resolution).toBe('1k');
    net.downloads = [];
    await tool.execute({ op: 'stock.import', production_dir: 'ad', ids: ['polyhaven-hdri-kloofendal_48d_partly_cloudy_puresky'], resolution: '1k' }, ctx());
    expect(net.downloads).toEqual([`${API}/files/kloofendal_48d_partly_cloudy_puresky`]);
  });

  it('imports the colour, roughness and height maps of a texture with its real size, and no normal or AO map', async () => {
    woodFloor({ Metal: { '2k': { jpg: listed(`${DL}/Textures/jpg/2k/wood_floor/wood_floor_metal_2k.jpg`, jpg('metal2')) } } });
    const { tool, result: found } = await searchedHaven('texture', 'oak floors');
    expect(body(found).results).toEqual([expect.objectContaining({ id: 'polyhaven-texture-wood_floor', size_m: [1.7, 1.7], source: 'Poly Haven' })]);
    const result = await tool.execute({ op: 'stock.import', production_dir: 'ad', ids: ['polyhaven-texture-wood_floor'] }, ctx());
    const folder = 'media/polyhaven/wood_floor';
    expect(body(result).polyhaven).toEqual([expect.objectContaining({ resolution: '2k', size_m: [1.7, 1.7], use: `kit.surface("${folder}")` })]);
    expect(JSON.parse(fs.readFileSync(path.join(workspace, 'ad', folder, 'polyhaven.json'), 'utf8')).maps).toEqual({
      color: 'wood_floor_diff_2k.jpg', roughness: 'wood_floor_rough_2k.jpg', height: 'wood_floor_disp_2k.png', metallic: 'wood_floor_metal_2k.jpg',
    });
    expect(net.downloads.some((url) => /nor_gl|_ao_/.test(url))).toBe(false);
  });

  it('checks every id first, and keeps no file that differs from its md5 or comes from another host', async () => {
    woodFloor({ Rough: { '2k': { jpg: { url: `${DL}/Textures/jpg/2k/wood_floor/wood_floor_rough_2k.jpg`, md5: '0'.repeat(32) } } } });
    net.files.set(`${DL}/Textures/jpg/2k/wood_floor/wood_floor_rough_2k.jpg`, jpg('rough2'));
    const { tool } = await searchedHaven('texture', 'wood');
    const unknown = await tool.execute({ op: 'stock.import', production_dir: 'ad', ids: ['polyhaven-texture-wood_floor', 'polyhaven-hdri-moon'] }, ctx());
    expect(body(unknown)).toMatchObject({ ok: false, errorCode: 'E_STOCK_UNKNOWN_ID' });
    expect(net.downloads).toEqual([]);
    const bad = await tool.execute({ op: 'stock.import', production_dir: 'ad', ids: ['polyhaven-texture-wood_floor'] }, ctx());
    expect(body(bad)).toMatchObject({ ok: false, errorCode: 'E_STOCK_IMPORT_FAILED', outcome: 'continue' });
    expect(fs.existsSync(path.join(workspace, 'ad', 'media', 'polyhaven', 'wood_floor', 'wood_floor_rough_2k.jpg'))).toBe(false);
    expect(fs.existsSync(path.join(workspace, 'ad', 'media', 'polyhaven', 'wood_floor', 'polyhaven.json'))).toBe(false);

    woodFloor({ Diffuse: { '2k': { jpg: listed('https://evil.example.com/wood_floor_diff_2k.jpg', jpg('evil')) } } });
    net.downloads = [];
    const stray = await tool.execute({ op: 'stock.import', production_dir: 'ad', ids: ['polyhaven-texture-wood_floor'] }, ctx());
    expect(body(stray)).toMatchObject({ ok: false, errorCode: 'E_STOCK_IMPORT_FAILED' });
    expect(net.downloads).toEqual([`${API}/files/wood_floor`]);
    const refused = await tool.execute({ op: 'stock.import', production_dir: 'ad', ids: ['polyhaven-texture-wood_floor'], resolution: '16k' }, ctx());
    expect(body(refused)).toMatchObject({ ok: false, errorCode: 'E_STOCK_INPUT', message: 'resolution must be 1k, 2k, 4k or 8k.' });
  });

  /** Start a call against a stalled request; resolves once the request has been sent. */
  async function stalledCall(call: Promise<any>, url: string) {
    const state = { done: false, result: undefined as any };
    void call.then((result) => { state.result = body(result); state.done = true; });
    await vi.waitFor(() => expect(net.downloads).toContain(url));
    return state;
  }

  async function expectGivesUpAfter(state: { done: boolean; result: any }, limitMs: number, errorCode: string) {
    await vi.advanceTimersByTimeAsync(limitMs - 1_000);
    expect(state.done).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => expect(state.done).toBe(true));
    expect(state.result).toMatchObject({ ok: false, outcome: 'continue', errorCode });
  }

  it('gives up on a stalled Poly Haven API call after 60 seconds', async () => {
    await skies();
    woodFloor();
    const { tool } = await searchedHaven('texture', 'wood');
    const search = await makeTool();
    net.stalled = new Set([`${API}/assets?t=hdris`, `${API}/files/wood_floor`]);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const listing = await stalledCall(search.execute({ op: 'stock.search', production_dir: 'ad', query: 'cloudy', kind: 'hdri' }, ctx()),
        `${API}/assets?t=hdris`);
      await expectGivesUpAfter(listing, 60_000, 'E_STOCK_UNAVAILABLE');
      const files = await stalledCall(tool.execute({ op: 'stock.import', production_dir: 'ad', ids: ['polyhaven-texture-wood_floor'] }, ctx()),
        `${API}/files/wood_floor`);
      await expectGivesUpAfter(files, 60_000, 'E_STOCK_IMPORT_FAILED');
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives up on a stalled Poly Haven file after 10 minutes, inside the import budget', async () => {
    woodFloor();
    const { tool } = await searchedHaven('texture', 'wood');
    const colour = `${DL}/Textures/jpg/2k/wood_floor/wood_floor_diff_2k.jpg`;
    net.stalled = new Set([colour]);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const file = await stalledCall(tool.execute({ op: 'stock.import', production_dir: 'ad', ids: ['polyhaven-texture-wood_floor'] }, ctx()), colour);
      await expectGivesUpAfter(file, 10 * 60_000, 'E_STOCK_IMPORT_FAILED');
    } finally {
      vi.useRealTimers();
    }
    expect(fs.existsSync(path.join(workspace, 'ad', 'media', 'polyhaven', 'wood_floor', 'polyhaven.json'))).toBe(false);
  });

  it('tells the model to light the shot another way when Poly Haven does not answer', async () => {
    const tool = await makeTool();
    const result = await tool.execute({ op: 'stock.search', production_dir: 'ad', query: 'sunset', kind: 'hdri' }, ctx());
    expect(body(result)).toMatchObject({ ok: false, outcome: 'continue', errorCode: 'E_STOCK_UNAVAILABLE', message: expect.stringContaining('kit.studio') });
  });
});
