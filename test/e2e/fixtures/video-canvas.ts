import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import type { Locator, Page } from '@playwright/test';

import { expect, type OrkasTestApp } from './orkas';

// What the video canvas specs share: a conversation VideoStudio works in, a production on disk where
// the tools would write it, and deterministic local media. Everything else is the real app.

export const VIDEO_STUDIO_ID = '79df9cc89f5f';
const UID = 'account-e2e';
const main = (file: string) => path.resolve(__dirname, '../../../src/main', file);

export type CanvasTask = { cid: string; workspace: string };

/** A conversation as the composer leaves it once VideoStudio has answered in it. */
export async function createCanvasTask(app: OrkasTestApp, title: string, { studio = true } = {}): Promise<CanvasTask> {
  const { conversation } = await app.invoke<any>('conversations.create', { title });
  const cid = conversation.conversation_id as string;
  if (studio) await joinVideoStudio(app, cid);
  const workspace = await app.electronApp!.evaluate(async (_electron, args) => {
    const require = (process as any).mainModule.require.bind((process as any).mainModule);
    return require(args.workspace).getConversationWorkspacePath(args.uid, args.cid);
  }, { cid, uid: UID, workspace: main('features/group_chat/conv_workspace.ts') });
  return { cid, workspace };
}

export async function joinVideoStudio(app: OrkasTestApp, cid: string): Promise<void> {
  await app.electronApp!.evaluate(async (_electron, args) => {
    const require = (process as any).mainModule.require.bind((process as any).mainModule);
    await require(args.chats).bumpConversationActivity(args.uid, args.cid, new Date().toISOString(), { senderKind: 'agent', senderId: args.agent });
  }, { cid, uid: UID, agent: VIDEO_STUDIO_ID, chats: main('features/chats.ts') });
}

/** Go to the conversation as the sidebar does. */
export async function enterTask(app: OrkasTestApp, cid: string): Promise<void> {
  await app.page!.evaluate(async (id) => {
    const runtime = window as any;
    await runtime.loadConversations({ fresh: true });
    runtime.setView('conversation', id);
    await runtime.loadConversationHistory(id);
    await runtime.VideoCanvas.probe(id);
  }, cid);
}

/** Do this while an Agent really works in the conversation; it answers once this is over. */
export async function whileAgentWorks(app: OrkasTestApp, cid: string, look: () => Promise<void>): Promise<void> {
  const page = app.page!;
  const requests = app.modelRequests.length;
  app.setModelMode('controlled-slow');
  try {
    await page.evaluate((id) => { void (window as any).sendInConversation(id, 'Keep this local fixture turn running while the canvas is inspected.'); }, cid);
    await expect.poll(() => app.modelRequests.length, { timeout: 30_000 }).toBe(requests + 1);
    await expect.poll(async () => (await app.invoke<{ busy: boolean }>('videoCanvas.read', { cid })).busy).toBe(true);
    await look();
  } finally {
    app.releaseControlledModelChunk();
    app.finishControlledModelStream();
    app.setModelMode('success');
  }
}

export type SeedAsset = {
  id: string;
  kind?: 'image' | 'video';
  label: string;
  /** The FFmpeg test source its file is made from, or a file to copy. */
  source: string;
  sec?: number;
  shot?: string;
  prompt?: string;
  refs?: string[];
  model?: string;
  request?: Record<string, unknown> | null;
  /** Where its file is, when not among the uploads or the made ones. */
  path?: string;
  /** Other fields of its ledger row. */
  row?: Record<string, unknown>;
};
export type SeedScene = {
  id: string;
  asset?: string;
  sec?: number;
  text?: Record<string, unknown>;
  narration?: { text: string; asset?: string };
  design?: Record<string, unknown>;
  /** A picture the page shows by its file, beside the scene's clip. */
  pagePicture?: string;
  [field: string]: unknown;
};
export type SeedFilm = {
  dir?: string;
  label?: string;
  width?: number;
  height?: number;
  assets: SeedAsset[];
  scenes: SeedScene[];
  versions?: Array<{ id: string; source: string; sec?: number }>;
  product?: Record<string, unknown> | null;
  /** The delivered version shows the timeline as it is. */
  current?: boolean;
};
export type Film = { production: string; video: string; manifest: () => any; ledger: () => any[]; writeManifest: (value: unknown) => void };

const readJson = (file: string) => JSON.parse(readFileSync(file, 'utf8'));

/** The page a render draws: one section for each scene, with a line for each of its texts. */
function pageOf(film: SeedFilm, width: number, height: number): string {
  const sections = film.scenes.map((scene) => `  <section data-scene-id="${scene.id}">${Object.keys(scene.text ?? {})
    .map((slot) => `<h1 data-slot="${slot}">placeholder</h1>`).join('')}${scene.pagePicture ? `<img src="${scene.pagePicture}">` : ''}</section>`).join('\n');
  return `<!doctype html>
<html><head><meta charset="UTF-8">
<style>
html, body { width: ${width}px; height: ${height}px; margin: 0; overflow: hidden; background: #123; color: #fff; font: 700 48px sans-serif; }
section { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; text-align: center; }
</style></head>
<body><main data-composition-id="main" style="position: relative; width: 100%; height: 100%; overflow: hidden">
${sections}
</main></body></html>
`;
}

/** Write a production and make its media with the FFmpeg the renderer also uses. */
export async function seedFilm(app: OrkasTestApp, workspace: string, film: SeedFilm): Promise<Film> {
  const production = path.join(workspace, film.dir ?? 'ad');
  const video = path.join(production, 'videos', 'main');
  const width = film.width ?? 960;
  const height = film.height ?? 540;
  for (const dir of [video, path.join(production, 'media'), path.join(production, 'gen'), path.join(production, 'versions')]) mkdirSync(dir, { recursive: true });
  const manifestFile = path.join(video, 'manifest.json');
  const writeManifest = (value: unknown) => writeFileSync(manifestFile, JSON.stringify(value));
  // A cut the Agent planned shot by shot is in the later format, which the host takes in.
  const planned = film.scenes.some((scene) => scene.design);
  const fileOf = (asset: SeedAsset) => asset.path ?? `${asset.shot || asset.prompt !== undefined ? 'gen' : 'media'}/${asset.id}.${asset.kind === 'video' ? 'mp4' : asset.source.endsWith('.jpg') ? 'jpg' : 'png'}`;
  writeFileSync(path.join(video, 'index.html'), pageOf(film, width, height));
  writeManifest({
    schema_version: planned ? 4 : 3, id: 'main', label: film.label ?? 'Desk lamp',
    canvas: { width, height, fps: 30 },
    scenes: film.scenes.map(({ asset, sec = 1, pagePicture: _shown, ...scene }) => ({
      ...scene,
      ...(asset ? { clips: [{ id: `${scene.id}-clip`, asset, in: 0, dur: sec }] } : { duration: sec }),
    })),
  });
  writeFileSync(path.join(production, 'assets.json'), JSON.stringify({
    assets: film.assets.map((asset) => {
      const made = asset.shot || asset.prompt !== undefined;
      return {
        id: asset.id, kind: asset.kind ?? 'image', label: asset.label, path: fileOf(asset),
        origin: made ? 'generated' : 'upload',
        ...(made ? {
          shot: asset.shot ?? asset.id, prompt: asset.prompt ?? '',
          refs: (asset.refs ?? []).map((id) => ({ asset: id, role: 'reference' })),
          model: asset.model ?? 'doubao/doubao-seedance-2-0-260128',
          ...(asset.request === null ? {} : {
            request: asset.request ?? {
              prompt: asset.prompt ?? '', duration: asset.sec ?? 5,
              ...(asset.refs?.length ? { reference_images: asset.refs.map((id) => path.join(production, fileOf(film.assets.find((entry) => entry.id === id)!))) } : {}),
            },
          }),
        } : {}),
        ...asset.row,
      };
    }),
  }));
  if (film.product) writeFileSync(path.join(production, 'product.json'), JSON.stringify(film.product));
  const seconds = film.scenes.reduce((sum, scene) => sum + (scene.sec ?? 1), 0);
  if (film.versions?.length) {
    writeFileSync(path.join(production, 'versions.json'), JSON.stringify({ versions: film.versions.map((version) => ({
      id: version.id, video_id: 'main', path: `versions/main-${version.id}.mp4`, sha256: 'e2e', duration_sec: version.sec ?? seconds,
      canvas: `${width}x${height}`, fps: 30, integrated_lufs: null, shipped_at: '2026-11-05T00:00:00Z', warnings: [],
    })) }));
  }
  for (const asset of film.assets) mkdirSync(path.dirname(path.join(production, fileOf(asset))), { recursive: true });
  await encode(app, [
    ...film.assets.map((asset) => ({ file: path.join(production, fileOf(asset)), kind: asset.kind ?? 'image', source: asset.source, sec: asset.sec ?? 1, width, height })),
    ...(film.versions ?? []).map((version) => ({ file: path.join(production, 'versions', `main-${version.id}.mp4`), kind: 'video', source: version.source, sec: version.sec ?? seconds, width, height })),
  ]);
  if (planned) await adoptCut(app, production);
  if (film.current) await noteDelivered(app, production);
  return {
    production, video, writeManifest,
    manifest: () => readJson(manifestFile),
    ledger: () => readJson(path.join(production, 'assets.json')).assets,
  };
}

/** How loud a part of a media file is on average, in dB; about -91 is silence. */
export async function loudness(app: OrkasTestApp, file: string, from: number, sec: number): Promise<number> {
  return app.electronApp!.evaluate(async (_electron, args) => {
    const require = (process as any).mainModule.require.bind((process as any).mainModule);
    const { ffmpeg } = require(args.runtime).bundledFfmpegPaths();
    const said = await new Promise<string>((resolve, reject) => {
      require('node:child_process').execFile(ffmpeg, ['-hide_banner', '-ss', String(args.from), '-t', String(args.sec), '-i', args.file, '-vn', '-af', 'volumedetect', '-f', 'null', '-'],
        { windowsHide: true, timeout: 60000 }, (error: Error | null, _out: string, err: string) => error ? reject(error) : resolve(err));
    });
    return Number(/mean_volume: (-?[\d.]+) dB/.exec(said)![1]);
  }, { file, from, sec, runtime: main('util/bundled-runtime.ts') });
}

/** Take in the cut on disk, as the host does when the Agent has written one. */
export async function adoptCut(app: OrkasTestApp, production: string, video = 'main'): Promise<void> {
  const saved = await app.electronApp!.evaluate(async (_electron, args) => {
    const require = (process as any).mainModule.require.bind((process as any).mainModule);
    return require(args.canvas).adoptDesktopTimeline(args.uid, args.production, args.video);
  }, { uid: UID, production, video, canvas: main('features/video_canvas.ts') });
  if (!saved.ok) throw new Error(`The seeded cut was not taken in: ${JSON.stringify(saved)}`);
}

export type SeedBoard = {
  dir?: string;
  title?: string;
  aspect?: string;
  shots: Array<Record<string, unknown> & { id: string }>;
  assets?: SeedAsset[];
  subjects?: Array<Record<string, unknown>>;
  /** Other fields of the plan, as the Agent's script takes them. */
  plan?: Record<string, unknown>;
  /** The user asked to see the plan first, so it waits for them. */
  waits?: boolean;
};

/** Write a storyboard with the Agent's own script, before any cut of the film exists. */
export async function seedBoard(app: OrkasTestApp, task: CanvasTask, board: SeedBoard) {
  const production = path.join(task.workspace, board.dir ?? 'ad');
  const target = path.join(production, 'videos/main/direction/000001');
  mkdirSync(target, { recursive: true });
  mkdirSync(path.join(production, 'media'), { recursive: true });
  const lib = path.resolve(__dirname, '../../../resources/builtin/marketplace/agents/79df9cc89f5f/skills/video-studio/scripts/lib');
  const { start, briefs } = require(path.join(lib, 'direction-board.cjs'));
  const { documents } = require(path.join(lib, 'direction-export.cjs'));
  const plan = { ...start({
    op: 'plan', scope: 'continuity', output: 'video', mode: 'director', title: board.title ?? 'Desk lamp', fps: 25,
    aspect: board.aspect ?? '16:9', production: { video: 'auto' }, subjects: board.subjects ?? [], shots: board.shots, ...board.plan,
  }), number: 1, handoff: true };
  const written = { ...plan, revision: createHash('sha256').update(JSON.stringify(plan)).digest('hex') };
  const assets = board.assets ?? [];
  const fileOf = (asset: SeedAsset) => `media/${asset.id}.${asset.source.endsWith('.jpg') ? 'jpg' : 'png'}`;
  await encode(app, assets.map((asset) => ({ file: path.join(production, fileOf(asset)), kind: 'image', source: asset.source, sec: 1, width: 640, height: 360 })));
  writeFileSync(path.join(production, 'assets.json'), JSON.stringify({
    assets: assets.map((asset) => ({ id: asset.id, origin: 'upload', kind: 'image', label: asset.label, path: fileOf(asset) })),
  }));
  const images = new Map(assets.map((asset) => [asset.id, `data:image/png;base64,${readFileSync(path.join(production, fileOf(asset))).toString('base64')}`]));
  writeFileSync(path.join(target, 'board.json'), JSON.stringify(written));
  writeFileSync(path.join(target, 'briefs.json'), JSON.stringify(briefs(written)));
  for (const [name, bytes] of Object.entries(documents(written, briefs(written), images))) {
    writeFileSync(path.join(target, name), typeof bytes === 'string' || bytes instanceof Uint8Array
      ? bytes : Buffer.concat(Array.from(bytes as Iterable<Uint8Array>)));
  }
  if (board.waits !== false) await app.electronApp!.evaluate(async (_electron, args) => {
    const require = (process as any).mainModule.require.bind((process as any).mainModule);
    await require(args.budget).holdForUserReview({ userId: args.uid, scope: args.cid, root: args.production, video: 'main' });
  }, { uid: UID, cid: task.cid, production, budget: main('features/video_production_budget.ts') });
  return { production, target, plan, board: written, storyboard: path.join(target, 'storyboard.html') };
}

type Encode = { file: string; kind: string; source: string; sec: number; width: number; height: number };

export async function encode(app: OrkasTestApp, media: Encode[]): Promise<void> {
  await app.electronApp!.evaluate(async (_electron, args) => {
    const require = (process as any).mainModule.require.bind((process as any).mainModule);
    const fs = require('node:fs');
    const { ffmpeg } = require(args.runtime).bundledFfmpegPaths();
    if (!ffmpeg) throw new Error('Bundled FFmpeg is required for this fixture');
    const run = (argv: string[]) => new Promise<void>((resolve, reject) => {
      require('node:child_process').execFile(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', ...argv],
        { windowsHide: true, timeout: 60000 }, (error: Error | null) => error ? reject(error) : resolve());
    });
    for (const { file, kind, source, sec, width, height } of args.media) {
      if (source.includes('/') && !(kind === 'video' && !source.endsWith('.mp4'))) fs.copyFileSync(source, file);
      else if (source.includes('/')) {
        await run(['-loop', '1', '-t', String(sec), '-i', source, '-vf', `scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},fps=30`,
          '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-threads', '1', file]);
      } else if (kind === 'video') {
        await run(['-f', 'lavfi', '-i', `${source}${source.includes('=') ? ':' : '='}s=${width}x${height}:r=30:d=${sec}`,
          '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-threads', '1', file]);
      } else await run(['-f', 'lavfi', '-i', `${source}${source.includes('=') ? ':' : '='}s=${width}x${height}:r=1:d=1`, '-frames:v', '1', file]);
    }
  }, { media, runtime: main('util/bundled-runtime.ts') });
}

/** Note the timeline as the one the last version shows, as a delivery does. */
export async function noteDelivered(app: OrkasTestApp, production: string, video = 'main'): Promise<void> {
  await app.electronApp!.evaluate(async (_electron, args) => {
    const require = (process as any).mainModule.require.bind((process as any).mainModule);
    await require(args.render).markTimelineDelivered({ productionDirAbs: args.production, videoDirAbs: args.video });
  }, { production, video: path.join(production, 'videos', video), render: main('features/video_timeline_render.ts') });
}

/** The canvas open on a window of this size, with the panel dragged to a width when one is asked. */
export async function openCanvas(page: Page, { width = 1600, height = 960, panel }: { width?: number; height?: number; panel?: number } = {}) {
  await page.setViewportSize({ width, height });
  const canvas = page.locator('#video-canvas-panel');
  if (!(await canvas.isVisible())) await page.locator('#video-canvas-toggle').click();
  await canvas.waitFor({ state: 'visible' });
  if (panel) await dragPanelTo(page, panel);
  return canvas;
}

export async function dragPanelTo(page: Page, width: number): Promise<void> {
  const handle = (await page.locator('#video-canvas-resize').boundingBox())!;
  const canvas = (await page.locator('#video-canvas-panel').boundingBox())!;
  const x = handle.x + handle.width / 2;
  const y = handle.y + handle.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + canvas.width - width, y, { steps: 4 });
  await page.mouse.up();
}

/** The parts of the canvas the specs work with. */
export function canvasParts(page: Page) {
  const bar = page.locator('#video-canvas-next');
  const note = page.locator('#video-canvas-note');
  const card = (key: string) => page.locator(`.video-canvas-card[data-key="${key}"]`);
  return {
    bar, note, card,
    panel: page.locator('#video-canvas-panel'),
    toggle: page.locator('#video-canvas-toggle'),
    act: (name: string) => note.locator(`[data-action="${name}"]`),
    field: (commit: string) => note.locator(`[data-commit="${commit}"]`),
    words: note.locator('textarea[data-commit="prompt"], textarea[data-commit="draft"]'),
    face: (key: string) => card(key).locator('.video-canvas-face'),
    update: bar.locator('[data-action="update"]'),
    download: bar.locator('[data-action="download"]'),
    lines: page.locator('#video-canvas-lines path'),
    screen: page.locator('.video-canvas-screen video'),
    menu: page.locator('.context-menu-item'),
    toast: (text: string) => page.locator('.ui-toast', { hasText: text }),
  };
}

/** Wait for a card to stand still: the film makes room for a new shot, and a drag aimed meanwhile misses. */
export async function atRest(card: Locator): Promise<void> {
  let last = '';
  await expect.poll(async () => {
    const before = last;
    last = JSON.stringify(await card.boundingBox());
    return last === before;
  }).toBe(true);
}

/** Have the open shot made by the model of this name. */
export async function pickModel(page: Page, name: string): Promise<void> {
  const { note, act } = canvasParts(page);
  await act('settings').click();
  await note.locator('[data-select="model"] .ai-select-trigger').click();
  await page.locator('.ai-select-popover:visible .ai-select-item', { hasText: name }).click();
  await act('note-back').click();
  await expect(act('settings')).toContainText(name);
}

/** Drag a card's picture to a part of the page, or to a point. */
export async function dragTo(page: Page, from: Locator, to: Locator | { x: number; y: number }, { drop = true, at = 0.5 } = {}): Promise<void> {
  const start = (await from.boundingBox())!;
  const end = 'boundingBox' in to ? await to.boundingBox().then((box) => ({ x: box!.x + box!.width * at, y: box!.y + box!.height / 2 })) : to;
  await page.mouse.move(start.x + start.width / 2, start.y + start.height / 3);
  await page.mouse.down();
  await page.mouse.move(end.x, end.y, { steps: 8 });
  if (drop) await page.mouse.up();
}

export async function watchSends(page: Page): Promise<() => Promise<string[]>> {
  await page.evaluate(() => {
    const w = window as any;
    const send = w.sendInConversation;
    w.__canvasSends = [];
    w.sendInConversation = (target: string, content: string, ...rest: unknown[]) => {
      w.__canvasSends.push(content);
      return send(target, content, ...rest);
    };
  });
  return () => page.evaluate(() => (window as any).__canvasSends);
}


/** Inject local write errors and delays while keeping the normal canvas IPC path. */
export async function observeCanvasWrites(
  app: OrkasTestApp, { offer = false, film, alternate = false }: { offer?: boolean; film?: Film; alternate?: boolean } = {},
) {
  await app.electronApp!.evaluate(({ ipcMain }, args) => {
    const { offer } = args;
    const original = (ipcMain as any)._invokeHandlers?.get('orkas.invoke');
    if (typeof original !== 'function') throw new Error('Native canvas IPC handler unavailable');
    const requests: { channel: string; payload: any }[] = [];
    const held = new Map<string, { ready: Promise<void>; release: () => void }>();
    let refusals: string[] = [];
    let failedShots: string[] = [];
    let resumed = false;
    let resultNumber = 0;
    const require = (process as any).mainModule.require.bind((process as any).mainModule);
    const fs = require('node:fs');
    const nodePath = require('node:path');
    const choice = {
      id: 'test-configured-service', name: 'Configured test service', frames: 'first_last',
      ratios: ['16:9', '9:16'], resolutions: ['720p', '1080p'], durations: [5, 8, 10], silent: true,
    };
    const drafts = () => JSON.parse(fs.readFileSync(nodePath.join(args.production, 'canvas.json'), 'utf8')).drafts ?? {};
    const result = async (channel: string, payload: any) => {
      const draft = channel === 'videoCanvas.generateDraft' ? drafts()[payload.id] : undefined;
      const ledgerFile = nodePath.join(args.production, 'assets.json');
      const previous = draft ? undefined : JSON.parse(fs.readFileSync(ledgerFile, 'utf8'))
        .assets.find((row: any) => row.id === payload.asset);
      if (!previous && !draft) throw new Error('Fixture shot does not exist');
      const shot = draft ? payload.id : previous.shot;
      const job = { cid: payload.cid, dir: payload.dir, own_key: true,
        kind: draft ? 'new_shot' : 'redo', shot: draft ? `draft:${shot}` : `shot:${shot}`,
        phase: 'generate', added_refs: 0, changes: 'none' };
      const send = (status: Record<string, unknown>) =>
        require(args.ipcPath).broadcastToRenderer('conversations:video-canvas-job', { ...job, ...status });
      send({ status: 'running' });
      await held.get('provider-result')?.ready;
      if (failedShots.includes(draft ? payload.id : payload.asset)) {
        send({ status: 'failed', code: 'E_VIDEO_CONTENT' });
        return;
      }
      const id = `configured-result-${++resultNumber}`;
      const media = `gen/${id}.mp4`;
      fs.copyFileSync(nodePath.join(args.production, args.sample), nodePath.join(args.production, media));
      const prompt = draft?.prompt ?? payload.prompt ?? previous?.prompt;
      const ledger = JSON.parse(fs.readFileSync(ledgerFile, 'utf8'));
      ledger.assets.push({
        id, kind: 'video', label: String(previous?.label ?? prompt ?? id), path: media, origin: 'generated',
        shot, prompt, refs: previous?.refs ?? [], model: previous?.model ?? 'doubao/doubao-seedance-2-0-260128',
        ...(draft?.choice || payload.choice ? { route_ref: draft?.choice ?? payload.choice } : {}),
        request: { ...(previous?.request ?? {}), prompt },
      });
      fs.writeFileSync(ledgerFile, JSON.stringify(ledger));
      const canvas = require(args.canvasPath);
      let swapped = false;
      if (draft) await canvas.settleVideoCanvasDraft(args.production, payload.id);
      else {
        const used = await canvas.applyVideoCanvasEdit({ uid: args.uid, cid: payload.cid, dir: payload.dir, busy: false,
          edit: { kind: 'use_result', asset: id } });
        swapped = used.ok === true && used.changed_videos.length > 0;
      }
      send({ status: 'done', asset_id: id, swapped });
    };

    ipcMain.removeHandler('orkas.invoke');
    ipcMain.handle('orkas.invoke', async (event, request) => {
      const { channel, payload } = request ?? {};
      if (typeof channel !== 'string' || !channel.startsWith('videoCanvas.')) return original(event, request);
      requests.push({ channel, payload });
      await held.get(channel)?.ready;
      const operation = channel === 'videoCanvas.edit' ? payload.edit.kind
        : channel === 'videoCanvas.draft' ? `draft:${payload.change.kind}` : channel.split('.')[1];
      if (refusals.includes(operation)) return { ok: false, code: 'failed' };
      if (offer && (channel === 'videoCanvas.draftOptions' || channel === 'videoCanvas.redoOptions')) {
        const draft = args.production && channel === 'videoCanvas.draftOptions' ? drafts()[payload.id] : undefined;
        const timing = draft ?? payload.settings ?? {};
        const method = draft?.method ?? payload.inputs?.method ?? 'references';
        const params = { ratio: timing.ratio ?? '16:9', resolution: timing.resolution ?? '720p',
          duration: timing.duration ?? 5, audio: timing.audio ?? false };
        const choices = [{ ...choice, params }];
        if (args.alternate) choices.push({ ...choice, id: 'alternate-configured-service', name: 'Alternate test service', params });
        const selected = draft?.choice ?? payload.choice;
        return { ok: true, kind: 'video',
          current: choices.some(entry => entry.id === selected) ? selected : choice.id,
          method, frames_fit: true, choices };
      }
      if (offer && (channel === 'videoCanvas.quoteDraft' || channel === 'videoCanvas.quoteRedo')) {
        return { ok: true, sufficient: true, own_key: true, external_billing_estimate_available: false,
          ...(resumed ? { resume: true } : {}) };
      }
      if (channel === 'videoCanvas.generateDraft' || channel === 'videoCanvas.redo') {
        if (!args.production || !args.sample) return { ok: false, code: 'route_unavailable' };
        void result(channel, payload).catch(error => {
          const job = channel === 'videoCanvas.generateDraft' ? { kind: 'new_shot', shot: `draft:${payload.id}` }
            : { kind: 'redo', shot: `shot:${payload.asset}` };
          require(args.ipcPath).broadcastToRenderer('conversations:video-canvas-job', {
            ...job, cid: payload.cid, dir: payload.dir, status: 'failed', code: 'failed',
          });
          console.error('Configured canvas fixture failed', error);
        });
        return { ok: true };
      }
      return original(event, request);
    });
    (globalThis as any).__canvasWrites = {
      requests,
      refuse: (operations: string[]) => { refusals = operations; },
      failShots: (shots: string[]) => { failedShots = shots; },
      resumeOffer: (value: boolean) => { resumed = value; },
      hold(channel: string) {
        let release!: () => void;
        const ready = new Promise<void>((resolve) => { release = resolve; });
        held.set(channel, { ready, release });
      },
      release(channel: string) {
        held.get(channel)?.release();
        held.delete(channel);
      },
      restore() {
        for (const gate of held.values()) gate.release();
        ipcMain.removeHandler('orkas.invoke');
        ipcMain.handle('orkas.invoke', original);
        delete (globalThis as any).__canvasWrites;
      },
    };
  }, { offer, alternate, production: film?.production ?? '', sample: film?.ledger().find(row => row.kind === 'video')?.path ?? '',
    canvasPath: main('features/video_canvas.ts'), ipcPath: main('ipc/index.ts'), uid: UID });
  const evaluate = app.electronApp!.evaluate.bind(app.electronApp!);
  return {
    calls: (channel: string) => evaluate((_electron, name) =>
      (globalThis as any).__canvasWrites.requests.filter((request: { channel: string }) => request.channel === name), channel),
    made: () => evaluate(() =>
      (globalThis as any).__canvasWrites.requests.filter((request: { channel: string }) =>
        ['videoCanvas.generateDraft', 'videoCanvas.redo'].includes(request.channel))),
    failShots: (...shots: string[]) => evaluate((_electron, value) => (globalThis as any).__canvasWrites.failShots(value), shots),
    resumeOffer: (value: boolean) => evaluate((_electron, resumed) => (globalThis as any).__canvasWrites.resumeOffer(resumed), value),
    refuse: (...operations: string[]) => evaluate((_electron, value) => (globalThis as any).__canvasWrites.refuse(value), operations),
    hold: (channel: string) => evaluate((_electron, name) => (globalThis as any).__canvasWrites.hold(name), channel),
    release: (channel: string) => evaluate((_electron, name) => (globalThis as any).__canvasWrites.release(name), channel),
    restore: () => evaluate(() => (globalThis as any).__canvasWrites.restore()),
  };
}
