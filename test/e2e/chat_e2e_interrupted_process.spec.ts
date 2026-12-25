import { mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from './fixtures/orkas';


for (const [language, width, view, change, generic, done] of [
  ['en', 1280, 'View automations', 'Update automations', 'Run action', 'Done'],
  ['zh', 760, '查看自动化', '更新自动化', '执行操作', '完成'],
] as const) {
  test(`replays automation reads without reporting an update (${language})`, async ({ orkas }, testInfo) => {
    await orkas.invoke('config.setLanguage', { language });
    const { conversation } = await orkas.invoke<{ conversation: { conversation_id: string } }>(
      'conversations.create', { title: 'Schedules' });
    const cid = conversation.conversation_id;
    const file = path.join(orkas.workspaceRoot, 'account-e2e', 'cloud', 'chats', `${cid}.jsonl`);
    const tool = (id: string, data: Record<string, unknown>) => ({
      type: 'event', event: { stream: 'tool', data: { name: 'auto_tasks', id, ...data } },
    });
    const saved = [
      { id: 'ask', from: 'user', to: ['commander'], ts: '2026-12-01T10:00:00Z', text: 'Check schedules.' },
      { id: 'reply', from: 'commander', to: ['user'], ts: '2026-12-01T10:00:05Z', text: 'Schedule results.',
        turn_id: 'schedule-turn', source_message_id: 'ask', seg: 0,
        process: [
          tool('memory', { name: 'cross_session_memory', phase: 'start', arguments: { action: 'search', target: 'project', query: 'private lookup' } }),
          tool('memory', { name: 'cross_session_memory', phase: 'progress', arguments: {} }),
          tool('memory', { name: 'cross_session_memory', phase: 'end' }),
          tool('view', { phase: 'start', execution_state: 'proposed' }),
          tool('view', { phase: 'progress', arguments: { action: 'list' } }),
          tool('view', { phase: 'progress', arguments: {} }),
          tool('view', { phase: 'end', end_to_end_duration_ms: 57 }),
          tool('edit', { phase: 'start', arguments: { action: 'update', title: 'Weekly summary '.repeat(7) } }),
          tool('edit', { phase: 'end' }),
          tool('unknown', { phase: 'start' }),
          tool('unknown', { phase: 'end' }),
          ...['use', 'result'].map(phase => ({ type: 'event', event: { stream: 'cli',
            data: { type: 'tool-event', phase, tool: 'File: ./drafts/report.md', callId: 'local-title' },
          } })),
        ] },
    ].map(row => JSON.stringify(row)).join('\n') + '\n';
    writeFileSync(file, saved);
    const page = await orkas.relaunch();
    await page.setViewportSize({ width, height: width === 760 ? 640 : 800 });
    await page.locator(`#conversation-list .conv-item[data-cid="${cid}"]`).click();
    const rail = page.locator('#chat-history .chat-message.assistant', { hasText: 'Schedule results.' }).locator('.stream-process');
    await expect(rail).toBeVisible();
    if (!await rail.evaluate((el: HTMLDetailsElement) => el.open)) {
      await rail.locator('.stream-process-summary').focus();
      await page.keyboard.press('Enter');
    }
    const row = (id: string) => rail.locator(`[data-process-call-id="tool:${id}"]`);
    if (!await row('view').isVisible()) await rail.locator('.stream-process-compact-summary').click();
    await expect(row('memory')).toContainText((language === 'zh' ? '查看记忆' : 'View memory') + ' · project · ' + done);
    await expect(rail).not.toContainText('private lookup');
    await expect(row('view')).toHaveCount(1);
    await expect(row('view')).toContainText(`${view} · ${done}`);
    await expect(row('edit')).toContainText(change + ' · Weekly summary');
    await expect(rail.locator('[data-process-call-id="cli:local-title"]')).toHaveText(
      [`${generic} · ${done}`], { useInnerText: true });
    await expect(row('unknown')).toContainText(`${generic} · ${done}`);
    expect(readFileSync(file, 'utf8')).toBe(saved);
    await page.screenshot({ path: testInfo.outputPath(`records-${language}.png`) });
  });
}

for (const [language, width, timingLabel, audioLabel, done] of [
  ['en', 1280, 'Check narration timing', 'Generate audio', 'Done'],
  ['zh', 760, '检查旁白时长', '生成音频', '完成'],
] as const) {
  test(`replays speech preflight separately from generation (${language})`, async ({ orkas }, testInfo) => {
    await orkas.invoke('config.setLanguage', { language });
    const { conversation } = await orkas.invoke<{ conversation: { conversation_id: string } }>(
      'conversations.create', { title: 'Narration timing' });
    const cid = conversation.conversation_id;
    const file = path.join(orkas.workspaceRoot, 'account-e2e', 'cloud', 'chats', `${cid}.jsonl`);
    const speechEvent = (id: string, data: Record<string, unknown>) => ({
      type: 'event', event: { stream: 'tool', data: { name: 'generate_speech', id, ...data } },
    });
    const saved = [
      { id: 'speech-user', from: 'user', to: ['commander'], ts: '2026-11-25T10:00:00Z', text: 'Add a voice-over.' },
      { id: 'speech-reply', from: 'commander', to: ['user'], ts: '2026-11-25T10:00:05Z', text: 'Narration is ready.',
        turn_id: 'speech-turn', source_message_id: 'speech-user', seg: 0,
        process: [
          speechEvent('speech-timing', { phase: 'start', execution_state: 'proposed' }),
          speechEvent('speech-timing', { phase: 'progress', execution_state: 'running', arguments: {
            action: 'preflight', lines: [{ text: 'Fixture narration', target_duration: 2 }],
          } }),
          speechEvent('speech-timing', { phase: 'progress', arguments: {} }),
          speechEvent('speech-timing', { phase: 'end', end_to_end_duration_ms: 1200 }),
          speechEvent('speech-audio', { phase: 'start', arguments: { output_path: 'voice/line.mp3' } }),
          speechEvent('speech-audio', { phase: 'end', end_to_end_duration_ms: 2300 }),
        ] },
    ].map(row => JSON.stringify(row)).join('\n') + '\n';
    writeFileSync(file, saved);

    const page = await orkas.relaunch();
    await page.setViewportSize({ width, height: 800 });
    await page.locator(`#conversation-list .conv-item[data-cid="${cid}"]`).click();
    const rail = page.locator('#chat-history .chat-message.assistant', { hasText: 'Narration is ready.' }).locator('.stream-process');
    await expect(rail).toBeVisible();
    if (!await rail.evaluate((element: HTMLDetailsElement) => element.open)) {
      await rail.locator('.stream-process-summary').click();
    }
    const timingRow = rail.locator('[data-process-call-id="tool:speech-timing"]');
    const audioRow = rail.locator('[data-process-call-id="tool:speech-audio"]');
    if (!await timingRow.isVisible()) await rail.locator('.stream-process-compact-summary').click();
    await expect(timingRow).toBeVisible();
    await expect(timingRow).toHaveCount(1);
    await expect(timingRow).toContainText(`${timingLabel} · ${done}`);
    await expect(timingRow).not.toContainText('Fixture narration');
    await expect(audioRow).toBeVisible();
    await expect(audioRow).toContainText(`${audioLabel} · voice/line.mp3 · ${done}`);
    expect(readFileSync(file, 'utf8')).toBe(saved);
    await page.screenshot({ path: testInfo.outputPath(`narration-process-${language}.png`) });
  });
}

for (const [language, width, labels, done] of [
  ['en', 1280, ['Open webpage · https://shop.example/admin/items', 'View webpage', 'Fill in webpage', 'Click on webpage'], 'Done'],
  ['zh', 760, ['打开网页 · https://shop.example/admin/items', '查看网页', '填写网页', '点击网页'], '完成'],
] as const) {
  test(`names saved task browser steps by their action (${language})`, async ({ orkas }, testInfo) => {
    await orkas.invoke('config.setLanguage', { language });
    const { conversation } = await orkas.invoke<{ conversation: { conversation_id: string } }>(
      'conversations.create', { title: 'Browser steps' });
    const cid = conversation.conversation_id;
    const file = path.join(orkas.workspaceRoot, 'account-e2e', 'cloud', 'chats', `${cid}.jsonl`);
    const step = (id: string, args: Record<string, unknown>) => [
      { type: 'event', event: { stream: 'tool', data: { name: 'inner_browser', id, phase: 'start', arguments: args } } },
      { type: 'event', event: { stream: 'tool', data: { name: 'inner_browser', id, phase: 'end', end_to_end_duration_ms: 400 } } },
    ];
    const saved = [
      { id: 'browser-user', from: 'user', to: ['commander'], ts: '2026-11-27T10:00:00Z', text: 'Update the item price.' },
      { id: 'browser-reply', from: 'commander', to: ['user'], ts: '2026-11-27T10:00:09Z', text: 'The price is updated.',
        turn_id: 'browser-turn', source_message_id: 'browser-user', seg: 0,
        process: [
          ...step('browser-open', { operation: 'open', url: 'https://shop.example/admin/items' }),
          ...step('browser-read', { operation: 'observe', tab_id: '0123456789ab', scope: 'full' }),
          ...step('browser-fill', { operation: 'act', page_action: 'fill', page_id: 'page-7', element_ref: 'e12', text: 'private-price-1999' }),
          ...step('browser-click', { operation: 'act', page_action: 'click', page_id: 'page-7', element_ref: 'e13' }),
        ] },
    ].map(row => JSON.stringify(row)).join('\n') + '\n';
    writeFileSync(file, saved);

    const page = await orkas.relaunch();
    await page.setViewportSize({ width, height: 800 });
    await page.locator(`#conversation-list .conv-item[data-cid="${cid}"]`).click();
    const rail = page.locator('#chat-history .chat-message.assistant', { hasText: 'The price is updated.' }).locator('.stream-process');
    await expect(rail).toBeVisible();
    if (!await rail.evaluate((element: HTMLDetailsElement) => element.open)) {
      await rail.locator('.stream-process-summary').click();
    }
    const rows = ['browser-open', 'browser-read', 'browser-fill', 'browser-click']
      .map(id => rail.locator(`[data-process-call-id="tool:${id}"]`));
    if (!await rows[0].isVisible()) await rail.locator('.stream-process-compact-summary').click();
    for (const [index, row] of rows.entries()) {
      await expect(row).toBeVisible();
      await expect(row).toContainText(`${labels[index]} · ${done}`);
    }
    // The rail names actions; it never exposes the tool, refs or typed values.
    await expect(rail).not.toContainText('inner_browser');
    await expect(rail).not.toContainText('private-price-1999');
    await expect(rail).not.toContainText('e12');
    await page.screenshot({ path: testInfo.outputPath(`browser-process-${language}.png`) });
  });
}

for (const [language, width] of [['en', 1280], ['zh', 760]] as const) {
  test(`shows a cancelled CLI notice and same-second elapsed time after reopening (${language})`, async ({ orkas }, testInfo) => {
    test.setTimeout(120_000);
    await orkas.invoke('config.setLanguage', { language });
    const { conversation } = await orkas.invoke<{ conversation: { conversation_id: string } }>(
      'conversations.create', { title: 'Cancelled CLI reply' });
    const cid = conversation.conversation_id;
    const file = path.join(orkas.workspaceRoot, 'account-e2e', 'cloud', 'chats', `${cid}.jsonl`);
    const notice = language === 'zh' ? '上一次回复被中断，请发送消息继续。'
      : 'The previous reply was interrupted. Send a message to continue.';
    writeFileSync(file, [
      { id: 'source', from: 'user', to: ['codex-agent'], ts: '2026-10-26T06:31:11Z', text: 'Update the pricing.' },
      { id: 'interrupted', from: 'codex-agent', to: ['user'], ts: '2026-10-26T06:31:24Z', text: notice,
        system_kind: 'reply_interrupted', turn_id: 'cancelled-turn', source_message_id: 'source', seg: 0,
        process: [{ type: 'event', event: { stream: 'cli', data: { type: 'status', status: 'running' } } }] },
    ].map(row => JSON.stringify(row)).join('\n') + '\n');
    const archive = path.join(orkas.workspaceRoot, 'account-e2e', 'local', 'file_cache', 'local-agent-runs', '123456abcdef');
    mkdirSync(archive, { recursive: true });
    writeFileSync(path.join(archive, 'meta.json'), JSON.stringify({ cid, agentId: 'codex-agent', cli: 'codex',
      currentMessageId: 'source', startedAt: '2026-10-26T06:31:11.226Z', endedAt: '2026-10-26T06:31:24.602Z',
      durationMs: 13374, status: 'cancelled' }));
    writeFileSync(path.join(archive, 'events.jsonl'), JSON.stringify({ type: 'done', status: 'cancelled', durationMs: 13311 }) + '\n');
    const original = readFileSync(file, 'utf8');
    for (let attempt = 0; attempt < 2; attempt++) {
      const page = await orkas.relaunch();
      await page.setViewportSize({ width, height: 800 });
      await page.locator(`#conversation-list .conv-item[data-cid="${cid}"]`).click();
      const reply = page.locator('#chat-history .chat-message.assistant[data-system-kind="reply_interrupted"]');
      await expect(reply).toHaveCount(1);
      // The notice must be visible outside the collapsed process disclosure.
      await expect(reply.locator('.chat-bubble > .markdown-body')).toBeVisible();
      await expect(reply.locator('.chat-bubble > .markdown-body')).toHaveText(notice);
      await expect(reply.locator('.stream-process-runtime')).toBeVisible();
      await expect(reply.locator('.stream-process-runtime')).toHaveText(language === 'zh' ? '13秒' : '13s');
      await expect(reply.locator('.stream-process')).not.toHaveAttribute('open');
      await expect(page.locator('#chat-send-btn')).not.toHaveClass(/\bstreaming\b/);
      if (!attempt) await page.screenshot({ path: testInfo.outputPath(`cancelled-reply-${language}.png`) });
    }
    expect(readFileSync(file, 'utf8')).toBe(original);
  });
}

for (const [language, width, timing] of [['en', 1280, 'timestamps'], ['zh', 760, 'last-write'],
  ['en', 1280, 'done'], ['zh', 760, 'fallback-actor'], ['en', 1280, 'partial-process'],
  ['en', 1280, 'multiple-attempts']] as const) {
  test(`opens archived process details after an application interruption (${language}, ${timing})`, async ({ orkas }, testInfo) => {
    test.setTimeout(120_000);
    await orkas.invoke('config.setLanguage', { language });
    const { conversation } = await orkas.invoke<{ conversation: { conversation_id: string } }>(
      'conversations.create', { title: 'Interrupted submission task' });
    const cid = conversation.conversation_id;
    const actorId = timing === 'fallback-actor' ? 'codex-agent' : 'commander';
    const file = path.join(orkas.workspaceRoot, 'account-e2e', 'cloud', 'chats', `${cid}.jsonl`);
    const notice = language === 'zh'
      ? '应用退出时，上一次回复被中断。已完成的持久化进度仍会保留，请发送消息继续。'
      : 'The previous response was interrupted when the app exited. Durable progress was kept; send a message to continue.';
    writeFileSync(file, [
      { id: 'user-1', from: 'user', to: [actorId], ts: '2026-10-17T01:00:00Z', text: 'Continue the submissions.' },
      { id: 'async-question', from: actorId, to: ['user'], ts: '2026-10-17T02:02:00Z', text: 'Continue with the original target?',
        ...(timing === 'fallback-actor' ? { turn_id: 'active-turn', cli_question: { questions: [] } } : {}) },
      { id: 'steering-user', from: 'user', to: [actorId], ts: '2026-10-17T02:47:00Z', text: 'Continue the original target.' },
      ...(timing === 'fallback-actor' ? [{ id: 'second-question', from: actorId, to: ['user'],
        ts: '2026-10-17T03:00:00Z', turn_id: 'active-turn', cli_question: { questions: [] }, text: 'Continue reviewing?' }] : []),
      { id: 'interruption-1', from: 'commander', to: ['user'], ts: '2026-10-17T12:14:00Z', text: notice,
        system_kind: 'reply_interrupted', ...(timing === 'partial-process' ? {
          source_message_id: 'user-1', process: [
            { type: 'progress', text: 'Checking the saved submission records.' },
            ...[
              { type: 'tool-event', phase: 'use', tool: 'bash', callId: 'saved-check', input: { command: 'python submission_queue.py report' } },
              { type: 'tool-event', phase: 'result', tool: 'bash', callId: 'saved-check', output: 'Confirmed 15 of 50 submissions.' },
            ].map(data => ({ type: 'event', event: { stream: 'cli', data } })),
          ],
        } : {}) },
    ].map(row => JSON.stringify(row)).join('\n') + '\n');
    const archive = path.join(orkas.workspaceRoot, 'account-e2e', 'local', 'file_cache', 'local-agent-runs', '123456abcdef');
    mkdirSync(archive, { recursive: true });
    writeFileSync(path.join(archive, 'meta.json'), JSON.stringify({ runId: '123456abcdef', cid,
      agentId: actorId, cli: 'codex', currentMessageId: 'user-1',
      startedAt: '2026-10-17T01:00:03.973Z',
      ...(['timestamps', 'fallback-actor', 'partial-process', 'multiple-attempts'].includes(timing)
        ? { endedAt: '2026-10-17T12:13:55.849Z' } : {}) }));
    writeFileSync(path.join(archive, 'events.jsonl'), [
      { type: 'text-delta', phase: 'commentary', text: 'Checking the saved submission records.' },
      { type: 'tool-event', phase: 'use', tool: 'bash', callId: 'saved-check', input: { command: 'python submission_queue.py report' } },
      { type: 'tool-event', phase: 'result', tool: 'bash', callId: 'saved-check', output: 'Confirmed 15 of 50 submissions.' },
      { type: 'text-delta', phase: 'final_answer', text: 'UNFINISHED ANSWER' },
      ...(timing === 'done' ? [{ type: 'done', status: 'cancelled', durationMs: 40_430_000 }] : []),
    ].map(row => JSON.stringify(row)).join('\n') + '\n');
    // Keep an hour between the last durable progress and the recovery notice:
    // reopening must never count that downtime as execution.
    const lastWrite = new Date('2026-10-17T11:13:55.849Z');
    utimesSync(path.join(archive, 'events.jsonl'), lastWrite, lastWrite);
    if (timing === 'multiple-attempts') {
      const second = path.join(path.dirname(archive), 'abcdef123456');
      mkdirSync(second, { recursive: true });
      writeFileSync(path.join(second, 'meta.json'), JSON.stringify({ cid, agentId: actorId, cli: 'codex',
        currentMessageId: 'user-1', startedAt: '2026-10-17T12:13:56Z', endedAt: '2026-10-17T12:13:59Z', durationMs: 3000 }));
      writeFileSync(path.join(second, 'events.jsonl'), JSON.stringify({ type: 'text-delta', phase: 'commentary', text: 'Verifying the final saved status.' }) + '\n');
    }
    const original = readFileSync(file, 'utf8');

    // Relaunch uses the real history worker, IPC and renderer with an old
    // interruption row. No model or CLI process is started by viewing history.
    for (let attempt = 0; attempt < 2; attempt++) {
      const page = await orkas.relaunch();
      await page.setViewportSize({ width, height: 800 });
      await page.locator(`#conversation-list .conv-item[data-cid="${cid}"]`).click();
      const reply = page.locator('#chat-history .chat-message.assistant[data-system-kind="reply_interrupted"]');
      await expect(reply).toHaveCount(1);
      await expect(reply).toContainText(notice);
      const rail = reply.locator('.stream-process');
      await expect(rail).toBeVisible();
      await expect(rail.locator('.stream-process-runtime')).toHaveText(timing === 'last-write'
        ? '≈ 10小时13分52秒' : timing === 'fallback-actor' ? '11小时13分52秒'
          : timing === 'done' ? '11h 13m 50s' : timing === 'multiple-attempts' ? '11h 13m 55s' : '11h 13m 52s');
      await rail.locator('.stream-process-summary').focus();
      await page.keyboard.press('Enter');
      await expect(rail).toHaveAttribute('open', '');
      await expect(rail).toContainText('Checking the saved submission records.');
      if (timing === 'multiple-attempts') {
        await rail.locator('.chat-process-load-more').click();
        await expect(rail).toContainText('Verifying the final saved status.');
      }
      // Tool operations use the shipped nested disclosure inside the rail.
      await rail.locator('.stream-process-compact-summary').click();
      const tool = rail.locator('[data-process-call-id="cli:saved-check"]');
      await expect(tool).toHaveCount(1);
      await expect(tool).toBeVisible();
      await expect(tool).toContainText('submission_queue.py report');
      await tool.press('Enter');
      await expect(tool).toHaveAttribute('aria-expanded', 'true');
      await expect(rail).toContainText('Confirmed 15 of 50 submissions.');
      await expect(reply).not.toContainText('UNFINISHED ANSWER');
      await expect(page.locator('#chat-send-btn')).not.toHaveClass(/\bstreaming\b/);
      if (!attempt) await page.screenshot({ path: testInfo.outputPath(`interrupted-process-${language}.png`) });
    }
    expect(readFileSync(file, 'utf8')).toBe(original);
  });
}
