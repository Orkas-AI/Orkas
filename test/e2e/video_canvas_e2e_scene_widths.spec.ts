import { expect, test } from './fixtures/orkas';
import { createCanvasTask, enterTask, openCanvas, seedFilm } from './fixtures/video-canvas';


test('shots keep one width whatever their length, in every row and language', async ({ orkas: app }, info) => {
  const page = app.page!;
  const task = await createCanvasTask(app, 'Keyframe layout with a long video title');
  await seedFilm(app, task.workspace, {
    label: 'Keyframe layout with a long video title', width: 540, height: 960, assets: [],
    scenes: [8, 17.2, 19.2, 19.2, 19.4, 11, 2].map((sec, index) => ({ id: `scene-${index + 1}`, sec, text: { headline: { value: `Scene ${index + 1}` } } })),
  });
  await enterTask(app, task.cid);
  await openCanvas(page);
  const shots = page.locator('.video-canvas-card.is-shot .video-canvas-face');
  await expect(shots).toHaveCount(7);

  for (const [width, height, lang] of [[1600, 900, 'zh'], [900, 700, 'en'], [1280, 800, 'pt']] as const) {
    await page.setViewportSize({ width, height });
    await page.evaluate((lang) => (window as any).setLang(lang), lang);
    await page.locator('#video-canvas-zoom-fit').click();
    // Until the board has settled at its new size.
    let boxes: Array<{ x: number; y: number; width: number; height: number }> = [];
    await expect.poll(async () => {
      const last = JSON.stringify(boxes);
      boxes = await shots.evaluateAll((all) => all.map((one) => { const { x, y, width, height } = one.getBoundingClientRect(); return { x, y, width, height }; }));
      return JSON.stringify(boxes) === last;
    }).toBe(true);
    const widths = boxes.map((box) => box.width);
    expect(Math.max(...widths) - Math.min(...widths)).toBeLessThan(0.5);
    // The reported defect needs a partial last row: compare where the shots stand, not their style.
    const next = boxes.findIndex((box) => box.y > boxes[0].y + box.height / 2);
    expect(next, `${lang} ${width} has a second row`).toBeGreaterThan(0);
    expect(Math.abs(boxes[next].x - boxes[0].x)).toBeLessThan(0.5);
    await expect(page.locator('[data-action="shot-add"]').first()).toBeVisible();
    await page.screenshot({ path: info.outputPath(`shots-${lang}-${width}.png`) });
  }
});
