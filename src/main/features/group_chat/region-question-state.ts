/**
 * Region-question value/state owner. No I/O, dispatch, provider, or permission
 * decisions live here. Callers must authorize the source, serialize writes and
 * durably commit each returned value before publishing or executing its effect.
 * Unknown acceptance/attempts are barriers, never automatic retry permission.
 */
export const REGION_BATCH_LIMIT = 20;
export const REGION_QUESTION_LIMIT = 1000;
const MAX_REGION_TEXT = 20_000;

export class RegionStateError extends Error {
  constructor(readonly code: string) { super(code); this.name = 'RegionStateError'; }
}
export interface RegionSource {
  conversationId: string;
  fileId: string;
  contentHash: string;
  layoutHash: string;
  format: 'pdf' | 'docx' | 'docm' | 'xlsx' | 'xlsm' | 'pptx' | 'pptm' | 'preview';
  rendererVersion: string;
}
export interface Region {
  id: string;
  question: string;
  page: number;
  rect: { x: number; y: number; width: number; height: number };
  evidence: { imageId: string; imageHash: string; text?: string };
}
export interface RegionDraft {
  version: 1;
  source: RegionSource;
  revision: number;
  items: Region[];
  sealed?: RegionBatch;
}
export type RegionItemStatus = 'queued' | 'running' | 'waiting_input' | 'completed' | 'failed' | 'stopped' | 'uncertain' | 'cancelled';
export interface RegionExecution {
  taskId: string;
  turnId: string;
}
export interface RegionBatchItem {
  region: Region;
  status: RegionItemStatus;
  attempts: number;
  attemptId?: string;
  execution?: RegionExecution;
  replyMessageId?: string;
  completedTaskId?: string;
  errorCode?: RegionFailureCode;
}
export type RegionFailureCode = 'provider_error' | 'permission_denied' | 'source_unavailable' | 'unsupported_image' | 'cancelled' | 'execution_failed';
export type RegionAcceptance = { status: 'prepared' | 'unknown' | 'rejected' }
  | { status: 'accepted'; messageId: string; recipientId?: string };
export interface RegionBatch {
  version: 1;
  id: string;
  source: RegionSource;
  draftRevision: number;
  acceptance: RegionAcceptance;
  cancelled: boolean;
  items: RegionBatchItem[];
}
export type RegionItemResult = { status: 'completed'; replyMessageId: string; completedTaskId?: never }
  | { status: 'completed'; completedTaskId: string; replyMessageId?: never }
  | { status: 'failed'; errorCode: RegionFailureCode; replyMessageId?: string }
  | { status: 'waiting_input' | 'stopped' | 'cancelled' | 'uncertain'; replyMessageId?: string };

const failures = new Set<RegionFailureCode>(['provider_error', 'permission_denied', 'source_unavailable', 'unsupported_image', 'cancelled', 'execution_failed']);
const statuses = new Set<RegionItemStatus>(['queued', 'running', 'waiting_input', 'completed', 'failed', 'stopped', 'uncertain', 'cancelled']);
function fail(code: string): never { throw new RegionStateError(code); }
function id(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 128 && /^[A-Za-z0-9_-]+$/.test(value);
}
function hash(value: unknown): boolean { return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value); }
function copy<T>(value: T): T { return structuredClone(value); }
function sourceValid(s: RegionSource): boolean {
  return !!s && id(s.conversationId) && id(s.fileId) && hash(s.contentHash) && hash(s.layoutHash)
    && ['pdf', 'docx', 'docm', 'xlsx', 'xlsm', 'pptx', 'pptm', 'preview'].includes(s.format) && id(s.rendererVersion);
}
function validateRegion(r: Region): void {
  if (!r || typeof r.question !== 'string' || !r.question.trim()
    || Array.from(r.question).length > REGION_QUESTION_LIMIT) fail('invalid_question');
  const rect = r.rect;
  if (!id(r.id) || !Number.isSafeInteger(r.page) || r.page < 1 || !rect
    || ![rect.x, rect.y, rect.width, rect.height].every(Number.isFinite)
    || rect.x < 0 || rect.y < 0 || rect.width <= 0 || rect.height <= 0
    || rect.x + rect.width > 1 || rect.y + rect.height > 1
    || !r.evidence || !id(r.evidence.imageId) || !hash(r.evidence.imageHash)
    || (r.evidence.text !== undefined && (typeof r.evidence.text !== 'string' || r.evidence.text.length > MAX_REGION_TEXT))) {
    fail('invalid_region');
  }
}
function editable(d: RegionDraft, revision: number): void {
  if (d.sealed) fail('draft_sealed');
  if (d.revision !== revision) fail('stale_draft');
}
export function createDraft(source: RegionSource): RegionDraft {
  if (!sourceValid(source)) fail('invalid_source');
  return { version: 1, source: copy(source), revision: 0, items: [] };
}
export function saveRegion(draft: RegionDraft, expectedRevision: number, region: Region): RegionDraft {
  editable(draft, expectedRevision);
  validateRegion(region);
  const index = draft.items.findIndex(x => x.id === region.id);
  if (index < 0 && draft.items.length >= REGION_BATCH_LIMIT) fail('batch_limit');
  if (index >= 0) {
    const old = draft.items[index];
    if (old.page !== region.page || ['x', 'y', 'width', 'height'].some(key => old.rect[key] !== region.rect[key])
      || old.evidence.imageId !== region.evidence.imageId || old.evidence.imageHash !== region.evidence.imageHash
      || old.evidence.text !== region.evidence.text) fail('region_changed');
  }
  const next = copy(draft);
  if (index < 0) next.items.push(copy(region)); else next.items[index].question = region.question;
  next.revision++;
  return next;
}
export function deleteRegion(draft: RegionDraft, expectedRevision: number, regionId: string): RegionDraft {
  editable(draft, expectedRevision);
  if (!draft.items.some(x => x.id === regionId)) fail('region_not_found');
  const next = copy(draft);
  next.items = next.items.filter(x => x.id !== regionId);
  next.revision++;
  return next;
}
export function sealDraft(draft: RegionDraft, expectedRevision: number, batchId: string): { draft: RegionDraft; batch: RegionBatch } {
  // A repeated send of this exact draft generation returns the original intent,
  // including if the caller generated a fresh candidate ID after a timeout.
  if (draft.sealed) return { draft: copy(draft), batch: copy(draft.sealed) };
  editable(draft, expectedRevision);
  if (!id(batchId)) fail('invalid_batch');
  if (!draft.items.length) fail('empty_draft');
  if (draft.items.length > REGION_BATCH_LIMIT) fail('batch_limit');
  draft.items.forEach(validateRegion);
  const batch: RegionBatch = {
    version: 1, id: batchId, source: copy(draft.source), draftRevision: draft.revision,
    acceptance: { status: 'prepared' }, cancelled: false,
    items: draft.items.map(region => ({ region: copy(region), status: 'queued', attempts: 0 })),
  };
  return { draft: { ...copy(draft), sealed: copy(batch) }, batch };
}
export function acceptBatch(batch: RegionBatch, messageId: string, recipientId?: string): RegionBatch {
  if (!id(messageId) || (recipientId !== undefined && !id(recipientId))) fail('invalid_receipt');
  if (batch.acceptance.status === 'accepted') {
    if (batch.acceptance.messageId !== messageId
      || (recipientId && batch.acceptance.recipientId && batch.acceptance.recipientId !== recipientId)) fail('receipt_conflict');
    const next = copy(batch);
    if (recipientId && next.acceptance.status === 'accepted') next.acceptance.recipientId = recipientId;
    return next;
  }
  return { ...copy(batch), acceptance: { status: 'accepted', messageId, ...(recipientId ? { recipientId } : {}) } };
}
export function markAcceptanceUnknown(batch: RegionBatch): RegionBatch {
  if (batch.acceptance.status === 'accepted') fail('receipt_conflict');
  return { ...copy(batch), acceptance: { status: 'unknown' } };
}
/** Only a proven no-receipt result may enter this branch, not a transport error. */
export function rejectBatch(batch: RegionBatch): RegionBatch {
  if (batch.acceptance.status === 'accepted') fail('receipt_conflict');
  return { ...copy(batch), acceptance: { status: 'rejected' } };
}
function findItem(batch: RegionBatch, regionId: string): RegionBatchItem {
  const item = batch.items.find(x => x.region.id === regionId);
  return item ?? fail('region_not_found');
}
export function claimItem(batch: RegionBatch, regionId: string, attemptId: string, taskId?: string): RegionBatch {
  if (batch.cancelled) fail('batch_cancelled');
  if (batch.acceptance.status !== 'accepted') fail('acceptance_unconfirmed');
  if (!id(attemptId) || batch.items.some(x => x.attemptId === attemptId)) fail('invalid_attempt');
  const next = copy(batch);
  const item = findItem(next, regionId);
  if (item.status !== 'queued') fail('item_not_queued');
  item.status = 'running';
  item.attempts++;
  item.attemptId = attemptId;
  if (taskId) item.execution = { taskId, turnId: attemptId };
  else delete item.execution;
  delete item.errorCode;
  delete item.replyMessageId;
  return next;
}
export function continueItem(
  batch: RegionBatch, regionId: string, attemptId: string, previous: RegionExecution, turnId: string,
): RegionBatch {
  if (batch.cancelled) fail('batch_cancelled');
  if (batch.acceptance.status !== 'accepted') fail('acceptance_unconfirmed');
  if (!id(turnId) || turnId === previous.turnId) fail('invalid_attempt');
  const next = copy(batch);
  const item = findItem(next, regionId);
  // The caller must hold the exact task-board waiting claim for this round.
  // A half-written settlement or a legacy false failure can still be resumed.
  if (!['waiting_input', 'running', 'uncertain', 'failed'].includes(item.status)
    || item.attemptId !== attemptId || (item.execution?.turnId ?? attemptId) !== previous.turnId
    || (item.execution && item.execution.taskId !== previous.taskId)) fail('stale_attempt');
  item.status = 'running';
  item.execution = { taskId: previous.taskId, turnId };
  delete item.replyMessageId;
  delete item.errorCode;
  return next;
}
export function settleItem(
  batch: RegionBatch, regionId: string, attemptId: string, result: RegionItemResult,
  execution?: RegionExecution, reconcile = false,
): RegionBatch {
  const next = copy(batch);
  const item = findItem(next, regionId);
  const legacyTaskReceipt = item.status === 'failed' && item.errorCode === 'execution_failed' && !item.replyMessageId
    && result.status === 'completed' && id(result.completedTaskId);
  const repairable = reconcile && (item.status === 'failed' || item.status === 'waiting_input');
  if ((!legacyTaskReceipt && !repairable && !['running', 'uncertain'].includes(item.status)) || item.attemptId !== attemptId
    || (item.execution?.turnId ?? attemptId) !== (execution?.turnId ?? attemptId)
    || (execution && item.execution && item.execution.taskId !== execution.taskId)) fail('stale_attempt');
  if (execution) item.execution = execution;
  delete item.replyMessageId;
  delete item.errorCode;
  if (result.replyMessageId !== undefined) {
    if (!id(result.replyMessageId)) fail('invalid_receipt');
    item.replyMessageId = result.replyMessageId;
  }
  if (result.status === 'completed') {
    if (id(result.completedTaskId)) item.completedTaskId = result.completedTaskId;
    else if (!item.replyMessageId) fail('invalid_receipt');
  } else if (result.status === 'failed') {
    if (!failures.has(result.errorCode)) fail('invalid_result');
    item.errorCode = result.errorCode;
  } else if (result.status === 'waiting_input' && !item.execution) fail('invalid_receipt');
  item.status = result.status === 'failed' && result.errorCode === 'cancelled' ? 'cancelled' : result.status;
  return next;
}
export function retryItem(batch: RegionBatch, regionId: string, failedAttemptId: string): RegionBatch {
  if (batch.cancelled) fail('batch_cancelled');
  if (batch.acceptance.status !== 'accepted') fail('acceptance_unconfirmed');
  const next = copy(batch);
  const item = findItem(next, regionId);
  if (item.status !== 'failed' || item.errorCode === 'cancelled') fail('item_not_failed');
  if (item.attemptId !== failedAttemptId) fail('stale_attempt');
  item.status = 'queued';
  // Keep the attempt and its reply until the new claim is durably admitted.
  return next;
}
export function recoverBatch(batch: RegionBatch): RegionBatch {
  const next = copy(batch);
  for (const item of next.items) if (item.status === 'running') item.status = 'uncertain';
  return next;
}
export function cancelBatch(batch: RegionBatch): RegionBatch {
  const next = recoverBatch(batch);
  next.cancelled = true;
  for (const item of next.items) if (item.status === 'queued' || item.status === 'waiting_input') item.status = 'cancelled';
  return next;
}
export function cancelQueuedItem(batch: RegionBatch, regionId: string): RegionBatch {
  const next = copy(batch);
  const item = findItem(next, regionId);
  if (item.status === 'cancelled') return next;
  if (item.status !== 'queued') fail('item_not_queued');
  item.status = 'cancelled';
  return next;
}
/** Conservatively refuse reflow/version mismatches; no nearest-paragraph guess. */
export function canLocateRegion(original: RegionSource, current: RegionSource): boolean {
  return sourceValid(original) && sourceValid(current)
    && original.conversationId === current.conversationId && original.fileId === current.fileId
    && original.contentHash === current.contentHash && original.layoutHash === current.layoutHash
    && original.rendererVersion === current.rendererVersion && original.format === current.format;
}
/** Keep new results readable and non-retryable for v1 readers. */
export function batchForStorage(batch: RegionBatch) {
  return { ...batch, items: batch.items.map(item => {
    if (item.status === 'waiting_input' || item.status === 'stopped') {
      const { status, ...rest } = item;
      // A v1 reader consults old failure bubbles for uncertain rows. A
      // cancelled fallback also protects waits repaired from those bubbles.
      return { ...rest, status: 'cancelled', regionTurnStatus: {
        attemptId: item.attemptId, turnId: item.execution?.turnId ?? item.attemptId, status,
      } };
    }
    if (item.status !== 'completed' || !item.completedTaskId || item.replyMessageId) return item;
    const { completedTaskId, ...rest } = item;
    return { ...rest, status: 'uncertain', taskCompletionReceipt: { attemptId: item.attemptId, taskId: completedTaskId } };
  }) };
}
/** Compatible known reader. Never rewrites unknown/future records as empty data. */
export function readBatch(raw: unknown): RegionBatch {
  try {
    const b = raw as RegionBatch;
    if (!b || b.version !== 1 || !id(b.id) || !sourceValid(b.source) || typeof b.cancelled !== 'boolean'
      || !Number.isSafeInteger(b.draftRevision) || b.draftRevision < 0 || !b.acceptance
      || !['prepared', 'unknown', 'rejected', 'accepted'].includes(b.acceptance.status)
      || (b.acceptance.status === 'accepted' && !id(b.acceptance.messageId))
      || (b.acceptance.status === 'accepted' && b.acceptance.recipientId !== undefined && !id(b.acceptance.recipientId))
      || !Array.isArray(b.items) || !b.items.length || b.items.length > REGION_BATCH_LIMIT) fail('invalid_record');
    const ids = new Set<string>();
    const attempts = new Set<string>();
    for (const item of b.items) {
      validateRegion(item.region);
      if (ids.has(item.region.id) || !statuses.has(item.status) || !Number.isSafeInteger(item.attempts)
        || item.attempts < 0 || (item.attemptId !== undefined && (!id(item.attemptId) || attempts.has(item.attemptId)))
        || (item.attempts > 0 && !id(item.attemptId)) || (item.attempts === 0 && item.attemptId !== undefined)
        || (['running', 'waiting_input', 'completed', 'failed', 'stopped', 'uncertain'].includes(item.status) && item.attempts === 0)
        || (item.execution !== undefined && (!item.attemptId || !id(item.execution?.taskId) || !id(item.execution?.turnId)))
        || (item.status === 'waiting_input' && !item.execution)
        || (item.status === 'completed' && !id(item.replyMessageId) && !id(item.completedTaskId))
        || (item.completedTaskId !== undefined && (item.status !== 'completed' || !id(item.completedTaskId)))
        || (item.replyMessageId !== undefined && !id(item.replyMessageId))
        || (item.errorCode !== undefined && !failures.has(item.errorCode))
        || (item.status === 'failed' && !failures.has(item.errorCode))
        || (b.acceptance.status !== 'accepted' && (item.attempts > 0 || !['queued', 'cancelled'].includes(item.status)))) fail('invalid_record');
      ids.add(item.region.id);
      if (item.attemptId) attempts.add(item.attemptId);
    }
    const batch = copy(b);
    for (const item of batch.items) {
      const stored = item as RegionBatchItem & {
        taskCompletionReceipt?: { attemptId: string; taskId: string };
        regionTurnStatus?: { attemptId: string; turnId: string; status: 'waiting_input' | 'stopped' };
      };
      const turn = stored.regionTurnStatus;
      if (turn !== undefined) {
        if (!turn || !id(turn.attemptId) || !id(turn.turnId) || !['waiting_input', 'stopped'].includes(turn.status)) fail('invalid_record');
        if (!batch.cancelled && item.status === 'cancelled' && item.attemptId === turn.attemptId
          && (item.execution?.turnId ?? item.attemptId) === turn.turnId) {
          if (turn.status === 'waiting_input' && !item.execution) fail('invalid_record');
          item.status = turn.status;
        }
        delete stored.regionTurnStatus;
      }
      const receipt = stored.taskCompletionReceipt;
      if (receipt === undefined) continue;
      if (!receipt || !id(receipt.attemptId) || !id(receipt.taskId)) fail('invalid_record');
      // A previous client may have independently settled or retried the item.
      // Only restore the receipt for the original, still unconfirmed attempt.
      if (item.status === 'uncertain' && item.attemptId === receipt.attemptId && !item.replyMessageId) {
        item.status = 'completed';
        item.completedTaskId = receipt.taskId;
      }
      delete stored.taskCompletionReceipt;
    }
    return batch;
  } catch { return fail('invalid_record'); }
}

export function readDraft(raw: unknown): RegionDraft {
  try {
    const d = raw as RegionDraft;
    if (!d || d.version !== 1 || !sourceValid(d.source) || !Number.isSafeInteger(d.revision)
      || d.revision < 0 || !Array.isArray(d.items) || d.items.length > REGION_BATCH_LIMIT) fail('invalid_record');
    const ids = new Set<string>();
    for (const region of d.items) {
      validateRegion(region);
      if (ids.has(region.id)) fail('invalid_record');
      ids.add(region.id);
    }
    if (d.sealed) {
      const b = readBatch(d.sealed);
      if (!canLocateRegion(d.source, b.source) || b.draftRevision !== d.revision
        || JSON.stringify(b.items.map(item => item.region)) !== JSON.stringify(d.items)) fail('invalid_record');
    }
    return copy(d);
  } catch { return fail('invalid_record'); }
}
