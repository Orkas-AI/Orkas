import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { composerText } from './fixtures/composer';
import { expect, type OrkasTestApp, test } from './fixtures/orkas';
import { adoptCut, atRest, canvasParts, createCanvasTask, dragTo, enterTask, observeCanvasWrites, openCanvas, pickModel, seedFilm, watchSends, whileAgentWorks, type SeedFilm } from './fixtures/video-canvas';

test.describe.configure({ timeout: process.platform === 'win32' ? 300_000 : 180_000 });

const versionsOf = (production: string) => {
  const file = path.join(production, 'versions.json');
  return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')).versions as unknown[]).length : 0;
};

/** Open a saved cut and exercise the actual local canvas. */
async function openFilm(app: OrkasTestApp, film: SeedFilm, offer = false) {
  const page = app.page!;
  const sent = await watchSends(page);
  const task = await createCanvasTask(app, 'Lamp film');
  const made = await seedFilm(app, task.workspace, film);
  const services = offer ? await observeCanvasWrites(app, { offer, film: made }) : undefined;
  await enterTask(app, task.cid);
  await openCanvas(page, { width: 1760, height: 1000 });
  return {
    page, task, sent, services, film: made, ...canvasParts(page),
    versions: () => versionsOf(made.production),
    order: () => made.manifest().scenes.map((scene: { id: string }) => scene.id) as string[],
    clipOf: (id: string) => made.manifest().scenes.find((scene: { id: string }) => scene.id === id)?.clips?.[0],
  };
}

const LAMP: SeedFilm = {
  label: 'Desk lamp', product: null,
  assets: [
    { id: 'photo', label: 'Front photo.png', source: 'testsrc2' },
    { id: 'phone', kind: 'video', label: 'Phone clip.mp4', source: 'testsrc', sec: 3 },
    { id: 'open-1', kind: 'video', label: 'Lamp turns on', source: 'smptehdbars', sec: 3, shot: 'open', prompt: 'A lamp turns on', refs: ['photo'] },
  ],
  scenes: [
    { id: 'open', asset: 'open-1', design: { purpose: 'Switch on' }, text: { headline: { value: 'A bright idea' } } },
    { id: 'own', asset: 'phone', design: { purpose: 'At home' } },
  ],
};

test('a film that cannot be put together says so and can go to the Agent, and one that can again is', async ({ orkas: app }, testInfo) => {
  const { page, sent, film, bar, card, face, note, act, field, update, versions } = await openFilm(app, { ...LAMP, current: true, versions: [{ id: 'v1', source: 'testsrc2' }] });
  const refresh = () => page.evaluate('VideoCanvas.refresh()');
  const clip = path.join(film.production, 'media/phone.mp4');
  const bytes = readFileSync(clip);
  await face('scene:open').click();
  await field('text').fill('A brighter idea');
  await page.keyboard.press('Enter');
  await expect(bar).toContainText('Changes: 1');

  // The user moved a clip's file away.
  rmSync(clip);
  await update.click();
  await expect(bar).toContainText("This video couldn't be updated.", { timeout: 60_000 });
  // It says why, on the bar, the shot and its note, which has the way out.
  const gone = 'This picture’s file can’t be found';
  await expect(bar).toContainText('Picture file not found: Shot 2');
  await expect(card('scene:own')).toContainText(gone);
  await expect(card('scene:own')).not.toContainText('Nothing written');
  await expect(card('scene:open')).not.toContainText(gone);
  await face('scene:own').click();
  await expect(note.locator('.video-canvas-remark.is-warn')).toHaveText(gone);
  await expect(act('use-add')).toBeEnabled();
  await page.screenshot({ path: testInfo.outputPath('journey-render-failed.png') });
  expect(versions()).toBe(1);
  // A frame of the last version still shows what the shot was.
  const run = path.join(film.production, 'preview/main/1');
  mkdirSync(run, { recursive: true });
  copyFileSync(path.join(film.production, 'media/photo.png'), path.join(run, '02-own-end.png'));
  await refresh();
  await expect(card('scene:own').locator('img')).toBeVisible();
  await expect(card('scene:own').locator('.video-canvas-mark')).toHaveText(gone);
  await page.screenshot({ path: testInfo.outputPath('journey-render-failed-frame.png') });
  await bar.locator('[data-action="fix-with-agent"]').click();
  await expect(page.locator('#chat-input')).toBeFocused();
  expect(await composerText(page.locator('#chat-input'))).toMatch(/^The video "Desk lamp" couldn't be updated on the canvas \(E_\w+\)\. Please fix it and deliver it again\./);
  expect(await sent()).toEqual([]);

  // Back where it was, the same button is enough.
  writeFileSync(clip, bytes);
  await refresh();
  await expect(card('scene:own')).not.toContainText(gone);
  await expect(bar).not.toContainText('Picture file not found');
  await expect(bar).toContainText("This video couldn't be updated.");
  await update.click();
  await expect(bar).toContainText('Version 2 is ready', { timeout: 90_000 });
  expect(versions()).toBe(2);
});

test('the Agent can be stopped from the canvas, which is the user\'s again', async ({ modelOrkas: app }, testInfo) => {
  const { page, task, bar, panel, face, field, film } = await openFilm(app, { ...LAMP, current: true, versions: [{ id: 'v1', source: 'testsrc2' }] });
  await whileAgentWorks(app, task.cid, async () => {
    await expect(panel).toHaveClass(/\bis-read-only\b/);
    await expect(bar).toContainText('Agent working, view only');
    // It is not making shots: every one is there.
    await expect(bar).not.toContainText('shots made');
    await page.screenshot({ path: testInfo.outputPath('journey-agent-works.png') });
    await bar.locator('[data-action="stop"]').click();
    await expect(panel).not.toHaveClass(/\bis-read-only\b/, { timeout: 30_000 });
  });
  await expect(bar).toContainText('Version 1 is ready');
  await face('scene:open').click();
  await field('text').fill('A brighter idea');
  await page.keyboard.press('Enter');
  await expect.poll(() => film.manifest().scenes[0].text.headline.value).toBe('A brighter idea');
  await expect(bar).toContainText('Changes: 1');
});

test('a film is first made with the shots added to it, and one that fails is not left out unseen', async ({ orkas: app }, testInfo) => {
  const { page, services, bar, card, face, words, note, update, toast, versions, order, clipOf } = await openFilm(app, LAMP, true);
  const drafts = page.locator('.video-canvas-card.is-shot[data-key^="draft:"]');
  const add = async (text: string) => {
    await page.locator('[data-action="shot-add"]').click();
    await expect(words).toBeFocused();
    if (text) await page.keyboard.type(text);
    return (await drafts.last().getAttribute('data-key'))!.slice('draft:'.length);
  };

  // One with nothing written is not paid for: pressing goes to its words and says so.
  await expect(bar).toContainText('Not made into a video yet.');
  const id = await add('');
  await expect(bar).toContainText('Nothing written for this shot yet');
  await update.click();
  await expect(toast('First write what this shot shows.')).toBeVisible();
  await expect(words).toBeFocused();
  await page.keyboard.type('A hand reaches for the switch');
  await pickModel(page, 'Configured test service');
  await expect(bar).toContainText('Shots to make: 1 · your own service account');

  // Not made, the first version waits for it rather than going out without it.
  await services!.failShots(id);
  await update.click();
  await page.locator('.ui-dialog-overlay.open [data-act="ok"]').click();
  await expect(toast('Shots not made: 1')).toBeVisible();
  await expect(card(`draft:${id}`)).toContainText('Not made');
  await expect(bar).toContainText('Not made into a video yet.');
  await expect(bar).toContainText('Shots to make: 1 · your own service account');
  expect(versions()).toBe(0);
  await face(`draft:${id}`).click();
  await expect(note).toContainText("The new shot couldn't be made");
  await expect(words).toHaveValue('A hand reaches for the switch');
  await page.screenshot({ path: testInfo.outputPath('journey-first-not-made.png') });

  // Moved to the front it opens the film once it is made.
  await dragTo(page, face(`draft:${id}`), face('scene:open'), { at: 0.1 });
  await expect.poll(async () => (await card('scene:open').boundingBox())!.x - (await card(`draft:${id}`).boundingBox())!.x).toBeGreaterThan(0);
  await services!.failShots();
  await update.click();
  await page.locator('.ui-dialog-overlay.open [data-act="ok"]').click();
  await expect(bar).toContainText('Version 1 is ready', { timeout: 90_000 });
  expect(versions()).toBe(1);
  await expect(drafts).toHaveCount(0);
  expect(order()).toHaveLength(3);
  expect(order().slice(1)).toEqual(['open', 'own']);
  expect(clipOf(order()[0]).asset).toMatch(/^configured-result-/);

  // Nothing is left to do, however often it is asked for.
  await expect(bar).not.toContainText('Changes');
  await page.screenshot({ path: testInfo.outputPath('journey-first-made.png') });
});

// Reported 2026-12-23: a new shot left on Auto was sent to a video model, in a film whose plan drew
// everything in code, and was refused. Auto is not a model: VideoStudio decides.
test('a new shot on Auto goes to VideoStudio, after the shots with a model are made', async ({ modelOrkas: app }, testInfo) => {
  const { page, sent, services, film, bar, card, face, note, act, words, update, versions, order, clipOf } = await openFilm(app, { ...LAMP, current: true, versions: [{ id: 'v1', source: 'testsrc2' }] }, true);
  const drafts = page.locator('.video-canvas-card.is-shot[data-key^="draft:"]');
  await page.locator('[data-action="shot-add"]').click();
  await expect(words).toBeFocused();
  await page.keyboard.type('A hand reaches for the switch');
  await expect(act('settings')).toHaveText('Auto');
  await atRest(drafts);
  await dragTo(page, face('asset:photo'), drafts.locator('.video-canvas-face'));
  await expect(note.locator('.video-canvas-use')).toHaveCount(1);
  const id = (await drafts.getAttribute('data-key'))!.slice('draft:'.length);
  await dragTo(page, face(`draft:${id}`), face('scene:own'), { at: 0.1 });
  await atRest(drafts);
  await expect(bar).toContainText('Changes: 1');
  await expect(bar).toContainText('The Agent makes these in the chat');
  await expect(bar).not.toContainText('credits');

  // The configured offer includes only the shot the service will remake.
  await face('scene:open').click();
  await act('redo').click();
  await expect(bar).toContainText('Shots to make: 1 · your own service account · The Agent makes these in the chat');
  await page.screenshot({ path: testInfo.outputPath('journey-auto-shot.png') });
  await update.click();
  await page.locator('.ui-dialog-overlay.open [data-act="ok"]').click();
  await expect.poll(async () => (await sent()).length, { timeout: 30_000 }).toBe(1);
  expect((await sent())[0]).toBe([
    '@VideoStudio Please add new shots to the video "Desk lamp", then update it:',
    `- Shot 2 (use the id ${id}), about 5 s: A hand reaches for the switch`,
    '  Use the footage "Front photo.png" (photo)',
    'How each is made is up to you: drawn in code or generated. Leave everything else as it is.',
  ].join('\n'));
  expect((await services!.made()).map((call: { channel: string }) => call.channel)).toEqual(['videoCanvas.redo']);
  expect(clipOf('open').asset).toMatch(/^configured-result-/);
  // The version is VideoStudio's to put together, with the shot in it.
  expect(versions()).toBe(1);
  await expect(card(`draft:${id}`)).toBeVisible();

  // It draws the shot as the scene of that id, whose card takes the place of the user's.
  await expect(page.locator('#chat-history .chat-message.assistant [data-role="final"]')).toBeVisible({ timeout: 30_000 });
  const manifest = film.manifest();
  manifest.scenes.splice(1, 0, { id, duration: 2, design: { need: 'graphics' }, text: { headline: { value: 'Click' } } });
  film.writeManifest(manifest);
  await adoptCut(app, film.production);
  await page.evaluate('VideoCanvas.refresh()');
  await expect(card(`scene:${id}`)).toBeVisible();
  await expect(drafts).toHaveCount(0);
  expect(order()).toEqual(['open', id, 'own']);
  expect(JSON.parse(readFileSync(path.join(film.production, 'canvas.json'), 'utf8')).drafts ?? {}).toEqual({});
  await expect(bar).toContainText('Changes:');
  await page.screenshot({ path: testInfo.outputPath('journey-auto-shot-made.png') });
});
