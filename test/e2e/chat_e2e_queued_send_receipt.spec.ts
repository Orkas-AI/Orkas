import { expect, test } from './fixtures/orkas';


test('confirms an accepted follow-up from its queue receipt after the send reply is lost', async ({ modelOrkas: app }) => {
  test.setTimeout(90_000);
  const page = app.page!;
  const followup = 'Process the follow-up inventory request.';
  app.setModelMode('controlled-slow');
  try {
    await page.locator('#new-chat-btn').click();
    await page.locator('#new-chat-input').fill('Keep the first execution open.');
    await page.locator('#new-chat-send-btn').click();
    await expect.poll(() => app.modelRequests.length, { timeout: 30_000 }).toBe(1);
    const send = page.locator('#chat-send-btn');
    await expect(send).toHaveClass(/\bstreaming\b/);

    // Lose only the reply from the real send, after the real scheduler parks
    // the message. History must still exclude that message until it starts.
    await page.evaluate(marker => {
      const host = window as any;
      const real = host.apiFetch;
      host.apiFetch = async (route: string, options?: RequestInit) => {
        const response = await real(route, options);
        if (!route.endsWith('/send') || typeof options?.body !== 'string' || !options.body.includes(marker)) return response;
        const receipt = await response.json();
        if (receipt.ok && receipt.msg?.persisted === false) {
          host.apiFetch = real;
          throw new Error('Fixture dropped the successful send receipt.');
        }
        return { ...response, json: async () => receipt };
      };
    }, followup);

    const input = page.locator('#chat-input');
    await input.fill(followup);
    await input.press('Enter');
    const queued = page.locator('#chat-task-board-list .chat-queue-item', { hasText: followup });
    await expect(queued).toHaveCount(1);
    await expect(page.locator('#chat-history .chat-message.user')).toHaveCount(1);
    await expect(queued.locator('[data-act="task-send-now"]')).toBeEnabled();
    await expect(input).not.toContainText(followup, { timeout: 3_000 });
    await expect(page.locator('.ui-dialog-overlay:visible')).toHaveCount(0);

    app.setModelMode('success');
    app.releaseControlledModelChunk();
    app.finishControlledModelStream();
    await expect(page.locator('#chat-history .chat-message.user', { hasText: followup })).toHaveCount(1);
    await expect(send).not.toHaveClass(/\bstreaming\b/, { timeout: 30_000 });
    expect(app.modelRequests).toHaveLength(2);
  } finally {
    app.releaseControlledModelChunk();
    app.finishControlledModelStream();
  }
});
