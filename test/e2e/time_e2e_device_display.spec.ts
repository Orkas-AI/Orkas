import path from 'node:path';
import { expect, test } from './fixtures/orkas';

test('renders device-local message dates in the real app', async ({ orkas }, testInfo) => {
  const page = orkas.page!;
  const cdp = await page.context().newCDPSession(page);
  const instant = '2030-01-01T00:30:00Z';
  const created = await orkas.invoke<{ conversation: { conversation_id: string } }>(
    'conversations.create', { title: 'Device time display' },
  );
  await page.evaluate(async () => (window as any).loadConversations());
  await page.locator(`#conversation-list .conv-item[data-cid="${created.conversation.conversation_id}"]`).click();

  for (const [zone, wall, lang, width] of [
    ['America/New_York', '2029-12-31 19:30', 'en', 1440],
    ['Asia/Kathmandu', '2030-01-01 06:15', 'zh', 1024],
  ] as const) {
    await cdp.send('Emulation.setTimezoneOverride', { timezoneId: zone });
    await page.setViewportSize({ width, height: 720 });
    await page.evaluate(async ({ lang, instant }) => {
      await (window as any).setLang(lang);
      (window as any).setView('chat');
      document.getElementById('chat-history')!.replaceChildren();
      for (const role of ['user', 'assistant']) {
        (window as any).appendChatMessage({ role, content: 'Device-local time verification', time: instant }, false, { archive: false });
      }
    }, { lang, instant });
    await expect(page.locator('#chat-history .chat-msg-time')).toHaveText([wall, wall]);
    await page.screenshot({ path: testInfo.outputPath(`messages-${lang}.png`) });

  }
  await cdp.detach();
});

test('reopens mixed message records across device time zones in their saved order', async ({ orkas }) => {
  const page = orkas.page!;
  const { conversation } = await orkas.invoke<{ conversation: { conversation_id: string } }>(
    'conversations.create', { title: 'Mixed message clocks' },
  );
  const cid = conversation.conversation_id;
  await orkas.electronApp!.evaluate(async (_electron, input) => {
    const require = (process as any).mainModule.require.bind((process as any).mainModule);
    const path = require('node:path');
    const { getActiveUserId } = require(path.join(input.main, 'features/users.ts'));
    const { conversationLayout } = require(path.join(input.main, 'util/project-layout.ts'));
    const { appendJsonlAtomic } = require(path.join(input.main, 'storage.ts'));
    const file = conversationLayout(getActiveUserId(), input.cid).messageFile;
    await appendJsonlAtomic(file, { id: 'old-local', from: 'user', to: ['commander'],
      text: 'Legacy local time', ts: '2030-01-01T08:29:00' });
    await appendJsonlAtomic(file, { id: 'new-exact', from: 'commander', to: ['user'], turn_end: true,
      text: 'Exact time', ts: '2030-01-01T08:30:00', ts_ms: Date.parse('2030-01-01T00:30:00.123Z') });
    await appendJsonlAtomic(file, { id: 'old-offset', from: 'user', to: ['commander'],
      text: 'Legacy offset time', ts: '2030-01-01T08:31:00+08:00' });
  }, { main: path.resolve(__dirname, '../../src/main'), cid });
  const session = await page.context().newCDPSession(page);
  try {
    for (const [zone, exact, offset] of [
      ['America/New_York', '2029-12-31 19:30', '2029-12-31 19:31'],
      ['Asia/Kathmandu', '2030-01-01 06:15', '2030-01-01 06:16'],
    ]) {
      await session.send('Emulation.setTimezoneOverride', { timezoneId: zone });
      await page.evaluate(async id => {
        (window as any).setView('conversation', id);
        await (window as any).loadConversationHistory(id);
      }, cid);
      await expect(page.locator('#chat-history .chat-msg-time')).toHaveText(['2030-01-01 08:29', exact, offset]);
    }
  } finally {
    await session.send('Emulation.setTimezoneOverride', { timezoneId: '' });
    await session.detach();
  }
});
