import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, test, type Locator } from '@playwright/test';
import sharp from 'sharp';

test.use({ launchOptions: { executablePath: process.env.ORKAS_E2E_BROWSER_PATH } });

const lib = path.resolve(__dirname, '../../resources/builtin/marketplace/agents/79df9cc89f5f/skills/video-studio/scripts/lib');
const { start, briefs, change } = require(path.join(lib, 'direction-board.cjs'));
const { documents } = require(path.join(lib, 'direction-export.cjs'));

test('compares a real shot offline and returns only the chosen colours and text, preserving locked shots', async ({ page }, info) => {
  const errors: string[] = [];
  page.on('pageerror', e => errors.push(e.name));
  page.on('console', msg => { if (['error', 'warning'].includes(msg.type())) errors.push(msg.type()); });
  page.on('request', req => { if (/^https?:/.test(req.url())) errors.push('network'); });
  const image = (background: string) => sharp({ create: { width: 96, height: 54, channels: 3, background } }).png().toBuffer();
  const shot = { frames: 48, action: 'Turn', camera: 'Follow', subjects: [], still: 'frame' };
  const board = { ...start({ op: 'start', output: 'video', scope: 'continuity', title: 'Study', fps: 24, aspect: '16:9',
    looks: [{ id: 'dawn', light: 'gold light', palette: ['#162340', '#e5ac73'] }], look: 'dawn',
    shots: [{ ...shot, id: 'hold', locked: true }, { ...shot, id: 'move' }] }), revision: 'a'.repeat(64), number: 1 };
  const images = new Map([['frame', 'data:image/png;base64,' + (await image('#bb6644')).toString('base64')]]);
  const file = info.outputPath('board.html');
  fs.writeFileSync(file, documents(board, briefs(board), images)['storyboard.html']);
  await page.goto(pathToFileURL(file).href);
  const open = page.getByRole('button', { name: /edit.*style/i });
  await expect(open).toBeVisible({ timeout: 2000 });
  const dialog = page.getByRole('dialog');
  const button = (name: RegExp) => dialog.getByRole('button', { name });
  const photo = (id: string) => page.locator('[data-shot="' + id + '"] figure img');
  // Sample the uniform subject, excluding fractional card borders, badges and pointer hover.
  async function centre(frame: Locator) {
    const pixel = await sharp(await frame.screenshot()).resize(1, 1, { fit: 'cover', kernel: 'nearest' })
      .removeAlpha().raw().toBuffer();
    return [...pixel];
  }
  const original = await centre(photo('hold'));
  expect(original).toEqual([187, 102, 68]);
  await open.click();
  const text = dialog.getByRole('textbox');
  await text.fill('Discard this');
  await button(/cancel/i).click();
  await expect(page.locator('[data-do=patch]')).toBeDisabled();
  await open.click();
  await expect(text).toHaveValue('');
  const note = 'Mist on dark metal <b>no lettering</b>';
  await text.fill(note);
  await button(/apply/i).click();
  await expect(page.locator('.style-state')).toContainText(note);
  expect(await centre(photo('move'))).toEqual(original);
  await open.click();
  await expect(text).toHaveValue(note);
  const silver = dialog.getByRole('radio', { name: /silver/i });
  await silver.check();
  expect(new Set(await centre(dialog.locator('label:has(input:checked) img'))).size).toBe(1);
  await expect(button(/apply/i)).toBeEnabled();
  const upload = dialog.locator('input[type=file]');
  await upload.setInputFiles({ name: 'broken.png', mimeType: 'image/png', buffer: Buffer.from('not an image') });
  await expect(dialog.getByRole('alert')).toContainText(/image/i);
  await expect(text).toHaveValue(note);
  const ref = await image('#309840');
  await upload.setInputFiles({ name: 'private.png', mimeType: 'image/png', buffer: ref });
  await expect(button(/replace image/i)).toBeEnabled();
  await expect(dialog.getByRole('alert', { includeHidden: true })).toBeEmpty();
  const variants = dialog.getByRole('radio');
  await expect(variants).toHaveCount(3);
  const visible = new Set<string>();
  for (let i = 0; i < 3; i++) {
    await variants.nth(i).check();
    const frame = dialog.locator('label:has(input:checked) img');
    visible.add((await centre(frame)).join(','));
  }
  expect(visible.size).toBe(3);
  await button(/apply/i).click();
  await expect(dialog).toHaveCount(0);
  expect(await centre(photo('hold'))).toEqual(original);
  const graded = await centre(photo('move'));
  expect(graded).not.toEqual(original);
  async function download(action: string) {
    const download = page.waitForEvent('download');
    await page.locator('[data-do="' + action + '"]').click();
    const item = await download;
    const dest = info.outputPath(item.suggestedFilename());
    await item.saveAs(dest);
    return dest;
  }
  const copy = await download('save');
  expect(fs.readFileSync(copy, 'utf8')).not.toContain(ref.toString('base64'));
  await page.goto(pathToFileURL(copy).href);
  expect(await centre(photo('move'))).toEqual(graded);
  const raw = fs.readFileSync(await download('patch'), 'utf8');
  const patch = JSON.parse(raw);
  expect(raw).not.toMatch(/private\.png|data:image/);
  expect(patch.style.brief).toBe(note);
  expect(patch.style.palette.some((hex: string) => parseInt(hex.slice(3, 5), 16) > parseInt(hex.slice(1, 3), 16) + 40)).toBe(true);
  const revised = change(board, patch);
  expect(revised.shots[0]).toEqual(board.shots[0]);
  expect(briefs(revised).shots[1].prompt).toContain(note);
  expect(errors).toEqual([]);
});
