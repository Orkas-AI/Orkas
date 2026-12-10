import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { digestCards } from '../../../src/main/features/connector_activity/digest';
import { readUnreadGmail } from '../../../src/main/features/connector_activity/gmail';
import { activityPoller, findLarkMessageReadStates } from '../../../src/main/features/connector_activity/pollers';
import type { ConnectorInstance } from '../../../src/main/features/connectors/types';
import { ACTIVITY_LOOKBACK_MS, beginActivityRun, emptyActivityState, finishActivityRun, updateActivitySettings,
  type ActivityItem, type ActivityRun } from '../../../src/main/features/connector_activity/state';
import type { ProjectSummary } from '../../../src/main/features/connector_activity/batch';

const uid = 'activity-resume-fixture';
const device = { id: 'device-1', name: 'Desktop 1' };
const firstEnd = Date.UTC(2026, 10, 30, 9, 30);
const afternoon = Date.UTC(2026, 10, 30, 16);
const selection = { id: 'gmail', connection: 'a'.repeat(64), coveredUntil: null, enabledAt: firstEnd - 3600_000 };
const firstWindow = { ...selection, from: firstEnd - 48 * 3600_000, until: firstEnd };
const afternoonWindow = { ...selection, from: afternoon - 48 * 3600_000, until: afternoon };
let root: string;
let runActivityScan: typeof import('../../../src/main/features/connector_activity/scan').runActivityScan;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'orkas-activity-resume-'));
  vi.stubEnv('ORKAS_WORKSPACE_ROOT', root);
  vi.resetModules();
  ({ runActivityScan } = await import('../../../src/main/features/connector_activity/scan'));
});
afterEach(async () => { vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); });

function mail(count: number, end: number, start = 1) {
  return Array.from({ length: count }, (_, i) => {
    const n = start + i;
    return { messageId: `mail-${n}`, threadId: `thread-${n}`, internalDate: String(end - i - 1),
      labelIds: ['INBOX', 'UNREAD'], subject: `Request ${n}` };
  });
}

function response(messages: ReturnType<typeof mail>, nextPageToken?: string) {
  return { content: [{ type: 'text', text: JSON.stringify({ messages, nextPageToken }) }] };
}

function settle(source: ActivityRun['sources'][number], result: Awaited<ReturnType<typeof runActivityScan>>) {
  const run = { id: 'test-run', slot: source.until, expiresAt: source.until + 360_000, deviceId: device.id, sources: [source] };
  const state = { ...emptyActivityState(), enabled: true, device, sources: [source], active: run,
    history: [{ id: run.id, deviceName: device.name, status: 'running' as const, received: 0, startedAt: source.until, finishedAt: null }] };
  return finishActivityRun(state, device.id, run.id, source.until + 1, [result]);
}

function setup(projectSummaries: ProjectSummary[] = []) {
  const modeled: string[] = [];
  const onError = vi.fn();
  const read = vi.fn<(args: Record<string, unknown>) => Promise<unknown>>();
  const tick = (source: ActivityRun['sources'][number],
    failingId?: string, deviceId = device.id) => runActivityScan(uid, deviceId, source, {
    canSave: () => true, onError,
    collect: (window, pager) => readUnreadGmail(window.from, window.until, read, pager),
    modelInput: async () => ['en', projectSummaries, 24_000],
    async digest(batch, projects, _rounds, use) {
      use();
      if (batch.items.some(item => item.id === failingId)) throw new Error('model timeout');
      modeled.push(...batch.items.map(item => item.id));
      const approval = batch.items.find(item => item.id === 'mail-61');
      return digestCards(JSON.stringify({ cards: approval ? [{ sourceIds: [approval.id], projectId: null, group: 'attention',
        title: 'Approval required', reason: 'A decision is required', summary: 'Approve the release',
        action: { kind: 'review', text: 'Approve or reject the release', dueDate: null } }] : [] }), source, batch.items, projects);
    },
  });
  return { modeled, onError, read, tick };
}

function sharePointScan() {
  const graph = { id: 'sharepoint', origin: 'catalog', tools_cache: [
    { name: 'read_library_changes', input_schema: { properties: { driveId: {}, cursor: {}, latest: {} } },
      annotations: { readOnlyHint: true } },
    { name: 'read_list_changes', input_schema: { properties: { siteId: {}, listId: {}, cursor: {}, latest: {} } },
      annotations: { readOnlyHint: true } },
  ] } as unknown as ConnectorInstance;
  const received: { id?: string; at: number }[] = [];
  const read = vi.fn<(tool: string, args: Record<string, unknown>) => Promise<unknown>>();
  const onError = vi.fn();
  const tick = (source: ActivityRun['sources'][number], owner = device.id, digestAvailable = true, retryReads = true) => {
    const poller = activityPoller(graph, 'sharepoint', undefined, source.resourceScope)!;
    return runActivityScan(uid, owner, source, { canSave: () => true, onError, retryReads,
      collect: (bounds, pager, wrapRead) => poller(bounds, wrapRead(read), pager),
      modelInput: async () => ['en', [], 24_000],
      digest: async batch => {
        if (!digestAvailable) throw new Error('fixture_digest_unavailable');
        received.push(...batch.items.map(row => ({ id: row.referenceId, at: row.at })));
        return [];
      } });
  };
  return { read, received, tick, onError };
}

const graphReply = (value: unknown[], link: string, next = false) => ({ structuredContent: {
  value, [next ? '@odata.nextLink' : '@odata.deltaLink']: link,
} });

const driveDelta = 'https://graph.microsoft.com/v1.0/drives/drive-a/root/delta';
const sharePointSource = { ...firstWindow, id: 'sharepoint', coveredUntil: firstWindow.from, resourceScope: 'drive:drive-a' };
const graphFailure = (errorCode: string, httpStatus?: number, retryAfterMs?: number) => ({
  isError: true, _meta: { orkas: { errorCode, httpStatus, retryAfterMs } },
  content: [{ type: 'text', text: 'Fixture error body' }],
});

it('recovers a SharePoint read once and resumes from the last saved page when the next read fails', async () => {
  const { read, tick, onError } = sharePointScan();
  const next = `${driveDelta}?$skiptoken=next`;
  const busy = graphFailure('E_TOOL_CALL_UPSTREAM', 503);
  read.mockResolvedValueOnce(busy).mockResolvedValueOnce(graphReply([], next, true)).mockResolvedValueOnce(busy);
  expect(await tick(sharePointSource)).toMatchObject({ complete: false, madeProgress: true });
  expect(read.mock.calls.map(([, args]) => args.cursor)).toEqual([undefined, undefined, next]);
  expect(onError).toHaveBeenCalledOnce();

  read.mockClear().mockResolvedValueOnce(graphReply([], `${driveDelta}?token=settled`));
  expect(await tick(sharePointSource)).toMatchObject({ complete: true });
  expect(read.mock.calls.map(([, args]) => args.cursor)).toEqual([next]);
});

it('honors SharePoint Retry-After across checks and restarts, then resumes the retained cursor', async () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(firstEnd);
  try {
    const { read, tick, onError } = sharePointScan();
    const pages = ['1', '2', '3'].map(token => `${driveDelta}?$skiptoken=${token}`);
    for (const page of pages) read.mockResolvedValueOnce(graphReply([], page, true));
    await tick(sharePointSource);
    read.mockClear().mockResolvedValueOnce(graphFailure('E_TOOL_CALL_RATE_LIMIT', 429, 60_000));
    expect(await tick(sharePointSource)).toMatchObject({ complete: false, madeProgress: false });
    expect(read.mock.calls.map(([, args]) => args.cursor)).toEqual([pages.at(-1)]);

    vi.resetModules();
    ({ runActivityScan } = await import('../../../src/main/features/connector_activity/scan'));
    onError.mockClear();
    read.mockClear();
    clock.mockReturnValue(firstEnd + 59_999);
    expect(await tick({ ...sharePointSource, automatic: true })).toMatchObject({ complete: false, madeProgress: false });
    expect(read).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledExactlyOnceWith('activity_collect', 'rate_limit');

    clock.mockReturnValue(firstEnd + 60_000);
    read.mockResolvedValueOnce(graphReply([], `${driveDelta}?token=settled`));
    expect(await tick(sharePointSource)).toMatchObject({ complete: true });
    expect(read.mock.calls.map(([, args]) => args.cursor)).toEqual([pages.at(-1)]);
  } finally { clock.mockRestore(); }
});

it.each([
  ['unknown upstream response', graphFailure('E_TOOL_CALL_UPSTREAM'), true],
  ['credit-metered source', graphFailure('E_TOOL_CALL_UPSTREAM', 503), false],
  ['authorization failure', graphFailure('E_TOOL_CALL_AUTH', 403), true],
] as const)('does not send an extra activity request on %s', async (_label, failure, retryReads) => {
  const { read, tick } = sharePointScan();
  read.mockResolvedValue(failure);
  expect(await tick(sharePointSource, device.id, true, retryReads)).toMatchObject({ complete: false });
  expect(read).toHaveBeenCalledOnce();
});

it('establishes a SharePoint baseline, resumes the exact saved page and promotes the delta only after settlement', async () => {
  const { read, received, tick } = sharePointScan();
  const first = { ...firstWindow, id: 'sharepoint', resourceScope: 'drive:drive-a' };
  const delta = 'https://graph.microsoft.com/v1.0/drives/drive-a/root/delta';
  const initial = `${delta}?token=initial`;
  const terminal = `${delta}?token=checkpoint`;
  const [page1, page2, page3] = [1, 2, 3].map(page => `${delta}?$skiptoken=${page}`);
  const file = { id: '42', file: {}, name: 'Budget.xlsx', eTag: 'v2', lastModifiedDateTime: new Date(afternoon + 2000).toISOString() };
  read.mockResolvedValueOnce(graphReply([], initial));
  expect((await tick(first)).complete).toBe(true);
  expect(read.mock.calls[0]).toEqual(['read_library_changes', { driveId: 'drive-a', latest: true }]);

  const second = { ...first, coveredUntil: firstEnd, from: firstEnd, until: afternoon };
  read.mockResolvedValueOnce(graphReply([file], page1, true))
    .mockResolvedValueOnce(graphReply([{ ...file }, { id: 'folder', folder: {} }], page2, true))
    .mockResolvedValueOnce(graphReply([{ id: 'removed', deleted: {} }], page3, true));
  expect((await tick(second)).complete).toBe(false);
  expect(read.mock.calls.slice(1).map(([, args]) => args.cursor)).toEqual([initial, page1, page2]);
  expect(received).toEqual([{ id: '42', at: afternoon + 2000 }]);
  read.mockResolvedValueOnce(graphReply([], terminal));
  const finished = await tick(second);
  expect(finished.complete).toBe(true);
  expect(read.mock.calls[4][1].cursor).toBe(page3);
  const stillUnsettled = await tick({ ...second, until: afternoon + 60_000 });
  expect(stillUnsettled.coveredUntil).toBe(afternoon);
  expect(read).toHaveBeenCalledTimes(5);
  read.mockResolvedValueOnce(graphReply([], `${delta}?token=new`));
  await tick({ ...second, coveredUntil: afternoon, from: afternoon, until: afternoon + 120_000 });
  expect(read.mock.calls[5][1].cursor).toBe(terminal);
});

it('recovers an expired SharePoint list cursor and never reuses it after a scope or device change', async () => {
  const { read, received, tick } = sharePointScan();
  const first = { ...firstWindow, id: 'sharepoint', resourceScope: 'list:site-a/list-a' };
  const endpoint = 'https://graph.microsoft.com/v1.0/sites/site-a/lists/list-a/items/delta';
  const expired = `${endpoint}?token=expired`;
  read.mockResolvedValueOnce(graphReply([], expired));
  await tick(first);

  const second = { ...first, coveredUntil: firstEnd, from: firstEnd, until: afternoon };
  read.mockResolvedValueOnce({ isError: true, content: [{ type: 'text', text: 'sharepoint_delta_cursor_expired' }] })
    .mockResolvedValueOnce(graphReply([
      { id: 'old', lastModifiedDateTime: new Date(firstEnd - 1).toISOString() },
      { id: 'updated', lastModifiedDateTime: new Date(firstEnd + 1).toISOString() },
    ], `${endpoint}?token=recovered`));
  expect((await tick(second, device.id, false)).complete).toBe(false);
  expect(read.mock.calls.slice(1)).toEqual([
    ['read_list_changes', { siteId: 'site-a', listId: 'list-a', cursor: expired }],
    ['read_list_changes', { siteId: 'site-a', listId: 'list-a' }],
  ]);
  expect((await tick(second)).complete).toBe(true);
  expect(received).toEqual([{ id: 'updated', at: firstEnd + 1 }]);
  expect(read).toHaveBeenCalledTimes(3);

  read.mockResolvedValueOnce(graphReply([], `${endpoint}?token=takeover`));
  await tick({ ...second, coveredUntil: afternoon, from: afternoon, until: afternoon + 60_000 }, 'device-2');
  expect(read.mock.calls[3]).toEqual(['read_list_changes', { siteId: 'site-a', listId: 'list-a' }]);
  read.mockResolvedValueOnce(graphReply([], `${endpoint.replace('list-a', 'list-b')}?token=baseline`));
  await tick({ ...first, resourceScope: 'list:site-a/list-b', enabledAt: afternoon, until: afternoon + 120_000 }, 'device-2');
  expect(read.mock.calls[4]).toEqual(['read_list_changes', { siteId: 'site-a', listId: 'list-b', latest: true }]);
});

it('preserves source links across a saved scan and digest retry', async () => {
  const source = { ...firstWindow, id: 'github' };
  const url = 'https://github.com/example/project/pull/42';
  const item = { id: 'pr-42', threadId: 'pr-42', at: firstEnd - 1000, urls: [url],
    subject: 'Review the PR', sender: 'example/project', preview: 'Review requested' };
  const fetchPage = vi.fn(async () => ({ items: [item], next: null }));
  const options = {
    canSave: () => true,
    onError: vi.fn(),
    collect: async (_window, pager) => pager.collect('reviews', fetchPage),
    modelInput: async (): Promise<[string, ProjectSummary[], number]> => ['en', [], 24000],
  } satisfies Omit<Parameters<typeof runActivityScan>[3], 'digest'>;
  await runActivityScan(uid, device.id, source, {
    ...options, digest: async () => { throw new Error('Fixture digest unavailable'); },
  });
  const resumed = await runActivityScan(uid, device.id, source, {
    ...options, digest: async (batch, projects) => digestCards(JSON.stringify({ cards: [{
      sourceIds: [item.id], projectId: null, group: 'attention', title: item.subject, summary: item.preview, reason: 'New review',
      action: { kind: 'review', text: 'Review the PR', dueDate: null },
    }] }), source, batch.items, projects),
  });
  expect(resumed).toMatchObject({ complete: true, cards: [{ urls: [url] }] });
  expect(fetchPage).toHaveBeenCalledTimes(1);
});

it('keeps all digested cards when the source resumes after reaching its page budget', async () => {
  const messages = mail(61, firstEnd);
  const tick = (source: ActivityRun['sources'][number]) => runActivityScan(uid, device.id, source, {
    canSave: () => true,
    onError: () => { throw new Error('unexpected interrupted scan'); },
    collect: (window, pager) => readUnreadGmail(window.from, window.until, async args => {
      const page = Number(args.page_token ?? '1');
      return response(messages.slice((page - 1) * 20, page * 20), page < 4 ? String(page + 1) : undefined);
    }, pager),
    modelInput: async () => ['en', [], 24_000],
    async digest(batch, projects, _rounds, use) {
      use();
      return digestCards(JSON.stringify({ cards: batch.items.map(item => ({ sourceIds: [item.id], projectId: null,
        group: 'attention', title: item.subject, reason: 'Review needed', summary: 'Awaiting approval',
        action: { kind: 'review', text: 'Review the request', dueDate: null } })) }), source, batch.items, projects);
    },
  });
  const first = await tick(firstWindow);
  expect(first).toMatchObject({ complete: false, count: 60 });
  vi.resetModules();
  ({ runActivityScan } = await import('../../../src/main/features/connector_activity/scan'));
  const resumed = await tick(afternoonWindow);
  expect(resumed).toMatchObject({ complete: true, coveredUntil: firstEnd });
  expect(resumed.cards?.map(card => card.messageIds[0]).sort()).toEqual(messages.map(row => row.messageId).sort());
  const store = await import('../../../src/main/features/connector_activity/cards');
  expect(await store.saveActivityCards(uid, resumed.cards!, () => false)).toBe(false);
  expect((await tick(afternoonWindow)).cards).toHaveLength(61);
  expect(await store.saveActivityCards(uid, resumed.cards!, () => true)).toBe(true);
  await resumed.acknowledgeCards?.();
  expect(await tick(afternoonWindow)).toMatchObject({ complete: true, count: 0, cards: [] });
  expect((await store.readActivityCardFiles(uid)).map(card => card.messageIds[0]).sort())
    .toEqual(messages.map(row => row.messageId).sort());
});

it('retains unfinished batches when a source reaches its token backstop and resumes without repeating completed work', async () => {
  const messages = mail(25, firstEnd);
  const collected = vi.fn(async (args: Record<string, unknown>) => {
    const page = Number(args.page_token ?? '1');
    return response(messages.slice((page - 1) * 20, page * 20), page === 1 ? '2' : undefined);
  });
  const onError = vi.fn();
  const digested: string[] = [];
  let batches = 0;
  const tick = (source: ActivityRun['sources'][number], exhausted: boolean) => runActivityScan(uid, device.id, source, {
    canSave: () => true, onError,
    collect: (window, pager) => readUnreadGmail(window.from, window.until, collected, pager),
    modelInput: async () => ['en', [], 24_000],
    async digest(batch, projects, _rounds, use) {
      use();
      if (exhausted && batches++ > 0) throw Object.assign(new Error('Task token limit reached'), { code: 'TASK_TOKEN_LIMIT_REACHED' });
      digested.push(...batch.items.map(row => row.referenceId ?? row.id));
      return digestCards(JSON.stringify({ cards: [] }), source, batch.items, projects);
    },
  });
  const first = await tick(firstWindow, true);
  expect(first).toMatchObject({ complete: false, count: 12 });
  expect(onError).not.toHaveBeenCalled();
  expect(settle(firstWindow, first).sources[0].coveredUntil).toBeNull();
  const next = await tick(afternoonWindow, false);
  expect(next).toMatchObject({ complete: true, count: 13, coveredUntil: firstEnd });
  expect(digested.sort()).toEqual(messages.map(row => row.messageId).sort());
  expect(collected).toHaveBeenCalledTimes(2);
});

it('recovers the 61st mail from disk before advancing, then reads the next window at the exact boundary', async () => {
  const calls = setup();
  const first = mail(61, firstEnd);
  calls.read.mockImplementation(async args => {
    const page = Number(args.page_token ?? '1');
    return response(first.slice((page - 1) * 20, page * 20), page < 4 ? String(page + 1) : undefined);
  });
  const partial = await calls.tick(firstWindow);
  expect(partial).toMatchObject({ complete: false, count: 60 });
  const waiting = settle(firstWindow, partial);
  expect(waiting.sources[0].coveredUntil).toBeNull();
  expect(waiting.history[0]).toMatchObject({ status: 'completed', coverageIncomplete: true });
  expect(calls.read.mock.calls.map(([args]) => args.page_token)).toEqual([undefined, '2', '3']);

  vi.resetModules();
  ({ runActivityScan } = await import('../../../src/main/features/connector_activity/scan'));
  const resumed = await calls.tick(afternoonWindow);
  expect(calls.read.mock.calls[3][0]).toMatchObject({ page_token: '4', query: calls.read.mock.calls[0][0].query });
  expect(calls.modeled).toEqual(first.map(item => item.messageId));
  expect(resumed.cards?.map(card => card.title)).toEqual(['Approval required']);
  expect(settle(afternoonWindow, resumed).sources[0].coveredUntil).toBe(firstEnd);

  const following = { ...afternoonWindow, from: firstEnd, coveredUntil: firstEnd };
  calls.read.mockResolvedValue(response([...mail(1, firstEnd + 1, 62), first[0]]));
  expect(await calls.tick(following)).toMatchObject({ complete: true, coveredUntil: afternoon, count: 1 });
  expect(calls.modeled.at(-1)).toBe('mail-62');
});

it('replays an expired cursor and reuses saved batches after a model timeout', async () => {
  const calls = setup();
  const first = mail(61, firstEnd);
  let rejectSavedCursor = false;
  calls.read.mockImplementation(async args => {
    const page = Number(args.page_token ?? '1');
    if (rejectSavedCursor && page === 4) {
      rejectSavedCursor = false;
      throw new Error('provider cursor has expired');
    }
    return response(first.slice((page - 1) * 20, page * 20), page < 4 ? String(page + 1) : undefined);
  });
  const partial = await calls.tick(firstWindow, 'mail-25');
  expect(partial).toMatchObject({ complete: false, count: 24 });
  expect(calls.onError).toHaveBeenCalledExactlyOnceWith('activity_digest', 'digest');
  rejectSavedCursor = true;
  expect(await calls.tick(afternoonWindow)).toMatchObject({ complete: false, count: 36 });
  expect(calls.onError.mock.calls).toEqual([['activity_digest', 'digest'], ['activity_collect', 'unknown']]);
  expect(await calls.tick(afternoonWindow)).toMatchObject({ complete: false, count: 0 });
  expect(await calls.tick(afternoonWindow)).toMatchObject({ complete: true, count: 1, coveredUntil: firstEnd });
  expect(calls.modeled).toEqual(first.map(item => item.messageId));
});

it('keeps its checkpoint when the adapter cannot verify further pages', async () => {
  const result = await runActivityScan(uid, device.id, firstWindow, {
    canSave: () => true, onError: () => {},
    collect: async (_window, pager) => pager.collect('provider', async () => ({ items: [], next: null, unverified: true })),
    modelInput: async () => { throw new Error('empty page must not invoke the model'); },
    digest: async () => { throw new Error('no messages'); },
  });
  expect(result).toMatchObject({ complete: false, count: 0 });
  expect(settle(firstWindow, result).sources[0].coveredUntil).toBeNull();
});

it.each([false, true])('finishes a legacy window beyond 16,384 receipts after restart (expired cursor: %s)', async expired => {
  const { userActivityScanFile } = await import('../../../src/main/paths');
  const source = { ...firstWindow, id: 'github' };
  const file = userActivityScanFile(uid, source.id);
  const event = (id: string) => ({ id, threadId: id, at: firstEnd - 1000, subject: id, sender: '', preview: '' });
  const previous = event('already-processed');
  const digestOf = (id: string, at: number) => createHash('sha256').update(JSON.stringify([id, at])).digest('base64url');
  const digested = Array.from({ length: 16_382 }, (_, index) => digestOf(`old-${index}`, previous.at));
  digested.push(digestOf(previous.id, previous.at));
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify({ version: 1, deviceId: device.id, connection: source.connection,
    enabledAt: source.enabledAt, automatic: false, base: null, from: source.from, until: source.until,
    collected: false, part: { from: source.from, until: source.until, resets: 0 }, laterEnds: [],
    streams: { notifications: { cursor: 'remaining', index: 1, tokens: [], done: false } }, pending: [], digested, cards: [],
  }));
  const observed: string[] = [];
  const onError = vi.fn();
  const read = vi.fn(async (cursor: string | null) => {
    if (expired && cursor === 'remaining') throw new DOMException('fixture cursor expired', 'TimeoutError');
    return { items: [previous, event('new-a'), event('new-b')], next: null };
  });
  const tick = () => runActivityScan(uid, device.id, { ...source, until: afternoon }, {
    canSave: () => true, onError, collect: (_window, pager) => pager.collect('notifications', read),
    modelInput: async () => ['en', [], 24_000],
    async digest(batch, _projects, _rounds, consume) {
      consume();
      observed.push(...batch.items.map(item => item.id));
      return [];
    },
  });

  if (expired) {
    const interrupted = await tick();
    expect(interrupted.complete).toBe(false);
    expect(observed).toEqual([]);
    expect(settle(source, interrupted).sources[0].coveredUntil).toBeNull();
    expect(onError).toHaveBeenCalledExactlyOnceWith('activity_collect', 'timeout');
    vi.resetModules();
    ({ runActivityScan } = await import('../../../src/main/features/connector_activity/scan'));
  }
  expect(await tick()).toMatchObject({ complete: true, count: 2, coveredUntil: firstEnd });
  expect(read.mock.calls.map(([cursor]) => cursor)).toEqual(expired ? ['remaining', null] : ['remaining']);
  expect(observed).toEqual(['new-a', 'new-b']);

  vi.resetModules();
  ({ runActivityScan } = await import('../../../src/main/features/connector_activity/scan'));
  expect(await tick()).toMatchObject({ complete: true, count: 0, coveredUntil: firstEnd });
  expect(read).toHaveBeenCalledTimes(expired ? 2 : 1);
  expect(observed).toEqual(['new-a', 'new-b']);

  const { withActivityScanStore } = await import('../../../src/main/features/connector_activity/scan-store');
  const oldReceipt = digestOf('new-a', previous.at);
  expect(await withActivityScanStore(uid, source.id, store => store.hasReceipt(oldReceipt))).toBe(true);
  const next = await runActivityScan(uid, device.id, { ...source, from: firstEnd, until: afternoon, coveredUntil: firstEnd }, {
    canSave: () => true, onError, collect: (window, pager) => pager.collect('notifications', async () => {
      expect(window).toEqual({ from: firstEnd, until: afternoon });
      return { items: [{ ...event('new-a'), at: firstEnd }], next: null };
    }), modelInput: async () => ['en', [], 24_000], digest: async () => [],
  });
  expect(next).toMatchObject({ complete: true, count: 1, coveredUntil: afternoon });
  expect(await withActivityScanStore(uid, source.id, store => store.hasReceipt(oldReceipt))).toBe(false);
});

it('retries a durable candidate if saving its deduplication receipt fails, before advancing coverage', async () => {
  const { userActivityScanStoreFile } = await import('../../../src/main/paths');
  const { withActivityScanStore } = await import('../../../src/main/features/connector_activity/scan-store');
  await withActivityScanStore(uid, firstWindow.id, () => {});
  const fixture = new Database(userActivityScanStoreFile(uid, firstWindow.id));
  try {
    // Reject receipt insertion after the transaction writes its checkpoint.
    fixture.exec("CREATE TRIGGER fixture_receipt_failure BEFORE INSERT ON receipt BEGIN SELECT RAISE(ABORT, 'fixture storage fault'); END;");
    const calls = setup();
    calls.read.mockResolvedValueOnce(response(mail(1, firstEnd, 61)));
    const failed = await calls.tick(firstWindow);
    expect(failed).toMatchObject({ complete: false, count: 0, cards: [] });
    expect(settle(firstWindow, failed).sources[0].coveredUntil).toBeNull();
    expect(calls.onError).toHaveBeenCalledExactlyOnceWith('activity_digest', 'digest');

    fixture.exec('DROP TRIGGER fixture_receipt_failure;');
    vi.resetModules();
    ({ runActivityScan } = await import('../../../src/main/features/connector_activity/scan'));
    const retried = await calls.tick(afternoonWindow);
    expect(retried).toMatchObject({ complete: true, count: 1, coveredUntil: firstEnd,
      cards: [{ title: 'Approval required', messageIds: ['mail-61'] }] });
    expect(calls.read).toHaveBeenCalledTimes(1);
  } finally {
    fixture.close();
  }
});

it('resumes an unfinished Google Tasks list before committing the original coverage window', async () => {
  const lists = 'GOOGLETASKS_LIST_TASK_LISTS';
  const tasks = 'GOOGLETASKS_LIST_TASKS';
  const tool = (name: string, keys: string[]) => ({ name, annotations: { readOnlyHint: true },
    input_schema: { type: 'object', properties: Object.fromEntries(keys.map(key => [key, {}])) } });
  const poll = activityPoller({ id: 'google-tasks', tools_cache: [tool(lists, ['max_results', 'page_token']),
    tool(tasks, ['tasklist_id', 'max_results', 'page_token', 'updated_min', 'show_assigned', 'show_completed'])] } as ConnectorInstance);
  expect(poll).toBeTypeOf('function');
  const source = { ...firstWindow, id: 'google-tasks' };
  const seen: string[] = [];
  const queried: unknown[] = [];
  const tick = (run: typeof source) => runActivityScan(uid, device.id, run, {
    canSave: () => true, onError: () => {},
    collect: (window, pager) => poll!(window, async (name, input) => {
      queried.push(input.page_token);
      const page = Number(input.page_token ?? 1);
      const payload = name === lists ? { items: [{ id: 'launch-list' }] }
        : { tasks: [{ id: `task-${page}`, status: 'needsAction', title: `Review ${page}`,
          assignmentInfo: { surfaceType: 'SPACE' }, updated: new Date(firstEnd - 10).toISOString() }],
          ...(page < 4 ? { nextPageToken: String(page + 1) } : {}) };
      return { structuredContent: { data: payload } };
    }, pager),
    modelInput: async () => ['en', [], 24_000],
    async digest(batch, _projects, _rounds, consume) {
      consume();
      seen.push(...batch.items.map(item => item.referenceId ?? 'missing'));
      return [];
    },
  });
  const first = await tick(source);
  expect(first).toMatchObject({ complete: false, count: 3 });
  expect(settle(source, first).sources[0].coveredUntil).toBeNull();
  vi.resetModules();
  ({ runActivityScan } = await import('../../../src/main/features/connector_activity/scan'));
  const resumed = await tick({ ...source, until: afternoon });
  expect(resumed).toMatchObject({ complete: true, count: 1, coveredUntil: firstEnd });
  expect(seen).toEqual(['launch-list:task-1', 'launch-list:task-2', 'launch-list:task-3', 'launch-list:task-4']);
  expect(queried).toEqual([undefined, undefined, '2', '3', undefined, '4']);
});

function workspaceScan(id: 'asana' | 'clickup', tools: Record<string, string[]>) {
  const instance = { id, tools_cache: Object.entries(tools).map(([name, keys]) => ({ name,
    annotations: { readOnlyHint: true }, input_schema: { properties: Object.fromEntries(keys.map(key => [key, {}])) },
  })) } as ConnectorInstance;
  const source = { ...firstWindow, id };
  const poll = activityPoller(instance)!;
  const read = vi.fn<(name: string, input: Record<string, unknown>) => Promise<unknown>>();
  const onError = vi.fn();
  const seen: string[] = [];
  const tick = (run = source) => runActivityScan(uid, device.id, run, {
    canSave: () => true, onError, retryReads: true, collect: (window, pager, wrapRead) => poll(window, wrapRead(read), pager),
    modelInput: async () => ['en', [], 24_000],
    async digest(batch, _projects, _rounds, consume) {
      consume();
      seen.push(...batch.items.map(item => item.id));
      return [];
    },
  });
  return { source, read, seen, onError, tick };
}

const asanaWorkspaces = 'ASANA_GET_MULTIPLE_WORKSPACES';
const asanaTasks = 'ASANA_GET_MULTIPLE_TASKS';
const asanaTaskFields = ['workspace', 'assignee', 'completed_since', 'modified_since', 'opt_fields', 'limit', 'offset'];
const clickUpIdentity = 'CLICKUP_GET_AUTHORIZED_USER';
const clickUpWorkspaces = 'CLICKUP_GET_AUTHORIZED_TEAMS_WORKSPACES';
const clickUpTasks = 'CLICKUP_GET_FILTERED_TEAM_TASKS';
const clickUpTools = { [clickUpIdentity]: [], [clickUpWorkspaces]: [],
  [clickUpTasks]: ['team_id', 'assignees', 'date_updated_gt', 'date_updated_lt', 'include_closed', 'order_by', 'reverse', 'page'] };

it('retries a failed Asana task request without replaying the workspace request', async () => {
  const { read, seen, onError, tick } = workspaceScan('asana', {
    [asanaWorkspaces]: ['limit', 'offset'], [asanaTasks]: asanaTaskFields,
  });
  read.mockResolvedValueOnce({ structuredContent: { data: [{ gid: '1' }], next_page: null } })
    .mockRejectedValueOnce(Object.assign(new Error('Fixture transport failure'), { code: 503, orkasErrorCode: 'E_TOOL_CALL_UPSTREAM' }))
    .mockResolvedValueOnce({ structuredContent: { next_page: null, data: [{ gid: 'task-1', name: 'Review the workspace',
      completed: false, modified_at: new Date(firstEnd - 1).toISOString() }] } });

  expect(await tick()).toMatchObject({ complete: true, count: 1 });
  expect(seen).toEqual(['task-1']);
  expect(read.mock.calls.map(([name]) => name)).toEqual([asanaWorkspaces, asanaTasks, asanaTasks]);
  expect(read.mock.calls[1]).toEqual(read.mock.calls[2]);
  expect(onError).not.toHaveBeenCalled();
});

it.each([false, true])('resumes Asana workspace pagination after restart (saved offset expired: %s)', async (expired) => {
  const { source, read, seen, onError, tick } = workspaceScan('asana', {
    [asanaWorkspaces]: ['limit', 'offset'], [asanaTasks]: asanaTaskFields,
  });
  const workspaceOffsets: unknown[] = [];
  const taskWorkspaces: unknown[] = [];
  let rejectSavedOffset = expired;
  read.mockImplementation(async (name, args) => {
    if (name === asanaWorkspaces) {
      expect(args.limit).toBe(3);
      workspaceOffsets.push(args.offset);
      if (args.offset === 'workspaces-next' && rejectSavedOffset) {
        rejectSavedOffset = false;
        throw new Error('fixture workspace offset expired');
      }
      return { structuredContent: args.offset === 'workspaces-next'
        ? { data: [{ gid: '4' }], next_page: null }
        : { data: ['1', '2', '3'].map(gid => ({ gid })), next_page: { offset: 'workspaces-next' } } };
    }
    expect(name).toBe(asanaTasks);
    taskWorkspaces.push(args.workspace);
    return { structuredContent: { next_page: null, data: args.workspace === '4' ? [{ gid: 'fourth-task',
      name: 'Review the fourth workspace', completed: false, modified_at: new Date(firstEnd - 1).toISOString() }] : [] } };
  });

  const first = await tick();
  expect(settle(source, first).sources[0].coveredUntil).toBeNull();
  expect(taskWorkspaces).toEqual(['1', '2', '3']);
  expect(seen).toEqual([]);

  vi.resetModules();
  ({ runActivityScan } = await import('../../../src/main/features/connector_activity/scan'));
  const later = { ...source, until: afternoon };
  if (expired) {
    const interrupted = await tick(later);
    expect(settle(later, interrupted).sources[0].coveredUntil).toBeNull();
    expect(taskWorkspaces).toEqual(['1', '2', '3']);
  }
  const resumed = await tick(later);
  expect(seen).toEqual(['fourth-task']);
  expect(settle(later, resumed).sources[0].coveredUntil).toBe(firstEnd);
  expect(workspaceOffsets).toEqual(expired ? [undefined, 'workspaces-next', undefined, 'workspaces-next']
    : [undefined, 'workspaces-next']);
  expect(taskWorkspaces).toEqual(['1', '2', '3', '4']);
  expect(onError.mock.calls).toEqual(expired ? [['activity_collect', 'unknown']] : []);
});

it('keeps retrieved Asana tasks and reports incomplete coverage when a legacy tool cannot follow a workspace page', async () => {
  const { source, read, seen, onError, tick } = workspaceScan('asana', {
    [asanaWorkspaces]: ['limit'], [asanaTasks]: asanaTaskFields,
  });
  read.mockImplementation(async name => ({ structuredContent: name === asanaWorkspaces
    ? { data: [{ gid: '1' }], next_page: { offset: 'unsupported' } }
    : { data: [{ gid: 'visible-task', name: 'First workspace task', completed: false,
      modified_at: new Date(firstEnd - 1).toISOString() }], next_page: null } }));

  const result = await tick();
  expect(seen).toEqual(['visible-task']);
  expect(settle(source, result).sources[0].coveredUntil).toBeNull();
  expect(onError).toHaveBeenCalledExactlyOnceWith('activity_collect', 'unknown');
  expect(read.mock.calls.filter(([name]) => name === asanaWorkspaces)).toEqual([[asanaWorkspaces, { limit: 3 }]]);
});

it('keeps scanning ClickUp workspaces after restart, reordered membership and a temporary workspace failure', async () => {
  const { source, read, seen, onError, tick } = workspaceScan('clickup', clickUpTools);
  let workspaceIds = ['1', '2', '3', '4'];
  let firstWorkspaceAvailable = false;
  const taskWorkspaces: unknown[] = [];
  read.mockImplementation(async (name, args) => {
    if (name === clickUpIdentity) return { structuredContent: { user: { id: 7 } } };
    if (name === clickUpWorkspaces) return { structuredContent: { teams: workspaceIds.map(id => ({ id })) } };
    expect(name).toBe(clickUpTasks);
    taskWorkspaces.push(args.team_id);
    if (args.team_id === '1' && !firstWorkspaceAvailable) throw new DOMException('fixture timed out', 'TimeoutError');
    return { structuredContent: { last_page: true, tasks: [{ id: `task-${args.team_id}`, name: 'Review assigned task',
      assignees: [{ id: 7 }], date_updated: String(firstEnd - 1), status: { type: 'open' } }] } };
  });

  const first = await tick();
  expect(settle(source, first).sources[0].coveredUntil).toBeNull();
  expect(seen.slice().sort()).toEqual(['task-2', 'task-3']);
  expect(taskWorkspaces.splice(0)).toHaveLength(3);

  vi.resetModules();
  ({ runActivityScan } = await import('../../../src/main/features/connector_activity/scan'));
  workspaceIds = ['2', '1', '3', '4'];
  const later = { ...source, until: afternoon };
  const partial = await tick(later);
  expect(seen.slice().sort()).toEqual(['task-2', 'task-3', 'task-4']);
  expect(settle(later, partial).sources[0].coveredUntil).toBeNull();
  expect(taskWorkspaces.splice(0).sort()).toEqual(['1', '4']);

  firstWorkspaceAvailable = true;
  const resumed = await tick(later);
  expect(settle(later, resumed).sources[0].coveredUntil).toBe(firstEnd);
  expect(seen.slice().sort()).toEqual(['task-1', 'task-2', 'task-3', 'task-4']);
  expect(taskWorkspaces).toEqual(['1']);
  expect(onError.mock.calls).toEqual([['activity_collect', 'timeout'], ['activity_collect', 'timeout']]);
});

it('covers a ClickUp workspace inventory larger than a task page without increasing the per-check budget', async () => {
  const { tick, read, seen, onError } = workspaceScan('clickup', clickUpTools);
  const teams = Array.from({ length: 21 }, (_, index) => ({ id: `workspace-${index + 1}` }));
  read.mockImplementation(async (name, args) => {
    if (name === clickUpIdentity) return { structuredContent: { user: { id: 7 } } };
    if (name === clickUpWorkspaces) return { structuredContent: { teams } };
    expect(name).toBe(clickUpTasks);
    return { structuredContent: { last_page: true, tasks: [{ id: `task-${args.team_id}`, name: 'Assigned work',
      assignees: [{ id: 7 }], date_updated: String(firstEnd - 1), status: { type: 'open' } }] } };
  });
  for (let round = 1; round <= 7; round++) {
    read.mockClear();
    expect((await tick()).complete).toBe(round === 7);
    expect(read.mock.calls.filter(([name]) => name === clickUpTasks)).toHaveLength(3);
  }
  expect(seen.sort()).toEqual(teams.map(({ id }) => `task-${id}`).sort());
  expect(onError).not.toHaveBeenCalled();
});

it('resumes PayPal dispute pagination without advancing an incomplete check', async () => {
  const poll = activityPoller({ id: 'paypal', enabled_subtools: null, tools_cache: [{ name: 'list_disputes', description: '',
    annotations: { readOnlyHint: true }, input_schema: { type: 'object', properties: {
      dispute_state: { type: 'string' }, page_size: { type: 'number' }, page: { type: 'number' },
    } } }] } as ConnectorInstance);
  expect(poll).toBeTypeOf('function');
  const source = { ...firstWindow, id: 'paypal' };
  const pages: unknown[] = [];
  const seen: string[] = [];
  const tick = (run: typeof source) => runActivityScan(uid, device.id, run, {
    canSave: () => true, onError: () => {},
    collect: (window, pager) => poll!(window, async (_name, input) => {
      const page = Number(input.page);
      pages.push(page);
      return { structuredContent: { items: [{ dispute_id: `PP-D-${page}`, status: 'WAITING_FOR_SELLER_RESPONSE',
        update_time: new Date(firstEnd - 100).toISOString() }], links: page < 4 ? [{ rel: 'next' }] : [] } };
    }, pager),
    modelInput: async () => ['en', [], 24_000],
    async digest(batch, _projects, _rounds, consume) {
      consume();
      seen.push(...batch.items.map(item => item.id));
      return [];
    },
  });
  const first = await tick(source);
  expect(first).toMatchObject({ complete: false, count: 3 });
  expect(settle(source, first).sources[0].coveredUntil).toBeNull();
  vi.resetModules();
  ({ runActivityScan } = await import('../../../src/main/features/connector_activity/scan'));
  expect(await tick({ ...source, until: afternoon })).toMatchObject({ complete: true, count: 1, coveredUntil: firstEnd });
  expect(pages).toEqual([1, 2, 3, 4]);
  expect(seen).toEqual(['PP-D-1', 'PP-D-2', 'PP-D-3', 'PP-D-4']);
});

it('resumes a TikTok Shop page at the first unchecked seller decision after restarting', async () => {
  const poll = activityPoller({ id: 'tiktok-shop', enabled_subtools: null, connection_parameters: { shop_id: 'fixture-shop', region: 'row' },
    tools_cache: [{ name: 'execute_read', description: '', annotations: { readOnlyHint: true },
      input_schema: { type: 'object', properties: { action: { type: 'string' }, parameters: { type: 'object' } } } }] } as ConnectorInstance);
  expect(poll).toBeTypeOf('function');
  const source = { ...firstWindow, id: 'tiktok-shop' };
  const checks: string[] = [];
  const modeled: string[] = [];
  const records = Array.from({ length: 6 }, (_, i) => ({ return_id: String(i + 1), return_status: 'RETURN_OR_REFUND_REQUEST_PENDING',
    return_type: 'REFUND', update_time: Math.floor(firstEnd / 1000) - 10 }));
  const tick = (run: typeof source) => runActivityScan(uid, device.id, run, {
    canSave: () => true, onError: () => { throw new Error('Unexpected activity scan failure'); },
    collect: (window, pager) => poll!(window, async (_name, args) => {
      const { query, body } = args.parameters as { query: Record<string, unknown>; body?: Record<string, unknown> };
      if (String(args.action).endsWith('decision_eligibility')) {
        checks.push(String(query.return_or_cancel_id));
        return { structuredContent: { decisions: [{ decision: 'APPROVE_REFUND', eligible: true }] } };
      }
      expect(body?.update_time_lt).toBe(firstEnd / 1000);
      return { structuredContent: String(args.action).endsWith('returns_search') ? { return_orders: records } : { cancellations: [] } };
    }, pager),
    modelInput: async () => ['en', [], 24_000],
    async digest(batch, _projects, _rounds, consume) {
      consume();
      modeled.push(...batch.items.map(item => item.id));
      return [];
    },
  });
  expect(await tick(source)).toMatchObject({ complete: false, count: 5 });
  expect(checks).toEqual(['1', '2', '3', '4', '5']);
  vi.resetModules();
  ({ runActivityScan } = await import('../../../src/main/features/connector_activity/scan'));
  expect(await tick({ ...source, until: afternoon })).toMatchObject({ complete: true, count: 1, coveredUntil: firstEnd });
  expect(checks).toEqual(['1', '2', '3', '4', '5', '6']);
  expect(modeled).toEqual(records.map(row => `return:${row.return_id}`));
});

it('retains model overflow from a completed fetch and resumes without calling the provider again', async () => {
  const projects = Array.from({ length: 50 }, (_, i) => ({ id: `project-${i}`, name: 'N'.repeat(64), goal: 'G'.repeat(100), rules: 'R'.repeat(80) }));
  const calls = setup(projects);
  const messages = mail(60, firstEnd).map(row => ({ ...row, subject: 'S'.repeat(240), sender: 'U'.repeat(180), preview: 'P'.repeat(600) }));
  calls.read.mockImplementation(async args => {
    const page = Number(args.page_token ?? '1');
    return response(messages.slice((page - 1) * 20, page * 20), page < 3 ? String(page + 1) : undefined);
  });
  const partial = await calls.tick(firstWindow);
  expect(partial.complete).toBe(false);
  expect(partial.count).toBeGreaterThan(0);
  expect(partial.count).toBeLessThan(60);
  expect(calls.read).toHaveBeenCalledTimes(3);
  const resumed = await calls.tick(afternoonWindow);
  expect(resumed).toMatchObject({ complete: true, coveredUntil: firstEnd, count: 60 - partial.count });
  expect(calls.read).toHaveBeenCalledTimes(3);
  expect(calls.modeled).toEqual(messages.map(item => item.messageId));
});

it('finishes adjacent subranges when the Gmail continuation repeatedly expires between checks', async () => {
  const calls = setup();
  const middle = firstWindow.from + (firstEnd - firstWindow.from) / 2;
  const first = [...mail(29, firstEnd), ...mail(1, middle + 1, 30), ...mail(31, middle - 10_000, 31)];
  let expire = false;
  const queryWindow = new RegExp('after:(\\d+) before:(\\d+)');
  calls.read.mockImplementation(async args => {
    const [, lower, upper] = queryWindow.exec(String(args.query))!;
    const page = Number(args.page_token ?? '1');
    if (expire && page === 4) throw new Error('expired cursor');
    const items = first.filter(row => Number(row.internalDate) >= Number(lower) * 1000 && Number(row.internalDate) < Number(upper) * 1000);
    return response(items.slice((page - 1) * 20, page * 20), page * 20 < items.length ? String(page + 1) : undefined);
  });
  expect((await calls.tick(firstWindow)).complete).toBe(false);
  expire = true;
  for (let attempt = 0; attempt < 4; attempt++) expect((await calls.tick(afternoonWindow)).complete).toBe(false);
  const result = await calls.tick(afternoonWindow);
  expect(result).toMatchObject({ complete: true, coveredUntil: firstEnd });
  expect(result.cards?.map(card => card.title)).toEqual(['Approval required']);
  expect(calls.modeled).toEqual(first.map(item => item.messageId));
});

function chatCandidate(id: string, at: number): ActivityItem {
  return { id, at, threadId: id, subject: 'Direct message', sender: 'Colleague', preview: 'Can you review?' };
}

function feishuRetryFixture(id = 'feishu') {
  const source = { ...firstWindow, id, coveredUntil: firstWindow.from };
  const poll = activityPoller({ id, tools_cache: [
    { name: 'execute_read', input_schema: { properties: { action: {}, parameters: {} } } },
  ] } as ConnectorInstance)!;
  const fetchPage = vi.fn<(stream: string, cursor: string | null) => Promise<unknown>>();
  const signal = new AbortController();
  const onError = vi.fn();
  const seen: string[] = [];
  const run = (until = source.until) => runActivityScan(uid, device.id, { ...source, until }, {
    canSave: () => !signal.signal.aborted, signal: signal.signal, onError, retryReads: true,
    collect: (window, pager, wrapRead) => poll(window, wrapRead(async (_tool, args) => {
      const params = args.parameters as { is_at_me?: boolean; page_token?: string };
      return fetchPage(params.is_at_me ? 'mentions' : 'direct', params.page_token ?? null);
    }), pager),
    modelInput: async () => ['en', [], 24_000],
    async digest(batch) {
      seen.push(...batch.items.map(item => item.id));
      return [];
    },
  });
  return { source, fetchPage, run, onError, seen, signal };
}

function larkSearchError(provider_error: object, error_code = 'local_cli_network_failed') {
  return { isError: true, content: [{ type: 'text', text: JSON.stringify({ error_code, provider_error }) }] };
}

const emptyLarkPage = { structuredContent: { messages: [], has_more: false } };
const larkUnavailable = { type: 'network', subtype: 'server_error', code: 503, retryable: true };

it('retries a transient Feishu page once across both message streams in one check', async () => {
  const { fetchPage, run } = feishuRetryFixture();
  const failure = larkSearchError(larkUnavailable);
  fetchPage.mockResolvedValueOnce(failure).mockResolvedValueOnce(emptyLarkPage).mockResolvedValue(failure);

  expect(await run()).toMatchObject({ complete: false, madeProgress: true });
  expect(fetchPage.mock.calls).toEqual([['mentions', null], ['mentions', null], ['direct', null]]);
  fetchPage.mockReset().mockResolvedValueOnce(failure).mockResolvedValueOnce(emptyLarkPage);
  expect(await run()).toMatchObject({ complete: true });
  expect(fetchPage.mock.calls).toEqual([['direct', null], ['direct', null]]);
});

it('keeps a saved Feishu cursor when a retry also fails', async () => {
  const { fetchPage, run } = feishuRetryFixture();
  fetchPage.mockResolvedValueOnce(emptyLarkPage).mockImplementation(async (_stream, cursor) => ({
    structuredContent: { messages: [], has_more: true, page_token: `${cursor ?? ''}a` },
  }));
  expect(await run()).toMatchObject({ complete: false });

  fetchPage.mockReset().mockResolvedValue(larkSearchError(larkUnavailable));
  expect(await run()).toMatchObject({ complete: false });
  expect(fetchPage.mock.calls).toEqual([['direct', 'aaa'], ['direct', 'aaa']]);

  fetchPage.mockReset().mockResolvedValue(emptyLarkPage);
  expect(await run()).toMatchObject({ complete: true });
  expect(fetchPage.mock.calls).toEqual([['direct', 'aaa']]);
});

it.each([['feishu', 'direct', true], ['lark', 'mentions', true], ['feishu', 'direct', false]] as const)(
  'restarts only the rejected %s %s search with fresh cursors (recovers: %s)', async (id, target, recovers) => {
  const { source, fetchPage, run, onError, seen } = feishuRetryFixture(id);
  const rejected = larkSearchError({ type: 'api', code: 1020 }, 'local_cli_api_failed');
  const messagePage = (pages: number[], next: string | null) => {
    const messages = pages.map(page => ({ message_id: `om_${page}`, create_time: String(firstEnd - page * 60_000),
      chat_type: 'p2p', chat_partner: { open_id: 'peer' }, sender: { id: 'peer', name: 'Colleague' }, content: 'Review this request' }));
    return { content: [{ type: 'text', text: JSON.stringify({
      ok: true, data: { messages, has_more: next !== null, page_token: next },
    }) }] };
  };
  let expired = false;
  fetchPage.mockImplementation(async (stream, cursor) => {
    if (stream !== target) return emptyLarkPage;
    if (expired) {
      if (cursor === null) return messagePage([1, 2, 3], 'fresh');
      return cursor === 'fresh' && recovers ? messagePage([4], null) : rejected;
    }
    const page = cursor === null ? 1 : Number(cursor);
    return messagePage([page], String(page + 1));
  });
  expect(await run()).toMatchObject({ complete: false, count: 3 });
  expect(seen).toEqual(['om_1', 'om_2', 'om_3']);

  expired = true;
  fetchPage.mockClear();
  const resumed = await run();
  expect(fetchPage.mock.calls.filter(([stream]) => stream === target)).toEqual([[target, '4'], [target, null], [target, 'fresh']]);
  if (target === 'direct') expect(fetchPage.mock.calls.every(([stream]) => stream === target)).toBe(true);
  expect(resumed).toMatchObject({ complete: recovers, count: recovers ? 1 : 0 });
  expect(settle(source, resumed).sources[0].coveredUntil).toBe(recovers ? source.until : source.from);
  expect(seen).toEqual(recovers ? ['om_1', 'om_2', 'om_3', 'om_4'] : ['om_1', 'om_2', 'om_3']);
  if (recovers) expect(onError).not.toHaveBeenCalled();
  else {
    expect(onError).toHaveBeenCalledExactlyOnceWith('activity_collect', 'unknown');
    fetchPage.mockReset().mockResolvedValue(emptyLarkPage);
    expect(await run()).toMatchObject({ complete: true, count: 0 });
    expect(fetchPage.mock.calls).toEqual([[target, null]]);
  }
});

it('restarts a newly rejected Feishu cursor on the next check when the page budget is exhausted', async () => {
  const { fetchPage, run, onError } = feishuRetryFixture();
  const page = (token: string) => ({ structuredContent: { messages: [], has_more: true, page_token: token } });
  const rejected = larkSearchError({ type: 'api', code: 1020 }, 'local_cli_api_failed');
  fetchPage.mockResolvedValueOnce(emptyLarkPage).mockResolvedValueOnce(page('two'))
    .mockResolvedValueOnce(page('three')).mockResolvedValueOnce(rejected);
  expect(await run()).toMatchObject({ complete: false });
  expect(fetchPage.mock.calls).toEqual([['mentions', null], ['direct', null], ['direct', 'two'], ['direct', 'three']]);
  expect(onError).toHaveBeenCalledExactlyOnceWith('activity_collect', 'unknown');

  fetchPage.mockReset().mockResolvedValue(emptyLarkPage);
  expect(await run()).toMatchObject({ complete: true });
  expect(fetchPage.mock.calls).toEqual([['direct', null]]);
});

it('keeps the approval pagination checkpoint when Feishu pauses a read for authorization', async () => {
  const source = { ...firstWindow, id: 'feishu:approvals', coveredUntil: firstWindow.from };
  const poll = activityPoller({ id: 'feishu', tools_cache: [
    { name: 'execute_read', input_schema: { properties: { action: {}, parameters: {} } } },
  ] } as ConnectorInstance, source.id)!;
  const read = vi.fn<(tool: string, args: Record<string, unknown>) => Promise<unknown>>();
  const onError = vi.fn();
  const run = () => runActivityScan(uid, device.id, source, {
    canSave: () => true, onError, retryReads: true,
    collect: (window, pager, wrapRead) => poll(window, wrapRead(read), pager),
    modelInput: async () => ['en', [], 24_000],
    digest: async () => [],
  });
  for (const cursor of ['two', 'three', 'four']) {
    read.mockResolvedValueOnce({ structuredContent: { tasks: [], has_more: true, page_token: cursor } });
  }
  expect(await run()).toMatchObject({ complete: false });
  read.mockReset().mockResolvedValueOnce(larkSearchError({ type: 'authorization', subtype: 'missing_scope' }, 'connector_permission_denied'));
  expect(await run()).toMatchObject({ complete: false });
  expect(onError).toHaveBeenCalledExactlyOnceWith('activity_collect', 'auth');

  read.mockReset().mockResolvedValue({ structuredContent: { tasks: [], has_more: false } });
  expect(await run()).toMatchObject({ complete: true });
  expect(read).toHaveBeenCalledExactlyOnceWith('execute_read',
    expect.objectContaining({ parameters: expect.objectContaining({ params: expect.objectContaining({ page_token: 'four' }) }) }));
});

it.each([
  ['authorization', larkSearchError({ type: 'authorization', subtype: 'missing_scope' }, 'connector_permission_denied'), 'auth'],
  ['rate limit', larkSearchError({ type: 'api', subtype: 'rate_limit', retryable: true }, 'local_cli_api_failed'), 'rate_limit'],
  ['long server backoff', larkSearchError({ ...larkUnavailable, retry_after_seconds: 60 }), 'unknown'],
  ['untyped failure', larkSearchError({ code: 503 }), 'unknown'],
  ['search rejection on the first page', larkSearchError({ type: 'api', code: 1020 }, 'local_cli_api_failed'), 'unknown'],
] as const)('does not immediately retry Feishu after %s', async (_label, failure, reason) => {
  const { fetchPage, run, onError } = feishuRetryFixture();
  fetchPage.mockResolvedValue(failure);
  expect(await run()).toMatchObject({ complete: false, madeProgress: false });
  expect(fetchPage).toHaveBeenCalledExactlyOnceWith('mentions', null);
  expect(onError).toHaveBeenCalledExactlyOnceWith('activity_collect', reason);
});

it('cancels the Feishu retry before a request can start during backoff', async () => {
  const { fetchPage, run, signal, onError } = feishuRetryFixture();
  fetchPage.mockImplementation(async () => {
    setImmediate(() => signal.abort());
    return larkSearchError(larkUnavailable);
  });
  expect(await run()).toMatchObject({ complete: false, madeProgress: false });
  expect(fetchPage).toHaveBeenCalledExactlyOnceWith('mentions', null);
  expect(onError).not.toHaveBeenCalled();
});

it('defers the older Feishu window when the latest window is rate limited', async () => {
  const { fetchPage, run } = feishuRetryFixture();
  fetchPage.mockResolvedValueOnce(emptyLarkPage).mockImplementation(async (_stream, cursor) => ({
    structuredContent: { messages: [], has_more: true, page_token: `${cursor ?? ''}a` },
  }));
  expect(await run()).toMatchObject({ complete: false });

  fetchPage.mockReset().mockResolvedValue(larkSearchError({ type: 'api', subtype: 'rate_limit', retryable: true }, 'local_cli_api_failed'));
  expect(await run(afternoon)).toMatchObject({ complete: false });
  expect(fetchPage).toHaveBeenCalledExactlyOnceWith('mentions', null);

  fetchPage.mockReset().mockResolvedValue(emptyLarkPage);
  expect(await run(afternoon)).toMatchObject({ complete: true });
  expect(fetchPage.mock.calls).toEqual([['mentions', null], ['direct', null], ['direct', 'aaa']]);
});

it('checks new Feishu messages first while resuming the old cursor within the same page budget', async () => {
  const source = { ...firstWindow, id: 'feishu', until: firstEnd + 501, coveredUntil: firstWindow.from };
  const reads: Array<[number, string | null]> = [];
  const seen: string[] = [];
  const options: Parameters<typeof runActivityScan>[3] = {
    canSave: () => true, onError: vi.fn(),
    collect: (window, pager) => pager.collect('direct', async cursor => {
      reads.push([window.until, cursor]);
      if (window.from === source.until) {
        return { items: [chatCandidate('old-1', window.from), chatCandidate('new-message', window.from + 10_000)], next: null };
      }
      const page = Number(cursor ?? 0) + 1;
      return { items: [chatCandidate(`old-${page}`, page === 1 ? firstEnd : firstEnd - page)], next: page < 6 ? String(page) : null };
    }),
    modelInput: async () => ['en', [], 24_000],
    async digest(batch) { seen.push(...batch.items.map(item => item.id)); return []; },
  };

  expect(await runActivityScan(uid, device.id, source, options)).toMatchObject({ complete: false, count: 3 });
  expect(await runActivityScan(uid, device.id, { ...source, until: afternoon }, options))
    .toMatchObject({ complete: false, count: 3 });
  expect(reads.slice(3)).toEqual([[afternoon, null], [source.until, '3'], [source.until, '4']]);
  expect(seen.slice(3)).toEqual(['new-message', 'old-4', 'old-5']);
  expect(await runActivityScan(uid, device.id, { ...source, until: afternoon }, options))
    .toMatchObject({ complete: true, coveredUntil: afternoon, count: 1 });
  expect(reads.slice(6)).toEqual([[source.until, '5']]);
  expect(new Set(seen).size).toBe(7);
  expect(options.onError).not.toHaveBeenCalled();
});

it('covers both halves of an Outlook window when the tool cannot pass the Graph continuation', async () => {
  const source = { ...firstWindow, id: 'm365-mail' };
  const tool = 'OUTLOOK_LIST_MESSAGES';
  const pull = activityPoller({ id: source.id, origin: 'catalog', tools_cache: [
    { name: tool, annotations: { readOnlyHint: true }, input_schema: { properties: { filter: {}, select: {}, top: {}, folder_id: {} } } },
  ] } as unknown as ConnectorInstance)!;
  const middle = (source.from + source.until) / 2;
  const newest = { id: 'newest', receivedDateTime: new Date(middle).toISOString(), isRead: false };
  const oldest = { id: 'oldest', receivedDateTime: new Date(middle - 1).toISOString(), isRead: false };
  const seen: string[] = [];
  const read = vi.fn(async (_tool: string, args: Record<string, unknown>) => {
    expect(args).toMatchObject({ folder_id: 'inbox', filter: expect.stringContaining('isRead eq false') });
    const filter = String(args.filter);
    const boundary = new Date(middle).toISOString();
    if (filter.includes(` lt ${boundary}`)) return { structuredContent: { value: [oldest] } };
    if (filter.includes(` ge ${boundary}`)) return { structuredContent: { value: [newest] } };
    return { structuredContent: { value: [newest], '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/messages?$skiptoken=opaque' } };
  });
  const options: Parameters<typeof runActivityScan>[3] = {
    canSave: () => true, onError: vi.fn(), collect: (window, pager) => pull(window, read, pager),
    modelInput: async () => ['en', [], 24_000],
    async digest(batch) { seen.push(...batch.items.map(item => item.id)); return []; },
  };
  expect(await runActivityScan(uid, device.id, source, options)).toMatchObject({ complete: true, coveredUntil: source.until, count: 2 });
  expect(seen).toEqual(['newest', 'oldest']);
  expect(read).toHaveBeenCalledTimes(3);
  expect(options.onError).not.toHaveBeenCalled();
});

it('resumes the recent Lark cursor even if the old window expires between checks', async () => {
  const source = { ...firstWindow, id: 'lark', coveredUntil: firstWindow.from };
  const afterExpiry = firstEnd + ACTIVITY_LOOKBACK_MS;
  const reads: Array<[number, string | null]> = [];
  const seen: string[] = [];
  const options: Parameters<typeof runActivityScan>[3] = {
    canSave: () => true, onError: vi.fn(),
    collect: (window, pager) => pager.collect('mentions', async cursor => {
      reads.push([window.until, cursor]);
      const previous = Number(cursor ?? 0);
      return window.until === firstEnd ? { items: [], next: String(previous + 1) }
        : { items: [chatCandidate(`recent-${previous}`, firstEnd + previous + 1)], next: previous < 2 ? String(previous + 1) : null };
    }),
    modelInput: async () => ['en', [], 24_000],
    async digest(batch) { seen.push(...batch.items.map(item => item.id)); return []; },
  };

  expect((await runActivityScan(uid, device.id, source, options)).complete).toBe(false);
  expect(await runActivityScan(uid, device.id, { ...source, until: afternoon }, options))
    .toMatchObject({ complete: false, count: 2 });
  expect(reads.slice(3)).toEqual([[afternoon, null], [afternoon, '1'], [firstEnd, '3']]);
  expect(await runActivityScan(uid, device.id, { ...source, until: afterExpiry }, options))
    .toMatchObject({ complete: true, coveredUntil: afternoon, count: 1 });
  expect(reads.slice(6)).toEqual([[afternoon, '2']]);
  expect(seen).toEqual(['recent-1', 'recent-0', 'recent-2']);
  expect(options.onError).not.toHaveBeenCalled();
});

it('checks Feishu read status before digesting resumed chat and removes candidates older than 48 hours', async () => {
  const cutoff = afternoon - ACTIVITY_LOOKBACK_MS;
  const source = { ...firstWindow, id: 'feishu', coveredUntil: firstWindow.from };
  const read = vi.fn(async (_tool: string, _args: Record<string, unknown>) => ({
    structuredContent: { result: { ok: true, data: {
      items: [{ message_id: 'om_read', is_read: true }, { message_id: 'om_unread', is_read: false }],
      invalid_message_ids: ['om_unknown'],
    } } },
  }));
  const page = vi.fn(async () => ({
    items: [chatCandidate('om_old', cutoff - 1), chatCandidate('om_unread', cutoff),
      chatCandidate('om_read', cutoff + 1), chatCandidate('om_unknown', cutoff + 2)],
    next: null,
  }));
  const seen: string[] = [];
  const onError = vi.fn();
  const options: Parameters<typeof runActivityScan>[3] = {
    canSave: () => true, onError,
    collect: (_window, pager) => pager.collect('direct', page),
    modelInput: async () => ['en', [], 24_000],
    async digest(batch) {
      seen.push(...batch.items.map(item => item.id));
      return [];
    },
  };
  // A checkpoint saved before the app knew recipients' read state.
  expect(await runActivityScan(uid, device.id, source, {
    ...options, async digest() { throw new Error('model timeout'); },
  })).toMatchObject({ complete: false, count: 0 });
  expect(onError).toHaveBeenCalledExactlyOnceWith('activity_digest', 'digest');
  onError.mockClear();

  expect(await runActivityScan(uid, device.id, { ...source, until: afternoon }, {
    ...options, findReadStates: items => findLarkMessageReadStates(items, read),
  })).toMatchObject({ complete: true, count: 2, coveredUntil: firstEnd });
  expect(page).toHaveBeenCalledTimes(1);
  expect(onError).not.toHaveBeenCalled();
  expect(read).toHaveBeenCalledExactlyOnceWith('execute_read', {
    action: 'im.+messages-read-status', parameters: { as: 'user', message_ids: 'om_unread,om_read,om_unknown' },
  });
  expect(seen).toEqual(['om_unread', 'om_unknown']);
});

it.each([true, false])('skips the model for all-read Lark chat and keeps candidates if lookup fails (%s)', async statusAvailable => {
  const source = { ...firstWindow, id: 'lark' };
  const messages = Array.from({ length: 51 }, (_, i) => chatCandidate(`om_msg${i}`, firstEnd - 1));
  const lookups: string[][] = [];
  const modelInput = vi.fn(async (): Promise<[string, ProjectSummary[], number]> => ['en', [], 24_000]);
  const seen: string[] = [];
  const onError = vi.fn();
  const result = await runActivityScan(uid, device.id, source, {
    canSave: () => true, onError, modelInput,
    collect: (_window, pager) => pager.collect('mentions', async () => ({ items: messages, next: null })),
    findReadStates: items => findLarkMessageReadStates(items, async (_tool, args) => {
      const ids = (args.parameters as { message_ids: string }).message_ids.split(',');
      lookups.push(ids);
      if (!statusAvailable) return { isError: true };
      return { structuredContent: { data: { items: ids.map(message_id => ({ message_id, is_read: true })) } } };
    }),
    async digest(batch) {
      seen.push(...batch.items.map(item => item.id));
      return [];
    },
  });
  expect(result).toMatchObject({ complete: true, count: statusAvailable ? 0 : 51 });
  expect(onError).not.toHaveBeenCalled();
  expect(lookups.map(ids => ids.length)).toEqual(statusAvailable ? [50, 1] : [50]);
  expect(modelInput).toHaveBeenCalledTimes(statusAvailable ? 0 : 1);
  expect(seen).toEqual(statusAvailable ? [] : messages.map(item => item.id));
});

it('reopens a fully expired DingTalk scan at the 48-hour floor and resumes the new cursor', async () => {
  const oldSource = { ...firstWindow, id: 'dingtalk', coveredUntil: firstWindow.from };
  const now = firstEnd + ACTIVITY_LOOKBACK_MS;
  const cutoff = now - ACTIVITY_LOOKBACK_MS;
  const nextSource = { ...oldSource, until: now };
  const page = vi.fn(async () => ({ items: [], next: 'old-cursor' as string | null }));
  const modelInput = vi.fn(async (): Promise<[string, ProjectSummary[], number]> => ['en', [], 24_000]);
  const collect = vi.fn<Parameters<typeof runActivityScan>[3]['collect']>((_window, pager) => pager.collect('mentions', page));
  const options = { canSave: () => true, onError: vi.fn(), collect, modelInput, digest: async () => [] };
  expect((await runActivityScan(uid, device.id, oldSource, options)).complete).toBe(false);
  expect(options.onError).toHaveBeenCalledExactlyOnceWith('activity_collect', 'unknown');
  options.onError.mockClear();
  collect.mockClear();
  const cursors: Array<string | null> = [];
  collect.mockImplementation((_window, pager) => pager.collect('mentions', async cursor => {
    cursors.push(cursor);
    return { items: [], next: cursors.length < 4 ? String(cursors.length) : null };
  }));
  expect(await runActivityScan(uid, device.id, nextSource, options)).toMatchObject({ complete: false, coveredUntil: now });
  expect(await runActivityScan(uid, device.id, { ...nextSource, until: now + 1000 }, options))
    .toMatchObject({ complete: true, coveredUntil: now });
  expect(collect.mock.calls.map(([window]) => window)).toEqual([{ from: cutoff, until: now }, { from: cutoff, until: now }]);
  expect(cursors).toEqual([null, '1', '2', '3']);
  expect(options.onError).not.toHaveBeenCalled();
  expect(modelInput).not.toHaveBeenCalled();
});

it.each([false, true])('resumes Jira after the per-check budget or a site failure (site fails: %s)', async failFirstSite => {
  const source = { ...firstWindow, id: 'atlassian' };
  const sites = ['a', 'b', 'c', 'd'];
  const checked: unknown[] = [];
  const pull = activityPoller({ id: source.id, origin: 'catalog', tools_cache: [
    { name: 'getAccessibleAtlassianResources', annotations: { readOnlyHint: true }, input_schema: { properties: {} } },
    { name: 'searchJiraIssuesUsingJql', annotations: { readOnlyHint: true },
      input_schema: { properties: { cloudId: {}, jql: {}, fields: {}, maxResults: {}, nextPageToken: {} } } },
  ] } as unknown as ConnectorInstance)!;
  const options: Parameters<typeof runActivityScan>[3] = {
    canSave: () => true, onError: vi.fn(),
    collect: (window, pager) => pull(window, async (tool, args) => {
      if (tool === 'getAccessibleAtlassianResources') return { structuredContent: { data: sites.map(id => ({ id })) } };
      checked.push(args.cloudId);
      if (failFirstSite && checked.length === 1) return { isError: true };
      return { structuredContent: { issues: [], isLast: true } };
    }, pager),
    modelInput: async () => ['en', [], 24_000], digest: async () => [],
  };
  expect((await runActivityScan(uid, device.id, source, options)).complete).toBe(false);
  expect(checked).toEqual(['a', 'b', 'c']);
  expect(await runActivityScan(uid, device.id, source, options)).toMatchObject({ complete: true, coveredUntil: source.until });
  expect(checked).toEqual(failFirstSite ? [...sites, 'a'] : sites);
  expect(options.onError).toHaveBeenCalledTimes(Number(failFirstSite));
});

it('resumes the saved Teams chat token after the per-check message budget', async () => {
  const source = { ...firstWindow, id: 'microsoft-teams' };
  const chats = 'MICROSOFT_TEAMS_CHATS_GET_ALL_CHATS';
  const profile = 'MICROSOFT_TEAMS_GET_MY_PROFILE';
  const messages = 'MICROSOFT_TEAMS_LIST_USER_CHAT_MESSAGES';
  const tool = (name: string, keys: string[]) => ({ name, annotations: { readOnlyHint: true },
    input_schema: { properties: Object.fromEntries(keys.map(key => [key, {}])) } });
  const pull = activityPoller({ id: source.id, origin: 'catalog', tools_cache: [
    tool(chats, ['user_id', 'top', 'expand']), tool(profile, []),
    tool(messages, ['user_id', 'chat_id', 'top', 'page_token', 'orderby']),
  ] } as ConnectorInstance)!;
  const readTokens: unknown[] = [];
  const modeled: string[] = [];
  const message = (page: number) => ({ id: `message-${page}`, createdDateTime: new Date(firstEnd - page * 1000).toISOString(),
    from: { user: { id: 'colleague' } }, body: { content: `Review ${page}` } });
  const options: Parameters<typeof runActivityScan>[3] = {
    canSave: () => true, onError: vi.fn(),
    collect: (window, pager) => pull(window, async (name, input) => {
      if (name === profile) return { structuredContent: { id: 'me' } };
      if (name === chats) return { structuredContent: { value: [{ id: 'chat', lastMessagePreview: message(1),
        viewpoint: { lastMessageReadDateTime: new Date(firstEnd - 5000).toISOString() } }] } };
      readTokens.push(input.page_token);
      const page = Number(input.page_token ?? 1);
      return { structuredContent: { value: [message(page)], ...(page < 4 ? { next_page_token: String(page + 1) } : {}) } };
    }, pager),
    modelInput: async () => ['en', [], 24_000],
    async digest(batch, _projects, _rounds, consume) {
      consume();
      modeled.push(...batch.items.map(row => row.id));
      return [];
    },
  };
  expect(await runActivityScan(uid, device.id, source, options)).toMatchObject({ complete: false, count: 3 });
  expect(readTokens).toEqual([undefined, '2', '3']);
  vi.resetModules();
  ({ runActivityScan } = await import('../../../src/main/features/connector_activity/scan'));
  expect(await runActivityScan(uid, device.id, { ...source, until: afternoon }, options))
    .toMatchObject({ complete: true, count: 1, coveredUntil: source.until });
  expect(readTokens).toEqual([undefined, '2', '3', '4']);
  expect(modeled).toEqual(['chat:message-1', 'chat:message-2', 'chat:message-3', 'chat:message-4']);
  expect(options.onError).not.toHaveBeenCalled();
});

it('reports safe Gmail failure reasons from tool metadata and leaves arbitrary text unknown', async () => {
  const { read, onError, tick } = setup();
  const raw = 'timeout mentioned in unrelated private text';
  read.mockResolvedValueOnce({ isError: true, content: [{ type: 'text', text: raw }],
    _meta: { orkas: { errorCode: 'E_TOOL_CALL_RATE_LIMIT' } } });
  expect(await tick(firstWindow)).toMatchObject({ complete: false, count: 0 });
  expect(onError).toHaveBeenCalledExactlyOnceWith('activity_collect', 'rate_limit');
  onError.mockClear();
  read.mockResolvedValueOnce({ isError: true, content: [{ type: 'text', text: raw }] });
  expect(await tick(firstWindow)).toMatchObject({ complete: false, count: 0 });
  expect(onError).toHaveBeenCalledExactlyOnceWith('activity_collect', 'unknown');
});
