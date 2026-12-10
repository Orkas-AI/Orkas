import { expect, type Page } from '@playwright/test';

// Draw on the current native page through the real mouse path. Start at the
// bottom right so overlapping saved number controls cannot steal the press.
export async function drawRegion(page: Page, opensEditor = true) {
  await page.locator('.region-question-open').click();
  await expect(page.locator('.region-inline-overlay')).toBeVisible();
  await expect.poll(() => page.evaluate(async () => {
    const r = await (window as any).orkas.invoke('regionQuestions.call', { action: 'view_geometry' });
    return r.ok && r.geometry?.pages.length > 0;
  }), { timeout: 30_000 }).toBe(true);
  const box = await page.evaluate(async () => {
    const { geometry: g } = await (window as any).orkas.invoke('regionQuestions.call', { action: 'view_geometry' });
    const frame = g.format==='preview'?{x:0,y:0}:document.querySelector('iframe[name="orkas-region-document"]')!.getBoundingClientRect();
    const c = g.clip, bar = document.querySelector('.region-inline-bar')!.getBoundingClientRect();
    const p = g.pages.find((p: any) => p.x + p.width > c.x && p.x < c.x + c.width && p.y + p.height > c.y && p.y < c.y + c.height);
    const x = frame.x + Math.max(p.x, c.x), y = frame.y + Math.max(p.y, c.y);
    const w = frame.x + Math.min(p.x + p.width, c.x + c.width) - x;
    const h = Math.min(frame.y + Math.min(p.y + p.height, c.y + c.height), bar.top - 8) - y;
    return { x: x + w * .1, y: y + h * .1, width: w * .6, height: h * .3 };
  });
  expect(box.width).toBeGreaterThan(2); expect(box.height).toBeGreaterThan(2);
  await page.mouse.move(box.x + box.width, box.y + box.height);
  await page.mouse.down();
  await page.mouse.move(box.x, box.y, { steps: 5 });
  await page.mouse.up();
  if (opensEditor) await expect(page.locator('.region-inline-form')).toBeVisible();
}
