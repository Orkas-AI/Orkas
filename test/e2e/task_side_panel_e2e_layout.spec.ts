import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { expect, test } from './fixtures/orkas';
import { createCanvasTask, enterTask } from './fixtures/video-canvas';


test('aligns task side panels with the conversation header, and each keeps its own width', async ({ orkas: app }, testInfo) => {
  const page = app.page!;
  const { cid, workspace } = await createCanvasTask(app, 'Review the video campaign and its detailed production requirements '.repeat(4));
  const enter = () => enterTask(app, cid);
  const details = page.locator('#conversation-info-panel');
  const canvas = page.locator('#video-canvas-panel');
  const alignedHeader = async (bottomSelector: string, topSelector = bottomSelector) => {
    await expect.poll(() => page.evaluate(({ bottomSelector, topSelector }) => {
      const chat = document.getElementById('chat-header')!.getBoundingClientRect();
      const top = document.querySelector(topSelector)!.getBoundingClientRect().top;
      const bottom = document.querySelector(bottomSelector)!.getBoundingClientRect().bottom;
      return Math.max(Math.abs(chat.top - top), Math.abs(chat.bottom - bottom));
    }, { bottomSelector, topSelector })).toBeLessThanOrEqual(1);
  };
  const alignedDetails = () => alignedHeader('.conversation-info-tabs', '.conversation-info-header');
  // A film's shots need more room than the details do, so the canvas opens as wide as the
  // conversation can spare and keeps a width of its own, on the same edge.
  const switchToCanvas = async () => {
    const before = (await details.boundingBox())!;
    if (page.viewportSize()!.width <= 920) await page.locator('#conversation-info-close').click();
    await page.locator('#video-canvas-toggle').click();
    await expect(details).toBeHidden();
    await expect(canvas).toBeVisible();
    const after = (await canvas.boundingBox())!;
    expect(Math.abs(before.x + before.width - after.x - after.width)).toBeLessThanOrEqual(1);
    expect(after.width).toBeGreaterThanOrEqual(before.width - 1);
    await alignedHeader('.video-canvas-header');
  };

  await page.setViewportSize({ width: 1600, height: 900 });
  await enter();
  await page.locator('#conversation-info-toggle').click();
  await expect(details).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('details-default.png') });
  await alignedDetails();
  await switchToCanvas();
  await expect(page.locator('#video-canvas-empty')).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('canvas-empty.png') });

  // Resizing one leaves the other as it was, including after a reload.
  const opened = (await canvas.boundingBox())!.width;
  expect(opened).toBeGreaterThan(1600 * 0.45);
  const handle = page.locator('#video-canvas-resize');
  await handle.focus();
  await page.keyboard.press('ArrowRight');
  const resized = (await canvas.boundingBox())!.width;
  expect(resized).toBe(opened - 24);
  await page.locator('#conversation-info-toggle').click();
  expect((await details.boundingBox())!.width).toBeLessThan(resized);
  const drag = (await page.locator('#conversation-info-resize').boundingBox())!;
  await page.mouse.move(drag.x + drag.width / 2, drag.y + 100);
  await page.mouse.down();
  await page.mouse.move(drag.x - 80, drag.y + 100, { steps: 4 });
  await page.mouse.up();
  const savedWidth = (await details.boundingBox())!.width;
  await switchToCanvas();
  expect((await canvas.boundingBox())!.width).toBe(resized);
  await page.reload();
  await enter();
  await page.evaluate(() => (window as any).ConversationInfo.open());
  expect((await details.boundingBox())!.width).toBe(savedWidth);
  await switchToCanvas();
  expect((await canvas.boundingBox())!.width).toBe(resized);

  // Populated production cards use the same real renderer and IPC, without generating media.
  const video = path.join(workspace, 'campaign', 'videos', 'main');
  mkdirSync(video, { recursive: true });
  writeFileSync(path.join(video, 'manifest.json'), JSON.stringify({
    schema_version: 3, id: 'main', label: 'A long campaign video title '.repeat(8),
    canvas: { width: 540, height: 960, fps: 30 },
    scenes: [{ id: 'opening', duration: 3, text: { headline: { value: 'A bright idea' } } }],
  }));
  await page.evaluate(() => (window as any).VideoCanvas.refresh());
  await expect(page.locator('.video-canvas-card.is-shot')).toHaveCount(1);

  for (const [width, height, locale] of [[1600, 900, 'en'], [1000, 640, 'zh'], [900, 600, 'en']] as const) {
    await page.setViewportSize({ width, height });
    await page.evaluate(locale => (window as any).setLang(locale), locale);
    if (width <= 920) await page.locator('#video-canvas-close').click();
    await page.locator('#conversation-info-toggle').click();
    await alignedDetails();
    await page.screenshot({ path: testInfo.outputPath(`details-${width}-${locale}.png`) });
    await switchToCanvas();
    await expect(page.locator('#video-canvas-close')).toBeInViewport();
    await page.screenshot({ path: testInfo.outputPath(`canvas-${width}-${locale}.png`) });
  }

  // Editing the title changes the chat header's natural height without a window resize.
  await page.evaluate(cid => (window as any)._startConversationHeaderRename(cid), cid);
  await expect(page.locator('#chat-header-title-input')).toBeVisible();
  await alignedHeader('.video-canvas-header');
  await page.keyboard.press('Escape');
  await alignedHeader('.video-canvas-header');
  await page.evaluate(() => (window as any).ConversationInfo.open());
  await alignedDetails();
  await page.evaluate(cid => (window as any)._startConversationHeaderRename(cid), cid);
  await alignedDetails();
  await page.keyboard.press('Escape');
  await alignedDetails();
  await switchToCanvas();

  // Multiple productions and the working-state label must still fit the shared top band.
  const secondVideo = path.join(workspace, 'another-campaign', 'videos', 'main');
  mkdirSync(secondVideo, { recursive: true });
  writeFileSync(path.join(secondVideo, 'manifest.json'), JSON.stringify({
    schema_version: 3, id: 'main', label: 'Another video',
    canvas: { width: 540, height: 960, fps: 30 }, scenes: [{ id: 'opening', duration: 3 }],
  }));
  await page.setViewportSize({ width: 1000, height: 640 });
  await page.evaluate(async cid => {
    const runtime = window as any;
    runtime.setLang('zh');
    await runtime.VideoCanvas.refresh();
    runtime.VideoCanvas.notifyBusy(cid, true);
  }, cid);
  await alignedHeader('.video-canvas-header');
  await expect(page.locator('#video-canvas-production')).toBeVisible();
  await expect(page.locator('#video-canvas-status')).toBeVisible();
  expect(await page.locator('.video-canvas-header').evaluate(header => {
    const box = header.getBoundingClientRect();
    return Array.from(header.children).filter(child => !(child as HTMLElement).hidden).every(child => {
      const bounds = child.getBoundingClientRect();
      return bounds.top >= box.top && bounds.bottom <= box.bottom && bounds.right <= box.right;
    });
  })).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('canvas-working-multiple.png') });
});
