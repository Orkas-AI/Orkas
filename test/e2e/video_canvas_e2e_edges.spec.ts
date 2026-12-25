import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { expect, OrkasTestApp, test } from './fixtures/orkas';
import { chartWords, editRepeatedLabel } from '../helpers/video-canvas';
import {
  canvasParts, createCanvasTask, enterTask, openCanvas, pickModel, seedFilm, observeCanvasWrites, type SeedFilm,
} from './fixtures/video-canvas';

// The canvas where things go wrong or grow large: changes that cannot be saved, more files than it
// takes at once, a hurried hand, and a long film.
test.describe.configure({ timeout: process.platform === 'win32' ? 300_000 : 180_000 });

const LAMP: SeedFilm = {
  label: 'Desk lamp', current: true,
  assets: [
    { id: 'photo', label: 'Front photo.png', source: 'testsrc2' },
    { id: 'open-1', kind: 'video', label: 'Lamp turns on', source: 'smptehdbars', sec: 3, shot: 'open', prompt: 'A lamp turns on', refs: ['photo'] },
  ],
  scenes: [
    { id: 'open', asset: 'open-1', sec: 2, design: { purpose: 'Switch on' }, text: { headline: { value: 'A bright idea' } } },
    { id: 'end', sec: 2, design: { purpose: 'Price' }, text: { amount: { value: '$29' } } },
  ],
  versions: [{ id: 'v1', source: 'testsrc2' }],
};
const NOT_SAVED = "Your words aren't saved yet. Try again.";

async function openFilm(app: OrkasTestApp, film: SeedFilm = LAMP) {
  const page = app.page!;
  const task = await createCanvasTask(app, 'Lamp film');
  const made = await seedFilm(app, task.workspace, film);
  const services = await observeCanvasWrites(app, { offer: true });
  await enterTask(app, task.cid);
  await openCanvas(page, { width: 1760, height: 1000 });
  return { page, task, services, film: made, ...canvasParts(page) };
}

// Reported 2026-12-23 on the Web, where the network can go: here a full disk or a file that is held does it.
test('words of a new shot that cannot be saved are said and kept, and nothing is made without them', async ({ orkas: app }, testInfo) => {
  const { page, task, services, film, bar, words, face, update, toast } = await openFilm(app);
  const stored = () => (Object.values(JSON.parse(readFileSync(path.join(film.production, 'canvas.json'), 'utf8')).drafts) as any[])[0].prompt;
  await page.locator('[data-action="shot-add"]').click();
  await expect(words).toBeFocused();
  await words.fill('A cat on the desk');
  await expect.poll(stored).toBe('A cat on the desk');
  await pickModel(page, 'Configured test service');
  await expect(bar).toContainText('your own service account');

  await services.refuse('draft:update');
  await words.fill('A dog on the desk');
  await expect(toast(NOT_SAVED)).toHaveCount(1);
  await expect(bar).toContainText(NOT_SAVED);
  await page.screenshot({ path: testInfo.outputPath('edges-words-not-saved.png') });
  await expect(toast(NOT_SAVED)).toHaveCount(0, { timeout: 15_000 });
  await update.click();
  await expect(toast(NOT_SAVED)).toHaveCount(1);
  await expect(update).toBeEnabled();
  expect(await services.made()).toEqual([]);
  expect(await services.calls('videoCanvas.render')).toEqual([]);
  expect(stored()).toBe('A cat on the desk');

  // They are still there after looking at another shot, and after working on another task.
  const draft = page.locator('.video-canvas-card[data-key^="draft:"] .video-canvas-face');
  await face('scene:open').click();
  await expect(words).toHaveValue('A lamp turns on');
  await draft.click();
  await expect(words).toHaveValue('A dog on the desk');
  const other = await createCanvasTask(app, 'Something else');
  await enterTask(app, other.cid);
  await services.refuse();
  expect(stored()).toBe('A cat on the desk');
  await enterTask(app, task.cid);
  await openCanvas(page, { width: 1760, height: 1000 });
  await expect.poll(stored).toBe('A dog on the desk');
  await draft.click();
  await expect(words).toHaveValue('A dog on the desk');
  await expect(bar).not.toContainText(NOT_SAVED);
  await services.restore();
});

// Reported 2026-12-23: the screen kept a change that was refused, or dropped the words of it.
test('every refused change is said, and the film on screen stays the one on disk', async ({ orkas: app }, testInfo) => {
  const { page, services, film, bar, note, act, field, face, menu, toast } = await openFilm(app, {
    ...LAMP,
    product: { name: 'Desk lamp', facts: [{ id: 'price', text: '$29', source: 'page' }], images: ['photo'] },
    assets: [...LAMP.assets, { id: 'side', label: 'Side photo.png', source: 'smptebars' }],
  });
  const FAILED = "That didn't work. Try again.";
  const NO_PLACE = "The shot's place wasn't saved. Try again.";
  const canvasFile = path.join(film.production, 'canvas.json');
  const stored = () => JSON.stringify([film.manifest().scenes, film.ledger().map((row) => row.id), existsSync(canvasFile) && JSON.parse(readFileSync(canvasFile, 'utf8'))]);
  const onScreen = () => page.locator('.video-canvas-card').evaluateAll((cards) => cards
    .map((node) => ({ node: node as HTMLElement, at: node.getBoundingClientRect() }))
    .sort((a, b) => Math.round((a.at.top - b.at.top) / 40) || a.at.left - b.at.left)
    .map(({ node }) => `${node.classList.contains('is-spare') ? 'beside ' : ''}${node.dataset.key}`));
  // One new shot is in the film before anything goes wrong.
  await page.locator('[data-action="shot-add"]').click();
  await expect(field('draft')).toBeFocused();
  await page.keyboard.type('A cat on the desk');
  const drafts = page.locator('.video-canvas-card[data-key^="draft:"]');
  await expect(drafts).toContainText('A cat on the desk');
  const draft = drafts.locator('.video-canvas-face');
  const choose = async (face: { click: () => Promise<void> }, item: string) => {
    await face.click();
    await act('note-menu').click();
    await menu.filter({ hasText: item }).click();
  };
  const changes: { sends: string; says: string; make: () => Promise<unknown> }[] = [
    { sends: 'reorder', says: FAILED, make: () => choose(face('scene:open'), 'Move later') },
    { sends: 'layout', says: NO_PLACE, make: () => choose(draft, 'Move earlier') },
    { sends: 'layout', says: NO_PLACE, make: () => choose(draft, 'Take out of the video') },
    { sends: 'remove_scene', says: FAILED, make: () => choose(face('scene:end'), 'Take out of the video') },
    { sends: 'draft:create', says: FAILED, make: () => page.locator('[data-action="shot-add"]').click() },
    { sends: 'draft:remove', says: FAILED, make: () => choose(draft, 'Delete') },
    { sends: 'remove_asset', says: FAILED, make: () => choose(face('asset:side'), 'Delete') },
  ];
  await page.waitForTimeout(1000);
  const [before, disk] = [await onScreen(), stored()];
  for (const { sends, says, make } of changes) {
    await services.refuse(sends);
    await make();
    await expect(toast(says), sends).toHaveCount(1);
    await expect.poll(onScreen, { message: sends }).toEqual(before);
    expect(stored(), sends).toBe(disk);
    await page.locator('.ui-toast').evaluateAll((toasts) => { toasts.forEach((node) => node.remove()); });
  }

  // A dropdown shows a pick at once, and what there is once the pick was refused.
  await draft.click();
  await act('settings').click();
  const model = note.locator('[data-select="model"] .ai-select-trigger');
  await expect(model).toContainText('Auto');
  await services.refuse('draft:update');
  await model.click();
  await page.locator('.ai-select-popover:visible .ai-select-item', { hasText: 'Configured test service' }).click();
  await expect(toast(FAILED)).toHaveCount(1);
  await expect(model).toContainText('Auto');
  await act('note-back').click();

  // Words of a shot in the film are kept as those of a new one are, and hold the update back.
  await services.refuse('set_text');
  await face('scene:open').click();
  await field('text').fill('A brighter idea');
  await field('text').press('Enter');
  await expect(toast(NOT_SAVED)).toHaveCount(1);
  await expect(bar).toContainText(NOT_SAVED);
  await face('scene:end').click();
  await expect(field('text')).toHaveValue('$29');
  await face('scene:open').click();
  await expect(field('text')).toHaveValue('A brighter idea');
  await page.screenshot({ path: testInfo.outputPath('edges-shot-words-not-saved.png') });
  await bar.locator('[data-action="update"]').click();
  await page.waitForTimeout(500);
  expect(await services.made()).toEqual([]);
  expect(await services.calls('videoCanvas.render')).toEqual([]);
  await services.refuse();
  await field('text').click();
  await field('text').press('Enter');
  await expect.poll(() => film.manifest().scenes[0].text.headline.value).toBe('A brighter idea');
  await expect(bar).not.toContainText(NOT_SAVED);
  await expect(note).toBeVisible();
  await services.restore();
});

test('words changed on disk meanwhile are replaced only when the user saves again', async ({ orkas: app }) => {
  const { film, field, face, toast } = await openFilm(app);
  const line = () => film.manifest().scenes[0].text.headline.value;
  const change = (edit: (manifest: any) => void) => { const manifest = film.manifest(); edit(manifest); film.writeManifest(manifest); };
  await face('scene:open').click();
  await field('text').fill('Mine');
  change((manifest) => { manifest.scenes[0].text.headline.value = 'Theirs'; });
  await field('text').press('Enter');
  await expect(toast('These words were changed elsewhere. Save yours again to replace them.')).toHaveCount(1);
  await expect(field('text')).toHaveValue('Mine');
  expect(line()).toBe('Theirs');
  await field('text').press('Enter');
  await expect.poll(line).toBe('Mine');
  // A change somewhere else in the film is no reason to ask.
  await field('text').fill('Mine again');
  change((manifest) => { manifest.scenes[1].text.amount.value = '$39'; });
  await field('text').press('Enter');
  await expect.poll(line).toBe('Mine again');
  expect(film.manifest().scenes[1].text.amount.value).toBe('$39');
  await expect(toast('These words were changed elsewhere')).toHaveCount(1);
});

test('more files than it takes at once are counted, and those that fit come in', async ({ orkas: app }, testInfo) => {
  const { page, task, film, toast } = await openFilm(app);
  const picture = readFileSync(path.join(film.production, 'media/photo.png'));
  const files = Array.from({ length: 34 }, (_, index) => {
    const file = path.join(task.workspace, `view-${index}.png`);
    writeFileSync(file, picture);
    return file;
  });
  const notes = path.join(task.workspace, 'notes.xyz');
  writeFileSync(notes, 'not a picture');
  await page.evaluate(() => { const input = document.createElement('input'); input.type = 'file'; input.id = 'e2e-files'; input.multiple = true; document.body.append(input); });
  await page.locator('#e2e-files').setInputFiles([notes, ...files]);
  await page.evaluate(() => {
    const data = new DataTransfer();
    for (const file of (document.getElementById('e2e-files') as HTMLInputElement).files!) data.items.add(file);
    document.getElementById('video-canvas-viewport')!.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: data }));
  });
  await expect(toast('Files not added: 1. Use pictures, clips or sound files. Files not added: 3. Add up to 32 at a time.')).toBeVisible({ timeout: 30_000 });
  await page.screenshot({ path: testInfo.outputPath('edges-too-many-files.png') });
  const added = film.ledger().filter((row) => row.origin === 'upload' && String(row.id).startsWith('view-')).map((row) => row.id);
  expect(added).toEqual(Array.from({ length: 31 }, (_, index) => `view-${index}`));
});

test('a hurried hand adds one shot and starts one update, and an input method keeps its Enter', async ({ orkas: app }, testInfo) => {
  const { page, services, film, bar, field, face, update, act, menu } = await openFilm(app);
  const add = page.locator('[data-action="shot-add"]');
  await services.hold('videoCanvas.draft');
  await add.dblclick({ delay: 40 });
  await expect(add).toBeDisabled();
  await page.screenshot({ path: testInfo.outputPath('edges-adding.png') });
  await services.release('videoCanvas.draft');
  await expect(field('draft')).toBeFocused();
  await expect(add).toBeEnabled();
  expect(await services.calls('videoCanvas.draft')).toHaveLength(1);
  const drafts = page.locator('.video-canvas-card[data-key^="draft:"]');
  await expect(drafts).toHaveCount(1);
  await expect(drafts).not.toHaveClass(/is-spare/);
  await act('note-menu').click();
  await menu.filter({ hasText: 'Delete' }).click();
  await expect(drafts).toHaveCount(0);

  const words = field('text');
  const line = () => film.manifest().scenes[0].text.headline.value;
  await face('scene:open').click();
  await words.fill('wan shang');
  await words.evaluate((node) => node.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true })));
  await expect(words).toBeFocused();
  expect(await services.calls('videoCanvas.edit')).toEqual([]);
  await words.fill('晚上好');
  await words.press('Enter');
  await expect.poll(line).toBe('晚上好');
  expect(await services.calls('videoCanvas.edit')).toHaveLength(1);

  await expect(bar).toContainText('Changes: 1');
  await services.hold('videoCanvas.render');
  await update.evaluate((button: HTMLButtonElement) => { for (let press = 0; press < 5; press += 1) button.click(); });
  await expect.poll(async () => (await services.calls('videoCanvas.render')).length).toBe(1);
  await services.release('videoCanvas.render');
  await expect(bar).toContainText('Version 2 is ready', { timeout: 120_000 });
  expect(await services.calls('videoCanvas.render')).toHaveLength(1);
});

test('a film of 60 shots opens, and its last one is changed', async ({ orkas: app }, testInfo) => {
  const { page, film, field, face, card } = await openFilm(app, {
    ...LAMP, assets: [LAMP.assets![0]], scenes: Array.from({ length: 60 }, (_, index) => ({ id: `s${index}`, sec: 2, design: { purpose: `Part ${index}` }, text: { headline: { value: `Line ${index}` } } })),
  });
  await expect(page.locator('.video-canvas-card.is-shot')).toHaveCount(60);
  await face('scene:s59').focus();
  await page.keyboard.press('Enter');
  await expect(field('text')).toHaveValue('Line 59');
  await expect(field('text')).toBeInViewport();
  await field('text').fill('The very last line');
  await field('text').press('Enter');
  await expect.poll(() => film.manifest().scenes[59].text.headline.value).toBe('The very last line');
  await expect(card('scene:s59')).toContainText('The very last line');
  await page.screenshot({ path: testInfo.outputPath('edges-long-film.png') });
});

test('the fourth label can be changed without overwriting its twin or the preceding shot', async ({ orkas: app }) => {
  const labels = (values: string[]) => Object.fromEntries(values.map((value, i) => ['t' + i, { value }]));
  const task = await openFilm(app, {
    ...LAMP, scenes: LAMP.scenes.map((scene, i) => ({ ...scene, text: labels(i ? chartWords : chartWords.slice(0, 3)) })),
  });
  await editRepeatedLabel(task);
  await expect.poll(() => task.film.manifest().scenes.map((scene: SeedFilm['scenes'][number]) => scene.text)).toEqual([
    labels(['North', '12%', 'South']), labels(['North', '12%', 'South', '18%']),
  ]);
  expect(await task.services.calls('videoCanvas.edit')).toHaveLength(1);
  expect(await task.services.calls('videoCanvas.render')).toEqual([]);
  expect(await task.services.made()).toEqual([]);
  expect(task.film.ledger().map(row => row.id)).toEqual(['photo', 'open-1']);
  expect(task.film.manifest().scenes[0].clips[0].asset).toBe('open-1');
});

test('a trim rejects missing, negative and equal endpoints before saving the exact end of the clip', async ({ orkas: app }) => {
  const { face, act, note, menu, film, services, bar } = await openFilm(app);
  await face('scene:open').click();
  await act('note-menu').click();
  await menu.filter({ hasText: 'Trim clip' }).click();
  const from = note.locator('[data-trim=from]');
  const to = note.locator('[data-trim=to]');
  for (const [start, end] of [['', '2'], ['0', ''], ['-0.1', '2'], ['2', '2']]) {
    await from.fill(start);
    await to.fill(end);
    await act('trim-save').click();
    await expect(act('trim-save')).toBeVisible();
    await expect(bar).toContainText('Version 1 is ready');
  }
  expect(await services.calls('videoCanvas.edit')).toEqual([]);
  await from.fill('0');
  await to.fill('3');
  await act('trim-save').click();
  await expect.poll(() => film.manifest().scenes[0].clips[0]).toMatchObject({ asset: 'open-1', in: 0, dur: 3 });
  await expect(bar).toContainText('Changes: 1');
  expect(await services.calls('videoCanvas.edit')).toHaveLength(1);
  expect(await services.made()).toEqual([]);
});
