import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const host = vi.hoisted(() => ({
  uid: 'local-user',
  key: '',
  callTool: vi.fn(),
  completeDigest: vi.fn(),
  getInstance: vi.fn(),
  conversations: new Map(),
  submitted: new Set<string>(),
  projectExists: false,
}));
vi.mock('../../../src/main/features/users', () => ({ hasActiveUser: () => true, getActiveUserId: () => host.uid }));
vi.mock('../../../src/main/features/auth', () => ({ getOrkasApiKey: () => host.key }));
vi.mock('../../../src/main/features/auto_tasks', () => ({
  getCurrentDevice: () => ({ id: 'local-desktop', name: 'Desktop' }),
  listAutomationRunsForUpdates: async () => [],
}));
vi.mock('../../../src/main/features/connectors/manager', () => ({ callTool: host.callTool, getInstance: host.getInstance }));
vi.mock('../../../src/main/features/connectors/catalog', () => ({
  findCatalogEntry: (id: string) => ({ id, display_name: id, requires_credits: id === 'gmail' }),
}));
vi.mock('../../../src/main/features/component_enabled', () => ({
  readEnabledMap: () => ({}),
  isConnectorEnabledFromSnapshot: () => true,
}));
vi.mock('../../../src/main/features/projects', () => ({
  listProjectNameRows: async () => host.projectExists ? [{ project_id: 'project-a', name: 'Project A' }] : [],
  projectExists: async (_uid: string, id: string) => host.projectExists && id === 'project-a',
}));
vi.mock('../../../src/main/features/chats', () => ({
  getConversationMetadata: async (_uid: string, cid: string) => host.conversations.get(cid),
  createConversation: async (_uid: string, input: { conversationId: string; projectId: string; title: string }) => {
    const row = { conversation_id: input.conversationId, project_id: input.projectId, title: input.title };
    host.conversations.set(row.conversation_id, row);
    return row;
  },
  getMessagesPage: async (_uid: string, cid: string) => ({ history: host.submitted.has(cid) ? [{ client_msg_id: cid }] : [] }),
}));
vi.mock('../../../src/main/features/group_chat/task_board', () => ({ listTasks: async () => [] }));
vi.mock('../../../src/main/features/group_chat/queued-message-recovery', () => ({ listQueuedMessageRecoveries: async () => [] }));
vi.mock('../../../src/main/model/core-agent/runner', () => ({
  CONNECTOR_ACTIVITY_INPUT_CHARS_LIMIT: 24_000,
  completeConnectorActivity: host.completeDigest,
}));

const sources = ['github', 'gmail'];
let root: string;

beforeEach(async () => {
  vi.resetModules();
  root = await mkdtemp(join(tmpdir(), 'orkas-activity-local-'));
  vi.stubEnv('ORKAS_WORKSPACE_ROOT', root);
  host.key = '';
  host.conversations.clear();
  host.submitted.clear();
  host.projectExists = false;
  host.callTool.mockReset();
  host.completeDigest.mockReset();
  host.getInstance.mockImplementation((uid: string, id: string) => {
    if (uid !== host.uid || !sources.includes(id)) return null;
    return {
      id, origin: 'catalog', display_name: id, enabled_subtools: null,
      created_at: '2026-10-01T00:00:00Z', status: { kind: 'connected' },
      ...(id === 'gmail' ? { composio_grant: { connection_id: 'test-mail' } } : {
        oauth_grant: { server_grant_id: 'test-github' },
        tools_cache: [{ name: 'list_notifications', annotations: { readOnlyHint: true },
          input_schema: { properties: { since: {}, before: {}, page: {}, perPage: {} } } }],
      }),
    };
  });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

const reply = (value: unknown) => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });

it('keeps free polling and card storage usable when a metered source needs a key, then resumes that source with a key', async () => {
  const activity = await import('../../../src/main/features/connector_activity');
  const paths = await import('../../../src/main/paths');
  const storage = await import('../../../src/main/storage');
  const at = Date.now() - 60_000;
  host.callTool.mockImplementation(async (_uid, source, tool) => {
    if (source === 'github' && tool === 'list_notifications') return reply([
      { id: 'review-1', updated_at: new Date(at).toISOString(), unread: true,
        repository: { full_name: 'team/repo' }, reason: 'review_requested',
        subject: { type: 'PullRequest', title: 'Review requested', url: 'https://api.github.com/repos/team/repo/pulls/12' } },
    ]);
    if (source === 'gmail' && tool === 'GMAIL_FETCH_EMAILS' && host.key) return reply({ messages: [] });
    throw new Error('unexpected fixture tool');
  });
  host.completeDigest.mockResolvedValue(JSON.stringify({ cards: [
    { sourceIds: ['review-1'], projectId: null, group: 'attention', title: 'Review requested',
      reason: 'Waiting for review', summary: 'A review was requested.', action: { kind: 'review', text: 'Review the changes', dueDate: null } },
  ] }));
  expect(await activity.getActivitySettings(host.uid)).toMatchObject({ available: true, enabled: false });
  await activity.saveActivitySettings(host.uid, { enabled: true, sourceEdits: sources.map(id => ({ id, selected: true })) });
  expect((await activity.getActivitySettings(host.uid)).sources).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: 'gmail', checked: true, requiresApiKey: true }),
    expect.objectContaining({ id: 'github', checked: true, requiresApiKey: false }),
  ]));
  expect(await activity.checkActivityNow(host.uid)).toMatchObject({ ok: true });
  await vi.waitFor(async () => expect(await activity.getActivitySettings(host.uid)).toMatchObject({
    lastCheck: { status: 'partial', failures: [expect.objectContaining({ id: 'gmail', reason: 'auth' })] },
  }));
  expect(host.callTool.mock.calls.map(([, source]) => source)).toEqual(['github']);
  const stored = await storage.readJson(paths.userActivityLocalStateFile(host.uid));
  expect(stored.sources).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: 'gmail', coveredUntil: null }),
    expect.objectContaining({ id: 'github', coveredUntil: expect.any(Number) }),
  ]));

  const [card] = await activity.listActivityCards(host.uid);
  expect(card).toMatchObject({ title: 'Review requested', at, group: 'attention' });
  expect(await activity.getActivityCard(host.uid, card.id)).toMatchObject({
    urls: ['https://github.com/team/repo/pull/12'],
  });
  host.key = 'payment-fixture';
  expect(await activity.checkActivityNow(host.uid)).toMatchObject({ ok: true });
  await vi.waitFor(async () => expect(await activity.getActivitySettings(host.uid)).toMatchObject({ lastCheck: { status: 'completed' } }));
  expect(host.callTool.mock.calls.map(([, source]) => source)).toContain('gmail');
  expect((await activity.listActivityCards(host.uid)).map(row => row.id)).toEqual([card.id]);

  expect(await activity.ignoreActivityCard(host.uid, { id: card.id, at: card.at - 1 })).toBe(false);
  expect(await activity.ignoreActivityCard(host.uid, { id: card.id, at: card.at })).toBe(true);
  expect(await activity.listActivityCards(host.uid)).toEqual([]);
  expect(await activity.clearActivityRecords(host.uid)).toBe(true);
  expect(await activity.getActivitySettings(host.uid)).toMatchObject({ enabled: true, lastCheck: null });
  expect(await activity.getActivityCard(host.uid, card.id)).toBeNull();
});

it('starts a card in its local project and reconciles a repeated click to the same task', async () => {
  host.projectExists = true;
  const activity = await import('../../../src/main/features/connector_activity');
  const { saveActivityCards } = await import('../../../src/main/features/connector_activity/cards');
  const card = {
    id: 'b'.repeat(32), at: Date.now() - 1000, group: 'attention' as const, title: 'Review in the project',
    summary: 'The source requests a review.', reason: 'Review requested', projectId: 'project-a',
    messageIds: ['review-1'], threadId: 'review-1',
    source: { id: 'github', connection: createHash('sha256').update('test-github').digest('hex') },
    action: { kind: 'review' as const, text: 'Review the changes', dueDate: null },
  };
  expect(await saveActivityCards(host.uid, [card], () => true)).toBe(true);
  const send = vi.fn(async (input: { cid: string }) => {
    host.submitted.add(input.cid);
    return { ok: true };
  });
  const selection = { id: card.id, at: card.at };
  const [first, second] = await Promise.all([
    activity.startActivityTask(host.uid, selection, send),
    activity.startActivityTask(host.uid, selection, send),
  ]);
  expect(first).toMatchObject({ ok: true, conversation: { project_id: 'project-a' } });
  expect(second).toEqual(first);
  expect(send).toHaveBeenCalledTimes(1);
  expect(send).toHaveBeenCalledWith(expect.objectContaining({
    text: expect.stringContaining(card.title), model_text: expect.stringContaining('<activity-source>'),
  }));
  expect(await activity.getActivityCard(host.uid, card.id)).toBeNull();
});
