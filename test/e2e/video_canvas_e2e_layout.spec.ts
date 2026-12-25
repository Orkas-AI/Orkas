import type { Locator, Page } from '@playwright/test';

import { expect, OrkasTestApp, test } from './fixtures/orkas';
import { createCanvasTask, enterTask, openCanvas, seedFilm, type SeedFilm } from './fixtures/video-canvas';

// Where things stand on the canvas, and what a hand on it does, at the widths people have it.

test.describe.configure({ timeout: process.platform === 'win32' ? 240_000 : 120_000 });

type Box = { x: number; y: number; width: number; height: number };
const SOURCES = ['testsrc2', 'smptebars', 'testsrc', 'smptehdbars'];
const boxOf = async (part: Locator): Promise<Box> => (await part.boundingBox())!;
const overlap = (a: Box, b: Box) => Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x))
  * Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
const inside = (a: Box, b: Box) => a.x >= b.x - 1 && a.y >= b.y - 1 && a.x + a.width <= b.x + b.width + 1 && a.y + a.height <= b.y + b.height + 1;

const filmOf = (count: number, size: { width: number; height: number }): SeedFilm => ({
  label: 'Desk lamp', ...size, current: true,
  assets: [
    { id: 'photo', label: 'Front photo.png', source: 'testsrc2' },
    { id: 'spare', label: 'Side photo.png', source: 'smptebars' },
    ...Array.from({ length: count }, (_, index) => ({
      id: `take-${index + 1}`, kind: 'video' as const, label: `Take ${index + 1}`, source: SOURCES[index % SOURCES.length],
      sec: 2, shot: `s${index + 1}`, prompt: `The lamp, take ${index + 1}`, refs: ['photo'],
    })),
    { id: 'beside', kind: 'video' as const, label: 'Lamp on a shelf', source: 'testsrc', sec: 2, shot: 'beside', prompt: 'A lamp on a shelf' },
  ],
  scenes: Array.from({ length: count }, (_, index) => ({ id: `s${index + 1}`, asset: `take-${index + 1}`, design: { purpose: `Part ${index + 1}` } })),
  versions: [{ id: 'v1', source: 'testsrc2' }],
});

async function show(app: OrkasTestApp, film: SeedFilm, window: { width: number; height: number }) {
  const page = app.page!;
  const task = await createCanvasTask(app, 'Lamp film');
  const made = await seedFilm(app, task.workspace, film);
  await enterTask(app, task.cid);
  await openCanvas(page, window);
  await settled(page);
  return { page, task, film: made, order: () => made.manifest().scenes.map((scene: { id: string }) => scene.id) as string[] };
}

/** The view and its cards glide into place. */
async function settled(page: Page) {
  let last = '';
  await expect.poll(async () => {
    const now = await page.evaluate(() => [...document.querySelectorAll('.video-canvas-card, #video-canvas-note, #video-canvas-next')]
      .map((part) => { const box = part.getBoundingClientRect(); return [box.x, box.y, box.width, box.height].map(Math.round).join(); }).join('|'));
    const still = now === last;
    last = now;
    return still;
  }, { intervals: [120] }).toBe(true);
}

const face = (page: Page, key: string) => page.locator(`.video-canvas-card[data-key="${key}"] .video-canvas-face`);
const pic = (page: Page, key: string) => page.locator(`.video-canvas-card[data-key="${key}"] [data-part="pic"]`);
const note = (page: Page) => page.locator('#video-canvas-note');

async function press(page: Page, from: Locator, to: { x: number; y: number }) {
  const start = await boxOf(from);
  await page.mouse.move(start.x + start.width / 2, start.y + start.height / 3);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 8 });
}
const at = async (part: Locator, across: number) => { const box = await boxOf(part); return { x: box.x + box.width * across, y: box.y + box.height / 2 }; };

for (const shape of [{ name: 'wide', width: 960, height: 540 }, { name: 'tall', width: 540, height: 960 }]) {
  test(`a ${shape.name} film is seen whole, with its note clear of the shot it is about, at every width`, async ({ orkas: app }, testInfo) => {
    const { page } = await show(app, filmOf(6, shape), { width: 1920, height: 1080 });
    const screen = page.locator('.video-canvas-screen');
    const viewport = page.locator('#video-canvas-viewport');
    const bar = page.locator('#video-canvas-next');
    for (const [name, width, height] of [['wide', 1920, 1080], ['stacked', 1440, 860], ['narrow', 1000, 700]] as const) {
      await page.setViewportSize({ width, height });
      await settled(page);
      const board = await boxOf(viewport);
      const monitor = await boxOf(screen);
      const first = await boxOf(pic(page, 'scene:s1'));
      const last = await boxOf(pic(page, 'scene:s6'));
      const footage = await boxOf(pic(page, 'asset:photo'));

      // The film's screen keeps its shape and is the biggest picture there.
      expect(monitor.width / monitor.height).toBeCloseTo(shape.width / shape.height, 1);
      expect(monitor.width * monitor.height).toBeGreaterThan(first.width * first.height * (name === 'narrow' ? 1.3 : 2));
      expect(inside(monitor, board)).toBe(true);
      expect(overlap(monitor, first)).toBe(0);
      // Footage beside the film where there is room, over it where there is not.
      if (name === 'wide') expect(footage.x + footage.width).toBeLessThan(monitor.x);
      else expect(footage.y + footage.height).toBeLessThan(monitor.y);
      if (shape.name === 'tall' && name !== 'narrow') expect(monitor.x + monitor.width).toBeLessThan(first.x);
      else expect(monitor.y + monitor.height).toBeLessThan(first.y);
      // All of it at once, except in a narrow panel, which is scrolled.
      if (name !== 'narrow') {
        expect(inside(last, board)).toBe(true);
        expect(overlap(last, await boxOf(bar))).toBe(0);
      }
      expect(inside(await boxOf(bar), board)).toBe(true);
      expect(overlap(await boxOf(bar), await boxOf(page.locator('#video-canvas-zoom-fit')))).toBe(0);

      // The film's heading keeps its size at any scale, clear of the footage over it.
      const heading = page.locator('.video-canvas-heading:not(.is-footage)');
      const tiles = page.locator('.video-canvas-card.is-footage');
      const clear = async () => {
        const words = await boxOf(heading);
        for (const tile of await tiles.all()) expect(overlap(words, await boxOf(tile)), `${name} heading over footage`).toBe(0);
        const [version, add] = [await boxOf(heading.locator('[data-action="versions"]')), await boxOf(heading.locator('[data-action="shot-add"]'))];
        expect(version.x + version.width, `${name} heading over its button`).toBeLessThanOrEqual(add.x + 0.5);
      };
      await clear();
      for (const key of ['scene:s1', 'scene:s6']) {
        await page.locator('#video-canvas-zoom-fit').click();
        await settled(page);
        await clear();
        // In a narrow panel the last shot is below the fold: going to it by key brings it up.
        await face(page, key).focus();
        await page.keyboard.press('Enter');
        await settled(page);
        const about = await boxOf(note(page));
        expect(inside(about, board), `${name} ${key} note`).toBe(true);
        expect(overlap(about, await boxOf(pic(page, key))), `${name} ${key} note over its shot`).toBe(0);
        await page.screenshot({ path: testInfo.outputPath(`layout-${shape.name}-${name}-${key.slice(6)}.png`) });
        // One Escape leaves the field the keys went to, the next closes the note.
        await page.keyboard.press('Escape');
        await expect(note(page)).toBeFocused();
        await page.keyboard.press('Escape');
        await expect(note(page)).toBeHidden();
        await expect(face(page, key)).toBeFocused();
      }
      // The buttons and words are never cut off.
      expect(await page.evaluate(() => [...document.querySelectorAll<HTMLElement>('#video-canvas-next button, .video-canvas-heading button, .video-canvas-tile, #video-canvas-menu')]
        .filter((part) => part.scrollWidth > part.clientWidth + 1 || part.scrollHeight > part.clientHeight + 1).map((part) => [part.textContent, part.scrollWidth, part.clientWidth, part.scrollHeight, part.clientHeight, document.querySelector('#video-canvas-viewport')!.className, getComputedStyle(part).getPropertyValue('--iz')].join('|')))).toEqual([]);
    }
  });
}

test('the view is moved and sized by hand and by keys, and a shot is watched large', async ({ orkas: app }) => {
  const { page } = await show(app, filmOf(24, { width: 960, height: 540 }), { width: 1760, height: 1000 });
  const viewport = page.locator('#video-canvas-viewport');
  const canvas = await boxOf(viewport);
  // Two dozen shots are still one film on one screen, and a refresh loads no picture again.
  expect(inside(await boxOf(pic(page, 'scene:s24')), canvas)).toBe(true);
  await expect.poll(() => page.evaluate(() => [...document.querySelectorAll<HTMLVideoElement>('.video-canvas-card.is-shot [data-part="pic"] video')]
    .filter((video) => video.readyState >= 2).length)).toBeGreaterThan(20);
  await page.evaluate(() => document.querySelectorAll<HTMLElement>('.video-canvas-card video').forEach((video) => { video.dataset.mark = 'same'; }));
  await page.evaluate('VideoCanvas.refresh()');
  await settled(page);
  expect(await page.locator('.video-canvas-card video:not([data-mark])').count()).toBe(0);

  const start = await boxOf(pic(page, 'scene:s1'));
  await page.mouse.move(canvas.x + 40, canvas.y + canvas.height - 200);
  // How far one turn goes depends on the display's scale.
  await page.evaluate(() => document.addEventListener('wheel', (event) => { (window as any).__turned = event.deltaY; }, { capture: true, once: true }));
  await page.mouse.wheel(0, 60);
  await settled(page);
  expect((await boxOf(pic(page, 'scene:s1'))).y).toBeCloseTo(start.y - (await page.evaluate(() => (window as any).__turned as number)), 0);
  await page.keyboard.down('ControlOrMeta');
  await page.mouse.wheel(0, -40);
  await page.keyboard.up('ControlOrMeta');
  await settled(page);
  expect((await boxOf(pic(page, 'scene:s1'))).width).toBeGreaterThan(start.width * 1.2);
  // Seen from far off, the shots keep their pictures and numbers.
  await viewport.focus();
  for (let step = 0; step < 14; step += 1) await page.keyboard.press('-');
  await settled(page);
  await expect(viewport).toHaveClass(/\bis-far\b/);
  await expect(page.locator('.video-canvas-card[data-key="scene:s24"] .video-canvas-number')).toHaveText('24');
  await expect(page.locator('.video-canvas-card[data-key="scene:s24"] [data-part="label"]')).toBeHidden();
  // All of it, with what stands beside the film, and a refresh leaves it so.
  await page.keyboard.press('0');
  await settled(page);
  const before = await boxOf(pic(page, 'scene:s1'));
  for (const key of ['asset:photo', 'scene:s1', 'scene:s24', 'shot:beside']) expect(inside(await boxOf(pic(page, key)), canvas), key).toBe(true);
  await page.evaluate('VideoCanvas.refresh()');
  await settled(page);
  expect(await boxOf(pic(page, 'scene:s1'))).toEqual(before);
  await page.keyboard.press('ArrowRight');
  await settled(page);
  expect((await boxOf(pic(page, 'scene:s1'))).x).toBeLessThan(before.x);
  // An empty part of the board is a handle on all of it.
  await page.mouse.move(canvas.x + canvas.width - 60, canvas.y + 40);
  await page.mouse.down();
  await page.mouse.move(canvas.x + canvas.width - 160, canvas.y + 100, { steps: 5 });
  await page.mouse.up();
  await settled(page);
  await page.locator('#video-canvas-zoom-fit').click();
  await settled(page);
  expect(await boxOf(pic(page, 'scene:s1'))).toEqual(before);

  // The screen plays the film; a shot's place in it is a press away; two presses watch the shot alone.
  const film = page.locator('.video-canvas-screen video');
  await face(page, 'scene:s6').click();
  await expect.poll(() => film.evaluate((video: HTMLVideoElement) => video.currentTime)).toBeGreaterThan(4.9);
  await page.keyboard.press('Escape');
  await viewport.focus();
  await page.keyboard.press(' ');
  await expect.poll(() => film.evaluate((video: HTMLVideoElement) => !video.paused)).toBe(true);
  await page.keyboard.press(' ');
  await expect.poll(() => film.evaluate((video: HTMLVideoElement) => video.paused)).toBe(true);
  const seek = page.locator('.video-canvas-seek');
  await seek.focus();
  await page.keyboard.press('Home');
  await expect.poll(() => film.evaluate((video: HTMLVideoElement) => video.currentTime)).toBeLessThan(0.1);
  await page.keyboard.press('ArrowRight');
  await expect.poll(() => film.evaluate((video: HTMLVideoElement) => Math.round(video.currentTime))).toBe(1);
  await expect(seek).toHaveAttribute('aria-valuenow', '1');
  const viewer = await app.openPreview(() => face(page, 'scene:s2').dblclick());
  // As it is in the film, the same as on its card.
  await expect(viewer.locator('.is-part > .chat-file-viewer-video')).toHaveAttribute('src', /main-v1\.mp4/);
  await app.closePreview(viewer);
});

test('what waits is said in full inside the canvas, and no button covers the words under it', async ({ orkas: app }, testInfo) => {
  const film = filmOf(3, { width: 540, height: 960 });
  film.scenes[1] = { id: 'title', sec: 2, design: { purpose: 'The price', action: 'A price tag swings into view' }, text: { headline: { value: 'Only $29 until the end of the week' } } };
  const { page } = await show(app, film, { width: 1920, height: 1080 });
  await face(page, 'scene:s1').click();
  await note(page).locator('textarea[data-commit="prompt"]').fill('The lamp, closer');
  const bar = page.locator('#video-canvas-next');
  await expect(bar).toContainText('Shots to make: 1');
  const label = page.locator('.video-canvas-screen-note');
  await expect(label).toContainText('without your latest changes');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await expect(note(page)).toBeHidden();
  for (const [width, height] of [[1920, 1080], [1440, 860], [1000, 700]]) {
    await page.setViewportSize({ width, height });
    await page.locator('#video-canvas-zoom-fit').click();
    await settled(page);
    const board = await boxOf(page.locator('#video-canvas-viewport'));
    const said = await boxOf(bar);
    expect(inside(said, board), `bar at ${width}`).toBe(true);
    expect(overlap(said, await boxOf(page.locator('#video-canvas-zoom-fit'))), `bar over a button at ${width}`).toBe(0);
    await page.screenshot({ path: testInfo.outputPath(`layout-waiting-${width}.png`) });
    // Too small to read, the pictures have no words on them.
    if (width < 1200) {
      await expect(label).toBeHidden();
      continue;
    }
    const [words, screen] = [await boxOf(label), await boxOf(page.locator('.video-canvas-screen'))];
    expect(words.x - screen.x, `label at ${width}`).toBeGreaterThan(4);
    expect(screen.x + screen.width - words.x - words.width, `label at ${width}`).toBeGreaterThan(4);
    const card = page.locator('.video-canvas-card[data-key="scene:title"]');
    const caption = card.locator('.video-canvas-paper-foot > span');
    await expect(caption).toHaveText('Only $29 until the end of the week');
    expect(overlap(await boxOf(caption), await boxOf(card.locator('.video-canvas-play'))), `play button at ${width}`).toBe(0);
  }
});

// Reported 2026-12-23: the note opened two empty columns away, and how the camera moves was cut off.
test('the note of the only shot opens right beside it, with all of its words in view', async ({ orkas: app }, testInfo) => {
  const { page, film } = await show(app, {
    label: 'The ride', width: 540, height: 960, assets: [], versions: [],
    scenes: [{ id: 'ride', sec: 5, text: { headline: { value: 'A pelican goes for a ride along the sea before breakfast' } },
      design: { purpose: 'The ride', action: 'It pedals.', camera: '侧面略带三分之四角度，低位平滑跟拍，人物与两轮完整留在竖屏中央。' } }],
  }, { width: 1920, height: 1080 });
  await face(page, 'scene:ride').click();
  await settled(page);
  const [shot, about] = [await boxOf(page.locator('.video-canvas-card[data-key="scene:ride"]')), await boxOf(note(page))];
  expect(about.x - shot.x - shot.width).toBeGreaterThan(0);
  expect(about.x - shot.x - shot.width).toBeLessThan(24);
  await expect(page.locator('.video-canvas-heading [data-action="shot-add"] span')).toBeVisible();
  const camera = note(page).locator('[data-slot="camera"]');
  for (const words of [camera, note(page).locator('[data-commit="text"]')]) {
    expect(await words.evaluate((part) => [part.scrollWidth - part.clientWidth, part.scrollHeight - part.clientHeight])).toEqual([0, 0]);
    expect(await words.evaluate((part) => part.clientHeight)).toBeGreaterThan(40);
  }
  await page.screenshot({ path: testInfo.outputPath('layout-only-shot.png') });
  // One line of text still saves on Enter.
  await camera.fill('Low and level beside the wheels');
  await page.keyboard.press('Enter');
  await expect.poll(() => film.manifest().scenes[0].design.camera).toBe('Low and level beside the wheels');
});

// Reported 2026-12-23: the preview of a shot the page draws was one small still.
test('previews a shot as its part of the film, in one large window for every shot', async ({ orkas: app }, testInfo) => {
  const film = filmOf(3, { width: 960, height: 540 });
  film.scenes = [
    film.scenes[0],
    { id: 'title', sec: 3, design: { purpose: 'The price' }, text: { headline: { value: 'Only $29' } } },
    { ...film.scenes[2], sec: 2 },
  ];
  const { page } = await show(app, film, { width: 1760, height: 1000 });
  const preview = await app.openPreview(() => face(page, 'scene:title').dblclick());
  const video = preview.locator('.chat-file-viewer-video'), part = preview.locator('.is-part');
  const at = () => video.evaluate((player: HTMLVideoElement) => player.currentTime);
  const paused = () => video.evaluate((player: HTMLVideoElement) => player.paused);
  await expect(video).toHaveAttribute('src', /main-v1\.mp4/);
  await expect.poll(at).toBeGreaterThan(1.5);
  expect(await video.evaluate((player: HTMLVideoElement) => [player.controls, player.muted])).toEqual([false, false]);
  await expect(part.locator('time')).toHaveText(/^0:0\d \/ 0:0[23]$/);
  const window = await preview.evaluate(() => [innerWidth, innerHeight]);
  const box = (await video.boundingBox())!;
  expect(box.width).toBeGreaterThan(window[0] * 0.9);
  expect(box.height).toBeGreaterThan(window[1] * 0.75);
  await preview.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await preview.screenshot({ path: testInfo.outputPath('shot-preview.png') });
  // It ends on its own last frame, and plays again from its first.
  await expect.poll(paused, { timeout: 15_000 }).toBe(true);
  expect(await at()).toBeGreaterThan(3.8);
  expect(await at()).toBeLessThan(4);
  await part.getByRole('button', { name: 'Play' }).click();
  await expect.poll(at).toBeLessThan(3.5);
  await part.getByRole('button', { name: 'Pause' }).click();
  const seek = part.getByRole('slider');
  await seek.press('Home');
  await expect.poll(at).toBeLessThan(1.1);
  expect(await at()).toBeGreaterThanOrEqual(1);
  // Another shot of the same file takes its place in the same window.
  const windows = () => app.electronApp!.windows().length;
  const open = windows();
  await face(page, 'scene:s3').dblclick();
  await expect.poll(at).toBeGreaterThan(4);
  await expect(part.locator('time')).toHaveText(/ \/ 0:0[12]$/);
  expect(windows()).toBe(open);
  await app.closePreview(preview);
});

// Reported 2026-12-23: no shot could be watched by itself, least of all one the page draws.
test('a shot plays by itself on its card, and stops where it ends', async ({ orkas: app }, testInfo) => {
  const film = filmOf(3, { width: 960, height: 540 });
  film.scenes = [
    film.scenes[0],
    { id: 'title', sec: 3, design: { purpose: 'The price' }, text: { headline: { value: 'Only $29' } } },
    { ...film.scenes[2], sec: 2 },
    { id: 'still', asset: 'photo', design: { purpose: 'The box' } },
  ];
  const { page, film: made } = await show(app, film, { width: 1760, height: 1000 });
  const play = (key: string) => page.locator(`.video-canvas-card[data-key="${key}"] .video-canvas-play`);
  const solo = page.locator('.video-canvas-solo');
  const on = (key: string) => page.locator(`.video-canvas-card[data-key="${key}"] .video-canvas-solo`);
  const at = () => solo.evaluate((video: HTMLVideoElement) => video.currentTime);
  const screen = page.locator('.video-canvas-screen > video');
  const screenPaused = () => screen.evaluate((video: HTMLVideoElement) => video.paused);
  /** The times shown on the cards from here on. */
  const watch = () => page.evaluate(() => {
    const seen: number[] = [];
    (window as any).__shown = seen;
    const look = () => {
      const video = document.querySelector<HTMLVideoElement>('.video-canvas-solo');
      if (video && !video.paused && video.readyState > 1) seen.push(video.currentTime);
      if ((window as any).__shown === seen) requestAnimationFrame(look);
    };
    look();
  });
  const shown = async () => {
    const seen = await page.evaluate(() => { const times = (window as any).__shown as number[]; (window as any).__shown = null; return times; });
    return { from: Math.min(...seen), to: Math.max(...seen) };
  };

  // As it stands each shot is its part of the version, a drawn one and a still too.
  for (const key of ['scene:s1', 'scene:title', 'scene:s3', 'scene:still', 'shot:beside']) await expect(play(key), key).toBeVisible();
  await expect(play('scene:title')).toHaveAttribute('aria-label', 'Play · Shot 2 · The price');
  await watch();
  await play('scene:title').click();
  const titleStart = 1.04;
  const nextShotStart = titleStart + 3;
  await expect(on('scene:title')).toHaveAttribute('src', /main-v1\.mp4#t=1\.04$/);
  await expect(play('scene:title')).toHaveAttribute('aria-label', 'Pause · Shot 2 · The price');
  await expect.poll(at).toBeGreaterThan(1.25);
  // Pause before screenshot capture so its latency cannot consume the shot.
  await play('scene:title').click();
  await expect(on('scene:title')).toHaveCount(1);
  await expect(play('scene:title')).toHaveAttribute('aria-label', 'Play · Shot 2 · The price');
  const held = await at();
  await page.screenshot({ path: testInfo.outputPath('shot-paused.png') });
  await expect(note(page)).toBeHidden();
  expect(await screenPaused()).toBe(true);
  await page.evaluate('VideoCanvas.refresh()');
  expect(await at()).toBe(held);
  await play('scene:title').click();
  await expect.poll(at).toBeGreaterThan(held);
  // Its last frame, never the next shot's, and then its picture again.
  await expect(solo).toHaveCount(0, { timeout: 15_000 });
  await expect(play('scene:title')).toHaveAttribute('aria-label', 'Play · Shot 2 · The price');
  const seen = await shown();
  expect(seen.from).toBeGreaterThan(1);
  expect(seen.to).toBeGreaterThan(3.8);
  expect(seen.to).toBeLessThan(nextShotStart);

  // One thing plays at a time: another shot, or the film, takes over.
  await play('scene:title').click();
  await expect.poll(at).toBeGreaterThan(1.1);
  await play('scene:s3').click();
  await expect(solo).toHaveCount(1);
  await expect(on('scene:s3')).toHaveAttribute('src', /main-v1\.mp4#t=4\.04$/);
  await page.locator('[data-action="film-play"]').click();
  await expect(solo).toHaveCount(0);
  await expect.poll(screenPaused).toBe(false);
  await play('scene:title').click();
  await expect(on('scene:title')).toHaveCount(1);
  expect(await screenPaused()).toBe(true);
  // Sound off is off for both, and closing the canvas ends it.
  await page.locator('[data-action="film-mute"]').click();
  expect(await solo.evaluate((video: HTMLVideoElement) => video.muted)).toBe(true);
  await page.locator('#video-canvas-close').click();
  await expect(solo).toHaveCount(0);
  await page.locator('#video-canvas-toggle').click();
  await settled(page);

  // The button is not a handle, and two presses on it are not two on the picture.
  const order = () => made.manifest().scenes.map((scene: { id: string }) => scene.id);
  await play('scene:title').dblclick();
  await expect(solo).toHaveCount(1);
  await expect(page.locator('.chat-file-viewer-video')).toHaveCount(0);
  const [from, to] = [await boxOf(play('scene:title')), await boxOf(face(page, 'scene:still'))];
  await page.mouse.move(from.x + 8, from.y + 8);
  await page.mouse.down();
  await page.mouse.move(to.x + to.width, to.y + 20, { steps: 6 });
  await page.mouse.up();
  expect(order()).toEqual(['s1', 'title', 's3', 'still']);

  // A clip beside the film plays whole.
  await play('shot:beside').click();
  await expect(on('shot:beside')).toHaveAttribute('src', /beside\.mp4#t=0$/);
  await expect(solo).toHaveCount(0, { timeout: 15_000 });

  // Changed, a shot plays the clip it now has, at its own length; a drawn one waits for the update.
  await face(page, 'scene:s3').click();
  await note(page).locator('[data-action="shorter"]').click();
  await expect.poll(() => made.manifest().scenes[2].clips[0].dur).toBeLessThan(2);
  const now = made.manifest().scenes[2].clips[0].dur as number;
  await face(page, 'scene:title').click();
  await note(page).locator('[data-commit="text"]').fill('Now $19');
  await page.keyboard.press('Enter');
  await expect.poll(() => made.manifest().scenes[1].text.headline.value).toBe('Now $19');
  await expect(play('scene:title')).toHaveCount(0);
  await expect(play('scene:s1')).toBeVisible();
  await watch();
  await play('scene:s3').click();
  await expect(on('scene:s3')).toHaveAttribute('src', /take-3\.mp4#t=0$/);
  await expect(solo).toHaveCount(0, { timeout: 15_000 });
  expect((await shown()).to).toBeLessThan(now);
  await page.screenshot({ path: testInfo.outputPath('shots-changed.png') });

  // Without a frame of the film a clip's picture is from its middle: many open on a blank frame.
  // Taken out of the film it has the same one, and plays the same part.
  const poster = (card: string) => page.locator(`.video-canvas-card${card} [data-part="pic"] > video.video-canvas-media-el`);
  await expect.poll(() => poster('[data-key="shot:beside"]').evaluate((video: HTMLVideoElement) => video.currentTime)).toBe(1);
  await expect.poll(() => poster('[data-key="scene:s3"]').evaluate((video: HTMLVideoElement) => video.currentTime)).toBeCloseTo(now / 2, 2);
  const cover = await poster('[data-key="scene:s3"]').getAttribute('src');
  await face(page, 'scene:s3').click();
  await note(page).locator('[data-action="note-menu"]').click();
  await page.locator('.context-menu-item', { hasText: 'Take out of the video' }).click();
  const spare = page.locator('.video-canvas-card.is-spare[data-key^="removed:"]');
  await expect(poster('.is-spare[data-key^="removed:"]')).toHaveAttribute('src', cover!);
  await expect(spare).toContainText('Take 3');
  await watch();
  await spare.locator('.video-canvas-play').click();
  await expect(solo).toHaveCount(1);
  await expect(solo).toHaveCount(0, { timeout: 15_000 });
  expect((await shown()).to).toBeLessThan(now);
});

for (const lang of ['en', 'ar']) {
  test(`shots and footage go where they are dropped, and nowhere else (${lang})`, async ({ orkas: app }, testInfo) => {
    await app.page!.evaluate(`setLang(${JSON.stringify(lang)})`);
    const { page, order } = await show(app, filmOf(6, { width: 960, height: 540 }), { width: 1760, height: 1000 });
    const stage = page.locator('#video-canvas-stage');

    // Escape, and open board, change nothing for footage.
    await press(page, face(page, 'asset:spare'), await at(pic(page, 'scene:s2'), 0.5));
    await expect(page.locator('.video-canvas-card.is-target')).toHaveCount(1);
    await page.keyboard.press('Escape');
    await expect(stage).not.toHaveClass(/\bis-dragging\b/);
    await page.mouse.up();
    const board = await boxOf(page.locator('#video-canvas-viewport'));
    await press(page, face(page, 'asset:spare'), { x: board.x + board.width / 2, y: board.y + 30 });
    await page.mouse.up();
    await settled(page);
    await expect(page.locator('.video-canvas-card', { hasText: /To be remade|ستُعاد/ })).toHaveCount(0);
    await expect(note(page)).toBeHidden();

    // A shot dropped on the near half of another goes before it, on the far half after it.
    await press(page, face(page, 'scene:s5'), await at(pic(page, 'scene:s2'), 0.2));
    await page.screenshot({ path: testInfo.outputPath(`layout-order-${lang}.png`) });
    await page.mouse.up();
    await expect.poll(order).toEqual(['s1', 's5', 's2', 's3', 's4', 's6']);
    await settled(page);
    await press(page, face(page, 'scene:s1'), await at(pic(page, 'scene:s6'), 0.85));
    await page.mouse.up();
    await expect.poll(order).toEqual(['s5', 's2', 's3', 's4', 's6', 's1']);
    await settled(page);

    // Dropped back where it was, or let go with Escape, it has not moved.
    await press(page, face(page, 'scene:s3'), await at(pic(page, 'scene:s3'), 0.6));
    await page.mouse.up();
    await press(page, face(page, 'scene:s3'), await at(pic(page, 'scene:s1'), 0.2));
    await page.keyboard.press('Escape');
    await page.mouse.up();
    await settled(page);
    expect(order()).toEqual(['s5', 's2', 's3', 's4', 's6', 's1']);

    // Out of the film it is kept beside it, and goes back where it is dropped.
    await press(page, face(page, 'scene:s4'), await at(pic(page, 'shot:beside'), 0.5));
    await page.mouse.up();
    await expect.poll(order).toEqual(['s5', 's2', 's3', 's6', 's1']);
    await settled(page);
    await expect(page.locator('.video-canvas-card.is-spare')).toHaveCount(2);
    await press(page, page.locator('.video-canvas-card.is-spare[data-key^="removed:"] .video-canvas-face'), await at(pic(page, 'scene:s2'), 0.2));
    await page.mouse.up();
    await expect.poll(order).toEqual(['s5', 's4', 's2', 's3', 's6', 's1']);
    await settled(page);

    // The same moves without a pointer, from the shot's menu.
    const choose = async (key: string, item: string) => {
      await face(page, key).focus();
      await page.keyboard.press('Enter');
      await note(page).locator('[data-action="note-menu"]').focus();
      await page.keyboard.press('Enter');
      await page.locator('.context-menu-item', { hasText: item }).click();
    };
    const words = lang === 'en' ? ['Move earlier', 'Move later', 'Take out of the video'] : await page.evaluate(() => ['move_earlier', 'move_later', 'take_out'].map((key) => (window as any).t(`video_canvas.${key}`)));
    await choose('scene:s4', words[0]);
    await expect.poll(order).toEqual(['s4', 's5', 's2', 's3', 's6', 's1']);
    await choose('scene:s4', words[1]);
    await expect.poll(order).toEqual(['s5', 's4', 's2', 's3', 's6', 's1']);
    await choose('scene:s6', words[2]);
    await expect.poll(order).toEqual(['s5', 's4', 's2', 's3', 's1']);
  });
}

// U10: the note for the first shot sits beside the last column. A visible
// player behind it is of no use if a press reaches the note instead.
test('the last column can play while the note for another shot stays open', async ({ orkas: app }) => {
  const { page, order } = await show(app, filmOf(6, { width: 960, height: 540 }), { width: 1920, height: 1080 });
  const before = order();
  await page.locator('#video-canvas-zoom-fit').click();
  await settled(page);
  await face(page, 'scene:s1').press('Enter');
  await settled(page);
  const prompt = note(page).locator('[data-commit=prompt]');
  await expect(prompt).toHaveValue('The lamp, take 1');
  for (const key of ['scene:s3', 'scene:s6']) {
    const card = page.locator(`.video-canvas-card[data-key="${key}"]`);
    const play = card.locator('.video-canvas-play');
    await expect(play).toBeInViewport();
    await play.click();
    await expect(play).toHaveAttribute('aria-label', /^Pause/);
    await expect(card.locator('.video-canvas-solo')).toHaveCount(1);
    await expect(prompt).toHaveValue('The lamp, take 1');
  }
  expect(order()).toEqual(before);
});
