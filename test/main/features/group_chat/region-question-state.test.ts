import { describe, expect, it } from 'vitest';
import {
  createDraft, saveRegion, deleteRegion, sealDraft, acceptBatch, rejectBatch,
  markAcceptanceUnknown, claimItem, settleItem, retryItem, recoverBatch, cancelBatch,
  readBatch, batchForStorage, continueItem, canLocateRegion, RegionStateError, cancelQueuedItem,
  type Region, type RegionSource,
} from '../../../../src/main/features/group_chat/region-question-state';

const source: RegionSource = {
  conversationId: 'conversation-a', fileId: 'file-a', contentHash: 'a'.repeat(64),
  layoutHash: 'b'.repeat(64), format: 'docx', rendererVersion: 'layout-1',
};
function region(id = 'region-a', question = 'Explain this figure.'): Region {
  return { id, question, page: 1, rect: { x: .1, y: .2, width: .3, height: .4 },
    evidence: { imageId: `crop-${id}`, imageHash: 'c'.repeat(64), text: 'A selected caption.' } };
}
function draft() { return saveRegion(createDraft(source), 0, region()); }
function batch() { return sealDraft(draft(), 1, 'batch-a').batch; }
function accepted() { return acceptBatch(batch(), 'message-a'); }
function start() { return claimItem(accepted(), 'region-a', 'attempt-a'); }
const code = (name: string) => expect.objectContaining({ code: name });

describe('region-question state contract (not bus/document integration)', () => {
  it.each(['docm', 'xlsx', 'xlsm', 'pptx', 'pptm'] as const)('round-trips %s batches without changing source or item identity', format => {
    const d=saveRegion(createDraft({...source,format}),0,region());
    const sealed=sealDraft(d,1,'batch-office').batch;
    expect(readBatch(JSON.parse(JSON.stringify(sealed)))).toEqual(sealed);
    expect(sealed.source.format).toBe(format);
    expect(canLocateRegion(sealed.source,{...sealed.source,format:'pdf'})).toBe(false);
    expect(()=>createDraft({...source,format:'unknown' as any})).toThrow(code('invalid_source'));
  });
  it('does not turn an explicitly stopped running item into a retryable failure', () => {
    const stopped = settleItem(start(), 'region-a', 'attempt-a',
      { status: 'failed', errorCode: 'cancelled', replyMessageId: 'cancel-notice' });
    expect(stopped.items[0].status).toBe('cancelled');
    expect(stopped.items[0].attempts).toBe(1);
    expect(readBatch(JSON.parse(JSON.stringify(stopped)))).toEqual(stopped);
    expect(() => retryItem(stopped, 'region-a', 'attempt-a')).toThrow(code('item_not_failed'));
    const legacy = { ...stopped, items: [{ ...stopped.items[0], status: 'failed' as const }] };
    expect(() => retryItem(legacy, 'region-a', 'attempt-a')).toThrow(code('item_not_failed'));
  });
  it('keeps a repaired wait nonretryable on downgrade and rejects an old reply once the same task continues', () => {
    const failed = settleItem(start(), 'region-a', 'attempt-a',
      { status: 'failed', errorCode: 'execution_failed', replyMessageId: 'legacy-ask' });
    const original = { taskId: 'task-a', turnId: 'attempt-a' };
    const waiting = settleItem(failed, 'region-a', 'attempt-a', { status: 'waiting_input', replyMessageId: 'legacy-ask' }, original, true);
    const record = JSON.parse(JSON.stringify(batchForStorage(waiting)));
    expect(record.items[0].status).toBe('cancelled');
    expect(readBatch(record)).toEqual(waiting);
    expect(readBatch({ ...record, cancelled: true }).items[0].status).toBe('cancelled');

    const continued = continueItem(readBatch(record), 'region-a', 'attempt-a', original, 'turn-b');
    expect(() => settleItem(continued, 'region-a', 'attempt-a', { status: 'completed', replyMessageId: 'old-result' }))
      .toThrow(code('stale_attempt'));
    expect(settleItem(continued, 'region-a', 'attempt-a', { status: 'completed', replyMessageId: 'new-result' },
      { taskId: 'task-a', turnId: 'turn-b' }).items[0]).toMatchObject({ status: 'completed', attempts: 1, replyMessageId: 'new-result' });
  });
  it('cancels only the selected queued item without cancelling siblings or enabling replay', () => {
    const d = saveRegion(draft(), 1, region('region-b'));
    const accepted = acceptBatch(sealDraft(d, 2, 'batch-multi').batch, 'message-multi');
    const running = claimItem(accepted, 'region-a', 'attempt-a');
    const cancelled = cancelQueuedItem(running, 'region-b');
    expect(cancelled.items.map(item => item.status)).toEqual(['running', 'cancelled']);
    expect(cancelled.cancelled).not.toBe(true);
    expect(cancelQueuedItem(cancelled, 'region-b')).toEqual(cancelled);
    expect(() => claimItem(cancelled, 'region-b', 'attempt-b')).toThrow(code('item_not_queued'));
    expect(() => retryItem(cancelled, 'region-b', 'attempt-b')).toThrow(code('item_not_failed'));
    expect(running.items[1].status).toBe('queued');
  });
  it('edits and deletes by stable identity without mutating inputs or renumbering siblings', () => {
    const original = draft();
    const two = saveRegion(original, 1, region('region-b'));
    const edited = saveRegion(two, 2, region('region-a', 'Revised question'));
    const deleted = deleteRegion(edited, 3, 'region-b');
    expect(original.items[0].question).toBe('Explain this figure.');
    expect(two.items.map(x => x.id)).toEqual(['region-a', 'region-b']);
    expect(deleted.items.map(x => [x.id, x.question])).toEqual([['region-a', 'Revised question']]);
    expect(deleted.revision).toBe(4);
  });
  it('rejects stale edits without resurrecting deleted items', () => {
    const d = deleteRegion(draft(), 1, 'region-a');
    expect(() => saveRegion(d, 1, region())).toThrow(code('stale_draft'));
    expect(d.items).toEqual([]);
  });
  it.each(['', ' ', '\n\t'])('rejects blank questions %j', question => {
    expect(() => saveRegion(createDraft(source), 0, region('region-a', question))).toThrow(code('invalid_question'));
  });
  it('accepts 1000 Unicode characters, rejects 1001 without truncation', () => {
    const d = saveRegion(createDraft(source), 0, region('region-a', '😀'.repeat(1000)));
    expect(Array.from(d.items[0].question)).toHaveLength(1000);
    expect(() => saveRegion(d, 1, region('region-a', 'x'.repeat(1001)))).toThrow(code('invalid_question'));
    expect(Array.from(d.items[0].question)).toHaveLength(1000);
  });
  it('accepts 20 independent overlapping selections but refuses a 21st', () => {
    let d = createDraft(source);
    for (let i = 0; i < 20; i++) d = saveRegion(d, i, region(`region-${i}`));
    expect(d.items).toHaveLength(20);
    expect(() => saveRegion(d, 20, region('region-21'))).toThrow(code('batch_limit'));
    expect(saveRegion(d, 20, region('region-0', 'Edited at capacity')).items).toHaveLength(20);
  });
  it.each([
    { x: -.1, y: 0, width: .2, height: .3 },
    { x: 0, y: 0, width: 0, height: .3 },
    { x: .9, y: 0, width: .2, height: .3 },
    { x: 0, y: 0, width: Number.NaN, height: .3 },
    { x: 0, y: Number.POSITIVE_INFINITY, width: .2, height: .3 },
  ])('rejects invalid page geometry %j', rect => {
    expect(() => saveRegion(createDraft(source), 0, { ...region(), rect })).toThrow(code('invalid_region'));
  });
  it('does not let a question edit silently change the original region/evidence', () => {
    const d = draft();
    expect(() => saveRegion(d, 1, { ...region(), page: 2 })).toThrow(code('region_changed'));
    expect(() => saveRegion(d, 1, { ...region(), evidence: { ...region().evidence, text: 'Different content' } }))
      .toThrow(code('region_changed'));
    expect(saveRegion(d, 1, region('region-a', 'New wording')).items[0].page).toBe(1);
  });
  it('seals once, preserving the immutable ordered snapshot and duplicate-send identity', () => {
    const d = draft();
    const sealed = sealDraft(d, 1, 'batch-a');
    expect(sealDraft(sealed.draft, 1, 'different-batch').batch).toEqual(sealed.batch);
    expect(() => saveRegion(sealed.draft, sealed.draft.revision, region())).toThrow(code('draft_sealed'));
    d.items[0].question = 'Late stale renderer edit';
    expect(sealed.batch.items[0].region.question).toBe('Explain this figure.');
    expect(sealed.batch.source).toEqual(source);
    expect(() => sealDraft(createDraft(source), 0, 'batch-empty')).toThrow(code('empty_draft'));
  });
  it('does not run an item before acceptance, including a lost acknowledgement', () => {
    const b = markAcceptanceUnknown(batch());
    expect(() => claimItem(b, 'region-a', 'attempt-a')).toThrow(code('acceptance_unconfirmed'));
    expect(recoverBatch(b)).toEqual(b);
    expect(acceptBatch(b, 'message-a').acceptance).toEqual({ status: 'accepted', messageId: 'message-a' });
  });
  it('reconciles the same durable receipt but rejects a conflicting user-message identity', () => {
    const b = accepted();
    expect(acceptBatch(b, 'message-a')).toEqual(b);
    expect(() => acceptBatch(b, 'message-b')).toThrow(code('receipt_conflict'));
    expect(() => rejectBatch(b)).toThrow(code('receipt_conflict'));
    expect(() => markAcceptanceUnknown(b)).toThrow(code('receipt_conflict'));
  });
  it('a proven rejection remains non-runnable and retains the original snapshot', () => {
    const b = rejectBatch(markAcceptanceUnknown(batch()));
    expect(b.acceptance.status).toBe('rejected');
    expect(b.items[0].region).toEqual(region());
    expect(() => claimItem(b, 'region-a', 'attempt-a')).toThrow(code('acceptance_unconfirmed'));
  });
  it('requires one claim lease and ignores neither duplicate execution nor late settlements', () => {
    const b = start();
    expect(() => claimItem(b, 'region-a', 'attempt-b')).toThrow(code('item_not_queued'));
    expect(() => settleItem(b, 'region-a', 'attempt-b', { status: 'completed', replyMessageId: 'reply-wrong' }))
      .toThrow(code('stale_attempt'));
    const done = settleItem(b, 'region-a', 'attempt-a', { status: 'completed', replyMessageId: 'reply-a' });
    expect(done.items[0]).toMatchObject({ status: 'completed', attempts: 1, replyMessageId: 'reply-a' });
    expect(() => retryItem(done, 'region-a', 'attempt-a')).toThrow(code('item_not_failed'));
    expect(() => settleItem(done, 'region-a', 'attempt-a', { status: 'failed', errorCode: 'provider_error' }))
      .toThrow(code('stale_attempt'));
  });
  it('retries only a failed item, preserving successful replies and message count identity', () => {
    const d = saveRegion(draft(), 1, region('region-b'));
    let b = acceptBatch(sealDraft(d, 2, 'batch-a').batch, 'message-a');
    b = settleItem(claimItem(b, 'region-a', 'attempt-a'), 'region-a', 'attempt-a', { status: 'completed', replyMessageId: 'reply-a' });
    b = settleItem(claimItem(b, 'region-b', 'attempt-b'), 'region-b', 'attempt-b', { status: 'failed', errorCode: 'provider_error' });
    const retried = retryItem(b, 'region-b', 'attempt-b');
    expect(retried.items[0]).toEqual(b.items[0]);
    expect(retried.items[1]).toMatchObject({ status: 'queued', attempts: 1 });
    expect(retried.acceptance).toEqual(b.acceptance);
    const running = claimItem(retried, 'region-b', 'attempt-c');
    expect(running.items[1].attempts).toBe(2);
    expect(() => settleItem(running, 'region-b', 'attempt-b', { status: 'completed', replyMessageId: 'old-reply' }))
      .toThrow(code('stale_attempt'));
  });
  it('restart preserves uncertain running effects rather than blindly replaying them', () => {
    const recovered = recoverBatch(start());
    expect(recovered.items[0].status).toBe('uncertain');
    expect(recovered.items[0].attemptId).toBe('attempt-a');
    expect(() => retryItem(recovered, 'region-a', 'attempt-a')).toThrow(code('item_not_failed'));
    expect(() => claimItem(recovered, 'region-a', 'attempt-b')).toThrow(code('item_not_queued'));
  });
  it('cancellation blocks queued work and retains running uncertainty; a later receipt can settle it', () => {
    const d = saveRegion(draft(), 1, region('region-b'));
    const b = claimItem(acceptBatch(sealDraft(d, 2, 'batch-a').batch, 'message-a'), 'region-a', 'attempt-a');
    const stopped = cancelBatch(b);
    expect(stopped.items.map(i => i.status)).toEqual(['uncertain', 'cancelled']);
    expect(() => retryItem(stopped, 'region-b', 'attempt-b')).toThrow(code('batch_cancelled'));
    const settled = settleItem(stopped, 'region-a', 'attempt-a', { status: 'completed', replyMessageId: 'reply-a' });
    expect(settled.items.map(i => i.status)).toEqual(['completed', 'cancelled']);
  });
  it('allows exact-layout references only and never treats a Word reflow as a successful locator', () => {
    expect(canLocateRegion(source, source)).toBe(true);
    for (const change of [{ fileId: 'file-b' }, { contentHash: 'd'.repeat(64) }, { layoutHash: 'e'.repeat(64) },
      { rendererVersion: 'layout-2' }, { conversationId: 'conversation-b' }]) {
      expect(canLocateRegion(source, { ...source, ...change })).toBe(false);
    }
  });
  it('reloads known records without losing immutable metadata; refuses future or malformed data unchanged', () => {
    const b = start();
    expect(readBatch(JSON.parse(JSON.stringify(b)))).toEqual(b);
    const future = { ...b, version: 2, newField: { keep: true } };
    const before = JSON.stringify(future);
    expect(() => readBatch(future)).toThrow(RegionStateError);
    expect(JSON.stringify(future)).toBe(before);
    expect(() => readBatch({ ...b, items: [{ ...b.items[0], status: 'completed', replyMessageId: undefined }] }))
      .toThrow(code('invalid_record'));
    expect(() => readBatch({ ...b, items: [b.items[0], b.items[0]] })).toThrow(code('invalid_record'));
  });
});
