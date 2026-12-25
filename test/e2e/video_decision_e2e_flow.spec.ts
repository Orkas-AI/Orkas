import path from 'node:path';

import { expect, test } from './fixtures/orkas';
import { createCanvasTask, enterTask, seedBoard, seedFilm, VIDEO_STUDIO_ID } from './fixtures/video-canvas';

const main = (file: string) => path.resolve(__dirname, '../../src/main', 'features', file);

test('a long film pauses for its storyboard and sends the confirmed title to VideoStudio', async ({ modelOrkas: app }) => {
  const page = app.page!;
  const task = await createCanvasTask(app, 'Long storyboard approval');
  const board = await seedBoard(app, task, {
    title: 'Window seat', waits: false, plan: { production: { video: 'off' } },
    shots: ['open', 'turn', 'close'].map(id => ({ id, frames: 750, purpose: id, action: 'Approach the window.' })),
  });
  await page.setViewportSize({ width: 1600, height: 1000 });
  await enterTask(app, task.cid);
  const block = () => app.electronApp!.evaluate(async (_electron, input) => {
    const require = (process as any).mainModule.require.bind((process as any).mainModule);
    return require(input.file).productionBlock({
      userId: 'account-e2e', scope: input.cid, root: input.root, video: 'main', turnId: 'review',
    });
  }, { file: main('video_production_budget.ts'), cid: task.cid, root: board.production });
  expect(await block()).toBe('confirmation_required');
  const confirm = page.locator('#video-canvas-next [data-action="confirm"]');
  await expect(confirm).toBeEnabled();
  const requests = app.modelRequests.length;
  app.setModelTextReplies(['The confirmed cut is ready to build.']);
  await confirm.click();
  await expect(page.locator('#chat-history')).toContainText('The confirmed cut is ready to build.', { timeout: 30_000 });
  await expect(page.locator('#chat-history .chat-message.user').last()).toContainText('Window seat');
  expect(app.modelRequests).toHaveLength(requests + 1);
  expect(await block()).toBeUndefined();
  await expect(confirm).toHaveCount(0);
});

for (const { reply, answer } of [{ reply: 'Yes, go ahead at that price.', answer: 'confirm' }, { reply: 'No, use existing material.', answer: 'decline' }]) {
  test(`a later reply ${answer === 'confirm' ? 'accepts' : 'declines'} only the active own-key offer`, async ({ modelOrkas: app }) => {
    const page = app.page!;
    const setup = await app.electronApp!.evaluate((_electron, file) => {
      const require = (process as any).mainModule.require.bind((process as any).mainModule);
      return require(file).addVideoProfile({ provider: 'minimax', model: 'MiniMax-H3-Highspeed', apiKey: 'fixture-never-dispatched' });
    }, main('video_auth.ts'));
    expect(setup).toHaveProperty('ok', true);
    const task = await createCanvasTask(app, 'Configured provider decision');
    const cut = await seedFilm(app, task.workspace, {
      assets: [], scenes: [{ id: 'intro', sec: 5, design: { need: 'motion', pending: true, action: 'The view pans.' } }],
    });
    await enterTask(app, task.cid);
    await page.locator('#chat-recipient-chip').click();
    await page.locator(`#agent-picker [data-kind="agent"][data-id="${VIDEO_STUDIO_ID}"]`).click();
    await page.keyboard.press('Escape');
    let call = { callId: 'ask-offer', args: { planned: [{ kind: 'video', shot: 'intro', duration: 5 }] } as Record<string, unknown> };
    const outcomes = new Map<string, Record<string, unknown>>();
    const dispatched = new Set<string>();
    app.setModelRequestScript((request, tools) => {
      const rows = (request.messages || []) as Array<{ role?: string; tool_call_id?: string; content: string | Array<{ text: string }> }>;
      const receipt = rows.find(row => row.role === 'tool' && row.tool_call_id === call.callId);
      if (receipt) {
        outcomes.set(call.callId, JSON.parse(typeof receipt.content === 'string' ? receipt.content : receipt.content[0].text));
        return { text: 'The requested step has a receipt.' };
      }
      if (tools.has('video_studio') && !dispatched.has(call.callId)) {
        dispatched.add(call.callId);
        return { calls: [{ callId: call.callId, name: 'video_studio', args: {
        op: 'video.request_budget', production_dir: cut.production, video_id: 'main', ...call.args,
        } }] };
      }
      const load = 'load-' + call.callId;
      if (!dispatched.has(load) && !dispatched.has(call.callId) && tools.has('tool_load')) {
        dispatched.add(load);
        return { calls: [{ callId: load, name: 'tool_load', args: { groups: ['media.video'] } }] };
      }
      return { text: 'The requested step has a receipt.' };
    });
    const send = async (text: string) => {
      await page.locator('#chat-input').click();
      await page.keyboard.insertText(text);
      await page.locator('#chat-send-btn').click();
      await expect.poll(() => outcomes.has(call.callId), { timeout: 30_000 }).toBe(true);
      await expect(page.locator('#chat-send-btn')).not.toHaveClass(/\bstreaming\b/);
    };
    await send('Prepare a shot priced by my own provider.');
    expect(outcomes.get('ask-offer')).toMatchObject({ outcome: 'need_user', external_billing_estimate_available: false });
    const card = page.locator('#chat-history .chat-input-form').filter({ hasText: 'fee is unknown' });
    await expect(card).toHaveCount(1);
    call = { callId: 'answer-offer', args: { price_answer: answer } };
    await send(reply);
    expect(outcomes.get(call.callId)).toMatchObject(answer === 'confirm' ? { covered: true } : { declined: true });
    await expect(card.locator('.form-title')).toHaveText('Form closed');
    await expect(card.locator('button:enabled')).toHaveCount(0);
    expect(cut.ledger()).toEqual([]);
  });
}
