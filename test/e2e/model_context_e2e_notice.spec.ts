import { expect, test } from './fixtures/orkas';

test('keeps a configured model context rejection recoverable without replay', async ({ modelOrkas }, info) => {
  const page = modelOrkas.page!;
  modelOrkas.setModelMode('primary-context-small');
  modelOrkas.expectApiFailure('POST', '/api/v1/chat/completions', 400);
  const checkpoint = modelOrkas.rendererDiagnosticCheckpoint();
  await page.locator('#new-chat-btn').click();
  await page.locator('#new-chat-input').fill('Continue my task.');
  await page.locator('#new-chat-send-btn').click();

  const row = page.locator('#chat-history .chat-message.assistant').last();
  await expect(row.locator('.chat-bubble')).toContainText(/context window|larger window/i, { timeout: 30_000 });
  await expect(row.locator('.bubble-retry-btn')).toBeVisible();
  await expect(row).not.toContainText('Fixture input exceeds the service context.');
  await expect(page.locator('#chat-send-btn')).not.toHaveClass(/\bstreaming\b/);
  expect(modelOrkas.modelRequests).toHaveLength(1);
  await modelOrkas.acknowledgeContextOverflow(checkpoint);
  await page.screenshot({ path: info.outputPath('configured-small-context.png') });
});
