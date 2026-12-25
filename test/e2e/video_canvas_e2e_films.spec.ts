import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { expect, test } from './fixtures/orkas';
import {
  canvasParts, createCanvasTask, dragTo, enterTask, openCanvas, seedBoard, seedFilm, type SeedFilm,
} from './fixtures/video-canvas';

// Several films in one task and several tasks: which one is shown, what each keeps to itself, and a
// shot that is locked.

test.describe.configure({ timeout: process.platform === 'win32' ? 300_000 : 180_000 });

const film = (dir: string, label: string, words: string, more: Partial<SeedFilm> = {}): SeedFilm => ({
  dir, label, current: true, product: null,
  assets: [
    { id: 'photo', label: `${label} photo.png`, source: 'testsrc2' },
    { id: 'open-1', kind: 'video', label: 'Opening', source: 'smptehdbars', sec: 3, shot: 'open', prompt: `${label} opens`, refs: ['photo'] },
  ],
  scenes: [
    { id: 'open', asset: 'open-1', design: { purpose: 'Open' }, text: { headline: { value: words } } },
    { id: 'end', design: { purpose: 'Price' }, text: { amount: { value: '$29' } } },
  ],
  versions: [{ id: 'v1', source: 'testsrc2' }],
  ...more,
});
const shippedAt = (production: string, when: string) => {
  const file = path.join(production, 'versions.json');
  const { versions } = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(file, JSON.stringify({ versions: versions.map((version: object) => ({ ...version, shipped_at: when })) }));
};

test('a task with several films shows the one that matters and keeps each one\'s work apart', async ({ orkas: app }, testInfo) => {
  const page = app.page!;
  const task = await createCanvasTask(app, 'Two films');
  const lamp = await seedFilm(app, task.workspace, film('lamp', 'Desk lamp', 'A bright idea'));
  const chair = await seedFilm(app, task.workspace, film('chair', 'Garden chair', 'Sit outside', { versions: [{ id: 'v1', source: 'testsrc2' }, { id: 'v2', source: 'smptebars' }] }));
  shippedAt(chair.production, '2026-12-01T00:00:00Z');
  await enterTask(app, task.cid);
  await openCanvas(page, { width: 1760, height: 1000 });
  const { bar, face, field, note, screen, menu } = canvasParts(page);
  const picker = page.locator('#video-canvas-production .ai-select-trigger');
  const show = async (label: string) => {
    await picker.click();
    await page.locator('.ai-select-popover:visible .ai-select-item', { hasText: label }).click();
    await expect(picker).toContainText(label);
  };

  // The one finished last is shown first, and the others are a press away.
  await expect(picker).toContainText('Garden chair');
  await expect(bar).toContainText('Version 2 is ready');
  await picker.click();
  await expect(page.locator('.ai-select-popover:visible .ai-select-item')).toHaveCount(2);
  await page.screenshot({ path: testInfo.outputPath('films-picker.png') });
  await page.keyboard.press('Escape');
  await face('scene:open').click();
  await expect(field('text')).toHaveValue('Sit outside');
  await field('text').fill('Sit in the sun');
  // Going to the other film saves what was typed in this one, and closes its note.
  await show('Desk lamp');
  await expect(note).toBeHidden();
  await expect.poll(() => chair.manifest().scenes[0].text.headline.value).toBe('Sit in the sun');
  expect(lamp.manifest().scenes[0].text.headline.value).toBe('A bright idea');
  await expect(bar).toContainText('Version 1 is ready');
  await expect(screen).toHaveAttribute('src', /lamp.*main-v1\.mp4/);
  await expect(page.locator('.video-canvas-card[data-key="scene:open"]')).toContainText('A bright idea');
  await show('Garden chair');
  await expect(bar).toContainText('Changes: 1');
  await expect(page.locator('.video-canvas-card[data-key="scene:open"]')).toContainText('Sit in the sun');

  // The version being watched is each film's own.
  await page.locator('[data-action="versions"]').click();
  await menu.filter({ hasText: 'Version 1' }).click();
  await expect(screen).toHaveAttribute('src', /chair.*main-v1\.mp4/);
  await show('Desk lamp');
  await show('Garden chair');
  await expect(screen).toHaveAttribute('src', /chair.*main-v1\.mp4/);

  // One that is new is shown, unless the user is in the middle of something.
  await face('scene:open').click();
  await seedFilm(app, task.workspace, film('mug', 'Blue mug', 'Hot all day'));
  await page.evaluate('VideoCanvas.refresh()');
  await expect(picker).toContainText('Garden chair');
  await expect(field('text')).toHaveValue('Sit in the sun');
  await page.keyboard.press('Escape');
  await expect(note).toBeHidden();
  await seedFilm(app, task.workspace, film('desk', 'Oak desk', 'Room to think'));
  await page.evaluate('VideoCanvas.refresh()');
  await expect(picker).toContainText('Oak desk');

  // One whose storyboard waits for the user comes before them all.
  await seedBoard(app, task, { dir: 'vase', title: 'Clay vase', shots: [{ id: 'open', frames: 50, purpose: 'Open', subjects: [], action: 'A vase turns', camera: 'Close' }], plan: { production: { video: 'off' } } });
  await page.evaluate('VideoCanvas.refresh()');
  await expect(picker).toContainText('Clay vase');
  await expect(bar).toContainText('Look over the storyboard, then confirm it');
});

test('what waits on a shot stays with its task, and goes when the task is deleted', async ({ orkas: app }) => {
  const page = app.page!;
  const first = await createCanvasTask(app, 'Lamp task');
  const second = await createCanvasTask(app, 'Chair task');
  const lamp = await seedFilm(app, first.workspace, film('ad', 'Desk lamp', 'A bright idea'));
  await seedFilm(app, second.workspace, film('ad', 'Garden chair', 'Sit outside'));
  const originalLedger = lamp.ledger();
  const { bar, face, words, act, field } = canvasParts(page);
  const pending = () => page.evaluate(() => JSON.stringify(Object.entries(localStorage).filter(([key]) => key.startsWith('video_canvas_pending:'))));

  await enterTask(app, first.cid);
  await openCanvas(page, { width: 1760, height: 1000 });
  await face('scene:open').click();
  await words.fill('A lamp turns on, closer');
  await expect(bar).toContainText('Shots to make: 1');
  // Stepped and typed, then left at once: both are kept, here and nowhere else.
  await face('scene:end').click();
  await field('text').fill('$19');
  await enterTask(app, second.cid);
  await openCanvas(page, { width: 1760, height: 1000 });
  await expect(bar).toContainText('Version 1 is ready');
  await face('scene:open').click();
  await expect(words).toHaveValue('Garden chair opens');
  await expect.poll(() => lamp.manifest().scenes[1].text.amount.value).toBe('$19');
  await enterTask(app, first.cid);
  await openCanvas(page, { width: 1760, height: 1000 });
  await expect(bar).toContainText('Changes: 2');
  await expect(bar).toContainText('Shots to make: 1');
  expect(await pending()).toContain('closer');

  expect(lamp.ledger()).toEqual(originalLedger);

  // Deleted, nothing of it is left behind in the app.
  await enterTask(app, second.cid);
  const row = page.locator(`#conversation-list .conv-item[data-cid="${first.cid}"]`);
  await row.hover();
  await row.locator('[data-conv-menu-cid]').click();
  await page.locator('.conversation-action-menu .ctx-row-menu-item.is-danger').click();
  await page.locator('.ui-dialog-overlay.open .ui-dialog-danger [data-act="ok"]').click();
  await expect(row).toHaveCount(0);
  await expect.poll(pending).not.toContain('closer');
  await expect(act('redo')).toHaveCount(0);
});

test('a locked shot is looked at and left as it is', async ({ orkas: app }, testInfo) => {
  const page = app.page!;
  const task = await createCanvasTask(app, 'Locked');
  const made = await seedFilm(app, task.workspace, film('ad', 'Desk lamp', 'A bright idea', {
    assets: [...film('ad', 'Desk lamp', '').assets, { id: 'spare', label: 'Side photo.png', source: 'smptebars' }],
  }));
  /** As the user does it, in the storyboard. */
  const lock = async (locked: boolean) => {
    await page.locator('#video-canvas-menu').click();
    await page.locator('.context-menu-item', { hasText: 'Open storyboard' }).click();
    const frame = page.locator('#video-canvas-storyboard .vc-review.is-frame[data-shot="open"]');
    await frame.locator('[data-b="lock"]').click();
    await expect.poll(() => !!made.manifest().scenes[0].design.locked).toBe(locked);
    await expect(frame.locator('[data-b="lock"]')).toHaveAttribute('aria-pressed', String(locked));
    await page.locator('#video-canvas-storyboard [data-b="back"]').click();
  };
  await enterTask(app, task.cid);
  await openCanvas(page, { width: 1760, height: 1000 });
  const { bar, card, face, field, note, act, lines, words, menu } = canvasParts(page);

  // Locked after it was changed, it is not made: the change waits for it to be unlocked.
  await face('scene:open').click();
  await words.fill('Desk lamp opens, closer');
  await expect(bar).toContainText('Shots to make: 1');
  await lock(true);
  await expect(card('scene:open')).not.toContainText('To be remade');
  await expect(bar).not.toContainText('Shots to make');
  await expect(note).toContainText('Locked');
  await lock(false);
  await expect(bar).toContainText('Shots to make: 1');
  await expect(field('prompt')).toHaveValue('Desk lamp opens, closer');
  await act('redo-cancel').click();
  await lock(true);
  const before = JSON.stringify(made.manifest());

  await expect(field('prompt')).toHaveAttribute('readonly', '');
  await expect(field('text')).toHaveAttribute('readonly', '');
  await expect(note.locator('.video-canvas-stepper, [data-action="use-add"], [data-action="redo"], [data-action="swap"]')).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath('films-locked.png') });
  await act('note-menu').click();
  for (const label of ['Take out of the video', 'Move later', 'Trim clip']) await expect(menu.filter({ hasText: label })).toBeDisabled();
  await expect(menu.filter({ hasText: 'Preview' })).toBeEnabled();
  await page.keyboard.press('Escape');
  // Dragged, it stays; given footage, it does not take it; and its own is not taken from it.
  await dragTo(page, face('scene:open'), face('scene:end'), { at: 0.9 });
  await dragTo(page, face('asset:spare'), face('scene:open'), { drop: false });
  await expect(page.locator('#video-canvas-tip')).toHaveText('Locked');
  await page.mouse.up();
  await expect(card('scene:open')).not.toContainText('To be remade');
  await face('asset:photo').click();
  await expect(lines).toHaveCount(1);
  await expect(page.locator('#video-canvas-cuts button')).toHaveCount(0);
  expect(JSON.stringify(made.manifest())).toBe(before);
  // The rest of the film changes as ever.
  await face('scene:end').click();
  await field('text').fill('$19');
  await page.keyboard.press('Enter');
  await expect(bar).toContainText('Changes: 1');
  // A shot nobody filmed is as long as the user says.
  await act('longer').click();
  await expect.poll(() => made.manifest().scenes[1].duration).toBe(1.5);
  await act('shorter').click();
  await expect.poll(() => made.manifest().scenes[1].duration).toBe(1);
});
