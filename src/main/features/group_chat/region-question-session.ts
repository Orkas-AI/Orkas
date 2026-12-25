/** Host-owned region admission. No renderer payload may supply a batch,
 * recipient, receipt, evidence, or execution identity. Local receipt loss is
 * reconciled against canonical history before any queue continuation. */
import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import type { Dir } from 'node:fs';
import { createHash } from 'node:crypto';
import { readJsonlPage, safeId, writeJson } from '../../storage';
import { conversationLayout, conversationMessageReadFile } from '../../util/project-layout';
import { fileEditLock } from '../../util/locks';
import { loadSourceDraft, prepareSourceBatch, validateRegionSourceConversation, assertRegionSourceExecution, ensureSourceSnapshot } from './region-question-source';
import * as store from './region-question-store';
import { RegionStateError, canLocateRegion, type RegionBatch, type RegionItemResult, type RegionSource } from './region-question-state';
import type { GroupMessage } from './visibility';
import { cropRegionPage } from './region-question-document';
import * as bus from './bus';

function fail(code: string): never { throw new RegionStateError(code); }
function key(source: RegionSource): string {
  return createHash('sha256').update(JSON.stringify([source.fileId, source.contentHash,
    source.layoutHash, source.rendererVersion, source.format])).digest('hex');
}
function directory(uid: string, source: RegionSource): string {
  if (!safeId(uid)) fail('invalid_owner');
  return path.join(conversationLayout(uid, source.conversationId).groupDir, 'region-questions');
}
async function exclusive<T>(uid: string, source: RegionSource, action: () => Promise<T>,
  statusOnly = false): Promise<T> {
  await validateRegionSourceConversation(uid, source.conversationId);
  return fileEditLock(path.join(directory(uid, source), `admission-${key(source)}`)).runExclusive(async () => {
    // Status belongs to the authorized conversation's durable batch. Actual
    // actions still re-read and verify the source after acquiring the lock.
    if (statusOnly) await validateRegionSourceConversation(uid, source.conversationId);
    else await loadSourceDraft(uid, source);
    return action();
  });
}
async function batchForSource(uid: string, source: RegionSource, batchId: string): Promise<RegionBatch> {
  const batch = await store.loadBatch(uid, source.conversationId, batchId);
  if (!canLocateRegion(source, batch.source)) fail('source_changed');
  return batch;
}
function hasPendingItems(batch: RegionBatch): boolean {
  return !batch.cancelled && batch.items.some(item => ['queued', 'running', 'uncertain'].includes(item.status));
}
/** Derived file-view state. Receipts are bounded and contain identifiers only;
 * evidence/question bodies never enter the marker projection. */
export async function sourceSessionState(uid: string, source: RegionSource, page?: number,
  pixels?: { pngBase64: string; width: number; height: number; pageHash: string; pageCount: number }) {
  await loadSourceDraft(uid, source);
  const marks: Array<{ batchId: string; regionId: string; page: number; rect: RegionBatch['items'][number]['region']['rect']; number: number }> = [];
  const pending: Array<{ id: string; status: string; canResume: boolean }> = [];
  const { hasRegionBatchWork } = bus;
  let entries: Dir;
  try { entries = await fs.opendir(directory(uid, source)); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { marks, pending };
    throw error;
  }
  const prefix = `submission-${key(source)}-`;
  let count = 0;
  for await (const entry of entries) {
    if (++count > 5000) fail('source_history_limit');
    if (!entry.name.startsWith(prefix) || !entry.name.endsWith('.json') || !entry.isFile()) continue;
    const file = path.join(directory(uid, source), entry.name);
    if ((await fs.stat(file)).size > 1024) fail('invalid_record');
    const receipt = JSON.parse(await fs.readFile(file, 'utf8'));
    if (receipt.version !== 1 || !safeId(receipt.batchId)) fail('invalid_record');
    const batch = await batchForSource(uid, source, receipt.batchId);
    if (hasPendingItems(batch)) {
      const active = hasRegionBatchWork(uid, source.conversationId, batch.id);
      pending.push({ id: batch.id, status: batch.acceptance.status === 'accepted'
        ? batch.items.some(item => item.status === 'uncertain' || (item.status === 'running' && !active)) ? 'unknown'
          : batch.items.some(item => item.status === 'running') ? 'running' : 'queued'
        : batch.acceptance.status === 'rejected' ? 'rejected' : 'unknown',
      canResume: !active && batch.acceptance.status === 'accepted'
        && !batch.items.some(item => ['running', 'uncertain'].includes(item.status)) });
    }
    if (batch.acceptance.status !== 'accepted' || page === undefined || !pixels) continue;
    for (const [index, item] of batch.items.entries()) if (item.region.page === page) {
      const current = await cropRegionPage({ format: source.format, contentHash: source.contentHash,
        rendererVersion: source.rendererVersion, page, pageCount: pixels.pageCount,
        png: Buffer.from(pixels.pngBase64, 'base64'), width: pixels.width, height: pixels.height,
        pageHash: pixels.pageHash, text: [], textExtraction: 'unavailable' }, item.region.rect);
      // Old Word rectangles must not be painted on changed visual content.
      if (current.imageHash !== item.region.evidence.imageHash) continue;
      marks.push({ batchId: batch.id, regionId: item.region.id, page,
        rect: item.region.rect, number: index + 1 });
    }
  }
  return { marks, pending };
}
async function history(uid: string, source: RegionSource) {
  try {
    return await readJsonlPage<GroupMessage>(conversationMessageReadFile(uid, source.conversationId), 10_000, undefined, { strict: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { records: [], nextCursor: null };
    return fail('acceptance_unconfirmed');
  }
}
async function reconcile(uid: string, source: RegionSource, original: RegionBatch) {
  const { hasRegionBatchWork } = bus;
  const page = await history(uid, source);
  const canonical = page.records.find(msg => msg.id === original.id && msg.from === 'user'
    && msg.region_batch_id === original.id && !msg.deleted_at);
  if (!canonical && page.records.some(msg => msg.id === original.id)) fail('receipt_conflict');
  let batch = original;
  if (canonical && batch.acceptance.status !== 'accepted') {
    batch = await store.updateAcceptance(uid, source.conversationId, batch.id, { status: 'accepted', messageId: canonical.id });
  }
  if (!canonical && (page.nextCursor !== null || (batch.acceptance.status === 'accepted'
    && (!batch.acceptance.recipientId || batch.items.some(item => item.attempts > 0))))) fail('acceptance_unconfirmed');
  const active = hasRegionBatchWork(uid, source.conversationId, batch.id);
  if (!active && batch.items.some(item => item.status === 'running')) {
    batch = await store.recoverStoredBatch(uid, source.conversationId, batch.id);
  }
  const candidates = batch.items.filter(item => item.status === 'failed' || item.status === 'waiting_input'
    || (!active && item.status === 'uncertain'));
  if (canonical && candidates.length) {
    const board = await import('./task_board');
    const recipient = canonical.to[0];
    const tasks = (await board.listTasks(uid, source.conversationId)).filter(task => task.cid === source.conversationId
      && task.created_by === 'user' && task.source_msg_id === batch.id && task.assignee === recipient);
    const batchReplies = page.records.filter(msg => msg.region_item?.batchId === batch.id
      && msg.turn_end && msg.from === recipient && !msg.deleted_at);
    for (const item of candidates) {
      const attemptId = item.attemptId!;
      const turnId = item.execution?.turnId ?? attemptId;
      const matches = tasks.filter(task => task.turn_id === attemptId
        && (!item.execution || task.task_id === item.execution.taskId));
      if (matches.length > 1) fail('receipt_conflict');
      let task = matches.find(row => (row.region_turn_id ?? row.turn_id) === turnId);
      const replies = batchReplies.filter(msg => msg.region_item?.regionId === item.region.id
        && msg.region_item.attemptId === attemptId
        && (msg.turn_id === turnId || (!item.execution && !msg.turn_id))
        && (!item.execution || msg.task_id === item.execution.taskId));
      if (replies.length > 1) fail('receipt_conflict');
      const reply = replies[0];
      const ref = reply?.region_item;
      const taskId = task?.task_id ?? item.execution?.taskId ?? reply?.task_id;
      const execution = taskId ? { taskId, turnId } : undefined;
      const waitingReceipt = ref?.terminal === 'waiting_input' || item.status === 'waiting_input';
      if (!active && !batch.cancelled && task?.region_interrupted && waitingReceipt) {
        task = await board.restoreRegionWaitingTask(uid, source.conversationId, task, reply?.id ?? item.replyMessageId,
          reply?.form?.form_id) ?? task;
      }
      let result: RegionItemResult | undefined;
      if (task?.status === 'waiting_input' && item.status !== 'waiting_input') {
        // Old clients wrote failed receipts for input requests. The exact parked
        // task, including its round, is stronger evidence than that old receipt.
        result = { status: 'waiting_input', replyMessageId: task.result_msg_id ?? reply?.id };
      } else if (task?.status === 'stopped' || (task?.status === 'cancelled' && !task.region_interrupted)) {
        result = { status: task.status, replyMessageId: item.replyMessageId };
      } else if (item.status === 'waiting_input' && !active && task?.status !== 'waiting_input') {
        result = { status: 'uncertain', replyMessageId: item.replyMessageId };
      } else if (item.status !== 'waiting_input') {
        if (reply && ref?.terminal && ref.terminal !== 'waiting_input') {
          result = { status: ref.terminal, replyMessageId: reply.id };
        } else if (reply && ref?.status === 'completed') {
          result = { status: 'completed', replyMessageId: reply.id };
        } else if (task?.status === 'done') {
          result = { status: 'completed', completedTaskId: task.task_id };
        } else if (item.status === 'uncertain' && reply && ref?.status === 'failed'
          && (item.execution || task?.status === 'failed' || reply.failure_kind)) {
          result = { status: 'failed', errorCode: 'execution_failed', replyMessageId: reply.id };
        } else if (item.status === 'failed' && ((matches.length !== 0 && task?.status !== 'failed' && !task?.region_interrupted)
          || (item.errorCode === 'execution_failed' && !task && !item.execution && !reply?.failure_kind))) {
          result = { status: 'uncertain' };
        }
      }
      if (result) batch = await store.settleBatchItem(uid, source.conversationId, batch.id, item.region.id,
        attemptId, result, execution, true);
    }
  }
  return { batch, canonical };
}
async function admit(uid: string, source: RegionSource, original: RegionBatch, retryRegionId?: string): Promise<RegionBatch> {
  await assertRegionSourceExecution(uid, source.conversationId);
  await ensureSourceSnapshot(uid, source);
  let { batch, canonical } = await reconcile(uid, source, original);
  if ((!retryRegionId && bus.hasRegionBatchWork(uid, source.conversationId, batch.id))
    || !batch.items.some(item => item.status === 'queued' && (!retryRegionId || item.region.id === retryRegionId))
    || batch.cancelled) return batch;
  // An unknown result with no canonical row is still the same intent. The
  // caller holds the same source-generation lock, not a regenerated send ID.
  try {
    await bus.enqueue({ uid, cid: source.conversationId, fromActorId: 'user',
      text: batch.items.map((item, index) => `${index + 1}. ${item.region.question}`).join('\n\n'),
      regionBatch: batch, ...(canonical ? { regionResumeMessage: canonical, forceTo: canonical.to } : {}),
      ...(retryRegionId ? { retryRegionId } : {}),
      ...(!canonical && batch.acceptance.status === 'accepted' && batch.acceptance.recipientId
        ? { forceTo: [batch.acceptance.recipientId] } : {}),
      beforeDispatch: async run => {
        await loadSourceDraft(uid, source);
        await store.updateAcceptance(uid, source.conversationId, batch.id, {
          status: 'accepted', messageId: batch.id, ...(run.regionRecipientId ? { recipientId: run.regionRecipientId } : {}),
        });
      },
    });
  } catch {
    // A transport/storage error is not evidence of rejection or permission to
    // create another message. Re-read authoritative local acceptance first.
    const current = await store.loadBatch(uid, source.conversationId, batch.id);
    const recovered = await reconcile(uid, source, current);
    batch = recovered.batch;
    if (batch.acceptance.status !== 'accepted') {
      batch = await store.updateAcceptance(uid, source.conversationId, batch.id, {
        status: recovered.canonical || bus.hasRegionBatchWork(uid, source.conversationId, batch.id) ? 'unknown' : 'rejected',
      });
    }
    return batch;
  }
  return store.loadBatch(uid, source.conversationId, batch.id);
}
export async function submitSourceRegions(uid: string, source: RegionSource, revision: number): Promise<RegionBatch> {
  if (!Number.isSafeInteger(revision) || revision < 0) fail('stale_draft');
  return exclusive(uid, source, async () => {
    await assertRegionSourceExecution(uid, source.conversationId);
    const file = path.join(directory(uid, source), `submission-${key(source)}-${revision}.json`);
    let id: string | undefined;
    try {
      const stat = await fs.stat(file);
      if (!stat.isFile() || stat.size > 1024) fail('invalid_record');
      const raw = JSON.parse(await fs.readFile(file, 'utf8'));
      if (raw.version !== 1 || !safeId(raw.batchId)) fail('invalid_record');
      id = raw.batchId;
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    if (!id) {
      const { pending } = await sourceSessionState(uid, source);
      for (const previous of pending) {
        if (previous.status !== 'unknown' || bus.hasRegionBatchWork(uid, source.conversationId, previous.id)) {
          fail('source_busy');
        }
        // The preview can submit before the conversation has rendered the old
        // batch and reconciled its separately persisted terminal reply.
        const { batch } = await reconcile(uid, source, await batchForSource(uid, source, previous.id));
        if (hasPendingItems(batch)) fail('source_busy');
      }
    }
    const batch = id ? await batchForSource(uid, source, id) : await prepareSourceBatch(uid, source, revision);
    if (batch.draftRevision !== revision) fail('stale_draft');
    if (!id) await writeJson(file, { version: 1, batchId: batch.id });
    return admit(uid, source, batch);
  });
}
export async function inspectSourceBatch(uid: string, source: RegionSource, batchId: string): Promise<RegionBatch> {
  return exclusive(uid, source, async () => (await reconcile(uid, source, await batchForSource(uid, source, batchId))).batch);
}
export function canAbandonSourceBatch(uid: string, cid: string, batchId: string): boolean {
  return !bus.hasRegionBatchWork(uid, cid, batchId);
}
/** Stop a dormant intent without replaying it or deleting any history. Active
 * tasks retain their existing task-board cancellation/abort owner. */
export async function abandonSourceBatch(uid: string, source: RegionSource, batchId: string): Promise<void> {
  await exclusive(uid, source, async () => {
    await validateRegionSourceConversation(uid, source.conversationId);
    const original = await store.loadBatch(uid, source.conversationId, batchId);
    if (!canLocateRegion(original.source, source)) throw new RegionStateError('source_mismatch');
    if (!canAbandonSourceBatch(uid, source.conversationId, batchId)) throw new RegionStateError('batch_live');
    const { batch } = await reconcile(uid, source, original);
    if (!canAbandonSourceBatch(uid, source.conversationId, batchId)) throw new RegionStateError('batch_live');
    await store.cancelStoredBatch(uid, source.conversationId, batchId);
    for (const item of batch.items) {
      if (item.status === 'waiting_input' && item.execution) {
        await bus.cancelConversationTask(uid, source.conversationId, item.execution.taskId);
      }
    }
  });
}
async function batchView(uid: string, source: RegionSource, batchId: string) {
  const result = await reconcile(uid, source, await batchForSource(uid, source, batchId));
  const active = bus.hasRegionBatchWork(uid, source.conversationId, batchId);
  await validateRegionSourceConversation(uid, source.conversationId);
  return { batch: result.batch, messageReady: !!result.canonical,
    canResume: !active && !result.batch.cancelled && result.batch.acceptance.status === 'accepted'
      && result.batch.items.some(item => item.status === 'queued')
      && !result.batch.items.some(item => item.status === 'uncertain') };
}
export async function inspectSourceBatchView(uid: string, source: RegionSource, batchId: string) {
  return exclusive(uid, source, () => batchView(uid, source, batchId));
}
/** Conversation history needs only status and the opaque identities used for
 * retry/reply. Keep the source and its evidence out of this response. */
export async function inspectSourceBatchStatus(uid: string, source: RegionSource, batchId: string) {
  return exclusive(uid, source, async () => {
    const { batch, messageReady, canResume } = await batchView(uid, source, batchId);
    return { messageReady, canResume, batch: {
      cancelled: batch.cancelled, acceptance: { status: batch.acceptance.status },
      items: batch.items.map(item => ({
        region: { id: item.region.id, page: item.region.page, hasText: !!item.region.evidence.text },
        status: item.status, errorCode: item.errorCode,
        ...(item.status === 'failed' ? { failedAttemptId: item.attemptId } : {}),
        ...(item.status === 'waiting_input' ? { replyMessageId: item.replyMessageId } : {}),
      })),
    } };
  }, true);
}
export async function resumeSourceBatch(uid: string, source: RegionSource, batchId: string): Promise<RegionBatch> {
  return exclusive(uid, source, async () => admit(uid, source, await batchForSource(uid, source, batchId)));
}
export async function retrySourceBatchItem(
  uid: string, source: RegionSource, batchId: string, regionId: string, failedAttemptId: string,
): Promise<RegionBatch> {
  return exclusive(uid, source, async () => {
    await assertRegionSourceExecution(uid, source.conversationId);
    const { batch } = await reconcile(uid, source, await batchForSource(uid, source, batchId));
    // The state owner rejects successful, uncertain, running and cancelled items.
    const next = await store.retryBatchItem(uid, source.conversationId, batch.id, regionId, failedAttemptId);
    return admit(uid, source, next, regionId);
  });
}
