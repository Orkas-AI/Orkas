import { expect, test, writeNodeExecutable } from './fixtures/orkas';


test('only shows a permission selector for a CLI that supports choosing a policy', async ({ cliOrkas }, testInfo) => {
  const app = cliOrkas;
  const page = app.page!;
  const openClaw = writeNodeExecutable(app.root, 'openclaw-permissions-e2e', `
const args = process.argv.slice(2);
if (args.includes('--version') || args[0] === 'version') console.log('2026.4.11');
else if (args.includes('--help')) console.log('--model --thinking');
else if (args[0] === 'models') console.log(JSON.stringify({ models: [{ id: 'test/model' }], defaultModel: 'test/model' }));
else process.exitCode = 1;
`, true);
  await app.electronApp!.evaluate((_electron, executable) => { process.env.ORKAS_OPENCLAW_PATH = executable; }, openClaw);
  const detected = await app.invoke<any>('localAgents.detect', { type: 'openclaw' });
  expect(detected.entry.available).toBe(true);
  const settings = page.locator('#agents-detail-cli-settings');
  const permission = settings.locator('[data-role="permission"]');
  const open = async (cli: string) => {
    const created = await app.invoke<any>('agents.create', {
      name: `Permission_${cli}`, description: 'CLI permission settings fixture',
      runtime: { kind: 'cli', cli },
    });
    expect(created.ok).toBe(true);
    await page.evaluate(async (id) => {
      await (window as any).setLang('zh');
      await (window as any).openAgentDetail(id);
    }, created.agent.agent_id);
    await expect(page.locator('#agents-detail-model-section')).toBeHidden();
    await expect(settings.locator('[data-role="model"]')).toBeVisible();
    await expect(settings.locator('[data-role="thinking"]')).toBeVisible();
    return created.agent.agent_id;
  };

  for (const cli of ['openclaw', 'opencode']) {
    const id = await open(cli);
    const { options } = await app.invoke<any>('localAgents.runtimeOptions', { agent_id: id });
    expect(options.can_select_permission).toBe(false);
    await expect(permission).toHaveCount(0);
    await expect(settings).not.toContainText('由 OpenClaw 管理');
    await page.screenshot({ path: testInfo.outputPath(`permissions-${cli}-zh.png`) });
  }

  const id = await open('codex');
  const { options } = await app.invoke<any>('localAgents.runtimeOptions', { agent_id: id });
  expect(options.can_select_permission).toBe(true);
  const trigger = permission.getByRole('combobox');
  await expect(trigger).toBeEnabled();
  await expect(trigger).toHaveText('使用 CLI 默认权限');
  await trigger.click();
  await expect(page.getByRole('option', { name: '需要确认', exact: true })).toBeVisible();
  await expect(page.getByRole('option', { name: '完全访问', exact: true })).toBeVisible();
  await page.getByRole('option', { name: '需要确认', exact: true }).click();
  await expect.poll(async () => (await app.invoke<any>('agents.get', { agent_id: id })).agent.runtime.permission_policy).toBe('ask');
  await expect(trigger).toHaveText('需要确认');
  await page.screenshot({ path: testInfo.outputPath('permissions-codex-zh.png') });

  await page.evaluate(async () => { await (window as any).setLang('en'); });
  await expect(trigger).toHaveText('Ask for permission');
  await trigger.click();
  await page.getByRole('option', { name: 'Use CLI default', exact: true }).click();
  await expect.poll(async () => (await app.invoke<any>('agents.get', { agent_id: id })).agent.runtime.permission_policy).toBeUndefined();
  await expect(trigger).toHaveText('Use CLI default');
  await page.screenshot({ path: testInfo.outputPath('permissions-codex-en.png') });
});
