import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Region, RegionSource } from '../../../../src/main/features/group_chat/region-question-state';

let root: string;
vi.mock('../../../../src/main/util/project-layout', () => ({
  conversationLayout: (uid: string, cid: string) => ({ groupDir: path.join(root, uid, cid) }),
}));
const source: RegionSource = { conversationId: 'chat-a', fileId: 'file-a', contentHash: 'a'.repeat(64),
  layoutHash: 'b'.repeat(64), rendererVersion: 'layout-1', format: 'pdf' };
const region: Region = { id: 'region-a', page: 1, question: 'What does the chart mean?',
  rect: { x: 0, y: 0, width: .5, height: .5 }, evidence: { imageId: 'crop-a', imageHash: 'c'.repeat(64) } };

beforeEach(async () => { root = await fs.mkdtemp(path.join(os.tmpdir(), 'orkas-region-state-')); });
afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); vi.restoreAllMocks(); });
async function store() { return import('../../../../src/main/features/group_chat/region-question-store'); }
async function saved() {
  const api = await store();
  await api.saveDraftRegion('account-a', source, 0, region);
  return api;
}

describe('region-question durable store (storage boundary only)', () => {
  it('reopens saved drafts and isolates account, conversation and document versions', async () => {
    const api = await saved();
    expect((await api.loadDraft('account-a', source)).items).toEqual([region]);
    expect((await api.loadDraft('account-b', source)).items).toEqual([]);
    expect((await api.loadDraft('account-a', { ...source, conversationId: 'chat-b' })).items).toEqual([]);
    expect((await api.loadDraft('account-a', { ...source, contentHash: 'd'.repeat(64) })).items).toEqual([]);
  });
  it('serializes simultaneous windows sealing the same draft to one durable batch', async () => {
    const api = await saved();
    const batches = await Promise.all(Array.from({ length: 12 }, () => api.prepareBatch('account-a', source, 1)));
    expect(new Set(batches.map(b => b.id)).size).toBe(1);
    expect(await api.loadBatch('account-a', source.conversationId, batches[0].id)).toEqual(batches[0]);
    expect((await api.loadDraft('account-a', source)).sealed?.id).toBe(batches[0].id);
  });
  it('serializes stale edits without losing the winning value', async () => {
    const api = await saved();
    const results = await Promise.allSettled(['one', 'two'].map(question => api.saveDraftRegion('account-a', source, 1, { ...region, question })));
    expect(results.filter(x => x.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter(x => x.status === 'rejected')).toHaveLength(1);
    expect((await api.loadDraft('account-a', source)).revision).toBe(2);
  });
  it('retains unknown submission identity on reopen and retires drafts only after a receipt', async () => {
    const api = await saved();
    const batch = await api.prepareBatch('account-a', source, 1);
    await api.updateAcceptance('account-a', source.conversationId, batch.id, { status: 'unknown' });
    expect((await api.loadDraft('account-a', source)).items).toEqual([region]);
    expect((await api.loadBatch('account-a', source.conversationId, batch.id)).acceptance.status).toBe('unknown');
    await api.updateAcceptance('account-a', source.conversationId, batch.id, { status: 'accepted', messageId: 'message-a' });
    const fresh = await api.loadDraft('account-a', source);
    expect(fresh.items).toEqual([]);
    expect(fresh.sealed).toBeUndefined();
    expect(fresh.revision).toBe(2);
    await expect(api.saveDraftRegion('account-a', source, 1, region)).rejects.toMatchObject({ code: 'stale_draft' });
    expect((await api.loadBatch('account-a', source.conversationId, batch.id)).items[0].region).toEqual(region);
  });
  it('does not delete next-batch drafts when the previous receipt arrives twice', async () => {
    const api = await saved();
    const batch = await api.prepareBatch('account-a', source, 1);
    await api.updateAcceptance('account-a', source.conversationId, batch.id, { status: 'accepted', messageId: 'message-a' });
    await api.loadDraft('account-a', source);
    await api.saveDraftRegion('account-a', source, 2, { ...region, id: 'region-b' });
    await api.updateAcceptance('account-a', source.conversationId, batch.id, { status: 'accepted', messageId: 'message-a' });
    expect((await api.loadDraft('account-a', source)).items.map(x => x.id)).toEqual(['region-b']);
  });
  it('persists item leases and failed-item-only retry without creating another batch/message', async () => {
    const api = await saved();
    const batch = await api.prepareBatch('account-a', source, 1);
    await api.updateAcceptance('account-a', source.conversationId, batch.id, { status: 'accepted', messageId: 'message-a' });
    await api.claimBatchItem('account-a', source.conversationId, batch.id, 'region-a', 'attempt-a');
    await api.settleBatchItem('account-a', source.conversationId, batch.id, 'region-a', 'attempt-a', { status: 'failed', errorCode: 'provider_error' });
    await api.retryBatchItem('account-a', source.conversationId, batch.id, 'region-a', 'attempt-a');
    const next = await api.loadBatch('account-a', source.conversationId, batch.id);
    expect(next.id).toBe(batch.id);
    expect(next.items[0]).toMatchObject({ status: 'queued', attempts: 1 });
    expect(next.acceptance).toEqual({ status: 'accepted', messageId: 'message-a' });
  });
  it('recovery is explicit, marks running effects uncertain, and never dispatches', async () => {
    const api = await saved();
    const batch = await api.prepareBatch('account-a', source, 1);
    await api.updateAcceptance('account-a', source.conversationId, batch.id, { status: 'accepted', messageId: 'message-a' });
    await api.claimBatchItem('account-a', source.conversationId, batch.id, 'region-a', 'attempt-a');
    expect((await api.loadBatch('account-a', source.conversationId, batch.id)).items[0].status).toBe('running');
    expect((await api.recoverStoredBatch('account-a', source.conversationId, batch.id)).items[0].status).toBe('uncertain');
    await expect(api.claimBatchItem('account-a', source.conversationId, batch.id, 'region-a', 'attempt-b')).rejects.toMatchObject({ code: 'item_not_queued' });
  });
  it('recovers the same sealed intent after the first separate batch-file write fails', async () => {
    const api = await saved();
    const storage = await import('../../../../src/main/storage');
    const original = storage.writeJson;
    const failure = vi.spyOn(storage, 'writeJson').mockImplementation(async (file, data, opts) => {
      if (path.basename(file).startsWith('batch-')) throw Object.assign(new Error('Injected disk failure'), { code: 'EIO' });
      return original(file, data, opts);
    });
    await expect(api.prepareBatch('account-a', source, 1)).rejects.toMatchObject({ code: 'EIO' });
    const directory = path.join(root, 'account-a', source.conversationId, 'region-questions');
    const notebook = (await fs.readdir(directory)).find(name => name.startsWith('draft-'))!;
    const intent = JSON.parse(await fs.readFile(path.join(directory, notebook), 'utf8'));
    expect(intent.sealed.id).toBeTruthy();
    failure.mockRestore();
    expect(await api.hasQuestionDrafts('account-a', source.conversationId)).toBe(true);
    expect(await fs.readdir(directory)).toEqual([notebook]);
    const recovered = await api.prepareBatch('account-a', source, 1);
    expect(recovered.id).toBe(intent.sealed.id);
    expect(recovered.items.map(x => x.region)).toEqual([region]);
    expect(await api.loadBatch('account-a', source.conversationId, recovered.id)).toEqual(recovered);
  });
  it('a failed accepted-draft cleanup cannot lose the receipt or recreate a submission', async () => {
    const api = await saved();
    const batch = await api.prepareBatch('account-a', source, 1);
    await api.updateAcceptance('account-a', source.conversationId, batch.id, { status: 'accepted', messageId: 'message-a' });
    const storage = await import('../../../../src/main/storage');
    const failure = vi.spyOn(storage, 'writeJson').mockRejectedValueOnce(Object.assign(new Error('Injected disk failure'), { code: 'EIO' }));
    await expect(api.loadDraft('account-a', source)).rejects.toMatchObject({ code: 'EIO' });
    failure.mockRestore();
    expect((await api.loadBatch('account-a', source.conversationId, batch.id)).acceptance)
      .toEqual({ status: 'accepted', messageId: 'message-a' });
    expect((await api.loadDraft('account-a', source)).items).toEqual([]);
    await expect(api.prepareBatch('account-a', source, 1)).rejects.toMatchObject({ code: 'stale_draft' });
  });
  it('checks whether a batch is still manageable without cleaning up its accepted draft', async () => {
    const api = await saved();
    const { conversationId: cid } = source;
    const batch = await api.prepareBatch('account-a', source, 1);
    await api.updateAcceptance('account-a', cid, batch.id, { status: 'accepted', messageId: 'message-a' });
    const directory = path.join(root, 'account-a', cid, 'region-questions');
    const notebook = path.join(directory, (await fs.readdir(directory)).find(name => name.startsWith('draft-'))!);
    const acceptedDraft = await fs.readFile(notebook, 'utf8');
    expect(await api.hasQuestionDrafts('account-a', cid)).toBe(true);
    await api.claimBatchItem('account-a', cid, batch.id, region.id, 'attempt-a');
    await api.settleBatchItem('account-a', cid, batch.id, region.id, 'attempt-a', { status: 'failed', errorCode: 'provider_error' });
    expect(await api.hasQuestionDrafts('account-a', cid)).toBe(false);
    expect(await fs.readFile(notebook, 'utf8')).toBe(acceptedDraft);
  });
  it('cancels durably without discarding the unresolved running attempt', async () => {
    const api = await saved();
    const batch = await api.prepareBatch('account-a', source, 1);
    await api.updateAcceptance('account-a', source.conversationId, batch.id, { status: 'accepted', messageId: 'message-a' });
    await api.claimBatchItem('account-a', source.conversationId, batch.id, 'region-a', 'attempt-a');
    await api.cancelStoredBatch('account-a', source.conversationId, batch.id);
    const result = await api.loadBatch('account-a', source.conversationId, batch.id);
    expect(result.cancelled).toBe(true);
    expect(result.items[0]).toMatchObject({ status: 'uncertain', attemptId: 'attempt-a' });
    await expect(api.retryBatchItem('account-a', source.conversationId, batch.id, 'region-a', 'attempt-a')).rejects.toMatchObject({ code: 'batch_cancelled' });
  });
  it('persists task-only completion as a non-retryable v1 item and restores its exact receipt', async () => {
    const api = await saved();
    const cid = source.conversationId;
    await api.saveDraftRegion('account-a', source, 1, { ...region, id: 'sibling' });
    const batch = await api.prepareBatch('account-a', source, 2);
    await api.updateAcceptance('account-a', cid, batch.id, { status: 'accepted', messageId: 'message-a' });
    await api.claimBatchItem('account-a', cid, batch.id, region.id, 'attempt-a');
    await api.settleBatchItem('account-a', cid, batch.id, region.id, 'attempt-a', { status: 'completed', completedTaskId: 'task-a' });
    const file = path.join(root, 'account-a', cid, 'region-questions', `batch-${batch.id}.json`);
    const raw = JSON.parse(await fs.readFile(file, 'utf8'));
    expect(raw.items[0]).toMatchObject({ status: 'uncertain', attemptId: 'attempt-a' });
    expect(raw.items[0]).not.toHaveProperty('replyMessageId');
    expect(raw.items[1].status).toBe('queued');
    expect((await api.recoverStoredBatch('account-a', cid, batch.id)).items[0]).toMatchObject({
      status: 'completed', completedTaskId: 'task-a',
    });
    await expect(api.retryBatchItem('account-a', cid, batch.id, region.id, 'attempt-a')).rejects.toMatchObject({ code: 'item_not_failed' });
    raw.items[0].attemptId = 'attempt-b';
    await fs.writeFile(file, JSON.stringify(raw));
    expect((await api.loadBatch('account-a', cid, batch.id)).items[0].status).toBe('uncertain');
  });
  it('refuses corrupt and future files without resetting or overwriting their bytes', async () => {
    const api = await saved();
    const batch = await api.prepareBatch('account-a', source, 1);
    const directory = path.join(root, 'account-a', source.conversationId, 'region-questions');
    const file = path.join(directory, `batch-${batch.id}.json`);
    const future = JSON.stringify({ ...batch, version: 99 });
    await fs.writeFile(file, future);
    await expect(api.loadBatch('account-a', source.conversationId, batch.id)).rejects.toMatchObject({ code: 'invalid_record' });
    expect(await fs.readFile(file, 'utf8')).toBe(future);
    await fs.writeFile(file, '{broken');
    await expect(api.updateAcceptance('account-a', source.conversationId, batch.id, { status: 'unknown' })).rejects.toBeDefined();
    expect(await fs.readFile(file, 'utf8')).toBe('{broken');
  });
  it('does not replace a corrupt/future draft with an empty notebook or accept oversized input', async () => {
    const api = await saved();
    const directory = path.join(root, 'account-a', source.conversationId, 'region-questions');
    const name = (await fs.readdir(directory)).find(file => file.startsWith('draft-'))!;
    const file = path.join(directory, name);
    const draft = JSON.parse(await fs.readFile(file, 'utf8'));
    const future = JSON.stringify({ ...draft, version: 2 });
    await fs.writeFile(file, future);
    await expect(api.saveDraftRegion('account-a', source, 1, { ...region, question: 'Replacement' }))
      .rejects.toMatchObject({ code: 'invalid_record' });
    expect(await fs.readFile(file, 'utf8')).toBe(future);
    await fs.writeFile(file, ' '.repeat(4 * 1024 * 1024 + 1));
    await expect(api.loadDraft('account-a', source)).rejects.toMatchObject({ code: 'invalid_record' });
    expect((await fs.stat(file)).size).toBe(4 * 1024 * 1024 + 1);
  });
  it('rejects traversal and cross-conversation stored identities', async () => {
    const api = await saved();
    await expect(api.loadDraft('../outside', source)).rejects.toMatchObject({ code: 'invalid_owner' });
    await expect(api.loadBatch('account-a', '../outside', 'batch-a')).rejects.toMatchObject({ code: 'invalid_owner' });
    await expect(api.loadBatch('account-a', source.conversationId, '../outside')).rejects.toMatchObject({ code: 'invalid_batch' });
    const batch = await api.prepareBatch('account-a', source, 1);
    const file = path.join(root, 'account-a', source.conversationId, 'region-questions', `batch-${batch.id}.json`);
    await fs.writeFile(file, JSON.stringify({ ...batch, source: { ...batch.source, conversationId: 'other-chat' } }));
    await expect(api.loadBatch('account-a', source.conversationId, batch.id)).rejects.toMatchObject({ code: 'invalid_record' });
  });
});
