import { beforeEach, afterEach, it, expect, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import type { RegionSource, Region } from '../../../../src/main/features/group_chat/region-question-state';

// Admission-owner tests only. The queue boundary is controlled; these cases do
// not claim renderer, provider, or actual bus execution evidence.
const taskRows: any[] = [];
vi.mock('../../../../src/main/features/group_chat/task_board', () => ({ listTasks: async () => taskRows }));
let root: string;
let denied = false;
let sourceChanged = false, conversationDenied = false, sourceReads = 0;
let loseReceipt = false;
let rejectAdmission = false;
let active = false;
const calls: any[] = [];
vi.mock('../../../../src/main/util/project-layout', () => ({
  conversationLayout: (uid: string, cid: string) => ({ groupDir: path.join(root, uid, cid) }),
  conversationMessageReadFile: (uid: string, cid: string) => path.join(root, uid, cid, 'main.jsonl'),
}));
vi.mock('../../../../src/main/features/group_chat/region-question-source', () => ({
  validateRegionSourceConversation: async () => { if (conversationDenied) throw Object.assign(new Error("permission_denied"), { code: "permission_denied" }); },
  assertRegionSourceExecution: async () => {},
  ensureSourceSnapshot: async () => {},
  loadSourceDraft: async (uid: string, source: RegionSource) => {
    sourceReads++;
    if (sourceChanged) throw Object.assign(new Error("source_changed"), { code: "source_changed" });
    if (denied) throw Object.assign(new Error('permission_denied'), { code: 'permission_denied' });
    return (await import('../../../../src/main/features/group_chat/region-question-store')).loadDraft(uid, source);
  },
  prepareSourceBatch: async (uid: string, source: RegionSource, revision: number) =>
    (await import('../../../../src/main/features/group_chat/region-question-store')).prepareBatch(uid, source, revision),
}));
vi.mock('../../../../src/main/features/group_chat/bus', () => ({
  hasRegionBatchWork: () => active,
  enqueue: async (params: any) => {
    calls.push(params);
    if (rejectAdmission) throw new Error('Injected rejection before admission');
    const msg = params.regionResumeMessage || { id: params.regionBatch.id, from: 'user', to: ['commander'],
      text: params.text, region_batch_id: params.regionBatch.id };
    const file = path.join(root, params.uid, params.cid, 'main.jsonl');
    await fs.mkdir(path.dirname(file), { recursive: true });
    if (!params.regionResumeMessage) await fs.appendFile(file, JSON.stringify(msg) + '\n');
    await params.beforeDispatch?.({ runId: 'run-a' });
    active = true;
    if (loseReceipt) throw new Error('Injected lost receipt');
    return msg;
  },
}));
const uid = 'account-a';
const source: RegionSource = { conversationId: 'source-chat', fileId: 'file-a', contentHash: 'a'.repeat(64),
  layoutHash: 'b'.repeat(64), rendererVersion: 'layout-1', format: 'pdf' };
const region: Region = { id: 'r-a', page: 1, question: 'First independent question',
  rect: { x: 0, y: 0, width: .5, height: .5 }, evidence: { imageId: 'crop-a', imageHash: 'c'.repeat(64) } };
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'orkas-region-session-'));
  denied = loseReceipt = rejectAdmission = active = sourceChanged = conversationDenied = false; sourceReads = 0; calls.length = taskRows.length = 0;
  const store = await import('../../../../src/main/features/group_chat/region-question-store');
  await store.saveDraftRegion(uid, source, 0, region);
  await store.saveDraftRegion(uid, source, 1, { ...region, id: 'r-b', question: 'Second independent question' });
});
afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });
const api = () => import('../../../../src/main/features/group_chat/region-question-session');
const store = () => import('../../../../src/main/features/group_chat/region-question-store');
async function rows() {
  return (await fs.readFile(path.join(root, uid, source.conversationId, 'main.jsonl'), 'utf8'))
    .trim().split('\n').map(x => JSON.parse(x));
}
it('serializes competing windows to one accepted user message and preserves source and order', async () => {
  const a = await api();
  const batches = await Promise.all(Array.from({ length: 8 }, () => a.submitSourceRegions(uid, source, 2)));
  expect(new Set(batches.map(b => b.id)).size).toBe(1);
  expect(calls).toHaveLength(1);
  expect(calls[0].cid).toBe(source.conversationId);
  expect(calls[0].regionBatch.items.map((i: any) => i.region.id)).toEqual(['r-a', 'r-b']);
  expect(await rows()).toHaveLength(1);
});
it('reconciles lost acceptance before a repeat and never creates a second canonical message', async () => {
  loseReceipt = true;
  const a = await api();
  const batch = await a.submitSourceRegions(uid, source, 2);
  expect(batch.acceptance.status).toBe('accepted');
  loseReceipt = false;
  expect((await a.resumeSourceBatch(uid, source, batch.id)).id).toBe(batch.id);
  expect(calls).toHaveLength(1);
  expect(await rows()).toHaveLength(1);
});
it('repairs a legacy failure from its exact waiting task and rejects a stale retry', async () => {
  const a = await api(), s = await store(), cid = source.conversationId;
  const batch = await a.submitSourceRegions(uid, source, 2);
  await s.claimBatchItem(uid, cid, batch.id, 'r-a', 'attempt-a');
  await s.settleBatchItem(uid, cid, batch.id, 'r-a', 'attempt-a',
    { status: 'failed', errorCode: 'execution_failed', replyMessageId: 'ask' });
  const task = { cid, source_msg_id: batch.id, created_by: 'user', assignee: 'commander',
    turn_id: 'attempt-a', task_id: 'task-a', status: 'waiting_input', result_msg_id: 'ask' };
  taskRows.push(task, { ...task, task_id: 'other-task', source_msg_id: 'another-batch', status: 'failed' });
  await fs.appendFile(path.join(root, uid, cid, 'main.jsonl'), JSON.stringify({
    id: 'ask', from: 'commander', to: ['user'], turn_id: 'attempt-a', turn_end: true, task_id: 'task-a',
    region_item: { batchId: batch.id, regionId: 'r-a', attemptId: 'attempt-a', status: 'failed' },
  }) + '\n');
  active = false;
  await expect(a.retrySourceBatchItem(uid, source, batch.id, 'r-a', 'attempt-a'))
    .rejects.toMatchObject({ code: 'item_not_failed' });
  const reopened = await a.inspectSourceBatchStatus(uid, source, batch.id);
  expect(reopened.batch.items[0]).toMatchObject({ status: 'waiting_input', replyMessageId: 'ask' });
  expect(reopened.batch.items[0]).not.toHaveProperty('failedAttemptId');
  expect(calls).toHaveLength(1);
  expect((await rows()).filter(row => row.from === 'user')).toHaveLength(1);
});
it('manual retry keeps completed evidence and retries only the failed identity without another user message', async () => {
  const a = await api(), s = await store();
  const batch = await a.submitSourceRegions(uid, source, 2);
  await s.claimBatchItem(uid, source.conversationId, batch.id, 'r-a', 'attempt-a');
  await s.settleBatchItem(uid, source.conversationId, batch.id, 'r-a', 'attempt-a', { status: 'completed', replyMessageId: 'reply-a' });
  await s.claimBatchItem(uid, source.conversationId, batch.id, 'r-b', 'attempt-b');
  await s.settleBatchItem(uid, source.conversationId, batch.id, 'r-b', 'attempt-b', { status: 'failed', errorCode: 'provider_error' });
  active = false;
  const retried = await a.retrySourceBatchItem(uid, source, batch.id, 'r-b', 'attempt-b');
  expect(retried.items[0]).toMatchObject({ status: 'completed', attempts: 1, replyMessageId: 'reply-a' });
  expect(retried.items[1]).toMatchObject({ status: 'queued', attempts: 1 });
  expect(calls[1].regionResumeMessage.id).toBe(batch.id);
  expect(await rows()).toHaveLength(1);
  await expect(a.retrySourceBatchItem(uid, source, batch.id, 'r-a', 'attempt-a')).rejects.toMatchObject({ code: 'item_not_failed' });
});
it('does not replay uncertain work after restart even if its terminal receipt is missing', async () => {
  const a = await api(), s = await store();
  const batch = await a.submitSourceRegions(uid, source, 2);
  await s.claimBatchItem(uid, source.conversationId, batch.id, 'r-a', 'attempt-a');
  active = false;
  const recovered = await a.inspectSourceBatch(uid, source, batch.id);
  expect(recovered.items[0].status).toBe('uncertain');
  await a.resumeSourceBatch(uid, source, batch.id);
  expect(calls[1].regionBatch.items.find((i: any) => i.region.id === 'r-a').status).toBe('uncertain');
  expect(await rows()).toHaveLength(1);
});
it('denies admission and private batch inspection when current source access is lost', async () => {
  const a = await api(); denied = true;
  await expect(a.submitSourceRegions(uid, source, 2)).rejects.toMatchObject({ code: 'permission_denied' });
  expect(calls).toHaveLength(0);
});
it('retains a rejected batch and explicitly resumes that same intent without inventing a second message', async () => {
  const a = await api();
  rejectAdmission = true;
  const rejected = await a.submitSourceRegions(uid, source, 2);
  expect(rejected.acceptance.status).toBe('rejected');
  expect(rejected.items.map(item => item.region.question)).toEqual(['First independent question', 'Second independent question']);
  await expect(fs.stat(path.join(root, uid, source.conversationId, 'main.jsonl'))).rejects.toMatchObject({ code: 'ENOENT' });
  rejectAdmission = false;
  const accepted = await a.submitSourceRegions(uid, source, 2);
  expect(accepted.id).toBe(rejected.id);
  expect(accepted.acceptance.status).toBe('accepted');
  expect(await rows()).toHaveLength(1);
});
it('reconciles a durable terminal reply after restart without redispatching a completed effect', async () => {
  const a = await api(), s = await store();
  const batch = await a.submitSourceRegions(uid, source, 2);
  await s.claimBatchItem(uid, source.conversationId, batch.id, 'r-a', 'attempt-a');
  await s.claimBatchItem(uid, source.conversationId, batch.id, 'r-b', 'attempt-b');
  await s.settleBatchItem(uid, source.conversationId, batch.id, 'r-b', 'attempt-b', { status: 'completed', replyMessageId: 'reply-b' });
  await fs.appendFile(path.join(root, uid, source.conversationId, 'main.jsonl'), JSON.stringify({
    id: 'reply-a', from: 'commander', turn_end: true,
    region_item: { batchId: batch.id, regionId: 'r-a', attemptId: 'attempt-a', status: 'completed' },
  }) + '\n');
  active = false;
  const recovered = await a.inspectSourceBatch(uid, source, batch.id);
  expect(recovered.items[0]).toMatchObject({ status: 'completed', attempts: 1, replyMessageId: 'reply-a' });
  expect(recovered.items[1]).toMatchObject({ status: 'completed', attempts: 1, replyMessageId: 'reply-b' });
  await a.resumeSourceBatch(uid, source, batch.id);
  expect(calls).toHaveLength(1);
  expect((await rows()).filter(row => row.from === 'user')).toHaveLength(1);
});

it.each([true, false])('checks the previous attempt before admitting a new question from the reopened source (matches: %s)', async matches => {
  const a = await api(), s = await store(), cid = source.conversationId;
  const prior = await a.submitSourceRegions(uid, source, 2);
  await s.claimBatchItem(uid, cid, prior.id, 'r-a', 'attempt-a');
  await s.claimBatchItem(uid, cid, prior.id, 'r-b', 'attempt-b');
  await s.settleBatchItem(uid, cid, prior.id, 'r-b', 'attempt-b', { status: 'completed', replyMessageId: 'reply-b' });
  await fs.appendFile(path.join(root, uid, cid, 'main.jsonl'), JSON.stringify({
    id: 'reply-a', from: 'commander', turn_end: true,
    region_item: { batchId: prior.id, regionId: 'r-a', attemptId: matches ? 'attempt-a' : 'older-attempt', status: 'completed' },
  }) + '\n');
  active = false;
  const draft = await s.loadDraft(uid, source);
  const next = await s.saveDraftRegion(uid, source, draft.revision, { ...region, id: 'r-new', question: 'Third question' });
  if (matches) {
    const submitted = await a.submitSourceRegions(uid, source, next.revision);
    expect(submitted.id).not.toBe(prior.id);
    expect(calls[1].regionBatch.items.map((item: any) => item.region.id)).toEqual(['r-new']);
    expect((await s.loadBatch(uid, cid, prior.id)).items[0]).toMatchObject({
      status: 'completed', replyMessageId: 'reply-a', attempts: 1,
    });
  } else {
    await expect(a.submitSourceRegions(uid, source, next.revision)).rejects.toMatchObject({ code: 'source_busy' });
    expect((await s.loadDraft(uid, source)).items.map(item => item.id)).toEqual(['r-new']);
  }
  expect(calls).toHaveLength(matches ? 2 : 1);
  expect((await rows()).filter(row => row.from === 'user')).toHaveLength(matches ? 2 : 1);
});

it.each([true, false])('restores bubbleless task completions individually without replay (both done: %s)', async both => {
  const a = await api(), s = await store(), cid = source.conversationId;
  const batch = await a.submitSourceRegions(uid, source, 2);
  for (const [i, item] of batch.items.entries()) {
    const attempt = `attempt-${i}`;
    await s.claimBatchItem(uid, cid, batch.id, item.region.id, attempt);
    await s.settleBatchItem(uid, cid, batch.id, item.region.id, attempt, { status: 'failed', errorCode: 'execution_failed' });
    taskRows.push({ cid, source_msg_id: batch.id, created_by: 'user', assignee: 'commander',
      turn_id: attempt, task_id: `task-${i}`, status: !i || both ? 'done' : 'failed' });
  }
  taskRows.push({ ...taskRows[1], source_msg_id: 'another-batch', status: 'done' });
  active = false;
  for (let read = 0; read < 2; read++) {
    const view = await a.inspectSourceBatchView(uid, source, batch.id);
    expect(view.batch.items.map(item => item.status)).toEqual(['completed', both ? 'completed' : 'failed']);
  }
  await expect(a.retrySourceBatchItem(uid, source, batch.id, 'r-a', 'attempt-0')).rejects.toMatchObject({ code: 'item_not_failed' });
  expect(calls).toHaveLength(1);
});

it('reads historical batch status without reading a changed source, but still rejects execution and revoked conversation access', async () => {
  const a = await api(), s = await store(), cid = source.conversationId;
  const batch = await a.submitSourceRegions(uid, source, 2);
  await s.claimBatchItem(uid, cid, batch.id, 'r-a', 'attempt-a');
  await s.settleBatchItem(uid, cid, batch.id, 'r-a', 'attempt-a', { status: 'completed', replyMessageId: 'reply-a' });
  const normalReads = sourceReads;
  expect((await a.inspectSourceBatchView(uid, source, batch.id)).batch.items[0].region).toEqual(batch.items[0].region);
  expect(sourceReads - normalReads).toBe(1);
  sourceChanged = true;
  const before = sourceReads;
  const view = await a.inspectSourceBatchStatus(uid, source, batch.id);
  expect(view.batch.items[0].status).toBe('completed');
  expect(sourceReads).toBe(before);
  expect(view.batch.items[0].region).toEqual({ id: 'r-a', page: batch.items[0].region.page,
    hasText: !!batch.items[0].region.evidence.text });
  expect(view.batch).not.toHaveProperty('source');
  expect(view.batch.items[0]).not.toHaveProperty('attemptId');
  await expect(a.inspectSourceBatchView(uid, source, batch.id)).rejects.toMatchObject({ code: 'source_changed' });
  await expect(a.resumeSourceBatch(uid, source, batch.id)).rejects.toMatchObject({ code: 'source_changed' });
  await expect(a.retrySourceBatchItem(uid, source, batch.id, 'r-a', 'attempt-a')).rejects.toMatchObject({ code: 'source_changed' });
  expect(calls).toHaveLength(1);
  conversationDenied = true;
  await expect(a.inspectSourceBatchStatus(uid, source, batch.id)).rejects.toMatchObject({ code: 'permission_denied' });
});
