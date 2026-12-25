import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { trustedIpcSender } from '../../helpers/trusted-ipc-sender';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const loggerMocks = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

vi.mock('../../../src/main/logger', () => ({
  createLogger: () => loggerMocks,
  logFromRenderer: vi.fn(),
}));

type StreamStartFn = (
  event: { sender: { getURL: () => string; isDestroyed: () => boolean; send: (channel: string, payload: unknown) => void } },
  req: { requestId: string; channel: string; payload?: unknown },
) => Promise<void>;
type StreamCancelFn = (
  event: { sender: { getURL: () => string } },
  requestId: unknown,
) => void;
type InvokeFn = (
  event: { sender: { getURL: () => string } },
  req: { channel: string; payload?: unknown },
) => Promise<Record<string, unknown>>;

let streamStartHandler: StreamStartFn | null = null;
let streamCancelHandler: StreamCancelFn | null = null;
let invokeHandler: InvokeFn | null = null;

const groupChatMock = vi.hoisted(() => ({
  subscribers: new Set<(ev: unknown) => void>(),
  quiescent: false,
  releaseSend: null as null | (() => void),
  resolveSendStarted: null as null | (() => void),
  resolveSendFinished: null as null | (() => void),
  sendStarted: Promise.resolve(),
  sendFinished: Promise.resolve(),
  sendCalls: [] as unknown[],
  retryCalls: [] as unknown[],
}));

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: InvokeFn) => {
      if (channel === 'orkas.invoke') invokeHandler = fn;
    },
    on: (channel: string, fn: StreamStartFn | StreamCancelFn) => {
      if (channel === 'orkas.streamStart') streamStartHandler = fn as StreamStartFn;
      if (channel === 'orkas.streamCancel') streamCancelHandler = fn as StreamCancelFn;
    },
  },
  shell: { openExternal: vi.fn(async () => undefined), showItemInFolder: vi.fn() },
  BrowserWindow: { getAllWindows: vi.fn(() => []), getFocusedWindow: vi.fn(() => null) },
  dialog: { showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] })) },
}));

vi.mock('../../../src/main/features/group_chat', () => ({
  subscribeBus: vi.fn((_userId: string, _cid: string, cb: (ev: unknown) => void) => {
    groupChatMock.subscribers.add(cb);
    return () => groupChatMock.subscribers.delete(cb);
  }),
  send: vi.fn(async (input: unknown) => {
    groupChatMock.sendCalls.push(input);
    groupChatMock.resolveSendStarted?.();
    await new Promise<void>((resolve) => { groupChatMock.releaseSend = resolve; });
    await (input as { beforeDispatch?: (run: { runId: string }) => Promise<void> }).beforeDispatch?.({ runId: 'task-run-send' });
    groupChatMock.resolveSendFinished?.();
    return { ok: true };
  }),
  retryFailedTurn: vi.fn(async (input: unknown) => {
    groupChatMock.retryCalls.push(input);
    groupChatMock.resolveSendStarted?.();
    await new Promise<void>((resolve) => { groupChatMock.releaseSend = resolve; });
    await (input as { beforeDispatch?: (run: { runId: string }) => Promise<void> }).beforeDispatch?.({ runId: 'task-run-retry' });
    groupChatMock.resolveSendFinished?.();
    return { ok: true, mode: 'resume' };
  }),
  busIsQuiescent: vi.fn(() => groupChatMock.quiescent),
  runtimeStatus: vi.fn(async () => ({ processing: false })),
  projectFormDelivery: vi.fn(async (_uid: string, _cid: string, history: unknown[]) => history),
  streamEvents: vi.fn(async function* () {}),
}));

let tmpDir: string;
let prevWs: string | undefined;
const TEST_UID = 'u1';

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-send-stream-ipc-'));
  prevWs = process.env.ORKAS_WORKSPACE_ROOT;
  process.env.ORKAS_WORKSPACE_ROOT = tmpDir;
  streamStartHandler = null;
  streamCancelHandler = null;
  invokeHandler = null;
  groupChatMock.subscribers.clear();
  groupChatMock.quiescent = false;
  groupChatMock.releaseSend = null;
  groupChatMock.sendCalls.length = 0;
  groupChatMock.retryCalls.length = 0;
  loggerMocks.debug.mockReset();
  loggerMocks.info.mockReset();
  loggerMocks.warn.mockReset();
  loggerMocks.error.mockReset();
  groupChatMock.sendStarted = new Promise<void>((resolve) => { groupChatMock.resolveSendStarted = resolve; });
  groupChatMock.sendFinished = new Promise<void>((resolve) => { groupChatMock.resolveSendFinished = resolve; });
  vi.resetModules();

  const users = await import('../../../src/main/features/users');
  users.activateUser(TEST_UID);
  const ipc = await import('../../../src/main/ipc/index');
  ipc.register();
});

afterEach(() => {
  process.env.ORKAS_WORKSPACE_ROOT = prevWs;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function callGroupChatSend(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (!invokeHandler) throw new Error('invoke handler not registered');
  return invokeHandler(
    { sender: trustedIpcSender() },
    { channel: 'groupChat.send', payload },
  );
}

describe('conversation assistance creation boundary', () => {
  it('accepts the app creation entry without persisting caller-authored guidance', async () => {
    const created = await invokeHandler!({ sender: trustedIpcSender() }, {
      channel: 'conversations.create', payload: { title: 'Unit converter', assistance: {
        kind: 'app_creation', prompt: 'UNTRUSTED_INSTRUCTIONS', connector_id: 'notion',
      } },
    });
    expect(created).toMatchObject({ ok: true, conversation: {
      title: 'Unit converter', assistance: { kind: 'app_creation' },
    } });
    expect((created.conversation as any).assistance).toEqual({ kind: 'app_creation' });
    const chats = await import('../../../src/main/features/chats');
    const cid = (created.conversation as any).conversation_id;
    chats.invalidateConversationCaches(TEST_UID);
    expect((await chats.getConversationMetadata(TEST_UID, cid))?.assistance).toEqual({ kind: 'app_creation' });
    const rejected = await invokeHandler!({ sender: trustedIpcSender() }, {
      channel: 'conversations.create', payload: { assistance: { kind: 'app-creation' } },
    });
    expect(rejected.ok).toBe(false);
    expect(await chats.listConversations(TEST_UID)).toHaveLength(1);
  });

  it('persists only a validated target and rejects forged setup metadata before creating a conversation', async () => {
    const invokeCreate = (assistance: unknown) => invokeHandler!(
      { sender: trustedIpcSender() }, { channel: 'conversations.create', payload: { title: 'Set up seller', assistance } },
    );
    const created = await invokeCreate({
      kind: 'connector_setup', connector_id: 'xiaohongshu-seller', prompt: 'untrusted instructions', secret: 'private-value',
    });
    expect(created).toMatchObject({ ok: true, conversation: {
      assistance: { kind: 'connector_setup', connector_id: 'xiaohongshu-seller' },
    } });
    expect(JSON.stringify(created)).not.toContain('private-value');
    const chats = await import('../../../src/main/features/chats');
    const before = await chats.listConversations(TEST_UID);
    const rejected = await invokeCreate({ kind: 'connector_setup', connector_id: 'not-a-catalog-entry' });
    expect(rejected.ok).toBe(false);
    expect((await chats.listConversations(TEST_UID)).length).toBe(before.length);
    const ordinary = await invokeCreate(undefined);
    expect(ordinary.ok).toBe(true);
    expect((ordinary.conversation as any).assistance).toBeUndefined();
  });
});

describe('ipc › groupChat.send active-turn control', () => {
  it('preserves smart-retry identity when a repeated click enters the busy-conversation queue', async () => {
    const run = callGroupChatSend({
      cid: 'c123abc',
      content: 'Continue',
      retry_message_id: 'failed-message-1',
    });

    await groupChatMock.sendStarted;
    expect(groupChatMock.retryCalls).toEqual([{
      userId: TEST_UID,
      cid: 'c123abc',
      failedMessageId: 'failed-message-1',
      visibleText: 'Continue',
    }]);
    expect(groupChatMock.sendCalls).toEqual([]);
    groupChatMock.releaseSend?.();
    await expect(run).resolves.toMatchObject({ ok: true, mode: 'resume' });
  });

  it('forwards explicit Send now authorization ', async () => {
    const run = callGroupChatSend({
      cid: 'c123abc',
      content: 'Apply this constraint now',
      steer_active_turn: true,
    });

    await groupChatMock.sendStarted;
    expect(groupChatMock.sendCalls).toEqual([{
      userId: TEST_UID,
      cid: 'c123abc',
      text: 'Apply this constraint now',
      steerActiveTurn: true,
    }]);
    groupChatMock.releaseSend?.();
    await expect(run).resolves.toMatchObject({ ok: true });
  });

  it('forwards explicit active-turn authorization ', async () => {
    const run = callGroupChatSend({
      cid: 'c123abc',
      content: 'Apply this constraint now',
      steer_active_turn: true,
    });

    await groupChatMock.sendStarted;
    expect(groupChatMock.sendCalls).toEqual([{
      userId: TEST_UID,
      cid: 'c123abc',
      text: 'Apply this constraint now',
      steerActiveTurn: true,
    }]);
    groupChatMock.releaseSend?.();
    await expect(run).resolves.toMatchObject({ ok: true });
  });

  it.each([
    ['a missing control', {}],
    ['an explicit false control', { steer_active_turn: false }],
    ['a string lookalike', { steer_active_turn: 'true' }],
  ])('requires an explicit true control for %s', async (_label, control) => {
    const run = callGroupChatSend({
      cid: 'c123abc',
      content: 'Keep this queued',
      ...control,
    });

    await groupChatMock.sendStarted;
    expect(groupChatMock.sendCalls).toEqual([{
      userId: TEST_UID,
      cid: 'c123abc',
      text: 'Keep this queued',
    }]);
    groupChatMock.releaseSend?.();
    await expect(run).resolves.toMatchObject({ ok: true });
  });
});

describe('ipc › conversations.sendStream', () => {
  it('confirms direct queue admission and reuses the same submission while it is pending or accepted', async () => {
    const chats = await import('../../../src/main/features/chats');
    const conversation = await chats.createConversation(TEST_UID, {});
    const cid = conversation.conversation_id;
    const sender = trustedIpcSender({ isDestroyed: () => false, send: vi.fn() });
    const id = 'direct-submission';
    const send = (client_msg_id: string) => invokeHandler!({ sender }, {
      channel: 'groupChat.send', payload: { cid, content: 'Prepare notes', client_msg_id },
    });
    const receipt = () => invokeHandler!({ sender }, {
      channel: 'conversations.history', payload: { cid, receipt_client_msg_id: id },
    });

    const first = send(id);
    await groupChatMock.sendStarted;
    const releaseFirst = groupChatMock.releaseSend;
    const retry = send(id);
    expect(await receipt()).not.toHaveProperty('send_receipt');
    releaseFirst?.();
    groupChatMock.releaseSend?.();
    await expect(first).resolves.toMatchObject({ ok: true });
    await expect(retry).resolves.toMatchObject({ ok: true });
    expect(await receipt()).toMatchObject({ ok: true, history: [], send_receipt: 'accepted' });
    await expect(send(id)).resolves.toMatchObject({ ok: true });
    expect(groupChatMock.sendCalls).toHaveLength(1);
    expect(groupChatMock.sendCalls[0]).toMatchObject({ client_msg_id: id });

    groupChatMock.sendStarted = new Promise<void>((resolve) => { groupChatMock.resolveSendStarted = resolve; });
    const separate = send('new-submission');
    await groupChatMock.sendStarted;
    groupChatMock.releaseSend?.();
    await expect(separate).resolves.toMatchObject({ ok: true });
    expect(groupChatMock.sendCalls).toHaveLength(2);
  });

  it('refuses to replay an untracked submission outside the receipt window', async ({ onTestFinished }) => {
    // Separate the new submission from IPC startup even on a fast test host.
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 120_000 });
    onTestFinished(() => { vi.useRealTimers(); });
    const now = Date.now();
    const cid = 'c123abc';
    const send = (retry_submission_started_at: number) => callGroupChatSend({
      cid, content: 'Prepare notes', client_msg_id: 'lost-before-admission', retry_submission_started_at,
    });
    await expect(send(now - 60_001)).resolves.toMatchObject({ ok: false, send_receipt: 'unconfirmed' });
    expect(groupChatMock.sendCalls).toHaveLength(0);
    const retry = send(now);
    await groupChatMock.sendStarted;
    groupChatMock.releaseSend?.();
    await expect(retry).resolves.toMatchObject({ ok: true });
    expect(groupChatMock.sendCalls).toHaveLength(1);
  });

  it('recovers a queued send by exact identity after the original stream closes without a receipt', async () => {
    const chats = await import('../../../src/main/features/chats');
    const first = await chats.createConversation(TEST_UID, {});
    const second = await chats.createConversation(TEST_UID, {});
    const sender = trustedIpcSender({ isDestroyed: () => false, send: vi.fn() });
    const cid = first.conversation_id;
    const clientMsgId = 'client-queued';
    const readReceipt = (conversation: string, id: string) => invokeHandler!({ sender }, {
      channel: 'conversations.history',
      payload: { cid: conversation, receipt_client_msg_id: id },
    });
    const run = streamStartHandler!({ sender }, {
      requestId: 'stream-that-closes',
      channel: 'conversations.sendStream',
      payload: { cid, content: 'Prepare notes', client_msg_id: clientMsgId },
    });
    await groupChatMock.sendStarted;
    expect(await readReceipt(cid, clientMsgId)).not.toHaveProperty('send_receipt');
    streamCancelHandler!({ sender }, 'stream-that-closes');
    await run;
    groupChatMock.releaseSend?.();
    await groupChatMock.sendFinished;

    expect(await readReceipt(cid, clientMsgId)).toMatchObject({ ok: true, history: [], send_receipt: 'accepted' });
    expect(await readReceipt(cid, 'another-send')).not.toHaveProperty('send_receipt');
    expect(await readReceipt(second.conversation_id, clientMsgId)).not.toHaveProperty('send_receipt');
    expect(groupChatMock.sendCalls).toHaveLength(1);
    expect(sender.send).not.toHaveBeenCalledWith('stream:stream-that-closes', expect.objectContaining({ type: 'send_accepted' }));
  });

  it('keeps only the rejection code for exact-identity receipt recovery', async () => {
    const chats = await import('../../../src/main/features/chats');
    const group = await import('../../../src/main/features/group_chat');
    const { conversation_id: cid } = await chats.createConversation(TEST_UID, {});
    const sender = trustedIpcSender({ isDestroyed: () => false, send: vi.fn() });
    vi.mocked(group.send).mockResolvedValueOnce({
      ok: false, error: 'private detail', admission_rejected: true, rejection_code: 'agent_disabled',
    });
    await streamStartHandler!({ sender }, {
      requestId: 'rejected', channel: 'conversations.sendStream',
      payload: { cid, content: 'Hello', client_msg_id: 'client-rejected' },
    });
    expect(sender.send).toHaveBeenCalledWith('stream:rejected', expect.objectContaining({
      type: 'error', admission_rejected: true, rejection_code: 'agent_disabled',
    }));
    const read = (id: string) => invokeHandler!({ sender }, {
      channel: 'conversations.history', payload: { cid, receipt_client_msg_id: id },
    });
    const receipt = await read('client-rejected');
    expect(receipt).toMatchObject({ send_receipt: 'rejected', rejection_code: 'agent_disabled' });
    expect(JSON.stringify(receipt)).not.toContain('private detail');
    expect(await read('other-client')).not.toHaveProperty('rejection_code');
  });

  it('reports a pre-admission empty request as rejected without sending it to the bus', async () => {
    const sender = trustedIpcSender({ isDestroyed: () => false, send: vi.fn() });
    await streamStartHandler!({ sender }, {
      requestId: 'empty-request',
      channel: 'conversations.sendStream',
      payload: { cid: 'c123abc', content: ' ', client_msg_id: 'client-empty' },
    });
    expect(sender.send).toHaveBeenCalledWith('stream:empty-request', {
      type: 'error', text: 'empty message', admission_rejected: true, rejection_code: 'empty_message',
    });
    expect(groupChatMock.sendCalls).toHaveLength(0);
  });

  it.each(['Modify app X using attached app-source.md:\nAdd reset', '  ', 42])('preserves validated hidden app context on both send paths: %s', async modelText => {
    const payload = { cid: 'c123abc', content: 'Add reset', model_text: modelText };
    const expected = typeof modelText === 'string' && modelText.trim() ? modelText.trim() : undefined;
    const invokeRun = callGroupChatSend(payload);
    await groupChatMock.sendStarted;
    expect(groupChatMock.sendCalls[0]).toMatchObject({ text: 'Add reset' });
    expect((groupChatMock.sendCalls[0] as any).model_text).toBe(expected);
    groupChatMock.releaseSend?.(); await invokeRun;
    groupChatMock.sendStarted = new Promise<void>(resolve => { groupChatMock.resolveSendStarted = resolve; });
    const sender = trustedIpcSender({ isDestroyed: () => false, send: vi.fn() });
    const streamRun = streamStartHandler!({ sender }, { requestId: 'hidden-app-context', channel: 'conversations.sendStream', payload });
    await groupChatMock.sendStarted;
    expect(groupChatMock.sendCalls[1]).toMatchObject({ text: 'Add reset' });
    expect((groupChatMock.sendCalls[1] as any).model_text).toBe(expected);
    groupChatMock.quiescent = true;
    groupChatMock.releaseSend?.(); await streamRun;
  });

  it.each(['preserve', 'hide_generated_prefix', 'invalid'])('forwards validated Commander display provenance %s on both send paths', async (mode) => {
    const content = '@commander first @指挥官 second';
    const payload = { cid: 'c123abc', content, commander_mention_display: mode };
    const expected = mode === 'invalid' ? undefined : mode;
    const invokeRun = callGroupChatSend(payload);
    await groupChatMock.sendStarted;
    expect(groupChatMock.sendCalls[0].commander_mention_display).toBe(expected);
    expect(groupChatMock.sendCalls[0].text).toBe(content);
    groupChatMock.releaseSend?.();
    await invokeRun;

    if (!streamStartHandler) throw new Error('stream handler not registered');
    groupChatMock.sendStarted = new Promise<void>((resolve) => { groupChatMock.resolveSendStarted = resolve; });
    const sender = trustedIpcSender({ isDestroyed: () => false, send: vi.fn() });
    const streamRun = streamStartHandler({ sender }, {
      requestId: 'commander-display', channel: 'conversations.sendStream', payload,
    });
    await groupChatMock.sendStarted;
    expect(groupChatMock.sendCalls[1].commander_mention_display).toBe(expected);
    expect(groupChatMock.sendCalls[1].text).toBe(content);
    groupChatMock.quiescent = true;
    groupChatMock.releaseSend?.();
    await streamRun;
  });

  it('passes the pre-routing title text separately from the routed message', async () => {
    if (!streamStartHandler) throw new Error('stream handler not registered');
    const sender = trustedIpcSender({ isDestroyed: () => false, send: vi.fn() });
    const run = streamStartHandler(
      { sender },
      {
        requestId: 'title-text',
        channel: 'conversations.sendStream',
        payload: {
          cid: 'c123abc',
          content: '@VideoStudio Draft the launch video',
          title_text: 'Draft the launch video',
        },
      },
    );

    await groupChatMock.sendStarted;
    expect(groupChatMock.sendCalls).toEqual([{
      userId: TEST_UID,
      cid: 'c123abc',
      text: '@VideoStudio Draft the launch video',
      title_text: 'Draft the launch video',
      beforeDispatch: expect.any(Function),
      dispatchSignal: expect.any(AbortSignal),
    }]);

    groupChatMock.quiescent = true;
    groupChatMock.releaseSend?.();
    await run;
  });

  it('preserves an explicitly empty title body for a reference-only new task', async () => {
    if (!streamStartHandler) throw new Error('stream handler not registered');
    const sender = trustedIpcSender({ isDestroyed: () => false, send: vi.fn() });
    const run = streamStartHandler(
      { sender },
      {
        requestId: 'reference-only-title',
        channel: 'conversations.sendStream',
        payload: {
          cid: 'c123abc',
          content: 'Please use these messages as reference.',
          title_text: '',
          references: [{ source_cid: 'source123abc', source_msg_id: 'msg123abc' }],
        },
      },
    );

    await groupChatMock.sendStarted;
    expect(groupChatMock.sendCalls).toEqual([{
      userId: TEST_UID,
      cid: 'c123abc',
      text: 'Please use these messages as reference.',
      title_text: '',
      references: [{ source_cid: 'source123abc', source_msg_id: 'msg123abc' }],
      beforeDispatch: expect.any(Function),
      dispatchSignal: expect.any(AbortSignal),
    }]);

    groupChatMock.quiescent = true;
    groupChatMock.releaseSend?.();
    await run;
  });

  it('routes a failed-message retry to the smart retry path instead of a normal send', async () => {
    if (!streamStartHandler) throw new Error('stream handler not registered');
    const send = vi.fn();
    const sender = trustedIpcSender({ isDestroyed: () => false, send });
    const run = streamStartHandler(
      { sender },
      {
        requestId: 'retry-request',
        channel: 'conversations.sendStream',
        payload: {
          cid: 'c123abc',
          content: 'Continue',
          retry_message_id: 'failed-message-1',
        },
      },
    );

    await groupChatMock.sendStarted;
    expect(groupChatMock.retryCalls).toEqual([{
      userId: TEST_UID,
      cid: 'c123abc',
      failedMessageId: 'failed-message-1',
      visibleText: 'Continue',
      beforeDispatch: expect.any(Function),
    }]);
    expect(groupChatMock.sendCalls).toEqual([]);

    groupChatMock.quiescent = true;
    groupChatMock.releaseSend?.();
    await run;
    expect(send).toHaveBeenCalledWith('stream:retry-request', { type: 'send_accepted', run_id: 'task-run-retry' });
  });

  it('reports an unconfirmed retry without claiming that the task was accepted', async () => {
    const groupChat = await import('../../../src/main/features/group_chat');
    vi.mocked(groupChat.retryFailedTurn).mockResolvedValueOnce({
      ok: false, retry_unconfirmed: true, error: 'synthetic interrupted admission',
    });
    const send = vi.fn();
    await streamStartHandler!({ sender: trustedIpcSender({ isDestroyed: () => false, send }) }, {
      requestId: 'retry-unconfirmed', channel: 'conversations.sendStream',
      payload: { cid: 'c123abc', content: 'Continue', retry_message_id: 'failed-message-1' },
    });
    expect(send).toHaveBeenCalledWith('stream:retry-unconfirmed', expect.objectContaining({
      type: 'error', retry_unconfirmed: true,
    }));
    expect(send).not.toHaveBeenCalledWith('stream:retry-unconfirmed', expect.objectContaining({ type: 'send_accepted' }));
    expect(groupChatMock.sendCalls).toEqual([]);
  });

  it('ignores stream starts from an untrusted sender', async () => {
    if (!streamStartHandler) throw new Error('stream handler not registered');
    const sent = vi.fn();
    await streamStartHandler(
      {
        sender: {
          getURL: () => 'https://evil.example/index.html',
          isDestroyed: () => false,
          send: sent,
        },
      },
      {
        requestId: 'untrusted',
        channel: 'conversations.sendStream',
        payload: { cid: 'c123abc', content: 'go' },
      },
    );
    expect(sent).not.toHaveBeenCalled();
    expect(groupChatMock.subscribers.size).toBe(0);
  });

  it('does not let a second sender cancel another sender\'s stream', async () => {
    if (!streamStartHandler || !streamCancelHandler) throw new Error('stream handlers not registered');
    const owner = trustedIpcSender({ isDestroyed: () => false, send: vi.fn() });
    const other = trustedIpcSender({ isDestroyed: () => false, send: vi.fn() });
    let settled = false;
    const run = streamStartHandler(
      { sender: owner },
      {
        requestId: 'owned-stream',
        channel: 'conversations.sendStream',
        payload: { cid: 'c123abc', content: 'go' },
      },
    ).finally(() => { settled = true; });
    await groupChatMock.sendStarted;

    streamCancelHandler({ sender: other }, 'owned-stream');
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(settled).toBe(false);

    streamCancelHandler({ sender: owner }, 'owned-stream');
    await run;
    expect(settled).toBe(true);
    groupChatMock.releaseSend?.();
  });

  it('treats a late cancel from the completed stream owner as idempotent cleanup', async () => {
    if (!streamStartHandler || !streamCancelHandler) throw new Error('stream handlers not registered');
    const sender = trustedIpcSender({ isDestroyed: () => false, send: vi.fn() });

    await streamStartHandler(
      { sender },
      {
        requestId: 'already-settled',
        channel: 'groupChat.events',
        payload: { cid: 'c123abc' },
      },
    );
    loggerMocks.warn.mockClear();

    streamCancelHandler({ sender }, 'already-settled');

    expect(loggerMocks.warn).not.toHaveBeenCalled();
    expect(loggerMocks.debug).toHaveBeenCalledWith(
      'streamCancel: already settled',
      { request_id: 'alre...tled' },
    );
  });

  it('rejects a duplicate request id without replacing the original owner', async () => {
    if (!streamStartHandler || !streamCancelHandler) throw new Error('stream handlers not registered');
    const first = trustedIpcSender({ isDestroyed: () => false, send: vi.fn() });
    const duplicateSent = vi.fn();
    const second = trustedIpcSender({ isDestroyed: () => false, send: duplicateSent });
    const original = streamStartHandler(
      { sender: first },
      {
        requestId: 'same-id',
        channel: 'conversations.sendStream',
        payload: { cid: 'c123abc', content: 'go' },
      },
    );
    await groupChatMock.sendStarted;

    await streamStartHandler(
      { sender: second },
      {
        requestId: 'same-id',
        channel: 'conversations.sendStream',
        payload: { cid: 'c123abc', content: 'duplicate' },
      },
    );
    expect(duplicateSent).toHaveBeenNthCalledWith(1, 'stream:same-id', {
      type: 'error',
      text: 'duplicate stream request id',
    });
    expect(duplicateSent).toHaveBeenNthCalledWith(2, 'stream:same-id', { type: 'done' });

    streamCancelHandler({ sender: first }, 'same-id');
    await original;
    groupChatMock.releaseSend?.();
  });

  // This is the renderer's PRIMARY event source, and the reason is timing: the
  // subscription is established synchronously before `groupChat.send`, so it
  // cannot miss a turn's opening events. The `groupChat.events` observer is
  // asynchronous and tear-down-prone; relying on it alone dropped a whole
  // turn's events when its abort raced a new send, and the persisted reply was
  // never rendered. Duplicate delivery is safe because the renderer addresses
  // rows by render key.
  it('relays bus events and stays open until the bus is quiescent', async () => {
    if (!streamStartHandler) throw new Error('stream handler not registered');
    const sent: Array<{ channel: string; payload: any }> = [];
    const sender = trustedIpcSender({
      isDestroyed: () => false,
      send: (channel: string, payload: unknown) => sent.push({ channel, payload }),
    });

    const run = streamStartHandler(
      { sender },
      {
        requestId: 'req1',
        channel: 'conversations.sendStream',
        payload: { cid: 'c123abc', content: 'go' },
      },
    );
    await groupChatMock.sendStarted;

    const liveEvent = {
      type: 'process',
      cid: 'c123abc',
      actor: 'agent1',
      data: { type: 'delta', text: 'live' },
    };
    // Subscribed before `send` resolves — that ordering is the whole point.
    expect(groupChatMock.subscribers.size).toBe(1);
    for (const cb of groupChatMock.subscribers) cb(liveEvent);
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(
      sent.some((item) => item.channel === 'stream:req1' && item.payload?.event?.data === liveEvent),
      'a bus event emitted while send is still in flight must reach the renderer',
    ).toBe(true);
    // Still open: a turn that ended here would clear the composer's busy state
    // while the agent is mid-run.
    expect(sent.some((item) => item.payload?.type === 'done')).toBe(false);
    expect(sent.some((item) => item.payload?.type === 'send_accepted')).toBe(false);

    groupChatMock.quiescent = true;
    groupChatMock.releaseSend?.();
    await run;

    expect(sent.filter((item) => item.payload?.type === 'send_accepted')).toEqual([
      { channel: 'stream:req1', payload: { type: 'send_accepted', run_id: 'task-run-send' } },
    ]);
    expect(sent.at(-1)).toEqual({ channel: 'stream:req1', payload: { type: 'done' } });
  });

  it('delivers a buffered model failure with the provider detail attached for desktop display', async () => {
    if (!streamStartHandler) throw new Error('stream handlers not registered');
    const sent: any[] = [];
    const reply = { type: 'message', cid: 'c123abc', msg: { id: 'reply-1', from: 'commander', text: 'HTTP 403' } };
    const { rememberProviderErrorDetail } = await import('../../../src/main/features/group_chat/provider_error_display');
    rememberProviderErrorDetail(TEST_UID, reply.cid, reply.msg.id, 'Access denied');
    const sender = trustedIpcSender({
      isDestroyed: () => false,
      send: (_channel: string, payload: any) => {
        sent.push(payload);
        if (payload.type !== 'send_accepted') return;
        groupChatMock.quiescent = true;
        for (const notify of groupChatMock.subscribers) notify(reply);
      },
    });

    const handling = streamStartHandler({ sender }, {
      requestId: 'buffered-reply', channel: 'conversations.sendStream',
      payload: { cid: 'c123abc', content: 'go' },
    });
    await groupChatMock.sendStarted;
    groupChatMock.releaseSend?.();
    await handling;

    expect(sent.map(frame => frame.type)).toEqual(['send_accepted', 'event', 'done']);
    expect(sent[1].event.data).toEqual({
      ...reply, msg: { ...reply.msg, text: 'HTTP 403 <span>Access denied</span>' },
    });
    expect(reply.msg.text).toBe('HTTP 403');
  });

  it('keeps relaying after groupChat.send resolves while the bus is still active', async () => {
    if (!streamStartHandler) throw new Error('stream handler not registered');
    const sent: Array<{ channel: string; payload: any }> = [];
    const sender = trustedIpcSender({
      isDestroyed: () => false,
      send: (channel: string, payload: unknown) => sent.push({ channel, payload }),
    });

    const run = streamStartHandler(
      { sender },
      {
        requestId: 'req2',
        channel: 'conversations.sendStream',
        payload: { cid: 'c123abc', content: 'go' },
      },
    );
    await groupChatMock.sendStarted;
    groupChatMock.quiescent = false;
    groupChatMock.releaseSend?.();
    await groupChatMock.sendFinished;

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(sent.some((item) => item.payload?.type === 'done')).toBe(false);

    const liveEvent = {
      type: 'process',
      cid: 'c123abc',
      actor: 'agent1',
      data: { type: 'event', event: { stream: 'tool', data: { phase: 'start', id: 't1', name: 'web_search' } } },
    };
    for (const cb of groupChatMock.subscribers) cb(liveEvent);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(
      sent.some((item) => item.channel === 'stream:req2' && item.payload?.event?.data === liveEvent),
      'events emitted after send resolves must still reach the renderer',
    ).toBe(true);
    expect(sent.some((item) => item.payload?.type === 'done')).toBe(false);

    groupChatMock.quiescent = true;
    for (const cb of groupChatMock.subscribers) cb({ type: 'state_changed', cid: 'c123abc', state: { status: 'idle', in_flight: [] } });
    await run;

    expect(sent.at(-1)).toEqual({ channel: 'stream:req2', payload: { type: 'done' } });
  });
});


describe('private application execution IPC boundary', () => {
  const appCid = `app_${'a'.repeat(64)}_retain_${'b'.repeat(32)}`;
  it.each([
    { cid: appCid }, { conversation_id: appCid }, { id: appCid }, { cids: ['ordinary', appCid] },
  ])('rejects reserved application identities before ordinary lookup: %j', async payload => {
    expect(await invokeHandler!({ sender: trustedIpcSender() }, {
      channel: 'conversations.getMany', payload,
    })).toEqual({ ok: false, code: 'E_NOT_FOUND' });
    expect(groupChatMock.sendCalls).toEqual([]);
  });

  it.each(['conversations.get', 'conversations.history', 'conversations.getMany'])(
    'does not expose a legacy app task through %s', async channel => {
      const chats = await import('../../../src/main/features/chats');
      const legacy = await chats.createConversation(TEST_UID, { kind: 'app_task', title: 'Private application task' });
      expect(await chats.getConversationMetadata(TEST_UID, legacy.conversation_id)).toMatchObject({ kind: 'app_task' });
      expect(await invokeHandler!({ sender: trustedIpcSender() }, {
        channel, payload: channel.endsWith('getMany') ? { cids: [legacy.conversation_id] } : { cid: legacy.conversation_id },
      })).toEqual({ ok: false, code: 'E_NOT_FOUND' });
    });

  it.each(['reserved', 'legacy'])('closes a denied %s application stream once without subscribing or sending', async mode => {
    const chats = await import('../../../src/main/features/chats');
    const cid = mode === 'reserved' ? appCid : (await chats.createConversation(TEST_UID, { kind: 'app_task' })).conversation_id;
    const sent = vi.fn(), sender = trustedIpcSender({ isDestroyed: () => false, send: sent });
    await streamStartHandler!({ sender }, { requestId: 'private-stream', channel: 'groupChat.events', payload: { cid } });
    expect(sent.mock.calls.map(row => row[1])).toEqual([{ type: 'error', code: 'E_NOT_FOUND' }, { type: 'done' }]);
    expect(groupChatMock.subscribers.size).toBe(0);
    expect(groupChatMock.sendCalls).toEqual([]);
    expect(groupChatMock.retryCalls).toEqual([]);
    streamCancelHandler!({ sender }, 'private-stream');
    expect(loggerMocks.warn).not.toHaveBeenCalled();
  });
});
