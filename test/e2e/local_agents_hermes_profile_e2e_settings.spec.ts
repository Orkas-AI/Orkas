import { writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { expect, OrkasTestApp, test, writeNodeExecutable } from './fixtures/orkas';

test('chooses Hermes profiles in details, then recovers if the selected profile disappears', async ({}, testInfo) => {
  test.setTimeout(120_000);
  const app = new OrkasTestApp(testInfo, { marketplaceStub: true, cliStub: true, seedLanguage: 'zh' });
  const inventory = path.join(app.root, 'hermes-profiles.json');
  const setProfiles = (names: string[] | null) => writeFileSync(inventory, JSON.stringify(names));
  setProfiles(['default', 'design']);
  writeNodeExecutable(path.dirname(app.fakeHermesPath!), 'hermes-e2e', `
const names = JSON.parse(require('node:fs').readFileSync(${JSON.stringify(inventory)}, 'utf8'));
const args = process.argv.slice(2);
if (args[0] === '--version' || args[0] === 'version') {
  console.log('Hermes Agent 99.0.0');
} else if (args.join(' ') === 'profile list') {
  if (names === null) process.exit(2);
  console.log(' Profile          Model                        Gateway      Alias');
  console.log(' ───────────────    ───────────────────────────    ───────────    ────────────');
  for (const name of names) {
    const marker = name === 'default' ? ' ◆' : '  ';
    const model = name === 'default' ? 'default-model' : 'profile-model';
    console.log(marker + name.padEnd(15) + ' ' + model.padEnd(28) + ' ' + 'stopped'.padEnd(12) + ' —');
  }
} else if (args.join(' ') === 'status') {
  console.log('Model: default-model');
} else if (args.join(' ') === '--profile design status' && (names === null || names.includes('design'))) {
  console.log('Model: profile-model');
} else {
  process.exitCode = 1;
}
`, true);

  try {
    await app.launch();
    const page = app.page!;
    await page.locator('#agents-btn').click();
    await page.locator('#agents-connect-cli-btn').click();
    const dialog = page.locator('#agent-modal');
    await dialog.locator('#agent-modal-ext-cli-select button').click();
    await page.getByRole('option', { name: /Hermes/ }).click();
    await dialog.locator('#agent-ext-name-input').fill('HermesProfileTest');
    await expect(dialog.getByRole('combobox', { name: '配置', exact: true })).toHaveCount(0);
    await dialog.locator('#agent-save-btn').click();
    await expect(dialog).toBeHidden();

    const settings = page.locator('#agents-detail-cli-settings');
    const profile = settings.getByRole('combobox', { name: '配置', exact: true });
    const model = settings.locator('[data-role="model"] button');
    await expect(profile).toHaveText('默认');
    await expect(model).toHaveText('default-model');
    await profile.click();
    await expect(page.getByRole('option', { name: 'design' })).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath('hermes-profiles.png') });
    await page.getByRole('option', { name: 'design' }).click();
    await expect(profile).toHaveText('design');
    await expect(model).toHaveText('profile-model');

    const reopen = async () => {
      await page.locator('#agents-back-btn').click();
      await page.locator('.agent-card-name').getByText('HermesProfileTest', { exact: true }).click();
    };
    await reopen();
    await expect(profile).toHaveText('design');
    await expect(model).toHaveText('profile-model');

    setProfiles(null);
    await reopen();
    await expect(profile).toHaveCount(0);
    await expect(settings.getByRole('status')).toContainText('当前选择为「design」');
    setProfiles(['default', 'design']);
    await settings.getByRole('button', { name: '重试', exact: true }).click();
    await expect(profile).toHaveText('design');
    await expect(model).toHaveText('profile-model');

    setProfiles(['default']);
    await reopen();
    await expect(settings.getByRole('status')).toContainText('找不到配置「design」');
    await expect(profile).toHaveCount(0);
    await settings.getByRole('button', { name: '使用默认' }).click();
    await expect(model).toHaveText('default-model');
    await expect(profile).toHaveCount(0);
    await expect(settings.getByRole('status')).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath('hermes-default-only.png') });
  } finally {
    await app.dispose();
  }
});
