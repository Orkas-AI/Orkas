/** Account-bound memory writes for the tool, CLI bridge, reflection, IPC and
 * Agent editor. Each current entry records its writer. Entries outside the
 * resident index remain available through list, search and export.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { addEntry, removeEntry, replaceEntry, applyMemoryBatch, type MemoryOpResult, type MemoryScope, type WriteMeta } from './memory';
import { projectMemoryFile, userLocalConfigDir } from '../paths';
import { getActiveUserId } from './users';
import { isFeatureEnabledForUser } from './metacognition';
import { fileEditLock } from '../util/locks';

/** Who asked for a write: Commander or another native Agent through
 * `cross_session_memory`, an external CLI Agent through the bridge, or
 * Commander's background reflection. Page, import and Agent-editor saves
 * pass none; they own their own result events. */
export type MemoryModelWriter = 'commander' | 'agent' | 'cli' | 'reflection';

interface WriteOptions {
  signal?: AbortSignal;
  modelWriter?: MemoryModelWriter;
}

function writeMeta(opts: WriteOptions): WriteMeta {
  const author: WriteMeta['author'] = opts.modelWriter === 'commander' ? 'commander'
    : opts.modelWriter === 'reflection' ? 'reflection'
    : opts.modelWriter ? 'agent' : 'user';
  return { author };
}

function cancelledWrite(): MemoryOpResult {
  // An old IPC/tool reply must not carry the previous account's memory into
  // the newly active account's view.
  return { ok: false, error: 'memory write cancelled', entries: [], usage: { current: 0, limit: 0 } };
}

function canWrite(uid: string, opts: WriteOptions): boolean {
  return !opts.signal?.aborted && getActiveUserId() === uid
    && (opts.modelWriter !== 'reflection' || isFeatureEnabledForUser(uid));
}

function write(uid: string, target: MemoryScope, opts: WriteOptions, op: () => MemoryOpResult): Promise<MemoryOpResult> {
  if (!canWrite(uid, opts)) return Promise.resolve(cancelledWrite());
  if (typeof target === 'object' && 'project' in target) {
    // Serialize project edits and recheck ownership after waiting for the lock.
    return fileEditLock(projectMemoryFile(uid, target.project)).runExclusive(() => {
      if (!canWrite(uid, opts)) return cancelledWrite();
      return op();
    }).then(saved => getActiveUserId() === uid ? saved : cancelledWrite());
  }
  return Promise.resolve(op());
}

export async function addMemoryEntry(uid: string, target: MemoryScope, content: string, opts: WriteOptions = {}): Promise<MemoryOpResult> {
  return write(uid, target, opts, () => addEntry(uid, target, content, writeMeta(opts)));
}

export async function replaceMemoryEntry(
  uid: string, target: MemoryScope, oldText: string, content: string, opts: WriteOptions = {},
): Promise<MemoryOpResult> {
  return write(uid, target, opts, () => replaceEntry(uid, target, oldText, content, writeMeta(opts)));
}

export async function removeMemoryEntry(uid: string, target: MemoryScope, oldText: string, opts: WriteOptions = {}): Promise<MemoryOpResult> {
  return write(uid, target, opts, () => removeEntry(uid, target, oldText, writeMeta(opts)));
}

export async function batchMemoryEntries(
  uid: string, target: MemoryScope, expectedRevision: unknown, operations: unknown, opts: WriteOptions = {},
): Promise<MemoryOpResult> {
  const active = () => canWrite(uid, opts);
  if (!active()) return cancelledWrite();
  const commit = () => active() ? applyMemoryBatch(uid, target, expectedRevision, operations, active, writeMeta(opts)) : cancelledWrite();
  const saved = typeof target === 'object' && 'project' in target
    ? await fileEditLock(projectMemoryFile(uid, target.project)).runExclusive(commit)
    : commit();
  if (getActiveUserId() !== uid) return cancelledWrite();
  return saved;
}

/** Delete the local state of the retired automatic maintenance: its schedule
 *  file and recovery copies (private memory text). Canonical memory is untouched. */
export async function removeRetiredMemoryMaintenanceState(uid: string): Promise<void> {
  const root = userLocalConfigDir(uid);
  await fs.promises.rm(path.join(root, 'memory-backups'), { recursive: true, force: true });
  await fs.promises.rm(path.join(root, 'memory-maintenance.json'), { force: true });
}
