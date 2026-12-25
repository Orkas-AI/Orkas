import { expect, test } from './fixtures/orkas';


test('a formal chat reply ends the old form wait and keeps it closed after reload', async ({ modelOrkas: app }, info) => {
  let page = app.page!;
  const { agent } = await app.invoke<any>('agents.create', {
    name: 'FormReviewer', description: 'Reviews a local record.', workflow: 'Review the supplied record and deliver the result.',
    icon: 'bot', color: 'peach',
  });
  app.setModelTextReplies([
    'Please confirm the record.\n<agent-input-form>\n' + JSON.stringify({ fields: [
      { id: 'approval', label: 'Record approval', type: 'text', required: true },
    ] }) + '\n</agent-input-form>',
    'The local record is complete.',
  ]);
  await page.evaluate(() => (window as any).setLang('en'));
  await page.locator('#new-chat-btn').click();
  await page.locator('#new-chat-input').fill('@FormReviewer review the local record.');
  await page.locator('#new-chat-send-btn').click();
  const form = page.locator('#chat-history .chat-input-form');
  await expect(form).toHaveCount(1);
  await expect(form.locator('.form-actions')).toBeVisible();
  await expect(page.locator('#chat-send-btn')).not.toHaveClass(/\bstreaming\b/);
  const cid = await page.evaluate<string>('currentCid');
  const tasks = async () => (await app.invoke<any>('groupChat.tasks.list', { cid })).tasks;
  await expect.poll(async () => (await tasks()).find((row: any) => row.assignee === agent.agent_id)?.status).toBe('waiting_input');
  await page.screenshot({ path: info.outputPath('form-waiting-en.png') });
  await page.locator('#chat-input').fill('Approved; continue.');
  await page.locator('#chat-send-btn').click();
  await expect(form.locator('.form-title')).toHaveText('Form closed');
  await expect(form.locator('.form-actions')).toHaveCount(0);
  await expect(form.locator('input, textarea').first()).toBeDisabled();
  await expect(form).not.toHaveClass(/\bis-submitted\b/);
  await expect(page.locator('#chat-history')).toContainText('The local record is complete.');
  await expect.poll(async () => (await tasks()).find((row: any) => row.assignee === agent.agent_id)?.status).toBe('done');
  const count = app.modelRequests.length;
  for (const [width, height, locale, title] of [
    [1440, 900, 'en', 'Form closed'], [1024, 600, 'zh', '表单已结束'],
  ] as const) {
    await page.setViewportSize({ width, height });
    await page.evaluate(locale => (window as any).setLang(locale), locale);
    await expect(form.locator('.form-title')).toHaveText(title);
    await form.scrollIntoViewIfNeeded();
    await expect(form).toBeInViewport();
    await page.screenshot({ path: info.outputPath(`form-closed-${locale}.png`) });
  }
  page = await app.relaunch();
  await page.locator(`#conversation-list .conv-item[data-cid="${cid}"]`).click();
  const restored = page.locator('#chat-history .chat-input-form');
  await expect(restored.locator('.form-title')).toHaveText('表单已结束');
  await expect(restored.locator('.form-actions')).toHaveCount(0);
  await expect(restored.locator('input, textarea').first()).toBeDisabled();
  expect(app.modelRequests).toHaveLength(count);
});
