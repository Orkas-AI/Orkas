import { existsSync } from 'node:fs';
import path from 'node:path';

import { expect, test } from './fixtures/orkas';
import { canvasParts, createCanvasTask, enterTask, observeCanvasWrites, openCanvas, pickModel, seedFilm, type SeedFilm } from './fixtures/video-canvas';

test.describe.configure({ timeout: process.platform === 'win32' ? 300_000 : 180_000 });

const LAMP: SeedFilm = {
  label: 'Desk lamp', current: true, width: 640, height: 360,
  assets: [
    { id: 'opening', kind: 'video', label: 'Lamp turns on', source: 'testsrc2', sec: 3, shot: 'open', prompt: 'A lamp turns on' },
    { id: 'detail', kind: 'video', label: 'Close-up', source: 'smptehdbars', sec: 3, shot: 'detail', prompt: 'The dial' },
  ],
  scenes: [
    { id: 'open', asset: 'opening', sec: 1, design: { purpose: 'Open' } },
    { id: 'detail', asset: 'detail', sec: 1, design: { purpose: 'Detail' } },
    { id: 'end', asset: 'opening', sec: 1, design: { purpose: 'End' } },
  ],
  versions: [{ id: 'v1', source: 'testsrc2' }],
};

for (const failed of [false, true]) {
  test(`confirms configured requests once and preserves shared footage on failure: ${failed}`, async ({ orkas: app }, testInfo) => {
    const page = app.page!;
    const task = await createCanvasTask(app, 'Desk lamp');
    const film = await seedFilm(app, task.workspace, LAMP);
    const writes = await observeCanvasWrites(app, { offer: true, film });
    await enterTask(app, task.cid);
    await openCanvas(page, { width: 1760, height: 1000 });
    const { bar, card, face, update, words } = canvasParts(page);
    await face('scene:open').click();
    await words.fill('A closer view of the dial');
    await face('scene:detail').click();
    await words.fill('The dial from below');
    await expect(bar).toContainText('Shots to make: 2');
    await expect(bar).toContainText('your own service account');
    if (failed) await writes.failShots('opening');
    await update.click();
    const modal = page.locator('.ui-dialog-overlay.open');
    await expect(modal).toContainText('your own service account');
    expect(await writes.made()).toEqual([]);
    await page.screenshot({ path: testInfo.outputPath('configured-requests.png') });
    await modal.locator('[data-act="ok"]').click();
    const clips = () => film.manifest().scenes.map((scene: { clips: { asset: string }[] }) => scene.clips[0].asset);
    await expect.poll(clips, { timeout: 30_000 }).toEqual([
      failed ? 'opening' : expect.stringMatching(/^configured-result-/),
      expect.stringMatching(/^configured-result-/),
      failed ? 'opening' : expect.stringMatching(/^configured-result-/),
    ]);
    expect(clips()[0]).toBe(clips()[2]);
    expect((await writes.made()).map((call: { payload: { asset: string } }) => call.payload.asset).sort())
      .toEqual(['detail', 'opening']);
    if (failed) await expect(card('scene:open')).toContainText('Not made');
    await expect.poll(() => existsSync(path.join(film.production, 'versions/main-v2.mp4')), { timeout: 90_000 }).toBe(true);
    await expect.poll(async () => (await writes.calls('videoCanvas.render')).length).toBe(1);
    await writes.restore();
  });
}

test('retains a completed configured shot when placement fails and later adds it without remaking it', async ({ orkas: app }, info) => {
  const page = app.page!;
  const task = await createCanvasTask(app, 'Desk lamp');
  const film = await seedFilm(app, task.workspace, LAMP);
  const writes = await observeCanvasWrites(app, { offer: true, film });
  await enterTask(app, task.cid);
  await openCanvas(page, { width: 1760, height: 1000 });
  const { act, bar, field, update } = canvasParts(page);
  await page.locator('[data-action="shot-add"]').click();
  await expect(field('draft')).toBeFocused();
  await page.keyboard.insertText('A hand reaches for the switch.');
  await pickModel(page, 'Configured test service');
  await expect(bar).toContainText('your own service account');
  await writes.refuse('add_scene');
  await update.click();
  await page.locator('.ui-dialog-overlay.open [data-act="ok"]').click();
  await expect(page.locator('.ui-toast', { hasText: "The shot was made and kept, but it couldn't be put in the video." })).toBeVisible();
  await page.screenshot({ path: info.outputPath('configured-shot-kept.png') });
  const scenes = () => film.manifest().scenes.map((scene: { id: string }) => scene.id);
  expect(scenes()).toEqual(['open', 'detail', 'end']);
  expect(existsSync(path.join(film.production, 'versions/main-v2.mp4'))).toBe(false);
  const saved = film.ledger().find(row => row.id.startsWith('configured-result-'));
  expect(saved?.prompt).toBe('A hand reaches for the switch.');
  await writes.refuse();
  const spare = page.locator('.video-canvas-card.is-spare', { hasText: 'A hand reaches for the switch.' });
  await spare.locator('.video-canvas-face').click();
  await act('put-back').click();
  await expect.poll(scenes).toHaveLength(4);
  expect(await writes.made()).toHaveLength(1);
  expect(await writes.calls('videoCanvas.render')).toHaveLength(0);
});

test('stopping before render keeps configured results and offers the next version after restart', async ({ orkas: app }) => {
  const page = app.page!;
  const task = await createCanvasTask(app, 'Desk lamp');
  const film = await seedFilm(app, task.workspace, LAMP);
  const writes = await observeCanvasWrites(app, { offer: true, film });
  await enterTask(app, task.cid);
  await openCanvas(page, { width: 1760, height: 1000 });
  const { bar, face, update, words } = canvasParts(page);
  await face('scene:open').click();
  await words.fill('A closer view of the dial');
  await face('scene:detail').click();
  await words.fill('The dial from below');
  await expect(bar).toContainText('Shots to make: 2');
  await writes.hold('provider-result');
  try {
    await update.click();
    await page.locator('.ui-dialog-overlay.open [data-act="ok"]').click();
    await expect.poll(async () => (await writes.made()).length).toBe(2);
    await bar.locator('[data-action="stop"]').click();
  } finally {
    await writes.release('provider-result');
  }
  await expect.poll(() => film.ledger().filter(row => row.id.startsWith('configured-result-')).length).toBe(2);
  await expect(update).toBeEnabled();
  expect(await writes.calls('videoCanvas.render')).toHaveLength(0);
  expect(existsSync(path.join(film.production, 'versions/main-v2.mp4'))).toBe(false);
  await writes.restore();
  await app.relaunch();
  const restarted = app.page!;
  await enterTask(app, task.cid);
  await openCanvas(restarted, { width: 1760, height: 1000 });
  const pending = canvasParts(restarted);
  await expect(pending.bar).toContainText('There are changes the video doesn’t have yet');
  await pending.update.click();
  await expect(pending.bar).toContainText('Version 2 is ready', { timeout: 120_000 });
});
