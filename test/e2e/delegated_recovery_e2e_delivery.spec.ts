import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { GroupMessage } from '../../src/main/features/group_chat/visibility';
import type { ConversationTask } from '../../src/main/features/group_chat/task_board';
import { expect, test } from './fixtures/orkas';

const writer = '173d4235a431';

test('restores the original delegated assignment and only delivers the missing file', async ({ modelOrkas: app }, info) => {
  test.setTimeout(90_000);
  const page = app.page!;
  const { conversation: { conversation_id: cid } } = await app.invoke<{ conversation: { conversation_id: string } }>(
    'conversations.create', { title: 'Access instructions' },
  );
  const { root } = await app.invoke<{ root: string }>('conversations.files.list', { cid });
  expect(path.dirname(root)).toBe(app.userWorkspaceRoot);
  mkdirSync(root, { recursive: true });
  const releasedSource = 'entrance-source.txt';
  const preservedOutput = 'schedule.txt';
  const remainingOutput = 'entrance.txt';
  const originals = {
    'schedule-source.txt': 'Equipment checks begin at 08:35.\n',
    [releasedSource]: 'Use the west gate and ask the concierge for a blue pass.\n',
  };
  const history = async () => (await app.invoke<{ history: GroupMessage[] }>('conversations.history', { cid, limit: 100 })).history;
  const board = async () => (await app.invoke<{ tasks: ConversationTask[] }>('groupChat.tasks.list', { cid })).tasks;
  const read = (name: string) => readFileSync(path.join(root, name), 'utf8');
  writeFileSync(path.join(root, 'schedule-source.txt'), originals['schedule-source.txt'], { flag: 'wx' });
  expect(existsSync(path.join(root, releasedSource))).toBe(false);

  const brief = 'Ask ContentWriter to copy schedule-source.txt to schedule.txt and deliver it. Copy entrance-source.txt to entrance.txt when available. If the entrance source is missing, leave that part incomplete.';
  let delegated = false;
  let recovering = false;
  let sawMissingSource = false;
  let sawRecoveredSource = false;
  app.setModelRequestScript((request, tools) => {
    const call = (callId: string, name: string, args: Record<string, unknown>) => ({ calls: [{ callId, name, args }] });
    const result = (id: string) => (request.messages as Array<{ role: string; tool_call_id?: string; content?: string }>)
      .filter(message => message.role === 'tool' && message.tool_call_id === id).at(-1)?.content;
    if (!delegated && tools.has('hand_off_to')) {
      delegated = true;
      return call('original-handoff', 'hand_off_to', { to: writer, message: brief });
    }
    if (!tools.has('read_files') || !tools.has('publish_outputs') || !tools.has('write_file')) {
      const groups = [
        ...(!tools.has('read_files') ? ['workspace.read'] : []),
        ...(!tools.has('write_file') || !tools.has('publish_outputs') ? ['workspace.write.output'] : []),
      ];
      return call('load-recovery-tools', 'tool_load', { groups });
    }

    const input = recovering ? releasedSource : 'schedule-source.txt';
    const output = recovering ? remainingOutput : preservedOutput;
    const tag = recovering ? 'recovered' : 'initial';
    const source = result(`${tag}-read-source`);
    if (!source) return call(`${tag}-read-source`, 'read_files', { paths: [{ path: input }], raw_text: true });
    const original = JSON.parse(source).files[0];
    expect(original).toMatchObject({ ok: true, content: originals[input] });
    if (recovering) sawRecoveredSource = true;
    if (!result(`${tag}-write-output`)) return call(`${tag}-write-output`, 'write_file', { path: output, content: original.content });
    const published = result(`${tag}-publish-output`);
    if (!published) return call(`${tag}-publish-output`, 'publish_outputs', { paths: [output] });
    expect(JSON.parse(published)).toMatchObject({ selection_complete: true, published: 1 });
    if (recovering) return { text: 'The entrance instructions are ready.' };

    const missing = result('initial-missing-source');
    if (!missing) return call('initial-missing-source', 'read_files', { paths: [{ path: releasedSource }], raw_text: true });
    expect(missing).toContain('E_NOT_FOUND');
    sawMissingSource = true;
    // Exercise a terminal provider failure only after the real tool reads
    // have observed the missing source and the first delivery is on record.
    return { text: 'The entrance instructions are still incomplete.', truncated: true };
  });

  await page.evaluate(async id => {
    const client = window as any;
    await client.loadConversations();
    await client.setView('conversation', id);
  }, cid);
  await page.locator('.chat-rich-editor[data-rich-input-id="chat-input"]').fill(brief);
  await page.locator('#chat-send-btn').click();
  const failedBubble = page.locator(`#chat-history .chat-message.assistant[data-from-actor="${writer}"][data-failed="1"]`);
  await expect(failedBubble.locator('.bubble-retry-btn')).toBeVisible({ timeout: 30_000 });
  await expect(page.locator('#chat-send-btn')).not.toHaveClass(/\bstreaming\b/);
  expect(sawMissingSource).toBe(true);
  const beforeMessages = await history();
  const userRequest = beforeMessages.find(message => message.from === 'user' && message.text === brief);
  expect(userRequest).toBeDefined();
  const firstTasks = await board();
  const parents = firstTasks.filter(task => task.assignee === 'commander' && task.source_msg_id === userRequest!.id);
  expect(parents).toHaveLength(1);
  const children = firstTasks.filter(task => task.assignee === writer && task.parent_task_id === parents[0].task_id);
  expect(children).toHaveLength(1);
  const [originalTask] = children;
  expect(originalTask).toMatchObject({ status: 'failed', source_msg_id: expect.any(String), result_msg_id: expect.any(String) });
  expect(beforeMessages.find(message => message.id === originalTask.result_msg_id)).toMatchObject({
    from: writer, task_id: originalTask.task_id, source_message_id: originalTask.source_msg_id, turn_end: true,
  });
  const deliveries = (name: string, messages: GroupMessage[]) => messages.filter(message =>
    message.from !== 'user' && !message.deleted_at && !message.dispatch
      && message.produced?.some(file => path.normalize(file) === path.join(root, name)));
  const initialPublication = deliveries(preservedOutput, beforeMessages);
  expect(initialPublication).toHaveLength(1);
  expect(deliveries(remainingOutput, beforeMessages)).toEqual([]);
  expect(read(preservedOutput)).toBe(originals['schedule-source.txt']);
  expect(existsSync(path.join(root, remainingOutput))).toBe(false);

  writeFileSync(path.join(root, releasedSource), originals[releasedSource], { flag: 'wx' });
  recovering = true;
  await failedBubble.hover();
  await failedBubble.locator('.bubble-retry-btn').click();
  await expect(page.locator('#chat-history')).toContainText('The entrance instructions are ready.', { timeout: 30_000 });
  await expect(page.locator('#chat-send-btn')).not.toHaveClass(/\bstreaming\b/);
  expect(sawRecoveredSource).toBe(true);
  const afterMessages = await history();
  const finalTasks = await board();
  const retryRequest = afterMessages.find(message => message.from === 'user' && message.id !== userRequest!.id);
  expect(retryRequest).toBeDefined();
  expect(retryRequest).toMatchObject({
    retry_of_message_id: originalTask.result_msg_id, retry_source_message_id: originalTask.source_msg_id,
  });
  expect(finalTasks.find(task => task.task_id === originalTask.task_id)).toEqual(originalTask);
  const attempts = finalTasks.filter(task => task.retry_of_task_id === originalTask.task_id);
  expect(attempts).toHaveLength(1);
  const [retry] = attempts;
  expect(retry).toMatchObject({ status: 'done', assignee: writer, source_msg_id: retryRequest!.id });
  const reply = afterMessages.find(message => message.id === retry.result_msg_id);
  expect(reply).toMatchObject({ from: writer, task_id: retry.task_id, source_message_id: retryRequest!.id, turn_end: true });
  expect(reply?.failure_kind || reply?.failure_code).toBeFalsy();
  expect(deliveries(preservedOutput, afterMessages).map(message => message.id)).toEqual([initialPublication[0].id]);
  const recovered = deliveries(remainingOutput, afterMessages);
  expect(recovered).toHaveLength(1);
  expect(recovered[0]).toMatchObject({ from: writer, turn_id: reply!.turn_id });
  expect(read(preservedOutput)).toBe(originals['schedule-source.txt']);
  expect(read(remainingOutput)).toBe(originals[releasedSource]);
  expect(read(releasedSource)).toBe(originals[releasedSource]);
  await info.attach('delegated-recovery', { body: JSON.stringify({
    controlledProvider: true, failedTaskPreserved: true, retryLinked: true,
    missingSourceObserved: sawMissingSource, restoredSourceRead: sawRecoveredSource,
    originalTask: originalTask.task_id, retryTask: retry.task_id,
    exactBytes: true,
  }), contentType: 'application/json' });
});
