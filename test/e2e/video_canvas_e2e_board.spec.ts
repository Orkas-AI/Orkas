import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

import type { Page } from '@playwright/test';

import { expect, OrkasTestApp, test } from './fixtures/orkas';
import { type CanvasTask, canvasParts, createCanvasTask, encode, enterTask, openCanvas, observeCanvasWrites, seedBoard, watchSends, whileAgentWorks } from './fixtures/video-canvas';

// A film's storyboard: confirming it, changing it before and after the film exists, comparing cuts
// and the bundle a delivery leaves. The plan is written by the Agent's own scripts, and the reads,
// the edits, the renders and the chat's attachments are the real app's. No service is called.

test.describe.configure({ timeout: process.platform === 'win32' ? 300_000 : 180_000 });

const lib = path.resolve(__dirname, '../../resources/builtin/marketplace/agents/79df9cc89f5f/skills/video-studio/scripts/lib');
const main = path.resolve(__dirname, '../../src/main');
const hash = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
const json = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8'));
const signed = (board: Record<string, unknown>) => ({ ...board, revision: hash(JSON.stringify(board)) });

/** The storyboard laid over the canvas: its frames, the tool open on it, and its buttons. */
function storyboard(page: Page) {
  const layer = page.locator('#video-canvas-storyboard');
  return {
    layer,
    detail: page.locator('#video-canvas-storyboard-review'),
    frames: layer.locator('.vc-review.is-frame'),
    frame: (shot: string) => layer.locator(`.vc-review.is-frame[data-shot="${shot}"]`),
    press: (name: string) => layer.locator(`[data-b="${name}"]`).first(),
    key: (name: string) => page.locator(`#video-canvas-storyboard-review [data-key="${name}"]`),
  };
}

/** Choose an entry of the panel's own menu. */
async function fromMenu(page: Page, label: string) {
  await page.locator('#video-canvas-menu').click();
  await page.locator('.context-menu-item', { hasText: label }).click();
}

/** The encoder's own red, a shade off the one it was given. */
const RED = /^#b[89a-d]4[0-4]2[0-4]$/;

const attached = (page: Page) => page.evaluate<string[]>('window.chatDraftAttachmentNames(currentCid)');
/** The change files staged for the chat, which the Agent applies. */
function changes(app: OrkasTestApp, version: number): any[] {
  const find = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => entry.isDirectory()
    ? find(path.join(dir, entry.name)) : new RegExp(`^changes-${version}.*\\.json$`).test(entry.name) ? [path.join(dir, entry.name)] : []);
  return find(path.join(app.workspaceRoot, 'account-e2e')).map(json);
}

test('only confirms the storyboard the user has seen', async ({ orkas: app }) => {
  const page = app.page!;
  const task = await createCanvasTask(app, 'Two storyboard revisions');
  const shots = ['open', 'turn'].map((id) => ({ id, frames: 50, purpose: id, subjects: [], action: `Move ${id}`, camera: 'Follow' }));
  const { target, plan } = await seedBoard(app, task, { shots, plan: { production: { video: 'off' } } });
  const services = await observeCanvasWrites(app);
  await enterTask(app, task.cid);
  await openCanvas(page, { width: 1760, height: 1000 });
  await page.evaluate(() => {
    const w = window as any;
    w.__confirmedStoryboards = [];
    w.sendInConversation = async (_cid: string, text: string) => {
      w.__confirmedStoryboards.push(text);
      return { started: true };
    };
  });
  const sends = () => page.evaluate(() => (window as any).__confirmedStoryboards as string[]);
  const { bar, card } = canvasParts(page);
  const confirm = bar.locator('[data-action="confirm"]');
  await expect(confirm).toBeEnabled();
  await expect(card('scene:turn')).toContainText('Move turn');

  const later = path.join(target, '../000002');
  const updated = signed({ ...plan, number: 2, shots: [shots[0], { ...shots[1], action: 'New action' }] });
  fs.mkdirSync(later);
  fs.writeFileSync(path.join(later, 'board.json'), JSON.stringify(updated));
  await confirm.click();

  await expect(page.getByRole('status').filter({ hasText: 'This plan has changed' })).toBeVisible();
  await expect(card('scene:turn')).toContainText('New action');
  await expect(confirm).toBeEnabled();
  expect((await services.calls('videoCanvas.review')).filter(({ payload }) => payload.action === 'approve')).toEqual([]);
  expect(await sends()).toEqual([]);

  await confirm.click();
  await expect.poll(sends).toHaveLength(1);
  const approvals = (await services.calls('videoCanvas.review')).filter(({ payload }) => payload.action === 'approve');
  expect(approvals).toHaveLength(1);
  expect(approvals[0].payload.revision).toBe(updated.revision);
});

test('cancels an unsent storyboard approval after leaving and returning to its film', async ({ orkas: app }) => {
  const page = app.page!;
  const task = await createCanvasTask(app, 'Switching between films');
  const shots = ['open', 'turn'].map(id => ({ id, frames: 50, purpose: id, subjects: [], action: `Move ${id}`, camera: 'Follow' }));
  const { production, target, plan } = await seedBoard(app, task, {
    title: 'Desk lamp', shots, plan: { production: { video: 'off' } },
  });
  const other = path.join(production, 'videos/short/direction/000001');
  fs.cpSync(target, other, { recursive: true });
  fs.writeFileSync(path.join(other, 'board.json'), JSON.stringify(signed({ ...plan, title: 'Short cut' })));

  const services = await observeCanvasWrites(app);
  await enterTask(app, task.cid);
  await openCanvas(page, { width: 1760, height: 1000 });
  await page.evaluate(() => {
    const w = window as any;
    w.__approvalSends = [];
    w.sendInConversation = async (_cid: string, text: string) => {
      w.__approvalSends.push(text);
      return { started: true };
    };
  });
  const sends = () => page.evaluate<string[]>('window.__approvalSends');
  const confirm = canvasParts(page).bar.locator('[data-action="confirm"]');
  const picker = page.locator('#video-canvas-production').getByRole('combobox');
  await expect(picker).toContainText('Desk lamp');
  await expect(confirm).toBeEnabled();

  const modelReads = async () => (await services.calls('videoCanvas.review'))
    .filter(({ payload }) => payload.action === 'models' && payload.video === 'main');
  const approvals = async () => (await services.calls('videoCanvas.review')).filter(({ payload }) => payload.action === 'approve');
  const count = (await modelReads()).length;
  await services.hold('videoCanvas.review');
  try {
    await confirm.click();
    await expect.poll(async () => (await modelReads()).length).toBeGreaterThan(count);
    for (const title of ['Short cut', 'Desk lamp']) {
      await picker.click();
      await page.getByRole('option', { name: title }).click();
      await expect(picker).toContainText(title);
    }
  } finally {
    await services.release('videoCanvas.review');
  }

  await expect(confirm).toBeEnabled();
  expect(await approvals()).toEqual([]);
  expect(await sends()).toEqual([]);
  await confirm.click();
  await expect.poll(sends).toHaveLength(1);
  expect(await approvals()).toMatchObject([{ payload: { video: 'main', action: 'approve' } }]);
});

test('a storyboard waits for the user, and what they change in it goes to the chat as one file', async ({ modelOrkas: app }, testInfo) => {
  const page = app.page!;
  const task = await createCanvasTask(app, 'Aurora');
  const { target, plan, board, storyboard: file } = await seedBoard(app, task, {
    title: 'Aurora', plan: { production: { video: 'off' } },
    subjects: [{ id: 'bottle', kind: 'product', look: 'Amber glass' }],
    shots: ['open', 'turn', 'hold'].map((id, index) => ({
      id, frames: 50, purpose: id, subjects: ['bottle'], action: `Move ${id}`, camera: 'Follow', still: id, locked: index === 2,
    })),
    assets: [['open', '0xddab55'], ['turn', '0xbb4322'], ['hold', '0x3377bb']].map(([id, color]) => ({ id, label: `${id}.png`, source: `color=c=${color}` })),
  });
  const sends = await watchSends(page);
  await page.setViewportSize({ width: 1920, height: 1080 });
  await enterTask(app, task.cid);
  const { bar, note, card, face, act, panel, toggle } = canvasParts(page);
  const { layer, detail, frames, frame, press, key } = storyboard(page);

  // It opens by itself: the film cannot go on without the user. Its shots stand where the film's will.
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(bar).toContainText('Look over the storyboard, then confirm it');
  await expect(bar.locator('[data-action="confirm"]')).toBeEnabled();
  await expect(card('scene:turn')).toContainText('Move turn');
  await expect(page.locator('.video-canvas-card.is-shot')).toHaveCount(3);
  await expect(layer).toBeHidden();

  // A shot's own note leads to that shot in the storyboard.
  await face('scene:turn').click();
  await expect(note).toContainText('Move turn');
  await act('board-shot').click();
  await expect(key('action')).toHaveValue('Move turn');
  await expect(frame('turn')).toHaveClass(/\bis-current\b/);
  await press('shots').click();
  await expect(frames).toHaveCount(3);
  await expect.poll(() => frame('turn').locator('img').evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0);
  await expect(frame('hold').locator('[data-b="lock"]')).toHaveAttribute('aria-pressed', 'true');

  // What a shot is made of, and the shots that share it.
  await frame('turn').locator('[data-b="sources"]').click();
  await detail.locator('[data-b="related"][data-id="bottle"]').click();
  await expect(detail.locator('[data-b="locate"]')).toHaveCount(3);
  await detail.locator('[data-b="locate"]').first().click();
  await expect(frame('open')).toHaveClass(/\bis-current\b/);
  await press('back').click();
  await expect(layer).toBeHidden();

  // The storyboard's file, opened from the chat, is this one.
  await page.locator('#video-canvas-close').click();
  await page.evaluate((args) => (window as any).openChatFileViewer(args.file, 'storyboard.html', { cid: args.cid }), { file, cid: task.cid });
  await expect(panel).toBeVisible();
  await expect(frame('turn')).toContainText('Move turn');

  // Its frames never overlap, and on a small window a shot can be changed and saved in reach.
  const boxes = await frames.evaluateAll((all) => all.map((one) => { const { x, y, width, height } = one.getBoundingClientRect(); return { x, y, width, height }; }));
  for (const [index, a] of boxes.entries()) {
    for (const b of boxes.slice(index + 1)) expect(a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y).toBe(true);
  }
  await page.screenshot({ path: testInfo.outputPath('storyboard-frames.png') });
  await page.setViewportSize({ width: 1040, height: 690 });
  await frame('turn').locator('[data-b="edit"]').click();
  await expect(press('save')).toBeInViewport({ ratio: 1 });
  await expect.poll(async () => {
    const save = (await press('save').boundingBox())!;
    return save.y + save.height <= (await bar.boundingBox())!.y;
  }).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('storyboard-small.png') });
  await press('shots').click();
  await page.setViewportSize({ width: 1920, height: 1080 });

  // Its documents, one chapter at a time.
  await press('docs').click();
  const chapters = detail.locator('[data-b="chapter"]');
  await expect(chapters).toHaveCount(10);
  await chapters.nth(6).click();
  await expect(detail.locator('[data-b="copy-one"]')).toHaveCount(3);
  const cuts = await chapters.nth(8).innerText();
  await chapters.nth(8).click();
  await expect(key('edit').locator('..')).toContainText(cuts);
  await key('edit').fill('Match on the turn');
  await chapters.last().click();
  await expect(detail.locator('.vc-report')).not.toBeEmpty();
  await press('shots').click();

  // Words being written stay through a read, a closed panel and an Agent at work.
  await frame('turn').locator('[data-b="edit"]').click();
  await key('camera').fill('Pan left');
  await expect(bar).toContainText('The storyboard has edits you haven’t saved');
  await expect(bar.locator('[data-action="confirm"]')).toHaveCount(0);
  await detail.locator('.vc-scroll').evaluate((element) => { element.scrollTop = 120; });
  await page.evaluate('VideoCanvas.refresh()');
  await expect(key('camera')).toHaveValue('Pan left');
  expect(await detail.locator('.vc-scroll').evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  await page.locator('#video-canvas-close').click();
  await toggle.click();
  await expect(key('camera')).toHaveValue('Pan left');
  await whileAgentWorks(app, task.cid, async () => {
    await expect(press('save')).toBeDisabled();
    await expect(key('camera')).toHaveValue('Pan left');
  });
  await expect(press('save')).toBeEnabled({ timeout: 30_000 });
  await expect(key('camera')).toHaveValue('Pan left');

  // Going to another shot keeps each one's words to itself.
  await frame('open').locator('p').click();
  await expect(key('action')).toHaveValue('Move open');
  await expect(key('camera')).toHaveValue('Follow');
  await frame('turn').locator('p').click();
  await expect(key('camera')).toHaveValue('Pan left');
  await press('save').click();

  // The look of the whole film, taken from a picture.
  await press('style').click();
  const shown = await detail.locator('.vc-step span').innerText();
  await press('next').click();
  await expect(detail.locator('.vc-step span')).not.toHaveText(shown);
  await press('prev').click();
  await expect(detail.locator('.vc-step span')).toHaveText(shown);
  await detail.locator('input[type="file"]').setInputFiles(path.join(path.dirname(target), '../../../media/turn.png'));
  await expect(detail.locator('input[type="color"]').first()).toHaveValue(RED);
  const palette = await detail.locator('input[type="color"]').evaluateAll((inputs) => inputs.map((input) => (input as HTMLInputElement).value));
  await key('brief').fill('Keep the highlights warm');
  await press('save').click();

  // Closed, the canvas still says there is work to save, and leads back to it.
  await press('back').click();
  await expect(layer).toBeHidden();
  await expect(bar).toContainText('The storyboard has edits you haven’t saved');
  await bar.locator('[data-action="open-board"]').click();
  await press('review').click();
  await expect(detail).toContainText('Pan left');
  await expect(detail).toContainText(`${cuts} · Match on the turn`);

  const exported = path.join(app.workspaceRoot, 'review.html');
  await app.electronApp!.evaluate(({ dialog }, filePath) => {
    const original = dialog.showSaveDialog;
    dialog.showSaveDialog = (async () => { dialog.showSaveDialog = original; return { canceled: false, filePath }; }) as typeof original;
  }, exported);
  await detail.locator('[data-b="export"][data-format="html"]').click();
  await expect.poll(() => fs.existsSync(exported)).toBe(true);
  for (const words of ['Pan left', 'Keep the highlights warm', 'Match on the turn']) expect(fs.readFileSync(exported, 'utf8')).toContain(words);

  // Sent, it is one file on the user's next message. Nothing goes by itself and the plan stays as it is.
  expect(await attached(page)).toHaveLength(0);
  await press('stage').click();
  await expect.poll(() => attached(page)).toHaveLength(1);
  await expect(press('stage')).toBeDisabled();
  // The bar says that it waits to be sent, not that it is unsaved, for as long as the file is there.
  await expect(bar).toContainText('Your storyboard edits are in the chat and apply once sent');
  await page.screenshot({ path: testInfo.outputPath('storyboard-staged.png') });
  await press('back').click();
  await expect(layer).toBeHidden();
  await expect(bar).toContainText('Your storyboard edits are in the chat and apply once sent');
  await page.locator('.chat-attach-remove:visible').click();
  await expect(bar).toContainText('The storyboard has edits you haven’t saved');
  await bar.locator('[data-action="open-board"]').click();
  await press('review').click();
  await press('stage').click();
  await expect.poll(() => attached(page)).toHaveLength(1);
  await expect(bar).toContainText('Your storyboard edits are in the chat and apply once sent');
  const sent = (await sends()).length;
  expect(sent).toBe(1);
  expect(json(path.join(target, 'board.json'))).toEqual(board);
  const [staged] = changes(app, 1);
  expect(staged).toMatchObject({ op: 'revise', base: board.revision, changes: [{ id: 'turn', camera: 'Pan left' }], style: { brief: 'Keep the highlights warm', palette } });
  const revised = require(path.join(lib, 'direction-board.cjs')).change(board, staged);
  expect(revised.shots[2]).toEqual((board as any).shots[2]);
  expect(revised.shots[1].camera).toBe('Pan left');
  expect(revised.creative.edit).toBe('Match on the turn');
  expect(revised.next).toBe('review');

  // A later plan never takes over edits made on this one.
  const later = path.join(target, '../000002');
  fs.mkdirSync(later);
  fs.writeFileSync(path.join(later, 'board.json'), JSON.stringify(signed({ ...plan, number: 2 })));
  await page.evaluate('VideoCanvas.refresh()');
  await expect(press('reload')).toBeVisible();
  await expect(press('stage')).toHaveCount(0);
  await press('reload').click();
  await page.locator('.ui-dialog-overlay.open [data-act="ok"]').click();
  await expect(frames).toHaveCount(3);
  await expect(press('reload')).toHaveCount(0);
  await press('back').click();
  await expect(bar).toContainText('Look over the storyboard, then confirm it');

  // Confirmed, it goes to VideoStudio as the user's message, once.
  await bar.locator('[data-action="confirm"]').click();
  await expect.poll(sends).toHaveLength(sent + 1);
  expect((await sends()).at(-1)).toContain('Aurora');
  await expect(page.locator('#chat-history .chat-message.assistant [data-role="final"]')).toHaveCount(2, { timeout: 30_000 });
});

test('storyboard edits not saved yet wait in their own task, and go when it is deleted', async ({ orkas: app }) => {
  const page = app.page!;
  const shots = ['open', 'turn'].map((id) => ({ id, frames: 50, purpose: id, subjects: [], action: `Move ${id}`, camera: 'Follow' }));
  const first = await createCanvasTask(app, 'Lamp');
  const second = await createCanvasTask(app, 'Chair');
  // Both keep their film under the same names.
  const lamp = await seedBoard(app, first, { title: 'Lamp', shots, plan: { production: { video: 'off' } } });
  await seedBoard(app, second, { title: 'Chair', shots, plan: { production: { video: 'off' } } });
  const { bar } = canvasParts(page);
  const { layer, frame, press, key } = storyboard(page);
  const unsaved = 'The storyboard has edits you haven’t saved';
  const show = async (task: CanvasTask) => {
    await enterTask(app, task.cid);
    await openCanvas(page, { width: 1760, height: 1000 });
  };

  await show(first);
  await fromMenu(page, 'Open storyboard');
  await frame('open').locator('[data-b="edit"]').click();
  await key('camera').fill('Pan left');
  await press('save').click();
  // One shot is changed and another is still being written when the user leaves.
  await frame('turn').locator('[data-b="edit"]').click();
  await key('action').fill('The lamp turns');

  await show(second);
  await expect(bar).toContainText('Look over the storyboard, then confirm it');
  await expect(layer).toBeHidden();
  await fromMenu(page, 'Open storyboard');
  await frame('turn').locator('[data-b="edit"]').click();
  await expect(key('action')).toHaveValue('Move turn');

  await show(first);
  await expect(bar).toContainText(unsaved);
  await expect(key('action')).toHaveValue('The lamp turns');
  await press('save').click();
  await press('review').click();
  await expect(layer).toContainText('Pan left');
  await expect(layer).toContainText('The lamp turns');
  // Left with nothing open, the edits still wait.
  await press('back').click();
  await show(second);
  await show(first);
  await expect(layer).toBeHidden();
  await expect(bar).toContainText(unsaved);
  expect(json(path.join(lamp.target, 'board.json'))).toEqual(lamp.board);

  await show(second);
  await page.evaluate((cid) => (window as any).VideoCanvas.forget(cid), first.cid);
  await show(first);
  await expect(bar).toContainText('Look over the storyboard, then confirm it');
});

test('cuts are compared on their own clocks, and a saved film takes a storyboard edit at once', async ({ orkas: app }, testInfo) => {
  const page = app.page!;
  const task = await createCanvasTask(app, 'Aurora');
  const { production, target, plan } = await seedBoard(app, task, {
    title: 'Aurora', waits: false, plan: { production: { video: 'off' } },
    subjects: [{ id: 'bottle', kind: 'product', look: 'Amber glass' }],
    shots: ['open', 'turn', 'hold'].map((id) => ({ id, frames: 50, purpose: id, subjects: ['bottle'], action: `Move ${id}`, camera: 'Follow', still: id })),
    assets: [['open', '0xddab55'], ['turn', '0xbb4322'], ['hold', '0x3377bb']].map(([id, color]) => ({ id, label: `${id}.png`, source: `color=c=${color}` })),
  });
  const files = path.join(production, 'versions');
  fs.mkdirSync(files);
  await encode(app, ['smptebars', 'testsrc2'].map((source, index) => ({ file: path.join(files, `v${index + 1}.mp4`), kind: 'video', source, sec: 6, width: 320, height: 180 })));
  const versions = ['v1', 'v2'].map((id) => ({ id, video_id: 'main', path: `versions/${id}.mp4`, duration_sec: 6, sha256: hash(fs.readFileSync(path.join(files, `${id}.mp4`))) }));
  const ledger = path.join(production, 'versions.json');
  fs.writeFileSync(ledger, JSON.stringify({ versions }));
  const history = versions.map(({ id, sha256 }, index) => ({ id, sha256, number: index + 1, video: 'main' }));
  const released = { ...plan, number: 2, next: 'produce', history, delivery: { id: 'v2', sha256: versions[1].sha256, duration: 6 } };
  const first = { ...released, number: 1, history: history.slice(0, 1), delivery: { id: 'v1', sha256: versions[0].sha256, duration: 6 },
    shots: (plan as any).shots.map((shot: object, index: number) => ({ ...shot, frames: [25, 75, 50][index] })) };
  fs.writeFileSync(path.join(target, 'board.json'), JSON.stringify(signed(first)));
  fs.mkdirSync(path.join(target, '../000002'));
  const current = signed(released);
  fs.writeFileSync(path.join(target, '../000002/board.json'), JSON.stringify(current));
  fs.writeFileSync(path.join(target, '../000002/storyboard.html'), 'local preview');
  await enterTask(app, task.cid);
  await openCanvas(page, { width: 1920, height: 1080 });
  const { bar, update, note, card } = canvasParts(page);
  const { layer, detail, frame, press, key } = storyboard(page);

  await fromMenu(page, 'Compare cuts');
  const player = detail.locator('video');
  const at = (one: ReturnType<typeof detail.locator>) => one.evaluate((video: HTMLVideoElement) => video.currentTime);
  await expect(player).toHaveCount(1);
  await expect.poll(() => player.first().evaluate((video: HTMLVideoElement) => video.duration)).toBe(6);
  await detail.locator('[data-b="seek"]').nth(1).click();
  await expect.poll(() => at(player.first())).toBeCloseTo(2, 1);
  await expect(frame('turn')).toHaveClass(/\bis-current\b/);
  // The same shot begins a second earlier in the first version, which keeps its own time map.
  await detail.locator('[data-b="primary"][data-id="v1"]').click();
  await expect(detail.locator('[data-b="primary"][data-id="v1"]')).toHaveAttribute('aria-pressed', 'true');
  await detail.locator('[data-b="seek"]').nth(1).click();
  await expect.poll(() => at(player.first())).toBeCloseTo(1, 1);
  await expect(detail.locator('#video-canvas-storyboard-at [data-b="edit"]')).toHaveCount(0);
  await detail.locator('[data-b="primary"][data-id="v2"]').click();
  await press('compare').click();
  await expect(player).toHaveCount(2);
  await expect.poll(() => player.last().evaluate((video: HTMLVideoElement) => video.muted)).toBe(true);
  await detail.locator('[data-b="seek"]').last().click();
  await expect.poll(() => at(player.last())).toBeCloseTo(4, 1);
  await expect(frame('hold')).toHaveClass(/\bis-current\b/);
  await page.screenshot({ path: testInfo.outputPath('storyboard-compare.png') });

  // Going back to the earlier cut is asked for in the chat and changes nothing by itself.
  await press('restore').click();
  await expect(detail).toContainText('v1');
  await press('stage').click();
  await expect.poll(() => attached(page)).toHaveLength(1);
  expect(changes(app, 2)).toEqual([{ op: 'revise', base: current.revision, changes: [], restore: 'v1' }]);
  expect(json(ledger)).toEqual({ versions });
  await press('shots').click();
  await press('back').click();
  await expect(layer).toBeHidden();

  // With a timeline saved, the storyboard's own edits go into it.
  const manifest = path.join(production, 'videos/main/manifest.json');
  const timeline = {
    schema_version: 3, id: 'main', label: 'Aurora cut', canvas: { width: 320, height: 180, fps: 25 },
    scenes: ['open', 'turn', 'hold'].map((id) => ({ id, clips: [{ id: `${id}-clip`, asset: id, in: 0, dur: 2 }] })),
  };
  // The same shots at other lengths: either side can follow the other, by asking in the chat.
  const longer = { ...timeline, scenes: timeline.scenes.map((scene, index) => (index === 1 ? { ...scene, clips: [{ ...scene.clips[0], dur: 3 }] } : scene)) };
  fs.writeFileSync(manifest, JSON.stringify(longer));
  fs.writeFileSync(path.join(production, 'videos/main/index.html'), '<main></main>');
  await page.evaluate('VideoCanvas.refresh()');
  await fromMenu(page, 'Open storyboard');
  await press('diff').click();
  await expect(detail.locator('.vc-entry')).toHaveCount(1);
  await expect(detail.locator('.vc-entry .vc-pair p')).toHaveText(['50', '75']);
  await page.screenshot({ path: testInfo.outputPath('storyboard-differs.png') });
  // One request waits in the chat at a time: the earlier cut asked for above is taken out first.
  const drafted = () => page.locator('#chat-input').innerText();
  await expect(press('pull')).toBeDisabled();
  await expect(press('push')).toBeDisabled();
  await page.locator('.chat-attach-remove:visible').click();
  await expect(press('push')).toBeEnabled();
  await press('pull').click();
  await expect.poll(drafted).toContain('Bring timeline edits into the storyboard');
  await press('push').click();
  await expect.poll(drafted).toContain('Use storyboard timing and edits for the timeline');
  expect(json(manifest)).toEqual(longer);
  fs.writeFileSync(manifest, JSON.stringify(timeline));
  await page.evaluate('VideoCanvas.refresh()');
  await expect(detail).toHaveCount(0);
  await press('back').click();
  await expect(bar).toContainText('Version 2 is ready');
  const film = page.locator('.video-canvas-screen video');
  const playing = await film.elementHandle();
  await fromMenu(page, 'Open storyboard');
  // A frame brings the film to it, behind the storyboard too.
  await frame('turn').locator('p').click();
  await expect.poll(() => playing!.evaluate((video) => (video as HTMLVideoElement).currentTime)).toBeCloseTo(2, 1);
  await frame('turn').locator('[data-b="edit"]').click();
  await key('camera').fill('Tentative change');
  await expect(bar).toContainText('The storyboard has edits you haven’t saved');
  await page.evaluate('VideoCanvas.refresh()');
  await expect(key('camera')).toHaveValue('Tentative change');
  await press('shots').click();
  await expect(bar).toContainText('Version 2 is ready');

  // What a shot is made of leads to it on the canvas: the picture itself, or the shot that shows it.
  await frame('turn').locator('[data-b="sources"]').click();
  await detail.locator('[data-b="asset"]').click();
  await expect(layer).toBeHidden();
  await expect(note).toBeVisible();
  await fromMenu(page, 'Open storyboard');
  await frame('turn').locator('[data-b="sources"]').click();
  await detail.locator('[data-b="timeline"]').click();
  await expect(layer).toBeHidden();
  await expect(note).toContainText('turn');
  await expect(card('scene:turn')).toHaveClass(/is-selected/);
  await fromMenu(page, 'Open storyboard');

  // A palette being picked and its words stay while the preview goes to another shot.
  await press('style').click();
  await detail.locator('input[type="file"]').setInputFiles(path.join(production, 'media/turn.png'));
  const shadow = detail.locator('input[type="color"]').first();
  await expect(shadow).toHaveValue(RED);
  const color = await shadow.inputValue();
  await key('brief').fill('Misty morning');
  await press('next').click();
  await page.evaluate('VideoCanvas.refresh()');
  await expect(shadow).toHaveValue(color);
  await expect(key('brief')).toHaveValue('Misty morning');
  await press('shots').click();

  // A caption may end in the new part of a lengthened shot. A later trim leaves a time that was set.
  const timing = (name: string) => detail.locator(`[data-num="${name}"]`);
  const editTiming = async () => {
    await frame('turn').locator('[data-b="edit"]').click();
    await detail.locator('details').filter({ has: page.locator('[data-num="cue_out"]') }).locator('summary').click();
  };
  await editTiming();
  await timing('frames').fill('56');
  await expect(timing('cue_out')).toHaveValue('56');
  await timing('cue_in').fill('51');
  await timing('cue_out').fill('55');
  await press('save').click();
  await expect(detail).toHaveCount(0);
  await expect(update).toBeEnabled();
  await editTiming();
  await expect(timing('frames')).toHaveValue('56');
  await expect(timing('cue_in')).toHaveValue('51');
  await expect(timing('cue_out')).toHaveValue('55');
  await timing('frames').fill('50');
  await press('save').click();
  await expect(timing('cue_out')).toHaveValue('55');
  await timing('cue_in').fill('3');
  await timing('cue_out').fill('48');
  await detail.locator('[data-for="need"][data-choice="graphics"]').click();
  await press('save').click();
  await expect(detail).toHaveCount(0);
  await editTiming();
  await expect(detail.locator('[data-for="need"][data-choice="graphics"]')).toHaveAttribute('aria-pressed', 'true');
  await press('shots').click();

  // Only that shot of the film changed. At its old length again it shows what the last version does,
  // so nothing waits for an update: the rest is the plan's own.
  expect(await playing!.evaluate((video) => video.isConnected)).toBe(true);
  const edited = json(manifest);
  expect(edited.scenes.map((scene: any) => scene.clips)).toEqual(timeline.scenes.map((scene) => scene.clips));
  expect(edited.scenes[1].design).toMatchObject({ need: 'graphics', cue_in: 3, cue_out: 48 });
  expect(edited.scenes[0].design.need).toBeUndefined();
  expect(json(ledger)).toEqual({ versions });
  expect(await attached(page)).toHaveLength(0);
  await expect(bar).toContainText('Version 2 is ready');
});

// A film the desktop delivered while its storyboard still names the edition before it, as after a
// restart in between.
async function deliverUnbundled(app: OrkasTestApp, task: CanvasTask) {
  const root = path.join(task.workspace, 'ad');
  const video = path.join(root, 'videos/main');
  const folder = path.join(video, 'direction/000001');
  const files = path.join(root, 'versions');
  for (const dir of [folder, files, path.join(root, 'media')]) fs.mkdirSync(dir, { recursive: true });
  await encode(app, ['smptebars', 'testsrc2'].map((source, index) => ({ file: path.join(files, `v${index + 1}.mp4`), kind: 'video', source, sec: 2, width: 320, height: 180 })));
  const versions = ['v1', 'v2'].map((id) => ({ id, video_id: 'main', path: `versions/${id}.mp4`,
    sha256: hash(fs.readFileSync(path.join(files, `${id}.mp4`))), duration_sec: 2, fps: 25, canvas: '320x180', shipped_at: '2026-01-01T00:00:00Z' }));
  const raw = { number: 1, handoff: true, output: 'video', scope: 'sequence', mode: 'director', next: 'produce', approvedAt: '2025-12-01T00:00:00Z',
    title: 'Turn', project: 'product', fps: 25, aspect: '16:9', model: 'generic', language: 'en', subjects: [],
    production: { video: 'off' }, look: 'warm', looks: [{ id: 'warm', light: 'Gold', palette: ['#110000', '#ffff00'] }],
    shots: ['open', 'turn'].map((id, index) => ({ id, frames: 25, camera: 'Wide', subjects: [], action: id, locked: index === 0 })),
    history: [{ id: 'v1', video: 'main', number: 1, sha256: versions[0].sha256 }],
    delivery: { id: 'v1', sha256: versions[0].sha256, duration: 2 } };
  const board = signed(raw);
  const ledger = path.join(root, 'versions.json');
  fs.writeFileSync(ledger, JSON.stringify({ versions }));
  fs.writeFileSync(path.join(folder, 'board.json'), JSON.stringify(board));
  fs.copyFileSync(path.join(files, 'v2.mp4'), path.join(root, 'media/original.mp4'));
  fs.writeFileSync(path.join(root, 'assets.json'), JSON.stringify({ assets: [{ id: 'original', origin: 'upload', kind: 'video', label: 'Turn', path: 'media/original.mp4' }] }));
  const timeline = { schema_version: 3, id: 'main', label: 'Turn', canvas: { width: 320, height: 180, fps: 25 },
    scenes: ['open', 'turn'].map((id, index) => ({ id, clips: [{ id: `${id}-clip`, asset: 'original', in: index, dur: 1 }],
      ...(index ? { text: { headline: { value: 'Turn' } } } : {}) })) };
  const manifest = path.join(video, 'manifest.json');
  fs.writeFileSync(manifest, JSON.stringify(timeline));
  fs.writeFileSync(path.join(video, 'index.html'), '<!doctype html><style>body{margin:0}main{position:relative;width:320px;height:180px}section{position:absolute;inset:0}</style>'
    + '<main data-composition-id="main"><section data-scene-id="open"></section>'
    + '<section data-scene-id="turn"><b data-slot="headline">Turn</b></section></main>');
  const snapshot = await app.electronApp!.evaluate(async (_electron, args) => {
    const require = (process as any).mainModule.require.bind((process as any).mainModule);
    return require(`${args.main}/features/video_timeline_render.ts`).snapshotTimelineForDelivery({ productionDirAbs: args.root, videoDirAbs: args.video });
  }, { main, root, video });
  fs.writeFileSync(path.join(video, '.last-render.json'), JSON.stringify({ ...snapshot, delivered_version_id: 'v2',
    output: 'render/main.mp4', visual_render: { output_sha256: versions[1].sha256 }, delivered_audio_sources_sha256: hash('[]') }));
  return { root, video, folder, files, versions, raw, board, ledger, timeline, manifest };
}

test('a matching delivery is bundled without rendering again, and an edit after it gets its own bundle', async ({ orkas: app }) => {
  const page = app.page!;
  const task = await createCanvasTask(app, 'Turn');
  const { root, video, folder, versions, raw, board, ledger, timeline, manifest } = await deliverUnbundled(app, task);
  fs.writeFileSync(manifest, JSON.stringify({ ...timeline, scenes: [...timeline.scenes].reverse() }));
  await enterTask(app, task.cid);
  await openCanvas(page, { width: 1800, height: 980 });
  const { bar, face, field, update, download } = canvasParts(page);
  const { detail, frame, press, key } = storyboard(page);

  // The film and the plan disagree: the storyboard shows where, and offers no bundle.
  await fromMenu(page, 'Open storyboard');
  await expect(press('diff')).toBeVisible();
  await expect(press('package')).toHaveCount(0);
  await press('diff').click();
  await expect(detail.locator('[data-b="chat"]')).toHaveCount(1);
  await expect(detail.locator('.vc-entry .vc-pair p')).toHaveText(['open', 'turn', 'turn', 'open']);
  await expect(detail.locator('[data-b="pull"], [data-b="push"]')).toHaveCount(0);
  fs.writeFileSync(manifest, JSON.stringify(timeline));
  await page.evaluate('VideoCanvas.refresh()');
  await expect(detail).toHaveCount(0);

  // In step again, the version there is can be bundled, and that does not hold back edits.
  await expect(press('package')).toBeEnabled();
  await frame('turn').locator('[data-b="edit"]').click();
  await expect(key('camera')).toBeEnabled();
  await press('shots').click();
  await press('package').click();
  const second = path.join(video, 'direction/000002');
  await expect.poll(() => fs.existsSync(path.join(second, 'board.json')), { timeout: 15_000 }).toBe(true);
  await expect(press('package')).toHaveCount(0);
  await frame('turn').locator('[data-b="edit"]').click();
  await expect(key('camera')).toHaveValue('Wide');
  await expect(key('action')).toHaveValue('turn');
  await expect(frame('open').locator('[data-b="lock"]')).toHaveAttribute('aria-pressed', 'true');
  const bound = json(path.join(second, 'board.json'));
  expect(bound.delivery).toMatchObject({ id: 'v2', sha256: versions[1].sha256 });
  expect(bound.shots).toEqual(raw.shots);
  const bundle = path.join(second, 'delivery.zip');
  expect(fs.existsSync(bundle)).toBe(true);
  expect(fs.existsSync(path.join(root, 'render'))).toBe(false);
  expect(json(ledger)).toEqual({ versions });
  const kept = hash(fs.readFileSync(bundle));
  await press('shots').click();
  await press('back').click();
  await expect(bar).toContainText('Version 2 is ready');

  // Changed words are put together into a new version, which gets a bundle of its own.
  await face('scene:turn').click();
  await expect(field('text')).toHaveValue('Turn');
  await field('text').fill('Turn again');
  await field('text').press('Enter');
  await expect.poll(() => json(manifest).scenes[1].text.headline.value).toBe('Turn again');
  await expect(bar).toContainText('Changes: 1');
  await expect(bar).not.toContainText('Shots to make:');
  await update.click();
  await expect.poll(() => json(ledger).versions.length, { timeout: 75_000 }).toBe(3);
  await expect(bar).toContainText('Version 3 is ready', { timeout: 30_000 });
  await expect(download).toBeEnabled();
  const latest = json(ledger).versions.at(-1);
  await expect.poll(() => fs.existsSync(path.join(video, 'direction/000003/delivery.zip')), { timeout: 15_000 }).toBe(true);
  expect(json(path.join(video, 'direction/000003/board.json')).delivery).toMatchObject({ id: latest.id, sha256: latest.sha256 });
  expect(hash(fs.readFileSync(bundle))).toBe(kept);

  // The locked shot stays locked, and the plan, the earlier cuts and other words stay as they were.
  await fromMenu(page, 'Open storyboard');
  await expect(press('package')).toHaveCount(0);
  await expect(frame('open').locator('[data-b="lock"]')).toHaveAttribute('aria-pressed', 'true');
  await frame('turn').locator('[data-b="edit"]').click();
  await expect(key('camera')).toHaveValue('Wide');
  await key('camera').fill('Orbit the bottle');
  await press('save').click();
  await expect.poll(() => json(manifest).scenes[1].design?.camera).toBe('Orbit the bottle');
  expect(json(manifest).scenes[1].text.headline.value).toBe('Turn again');
  expect(json(path.join(folder, 'board.json'))).toEqual(board);
  expect(versions.map((version) => hash(fs.readFileSync(path.join(root, version.path))))).toEqual(versions.map((version) => version.sha256));
});

test('a version that is not the one delivered is never bundled as it, and that is said', async ({ orkas: app }, testInfo) => {
  const page = app.page!;
  const task = await createCanvasTask(app, 'Turn');
  const { video, files, versions, ledger } = await deliverUnbundled(app, task);
  const cut = path.join(files, 'v2.mp4');
  const delivered = fs.readFileSync(cut);
  await enterTask(app, task.cid);
  await openCanvas(page, { width: 1800, height: 980 });
  const { bar, toggle } = canvasParts(page);
  const { layer, frame, press } = storyboard(page);

  await fromMenu(page, 'Open storyboard');

  fs.writeFileSync(cut, fs.readFileSync(path.join(files, 'v1.mp4')));
  await press('package').click();
  await expect(page.locator('.ui-toast', { hasText: 'The previous bundle is safe' })).toBeVisible({ timeout: 15_000 });
  await expect(press('package')).toHaveCount(0);
  await expect(press('chat')).toBeVisible();
  expect(fs.existsSync(path.join(video, 'direction/000002'))).toBe(false);
  await page.screenshot({ path: testInfo.outputPath('storyboard-unbundled.png') });

  // Back as it was, it can be tried again from a storyboard opened anew.
  fs.writeFileSync(cut, delivered);
  await press('back').click();
  await expect(layer).toBeHidden();
  await expect(bar).toContainText('Version 2 is ready');
  await page.locator('#video-canvas-close').click();
  await toggle.click();
  await fromMenu(page, 'Open storyboard');
  await expect(frame('turn')).toBeVisible();
  expect(json(ledger)).toEqual({ versions });
});

/** Words the page copies, kept here so that the user's own clipboard is left alone. */
async function watchCopies(page: Page) {
  await page.evaluate(() => {
    (window as any).__copied = [];
    navigator.clipboard.writeText = async (text: string) => { (window as any).__copied.push(text); };
  });
  return () => page.evaluate<string[]>('window.__copied');
}

test('a storyboard is relooked, tuned, locked and copied, and put back as it was', async ({ orkas: app }, testInfo) => {
  const page = app.page!;
  const task = await createCanvasTask(app, 'Can film');
  const { target } = await seedBoard(app, task, {
    title: 'Can film', plan: {
      production: { video: 'off' }, look: 'warm',
      looks: [{ id: 'warm', name: 'Golden hour', light: 'Gold', palette: ['#332211', '#ffcc88'] }, { id: 'cool', name: 'Blue hour', light: 'Blue', palette: ['#112233', '#88ccff'] }],
    },
    subjects: [{ id: 'can', kind: 'product', look: 'Matte steel' }],
    shots: [
      { id: 'spin', frames: 50, purpose: 'Spin', subjects: ['can'], action: 'The can turns', camera: 'Orbit', scene3d: { primitive: 'can', spin: 60 } },
      { id: 'pour', frames: 50, purpose: 'Pour', subjects: ['can'], action: 'It pours', camera: 'Close' },
      { id: 'end', frames: 50, purpose: 'End', subjects: [], action: 'The name', camera: 'Still' },
    ],
  });
  const copies = await watchCopies(page);
  await page.setViewportSize({ width: 1920, height: 1080 });
  await enterTask(app, task.cid);
  const { bar } = canvasParts(page);
  const { layer, detail, frames, frame, press, key } = storyboard(page);
  await expect(bar).toContainText('Look over the storyboard, then confirm it');
  await fromMenu(page, 'Open storyboard');
  await expect(frames).toHaveCount(3);

  // What a frame says is copied whole.
  await frame('pour').locator('[data-b="copy-brief"]').click();
  await expect.poll(copies).toHaveLength(1);
  for (const words of ['Pour', 'It pours', 'Close']) expect((await copies())[0]).toContain(words);

  // A shot drawn in 3D has its own controls. A number out of range is not saved.
  await frame('spin').locator('[data-b="edit"]').click();
  await detail.locator('details').filter({ has: page.locator('[data-num="spin"]') }).locator('summary').click();
  const spin = detail.locator('[data-num="spin"]');
  await expect(spin).toHaveValue('60');
  await spin.fill('99999');
  await press('save').click();
  await expect(page.locator('.ui-toast', { hasText: "That change can't be made." })).toBeVisible();
  await spin.fill('120');
  await detail.locator('[data-for="engine"][data-choice="blender"]').click();
  // Its choices stand together, the last one too.
  const engines = await detail.locator('[data-for="engine"]').evaluateAll((all) => all.map((one) => one.getBoundingClientRect()).map(({ left, right }) => ({ left, right })));
  for (const [index, one] of engines.slice(1).entries()) expect(one.left - engines[index].right).toBeLessThan(12);
  await page.screenshot({ path: testInfo.outputPath('storyboard-3d.png') });
  await press('save').click();
  await press('review').click();
  await expect(detail).toContainText('60 → 120');
  await expect(detail).toContainText('Blender');
  // Escape goes back a step at a time: from what is looked at to the frames.
  await detail.locator('.vc-scroll').focus().catch(() => {});
  await press('stage').focus();
  await page.keyboard.press('Escape');
  await expect(detail).toHaveCount(0);

  // Another look for the film, chosen among its own.
  await press('docs').click();
  const chapters = detail.locator('[data-b="chapter"]');
  await chapters.nth(2).click();
  await expect(detail.locator('[data-b="pick-look"]')).toHaveText(['Golden hour', 'Blue hour']);
  await detail.locator('[data-b="pick-look"][data-id="cool"]').click();
  await expect(detail.locator('[data-b="pick-look"][data-id="cool"]')).toHaveAttribute('aria-pressed', 'true');
  await expect(bar).toContainText('The storyboard has edits you haven’t saved');
  await press('save').click();
  // Its whole look has changed, so a shot is not locked in the old one.
  await frame('pour').locator('[data-b="lock"]').click();
  await expect(frame('pour').locator('[data-b="lock"]')).toHaveAttribute('aria-pressed', 'false');

  // Its documents can be copied, saved, or seen as the page they are.
  await press('docs').click();
  await chapters.nth(6).click();
  await detail.locator('[data-b="copy-one"]').first().click();
  await expect.poll(copies).toHaveLength(2);
  await press('copy').click();
  await expect.poll(copies).toHaveLength(3);
  expect((await copies())[2].length).toBeGreaterThan(200);
  const saved = path.join(app.workspaceRoot, 'prompts.md');
  await app.electronApp!.evaluate(({ dialog }, filePath) => {
    (dialog as any).showSaveDialog = async () => ({ canceled: false, filePath });
  }, saved);
  await detail.locator('[data-b="download"][data-file="prompts.md"]').click();
  await expect.poll(() => fs.existsSync(saved)).toBe(true);
  expect(fs.readFileSync(saved, 'utf8')).toBe(fs.readFileSync(path.join(target, 'prompts.md'), 'utf8'));
  await page.screenshot({ path: testInfo.outputPath('storyboard-prompts.png') });
  const original = await app.openPreview(() => press('original').click());
  await app.closePreview(original);

  // Everything changed here goes at once, after asking.
  await press('shots').click();
  await press('reset').click();
  const ask = page.locator('.ui-dialog-overlay.open');
  await ask.locator('[data-act="cancel"]').click();
  await expect(press('review')).toBeVisible();
  await press('reset').click();
  await ask.locator('[data-act="ok"]').click();
  await expect(press('review')).toHaveCount(0);
  await frame('spin').locator('[data-b="edit"]').click();
  await expect(detail.locator('[data-num="spin"]')).toHaveValue('60');
  await press('shots').click();
  await frame('pour').locator('[data-b="lock"]').click();
  await expect(frame('pour').locator('[data-b="lock"]')).toHaveAttribute('aria-pressed', 'true');
  await frame('pour').locator('[data-b="edit"]').click();
  await expect(key('camera')).toBeDisabled();
  await expect(press('save')).toHaveCount(0);
  await press('shots').click();
  await press('back').click();
  await expect(layer).toBeHidden();
  await bar.locator('[data-action="open-board"]').click();
  await press('reset').click();
  await ask.locator('[data-act="ok"]').click();
  await press('back').click();
  await expect(bar).toContainText('Look over the storyboard, then confirm it');
});

test('a storyboard the Agent changes is followed where the user reads it, and an older one leads to it', async ({ orkas: app }) => {
  const page = app.page!;
  const task = await createCanvasTask(app, 'Aurora');
  const { target, plan, storyboard: file } = await seedBoard(app, task, {
    title: 'Aurora', plan: { production: { video: 'off' } },
    shots: ['open', 'turn', 'hold'].map((id) => ({ id, frames: 50, purpose: id, subjects: [], action: `Move ${id}`, camera: 'Follow' })),
  });
  const later = (number: number, turn: string) => {
    const folder = path.join(target, `../${String(number).padStart(6, '0')}`);
    fs.cpSync(target, folder, { recursive: true });
    const board = signed({ ...plan, number, shots: (plan as any).shots.map((shot: any) => (shot.id === 'turn' ? { ...shot, action: turn } : shot)) });
    fs.writeFileSync(path.join(folder, 'board.json'), JSON.stringify(board));
    return path.join(folder, 'storyboard.html');
  };
  await page.setViewportSize({ width: 1920, height: 1080 });
  await enterTask(app, task.cid);
  const { bar, panel } = canvasParts(page);
  const { frame, press, key } = storyboard(page);
  await expect(bar).toContainText('Look over the storyboard, then confirm it');

  // Reading a shot, the user sees it change there. Nothing of theirs was in it.
  await fromMenu(page, 'Open storyboard');
  await frame('turn').locator('[data-b="edit"]').click();
  await expect(key('action')).toHaveValue('Move turn');
  later(2, 'Turn to the left');
  await page.evaluate('VideoCanvas.refresh()');
  await expect(key('action')).toHaveValue('Turn to the left');
  await expect(press('reload')).toHaveCount(0);

  // With words of the user's in it, it waits for them to say.
  await key('camera').fill('Pan');
  later(3, 'Turn to the right');
  await page.evaluate('VideoCanvas.refresh()');
  await expect(press('reload')).toBeVisible();
  await expect(key('camera')).toHaveValue('Pan');
  await expect(key('action')).toHaveValue('Turn to the left');
  await press('reload').click();
  await page.locator('.ui-dialog-overlay.open [data-act="ok"]').click();
  await expect(frame('turn')).toContainText('Turn to the right');
  await page.locator('#video-canvas-close').click();

  // The first one's file, opened from the chat, offers the latest, or itself to look at.
  const openOld = () => page.evaluate((args) => { void (window as any).openChatFileViewer(args.file, 'storyboard.html', { cid: args.cid }); }, { file, cid: task.cid });
  await openOld();
  const ask = page.locator('.ui-dialog-overlay.open');
  await expect(ask).toContainText('V1 → V3');
  await ask.locator('[data-act="ok"]').click();
  await expect(panel).toBeVisible();
  await expect(frame('turn')).toContainText('Turn to the right');
  await page.locator('#video-canvas-close').click();
  const old = await app.openPreview(async () => { await openOld(); await ask.locator('[data-act="cancel"]').click(); });
  await expect(panel).toBeHidden();
  await app.closePreview(old);
});
