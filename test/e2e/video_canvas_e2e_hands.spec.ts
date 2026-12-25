import path from 'node:path';

import { expect, OrkasTestApp, test } from './fixtures/orkas';
import {
  canvasParts, createCanvasTask, dragPanelTo, enterTask, openCanvas, seedFilm, type SeedFilm,
} from './fixtures/video-canvas';

// What a user does in between: a length set twice over, the keyboard alone, two presses, going
// elsewhere while something plays, and work kept in a folder with an unusual name.

test.describe.configure({ timeout: process.platform === 'win32' ? 300_000 : 180_000 });

const LAMP: SeedFilm = {
  label: 'Desk lamp', current: true, width: 640, height: 360,
  assets: [
    { id: 'photo', label: 'Front photo.png', source: 'testsrc2' },
    { id: 'phone', kind: 'video', label: 'Phone clip.mp4', source: 'testsrc', sec: 20 },
    { id: 'open-1', kind: 'video', label: 'Lamp turns on', source: 'smptehdbars', sec: 5, shot: 'open', prompt: 'A lamp turns on', refs: ['photo'] },
  ],
  scenes: [
    { id: 'open', asset: 'open-1', sec: 5, design: { purpose: 'Switch on' } },
    { id: 'own', asset: 'phone', sec: 20, design: { purpose: 'At home' } },
  ],
  versions: [{ id: 'v1', source: 'testsrc2' }],
};

async function openFilm(app: OrkasTestApp, film: SeedFilm = LAMP) {
  const page = app.page!;
  const task = await createCanvasTask(app, 'Lamp film');
  const made = await seedFilm(app, task.workspace, film);
  await enterTask(app, task.cid);
  await openCanvas(page, { width: 1760, height: 1000 });
  const parts = canvasParts(page);
  return {
    page, task, film: made, ...parts,
    clipOf: (id: string) => made.manifest().scenes.find((scene: { id: string }) => scene.id === id).clips[0],
    choose: async (item: string) => {
      await parts.act('note-menu').click();
      await page.locator('.context-menu-item', { hasText: item }).click();
    },
  };
}

test('a shot made longer and then trimmed keeps the trim without starting a generation', async ({ orkas: app }) => {
  const { face, note, act, bar, film, clipOf, choose } = await openFilm(app);
  const assets = film.ledger();
  const length = note.locator('.video-canvas-stepper > span');
  await face('scene:open').click();
  // Extending beyond the footage makes a new take necessary.
  await act('longer').click();
  await expect(length).toContainText('5.5');
  await expect(bar).toContainText('Shots to make: 1');
  await choose('Trim clip');
  await note.locator('[data-trim="to"]').fill('3');
  await act('trim-save').click();
  await expect.poll(() => clipOf('open').dur).toBe(3);
  await expect(length).toContainText('3');
  await expect(length).not.toContainText('5.5');
  await expect(bar).not.toContainText('Shots to make:');
  expect(film.ledger()).toEqual(assets);
});

test('trimming is done from the keyboard alone, and Escape leaves the page, then the note', async ({ orkas: app }) => {
  const { page, face, note, act, clipOf } = await openFilm(app);
  const inNote = () => note.evaluate((element) => element.contains(document.activeElement));
  const openTrim = async () => {
    await act('note-menu').focus();
    await page.keyboard.press('Enter');
    const trim = page.locator('.context-menu-item', { hasText: 'Trim clip' });
    for (let step = 0; step < 12 && !(await trim.evaluate((item) => item === document.activeElement)); step += 1) await page.keyboard.press('ArrowDown');
    await expect(trim).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(act('trim-save')).toBeVisible();
  };
  await face('scene:own').focus();
  await page.keyboard.press('Enter');
  await expect(note).toBeVisible();
  await openTrim();
  await expect.poll(inNote).toBe(true);
  await page.keyboard.press('Escape');
  await expect(act('trim-save')).toHaveCount(0);
  await expect(note).toBeVisible();
  await expect(act('note-menu')).toBeFocused();

  await openTrim();
  await note.locator('[data-trim="to"]').focus();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type('4');
  await page.keyboard.press('Tab');
  await expect(act('trim-save')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect.poll(() => clipOf('own').dur).toBe(4);
  await expect.poll(inNote).toBe(true);
  await page.keyboard.press('Escape');
  await expect(note).toBeHidden();
  await expect(face('scene:own')).toBeFocused();
});

test('going to another part of the app stops what plays, and the canvas is there on return', async ({ orkas: app }) => {
  const { page, screen, task } = await openFilm(app);
  const playing = () => page.locator('#video-canvas-panel video').evaluateAll((videos) => videos.filter((video) => !(video as HTMLVideoElement).paused).length);
  const away = async () => { await page.evaluate(() => (window as any).setView('agents')); await expect(page.locator('#video-canvas-panel')).toBeHidden(); };
  await page.locator('[data-action="film-play"]').click();
  await expect.poll(playing).toBe(1);
  await away();
  await expect.poll(playing).toBe(0);
  await enterTask(app, task.cid);
  await expect(screen).toBeVisible();
  await page.locator('.video-canvas-card[data-key="scene:own"] .video-canvas-play').click();
  await expect.poll(playing).toBe(1);
  await away();
  await expect.poll(playing).toBe(0);
});

test('the width the panel was dragged to is kept when it opens again and after a restart of the page', async ({ orkas: app }) => {
  const { page, task, panel } = await openFilm(app);
  const width = async () => Math.round((await panel.boundingBox())!.width);
  const first = await width();
  await dragPanelTo(page, first - 180);
  const dragged = await width();
  expect(Math.abs(dragged - (first - 180))).toBeLessThan(4);
  await page.locator('#video-canvas-close').click();
  await page.locator('#video-canvas-toggle').click();
  await expect.poll(width).toBe(dragged);
  // Closed first: a page going away under a playing surface leaves a graphics warning in the log.
  await page.locator('#video-canvas-close').click();
  await page.waitForTimeout(500);
  await page.reload();
  await page.waitForFunction(() => !!(window as any).VideoCanvas && !!(window as any).loadConversations);
  await enterTask(app, task.cid);
  await openCanvas(page, { width: 1760, height: 1000 });
  await expect.poll(width).toBe(dragged);
});

test('pressed twice, a download asks where once', async ({ orkas: app }) => {
  const { page, download, task, toast } = await openFilm(app);
  const saved = path.join(task.workspace, 'copy.mp4');
  await app.electronApp!.evaluate(({ dialog }, file) => {
    (globalThis as any).__asked = 0;
    (dialog as any).showSaveDialog = async () => { (globalThis as any).__asked += 1; await new Promise((resolve) => setTimeout(resolve, 600)); return { canceled: false, filePath: file }; };
  }, saved);
  await download.dblclick();
  await expect(toast('Saved').first()).toBeVisible();
  await page.waitForTimeout(800);
  expect(await app.electronApp!.evaluate(() => (globalThis as any).__asked)).toBe(1);
  // Cancelled, nothing is said and the next press asks again.
  await page.locator('.ui-toast').evaluateAll((toasts) => { toasts.forEach((node) => node.remove()); });
  await app.electronApp!.evaluate(({ dialog }) => { (dialog as any).showSaveDialog = async () => { (globalThis as any).__asked += 1; return { canceled: true }; }; });
  await download.click();
  await page.waitForTimeout(500);
  await expect(page.locator('.ui-toast')).toHaveCount(0);
  expect(await app.electronApp!.evaluate(() => (globalThis as any).__asked)).toBe(2);
});

test('files and folders named with # ? % and spaces show their pictures and play', async ({ orkas: app }) => {
  const { page, screen, face } = await openFilm(app, {
    ...LAMP, dir: 'C# demo 100%',
    assets: [
      { ...LAMP.assets[0], path: 'media/photo #1.png' },
      { ...LAMP.assets[1], path: 'media/phone 50% #2.mp4' },
      LAMP.assets[2],
    ],
    scenes: [...LAMP.scenes, { id: 'still', asset: 'photo', sec: 2, design: { purpose: 'The box' } }],
  });
  await expect.poll(() => screen.evaluate((video: HTMLVideoElement) => video.readyState)).toBeGreaterThan(0);
  await expect.poll(() => page.locator('.video-canvas-card[data-key="asset:photo"] img').evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0);
  await expect.poll(() => page.locator('.video-canvas-card[data-key="asset:phone"] video').evaluate((video: HTMLVideoElement) => video.readyState)).toBeGreaterThan(0);
  await expect(page.locator('.video-canvas-card .is-missing')).toHaveCount(0);
  const viewer = await app.openPreview(() => face('asset:photo').dblclick());
  await expect(viewer.locator('img').first()).toBeVisible();
  await app.closePreview(viewer);
});
