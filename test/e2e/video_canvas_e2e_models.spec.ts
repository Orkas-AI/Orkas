import { readFileSync } from 'node:fs';
import path from 'node:path';

import { expect, test } from './fixtures/orkas';
import {
  canvasParts, createCanvasTask, enterTask, observeCanvasWrites, openCanvas, pickModel, seedFilm,
} from './fixtures/video-canvas';

test('a canvas shot uses its configured service while conversation keeps its own model', async ({ modelOrkas: app }, info) => {
  const page = app.page!;
  const model = (await app.invoke<any>('auth.listComposerEntries')).entries.find((entry: any) => entry.selectable !== false);
  await app.invoke('auth.selectEntry', { entryId: model.entryId });
  const task = await createCanvasTask(app, 'Configured shot');
  const film = await seedFilm(app, task.workspace, {
    assets: [{ id: 'first', kind: 'video', label: 'Existing footage', source: 'testsrc2', sec: 2 }],
    scenes: [{ id: 'begin', sec: 1, asset: 'first', design: { purpose: 'Opening' } }],
    versions: [{ id: 'v1', source: 'testsrc2' }],
    current: true, width: 640, height: 360,
  });
  const writes = await observeCanvasWrites(app, { offer: true, alternate: true, film });
  await enterTask(app, task.cid);
  await openCanvas(page, { width: 1760, height: 1000 });
  const { act, bar, field, menu, note, update } = canvasParts(page);
  await page.locator('[data-action="shot-add"]').click();
  await expect(field('draft')).toBeFocused();
  await page.keyboard.insertText('The lamp turns toward a window.');
  await pickModel(page, 'Alternate test service');
  await expect(bar).toContainText('your own service account');
  const stored = () => Object.values(JSON.parse(readFileSync(path.join(film.production, 'canvas.json'), 'utf8')).drafts);
  await expect.poll(stored).toEqual([expect.objectContaining({ choice: 'alternate-configured-service' })]);
  await update.click();
  const dialog = page.locator('.ui-dialog-overlay.open');
  await expect(dialog).toContainText('your own service account');
  await page.screenshot({ path: info.outputPath('canvas-own-service.png') });
  expect(await writes.made()).toEqual([]);
  await dialog.locator('[data-act="ok"]').click();
  await expect(bar).toContainText('Version 2 is ready', { timeout: 120_000 });
  expect(await writes.made()).toHaveLength(1);
  expect(film.ledger()).toContainEqual(expect.objectContaining({
    route_ref: 'alternate-configured-service', prompt: 'The lamp turns toward a window.',
  }));
  await page.locator('#video-canvas-close').click();
  const composer = page.locator('.chat-rich-editor[data-rich-input-id="chat-input"]');
  await composer.fill('Summarize what we made.');
  await page.locator('#chat-send-btn').click();
  await expect(page.locator('#chat-history .chat-message.assistant').last()).toContainText('Hello from the local E2E model.');
  expect(app.modelRequests.at(-1)?.model).toBe(model.model);
  await expect(note).toBeHidden();
  await expect(act('note-menu')).toBeHidden();
  await expect(menu).toHaveCount(0);
});
