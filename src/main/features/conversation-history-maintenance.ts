import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { createLogger } from '../logger';
import { localAgentRunDir, userCloudRoot, userConversationHistoryCacheDir, userLocalAgentRunsDir, userRoot } from '../paths';
import { isBootAdmissionIdle, scheduleBootBackground } from '../util/boot_init';
import { resolveCloudRelPath } from '../util/cloud-path';
import { assertLocalImportTarget } from '../util/file-import';
import { logErrorSummary } from '../util/log-redact';
import { conversationHistoryCacheKey, purgeConversationHistoryCache } from './conversation_history_cache';
import { historyRequest } from './conversation-history-client';
import { isTaskTranscriptPath, readTaskDeletionSnapshot } from './conversation_deletions';
import { isLocalAgentRunId, type CompletedRunArchive } from './local_agents/persist';
import type { ArchiveBatch, FinishedArchive, OldCliArchiveInventory, OldCliReceiptResult, OldCliRunArchive } from './local_agents/archive-maintenance';
import type { DeletedArchiveResult } from './local_agents/deleted-archives';

const log = createLogger('history-cache-maintenance');

export async function purgeMissingConversationHistoryCache(userId: string, sourceFile: string): Promise<boolean> {
  try {
    return await purgeConversationHistoryCache(userId, sourceFile, { onlyIfSourceMissing: true });
  } catch (error) {
    log.warn('could not reclaim conversation history cache', logErrorSummary(error));
    return false;
  }
}

export function queueCompletedRunEventCleanup(userId: string, run: CompletedRunArchive): void {
  if (!isLocalAgentRunId(run.runId)) return;
  void historyRequest({ kind: 'cli-events-purge', userId, sourceFile: localAgentRunDir(userId, run.runId), cliArchive: run })
    .catch(error => log.warn('could not reclaim completed CLI event log', logErrorSummary(error)));
}

/** Yield between worker requests so boot maintenance can resume the same
 * inventory later without scanning the archive roots again. */
export async function* reclaimOldCliEventArchives(userId: string, deletedOnly = false): AsyncGenerator<number> {
  const base = { userId, sourceFile: userLocalAgentRunsDir(userId) };
  const { runIds, sources } = await historyRequest<OldCliArchiveInventory>({ ...base, kind: 'cli-archive-inventory' });
  yield 0;
  const groups = new Map<string, OldCliRunArchive[]>();
  const candidates: FinishedArchive[] = [];
  const batchSize = 32;
  for (let index = 0; index < runIds.length; index += batchSize) {
    const { runs, finished } = await historyRequest<ArchiveBatch>({ ...base, kind: 'cli-archive-batch',
      cliArchiveIds: runIds.slice(index, index + batchSize) });
    for (const run of finished) if (!sources.has(run.cid)) candidates.push(run);
    for (const run of deletedOnly ? [] : runs) {
      const source = sources.get(run.cid);
      if (!source) continue;
      const group = groups.get(source);
      if (group) group.push(run);
      else groups.set(source, [run]);
    }
    yield 0;
  }
  for (const [cliTranscript, cliArchives] of groups) {
    let result: OldCliReceiptResult = {};
    try {
      do {
        result = await historyRequest<OldCliReceiptResult>({
          ...base, kind: 'cli-archive-verify', cliTranscript, cliArchives, cliReceiptScan: result.remaining,
        });
        yield 0;
      } while (result.remaining);
      if (result.confirmed) {
        for (const cliArchive of result.confirmed.runs) {
          const removed = await historyRequest<boolean>({ kind: 'cli-events-purge', userId,
            sourceFile: localAgentRunDir(userId, cliArchive.runId), cliArchive, cliTranscript,
            cliTranscriptIdentity: result.confirmed.identity });
          yield removed ? 1 : 0;
        }
      }
    } catch {
      // An unreadable or replaced transcript supplies no proof for cleanup.
      yield 0;
    }
  }
  for (let i = 0; i < candidates.length; i += 16) {
    const purge = () => historyRequest<DeletedArchiveResult>({ ...base, kind: 'cli-deleted-purge',
      cliFinished: candidates.slice(i, i + 16) });
    let count = await purge();
    if (count === 'prepared') {
      yield 0;
      count = await purge();
    }
    // Defer a changing or unreadable catalog instead of continuously rescanning.
    if (typeof count !== 'number') break;
    yield count;
  }
}

const pendingSweeps = new Map<string, { iterator?: AsyncGenerator<number> }>();

/** Coalesce permanent deletes and release the shared disk slot between slices.
 * A deletion during a pass invalidates its inventory for the next slice. */
export function queueDeletedCliArchiveCleanup(uid: string): void {
  const pending = pendingSweeps.get(uid);
  if (pending) { pending.iterator = undefined; return; }
  const job: { iterator?: AsyncGenerator<number> } = {};
  pendingSweeps.set(uid, job);
  function schedule(delay: number) {
    scheduleBootBackground('history:deleted-cli', async signal => {
      try {
        const users = await import('./users');
        const deadline = performance.now() + 250;
        do {
          if (signal?.aborted || !users.hasActiveUser() || users.getActiveUserId() !== uid) break;
          if (!isBootAdmissionIdle()) return schedule(2_000);
          const pass = job.iterator ??= reclaimOldCliEventArchives(uid, true);
          const step = await pass.next();
          if (signal?.aborted) break;
          if (pass !== job.iterator) return schedule(2_000);
          if (step.done) break;
          if (performance.now() >= deadline) return schedule(500);
        } while (true);
      } catch (error) {
        log.warn('CLI archive cleanup deferred', logErrorSummary(error));
      }
      pendingSweeps.delete(uid);
    }, delay, { resourceClass: 'disk' });
  }
  schedule(2_000);
}

/** Recover missed cleanup using durable deletion evidence. A cache key alone
 * cannot distinguish a missing conversation from an old source layout. */
export async function sweepDeletedConversationHistoryCaches(
  userId: string,
  signal?: AbortSignal,
  isIdle: () => boolean = () => true,
): Promise<{ removed: number; paused: boolean }> {
  let removed = 0;
  const shouldStop = () => signal?.aborted || !isIdle();
  const interrupted = () => ({ removed, paused: !signal?.aborted });
  if (shouldStop()) return interrupted();
  const cacheRoot = userConversationHistoryCacheDir(userId);
  const sources = await historyRequest<string[]>({ kind: 'deleted-cache-candidates', userId, sourceFile: cacheRoot });
  for (const sourceFile of sources) {
    // Finish only the already admitted removal when foreground work resumes.
    if (shouldStop()) return interrupted();
    if (await purgeMissingConversationHistoryCache(userId, sourceFile)) removed++;
  }
  return { removed, paused: false };
}

/** Runs on the maintenance worker. Only candidate paths cross back to main. */
export async function findDeletedConversationHistorySources(userId: string): Promise<string[]> {
  const accountRoot = userRoot(userId);
  const cacheRoot = userConversationHistoryCacheDir(userId);
  await assertLocalImportTarget(accountRoot, cacheRoot);
  let entries;
  try { entries = await fs.readdir(cacheRoot, { withFileTypes: true }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
  const cacheKeys = new Set(entries.filter(entry => entry.isDirectory()).map(entry => entry.name));
  if (!cacheKeys.size) return [];

  const candidates = new Set<string>();
  try {
    for (const task of (await readTaskDeletionSnapshot(userId)).values()) {
      if (!task.deletedAt) continue;
      if (task.indexPath) candidates.add(`${path.posix.dirname(task.indexPath)}/${task.cid}.jsonl`);
      for (const rel of Object.keys(task.files || {})) candidates.add(rel);
    }
  } catch (error) {
    log.warn('could not read local task deletions for cache cleanup', logErrorSummary(error));
  }

  const sources: string[] = [];
  for (const rel of candidates) {
    if (!isTaskTranscriptPath(rel) || !cacheKeys.has(conversationHistoryCacheKey(path.join(accountRoot, rel)))) continue;
    try { sources.push(resolveCloudRelPath(userCloudRoot(userId), rel)); }
    catch (error) { log.warn('could not resolve deleted history source', logErrorSummary(error)); }
  }
  return sources;
}
