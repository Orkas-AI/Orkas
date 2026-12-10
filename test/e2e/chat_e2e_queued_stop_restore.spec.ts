import { expect, test } from './fixtures/orkas';


for (const unsentDraft of ['', 'Separate unsent instruction.']) {
  test(`stops the running queued follow-up with ${unsentDraft ? 'an existing draft' : 'an empty composer'}`, async ({ modelOrkas: app }) => {
    test.setTimeout(90_000);
    const page = app.page!;
    const first = 'Summarize the original inventory.';
    const followup = 'Check the new supplier figures.';
    const filename = 'queued-supplier-notes.txt';
    app.setModelMode('controlled-slow');
    try {
      await page.locator('#new-chat-btn').click();
      await page.locator('#new-chat-input').fill(first);
      await page.locator('#new-chat-send-btn').click();
      await expect.poll(() => app.modelRequests.length, { timeout: 30_000 }).toBe(1);
      const input = page.locator('#chat-input');
      const send = page.locator('#chat-send-btn');
      const attachments = page.locator('#chat-attachments .chat-attach-label');
      const quotes = page.locator('#chat-quote-preview');
      const userMessages = page.locator('#chat-history .chat-message.user');

      await app.selectFilesOnNextDialog([app.createFixtureFile(filename, 'Fixture supplier details.')]);
      await page.locator('#chat-attach-btn').click();
      await expect(attachments).toHaveText([filename]);
      await expect(page.locator('#chat-attachments .is-uploading')).toHaveCount(0);
      const source = userMessages.first();
      await source.hover();
      await source.locator('.bubble-quote-btn').click();
      await expect(quotes).toContainText(first);
      await input.fill(followup);
      await input.press('Enter');
      await expect(page.locator('#chat-task-board-list .chat-queue-item', { hasText: followup })).toBeVisible();
      await expect(input).not.toContainText(followup);
      await expect(userMessages).toHaveCount(1);

      app.releaseControlledModelChunk();
      await expect(page.locator('#chat-history .chat-message.assistant [data-role="final"]'))
        .toContainText('Hello from the local E2E model.');
      app.finishControlledModelStream();
      app.setModelMode('controlled-slow');
      await expect.poll(() => app.modelRequests.length, { timeout: 30_000 }).toBe(2);
      await expect(userMessages.last()).toContainText(followup);
      expect(JSON.stringify(app.modelRequests.at(-1))).toContain(filename);
      if (unsentDraft) await input.fill(unsentDraft);

      await send.click();
      await expect(page.locator('#chat-history .chat-message.assistant[data-interrupted="1"]')).toHaveCount(1);
      await expect(send).not.toHaveClass(/\bstreaming\b/);
      await expect(input).toHaveText(unsentDraft || followup);
      await expect(userMessages).toHaveCount(2);
      await expect(userMessages.last()).toContainText(followup);
      if (unsentDraft) {
        await expect(attachments).toHaveCount(0);
        await expect(quotes).not.toBeVisible();
      } else {
        await expect(attachments).toHaveText([filename]);
        await expect(quotes).toContainText(first);
      }
      expect(app.modelRequests).toHaveLength(2);
    } finally {
      app.releaseControlledModelChunk();
      app.finishControlledModelStream();
    }
  });
}
