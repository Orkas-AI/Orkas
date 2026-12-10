import fs from 'node:fs';
import path from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { expect, OrkasTestApp, test } from './fixtures/orkas';

const UID = 'account-e2e';
const STORE_NOTE = 'Sells tea online through a Shopify store.\nRuns three stores, one per region.\nShips on weekdays.\nCloses reporting on Fridays.\nPrefers weekly sales summaries.';
const WRAPPED_NOTE = `${Array(9).fill('Weekly sales summaries').join(' ')}. End of forecast.`;
const LEGACY_NOTE = 'Offer three titles before writing release copy.\nUse sentence case.\n\nUse the same title in the changelog.';
const COPY = {
  en: {
    about: 'About you', aboutDescription: 'Your preferences and facts about you are used in every conversation.',
    recent: 'Recently remembered', experience: 'Agent experience', you: 'You', earlier: 'Earlier note',
  },
  zh: {
    about: '关于你', aboutDescription: '你的偏好和事实，每个对话都会用到。',
    recent: '最近记住的', experience: '智能体经验', you: '你', earlier: '旧笔记',
  },
} as const;

function seedExperience(app: OrkasTestApp): void {
  const meta = path.join(app.workspaceRoot, UID, 'cloud', 'agents', '_default', 'meta');
  fs.mkdirSync(meta, { recursive: true });
  // The two old notes are converted into one experience note on first read.
  fs.writeFileSync(path.join(meta, 'COMPETENCE.md'), '## Limits\n- WHEN a path is unverified, NEVER say it works.');
  fs.writeFileSync(path.join(meta, 'LEARNING_STRATEGIES.md'),
    ['## Data pulls', ...Array.from({ length: 7 }, () => '- Compare the source totals with the returned rows.'),
      '- WHEN pulling store data, ALWAYS check row counts first.'].join('\n'));
  const legacy = path.join(app.workspaceRoot, UID, 'cloud', 'memory', 'agents', 'commander');
  fs.mkdirSync(legacy, { recursive: true });
  fs.writeFileSync(path.join(legacy, 'MEMORY.md'), LEGACY_NOTE);
}

async function openMemory(page: Page): Promise<void> {
  await page.locator('#settings-btn').click();
  await page.locator('.settings-tab[data-settings-tab="data"]').click();
  await page.locator('#memory-entry-card').click();
  await expect(page.locator('#panel-memory')).toHaveClass(/\bactive\b/);
}

// DOM visibility alone does not tell whether a line is clipped by the preview.
function noteShowsLine(note: Locator, line: string): Promise<boolean> {
  return note.evaluate((note, line) => {
    const footer = note.querySelector('.memory-entry-foot')!;
    return Array.from(note.querySelectorAll('.memory-entry-text')).some((element) => {
      const text = element.firstChild;
      const start = text?.textContent?.indexOf(line) ?? -1;
      if (!text || start < 0 || !element.getClientRects().length) return false;
      const range = new Range();
      range.setStart(text, start);
      range.setEnd(text, start + line.length);
      return range.getBoundingClientRect().bottom <= footer.getBoundingClientRect().top;
    });
  }, line);
}

for (const locale of ['en', 'zh'] as const) {
  test(`edits about-you and expands Agent experience in separate tabs (${locale})`, async ({}, info) => {
    const app = new OrkasTestApp(info, { seedLanguage: locale });
    try {
      seedExperience(app);
      await app.launch();
      const page = app.page!;
      await page.setViewportSize({ width: 1100, height: 760 });
      for (const content of ['Prefers conclusions first.', WRAPPED_NOTE, STORE_NOTE]) {
        expect((await app.invoke<{ ok: boolean }>('memory.add', { target: 'user', content })).ok).toBe(true);
      }
      await openMemory(page);
      const copy = COPY[locale];
      const memoryPage = page.locator('#memory-page');
      const header = (await memoryPage.locator('.memory-detail-header').boundingBox())!;
      const back = (await memoryPage.locator('[data-mem-action="back"]').boundingBox())!;
      const imports = (await memoryPage.locator('[data-mem-action="open-import"]').boundingBox())!;
      const list = (await memoryPage.locator('[data-mem-panel="about"] .memory-list').boundingBox())!;
      expect(back.x).toBeLessThan(list.x);
      expect(imports.x + imports.width).toBeGreaterThan(list.x + list.width);
      expect(Math.abs(back.x - header.x - (header.x + header.width - imports.x - imports.width))).toBeLessThan(1);
      const aboutTab = memoryPage.getByRole('tab', { name: copy.about });
      const experienceTab = memoryPage.getByRole('tab', { name: copy.experience });
      await expect(memoryPage.getByRole('tab')).toHaveCount(2);
      await expect(aboutTab).toHaveAttribute('aria-selected', 'true');
      await expect(memoryPage.getByText(copy.recent, { exact: true })).toHaveCount(0);
      const about = memoryPage.getByRole('tabpanel');
      await expect(about.getByText(copy.aboutDescription, { exact: true })).toBeVisible();
      const entries = about.locator('.memory-entry');
      await expect(entries).toHaveCount(3);
      await expect(entries.first()).toContainText('Sells tea online through a Shopify store.');
      await expect(entries.first().locator('.memory-entry-meta')).toContainText(copy.you);
      await expect(memoryPage).not.toContainText(/USER\.md|MEMORY\.md/);
      await page.screenshot({ path: info.outputPath(`memory-page-${locale}.png`), fullPage: true });

      const storeNote = entries.filter({ hasText: 'Sells tea online' });
      const storeEnding = 'Prefers weekly sales summaries.';
      const wrappedNote = entries.filter({ hasText: 'End of forecast.' });
      const wrappedDisclosure = wrappedNote.locator('[data-mem-disclosure]');
      await expect(wrappedDisclosure).toBeHidden();
      await expect.poll(() => noteShowsLine(storeNote, storeEnding)).toBe(false);
      await expect.poll(() => noteShowsLine(storeNote, 'Closes reporting on Fridays.')).toBe(true);
      await storeNote.locator('[data-mem-disclosure]').click();
      await expect.poll(() => noteShowsLine(storeNote, storeEnding)).toBe(true);
      await entries.filter({ hasText: 'Prefers conclusions first.' }).locator('[data-mem-action="edit"]').click();
      await page.locator('.memory-entry-textarea').fill('Prefers the conclusion in the first line.');
      await page.locator('[data-mem-action="save-edit"]').click();
      await expect(about).toContainText('Prefers the conclusion in the first line.');
      await expect.poll(() => noteShowsLine(storeNote, storeEnding)).toBe(true);
      const stored = await app.invoke<{ entries: string[] }>('memory.list', { target: 'user' });
      expect([...stored.entries].sort()).toEqual(['Prefers the conclusion in the first line.', STORE_NOTE, WRAPPED_NOTE]);
      expect(stored).not.toHaveProperty('history');

      await aboutTab.focus();
      await aboutTab.press('ArrowRight');
      await expect(experienceTab).toBeFocused();
      await expect(experienceTab).toHaveAttribute('aria-selected', 'true');
      const experience = memoryPage.getByRole('tabpanel', { name: copy.experience });
      await expect(experience.getByRole('heading', { name: copy.experience, exact: true })).toHaveCount(0);
      const experienceNote = experience.locator('.memory-note').filter({ hasText: 'ALWAYS check row counts first' });
      const experienceEnding = 'ALWAYS check row counts first.';
      await expect.poll(() => noteShowsLine(experienceNote, experienceEnding)).toBe(false);
      const legacyNote = experience.locator('.memory-experience-legacy');
      await expect(legacyNote.locator('[data-mem-disclosure]')).toBeHidden();
      await expect.poll(() => noteShowsLine(legacyNote, 'Use the same title in the changelog.')).toBe(true);
      await expect(experience).toContainText(copy.earlier);
      await page.screenshot({ path: info.outputPath(`memory-experience-${locale}.png`), fullPage: true });
      const disclosure = experienceNote.locator('[data-mem-disclosure]');
      await expect(disclosure).toHaveAttribute('aria-expanded', 'false');
      await disclosure.focus();
      await disclosure.press('Enter');
      await expect(disclosure).toHaveAttribute('aria-expanded', 'true');
      await expect.poll(() => noteShowsLine(experienceNote, experienceEnding)).toBe(true);
      await expect(disclosure).toBeFocused();
      const contentBox = (await experienceNote.getByText(experienceEnding).boundingBox())!;
      const collapseBox = (await disclosure.boundingBox())!;
      expect(collapseBox.y).toBeGreaterThanOrEqual(contentBox.y + contentBox.height);
      await page.screenshot({ path: info.outputPath(`memory-experience-expanded-${locale}.png`), fullPage: true });
      await disclosure.click();
      await expect(disclosure).toHaveAttribute('aria-expanded', 'false');
      await expect.poll(() => noteShowsLine(experienceNote, experienceEnding)).toBe(false);

      // Clearing an experience note asks first, then removes only the note.
      await experience.locator('[data-mem-action="clear-experience"]').click();
      const dialog = page.locator('.ui-dialog-overlay.open');
      await expect(dialog).toContainText(locale === 'en' ? 'Commander' : '指挥官');
      await dialog.locator('[data-act="ok"]').click();
      await expect(experience).not.toContainText('NEVER say it works.');
      await expect(experience).toContainText('Offer three titles before writing release copy.');

      // A narrow window keeps every action reachable.
      await page.setViewportSize({ width: 640, height: 760 });
      await aboutTab.click();
      await expect(wrappedDisclosure).toBeVisible();
      await expect.poll(() => noteShowsLine(wrappedNote, 'End of forecast.')).toBe(false);
      await page.screenshot({ path: info.outputPath(`memory-page-narrow-${locale}.png`), fullPage: true });
      await expect(page.locator('#memory-page [data-mem-action="add"]')).toBeVisible();
      await expect(memoryPage.locator('[data-mem-action="open-export"]')).toBeInViewport();
      await expect(memoryPage.locator('[data-mem-action="open-import"]')).toBeInViewport();
      await wrappedDisclosure.click();
      await expect.poll(() => noteShowsLine(wrappedNote, 'End of forecast.')).toBe(true);
      await page.setViewportSize({ width: 1100, height: 760 });
      await expect(wrappedDisclosure).toBeHidden();
      await expect.poll(() => noteShowsLine(wrappedNote, 'End of forecast.')).toBe(true);
    } finally {
      await app.dispose();
    }
  });
}
