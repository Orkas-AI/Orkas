import path from 'node:path';
import { createCanvasTask, enterTask, seedFilm } from './fixtures/video-canvas';
import { expect, test } from './fixtures/orkas';

const VIDEO_STUDIO_ID = '79df9cc89f5f';

test.describe('conversation input form continuity', () => {
  test.describe.configure({ timeout: process.platform === 'win32' ? 300_000 : 120_000 });

  test('keeps an answered card answered when a later card arrives in the same session', async ({ modelOrkas }) => {
    if (!modelOrkas.page) throw new Error('Orkas renderer is unavailable');
    const { page } = modelOrkas;
    const form = (id: string, label: string) => [
      `Which ${id}?`,
      '<agent-input-form>',
      JSON.stringify({ agent_id: VIDEO_STUDIO_ID, fields: [{ id, label, type: 'text', required: true, default: '' }] }),
      '</agent-input-form>',
      '<plan-interaction status="open" />',
    ].join('\n');
    modelOrkas.setModelTextReplies([form('first_answer', 'First question'), form('second_answer', 'Second question'), 'Done.']);
    await page.locator('#new-chat-btn').click();
    await page.locator('#new-chat-recipient-chip').click();
    await page.locator(`#agent-picker [data-kind="agent"][data-id="${VIDEO_STUDIO_ID}"]`).click();
    await page.keyboard.press('Escape');
    const input = page.locator('#new-chat-input');
    await input.click();
    await page.keyboard.insertText('Ask me two things.');
    await page.locator('#new-chat-send-btn').click();

    const cards = page.locator('#chat-history .chat-input-form');
    await expect(cards).toHaveCount(1, { timeout: 30_000 });
    await cards.first().locator('input[type="text"], textarea').fill('An answer');
    await cards.first().locator('.form-actions .btn-primary').click();
    await expect(cards.first()).toHaveClass(/\bis-submitted\b/);

    await expect(cards).toHaveCount(2, { timeout: 30_000 });
    await expect(cards.last()).not.toHaveClass(/\bis-(submitted|stale)\b/);
    await expect(cards.first()).toHaveClass(/\bis-submitted\b/);
    await expect(cards.first()).not.toHaveClass(/\bis-stale\b/);
  });

});

test('shows an own-key offer for the saved cut and records a user decision', async ({ modelOrkas }, testInfo) => {
  const app = modelOrkas;
  const page = app.page!;
  const provider = await app.electronApp!.evaluate((_electron, file) => {
    const require = (process as any).mainModule.require.bind((process as any).mainModule);
    return require(file).addVideoProfile({ provider: 'minimax', model: 'MiniMax-H3-Highspeed', apiKey: 'fixture-never-dispatched' });
  }, path.resolve(__dirname, '../../src/main/features/video_auth.ts'));
  expect(provider).toHaveProperty('ok', true);
  const { cid, workspace } = await createCanvasTask(app, 'Configured-service offer');
  const cut = await seedFilm(app, workspace, {
    assets: [], scenes: [{ id: 'intro', sec: 5, design: { need: 'motion', pending: true, action: 'The lamp rotates.' } }],
  });
  await enterTask(app, cid);
  let offered = false;
  let loaded = false;
  app.setModelRequestScript((_request, tools) => {
    if (tools.has('video_studio') && !offered) {
      offered = true;
      return { calls: [{ callId: 'configured-offer', name: 'video_studio', args: {
        op: 'video.request_budget', video_id: 'main', production_dir: cut.production,
        planned: [{ kind: 'video', shot: 'intro', duration: 5 }],
      } }] };
    }
    if (!offered && !loaded && tools.has('tool_load')) {
      loaded = true;
      return { calls: [{ callId: 'load-video', name: 'tool_load', args: { groups: ['media.video'] } }] };
    }
    return { text: 'Review the proposed shot.' };
  });
  await page.locator('#chat-recipient-chip').click();
  await page.locator(`#agent-picker [data-kind="agent"][data-id="${VIDEO_STUDIO_ID}"]`).click();
  await page.keyboard.press('Escape');
  await page.locator('#chat-input').click();
  await page.keyboard.insertText('Prepare the generation plan.');
  await page.locator('#chat-send-btn').click();
  const offer = page.locator('#chat-history .chat-input-form').filter({ hasText: 'fee is unknown' });
  await expect(offer).toHaveCount(1, { timeout: 30_000 });
  await expect(offer).toContainText('1 video shot(s) and 0 image(s)');
  await expect(offer).not.toContainText('fixture-never-dispatched');
  await offer.locator('.ai-select-trigger').click();
  await page.locator('.ai-select-popover:visible').getByText('Not now', { exact: true }).click();
  await offer.locator('.form-actions .btn-primary').click();
  await expect(offer).toHaveClass(/\bis-submitted\b/);
  await page.screenshot({ path: testInfo.outputPath('own-key-offer-declined.png') });
  expect(cut.ledger()).toEqual([]);
});
