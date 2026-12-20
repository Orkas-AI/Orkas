import fs from 'node:fs';
import path from 'node:path';
import { expect, OrkasTestApp, test } from './fixtures/orkas';

test('keeps a fenced file-citation example in the rendered and reopened Codex reply', async ({}, testInfo) => {
  test.setTimeout(120_000);
  const app = new OrkasTestApp(testInfo, { cliStub: true, modelStub: true, marketplaceStub: true });
  const launcher = app.fakeCodexPath;
  if (!launcher) throw new Error('Missing native CLI fixture');
  const script = path.join(path.dirname(launcher), 'codex-e2e.js');
  const fixture = fs.readFileSync(script, 'utf8');
  const example = ':codex-file-citation{path="example.md" purpose="output"}';
  const body = ['Here is the syntax.', '', '', '````text', '```json', '', '', example, '```', '````'].join('\n');
  const reply = body + '\n\n:codex-file-citation{path="unregistered.md" purpose="output"}';
  const originalAnswer = "'E2E_CODEX_DEFAULT_OK'";
  if (!fixture.includes(originalAnswer)) throw new Error('Missing native CLI reply fixture');
  fs.writeFileSync(script, fixture.replaceAll(originalAnswer, JSON.stringify(reply)));
  try {
    await app.launch();
    const agent = await app.invoke<any>('agents.create', {
      name: 'codexFenceFixture', description: 'Deterministic Markdown reply fixture', category: 'general',
      runtime: { kind: 'cli', cli: 'codex' },
    });
    let page = app.page!;
    await page.locator('#new-chat-btn').click();
    await page.locator('#new-chat-input').fill('@codexFenceFixture Show me a fenced citation example.');
    await page.locator('#new-chat-send-btn').click();
    await expect(page.locator('#panel-conversation')).toHaveClass(/\bactive\b/);
    const cid = await page.locator('#conversation-list .conv-item').first().getAttribute('data-cid');
    if (!cid) throw new Error('Missing conversation');
    const replyText = async () => (await app.invoke<any>('conversations.history', { cid })).history
      .filter((row: any) => row.from === agent.agent.agent_id).map((row: any) => row.text);
    await expect.poll(replyText, { timeout: 30_000 }).toEqual([body]);
    await expect(page.locator('#chat-history .chat-message.assistant pre code')).toContainText(example);

    page = await app.relaunch();
    await page.locator('#conversation-list .conv-item[data-cid="' + cid + '"]').click();
    await expect(page.locator('#chat-history .chat-message.assistant pre code')).toContainText(example);
    await expect(page.locator('#chat-history .chat-message.assistant')).not.toContainText('unregistered.md');
  } finally { await app.dispose(); }
});
