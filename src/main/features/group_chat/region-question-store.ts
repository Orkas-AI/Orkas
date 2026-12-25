/**
 * Internal account/conversation-scoped persistence for region-question intents.
 * Not an IPC or authorization boundary. The calling document/session feature
 * must validate current account, membership and file access before invoking it.
 * There is no model dispatch, startup replay, cache or background scan here.
 */
import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import type { Dirent } from 'node:fs';
import { createHash } from 'node:crypto';
import { genId12, safeId, writeJson } from '../../storage';
import { fileEditLock } from '../../util/locks';
import { conversationLayout } from '../../util/project-layout';
import {
  RegionStateError, createDraft, readDraft, readBatch, batchForStorage, saveRegion, deleteRegion,
  sealDraft, acceptBatch, markAcceptanceUnknown, rejectBatch, claimItem, continueItem, settleItem,
  retryItem, recoverBatch, cancelBatch, cancelQueuedItem, canLocateRegion,
  type Region, type RegionSource, type RegionDraft, type RegionBatch,
  type RegionAcceptance, type RegionExecution, type RegionItemResult,
} from './region-question-state';

const MAX_RECORD_BYTES = 4 * 1024 * 1024;
function fail(code: string): never { throw new RegionStateError(code); }
function validOwner(value: unknown): boolean { return safeId(value) && (value as string).length <= 128; }
function directory(userId: string, cid: string): string {
  if (!validOwner(userId) || !validOwner(cid)) fail('invalid_owner');
  return path.join(conversationLayout(userId, cid).groupDir, 'region-questions');
}
function draftFile(userId: string, source: RegionSource): string {
  // Validate every identity before resolving a private path. Hash a fixed tuple,
  // so caller object-property order does not create a different notebook.
  createDraft(source);
  const digest = createHash('sha256').update(JSON.stringify([
    source.fileId, source.contentHash, source.layoutHash, source.rendererVersion, source.format,
  ])).digest('hex');
  return path.join(directory(userId, source.conversationId), `draft-${digest}.json`);
}
function batchFile(userId: string, cid: string, batchId: string): string {
  if (!validOwner(batchId)) fail('invalid_batch');
  return path.join(directory(userId, cid), `batch-${batchId}.json`);
}
async function rawRecord(file: string): Promise<unknown | undefined> {
  let handle: fs.FileHandle;
  try { handle = await fs.open(file, 'r'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_RECORD_BYTES) fail('invalid_record');
    // Read no more than the observed size plus one byte, even if an external
    // writer grows the file. Atomic repository writers retain the same inode.
    const buffer = Buffer.alloc(stat.size + 1);
    let length = 0;
    while (length < buffer.length) {
      const result = await handle.read(buffer, length, buffer.length - length, length);
      if (!result.bytesRead) break;
      length += result.bytesRead;
    }
    if (length !== stat.size) fail('invalid_record');
    try { return JSON.parse(buffer.subarray(0, length).toString('utf8')); }
    catch { return fail('invalid_record'); }
  } finally { await handle.close(); }
}
async function loadBatchFile(file: string, cid: string, batchId: string): Promise<RegionBatch | undefined> {
  const raw = await rawRecord(file);
  if (raw === undefined) return undefined;
  const batch = readBatch(raw);
  if (batch.id !== batchId || batch.source.conversationId !== cid) fail('invalid_record');
  return batch;
}
async function ensureBatchFile(userId: string, snapshot: RegionBatch, recover = true): Promise<RegionBatch> {
  const file = batchFile(userId, snapshot.source.conversationId, snapshot.id);
  return fileEditLock(file).runExclusive(async () => {
    const existing = await loadBatchFile(file, snapshot.source.conversationId, snapshot.id);
    if (existing) {
      if (!canLocateRegion(existing.source, snapshot.source) || existing.draftRevision !== snapshot.draftRevision
        || JSON.stringify(existing.items.map(i => i.region)) !== JSON.stringify(snapshot.items.map(i => i.region))) fail('receipt_conflict');
      return existing;
    }
    if (recover) await writeJson(file, batchForStorage(snapshot));
    return snapshot;
  });
}
async function loadDraftLocked(userId: string, source: RegionSource, file: string, recover = true): Promise<RegionDraft> {
  const raw = await rawRecord(file);
  if (raw === undefined) return createDraft(source);
  const draft = readDraft(raw);
  if (!canLocateRegion(draft.source, source)) fail('invalid_record');
  if (!draft.sealed) return draft;
  // The sealed intent is committed BEFORE its separate batch file. A crash in
  // between reconstructs that same ID/snapshot, never a new logical submission.
  const batch = await ensureBatchFile(userId, draft.sealed, recover);
  if (batch.acceptance.status !== 'accepted') return { ...draft, sealed: batch };
  // The accepted batch is durably retained before drafts can leave this list.
  // A crash here repeats only this local cleanup. It cannot dispatch a model.
  const next: RegionDraft = { version: 1, source: draft.source, revision: draft.revision + 1, items: [] };
  if (recover) await writeJson(file, next);
  return next;
}
export async function loadDraft(userId: string, source: RegionSource, { recover = true } = {}): Promise<RegionDraft> {
  const file = draftFile(userId, source);
  return fileEditLock(file).runExclusive(() => loadDraftLocked(userId, source, file, recover));
}
async function mutateDraft(
  userId: string, source: RegionSource, change: (draft: RegionDraft) => RegionDraft,
): Promise<RegionDraft> {
  const file = draftFile(userId, source);
  return fileEditLock(file).runExclusive(async () => {
    const next = change(await loadDraftLocked(userId, source, file));
    await writeJson(file, next);
    return next;
  });
}
export function saveDraftRegion(userId: string, source: RegionSource, revision: number, region: Region): Promise<RegionDraft> {
  return mutateDraft(userId, source, draft => saveRegion(draft, revision, region));
}
export function deleteDraftRegion(userId: string, source: RegionSource, revision: number, regionId: string): Promise<RegionDraft> {
  return mutateDraft(userId, source, draft => deleteRegion(draft, revision, regionId));
}
/** User-authored questions only. The caller authorizes the conversation, not
 * the now-missing/revoked document; never return stored document evidence here. */
export async function listQuestionDrafts(userId: string, cid: string, fileId?: string, guard?: () => void, { firstOnly = false } = {}) {
  const entries: Dirent[] = [];
  try {
    const dir = await fs.opendir(directory(userId, cid));
    for await (const entry of dir) {
      guard?.();
      if (entries.length >= 5000) fail('draft_history_limit');
      entries.push(entry);
    }
  } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
  const resumable = (batch: RegionBatch) => !batch.cancelled && batch.acceptance.status !== 'unknown'
    && batch.items.some(item => item.status === 'queued')
    && !batch.items.some(item => ['running', 'uncertain'].includes(item.status));
  const result: Array<{ kind: 'draft' | 'batch'; source: RegionSource; revision: number; batchId?: string; cancelled: boolean; resumable: boolean;
    items: Array<{ id: string; page: number; question: string }> }> = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    guard?.();
    if (!entry.isFile() || !/^draft-[a-f0-9]{64}\.json$/.test(entry.name)) continue;
    const raw = await rawRecord(path.join(directory(userId, cid), entry.name));
    if (raw === undefined) continue;
    const saved = readDraft(raw);
    if (saved.source.conversationId !== cid) fail('invalid_record');
    if (fileId && saved.source.fileId !== fileId) continue;
    const draft = await loadDraft(userId, saved.source, { recover: !firstOnly });
    if (!draft.items.length) continue;
    if (result.length >= 50) fail('draft_history_limit');
    result.push({ kind: 'draft', source: draft.source, revision: draft.revision, resumable: !!draft.sealed && resumable(draft.sealed),
      ...(draft.sealed ? { batchId: draft.sealed.id } : {}), cancelled: draft.sealed?.cancelled === true,
      items: draft.items.map(region => ({ id: region.id, page: region.page, question: region.question })) });
    if (firstOnly) return result;
  }
  for (const entry of entries) {
    guard?.();
    if (!entry.isFile() || !/^batch-[A-Za-z0-9_-]{1,128}\.json$/.test(entry.name)) continue;
    const bid = entry.name.slice(6, -5);
    const batch = await loadBatchFile(path.join(directory(userId, cid), entry.name), cid, bid);
    if (!batch || (fileId && batch.source.fileId !== fileId) || result.some(d => d.batchId === batch.id)) continue;
    if (!batch.cancelled && !batch.items.some(item => ['queued', 'running', 'uncertain'].includes(item.status))) continue;
    if (result.length >= 50) fail('draft_history_limit');
    result.push({ kind: 'batch', source: batch.source, revision: batch.draftRevision, resumable: resumable(batch),
      batchId: batch.id, cancelled: batch.cancelled === true,
      items: batch.items.map(({ region }) => ({ id: region.id, page: region.page, question: region.question })) });
    if (firstOnly) return result;
  }
  return result;
}
/** Use the management inventory's eligibility rules without performing draft recovery. */
export async function hasQuestionDrafts(userId: string, cid: string, guard?: () => void): Promise<boolean> {
  return (await listQuestionDrafts(userId, cid, undefined, guard, { firstOnly: true })).length > 0;
}
export async function discardQuestionDraft(userId: string, source: RegionSource, revision: number): Promise<void> {
  const file = draftFile(userId, source);
  await fileEditLock(file).runExclusive(async () => {
    if (await rawRecord(file) === undefined) fail('draft_missing');
    const draft = await loadDraftLocked(userId, source, file);
    if (draft.revision !== revision) fail('stale_draft');
    if (draft.sealed && !draft.sealed.cancelled) fail('draft_sealed');
    await writeJson(file, { version: 1, source: draft.source, revision: draft.revision + 1, items: [] });
  });
}
export async function prepareBatch(userId: string, source: RegionSource, revision: number): Promise<RegionBatch> {
  const file = draftFile(userId, source);
  return fileEditLock(file).runExclusive(async () => {
    const draft = await loadDraftLocked(userId, source, file);
    if (draft.sealed) return draft.sealed;
    const sealed = sealDraft(draft, revision, genId12());
    await writeJson(file, sealed.draft);
    return ensureBatchFile(userId, sealed.batch);
  });
}
export async function loadBatch(userId: string, cid: string, batchId: string): Promise<RegionBatch> {
  const file = batchFile(userId, cid, batchId);
  return fileEditLock(file).runExclusive(async () => (await loadBatchFile(file, cid, batchId)) ?? fail('batch_not_found'));
}
/** Complete, fail-closed retention inventory, including terminal history. */
export async function retainedSnapshotSources(userId: string, cid: string): Promise<RegionSource[]> {
  const result: RegionSource[] = [];
  let count = 0;
  let dir: import('node:fs').Dir;
  try { dir = await fs.opendir(directory(userId, cid)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return result; throw error; }
  for await (const entry of dir) {
    if (++count > 5000) fail('source_history_limit');
    if (!/^(draft-[a-f0-9]{64}|batch-[A-Za-z0-9_-]{1,128})\.json$/.test(entry.name)) continue;
    if (!entry.isFile()) fail('invalid_record');
    const raw = await rawRecord(path.join(directory(userId, cid), entry.name));
    if (raw === undefined) fail('invalid_record');
    if (entry.name.startsWith('batch-')) {
      const batch = readBatch(raw);
      if (batch.source.conversationId !== cid || entry.name !== `batch-${batch.id}.json`) fail('invalid_record');
      result.push(batch.source);
    } else {
      const draft = readDraft(raw);
      if (draft.source.conversationId !== cid || path.basename(draftFile(userId, draft.source)) !== entry.name) fail('invalid_record');
      if (draft.items.length || draft.sealed) result.push(draft.source);
    }
  }
  return result;
}
async function mutateBatch(
  userId: string, cid: string, batchId: string, change: (batch: RegionBatch) => RegionBatch,
): Promise<RegionBatch> {
  const file = batchFile(userId, cid, batchId);
  return fileEditLock(file).runExclusive(async () => {
    const current = await loadBatchFile(file, cid, batchId);
    if (!current) fail('batch_not_found');
    const next = readBatch(change(current));
    await writeJson(file, batchForStorage(next));
    return next;
  });
}
export function updateAcceptance(userId: string, cid: string, batchId: string, receipt: RegionAcceptance): Promise<RegionBatch> {
  return mutateBatch(userId, cid, batchId, batch => {
    if (receipt.status === 'accepted') return acceptBatch(batch, receipt.messageId, receipt.recipientId);
    if (receipt.status === 'unknown') return markAcceptanceUnknown(batch);
    if (receipt.status === 'rejected') return rejectBatch(batch);
    return fail('invalid_receipt');
  });
}
export function claimBatchItem(userId: string, cid: string, batchId: string, regionId: string, attemptId: string, taskId?: string): Promise<RegionBatch> {
  return mutateBatch(userId, cid, batchId, batch => claimItem(batch, regionId, attemptId, taskId));
}
export function continueBatchItem(
  userId: string, cid: string, batchId: string, regionId: string, attemptId: string, previous: RegionExecution, turnId: string,
): Promise<RegionBatch> {
  return mutateBatch(userId, cid, batchId, batch => continueItem(batch, regionId, attemptId, previous, turnId));
}
export function settleBatchItem(
  userId: string, cid: string, batchId: string, regionId: string, attemptId: string, result: RegionItemResult,
  execution?: RegionExecution, reconcile?: boolean,
): Promise<RegionBatch> {
  return mutateBatch(userId, cid, batchId, batch => settleItem(batch, regionId, attemptId, result, execution, reconcile));
}
export function retryBatchItem(userId: string, cid: string, batchId: string, regionId: string, failedAttemptId: string): Promise<RegionBatch> {
  return mutateBatch(userId, cid, batchId, batch => retryItem(batch, regionId, failedAttemptId));
}
export function recoverStoredBatch(userId: string, cid: string, batchId: string): Promise<RegionBatch> {
  return mutateBatch(userId, cid, batchId, recoverBatch);
}
export function cancelStoredBatch(userId: string, cid: string, batchId: string): Promise<RegionBatch> {
  return mutateBatch(userId, cid, batchId, cancelBatch);
}
export function cancelQueuedBatchItem(userId: string, cid: string, batchId: string, regionId: string): Promise<RegionBatch> {
  return mutateBatch(userId, cid, batchId, batch => cancelQueuedItem(batch, regionId));
}
