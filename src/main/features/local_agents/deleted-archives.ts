/** Local-only maintenance worker. A missing transcript is never deletion evidence. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { localAgentRunDir, projectChatsDir, userChatsDir, userConversationMovesDir, userProjectsDir, userRecycleDir, userRoot,
  userSyncConflictsDir, userSyncRecycleDir } from '../../paths';
import { safeId } from '../../storage';
import { assertLocalImportTarget } from '../../util/file-import';
import { readRetainedConversationIds } from '../recycle_bin';
import { archiveTime, finishedArchive, type FinishedArchive } from './archive-maintenance';
import { isLocalAgentRunId, readRunArchiveMeta } from './persist';

function stamp(file: string): string {
  const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!stat) return '';
  if (!stat.isDirectory() && !stat.isFile()) throw new Error('Unsafe archive ownership path');
  return [stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join('/');
}

/** Track changes to directory membership as well as in-place catalog writes.
 * Keep one inventory on the worker, never a lock on foreground restore/sync. */
async function deletionProof(uid: string) {
  const root = userRoot(uid);
  const observed = new Map<string, string>();
  function observe(file: string) {
    const version = stamp(file);
    observed.set(path.relative(root, file), version);
    return version;
  }
  const unchanged = () => {
    const current = userRoot(uid);
    if (!fs.lstatSync(current).isDirectory()) return false;
    for (const [rel, version] of observed) if (stamp(path.join(current, rel)) !== version) return false;
    return true;
  };
  if (!fs.lstatSync(root).isDirectory()) return;
  const projects = userProjectsDir(uid);
  const moves = userConversationMovesDir(uid);
  const conflicts = userSyncConflictsDir(uid);
  for (const dir of [projects, moves, conflicts, userRecycleDir(uid), userSyncRecycleDir(uid)]) {
    await assertLocalImportTarget(root, dir);
    observe(dir);
  }
  // An unresolved sync choice may republish a conversation.
  if (stamp(conflicts) && fs.readdirSync(conflicts, { withFileTypes: true }).some(e => e.isDirectory() || e.isSymbolicLink())) return;
  const roots = [userChatsDir(uid)];
  for (const entry of stamp(projects) ? fs.readdirSync(projects, { withFileTypes: true }) : []) {
    if (entry.isSymbolicLink()) return;
    if (entry.isDirectory() && safeId(entry.name)) roots.push(projectChatsDir(uid, entry.name));
  }
  const retained = await readRetainedConversationIds(uid, observe);
  for (const name of stamp(moves) ? fs.readdirSync(moves) : []) {
    if (name.endsWith('.json')) {
      observe(path.join(moves, name));
      retained.add(name.slice(0, -5));
    }
  }
  const deleted = new Map<string, number>();
  for (const dir of roots) {
    await assertLocalImportTarget(root, dir);
    if (!observe(dir)) continue;
    for (const name of fs.readdirSync(dir)) {
      const cid = name.endsWith('.jsonl') ? name.slice(0, -6) : name;
      if (safeId(cid)) retained.add(cid);
    }
    // Inspect raw rows before alias resolution. Run metadata has no project
    // identity, so a live or duplicate row in ANY layout must win.
    const index = path.join(dir, '_index.json');
    if (!observe(index)) continue;
    const raw = JSON.parse(fs.readFileSync(index, 'utf8'));
    const rows = Array.isArray(raw) ? raw : raw?.items;
    if (!Array.isArray(rows)) return;
    for (const row of rows) {
      const cid = row?.conversation_id;
      if (!safeId(cid)) return;
      const time = archiveTime(row.deleted_at);
      if (!Number.isFinite(time) || time > Date.now() || deleted.has(cid)) retained.add(cid);
      else deleted.set(cid, time);
    }
  }
  for (const cid of retained) deleted.delete(cid);
  return { uid, deleted, unchanged };
}

// The bridge leaves its generated config here after close. An environment
// file or any other unexpected entry may still belong to an open bridge.
const ownedFiles = ['events.jsonl', 'prompt.txt', 'output.txt', 'orkas-mcp-config.json', 'meta.json'];

function removeArchive(dir: string, version: string): boolean {
  if (!fs.lstatSync(dir).isDirectory() || stamp(path.join(dir, 'meta.json')) !== version) return false;
  const files = fs.readdirSync(dir);
  if (!files.includes('meta.json')) return false;
  for (const name of files) {
    if (!ownedFiles.includes(name)) return false;
    const stat = fs.lstatSync(path.join(dir, name));
    if (!stat.isFile() || stat.nlink !== 1) return false;
  }
  // Leave the receipt until last so a partial failure can be retried.
  for (const name of ownedFiles) if (files.includes(name)) fs.unlinkSync(path.join(dir, name));
  fs.rmdirSync(dir);
  return true;
}

let proof: Awaited<ReturnType<typeof deletionProof>>;

/** Null defers this sweep on incomplete evidence instead of retrying a broken
 * catalog for each remaining batch. A later sweep can recover after repair. */
export type DeletedArchiveResult = number | 'prepared' | null;
export async function purgeDeletedArchives(uid: string, batch: FinishedArchive[]): Promise<DeletedArchiveResult> {
  if (!safeId(uid)) return null;
  try {
    if (proof?.uid !== uid || !proof.unchanged()) {
      proof = await deletionProof(uid);
      // Recheck foreground activity after the potentially slow ownership scan.
      // A negative inventory is valid for this sweep only. In particular,
      // Windows can retain the directory timestamp after a move is repaired.
      if (!proof?.deleted.size) {
        proof = undefined;
        return null;
      }
      return 'prepared';
    }
    const ready: Array<{ dir: string; version: string; cid: string }> = [];
    for (const run of batch) {
      const deletedAt = proof.deleted.get(run.cid);
      if (!deletedAt || run.ended > deletedAt || !isLocalAgentRunId(run.runId)) continue;
      try {
        const dir = localAgentRunDir(uid, run.runId);
        const version = stamp(path.join(dir, 'meta.json'));
        const now = finishedArchive(await readRunArchiveMeta(uid, run.runId));
        if (now && now.cid === run.cid && now.ended === run.ended) ready.push({ dir, version, cid: run.cid });
      } catch { /* Keep incomplete archives. */ }
    }
    if (!ready.length) return 0;
    if (!proof.unchanged()) return null;
    let removed = 0;
    for (const { dir, version, cid } of ready) {
      try {
        if (stamp(path.join(userConversationMovesDir(uid), cid + '.json'))) continue;
        if (removeArchive(dir, version)) removed++;
      }
      catch { /* A busy or replaced file is left for the next idle sweep. */ }
    }
    return removed;
  } catch {
    proof = undefined;
    return null;
  }
}
