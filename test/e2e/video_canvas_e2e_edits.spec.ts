import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { composerText } from './fixtures/composer';
import { expect, OrkasTestApp, test } from './fixtures/orkas';
import {
  atRest, canvasParts, createCanvasTask, dragTo, enterTask, observeCanvasWrites, openCanvas, pickModel, seedFilm, watchSends, type SeedFilm,
} from './fixtures/video-canvas';

// What a user does to a film by hand: a part of a clip, the order from a menu, a new shot set up and
// thrown away, watching it, files and links given to it, and what a shot does not take and why.

test.describe.configure({ timeout: process.platform === 'win32' ? 300_000 : 180_000 });

const LAMP: SeedFilm = {
  label: 'Desk lamp', current: true, product: { name: 'Desk lamp', facts: [{ id: 'price', text: '$29', source: 'page' }], images: ['photo'] },
  assets: [
    { id: 'photo', label: 'Front photo.png', source: 'testsrc2' },
    { id: 'spare', label: 'Side photo.png', source: 'smptebars' },
    { id: 'phone', kind: 'video', label: 'Phone clip.mp4', source: 'testsrc', sec: 4 },
    { id: 'open-1', kind: 'video', label: 'Lamp turns on', source: 'smptehdbars', sec: 3, shot: 'open', prompt: 'A lamp turns on', refs: ['photo'] },
  ],
  scenes: [
    { id: 'open', asset: 'open-1', sec: 2, design: { purpose: 'Switch on' }, text: { headline: { value: 'A bright idea' } } },
    { id: 'own', asset: 'phone', sec: 2, design: { purpose: 'At home' } },
    { id: 'end', sec: 2, design: { purpose: 'Price' }, text: { amount: { value: '$29' } } },
  ],
  versions: [{ id: 'v1', source: 'testsrc2' }],
};

async function openFilm(app: OrkasTestApp, film: SeedFilm = LAMP, offer = false) {
  const page = app.page!;
  const sent = await watchSends(page);
  const task = await createCanvasTask(app, 'Lamp film');
  const made = await seedFilm(app, task.workspace, film);
  const services = offer ? await observeCanvasWrites(app, { offer, film: made }) : undefined;
  await enterTask(app, task.cid);
  await openCanvas(page, { width: 1760, height: 1000 });
  const parts = canvasParts(page);
  return {
    page, task, sent, services, film: made, ...parts,
    drafts: page.locator('.video-canvas-card.is-shot[data-key^="draft:"]'),
    tip: page.locator('#video-canvas-tip'),
    order: () => made.manifest().scenes.map((scene: { id: string }) => scene.id) as string[],
    clipOf: (id: string) => made.manifest().scenes.find((scene: { id: string }) => scene.id === id)?.clips?.[0],
    /** Pick from the note's own menu. */
    choose: async (item: string) => {
      await parts.act('note-menu').click();
      await page.locator('.context-menu-item', { hasText: item }).click();
    },
  };
}

test('finishes an input method composition while a canvas edit refreshes the same shot', async ({ orkas: app }, testInfo) => {
  const openScene = { ...LAMP.scenes[0], text: { headline: { value: 'One' }, subtitle: { value: 'Second' } } };
  const { page, face, field, bar, film, services } = await openFilm(app, {
    ...LAMP, scenes: [openScene, ...LAMP.scenes.slice(1)],
  }, true);
  if (!services) throw new Error('Canvas write fixture unavailable');
  const input = await page.context().newCDPSession(page);
  const first = field('text').nth(0);
  const second = field('text').nth(1);
  const saved = () => film.manifest().scenes.find((scene: { id: string }) => scene.id === 'open').text;
  try {
    await services.hold('videoCanvas.edit');
    await face('scene:open').click();
    await first.fill('First');
    await second.focus();
    await expect.poll(async () => (await services.calls('videoCanvas.edit')).length).toBe(1);
    await second.evaluate((node: HTMLTextAreaElement) => node.setSelectionRange(node.value.length, node.value.length));
    await input.send('Input.imeSetComposition', { text: 'wan s', selectionStart: 5, selectionEnd: 5 });
    await expect(second).toHaveValue('Secondwan s');

    await services.release('videoCanvas.edit');
    await expect.poll(() => saved().headline.value).toBe('First');
    await expect(bar).toContainText('Changes: 1');
    await input.send('Input.insertText', { text: '晚上' });
    await expect(second).toHaveValue('Second晚上');
    await second.press('Enter');
    await expect.poll(() => saved().subtitle.value).toBe('Second晚上');
    await expect(first).toHaveValue('First');
    await page.screenshot({ path: testInfo.outputPath('canvas-ime.png') });
  } finally {
    await input.detach();
    await services.restore();
  }
});

test('saves consecutive edits to the same field while the first refresh is pending', async ({ orkas: app }) => {
  const { face, field, film, services } = await openFilm(app, LAMP, true);
  if (!services) throw new Error('Canvas write fixture unavailable');
  const headline = field('text').first();
  const saved = () => film.manifest().scenes[0].text.headline.value;
  try {
    await face('scene:open').click();
    const initialReads = (await services.calls('videoCanvas.read')).length;
    await services.hold('videoCanvas.read');
    await headline.fill('First save');
    await headline.press('Enter');
    await expect.poll(saved).toBe('First save');
    await expect.poll(async () => (await services.calls('videoCanvas.read')).length).toBeGreaterThan(initialReads);

    await headline.fill('Second save');
    await headline.press('Enter');
    await services.release('videoCanvas.read');
    await expect.poll(saved).toBe('Second save');
    await expect(headline).toHaveValue('Second save');
  } finally {
    await services.restore();
  }
});

test('keeps a refused text edit with its own task when two films use the same names', async ({ orkas: app }) => {
  const page = app.page!;
  const first = await createCanvasTask(app, 'Lamp');
  const second = await createCanvasTask(app, 'Chair');
  const filmFor = (value: string) => ({
    ...LAMP, scenes: [{ ...LAMP.scenes[0], text: { headline: { value } } }, ...LAMP.scenes.slice(1)],
  });
  const lamp = await seedFilm(app, first.workspace, filmFor('Lamp headline'));
  const chair = await seedFilm(app, second.workspace, filmFor('Chair headline'));
  const services = await observeCanvasWrites(app);
  const show = async (cid: string) => {
    await enterTask(app, cid);
    await openCanvas(page, { width: 1760, height: 1000 });
    await canvasParts(page).face('scene:open').click();
  };
  const { field, toast } = canvasParts(page);
  const textOf = (film: typeof lamp) => film.manifest().scenes[0].text.headline.value;

  await services.refuse('set_text');
  await show(first.cid);
  await field('text').fill('Keep this with the lamp');
  await field('text').press('Enter');
  await expect(toast("Your words aren't saved yet. Try again.")).toBeVisible();
  expect(textOf(lamp)).toBe('Lamp headline');

  await show(second.cid);
  await expect(field('text')).toHaveValue('Chair headline');
  expect(textOf(chair)).toBe('Chair headline');
  expect((await services.calls('videoCanvas.edit')).filter(({ payload }) => payload.cid === second.cid)).toEqual([]);

  await services.refuse();
  await show(first.cid);
  await expect.poll(() => textOf(lamp)).toBe('Keep this with the lamp');
  await expect(field('text')).toHaveValue('Keep this with the lamp');
  expect(textOf(chair)).toBe('Chair headline');
  expect((await services.calls('videoCanvas.edit')).filter(({ payload }) => payload.cid === second.cid)).toEqual([]);
});

test('a shot\'s own menu trims it, moves it, plays it and saves it', async ({ orkas: app }, testInfo) => {
  const { page, task, film, bar, face, note, act, menu, toast, order, clipOf, choose } = await openFilm(app);

  // A part of the user's clip, by its start and end. What makes no sense is said and changes nothing.
  await face('scene:own').click();
  await choose('Trim clip');
  const from = note.locator('[data-trim="from"]');
  const to = note.locator('[data-trim="to"]');
  await expect(from).toHaveValue('0');
  await expect(to).toHaveValue('2');
  await page.screenshot({ path: testInfo.outputPath('edits-trim.png') });
  await from.fill('3');
  await act('trim-save').click();
  await expect(toast("That change can't be made.")).toBeVisible();
  await expect(to).toHaveValue('2');
  expect(clipOf('own')).toMatchObject({ in: 0, dur: 2 });
  await from.fill('0.5');
  await to.fill('2');
  await act('trim-save').click();
  await expect.poll(() => clipOf('own')).toMatchObject({ in: 0.5, dur: 1.5 });
  await expect(act('trim-save')).toHaveCount(0);
  await expect(note).toContainText('1.5s');
  await expect(bar).toContainText('Changes: 1');
  // Its end cannot pass the end of the clip.
  await choose('Trim clip');
  await to.fill('9');
  await act('trim-save').click();
  await expect(page.locator('.ui-toast')).toHaveCount(2);
  expect(clipOf('own')).toMatchObject({ in: 0.5, dur: 1.5 });
  await page.keyboard.press('Escape');

  // Earlier and later are there without dragging, as far as there is a place to go.
  await face('scene:own').click();
  await choose('Move earlier');
  await expect.poll(order).toEqual(['own', 'open', 'end']);
  await expect(note).toContainText('01');
  await act('note-menu').click();
  await expect(menu.filter({ hasText: 'Move earlier' })).toBeDisabled();
  await menu.filter({ hasText: 'Move later' }).click();
  await expect.poll(order).toEqual(['open', 'own', 'end']);
  await face('scene:end').click();
  await act('note-menu').click();
  await expect(menu.filter({ hasText: 'Move later' })).toBeDisabled();
  // One the page draws has no file of its own to trim or save.
  await expect(menu.filter({ hasText: /^(Trim clip|Download)$/ })).toHaveCount(0);
  await page.keyboard.press('Escape');

  await face('scene:own').click();
  const large = await app.openPreview(() => choose('Preview'));
  await expect(large.locator('.chat-file-viewer-video')).toHaveAttribute('src', /phone\.mp4/);
  await app.closePreview(large);
  const saved = path.join(task.workspace, 'saved-shot.mp4');
  await app.electronApp!.evaluate(({ dialog }, file) => {
    (dialog as any).showSaveDialog = async () => ({ canceled: false, filePath: file });
  }, saved);
  await choose('Download');
  await expect(toast('Saved')).toBeVisible();
  expect(readFileSync(saved).equals(readFileSync(path.join(film.production, 'media/phone.mp4')))).toBe(true);
});

test('the film plays, seeks and is looked around with the pointer and the keys', async ({ orkas: app }) => {
  const { page, screen, face } = await openFilm(app);
  const at = () => screen.evaluate((video: HTMLVideoElement) => video.currentTime);
  const paused = () => screen.evaluate((video: HTMLVideoElement) => video.paused);
  await expect.poll(() => screen.evaluate((video: HTMLVideoElement) => video.duration)).toBe(6);
  const seek = page.locator('.video-canvas-seek');
  const line = (await seek.boundingBox())!;
  const x = (part: number) => line.x + line.width * part;
  const y = line.y + line.height / 2;

  // Dragged along its line the film follows, and stays where it is let go.
  await page.mouse.move(x(0.1), y);
  await page.mouse.down();
  await page.mouse.move(x(0.5), y, { steps: 4 });
  await expect.poll(at).toBeCloseTo(3, 0);
  await page.mouse.move(x(0.75), y, { steps: 4 });
  await page.mouse.up();
  await expect.poll(at).toBeCloseTo(4.5, 0);
  expect(await paused()).toBe(true);
  await expect(seek).toBeFocused();
  await page.keyboard.press('Home');
  await expect.poll(at).toBe(0);
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowUp');
  await expect.poll(at).toBeCloseTo(2, 1);
  await page.keyboard.press('ArrowLeft');
  await expect.poll(at).toBeCloseTo(1, 1);
  await page.keyboard.press('End');
  await expect.poll(at).toBeCloseTo(6, 1);
  await page.keyboard.press('Home');

  // The picture itself plays and pauses.
  const picture = page.locator('.video-canvas-screen');
  const box = (await picture.boundingBox())!;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 3);
  await expect.poll(paused).toBe(false);
  // Dragged while it plays, it goes on from there.
  await page.mouse.move(x(0.2), y);
  await page.mouse.down();
  await page.mouse.move(x(0.6), y, { steps: 4 });
  await expect.poll(paused).toBe(true);
  await page.mouse.up();
  await expect.poll(paused).toBe(false);
  expect(await at()).toBeGreaterThan(3);
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 3);
  await expect.poll(paused).toBe(true);

  // The board moves and zooms with the keys, and always comes back.
  const place = async () => { const { x: left, y: top, width } = (await face('scene:open').boundingBox())!; return { left, top, width }; };
  await page.locator('#video-canvas-viewport').focus();
  await page.waitForTimeout(250);
  const home = await place();
  for (const [key, moved] of [
    ['ArrowLeft', (now: typeof home) => now.left > home.left], ['ArrowRight', (now: typeof home) => Math.abs(now.left - home.left) < 1],
    ['ArrowUp', (now: typeof home) => now.top > home.top], ['ArrowDown', (now: typeof home) => Math.abs(now.top - home.top) < 1],
    ['+', (now: typeof home) => now.width > home.width], ['-', (now: typeof home) => Math.abs(now.width - home.width) < 1],
  ] as const) {
    await page.keyboard.press(key);
    await expect.poll(async () => moved(await place()), { message: key }).toBe(true);
  }
  await page.keyboard.press('+');
  await page.keyboard.press('0');
  await expect.poll(async () => Math.abs((await place()).width - home.width) < 1).toBe(true);
  await page.mouse.move(home.left + 10, home.top - 30);
  await page.keyboard.down('Control');
  await page.mouse.wheel(0, -40);
  await page.keyboard.up('Control');
  await expect.poll(async () => (await place()).width).toBeGreaterThan(home.width + 1);
});

test('a new shot starts from footage, is set up, moved and thrown away', async ({ orkas: app }, testInfo) => {
  const { page, services, film, bar, card, face, note, act, words, menu, order, choose, drafts } = await openFilm(app, LAMP, true);
  const length = note.locator('.video-canvas-stepper > span');
  const set = (setting: string, value: string) => note.locator(`[data-action="set"][data-setting="${setting}"][data-value="${value}"]`);

  // From a picture's menu, with that picture in it.
  await face('asset:spare').click();
  await choose('New shot from this');
  await expect(words).toBeFocused();
  await expect(drafts).toHaveCount(1);
  const key = (await drafts.getAttribute('data-key'))!;
  const draft = () => JSON.parse(readFileSync(path.join(film.production, 'canvas.json'), 'utf8')).drafts[key.slice('draft:'.length)];
  await page.keyboard.type('A hand reaches for the switch');
  await expect(note.locator('.video-canvas-use')).toHaveCount(1);

  // Its picture leads to the footage and back out of the shot.
  await act('show-footage').click();
  await expect(note).toContainText('Side photo.png');
  await expect(note).toContainText('Shots using it: 1');
  await face(key).click();
  await act('use-remove').click();
  await expect(note.locator('.video-canvas-use')).toHaveCount(0);
  await expect.poll(() => draft().inputs).toEqual([]);
  await act('use-add').click();
  await expect(menu).toHaveText(['Front photo.png', 'Side photo.png', 'Phone clip.mp4', 'Lamp turns on', 'From a file']);
  await menu.filter({ hasText: 'Front photo.png' }).click();
  await expect.poll(() => draft().inputs).toEqual(['photo']);

  // On Auto VideoStudio decides how it is made, so it has a length and no price or other settings.
  await expect(act('settings')).toHaveText('Auto');
  await expect(bar).toContainText('Changes: 1');
  await expect(bar).toContainText('The Agent makes these in the chat');
  await expect(length).toHaveText('5s');
  await act('longer').click();
  await expect.poll(() => draft().duration).toBe(6);
  await act('shorter').click();
  await expect.poll(() => draft().duration).toBe(5);
  await act('settings').click();
  await expect(note).toContainText('The Agent decides whether to draw this shot in code or generate it.');
  await expect(note.locator('[data-action="set"]')).toHaveCount(0);
  await expect(note).not.toContainText('credits');
  await page.screenshot({ path: testInfo.outputPath('edits-new-shot-auto.png') });

  // A model picked by name makes it, at a length it has.
  await note.locator('.ai-select-trigger').click();
  await expect(page.locator('.ai-select-popover:visible .ai-select-item-label')).toHaveText(['Auto', 'Configured test service']);
  await page.locator('.ai-select-popover:visible .ai-select-item', { hasText: 'Configured test service' }).click();
  await set('resolution', '1080p').click();
  await set('audio', 'true').click();
  await act('note-back').click();
  await expect(act('settings')).toHaveText('Configured test service · 1080p · With sound');
  await expect(length).toHaveText('5s');
  await expect(act('shorter')).toBeDisabled();
  await act('longer').click();
  await act('longer').click();
  await expect(length).toHaveText('10s');
  await expect(act('longer')).toBeDisabled();
  await expect.poll(() => draft().duration).toBe(10);
  await act('shorter').click();
  await expect.poll(() => draft().duration).toBe(8);
  await expect(card(key)).toContainText('8s');
  await expect(bar).toContainText('your own service account');
  await page.screenshot({ path: testInfo.outputPath('edits-new-shot.png') });
  await act('settings').click();
  await act('settings-reset').click();
  await expect(act('settings-reset')).toHaveCount(0);
  await act('note-back').click();
  await expect(act('settings')).toHaveText('Auto');
  await expect(bar).toContainText('The Agent makes these in the chat');
  await expect(bar).not.toContainText('credits');

  // Moved from its menu like the others, and still there when read again.
  const at = async () => (await page.locator('.video-canvas-card.is-shot').evaluateAll((cards) => cards
    .map((node) => ({ key: (node as HTMLElement).dataset.key!, box: node.getBoundingClientRect() }))
    .sort((a, b) => a.box.y - b.box.y || a.box.x - b.box.x))).map((entry) => entry.key);
  await expect.poll(async () => (await at()).at(-1)).toBe(key);
  await choose('Move earlier');
  await expect.poll(at).toEqual(['scene:open', 'scene:own', key, 'scene:end']);
  await page.evaluate('VideoCanvas.refresh()');
  await expect.poll(at).toEqual(['scene:open', 'scene:own', key, 'scene:end']);
  expect(order()).toEqual(['open', 'own', 'end']);

  // Taken out it waits beside the film with its own button, and can be dragged back in.
  await choose('Take out of the video');
  await expect(card(key)).toHaveClass(/\bis-spare\b/);
  await expect(bar).toContainText('Version 1 is ready');
  await face(key).click();
  await expect(act('make')).toHaveText('Generate');
  await page.keyboard.press('Escape');
  await dragTo(page, face(key), face('scene:own'), { at: 0.1 });
  await expect.poll(at).toEqual(['scene:open', key, 'scene:own', 'scene:end']);
  await expect(bar).toContainText('The Agent makes these in the chat');

  // Nothing was paid for it, so it goes without asking.
  await face(key).click();
  await choose('Delete');
  await expect(drafts).toHaveCount(0);
  await expect(note).toBeHidden();
  await expect(bar).toContainText('Version 1 is ready');
  expect(await services!.made()).toEqual([]);
});

test('a spare shot keeps its draft when its configured preflight fails and stays out of the film when generated', async ({ orkas: app }) => {
  const { page, services, act, card, choose, drafts, face, field, film, order } = await openFilm(app, LAMP, true);
  const writes = services!;
  const prompt = 'A hand reaches for the switch';
  await page.locator('[data-action="shot-add"]').click();
  await expect(field('draft')).toBeFocused();
  await page.keyboard.insertText(prompt);
  await pickModel(page, 'Configured test service');
  await choose('Take out of the video');
  const key = (await drafts.getAttribute('data-key'))!;
  await face(key).click();
  await expect(act('make')).toBeEnabled();

  await writes.refuse('quoteDraft');
  await act('make').click();
  await expect(page.locator('.ui-toast', { hasText: "That didn't work. Try again." })).toBeVisible();
  expect(await writes.made()).toEqual([]);
  await expect(field('draft')).toHaveValue(prompt);
  await expect(card(key)).toHaveClass(/\bis-spare\b/);

  await writes.refuse();
  await page.evaluate('VideoCanvas.refresh()');
  await act('make').click();
  const confirm = page.locator('.ui-dialog-overlay.open');
  await expect(confirm).toContainText('your own service account');
  expect(await writes.made()).toEqual([]);
  await confirm.locator('[data-act="ok"]').click();
  await expect(drafts).toHaveCount(0);
  await expect.poll(() => film.ledger().find(row => row.id.startsWith('configured-result-'))?.prompt).toBe(prompt);
  expect(order()).toEqual(['open', 'own', 'end']);
  expect(await writes.made()).toHaveLength(1);
  expect(await writes.calls('videoCanvas.render')).toHaveLength(0);
});

test('a shot says why it does not take what is dragged to it', async ({ orkas: app }) => {
  const { page, card, face, note, act, tip, order, clipOf } = await openFilm(app, LAMP, true);
  const over = async (from: string, to: string, text: string, takes = false) => {
    await dragTo(page, face(from), face(to), { drop: false });
    await expect(tip).toHaveText(text);
    if (takes) await expect(card(to)).toHaveClass(/\bis-target\b/);
    else await expect(card(to)).not.toHaveClass(/\bis-target\b|\bcan-take\b/);
    await page.keyboard.press('Escape');
    await page.mouse.up();
    await expect(tip).toBeHidden();
    await expect(page.locator('.video-canvas-card.can-take, .video-canvas-card.is-target')).toHaveCount(0);
  };
  await over('asset:photo', 'scene:open', 'Already used here');
  await over('asset:spare', 'scene:open', 'Use in this shot', true);
  await over('asset:phone', 'scene:own', 'Already used here');

  // Opening on frames, a shot takes images only, and two of them.
  await face('scene:open').click();
  await act('settings').click();
  await note.locator('[data-setting="method"][data-value="frames"]').click();
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await expect(note).toBeHidden();
  await over('asset:phone', 'scene:open', 'Only images can go here');
  await dragTo(page, face('asset:spare'), face('scene:open'));
  await expect(note.locator('.video-canvas-use small')).toHaveText(['First frame', 'Last frame']);
  await page.keyboard.press('Escape');

  // Let go of nowhere, footage goes nowhere.
  await dragTo(page, face('asset:phone'), { x: (await page.locator('#video-canvas-viewport').boundingBox())!.x + 40, y: 940 }, { drop: false });
  await expect(tip).toHaveText('Drop it on a shot');
  await page.mouse.up();
  await expect(tip).toBeHidden();
  expect(clipOf('own').asset).toBe('phone');

  // Every shot but the last can be dragged off the film. Escape lets go of it where it was.
  const off = { x: (await page.locator('#video-canvas-viewport').boundingBox())!.x + 40, y: 930 };
  await dragTo(page, face('scene:own'), off, { drop: false });
  await expect(tip).toHaveText('Let go to take it out and keep it beside the video');
  await page.keyboard.press('Escape');
  await page.mouse.up();
  expect(order()).toEqual(['open', 'own', 'end']);
  await expect(page.locator('.video-canvas-card.is-spare')).toHaveCount(0);
  for (const id of ['own', 'end']) {
    // Let go of, it glides back to its place, and the film closes up after each one taken out.
    await atRest(card(`scene:${id}`));
    await dragTo(page, face(`scene:${id}`), off);
    await expect.poll(order).not.toContain(id);
  }
  await atRest(card('scene:open'));
  await dragTo(page, face('scene:open'), off, { drop: false });
  await expect(tip).toHaveText('A video needs at least one shot.');
  await page.mouse.up();
  expect(order()).toEqual(['open']);
});

test('files and links come to the canvas, and what cannot be used is said', async ({ orkas: app }, testInfo) => {
  const { page, task, film, toast, sent, card, menu, note } = await openFilm(app, {
    ...LAMP, assets: [...LAMP.assets, ...Array.from({ length: 16 }, (_, index) => ({ id: `more-${index}`, label: `More ${index}.png`, source: 'smptebars' }))],
  });
  const assets = page.locator('.video-canvas-card[data-key^="asset:"]');
  const composer = page.locator('#chat-input');
  const stage = page.locator('#video-canvas-stage');

  // Much footage shows its first rows, and the rest at a press.
  const more = page.locator('[data-action="footage-more"]');
  await expect(more).toHaveText(/^\d+ more$/);
  await page.screenshot({ path: testInfo.outputPath('edits-footage-more.png') });
  const hidden = Number((await more.innerText()).split(' ')[0]);
  expect(await assets.count() + hidden).toBe(19);
  await more.click();
  await expect(assets).toHaveCount(19);
  await expect(more).toHaveCount(0);

  // The panel shows it takes files while they are over it.
  await page.evaluate(() => { const input = document.createElement('input'); input.type = 'file'; input.id = 'e2e-files'; input.multiple = true; document.body.append(input); });
  const give = (kind: string) => page.evaluate((kind) => {
    const data = new DataTransfer();
    for (const file of (document.getElementById('e2e-files') as HTMLInputElement).files!) data.items.add(file);
    const board = document.getElementById('video-canvas-viewport')!;
    board.dispatchEvent(kind === 'paste' ? new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data })
      : new DragEvent(kind, { bubbles: true, cancelable: true, dataTransfer: data }));
  }, kind);
  const notes = path.join(task.workspace, 'notes.xyz');
  writeFileSync(notes, 'not a picture');
  const picture = path.join(task.workspace, 'top-view.png');
  writeFileSync(picture, readFileSync(path.join(film.production, 'media/photo.png')));
  await page.locator('#e2e-files').setInputFiles([notes, picture]);
  await give('dragover');
  await expect(stage).toHaveClass(/\bis-file-over\b/);
  await page.screenshot({ path: testInfo.outputPath('edits-file-over.png') });
  await give('dragleave');
  await expect(stage).not.toHaveClass(/\bis-file-over\b/);
  await give('dragover');
  await give('drop');
  await expect(stage).not.toHaveClass(/\bis-file-over\b/);
  // One of the two is a picture: it is added, and the other is counted.
  await expect(toast('Files not added: 1')).toBeVisible();
  await expect(assets).toHaveCount(20);
  await expect(card('asset:top-view')).toHaveCount(1);

  // A product's link starts a message about it, and nothing is sent.
  await page.evaluate(() => {
    const data = new DataTransfer();
    data.setData('text/plain', 'https://shop.example.com/lamp');
    document.getElementById('video-canvas-viewport')!.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data }));
  });
  await expect(composer).toBeFocused();
  expect(await composerText(composer)).toContain('Make a video for this product: https://shop.example.com/lamp');

  // Footage, the product and the film can each be asked about, too.
  const ask = async (open: () => Promise<void>, text: string) => {
    await page.evaluate(() => { const input = document.getElementById('chat-input'); (window as any).composerSetText(input, ''); (window as any).composerNotify(input); });
    await open();
    await menu.filter({ hasText: 'Edit in chat' }).click();
    await expect(composer).toBeFocused();
    expect(await composerText(composer)).toContain(text);
  };
  const noteMenu = (key: string) => async () => {
    await page.locator(`.video-canvas-face[data-card="${key}"]`).click();
    await note.locator('[data-action="note-menu"]').click();
  };
  await ask(noteMenu('asset:spare'), 'About the footage "Side photo.png":');
  await ask(noteMenu('product'), 'About the product "Desk lamp":');
  await ask(async () => { await page.locator('#video-canvas-menu').click(); }, 'About the video "Desk lamp":');
  expect(await sent()).toEqual([]);

  // With no film yet, files go with the message that starts one.
  const next = await createCanvasTask(app, 'Nothing yet');
  await enterTask(app, next.cid);
  await page.evaluate('VideoCanvas.open(currentCid)');
  await expect(page.locator('#video-canvas-empty')).toBeVisible();
  await page.locator('#e2e-files').setInputFiles(picture);
  await give('drop');
  await expect.poll(() => page.evaluate<string[]>('window.chatDraftAttachmentNames(currentCid)')).toHaveLength(1);
  await page.locator('#e2e-files').setInputFiles(path.join(film.production, 'media/spare.png'));
  await give('paste');
  await expect.poll(() => page.evaluate<string[]>('window.chatDraftAttachmentNames(currentCid)')).toEqual(['top-view.png', 'spare.png']);
  expect(existsSync(path.join(next.workspace, 'ad'))).toBe(false);
});

test('a shot goes back in once, and one deleted is gone with its clip', async ({ orkas: app }, testInfo) => {
  const { page, film, bar, menu, note, face, card, act, order, choose } = await openFilm(app);
  const spares = page.locator('.video-canvas-card.is-spare');
  const rows = () => JSON.parse(readFileSync(path.join(film.production, 'assets.json'), 'utf8')).assets.map((row: { id: string }) => row.id) as string[];
  const confirm = page.locator('.ui-dialog:visible, [role="alertdialog"]:visible, [role="dialog"]:visible').filter({ hasText: 'Delete this shot?' });

  // Pressed twice before the film shows it, it still goes in once.
  await face('scene:open').click();
  await choose('Take out of the video');
  await expect(spares).toHaveCount(1);
  expect(order()).toEqual(['own', 'end']);
  await spares.locator('.video-canvas-face').click();
  await act('put-back').evaluate((button: HTMLButtonElement) => { button.click(); button.click(); });
  await expect.poll(order).toEqual(['open', 'own', 'end']);
  await expect(spares).toHaveCount(0);

  // Deleted from the film: asked first, and not offered back.
  await face('scene:open').click();
  await act('note-menu').click();
  await expect(menu.filter({ hasText: 'Delete' })).toBeEnabled();
  await page.screenshot({ path: testInfo.outputPath('edits-delete-menu.png') });
  await menu.filter({ hasText: 'Delete' }).click();
  await expect(confirm).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('edits-delete-asks.png') });
  await confirm.getByRole('button', { name: 'Cancel' }).click();
  await expect(confirm).toBeHidden();
  expect(order()).toEqual(['open', 'own', 'end']);
  await choose('Delete');
  await confirm.getByRole('button', { name: 'Delete' }).click();
  await expect.poll(order).toEqual(['own', 'end']);
  await expect(card('scene:open')).toHaveCount(0);
  await expect(spares).toHaveCount(0);
  await expect(note).toBeHidden();
  await expect(bar).toContainText('Changes');
  await expect.poll(rows).toEqual(['photo', 'spare', 'phone']);

  // Deleted from beside the film. The footage it showed is the user's, and stays.
  await face('scene:own').click();
  await choose('Take out of the video');
  await expect(spares).toHaveCount(1);
  await spares.locator('.video-canvas-face').click();
  await choose('Delete');
  await confirm.getByRole('button', { name: 'Delete' }).click();
  await expect(spares).toHaveCount(0);
  await expect(card('asset:phone')).toBeVisible();
  expect(order()).toEqual(['end']);

  await face('scene:end').click();
  await act('note-menu').click();
  for (const label of ['Take out of the video', 'Delete']) await expect(menu.filter({ hasText: label })).toBeDisabled();
});
