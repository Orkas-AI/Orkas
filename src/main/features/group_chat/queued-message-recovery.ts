import * as fsp from 'node:fs/promises';
import { readdirSync } from 'node:fs';
import * as path from 'node:path';
import { queuedMessageRecoveryDir } from '../../paths';
import { createLogger } from '../../logger';
import { readJson, readJsonlPageWithOffsets, writeJson, writeJsonSync } from '../../storage';
import { logErrorSummary, maskId } from '../../util/log-redact';
import { conversationMessageReadFile } from '../../util/project-layout';
import type { ChatUseSelection, GroupMessage } from './visibility';

export interface QueuedMessageRecovery {
  message: GroupMessage;
  recipient: { kind: 'commander' | 'agent'; id: string; name: string };
  /** Editor-only source, kept off the transcript and model payload. */
  queue_parts?: Array<{ type: 'text'; text: string } | ({ type: 'use' } & ChatUseSelection)>;
  publishing?: true;
}

const active = new Map<string, Map<string, QueuedMessageRecovery['recipient']>>();
const activePlans = new Map<string, Set<string>>();
const PLANNED_TASK_ID = /^[0-9a-f]{12}$/;
const key = (uid: string, cid: string) => `${uid}:${cid}`;
const log = createLogger('group_chat.queued_message_recovery');
const messageIdentity = {
  fields: new Set(['id']),
  record: (value: unknown) => typeof (value as { id?: unknown } | null)?.id === 'string'
    ? (value as { id: string }).id : undefined,
};

function recoveryFile(uid: string, cid: string, id: string): string {
  return path.join(queuedMessageRecoveryDir(uid, cid), `${id}.json`);
}

/** Only the initial dispatch payload that cannot be reconstructed from the
 * existing task and canonical user message. Kept on the executing device. */
export interface PlannedTaskRecovery {
  sourceMsgId: string;
  assignmentContext: string;
  sourceRecipients: string[];
  originalAfterTaskIds: string[];
}

function plannedRecoveryFile(uid: string, cid: string, taskId: string): string {
  return recoveryFile(uid, cid, `plan-${taskId}`);
}

export function claimPlannedRecovery(uid: string, cid: string, taskId: string): void {
  const scope = key(uid, cid);
  let ids = activePlans.get(scope);
  if (!ids) activePlans.set(scope, ids = new Set());
  ids.add(taskId);
}

export function releasePlannedRecovery(uid: string, cid: string, taskId: string): void {
  const scope = key(uid, cid);
  const ids = activePlans.get(scope);
  ids?.delete(taskId);
  if (!ids?.size) activePlans.delete(scope);
}

export function writePlannedRecovery(uid: string, cid: string, taskId: string, record: PlannedTaskRecovery,
  shouldCommit?: () => boolean,
): Promise<void> {
  if (!PLANNED_TASK_ID.test(taskId)) return Promise.reject(new Error('Invalid planned task ID'));
  return writeJson(plannedRecoveryFile(uid, cid, taskId), record, { shouldCommit });
}

export async function readPlannedRecovery(uid: string, cid: string, taskId: string): Promise<PlannedTaskRecovery | null> {
  if (!PLANNED_TASK_ID.test(taskId)) return null;
  const record = await readJson<PlannedTaskRecovery>(plannedRecoveryFile(uid, cid, taskId));
  if (!record || typeof record.sourceMsgId !== 'string' || typeof record.assignmentContext !== 'string'
    || !Array.isArray(record.sourceRecipients) || record.sourceRecipients.some(id => typeof id !== 'string')
    || !Array.isArray(record.originalAfterTaskIds) || record.originalAfterTaskIds.some(id => typeof id !== 'string')) return null;
  return record;
}

function plannedIdsFromFiles(files: readonly string[]): string[] {
  return files.flatMap(file => {
    const id = /^plan-([0-9a-f]{12})\.json$/.exec(file)?.[1];
    return id ? [id] : [];
  });
}

function inactivePlannedIds(uid: string, cid: string, files: readonly string[]): Set<string> {
  const claimed = activePlans.get(key(uid, cid));
  return new Set(plannedIdsFromFiles(files).filter(id => !claimed?.has(id)));
}

/** Retention also protects claimed plans while their receipt is being written.
 * A single directory snapshot keeps board pruning atomic with its mutation;
 * this is only called above the board cap, never for ordinary task reads. */
export function plannedRecoveryRetentionIds(uid: string, cid: string): Set<string> {
  const retained = new Set(activePlans.get(key(uid, cid)));
  try {
    for (const id of plannedIdsFromFiles(readdirSync(queuedMessageRecoveryDir(uid, cid)))) retained.add(id);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  return retained;
}

export async function listTaskRecoveries(uid: string, cid: string) {
  const files = await recoveryFiles(uid, cid);
  return {
    messages: await listQueuedMessageRecoveries(uid, cid, files),
    plannedIds: inactivePlannedIds(uid, cid, files),
  };
}

export async function forgetPlannedRecovery(uid: string, cid: string, taskId: string): Promise<void> {
  if (!PLANNED_TASK_ID.test(taskId)) return;
  await fsp.rm(plannedRecoveryFile(uid, cid, taskId), { force: true });
  releasePlannedRecovery(uid, cid, taskId);
}

export function isActiveQueuedMessage(uid: string, cid: string, id: string): boolean {
  return active.get(key(uid, cid))?.has(id) === true;
}

export async function keepQueuedMessage(uid: string, cid: string, record: QueuedMessageRecovery): Promise<void> {
  const scope = key(uid, cid);
  let ids = active.get(scope);
  if (!ids) active.set(scope, ids = new Map());
  ids.set(record.message.id, record.recipient);
  try {
    await writeJson(recoveryFile(uid, cid, record.message.id), record);
  } catch (error) {
    releaseQueuedMessage(uid, cid, record.message.id);
    throw error;
  }
}

export function updateQueuedMessage(uid: string, cid: string, record: QueuedMessageRecovery): void {
  writeJsonSync(recoveryFile(uid, cid, record.message.id), record);
  active.get(key(uid, cid))?.set(record.message.id, record.recipient);
}

export async function markQueuedMessagePublishing(uid: string, cid: string, message: GroupMessage): Promise<void> {
  const recipient = active.get(key(uid, cid))?.get(message.id);
  if (recipient) await writeJson(recoveryFile(uid, cid, message.id), {
    message: { ...message, to: [recipient.id] }, recipient, publishing: true,
  });
}

export function releaseQueuedMessage(uid: string, cid: string, id: string): void {
  const scope = key(uid, cid);
  const ids = active.get(scope);
  ids?.delete(id);
  if (!ids?.size) active.delete(scope);
}

export async function forgetQueuedMessage(uid: string, cid: string, id: string): Promise<void> {
  await fsp.rm(recoveryFile(uid, cid, id), { force: true });
  releaseQueuedMessage(uid, cid, id);
}

async function recoveryFiles(uid: string, cid: string): Promise<string[]> {
  try { return await fsp.readdir(queuedMessageRecoveryDir(uid, cid)); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

/** Reconcile uncertain writes against durable user message IDs only. */
export async function publishedQueuedMessageIds(uid: string, cid: string, ids: Iterable<string>): Promise<Set<string>> {
  const publishing = new Set(ids);
  const published = new Set<string>();
  if (publishing.size) {
    const historyFile = conversationMessageReadFile(uid, cid);
    let cursor: number | null | undefined;
    try {
      do {
        const page = await readJsonlPageWithOffsets(historyFile, 256, cursor, {
          strict: true, skipInvalidRecords: true, project: messageIdentity,
        });
        for (const { record: id } of page.entries) if (publishing.delete(id)) published.add(id);
        cursor = page.nextCursor;
      } while (cursor !== null && publishing.size);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return published;
}

export async function listQueuedMessageRecoveries(uid: string, cid: string, files?: string[]): Promise<QueuedMessageRecovery[]> {
  const ids = (files ?? await recoveryFiles(uid, cid)).filter(name => /^[0-9a-f]{12}\.json$/.test(name))
    .map(name => name.slice(0, -5)).filter(id => !isActiveQueuedMessage(uid, cid, id));
  if (!ids.length) return [];
  const recovered: QueuedMessageRecovery[] = [];
  for (const id of ids) {
    if (isActiveQueuedMessage(uid, cid, id)) continue;
    const record = await readJson<QueuedMessageRecovery>(recoveryFile(uid, cid, id));
    if (record?.message?.id === id && record.message.from === 'user' && typeof record.message.ts === 'string'
        && typeof record.message.text === 'string' && Array.isArray(record.message.to)
        && record.message.to.length === 1 && record.message.to[0] === record.recipient?.id
        && (record.recipient.kind === 'commander' || record.recipient.kind === 'agent')
        && !isActiveQueuedMessage(uid, cid, id)) recovered.push(record);
  }
  // Ordinary queued items need no history reads. Reconcile only if the
  // previous process reached the publication boundary and left its snapshot.
  const publishing = recovered.filter(record => record.publishing).map(record => record.message.id);
  let published: Set<string>;
  try {
    published = await publishedQueuedMessageIds(uid, cid, publishing);
  } catch (error) {
    log.warn('queued message history reconciliation failed', { cid: maskId(cid), error: logErrorSummary(error) });
    return recovered.filter(record => !record.publishing && !isActiveQueuedMessage(uid, cid, record.message.id));
  }
  for (const id of published) {
    try { await forgetQueuedMessage(uid, cid, id); }
    catch (error) {
      log.warn('published queued recovery cleanup failed', { cid: maskId(cid), error: logErrorSummary(error) });
    }
  }
  return recovered.filter(({ message }) => !published.has(message.id) && !isActiveQueuedMessage(uid, cid, message.id))
    .sort((a, b) => a.message.ts.localeCompare(b.message.ts));
}

export async function purgeQueuedMessageRecoveries(uid: string, cid: string): Promise<void> {
  active.delete(key(uid, cid));
  activePlans.delete(key(uid, cid));
  await fsp.rm(queuedMessageRecoveryDir(uid, cid), { recursive: true, force: true });
}
