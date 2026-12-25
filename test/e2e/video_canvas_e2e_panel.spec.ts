import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { composerText, expectComposerText } from './fixtures/composer';
import { expect, OrkasTestApp, test } from './fixtures/orkas';
import { canvasParts, createCanvasTask, dragTo, encode, enterTask, joinVideoStudio, noteDelivered, openCanvas, seedFilm, watchSends, type SeedFilm } from './fixtures/video-canvas';

// The video canvas in the real app: a conversation made through the composer, a production on
// disk where the tools would write it, the real IPC and workspace mapping, media served over
// chat-media://local, and changes that come back as new versions from the real renderer.

const LONG_TITLE = 'A portable desk lamp with a very long campaign name that will not fit on one line of its card';

const PAGE = `<!doctype html>
<html><head><meta charset="UTF-8">
<style>
html, body { width: 540px; height: 960px; margin: 0; overflow: hidden; background: #123; color: #fff; font: 700 48px sans-serif; }
section { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; text-align: center; }
</style></head>
<body><main data-composition-id="main" style="position: relative; width: 100%; height: 100%; overflow: hidden">
  <section data-scene-id="hook"><h1 data-slot="headline">placeholder</h1></section>
  <section data-scene-id="price"><h1 data-slot="amount">placeholder</h1></section>
  <section data-scene-id="close"></section>
</main></body></html>
`;

type Seed = { production: string; versionsDir: string };

/** Final text can paint before the host finishes writing its conversation state. */
async function drainCanvasConversation(app: OrkasTestApp, cid: string): Promise<void> {
  await expect.poll(() => app.electronApp!.evaluate(async (_electron, args) => {
    const require = (process as any).mainModule.require.bind((process as any).mainModule);
    return require(args.bus).drainConversationWrites('account-e2e', args.cid);
  }, { bus: path.resolve(__dirname, '../../src/main/features/group_chat/bus.ts'), cid })).toBe(true);
}

function seedProduction(workspace: string, fps = 30): Seed {
  const production = path.join(workspace, 'ad');
  const video = path.join(production, 'videos', 'main');
  mkdirSync(video, { recursive: true });
  mkdirSync(path.join(production, 'media'), { recursive: true });
  mkdirSync(path.join(production, 'gen'), { recursive: true });
  mkdirSync(path.join(production, 'versions'), { recursive: true });
  writeFileSync(path.join(video, 'index.html'), PAGE);
  writeFileSync(path.join(video, 'manifest.json'), JSON.stringify({
    schema_version: 3,
    id: 'main',
    label: LONG_TITLE,
    canvas: { width: 540, height: 960, fps },
    scenes: [
      { id: 'hook', clips: [{ id: 'hook-clip', asset: 'pour-2', in: 0, dur: 1 }], text: { headline: { value: 'A bright idea' } } },
      { id: 'price', duration: 1, text: { amount: { fact_id: 'price' } } },
      { id: 'close', clips: [{ id: 'close-clip', asset: 'photo', in: 0, dur: 1 }] },
    ],
  }));
  writeFileSync(path.join(production, 'assets.json'), JSON.stringify({ assets: [
    { id: 'photo', kind: 'image', label: 'Front photo.png', path: 'media/photo.png', origin: 'upload' },
    { id: 'spare', kind: 'image', label: 'Side photo.png', path: 'media/spare.png', origin: 'upload' },
    { id: 'phone', kind: 'video', label: 'Phone clip.mp4', path: 'media/phone.mp4', origin: 'upload' },
    { id: 'pour-1', kind: 'video', label: 'Lamp turning on', path: 'gen/pour-1.mp4', origin: 'generated', shot: 'pour', prompt: 'first take', refs: [{ asset: 'photo', role: 'reference' }] },
    { id: 'pour-2', kind: 'video', label: 'Lamp turning on', path: 'gen/pour-2.mp4', origin: 'generated', shot: 'pour', prompt: 'second take', refs: [{ asset: 'photo', role: 'reference' }], model: 'doubao/doubao-seedance-2-0-260128', request: { prompt: 'second take', duration: 5 } },
  ] }));
  writeFileSync(path.join(production, 'product.json'), JSON.stringify({
    name: 'Desk lamp',
    facts: [
      { id: 'price', text: '$29', source: 'page' },
      { id: 'claim', text: 'Lasts ten years', source: 'unverified' },
    ],
    images: ['photo'],
  }));
  writeFileSync(path.join(production, 'versions.json'), JSON.stringify({ versions: [{
    id: 'v1',
    video_id: 'main',
    path: 'versions/main-v1.mp4',
    sha256: 'e2e',
    duration_sec: 3,
    canvas: '540x960',
    fps,
    integrated_lufs: null,
    shipped_at: '2026-11-05T00:00:00Z',
    warnings: [],
  }] }));
  return { production, versionsDir: path.join(production, 'versions') };
}

/** The seeded production's pictures and clips, made by the bundled FFmpeg the renderer also uses. */
async function encodeSeedMedia(app: OrkasTestApp, production: string, fps = 30): Promise<void> {
  await app.electronApp!.evaluate(async (_electron, args) => {
    const require = (process as any).mainModule.require.bind((process as any).mainModule);
    const { ffmpeg } = require(args.module).bundledFfmpegPaths();
    if (!ffmpeg) throw new Error('Bundled FFmpeg is required for this fixture');
    const encode = (argv: string[]) => new Promise<void>((resolve, reject) => {
      require('node:child_process').execFile(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', ...argv],
        { windowsHide: true, timeout: 60000 }, (error: Error | null) => error ? reject(error) : resolve());
    });
    const clip = (file: string, source: string, seconds: number) => encode([
      '-f', 'lavfi', '-i', `${source}=s=540x960:r=${args.fps}:d=${seconds}`,
      '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-threads', '1', file,
    ]);
    const still = (file: string, source: string) => encode(['-f', 'lavfi', '-i', `${source}=s=540x720:r=1:d=1`, '-frames:v', '1', file]);
    await still(`${args.dir}/media/photo.png`, 'testsrc2');
    await still(`${args.dir}/media/spare.png`, 'smptebars');
    await clip(`${args.dir}/media/phone.mp4`, 'testsrc', 2);
    await clip(`${args.dir}/gen/pour-1.mp4`, 'testsrc2', 1);
    await clip(`${args.dir}/gen/pour-2.mp4`, 'smptehdbars', 1);
    await clip(`${args.dir}/versions/main-v1.mp4`, 'testsrc2', 3);
  }, { module: path.resolve(__dirname, '../../src/main/util/bundled-runtime.ts'), dir: production.split(path.sep).join('/'), fps });
}

test.describe('video canvas', () => {
  test.describe.configure({ timeout: process.platform === 'win32' ? 300_000 : 180_000 });

  test('a film is seen, changed and put out again without a model', async ({ orkas: app }, testInfo) => {
    const { page, task, film, bar, panel, note, act, field, face, card, lines, screen, download, menu, versions, order, scene, waits, updateTo, choose } = await openNativeFilm(app, PORTRAIT_LAMP);
    const shot = (name: string) => page.screenshot({ path: testInfo.outputPath(`${name}.png`) });
    const pageBefore = readFileSync(path.join(film.video, 'index.html'), 'utf8');

    // The film, its shots and its footage, with the pictures really loaded.
    await expect(page.locator('#conversation-info-panel')).toBeHidden();
    await expect(page.locator('.video-canvas-card.is-shot')).toHaveCount(3);
    await expect(card('product')).toContainText('Desk lamp');
    await expect.poll(() => card('asset:photo').locator('img').evaluate((el) => (el as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
    await expect(screen).toHaveAttribute('src', /main-v1\.mp4/);
    await expect.poll(() => screen.evaluate((el) => (el as HTMLVideoElement).readyState)).toBeGreaterThan(0);
    await expect(bar).toContainText('Version 1 is ready');
    await expect(download).toBeEnabled();
    await shot('canvas-film');
    // Too small for its name, the product's card still shows what it is.
    await page.locator('#video-canvas-viewport').focus();
    for (let step = 0; step < 14; step += 1) await page.keyboard.press('-');
    await expect(card('product').locator('b')).toBeHidden();
    await expect(card('product').locator('.ui-icon')).toBeVisible();
    await page.keyboard.press('0');
    await expect(card('product').locator('b')).toBeVisible();

    // A shot opens its note, with a line from what it is made from, and nothing is written.
    const before = JSON.stringify(film.manifest());
    await face('scene:hook').click();
    await expect(note).toContainText('01');
    await expect(lines).toHaveCount(1);
    await expect(field('prompt')).toHaveValue('second take');
    await expect(field('text')).toHaveValue('A bright idea');
    await shot('canvas-note');
    expect(JSON.stringify(film.manifest())).toBe(before);
    expect(existsSync(path.join(film.production, 'canvas.json'))).toBe(false);

    // Another of its results goes in at a press. Back on the first, it is the film that went out.
    await note.locator('[data-action="result"][data-asset="pour-1"]').click();
    await expect.poll(() => scene('hook').clips[0].asset).toBe('pour-1');
    await waits(1, 1);
    // A result with no request on record can be shown, not made again.
    await expect(note).toContainText('no recorded request');
    await expect(act('redo')).toHaveCount(0);
    await note.locator('[data-action="result"][data-asset="pour-2"]').click();
    await expect.poll(() => scene('hook').clips[0].asset).toBe('pour-2');
    await expect(bar).toContainText('Version 1 is ready');

    // A caption saves on Enter, and Escape puts it back as it was.
    await field('text').fill('Never mind');
    await page.keyboard.press('Escape');
    await expect(field('text')).toHaveValue('A bright idea');
    await field('text').fill('Light your desk');
    await page.keyboard.press('Enter');
    await expect.poll(() => scene('hook').text.headline.value).toBe('Light your desk');
    await waits(1, 1);
    await expect(page.locator('.video-canvas-screen')).toContainText('Version 1, without your latest changes');
    await updateTo(2);
    expect(existsSync(path.join(film.production, 'versions', 'main-v2.mp4'))).toBe(true);
    expect(readFileSync(path.join(film.video, 'index.html'), 'utf8')).toBe(pageBefore);
    // Frames of the version stand in for the shots, so a drawn one has its picture too.
    await expect.poll(() => card('scene:price').locator('[data-part="pic"] img').evaluate((el) => (el as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);

    // Another order, another picture and a shot taken out all wait for one update.
    await dragTo(page, face('scene:close'), face('scene:hook'), { at: 0.1 });
    await expect.poll(order).toEqual(['close', 'hook', 'price']);
    expect(scene('hook').design).toEqual({ action: 'Switch on', camera: 'Wide' });
    await face('scene:hook').click();
    await act('swap').click();
    await expect(menu).toHaveText(['Front photo.png', 'Side photo.png', 'Phone clip.mp4', 'From a file']);
    await choose('Side photo.png');
    await expect.poll(() => scene('hook').clips[0].asset).toBe('spare');
    expect(scene('hook').clips[0].id).toBe('hook-clip');
    // The clip a model made for it is beside the film, to put back in.
    await expect(page.locator('.video-canvas-card.is-spare')).toContainText('Lamp turning on');
    await waits(2, 2);
    await updateTo(3);

    // Taken out it is kept beside the film with the picture it had there; put back, it is the film that went out.
    const cover = await card('scene:hook').locator('[data-part="pic"] img').getAttribute('src');
    await face('scene:hook').click();
    await act('note-menu').click();
    await choose('Take out of the video');
    await expect.poll(order).toEqual(['close', 'price']);
    const taken = page.locator('.video-canvas-card.is-spare', { hasText: 'Light your desk' });
    await expect(taken.locator('[data-part="pic"] img')).toHaveAttribute('src', cover!);
    await waits(1, 3);
    await taken.locator('.video-canvas-face').click();
    await expect(note).toContainText('Spare');
    await act('put-back').click();
    await expect.poll(order).toEqual(['close', 'hook', 'price']);
    expect(scene('hook')).toMatchObject({ design: { action: 'Switch on', camera: 'Wide' }, text: { headline: { value: 'Light your desk' } } });
    await expect(bar).toContainText('Version 3 is ready');

    // The last shot stays: a film has at least one.
    for (const id of order().slice(1)) {
      await face(`scene:${id}`).click();
      await act('note-menu').click();
      await choose('Take out of the video');
      await expect.poll(order).not.toContain(id);
    }
    // Each has its frame, the one the page draws too.
    const covers = page.locator('.video-canvas-card.is-spare [data-part="pic"] img');
    await expect(covers).toHaveCount(2);
    for (const picture of await covers.all()) await expect.poll(() => picture.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBeGreaterThan(0);
    await face(`scene:${order()[0]}`).click();
    await act('note-menu').click();
    await expect(menu.first()).toHaveText('Take out of the video');
    await expect(menu.first()).toBeDisabled();
    await page.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);
    while (await page.locator('.video-canvas-card.is-spare').count()) {
      // A note stands over them until it is closed.
      await page.locator('#video-canvas-viewport').focus();
      await page.keyboard.press('Escape');
      await expect(note).toBeHidden();
      const left = await page.locator('.video-canvas-card.is-spare').count();
      await page.locator('.video-canvas-card.is-spare .video-canvas-face').first().click();
      await act('put-back').click();
      await expect(page.locator('.video-canvas-card.is-spare')).toHaveCount(left - 1);
    }
    expect(order()).toHaveLength(4);

    // An older version plays without changing anything, and either can be saved as a file.
    await page.locator('[data-action="versions"]').click();
    await expect(menu).toHaveText(['Version 3 (latest)', 'Version 2', 'Version 1', 'Download']);
    await choose('Version 1');
    await expect(screen).toHaveAttribute('src', /main-v1\.mp4/);
    const saved = path.join(task.workspace, 'saved-copy.mp4');
    await app.electronApp!.evaluate(({ dialog }, file) => {
      (dialog as any).showSaveDialog = async () => ({ canceled: false, filePath: file });
    }, saved);
    await page.locator('[data-action="versions"]').click();
    await choose('Download');
    await expect.poll(() => existsSync(saved)).toBe(true);
    expect(readFileSync(saved).equals(readFileSync(path.join(film.production, 'versions', 'main-v1.mp4')))).toBe(true);
    await page.locator('[data-action="versions"]').click();
    await choose('Version 3');
    await expect(screen).toHaveAttribute('src', /main-v3\.mp4/);

    // Closed and opened again it is as it was; another task never shows it.
    await page.locator('#video-canvas-close').click();
    await expect(panel).toBeHidden();
    await expect(page.locator('#video-canvas-toggle')).toHaveAttribute('aria-expanded', 'false');
    await page.locator('#video-canvas-toggle').click();
    await expect(panel).toBeVisible();
    await expect(page.locator('#video-canvas-toggle')).toHaveAttribute('aria-expanded', 'true');
    const other = await createCanvasTask(app, 'Another task', { studio: false });
    await enterTask(app, other.cid);
    await expect(panel).toBeHidden();
    await expect(page.locator('#video-canvas-toggle')).toBeHidden();

    expect(versions()).toBe(3);
  });

  test('reviews a held-still render before publishing it from the canvas', async ({ modelOrkas }, testInfo) => {
    if (!modelOrkas.page) throw new Error('Orkas renderer is unavailable');
    const { page } = modelOrkas;
    await page.locator('#new-chat-btn').click();
    await page.locator('#new-chat-input').fill('Prepare a held-frame canvas review.');
    await page.locator('#new-chat-send-btn').click();
    await expect(page.locator('#panel-conversation')).toHaveClass(/\bactive\b/);
    await expect(page.locator('#chat-history .chat-message.assistant [data-role="final"]'))
      .toBeVisible({ timeout: 30_000 });
    const cid = String(await page.evaluate('currentCid'));
    await expect(page.locator('#video-canvas-toggle')).toBeHidden();

    await drainCanvasConversation(modelOrkas, cid);

    // Freeze the workspace so the seeded production lands where this conversation looks.
    const stateFile = path.join(modelOrkas.workspaceRoot, 'account-e2e', 'cloud', 'chats', cid, 'state.json');
    const state = JSON.parse(readFileSync(stateFile, 'utf8')) as Record<string, unknown>;
    state.workspace_dir = 'e2e-video-review';
    writeFileSync(stateFile, JSON.stringify(state), 'utf8');
    const workspace = path.join(modelOrkas.workspaceRoot, '..', 'userWorkSpace', 'e2e-video-review');
    const fixtureFps = 12;
    const { production } = seedProduction(workspace, fixtureFps);
    await encodeSeedMedia(modelOrkas, production, fixtureFps);

    const videoDir = path.join(production, 'videos', 'main');
    await modelOrkas.electronApp!.evaluate(async (_electron, args) => {
      const require = (process as any).mainModule.require.bind((process as any).mainModule);
      await require(args.module).noteTimelineBeforeChange({
        productionDirAbs: args.production,
        videoDirAbs: args.videoDir,
      });
    }, { module: path.resolve(__dirname, '../../src/main/features/video_timeline_render.ts'), production, videoDir });
    const manifestFile = path.join(videoDir, 'manifest.json');
    const heldManifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
    heldManifest.scenes = [{
      id: 'price',
      clips: [{ id: 'price-hold', asset: 'spare', in: 0, dur: 3 }],
      text: { amount: { fact_id: 'price' } },
    }];
    writeFileSync(manifestFile, JSON.stringify(heldManifest));
    const versionsPath = path.join(production, 'versions.json');
    const versionCount = () => (JSON.parse(readFileSync(versionsPath, 'utf8')).versions as unknown[]).length;

    const toggle = page.locator('#video-canvas-toggle');
    await modelOrkas.electronApp!.evaluate(async (_electron, args) => {
      const require = (process as any).mainModule.require.bind((process as any).mainModule);
      await require(args.module).bumpConversationActivity(args.uid, args.cid, new Date().toISOString(), { senderKind: 'agent', senderId: '79df9cc89f5f' });
    }, { module: path.resolve(__dirname, '../../src/main/features/chats.ts'), uid: 'account-e2e', cid });
    await expect.poll(async () => (await modelOrkas.invoke<{ productions: unknown[] }>('videoCanvas.read', { cid })).productions.length).toBe(1);
    await page.evaluate('VideoCanvas.probe(currentCid)');
    await expect(toggle).toBeVisible();
    await page.setViewportSize({ width: 1600, height: 960 });
    await toggle.click();
    const panel = page.locator('#video-canvas-panel');
    await expect(panel).toBeVisible();
    await expect(toggle).toHaveClass(/\bis-active\b/);
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await expect(page.locator('#conversation-info-panel')).toBeHidden();

    const update = panel.getByRole('button', { name: 'Update video', exact: true });
    await expect(update).toBeEnabled();
    await update.click();
    const review = panel.locator('#video-canvas-next', { hasText: 'Still images stay motionless' });
    await expect.poll(async () => {
      if (versionCount() > 1) return 'published before review';
      return await review.isVisible() ? 'review' : 'rendering';
    }, { timeout: 120_000 }).toBe('review');
    await expect(review).toContainText(/\d+%/);
    expect(versionCount()).toBe(1);
    await page.screenshot({ path: testInfo.outputPath('canvas-held-stills-en.png') });
    const pendingPreview = await modelOrkas.openPreview(() => review.getByRole('button', { name: 'Preview this version' }).click());
    await expect(pendingPreview.locator('.chat-file-viewer-video')).toHaveAttribute('src', /render.*main\.mp4/);
    await modelOrkas.closePreview(pendingPreview);
    await review.getByRole('button', { name: 'Return to editing' }).click();
    await expect(review).not.toBeVisible();
    expect(versionCount()).toBe(1);
    await expect(update).toBeEnabled();
    await update.click();
    await expect(review).toBeVisible({ timeout: 120_000 });
    expect(versionCount()).toBe(1);
    const draftRender = path.join(production, 'render', 'main.mp4');
    const renderedAt = statSync(draftRender).mtimeMs;
    await page.evaluate(() => (window as any).setLang('zh'));
    const chineseReview = panel.locator('[data-action="review-deliver"]');
    await expect(chineseReview).toHaveText('仍然更新');
    await page.screenshot({ path: testInfo.outputPath('canvas-held-stills-zh.png') });
    await chineseReview.click();
    await expect.poll(versionCount, { timeout: 30_000 }).toBe(2);
    await expect(canvasParts(page).screen).toHaveAttribute('src', /main-v2\.mp4/);
    expect(statSync(draftRender).mtimeMs).toBe(renderedAt);
    expect((JSON.parse(readFileSync(path.join(production, 'versions.json'), 'utf8')).versions.at(-1)).override.codes)
      .toEqual(['DELIVERY_HELD_STILLS']);
  });

  test('a shot no model made is made again from the words and footage it is given', async ({ modelOrkas: app }, testInfo) => {
    const { page, film, bar, menu, face, card, note, act, field, scene, versions, choose, update } = await openNativeFilm(app, PORTRAIT_LAMP);
    const sent = await watchSends(page);
    const uses = () => note.locator('.video-canvas-use > [data-action="show-footage"]').evaluateAll((rows) => rows.map((row) => row.getAttribute('aria-label')));
    const waits = (id: string) => card(`scene:${id}`).locator('.video-canvas-mark', { hasText: 'To be remade' });
    const paper = (id: string) => card(`scene:${id}`).locator('.video-canvas-paper');
    const before = film.manifest();

    // Footage is added and taken out, and there is no other way to change it.
    await face('scene:close').click();
    await expect(note).toContainText('Materials');
    await expect(act('use-add')).toHaveText('Add footage');
    await expect(note.locator('.video-canvas-note-actions')).toHaveCount(0);
    expect(await uses()).toEqual(['Phone clip.mp4']);
    await note.getByRole('button', { name: 'Remove Phone clip.mp4' }).click();
    expect(await uses()).toEqual([]);
    await expect(waits('close')).toBeVisible();
    await expect(paper('close')).toContainText('On a desk');
    await expect(bar).toContainText('Changes: 1');
    await expect(bar).toContainText('The Agent makes these in the chat');
    await act('use-add').click();
    await expect(menu).toHaveText(['Front photo.png', 'Side photo.png', 'Phone clip.mp4', 'Lamp turning on', 'From a file']);
    await choose('Phone clip.mp4');
    // As it was, nothing waits.
    await expect(waits('close')).toHaveCount(0);
    await expect(paper('close')).toHaveCount(0);
    await expect(bar).toContainText('Version 1 is ready');

    // Dropped on it, taken out where its line ends or on its picture, it is the same.
    for (const takeOut of [
      async () => { await face('asset:spare').click(); await page.locator('#video-canvas-cuts [data-card="scene:price"]').click(); },
      async () => { await face('scene:price').click(); await note.getByRole('button', { name: 'Remove Side photo.png' }).click(); },
    ]) {
      await dragTo(page, face('asset:spare'), face('scene:price'));
      await expect(waits('price')).toBeVisible();
      await expect.poll(uses).toEqual(['Side photo.png']);
      await takeOut();
      await expect(waits('price')).toHaveCount(0);
    }
    expect(film.manifest()).toEqual(before);

    // A file of the user's own joins the shot too. It waits, a restart of the page included.
    await face('scene:close').click();
    await note.getByRole('button', { name: 'Remove Phone clip.mp4' }).click();
    await act('use-add').click();
    const file = page.waitForEvent('filechooser');
    await choose('From a file');
    await (await file).setFiles(path.join(film.production, 'media/spare.png'));
    await expect.poll(uses).toHaveLength(1);
    const [added] = await uses();
    await field('design').first().fill('Say it was made with Orkas');
    await page.screenshot({ path: testInfo.outputPath('remake.png') });
    await update.click();
    await expect.poll(async () => (await sent()).length, { timeout: 30_000 }).toBe(1);
    const [asset] = JSON.parse(readFileSync(path.join(film.production, 'assets.json'), 'utf8')).assets.filter((row: { label: string }) => row.label === added);
    expect((await sent())[0]).toBe([
      `@VideoStudio Please remake these shots of the video "${LONG_TITLE}" as described, then update it:`,
      '- Shot 3 (use the id close), about 1 s: Say it was made with Orkas',
      '  Camera: Close',
      `  Use the footage "${added}" (${asset.id})`,
      '  No longer use the footage "Phone clip.mp4" (phone)',
      'How each is made is up to you: drawn in code or generated. Leave everything else as it is.',
    ].join('\n'));
    expect(scene('close').design.action).toBe('Say it was made with Orkas');
    expect(versions()).toBe(1);

    // This model only says hello, so the shot still waits. VideoStudio's version with it is what ends that.
    await expect(page.locator('#chat-history .chat-message.assistant [data-role="final"]')).toBeVisible({ timeout: 30_000 });
    await expect(waits('close')).toBeVisible();
    await expect(paper('close')).toBeVisible();
    const manifest = film.manifest();
    delete manifest.scenes[2].clips;
    manifest.scenes[2].duration = 2;
    film.writeManifest(manifest);
    const delivered = path.join(film.production, 'versions.json');
    const shipped = JSON.parse(readFileSync(delivered, 'utf8'));
    writeFileSync(delivered, JSON.stringify({ versions: [...shipped.versions, { ...shipped.versions[0], id: 'v2' }] }));
    await noteDelivered(app, film.production);
    await page.evaluate('VideoCanvas.refresh()');
    await expect(waits('close')).toHaveCount(0);
    await face('scene:close').click();
    expect(await uses()).toEqual([]);
    await expect(field('design').first()).toHaveValue('Say it was made with Orkas');
  });

  test('a picture the page draws stays where it is, and stock footage names its source', async ({ orkas: app }, testInfo) => {
    const pageUrl = 'https://pixabay.com/videos/woman-pouring-coffee-3195394/';
    const stock = (id: string, page_url: string, author: string) => ({
      origin: 'stock', source: { provider: 'pixabay', id, page_url, author, license: 'Pixabay Content License' },
    });
    const longAuthor = 'Anastasia Shuraeva-Konstantinopolskaya and the Morning Light Collective';
    const { page, film, face, act, note, card, toast, choose } = await openNativeFilm(app, {
      label: 'Launch', width: 540, height: 960, current: true,
      assets: [
        { id: 'pour', label: 'woman pouring coffee', source: 'testsrc2', path: 'media/stock/pour.png', row: stock('pixabay-image-3195394', pageUrl, 'Ana Lee') },
        { id: 'rain', label: 'rain on a window', source: 'smptebars', path: 'media/stock/rain.png', row: stock('pixabay-image-2', 'https://evil.example.com/', longAuthor) },
        { id: 'site', label: 'Site screenshot.png', source: 'smptebars', path: 'videos/main/assets/site.png', row: { origin: 'page' } },
        { id: 'clip', kind: 'video', label: 'Counter.mp4', source: 'testsrc', sec: 2 },
      ],
      scenes: [
        { id: 'hook', asset: 'pour', text: { headline: { value: 'Meet it' } } },
        { id: 'price', pagePicture: 'assets/site.png', text: { amount: { value: '$29' } } },
      ],
      versions: [{ id: 'v1', source: 'testsrc2' }],
    });
    const ledger = JSON.stringify(film.ledger());
    await app.electronApp!.evaluate(({ shell }) => {
      (globalThis as any).__opened = [];
      shell.openExternal = async (url: string) => { (globalThis as any).__opened.push(url); };
    });

    // Its card says who shows it. Replace says so too, before any file is picked, and delete keeps it.
    let chosen = 0;
    page.on('filechooser', () => { chosen += 1; });
    await face('scene:price').click();
    await expect(note.getByRole('button', { name: 'Remove Site screenshot.png' })).toBeVisible();
    await face('asset:site').click();
    await expect(note).toContainText('Shots using it: 1');
    await act('note-menu').click();
    await choose('Replace');
    await expect(toast('places this picture itself')).toBeVisible();
    expect(chosen).toBe(0);
    await act('note-menu').click();
    await choose('Delete');
    await expect(toast('still uses')).toBeVisible();
    await expect(card('asset:site')).toHaveCount(1);
    await page.screenshot({ path: testInfo.outputPath('canvas-page-picture.png') });

    // Only a page on the provider's own site is a link, and it opens in the browser.
    await face('asset:pour').click();
    const link = note.locator('a.video-canvas-credit');
    await expect(link).toHaveText('Pixabay · Ana Lee');
    await expect(link).toHaveAttribute('href', pageUrl);
    await link.click();
    await expect.poll(() => app.electronApp!.evaluate(() => (globalThis as any).__opened)).toEqual([pageUrl]);
    await expect(note).toContainText('woman pouring coffee');
    await link.focus();
    await expect(link).toBeFocused();
    await page.screenshot({ path: testInfo.outputPath('canvas-stock-credit.png') });
    await face('asset:rain').click();
    await expect(note.locator('.video-canvas-credit')).toContainText(longAuthor);
    await expect(note.locator('a.video-canvas-credit')).toHaveCount(0);
    expect(await note.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await face('asset:clip').click();
    await expect(note.locator('.video-canvas-credit')).toHaveCount(0);
    expect(JSON.stringify(film.ledger())).toBe(ledger);
  });

  // 2026-11-16: a film joined from generated shots with ffmpeg has no timeline to change here.
  test('a film made with ffmpeg alone plays, downloads and can be asked for again', async ({ orkas: app }, testInfo) => {
    const page = app.page!;
    const task = await createCanvasTask(app, 'Joined film');
    const production = path.join(task.workspace, 'airbattle');
    const shots = [['lock', 'Missile lock', 'testsrc2'], ['escape', 'Barrel roll', 'smptebars']];
    mkdirSync(path.join(production, 'shots'), { recursive: true });
    mkdirSync(path.join(production, 'versions'), { recursive: true });
    writeFileSync(path.join(production, 'assets.json'), JSON.stringify({ assets: shots.map(([id, label]) => ({
      id, kind: 'video', label, path: `shots/${id}.mp4`, origin: 'generated', shot: id, prompt: label,
    })) }));
    writeFileSync(path.join(production, 'versions.json'), JSON.stringify({ versions: [{
      id: 'v1', path: 'versions/airbattle-v1.mp4', sha256: 'e2e', duration_sec: 2, canvas: '480x270', fps: 24,
      integrated_lufs: null, shipped_at: '2026-11-16T00:00:00Z', warnings: [],
    }] }));
    await encode(app, [
      ...shots.map(([id, , source]) => ({ file: path.join(production, `shots/${id}.mp4`), kind: 'video', source, sec: 1, width: 480, height: 270 })),
      { file: path.join(production, 'versions/airbattle-v1.mp4'), kind: 'video', source: 'testsrc2', sec: 2, width: 480, height: 270 },
    ]);
    await enterTask(app, task.cid);
    await openCanvas(page, { width: 1760, height: 1000 });
    const { bar, screen, menu, download } = canvasParts(page);
    await expect(screen).toHaveAttribute('src', /airbattle-v1\.mp4/);
    await expect(bar).toContainText('Version 1 is ready');
    await expect(download).toBeEnabled();
    await expect(page.locator('.video-canvas-card.is-spare')).toHaveCount(2);
    await expect(page.locator('[data-action="shot-add"]')).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath('canvas-joined.png') });
    await page.locator('#video-canvas-menu').click();
    await expect(menu).toHaveText(['Upload footage', 'Another version', 'Edit in chat']);
    await menu.filter({ hasText: 'Another version' }).click();
    await expect(page.locator('#chat-input')).toBeFocused();
    expect((await composerText(page.locator('#chat-input'))).split('\n').filter((line) => line.trim())).toEqual([
      'Make another version of "airbattle-v1.mp4":', 'Use this footage and these shots:', '- Shot "Missile lock"', '- Shot "Barrel roll"',
    ]);
  });

  // Decided 2026-11-11: narration voiced here changes with its shot, and the film's one voice under
  // it; an update hands both to VideoStudio, and nothing is voiced on the canvas itself.
  test('narration and the voice change here, and VideoStudio voices them again', async ({}, testInfo) => {
    const speechEnv = ['ORKAS_TTS_BASE_URL', 'ORKAS_TTS_API_KEY', 'ORKAS_TTS_MODEL', 'ORKAS_TTS_VOICE'];
    const previous = Object.fromEntries(speechEnv.map((key) => [key, process.env[key]]));
    // One speech service, with one voice the narration does not have. Nothing calls it here.
    process.env.ORKAS_TTS_BASE_URL = 'http://127.0.0.1:9/v1';
    process.env.ORKAS_TTS_API_KEY = 'e2e-speech-secret';
    process.env.ORKAS_TTS_MODEL = 'e2e-speech-model';
    process.env.ORKAS_TTS_VOICE = 'e2e-bright-voice';
    const app = new OrkasTestApp(testInfo, { modelStub: true });
    try {
      await app.launch();
      const said = { hook: 'Bright light for late nights.', light: 'It charges in an hour.' };
      const voiced = (id: string, words: string, request: Record<string, unknown> = { route_ref: 'configured:old-voice', voice_ref: 'configured:old-voice:warm', language: 'en-US' }) => ({
        id, kind: 'audio', label: words, path: `voice/${id}.mp3`, origin: 'generated', prompt: words, request,
      });
      const page = app.page!;
      const task = await createCanvasTask(app, 'Launch film');
      const film = await seedFilm(app, task.workspace, {
        label: 'Launch', width: 540, height: 960, assets: [],
        scenes: [
          { id: 'hook', sec: 2, text: { headline: { value: 'Meet the lamp' } }, narration: { text: said.hook, asset: 'voice-hook' } },
          { id: 'light', sec: 2, narration: { text: said.light, asset: 'voice-light' } },
        ],
      });
      mkdirSync(path.join(film.production, 'voice'), { recursive: true });
      for (const id of ['voice-hook', 'voice-light']) writeFileSync(path.join(film.production, 'voice', `${id}.mp3`), 'bytes');
      const ledger = (rows: unknown[]) => writeFileSync(path.join(film.production, 'assets.json'), JSON.stringify({ assets: rows }));
      ledger([voiced('voice-hook', said.hook), voiced('voice-light', said.light)]);
      await enterTask(app, task.cid);
      await openCanvas(page, { width: 1760, height: 1000 });
      const sent = await watchSends(page);
      const { note, field, face, update, panel } = canvasParts(page);
      const voice = note.locator('[data-select="voice"] .ai-select-trigger');
      await expect(update).toHaveText('Make the video');
      await expect(page.locator('.video-canvas-card[data-key="scene:light"]')).toContainText(said.light);

      // The voice it has is no service's here, so it shows as the current one, and can change.
      await face('scene:light').click();
      await expect(field('narration')).toHaveValue(said.light);
      await expect(voice).toHaveText(/Current voice/);
      await expect(voice).toBeEnabled();
      await face('scene:hook').click();
      await expect(field('narration')).toHaveValue(said.hook);
      await page.screenshot({ path: testInfo.outputPath('canvas-narration.png') });

      // New words wait for the update, keep their audio, and go to VideoStudio to be voiced again.
      await field('narration').fill('Warm light for late nights.');
      await note.locator('header').click();
      await expect.poll(() => film.manifest().scenes[0].narration).toEqual({ text: 'Warm light for late nights.', asset: 'voice-hook' });
      await update.click();
      await expect.poll(async () => (await sent()).length).toBe(1);
      expect((await sent())[0]).toBe([
        '@VideoStudio The narration changed. Please update the video "Launch":',
        '- Scene 1 (hook): the narration now says "Warm light for late nights."',
        "Voice these lines again in the voice they have; where one no longer fits its scene, change that scene's length. Leave everything else as it is.",
      ].join('\n'));
      await expect(panel).not.toHaveClass(/\bis-read-only\b/, { timeout: 30_000 });

      // The film's voice changes for all its narration, and goes with the words still unvoiced.
      await face('scene:hook').click();
      await voice.click();
      await page.locator('.ai-select-item', { hasText: 'e2e-bright-voice' }).click();
      await expect(voice).toHaveText(/e2e-bright-voice/);
      const listed = await app.invoke<{ voices: Array<{ route_ref: string; voice_ref: string; name: string }> }>('videoCanvas.voices', { cid: task.cid, dir: 'ad', video: 'main' });
      const bright = listed.voices.find((item) => item.name === 'e2e-bright-voice')!;
      app.setModelMode('controlled-slow');
      try {
        await update.click();
        await expect.poll(async () => (await sent()).length).toBe(2);
        expect((await sent())[1]).toBe([
          '@VideoStudio The narration changed. Please update the video "Launch":',
          '- Scene 1 (hook): the narration now says "Warm light for late nights."',
          `- Change the voice to "e2e-bright-voice" (route_ref ${bright.route_ref}, voice_ref ${bright.voice_ref})`,
          "Voice all of the video's narration again in the new voice; where a line no longer fits its scene, change that scene's length. Leave everything else as it is.",
        ].join('\n'));
        await expect(panel).toHaveClass(/\bis-read-only\b/);
        await face('scene:hook').click();
        await expect(field('narration')).toHaveAttribute('readonly', '');
        await expect(voice).toBeDisabled();
        await page.screenshot({ path: testInfo.outputPath('canvas-voice-locked.png') });
      } finally {
        app.releaseControlledModelChunk();
        app.finishControlledModelStream();
        app.setModelMode('success');
      }
      await expect(panel).not.toHaveClass(/\bis-read-only\b/, { timeout: 30_000 });
      expect(JSON.stringify(film.manifest())).not.toContain('e2e-bright-voice');

      // Rows that name the voice some other way keep the words open and offer no voice to choose.
      ledger([voiced('voice-hook', said.hook, { voice: 'warm', route: 'legacy' }), voiced('voice-light', said.light, { voice: 'warm', route: 'legacy' })]);
      await page.evaluate('VideoCanvas.refresh()');
      await face('scene:light').click();
      await expect(voice).toHaveCount(0);
      await expect(field('narration')).not.toHaveAttribute('readonly', '');
    } finally {
      await app.dispose();
      for (const key of speechEnv) {
        if (previous[key] === undefined) delete process.env[key];
        else process.env[key] = previous[key];
      }
    }
  });
});

const PORTRAIT_LAMP: SeedFilm = {
  label: LONG_TITLE, width: 540, height: 960, current: true,
  assets: [
    { id: 'photo', label: 'Front photo.png', source: 'testsrc2' },
    { id: 'spare', label: 'Side photo.png', source: 'smptebars' },
    { id: 'phone', kind: 'video', label: 'Phone clip.mp4', source: 'testsrc', sec: 2 },
    { id: 'pour-1', kind: 'video', label: 'Lamp turning on', source: 'testsrc2', sec: 2, shot: 'pour', prompt: 'first take', refs: ['photo'], request: null },
    { id: 'pour-2', kind: 'video', label: 'Lamp turning on', source: 'smptehdbars', sec: 2, shot: 'pour', prompt: 'second take', refs: ['photo'] },
  ],
  scenes: [
    { id: 'hook', asset: 'pour-2', design: { action: 'Switch on', camera: 'Wide' }, text: { headline: { value: 'A bright idea' } } },
    { id: 'price', design: { action: 'The price' }, text: { amount: { fact_id: 'price' } } },
    { id: 'close', asset: 'phone', design: { action: 'On a desk', camera: 'Close' } },
  ],
  product: {
    name: 'Desk lamp',
    facts: [{ id: 'price', text: '$29', source: 'page' }, { id: 'claim', text: 'Lasts ten years', source: 'unverified' }],
    images: ['photo'],
  },
  versions: [{ id: 'v1', source: 'testsrc2' }],
};

const LOCAL_LAMP: SeedFilm = {
  label: 'Desk lamp', width: 640, height: 360, current: true,
  assets: [{ id: 'lamp', kind: 'video', label: 'Lamp clip', source: 'testsrc2', sec: 3 }],
  scenes: [{ id: 'lamp', asset: 'lamp', sec: 1, design: { purpose: 'Opening' } }],
  versions: [{ id: 'v1', source: 'testsrc2' }],
};

async function openNativeFilm(app: OrkasTestApp, seed: SeedFilm) {
  const page = app.page!;
  const task = await createCanvasTask(app, 'Lamp film');
  const film = await seedFilm(app, task.workspace, seed);
  await enterTask(app, task.cid);
  await openCanvas(page, { width: 1760, height: 1000 });
  const parts = canvasParts(page);
  return {
    page, task, film, ...parts,
    versions: () => JSON.parse(readFileSync(path.join(film.production, 'versions.json'), 'utf8')).versions.length,
    order: () => film.manifest().scenes.map((entry: { id: string }) => entry.id),
    updateTo: async (version: number) => {
      await parts.update.click();
      await expect(parts.bar).toContainText(`Version ${version} is ready`, { timeout: 120_000 });
      await expect(parts.screen).toHaveAttribute('src', new RegExp(`main-v${version}\\.mp4`));
    },
    choose: async (item: string) => { await page.locator('.context-menu-item:visible', { hasText: item }).click(); },
    scene: (id: string) => film.manifest().scenes.find((entry: { id: string }) => entry.id === id),
    waits: async (changes: number, version: number) => {
      await expect(parts.bar).toContainText(`Changes: ${changes}`);
      expect(JSON.parse(readFileSync(path.join(film.production, 'versions.json'), 'utf8')).versions).toHaveLength(version);
    },
  };
}

test('a shot with many words has them on a page of its note', async ({ orkas: app }, testInfo) => {
  const labels = ['Steady flight', 'Four forces in balance', 'Source: NASA', '02', 'Lift', 'Weight', 'Thrust', 'Drag'];
  const words = (values: string[]) => Object.fromEntries(values.map((value, index) => [`t${index + 1}`, { value }]));
  const { page, film, note, act, field, face, scene, waits } = await openNativeFilm(app, {
    ...LOCAL_LAMP, product: null, scenes: [
      { id: 'chart', sec: 3, design: { purpose: 'Level flight' }, text: words(labels), narration: { text: 'Lift holds the weight.' } },
      { id: 'title', design: { purpose: 'The lamp' }, text: words(['Desk lamp', 'Bright', '$29']) },
    ],
  });
  const row = act('words');

  // Three are fields in the note. More are one row that says how many, and the rest stays in reach.
  await face('scene:title').click();
  await expect(field('text')).toHaveCount(3);
  await expect(note).toContainText('Words 3');
  await expect(row).toHaveCount(0);
  await face('scene:chart').click();
  await expect(field('text')).toHaveCount(0);
  await expect(row).toHaveText('8 lines');
  await expect(note).toContainText('On-screen text');
  await expect(note).toContainText('Lift holds the weight.');
  await page.screenshot({ path: testInfo.outputPath('words-row.png') });

  // Its page lists them all by what they say, and each saves as it did in the note.
  await row.focus();
  await page.keyboard.press('Enter');
  await expect(act('note-back')).toBeFocused();
  await expect(field('text')).toHaveCount(8);
  expect(await field('text').evaluateAll((fields) => fields.map((entry) => (entry as HTMLInputElement).value))).toEqual(labels);
  await expect(note).not.toContainText('Words');
  await expect(note.getByLabel('Words 5')).toHaveValue('Lift');
  await field('text').nth(4).fill('Lift 1 g');
  await page.keyboard.press('Tab');
  await expect.poll(() => scene('chart').text.t5.value).toBe('Lift 1 g');
  await waits(1, 1);
  await expect(field('text').nth(5)).toBeFocused();
  await page.screenshot({ path: testInfo.outputPath('words-page.png') });

  // Escape leaves the field, then the page for the row that opened it, then the note.
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await expect(row).toBeFocused();
  await expect(note).toContainText('Lift holds the weight.');

  // Once few enough they are in the note again, whichever page is open.
  await row.click();
  await expect(field('text')).toHaveCount(8);
  const manifest = film.manifest();
  manifest.scenes[0].text = words(labels.slice(0, 2));
  film.writeManifest(manifest);
  await page.evaluate('VideoCanvas.refresh()');
  await expect(field('text')).toHaveCount(2);
  await expect(act('note-back')).toHaveCount(0);
  await expect(note).toContainText('Lift holds the weight.');
});

test('a workspace shows its canvas only where VideoStudio worked, and an empty one offers a start', async ({ orkas: app }, testInfo) => {
  const page = app.page!;
  const { panel, toggle } = canvasParts(page);
  // Files alone are not enough: a workspace folder can repeat between conversations.
  const task = await createCanvasTask(app, 'Lamp film', { studio: false });
  await seedFilm(app, task.workspace, LOCAL_LAMP);
  await enterTask(app, task.cid);
  await expect(toggle).toBeHidden();
  await joinVideoStudio(app, task.cid);
  await page.evaluate('VideoCanvas.probe(currentCid)');
  await expect(toggle).toBeVisible();
  await expect(panel).toBeHidden();

  const next = await createCanvasTask(app, 'Nothing yet');
  await enterTask(app, next.cid);
  await page.evaluate('VideoCanvas.open(currentCid)');
  const empty = page.locator('#video-canvas-empty');
  await expect(empty).toBeVisible();
  await expect(page.locator('#video-canvas-zoom-fit')).toBeHidden();
  await expect(page.locator('#video-canvas-next')).toBeHidden();
  await page.evaluate('setLang("zh")');
  await expect(page.locator('#video-canvas-title')).toHaveText('视频画布');
  await expect(empty).toBeVisible();
  await page.evaluate('setLang("en")');
  await page.screenshot({ path: testInfo.outputPath('canvas-empty.png') });
  // A template only fills the composer.
  await empty.locator('[data-action="template"]').first().click();
  await expectComposerText(page.locator('#chat-input'), /unboxing/i);
  await expect(page.locator('#chat-history .chat-message')).toHaveCount(0);
});

test('a shot picked on the canvas goes with the next message, and only that one', async ({ modelOrkas: app }, testInfo) => {
  const { page, face, note } = await openNativeFilm(app, PORTRAIT_LAMP);
  const composer = page.locator('.chat-rich-editor[data-rich-input-id=chat-input]');
  const chip = page.locator('.chat-shot-refs');
  await face('scene:hook').click();
  await expect(chip).toContainText('Shot 1');
  await expect.poll(() => chip.locator('img, video').first().evaluate((el) => (el as HTMLImageElement).naturalWidth || (el as HTMLVideoElement).videoWidth)).toBeGreaterThan(0);
  await page.locator('.video-canvas-card[data-key="scene:close"] .video-canvas-pick').click({ force: true });
  await expect(chip).toContainText('Shots: 2');
  await expect(note).toBeHidden();
  await page.screenshot({ path: testInfo.outputPath('canvas-picked-two.png') });
  await composer.click();
  await page.keyboard.insertText('Make these two warmer');
  await page.locator('#chat-send-btn').click();
  const mine = page.locator('#chat-history .chat-message.user').last();
  await expect(mine).toContainText('Make these two warmer');
  await expect(mine).toContainText('shot 1 (hook)');
  await expect(mine).toContainText('shot 3 (close)');
  await expect(chip).toBeHidden();
  await expect(page.locator('#chat-history .chat-message.assistant', { hasText: 'Hello from the local E2E model' })).toBeVisible({ timeout: 30_000 });
  await expect(page.locator('#chat-send-btn')).not.toHaveClass(/\bstreaming\b/);
  // Let go of, it is not sent with anything.
  await face('scene:hook').click();
  await expect(chip).toBeVisible();
  await chip.getByRole('button').last().click();
  await expect(chip).toBeHidden();
  await composer.click();
  await page.keyboard.insertText('And thank you');
  await page.locator('#chat-send-btn').click();
  await expect(page.locator('#chat-history .chat-message.user').last()).toContainText('And thank you');
  await expect(page.locator('#chat-history .chat-message.user').last()).not.toContainText('(hook)');
});
