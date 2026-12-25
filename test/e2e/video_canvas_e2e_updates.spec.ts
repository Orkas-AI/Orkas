import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { expect, test } from './fixtures/orkas';
import { canvasParts, createCanvasTask, enterTask, noteDelivered, openCanvas, seedFilm } from './fixtures/video-canvas';

test('removes an existing reference from a recorded video take in its note', async ({ orkas: app }, testInfo) => {
  const page = app.page!;
  const { cid, workspace } = await createCanvasTask(app, 'Take references');
  const film = await seedFilm(app, workspace, {
    assets: [
      { id: 'front', label: 'Front photo', source: 'testsrc2' },
      { id: 'side', label: 'Side photo', source: 'smptebars' },
      { id: 'take', kind: 'video', label: 'Lamp switches on', source: 'testsrc2',
        shot: 'hook', prompt: 'The lamp switches on', refs: ['front', 'side'] },
    ],
    scenes: [{ id: 'hook', asset: 'take' }],
  });
  const original = film.ledger();

  await enterTask(app, cid);
  await openCanvas(page);
  const { face, note } = canvasParts(page);
  await face('scene:hook').click();
  const front = note.getByRole('button', { name: 'Front photo', exact: true });
  const side = note.getByRole('button', { name: 'Side photo', exact: true });
  await expect(front).toBeVisible();
  await expect(side).toBeVisible();
  await note.locator('[data-action="use-remove"][data-card="asset:front"]').click();
  await expect(front).toHaveCount(0);
  await expect(side).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('retained-reference.png') });
  expect(film.ledger()).toEqual(original);
});


test('marks unseen canvas content while closed and clears the reminder when opened', async ({ orkas: app }, testInfo) => {
  const page = app.page!;
  const { cid, workspace } = await createCanvasTask(app, 'Canvas updates');
  await enterTask(app, cid);
  const { toggle, panel, face, field } = canvasParts(page);
  const dot = toggle.locator('.task-unread-dot');
  const refresh = () => page.evaluate(() => (window as any).VideoCanvas.refresh());
  await expect(toggle).toBeVisible();
  await expect(dot).toBeHidden();
  await refresh();
  await expect(dot).toBeHidden();

  const production = path.join(workspace, 'campaign');
  const video = path.join(production, 'videos', 'main');
  mkdirSync(video, { recursive: true });
  const writeVideo = (headline: string) => writeFileSync(path.join(video, 'manifest.json'), JSON.stringify({
    schema_version: 3, id: 'main', label: 'Campaign video',
    canvas: { width: 540, height: 960, fps: 30 },
    scenes: [{ id: 'opening', duration: 3, text: { headline: { value: headline } } }],
  }));
  writeVideo('First result');
  // The existing turn-completion refresh must reveal new work without opening the panel.
  await page.evaluate(cid => (window as any).VideoCanvas.notifyTurnEnd(cid), cid);
  await expect(dot).toBeVisible();
  await expect(panel).toBeHidden();
  await page.screenshot({ path: testInfo.outputPath('canvas-unseen.png') });
  await refresh();
  await expect(dot).toBeVisible();
  await toggle.click();
  await expect(panel).toBeVisible();
  await expect(dot).toBeHidden();
  await face('scene:opening').click();
  await expect(field('text')).toHaveValue('First result');

  writeVideo('Changed while open');
  await refresh();
  await expect(field('text')).toHaveValue('Changed while open');
  await expect(dot).toBeHidden();
  await page.locator('#video-canvas-close').click();
  await refresh();
  await expect(dot).toBeHidden();

  // Timestamps, layout preferences and busy state are not new content.
  writeVideo('Changed while open');
  writeFileSync(path.join(production, 'canvas.json'), JSON.stringify({ schema_version: 1, cards: { 'video:main': { x: 40, y: 20 } } }));
  await page.evaluate(async cid => {
    const runtime = window as any;
    runtime.VideoCanvas.notifyBusy(cid, true);
    runtime.VideoCanvas.notifyBusy(cid, false);
    await runtime.VideoCanvas.refresh();
  }, cid);
  await expect(dot).toBeHidden();

  writeVideo('Changed while closed');
  await refresh();
  await expect(dot).toBeVisible();
  await toggle.click();
  await expect(dot).toBeHidden();
  await expect(field('text')).toHaveValue('Changed while closed');
  await page.screenshot({ path: testInfo.outputPath('canvas-seen.png') });
  await page.locator('#video-canvas-close').click();
  await refresh();
  await expect(dot).toBeHidden();

  // A reminder belongs to its conversation, never the next task's toolbar.
  writeVideo('Another result');
  await refresh();
  await expect(dot).toBeVisible();
  const next = await app.invoke<any>('conversations.create', { title: 'Unrelated task' });
  await enterTask(app, next.conversation.conversation_id);
  await expect(toggle).toBeHidden();
  await expect(dot).toBeHidden();
});

// Reported 2026-12-23: a film delivered before 2026-11-27 got two new shots that were deleted
// again, and it still asked for an update and rendered every shot.
test('an earlier film asks for no update once the shots added to it are gone', async ({ orkas: app }) => {
  const page = app.page!;
  const { cid, workspace } = await createCanvasTask(app, 'Lamp film');
  const film = await seedFilm(app, workspace, {
    label: 'Desk lamp', assets: [{ id: 'photo', label: 'Front photo.png', source: 'testsrc2' }],
    scenes: [{ id: 'hook', asset: 'photo' }, { id: 'price', text: { headline: { value: 'Only $29' } } }],
    versions: [{ id: 'v1', source: 'testsrc2' }],
  });
  const script = path.join(film.video, 'look.js');
  const pageFile = path.join(film.video, 'index.html');
  writeFileSync(script, 'window.look = "warm";');
  writeFileSync(pageFile, readFileSync(pageFile, 'utf8').replace('</head>', '<script src="look.js"></script></head>'));
  await noteDelivered(app, film.production);
  // That release recorded neither the files the page links, nor the sound, nor the version.
  const recordFile = path.join(film.video, '.last-render.json');
  const { delivered_linked_page_sha256: _linked, delivered_audio_sources_sha256: _sound, delivered_version_id: _version, ...record } = JSON.parse(readFileSync(recordFile, 'utf8'));
  writeFileSync(recordFile, JSON.stringify({ ...record, output: 'render/main.mp4', source_sha256: record.delivered_source_sha256 }));
  const versionsFile = path.join(film.production, 'versions.json');
  const { versions } = JSON.parse(readFileSync(versionsFile, 'utf8'));
  writeFileSync(versionsFile, JSON.stringify({ versions: [{ ...versions[0], shipped_at: new Date(Date.now() + 1).toISOString() }] }));
  const manifest = readFileSync(path.join(film.video, 'manifest.json'), 'utf8');

  await enterTask(app, cid);
  await openCanvas(page);
  const { bar, update, download, menu, act, field } = canvasParts(page);
  const drafts = page.locator('.video-canvas-card[data-key^="draft:"]');
  await expect(bar).toContainText('Version 1 is ready');
  for (const count of [1, 2]) {
    await page.locator('[data-action="shot-add"]').click();
    await expect(drafts).toHaveCount(count);
    await expect(field('draft')).toBeFocused();
  }
  await expect(bar).not.toContainText('Version 1 is ready');
  for (const left of [1, 0]) {
    await drafts.first().locator('.video-canvas-face').click();
    await act('note-menu').click();
    await menu.filter({ hasText: 'Delete' }).click();
    await expect(drafts).toHaveCount(left);
  }

  await expect(bar).toContainText('Version 1 is ready');
  await expect(download).toBeVisible();
  await expect(update).toHaveCount(0);
  expect(readFileSync(path.join(film.video, 'manifest.json'), 'utf8')).toBe(manifest);
  // A file it links that is written again is a change, and the film can be made again.
  writeFileSync(script, 'window.look = "cold";');
  await page.evaluate('VideoCanvas.refresh()');
  await expect(update).toBeVisible();
  expect(existsSync(path.join(film.production, 'versions', 'main-v2.mp4'))).toBe(false);
});
