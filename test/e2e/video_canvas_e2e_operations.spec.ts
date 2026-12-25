import { expect, OrkasTestApp, test } from './fixtures/orkas';
import {
  atRest, canvasParts, createCanvasTask, dragTo, enterTask, openCanvas, observeCanvasWrites, seedBoard, seedFilm, type SeedFilm,
} from './fixtures/video-canvas';

// What the canvas can be asked to do that no other journey passes through: several shots picked with a
// key held, results gone back to, the frames of a new shot, a change of price while the button is
// pressed, and the storyboard's pages and keys. The Web canvas is held to the same in
// PC/test/web/video-studio-task-{settings,recovery,board}.test.ts.

test.describe.configure({ timeout: process.platform === 'win32' ? 300_000 : 180_000 });

const LAMP: SeedFilm = {
  label: 'Desk lamp', current: true, width: 640, height: 360,
  assets: [
    { id: 'photo', label: 'Front photo.png', source: 'testsrc2' },
    { id: 'spare', label: 'Side photo.png', source: 'smptebars' },
    { id: 'third', label: 'Third photo.png', source: 'testsrc' },
    { id: 'phone', kind: 'video', label: 'Phone clip.mp4', source: 'testsrc', sec: 4 },
    { id: 'open-1', kind: 'video', label: 'Lamp turns on', source: 'smptehdbars', sec: 3, shot: 'open', prompt: 'A lamp turns on', refs: ['photo'] },
    { id: 'open-2', kind: 'video', label: 'Lamp turns on', source: 'testsrc2', sec: 3, shot: 'open', prompt: 'A lamp turns on', refs: ['photo'] },
  ],
  scenes: [
    { id: 'open', asset: 'open-1', sec: 2, design: { purpose: 'Switch on' } },
    { id: 'own', asset: 'phone', sec: 2, design: { purpose: 'At home' } },
    { id: 'end', sec: 2, design: { purpose: 'Price' }, text: { amount: { value: '$29' } } },
  ],
  versions: [{ id: 'v1', source: 'testsrc2' }],
};

async function openFilm(app: OrkasTestApp, offer = false) {
  const page = app.page!;
  const task = await createCanvasTask(app, 'Lamp film');
  const made = await seedFilm(app, task.workspace, LAMP);
  const writes = offer ? await observeCanvasWrites(app, { offer, film: made }) : undefined;
  await enterTask(app, task.cid);
  await openCanvas(page, { width: 1760, height: 1000 });
  return {
    page, writes, film: made, ...canvasParts(page), tip: page.locator('#video-canvas-tip'),
    draft: page.locator('.video-canvas-card[data-key^="draft:"]'),
    clipOf: (id: string) => made.manifest().scenes.find((scene: { id: string }) => scene.id === id).clips[0],
  };
}

test('several shots are picked with a key held, let go of one by one, and only the film\'s own', async ({ orkas: app }) => {
  const { page, face, card, note } = await openFilm(app);
  const chip = page.locator('.chat-shot-refs');
  await face('scene:open').click();
  await expect(chip).toContainText('Shot 1');
  await face('scene:end').click({ modifiers: ['Shift'] });
  await expect(chip).toContainText('Shots: 2');
  await expect(note).toBeHidden();
  // With several picked, a plain press goes on picking.
  await face('scene:own').click();
  await expect(chip).toContainText('Shots: 3');
  await expect(note).toBeHidden();
  await face('scene:own').click();
  await face('scene:open').click();
  await expect(chip).toContainText('Shot 3');
  await expect(card('scene:end')).toHaveClass(/is-selected/);
  await expect(card('scene:open')).not.toHaveClass(/is-selected/);
  // A new shot is not in the work yet, so a message cannot be about it.
  await page.locator('[data-action="shot-add"]').click();
  await expect(note).toBeVisible();
  await expect(page.locator('.video-canvas-card[data-key^="draft:"]')).toHaveCount(1);
  await expect(chip).toBeHidden();
});

test('another result of a shot goes in the film, and one that is refused does not look as if it had', async ({ orkas: app }) => {
  const services = await observeCanvasWrites(app);
  const { face, note, toast, clipOf } = await openFilm(app);
  await face('scene:open').click();
  const result = (id: string) => note.locator(`[data-action="result"][data-asset="${id}"]`);
  await expect(result('open-1')).toHaveAttribute('aria-pressed', 'true');
  await services.refuse('use_result');
  await result('open-2').click();
  await expect(toast("That didn't work. Try again.")).toBeVisible();
  await expect(result('open-1')).toHaveAttribute('aria-pressed', 'true');
  expect(clipOf('open').asset).toBe('open-1');
  await services.refuse();
  await result('open-2').click();
  await expect.poll(() => clipOf('open').asset).toBe('open-2');
  await expect(result('open-2')).toHaveAttribute('aria-pressed', 'true');
  await expect(result('open-1')).toHaveAttribute('aria-pressed', 'false');
  expect(await services.made()).toEqual([]);
});

test('a new shot takes two pictures as its frames, and rechecks a changed configured request', async ({ orkas: app }) => {
  const { page, face, note, act, field, tip, draft, menu, toast, writes } = await openFilm(app, true);
  await page.locator('[data-action="shot-add"]').click();
  await expect(field('draft')).toBeFocused();
  await page.keyboard.type('A hand reaches for the switch');
  // Beside the film it is made on its own.
  await act('note-menu').click();
  await menu.filter({ hasText: 'Take out of the video' }).click();
  const own = draft.locator('.video-canvas-face');
  await expect(draft).toHaveClass(/is-spare/);
  await atRest(draft);
  await dragTo(page, face('asset:photo'), own);
  await expect(note.locator('.video-canvas-use')).toHaveCount(1);
  await act('settings').click();
  await note.locator('[data-setting="method"][data-value="frames"]').click();
  await act('note-back').click();
  const says = async (from: string, words: string) => {
    await dragTo(page, face(from), own, { drop: false });
    await expect(tip).toHaveText(words);
    await page.keyboard.press('Escape');
    await page.mouse.up();
    await expect(tip).toBeHidden();
  };
  await atRest(draft);
  await says('asset:photo', 'Already used here');
  await says('asset:phone', 'Only images can go here');
  await dragTo(page, face('asset:spare'), own);
  await expect(note.locator('.video-canvas-use small')).toHaveText(['First frame', 'Last frame']);
  await atRest(draft);
  await says('asset:third', 'Frames take one or two images');

  await own.click();
  await expect(act('make')).toHaveText('Generate');
  await writes!.resumeOffer(true);
  await act('make').click();
  await expect(toast('The price changed. Check it, then press again.')).toBeVisible();
  expect(await writes!.made()).toEqual([]);
  await act('make').click();
  await expect.poll(async () => (await writes!.made()).length).toBe(1);
  await expect(draft).toHaveCount(0);
});

test('the storyboard is read page by page, and Escape never drops what was typed', async ({ orkas: app }) => {
  const page = app.page!;
  const task = await createCanvasTask(app, 'Can film');
  await seedBoard(app, task, {
    title: 'Can film', plan: { production: { video: 'off' } },
    subjects: [{ id: 'can', kind: 'product', look: 'Matte steel' }],
    shots: [
      { id: 'spin', frames: 50, purpose: 'Spin', subjects: ['can'], action: 'The can turns', camera: 'Orbit' },
      { id: 'pour', frames: 50, purpose: 'Pour', subjects: ['can'], action: 'It pours', camera: 'Close' },
      { id: 'end', frames: 50, purpose: 'End', subjects: [], action: 'The name', camera: 'Still' },
    ],
  });
  await page.setViewportSize({ width: 1920, height: 1080 });
  await enterTask(app, task.cid);
  const layer = page.locator('#video-canvas-storyboard');
  const detail = page.locator('#video-canvas-storyboard-review');
  const frame = (shot: string) => layer.locator(`.vc-review.is-frame[data-shot="${shot}"]`);
  const press = (name: string) => layer.locator(`[data-b="${name}"]`).first();
  const key = (name: string, n?: number) => detail.locator(`[data-key="${name}"]${n === undefined ? '' : `[data-n="${n}"]`}`);
  await page.locator('#video-canvas-menu').click();
  await page.locator('.context-menu-item', { hasText: 'Open storyboard' }).click();
  await expect(layer.locator('.vc-review.is-frame')).toHaveCount(3);

  // A frame is looked at large, and the next one in its place.
  await frame('spin').locator('[data-b="preview"]').click();
  await expect(detail).toContainText('The can turns');
  await frame('pour').locator('> p').click();
  await expect(detail).toContainText('It pours');
  await detail.locator('[data-b="edit"]').focus();
  await page.keyboard.press('Escape');
  await expect(detail).toHaveCount(0);

  await frame('pour').locator('[data-b="edit"]').click();
  await key('camera').fill('Pull back');
  await page.keyboard.press('Escape');
  await detail.locator('summary').first().focus();
  await page.keyboard.press('Escape');
  await expect(press('save')).toBeFocused();
  await expect(key('camera')).toHaveValue('Pull back');
  await frame('end').locator('> p').click();
  await expect(key('action')).toHaveValue('The name');

  // Each page keeps what was typed on the one before.
  await press('docs').click();
  const chapter = (n: number) => detail.locator('[data-b="chapter"]').nth(n);
  await key('title').fill('Can film, colder');
  await chapter(2).click();
  await key('appearance', 0).fill('Frosted steel');
  await chapter(4).click();
  await expect(key('camera', 1)).toHaveValue('Pull back');
  await chapter(7).click();
  await expect(detail.locator('.vc-entry')).toHaveCount(3);
  await chapter(9).click();
  await key('feedback', 2).fill('Hold it longer');
  await press('save').click();
  await press('review').click();
  for (const words of ['Can film, colder', 'Frosted steel', 'Close → Pull back', 'Hold it longer']) await expect(detail).toContainText(words);
  await press('shots').click();
  await frame('end').locator('[data-b="lock"]').focus();
  await page.keyboard.press('Escape');
  await expect(layer).toBeHidden();
});
