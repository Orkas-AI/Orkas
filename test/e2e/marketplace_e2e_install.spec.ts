import { openSidebarEntry, expect, test } from './fixtures/orkas';

type SkillSummary = {
  id: string;
  name: string;
  source?: string;
};

type MarketplaceCategory = {
  code: string;
  name_en: string;
  sort_order: number;
};

test.describe('Marketplace install lifecycle', () => {
  test('installs and uninstalls a catalog skill through the desktop UI', async ({ marketplaceOrkas }) => {
    if (!marketplaceOrkas.page) throw new Error('Orkas renderer is unavailable');
    const page = marketplaceOrkas.page;

    const categories = await marketplaceOrkas.invoke<{ list: MarketplaceCategory[] }>(
      'marketplace.categories',
      { force_refresh: true },
    );
    expect(categories.list).toEqual([expect.objectContaining({
      code: 'general',
      name_en: 'General',
      sort_order: 10,
    })]);

    await openSidebarEntry(page, '#agents-btn');
    await page.locator('#agents-more-btn').click();
    await expect(page.locator('#panel-marketplace')).toHaveClass(/\bactive\b/);
    await expect(page.locator('.marketplace-chip[data-mp-cat="general"]')).toHaveText('General');
    await page.locator('[data-mp-tab="skill"]').click();

    const card = page.locator('.marketplace-card[data-id="marketplace-e2e-skill"]');
    await expect(card).toBeVisible();
    const installButton = card.locator('[data-mp-install="skill"]');
    await expect(installButton).toHaveText('Install');
    await installButton.click();
    await expect(card.locator('button')).toHaveText('Installed');
    await expect(card.locator('button')).toBeDisabled();

    await expect.poll(async () => {
      const result = await marketplaceOrkas.invoke<{ skills: SkillSummary[] }>('skills.list', { force: true });
      return result.skills.find((skill) => skill.id === 'marketplace-e2e-skill');
    }).toMatchObject({
      id: 'marketplace-e2e-skill',
      name: 'marketplace-e2e-skill',
      source: 'marketplace',
    });

    await card.locator('.marketplace-card-name').click();
    await expect(page.locator('#marketplace-detail-view')).toBeVisible();
    const detailButton = page.locator('[data-mp-detail-install]');
    await expect(detailButton).toHaveText('Uninstall');
    await detailButton.click();
    await expect(detailButton).toHaveText('Install');

    await expect.poll(async () => {
      const result = await marketplaceOrkas.invoke<{ skills: SkillSummary[] }>('skills.list', { force: true });
      return result.skills.some((skill) => skill.id === 'marketplace-e2e-skill');
    }).toBe(false);

    expect(marketplaceOrkas.marketplaceRequests.map((request) => request.path)).toEqual(
      expect.arrayContaining([
        '/marketplace/categories',
        '/marketplace/skills/list',
        '/marketplace/skills/bundle',
      ]),
    );
  });

  test('shows a structured quality rejection and honors keyboard override', async ({
    marketplaceOrkas,
  }) => {
    if (!marketplaceOrkas.page) throw new Error('Orkas renderer is unavailable');
    const page = marketplaceOrkas.page;

    await openSidebarEntry(page, '#agents-btn');
    await page.locator('#agents-more-btn').click();
    await page.locator('[data-mp-tab="skill"]').click();

    const card = page.locator('.marketplace-card[data-id="marketplace-e2e-unsafe-skill"]');
    await expect(card).toBeVisible();
    await card.locator('[data-mp-install="skill"]').click();

    const report = page.locator('.quality-report-dialog');
    await expect(report).toBeVisible();
    await expect(report.locator('.ui-dialog-title')).toContainText(
      'Unsafe Marketplace E2E Skill',
    );
    await expect(report.locator('.quality-violation')).toHaveCount(1);
    await expect(report).toContainText('no_spec_self_modification');
    await expect(report).toContainText(
      'Skill or agent code must not modify its own spec or another skill',
    );
    const blockedResult = await marketplaceOrkas.invoke<{ skills: SkillSummary[] }>(
      'skills.list',
      { force: true },
    );
    expect(blockedResult.skills.some(
      (skill) => skill.id === 'marketplace-e2e-unsafe-skill',
    )).toBe(false);
    const persistedReport = await page.evaluate(async () => (
      (window as any).orkas.quality.readSkillReport('marketplace-e2e-unsafe-skill')
    ));
    expect(persistedReport).toMatchObject({ ok: true, report: { ok: false } });
    expect(persistedReport.report.violations).toEqual(expect.arrayContaining([
      expect.objectContaining({ rule: 'no_spec_self_modification', level: 'EXTREME' }),
    ]));
    const traversalAttempt = await page.evaluate(async () => (
      (window as any).orkas.quality.readSkillReport('../../config/auth-profiles')
    ));
    expect(traversalAttempt).toMatchObject({
      ok: false,
      error: 'invalid id',
    });

    const forceButton = report.locator('[data-act="force"]');
    await forceButton.focus();
    await page.keyboard.press('Enter');

    await expect(report).toHaveCount(0);
    await expect(card.locator('button')).toHaveText('Installed');
    await expect(card.locator('button')).toBeDisabled();
    await expect.poll(async () => {
      const result = await marketplaceOrkas.invoke<{ skills: SkillSummary[] }>(
        'skills.list',
        { force: true },
      );
      return result.skills.find((skill) => skill.id === 'marketplace-e2e-unsafe-skill');
    }).toMatchObject({
      id: 'marketplace-e2e-unsafe-skill',
      source: 'marketplace',
    });

    const unsafeBundleRequests = marketplaceOrkas.marketplaceRequests.filter(
      (request) => (
        request.path === '/marketplace/skills/bundle'
        && request.body.id === 'marketplace-e2e-unsafe-skill'
      ),
    );
    expect(unsafeBundleRequests).toHaveLength(2);
    await marketplaceOrkas.acknowledgeInvokeFailures('marketplace.installSkill', 1);
    await marketplaceOrkas.acknowledgeInvokeFailures('quality.readSkillReport', 1);
  });
});

test('keeps an open-source category search pending until its remote results arrive', async ({ marketplaceOrkas }, testInfo) => {
  const app = marketplaceOrkas;
  const page = app.page!;
  await app.electronApp!.evaluate(({ ipcMain }) => {
    const original = (ipcMain as any)._invokeHandlers.get('orkas.invoke');
    if (typeof original !== 'function') throw new Error('Marketplace fixture requires the desktop IPC handler');
    const categories = [{ code: 'office', name_en: 'Office', name_zh: '办公' }];
    const project = (id: string, name: string) => ({ id, name, category: 'office', repo: 'example/reports' });
    const initial = { ok: true, source: 'server', list: [project('initial-reports', 'Initial Reports')], categories };
    const filtered = { ok: true, source: 'server', list: [project('filtered-reports', 'Filtered Reports')], categories };
    const state = {
      received: 0,
      release: null as null | (() => void),
      restore() {
        ipcMain.removeHandler('orkas.invoke');
        ipcMain.handle('orkas.invoke', original);
      },
    };
    (globalThis as any).__ossFilterFixture = state;
    ipcMain.removeHandler('orkas.invoke');
    ipcMain.handle('orkas.invoke', (event, request) => {
      if (request?.channel !== 'marketplace.listProjects') return original(event, request);
      const payload = request.payload || {};
      if (payload.local_only) return { ok: true, source: 'bundled', list: [], categories };
      if (payload.category !== 'office' || payload.q !== 'reports') return initial;
      state.received++;
      return new Promise(resolve => { state.release = () => resolve(filtered); });
    });
  });
  try {
    await openSidebarEntry(page, '#agents-btn');
    await page.locator('#agents-more-btn').click();
    await page.locator('[data-mp-tab="oss"]').click();
    const panel = page.locator('#panel-marketplace');
    const body = panel.locator('[data-mp-body]');
    await expect(body.getByText('Initial Reports', { exact: true })).toBeVisible();
    const search = panel.locator('[data-mp-search]');
    await search.fill('reports');
    await search.press('Enter');
    await expect(panel.locator('[data-mp-search-btn]')).toBeEnabled();
    await expect(body.getByText('Initial Reports', { exact: true })).toBeVisible();
    await body.locator('[data-oss-cat="office"]').click();
    await expect.poll(() => app.electronApp!.evaluate(() => (globalThis as any).__ossFilterFixture.received)).toBe(1);
    await expect(body.locator('.marketplace-detail-loading')).toBeVisible();
    await expect(body.locator('.empty')).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath('open-source-filter-pending.png') });
    await app.electronApp!.evaluate(() => (globalThis as any).__ossFilterFixture.release());
    await expect(body.getByText('Filtered Reports', { exact: true })).toBeVisible();
    await expect(body.locator('[data-oss-cat="office"]')).toHaveClass(/\bis-active\b/);
    await expect(body.locator('.marketplace-detail-loading')).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath('open-source-filter-results.png') });
  } finally {
    await app.electronApp!.evaluate(() => {
      const state = (globalThis as any).__ossFilterFixture;
      state.release?.();
      state.restore();
      delete (globalThis as any).__ossFilterFixture;
    });
  }
});
