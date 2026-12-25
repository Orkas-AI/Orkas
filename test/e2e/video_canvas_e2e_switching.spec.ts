import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { expect, OrkasTestApp, test } from './fixtures/orkas';
import {
  adoptCut, canvasParts, createCanvasTask, dragTo, encode, enterTask, noteDelivered, openCanvas, seedFilm, type SeedFilm,
} from './fixtures/video-canvas';

// One production with two cuts of the same work, whose shots go by the same names: a change belongs to
// the cut it was made in, also when the user looks at the other one before it is saved.

test.describe.configure({ timeout: process.platform === 'win32' ? 300_000 : 180_000 });

const LAMP: SeedFilm = {
  label: 'Long cut', current: true, width: 640, height: 360,
  assets: [
    { id: 'photo', label: 'Front photo.png', source: 'testsrc2' },
    { id: 'phone', kind: 'video', label: 'Phone clip.mp4', source: 'testsrc', sec: 6 },
  ],
  scenes: ['one', 'two', 'three'].map((id) => ({ id, asset: 'phone', sec: 2, design: { purpose: `Part ${id}` } })),
  versions: [{ id: 'v1', source: 'testsrc2' }],
};
const SHORT = ['three', 'one', 'four'];

/** Release the real local change after the test switches to another canvas. */
async function holdCanvasChanges(app: OrkasTestApp) {
  await app.electronApp!.evaluate(({ ipcMain }) => {
    type Request = { channel?: string };
    const invoke = (ipcMain as any)._invokeHandlers.get('orkas.invoke');
    if (typeof invoke !== 'function') throw new Error('Application IPC handler unavailable');
    const pending = new Map<string, { ready: Promise<void>; release: () => void }>();
    const received = new Map<string, number>();

    ipcMain.removeHandler('orkas.invoke');
    ipcMain.handle('orkas.invoke', async (event, request: Request) => {
      const name = request?.channel || '';
      received.set(name, (received.get(name) ?? 0) + 1);
      await pending.get(name)?.ready;
      return invoke(event, request);
    });

    (globalThis as any).__cutChanges = {
      hold(name: string) {
        let release = () => {};
        const ready = new Promise<void>(resolve => { release = resolve; });
        pending.set(name, { ready, release });
      },
      release(name: string) {
        pending.get(name)?.release();
        pending.delete(name);
      },
      count: (name: string) => received.get(name) ?? 0,
    };
  });
  return {
    hold: (name: string) => app.electronApp!.evaluate((_electron, channel) => (globalThis as any).__cutChanges.hold(channel), name),
    release: (name: string) => app.electronApp!.evaluate((_electron, channel) => (globalThis as any).__cutChanges.release(channel), name),
    count: (name: string) => app.electronApp!.evaluate((_electron, channel) => (globalThis as any).__cutChanges.count(channel), name),
  };
}

async function openCuts(app: OrkasTestApp) {
  const page = app.page!;
  const task = await createCanvasTask(app, 'Two cuts');
  const film = await seedFilm(app, task.workspace, LAMP);
  // The second cut stands beside the first, with a version of its own.
  const short = path.join(film.production, 'videos/short');
  mkdirSync(short, { recursive: true });
  writeFileSync(path.join(short, 'index.html'), readFileSync(path.join(film.video, 'index.html'), 'utf8')
    .replace('data-composition-id="main"', 'data-composition-id="short"').replace('data-scene-id="two"', 'data-scene-id="four"'));
  writeFileSync(path.join(short, 'manifest.json'), JSON.stringify({
    schema_version: 4, id: 'short', label: 'Short cut', canvas: { width: 640, height: 360, fps: 30 },
    scenes: SHORT.map((id) => ({ id, design: { purpose: `Short ${id}` }, clips: [{ id: `${id}-clip`, asset: 'phone', in: 0, dur: 2 }] })),
  }));
  const versions = path.join(film.production, 'versions.json');
  const { versions: rows } = JSON.parse(readFileSync(versions, 'utf8'));
  writeFileSync(versions, JSON.stringify({ versions: [{ ...rows[0], video_id: 'short', path: 'versions/short-v1.mp4', shipped_at: '2026-11-04T00:00:00Z' }, ...rows] }));
  await encode(app, [{ file: path.join(film.production, 'versions/short-v1.mp4'), kind: 'video', source: 'smptebars', sec: 6, width: 640, height: 360 }]);
  await adoptCut(app, film.production, 'short');
  await noteDelivered(app, film.production, 'short');
  const services = await holdCanvasChanges(app);
  await enterTask(app, task.cid);
  await openCanvas(page, { width: 1760, height: 1000 });
  const parts = canvasParts(page);
  const scenesOf = (video: string) => JSON.parse(readFileSync(path.join(film.production, 'videos', video, 'manifest.json'), 'utf8')).scenes as any[];
  await expect(parts.card('scene:two')).toBeVisible();
  return {
    page, task, film, services, ...parts, scenesOf,
    order: (video: string) => scenesOf(video).map((scene) => scene.id),
    /** The shots on the board in the order they are in the film, new ones among them. */
    shown: () => page.locator('.video-canvas-card.is-shot:not(.is-spare)').evaluateAll((cards) => cards
      .map((card) => ({ key: (card as HTMLElement).dataset.key!, box: card.getBoundingClientRect() }))
      .sort((a, b) => a.box.top - b.box.top || a.box.left - b.box.left).map(({ key }) => (key.startsWith('draft:') ? 'new' : key.replace('scene:', '')))),
    look: async (label: string) => {
      await page.locator('#video-canvas-production .ai-select-trigger').click();
      await page.locator('.ai-select-popover:visible .ai-select-item', { hasText: label }).click();
      await expect(page.locator('#video-canvas-production .ai-select-trigger')).toContainText(label);
    },
    choose: async (item: string) => {
      await parts.act('note-menu').click();
      await page.locator('.context-menu-item', { hasText: item }).click();
    },
    addShot: () => page.locator('[data-action="shot-add"]').first().click(),
  };
}

test('a shot taken out while the other cut is opened leaves that cut\'s new shot in its place', async ({ orkas: app }) => {
  const { face, note, services, order, shown, look, choose, addShot, page } = await openCuts(app);
  await look('Short cut');
  await addShot();
  await expect.poll(shown).toEqual(['three', 'one', 'four', 'new']);
  await page.keyboard.press('Escape');
  await look('Long cut');
  await expect.poll(shown).toEqual(['one', 'two', 'three']);
  await face('scene:two').click();
  await services.hold('videoCanvas.edit');
  await choose('Take out of the video');
  await expect.poll(async () => await services.count('videoCanvas.edit')).toBe(1);
  await look('Short cut');
  await services.release('videoCanvas.edit');
  await expect.poll(() => order('main')).toEqual(['one', 'three']);
  await page.waitForTimeout(800);
  expect(order('short')).toEqual(SHORT);
  expect(await shown()).toEqual(['three', 'one', 'four', 'new']);
  await expect(note).toBeHidden();
  await look('Long cut');
  await expect.poll(shown).toEqual(['one', 'three']);
});

test('a shot put back at a place goes there when the other cut is opened meanwhile', async ({ orkas: app }) => {
  const { page, face, note, services, order, shown, look, choose } = await openCuts(app);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await face('scene:three').click();
  await choose('Take out of the video');
  await expect.poll(() => order('main')).toEqual(['one', 'two']);
  const spare = page.locator('.video-canvas-card.is-spare[data-key^="removed:"] .video-canvas-face');
  await expect(spare).toBeVisible();
  await page.waitForTimeout(600);
  await services.hold('videoCanvas.edit');
  await dragTo(page, spare, face('scene:one'), { at: 0.05 });
  await expect.poll(async () => await services.count('videoCanvas.edit')).toBe(2);
  await look('Short cut');
  await services.release('videoCanvas.edit');
  await expect.poll(() => order('main')).toEqual(['three', 'one', 'two']);
  await page.waitForTimeout(800);
  expect(order('short')).toEqual(SHORT);
  expect(await shown()).toEqual(SHORT);
  // The note of a shot of the first cut does not open over the second.
  await expect(note).toBeHidden();
  expect(errors).toEqual([]);
});

test('a new shot joins the cut it was added to, not the one opened before it was saved', async ({ orkas: app }) => {
  const { page, note, services, shown, look, addShot } = await openCuts(app);
  await services.hold('videoCanvas.draft');
  await addShot();
  await expect.poll(async () => await services.count('videoCanvas.draft')).toBe(1);
  await look('Short cut');
  await services.release('videoCanvas.draft');
  await page.waitForTimeout(1200);
  expect(await shown()).toEqual(SHORT);
  await expect(note).toBeHidden();
  await look('Long cut');
  await expect.poll(shown).toEqual(['one', 'two', 'three', 'new']);
});

test('a length stepped just before going to the other cut or another task is saved where it was set', async ({ orkas: app }) => {
  const { page, task, face, act, scenesOf, look } = await openCuts(app);
  const other = await createCanvasTask(app, 'Another task');
  const lengths = (video: string) => scenesOf(video).map((scene) => scene.clips[0].dur);
  await face('scene:one').click();
  await act('longer').click();
  await look('Short cut');
  await expect.poll(() => lengths('main')).toEqual([2.5, 2, 2]);
  await page.waitForTimeout(700);
  expect(lengths('short')).toEqual([2, 2, 2]);

  await face('scene:one').click();
  await act('shorter').click();
  await enterTask(app, other.cid);
  await expect.poll(() => lengths('short')).toEqual([2, 1.5, 2]);
  expect(lengths('main')).toEqual([2.5, 2, 2]);
  await enterTask(app, task.cid);
  await expect(page.locator('#video-canvas-toggle')).toBeVisible();
});
