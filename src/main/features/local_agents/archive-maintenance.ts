/** Worker-side proof for CLI event logs that predate cleanup at reply commit. */
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { localAgentRunDir, projectChatsDir, userChatsDir, userLocalAgentRunsDir, userProjectsDir, userRoot } from '../../paths';
import { localIsoAt, readJsonlPageWithOffsets, safeId } from '../../storage';
import { assertLocalImportTarget } from '../../util/file-import';
import { isLocalAgentRunId, readRunArchiveMeta, type CompletedRunArchive, type RunMeta } from './persist';
import type { GroupMessage } from '../group_chat/visibility';

export type OldCliRunArchive = CompletedRunArchive & { started: number; ended: number };
export type OldCliArchiveInventory = { runIds: string[]; sources: Map<string, string | null> };

async function directoryEntries(file: string): Promise<fs.Dirent[]> {
  try { return await fsp.readdir(file, { withFileTypes: true }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
}

export async function listOldCliArchiveInventory(uid: string): Promise<OldCliArchiveInventory> {
  if (!safeId(uid) || !fs.lstatSync(userRoot(uid), { throwIfNoEntry: false })?.isDirectory()) {
    return { runIds: [], sources: new Map() };
  }
  const root = userLocalAgentRunsDir(uid);
  await assertLocalImportTarget(userRoot(uid), root);
  const runIds = (await directoryEntries(root)).filter(entry => entry.isDirectory() && isLocalAgentRunId(entry.name))
    .map(entry => entry.name);
  const sources = new Map<string, string | null>();
  if (runIds.length) {
    const projects = (await directoryEntries(userProjectsDir(uid))).filter(entry => entry.isDirectory() && safeId(entry.name));
    for (const dir of [userChatsDir(uid), ...projects.map(entry => projectChatsDir(uid, entry.name))]) {
      for (const entry of await directoryEntries(dir)) {
        if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
        const cid = entry.name.slice(0, -6);
        if (safeId(cid)) sources.set(cid, sources.has(cid) ? null : path.join(dir, entry.name));
      }
    }
  }
  return { runIds, sources };
}

export type FinishedArchive = { runId: string; cid: string; ended: number };
export type ArchiveBatch = { runs: OldCliRunArchive[]; finished: FinishedArchive[] };

// Accept the exact local catalog and UTC run timestamp formats. Date.parse
// alone normalizes impossible dates and accepts bare numbers as years.
export function archiveTime(value: unknown): number {
  if (typeof value !== 'string') return NaN;
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return NaN;
  if (value === localIsoAt(time)) return time;
  const utc = new Date(time).toISOString();
  return value === utc || value === utc.replace('.000Z', 'Z') ? time : NaN;
}

export function finishedArchive(meta?: RunMeta): FinishedArchive | undefined {
  if (!meta || !safeId(meta.cid) || !safeId(meta.agentId) || !safeId(meta.cli)
      || !['completed', 'failed', 'cancelled', 'timeout', 'missing_cli'].includes(meta.status || '')) return;
  const ended = archiveTime(meta.endedAt);
  if (archiveTime(meta.startedAt) <= ended) return { runId: meta.runId, cid: meta.cid, ended };
}

export async function readOldCliArchiveBatch(uid: string, runIds: string[]): Promise<ArchiveBatch> {
  const finished: FinishedArchive[] = [];
  const runs: OldCliRunArchive[] = [];
  for (const runId of runIds) {
    try {
      const meta = await readRunArchiveMeta(uid, runId);
      const candidate = finishedArchive(meta);
      if (candidate) finished.push(candidate);
      if (meta?.status !== 'completed' || !safeId(meta.cid) || !safeId(meta.agentId) || !safeId(meta.currentMessageId)) continue;
      const events = path.join(localAgentRunDir(uid, runId), 'events.jsonl');
      if (!fs.lstatSync(events, { throwIfNoEntry: false })?.isFile()) continue;
      const started = Date.parse(meta.startedAt);
      const ended = Date.parse(meta.endedAt || '');
      if (!(started <= ended)) continue;
      runs.push({ runId, cid: meta.cid, agentId: meta.agentId, currentMessageId: meta.currentMessageId!, started, ended });
    } catch { /* Incomplete or inaccessible archives are retained. */ }
  }
  return { runs, finished };
}

const RECEIPT_FIELDS = new Set(['id', 'from', 'ts', 'ts_ms', 'turn_end', 'source_message_id',
  'system_kind', 'deleted_at', 'failure_kind']);
const MAX_REPLY_PROOF_BYTES = 8 * 1024 * 1024;

export type CliTranscriptIdentity = Pick<fs.Stats, 'dev' | 'ino' | 'size' | 'mtimeMs' | 'ctimeMs'>;
export type OldCliReceiptScan = {
  identity: CliTranscriptIdentity;
  before: number;
  triggers: Map<string, number>;
  receipts: Map<string, { count: number; successAt: number }>;
  interruptedTriggers: Set<string>;
  olderInterruptions: number[];
};
export type OldCliReceiptResult = { remaining?: OldCliReceiptScan;
  confirmed?: { identity: CliTranscriptIdentity; runs: OldCliRunArchive[] } };

function transcriptIdentity({ dev, ino, size, mtimeMs, ctimeMs }: fs.Stats): CliTranscriptIdentity {
  return { dev, ino, size, mtimeMs, ctimeMs };
}

function sameTranscript(now: fs.Stats, original: CliTranscriptIdentity): boolean {
  return now.dev === original.dev && now.ino === original.ino && now.size === original.size
    && now.mtimeMs === original.mtimeMs && now.ctimeMs === original.ctimeMs;
}

export function cliTranscriptUnchanged(file: string, identity: CliTranscriptIdentity): boolean {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  return !!stat && sameTranscript(stat, identity);
}

function successfulFinalReply(row: GroupMessage): boolean {
  return row.turn_end === true && !row.deleted_at && !row.failure_kind && !!row.process?.some(item => {
    const event = item?.event;
    const data = event?.data as Record<string, unknown> | undefined;
    return event?.stream === 'runtime' && data?.phase === 'end' && data.status === 'success';
  });
}

/** Traverse the real transcript once in pages. A later successful retry must
 * never erase evidence already associated with an interruption. */
export async function verifySettledCliArchives(
  uid: string, source: string, runs: OldCliRunArchive[], previous?: OldCliReceiptScan,
): Promise<OldCliReceiptResult> {
  await assertLocalImportTarget(userRoot(uid), source);
  const stat = await fsp.lstat(source);
  if (!stat.isFile() || (previous && !sameTranscript(stat, previous.identity))) return {};
  const matches = new Map<string, OldCliRunArchive | null>();
  const triggerIds = new Set<string>();
  const key = (actor: string, trigger: string) => `${actor}\0${trigger}`;
  for (const run of runs) {
    const identity = key(run.agentId, run.currentMessageId);
    matches.set(identity, matches.has(identity) ? null : run);
    triggerIds.add(run.currentMessageId);
  }
  const scan: OldCliReceiptScan = previous ?? { identity: transcriptIdentity(stat), before: stat.size,
    triggers: new Map(), receipts: new Map(), interruptedTriggers: new Set(), olderInterruptions: [] };
  const { triggers, receipts, interruptedTriggers, olderInterruptions } = scan;
  const page = await readJsonlPageWithOffsets<GroupMessage>(source, 32, scan.before, {
    strict: true,
    project: { fields: RECEIPT_FIELDS, record: record => record as GroupMessage },
  });
  let end = scan.before;
  for (const { record: row, start } of page.entries.reverse()) {
    const bytes = end - start;
    end = start;
    if (!row || typeof row !== 'object') continue;
    const precise = typeof row.ts_ms === 'number' && Number.isFinite(row.ts_ms);
    const time = precise ? row.ts_ms! : Date.parse(row.ts);
    if (triggerIds.has(row.id)) triggers.set(row.id, triggers.has(row.id) || row.deleted_at ? NaN : time);
    if (row.system_kind === 'reply_interrupted') {
      if (row.source_message_id && triggerIds.has(row.source_message_id)) interruptedTriggers.add(row.source_message_id);
      // Older notices can have whole-second timestamps and no trigger ID.
      else if (!row.source_message_id) olderInterruptions.push(Number.isFinite(time) ? time + (precise ? 0 : 999) : Infinity);
    }
    if (!row.turn_end || !row.source_message_id) continue;
    const identity = key(row.from, row.source_message_id);
    if (!matches.get(identity)) continue;
    const entry = receipts.get(identity) ?? { count: 0, successAt: NaN };
    entry.count++;
    if (!triggers.has(row.source_message_id) && !row.deleted_at && !row.failure_kind && bytes <= MAX_REPLY_PROOF_BYTES) {
      const reply = await readJsonlPageWithOffsets<GroupMessage>(source, 1, start + bytes, { strict: true });
      if (reply.entries[0]?.start === start && successfulFinalReply(reply.entries[0].record)) entry.successAt = time;
    }
    receipts.set(identity, entry);
  }
  if (page.nextCursor !== null) {
    scan.before = page.nextCursor;
    return { remaining: scan };
  }

  const confirmed: OldCliRunArchive[] = [];
  for (const [identity, run] of matches) {
    if (!run) continue;
    const reply = receipts.get(identity);
    const trigger = triggers.get(run.currentMessageId);
    if (trigger === undefined || !(trigger <= run.started) || reply?.count !== 1 || !(run.ended <= reply.successAt)
        || interruptedTriggers.has(run.currentMessageId)
        || olderInterruptions.some(time => !Number.isFinite(time) || (time >= run.started && time <= reply.successAt + 999))) continue;
    confirmed.push(run);
  }
  return { confirmed: { identity: scan.identity, runs: confirmed } };
}
