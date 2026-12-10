/** Local-only source versions. Durable notebooks/batches own retention, not model
 * replies or queue status. Full files never enter crop input/attachment roots.
 * Callers authorize account/conversation/project before and after asynchronous work.
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { Semaphore, withTimeout } from 'async-mutex';
import { userLocalRoot, userRegionQuestionSourcesDir } from '../../paths';
import { genId12, safeId, writeBytesAtomic, writeJson } from '../../storage';
import { fileEditLock } from '../../util/locks';
import { isPathAllowed } from '../../util/path-sandbox';
import { createDraft, canLocateRegion, RegionStateError, type RegionSource } from './region-question-state';
import { REGION_DOCUMENT_MAX_BYTES } from './region-question-document';
import { retainedSnapshotSources } from './region-question-store';
import { conversationLayout } from '../../util/project-layout';

export const REGION_SNAPSHOT_ACCOUNT_BYTES = 2 * 1024 * 1024 * 1024;
export const REGION_SNAPSHOT_ACCOUNT_LIMIT = 256;
const MAX_ENTRIES = 5000;
const slots = new Semaphore(2);
let admitted = 0;
function fail(code: string): never { throw new RegionStateError(code); }
export function snapshotKey(source: RegionSource): string {
  createDraft(source);
  return createHash('sha256').update(JSON.stringify([source.fileId, source.contentHash,
    source.layoutHash, source.rendererVersion, source.format])).digest('hex');
}
function root(uid: string, cid: string) {
  if (!safeId(uid) || !safeId(cid)) fail('invalid_owner');
  return path.join(userRegionQuestionSourcesDir(uid, cid), 'snapshots');
}
// source.json holds the descriptor even when the document itself is JSON.
function documentName(extension: string): string {
  return extension === '.json' ? 'document.json' : 'source' + extension;
}
function marker(uid: string, source: RegionSource) {
  return path.join(conversationLayout(uid, source.conversationId).groupDir, 'region-questions', `snapshot-${snapshotKey(source)}.json`);
}
function samePath(a: string, b: string): boolean {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}
async function checkedRoot(uid: string, cid: string): Promise<string> {
  const real = await fs.realpath(root(uid, cid));
  const expected = path.join(await fs.realpath(userLocalRoot(uid)), 'region-question-sources', cid, 'snapshots');
  // Resolve Windows account-root aliases, but reject redirected cache subtrees.
  if (!samePath(real, expected)) fail('permission_denied');
  return real;
}
export function withSnapshotLifetime<T>(uid: string, cid: string, action: () => Promise<T>): Promise<T> {
  return fileEditLock(root(uid, cid)).runExclusive(action);
}
/** Bound both memory-heavy verification and waiting callers, not only copying. */
export async function withSnapshotAdmission<T>(action: () => Promise<T>): Promise<T> {
  if (admitted >= 8) fail('document_limit');
  admitted++;
  try { return await withTimeout(slots, 30_000, new RegionStateError('document_limit')).runExclusive(action); }
  finally { admitted--; }
}
async function secureRoot(uid: string, cid: string): Promise<string> {
  const target = root(uid, cid);
  await fs.mkdir(target, { recursive: true, mode: 0o700 });
  return checkedRoot(uid, cid);
}
async function json(file: string): Promise<any> {
  const h = await fs.open(file, 'r');
  try {
    const stat = await h.stat();
    if (!stat.isFile() || stat.size > 32768) fail('invalid_record');
    const bytes = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await h.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== stat.size) fail('invalid_record');
    return JSON.parse(bytes.subarray(0, bytesRead).toString('utf8'));
  } finally { await h.close(); }
}
export interface PinnedSource { source: RegionSource; originalPath: string; path: string }
/** Must run under the lifetime lock. A present but corrupt publication never
 * falls back to the original file. Atomic directory rename is the commit point. */
async function pinned(uid: string, source: RegionSource): Promise<PinnedSource | undefined> {
  const base = root(uid, source.conversationId), dir = path.join(base, snapshotKey(source));
  try { await fs.lstat(dir); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
      // A durable pin cannot silently revert to an original file when the
      // local copy is lost (including another device without that local data).
      try { await fs.lstat(marker(uid, source)); }
      catch (missing) { if ((missing as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw missing; }
      return fail('source_unavailable');
    }
    throw e;
  }
  const physicalBase = await checkedRoot(uid, source.conversationId), physical = await fs.realpath(dir);
  if (!isPathAllowed(physicalBase, [await fs.realpath(userLocalRoot(uid))])
    || !isPathAllowed(physical, [physicalBase]) || (await fs.lstat(dir)).isSymbolicLink()) fail('permission_denied');
  const value = await json(path.join(dir, 'source.json'));
  if (value?.version !== 1 || !canLocateRegion(source, value.source)
    || typeof value.originalPath !== 'string' || !path.isAbsolute(value.originalPath)
    || typeof value.extension !== 'string' || !/^\.[a-z0-9]{1,12}$/.test(value.extension)) fail('invalid_record');
  const file = path.join(dir, documentName(value.extension));
  if ((await fs.lstat(file)).isSymbolicLink() || !isPathAllowed(await fs.realpath(file), [physical])) fail('permission_denied');
  return { source, originalPath: value.originalPath, path: file };
}
export function readPinnedSource<T>(uid: string, source: RegionSource,
  read: (pin: PinnedSource | undefined) => Promise<T>): Promise<T> {
  return withSnapshotLifetime(uid, source.conversationId, async () => read(await pinned(uid, source)));
}
async function verifyPinnedBytes(pin: PinnedSource): Promise<void> {
  const handle = await fs.open(pin.path, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > REGION_DOCUMENT_MAX_BYTES) fail('document_limit');
    const hash = createHash('sha256'), chunk = Buffer.alloc(1024 * 1024);
    let total = 0;
    while (true) {
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (!bytesRead) break;
      total += bytesRead;
      if (total > REGION_DOCUMENT_MAX_BYTES) fail('document_limit');
      hash.update(chunk.subarray(0, bytesRead));
    }
    if (total !== stat.size || hash.digest('hex') !== pin.source.contentHash) fail('source_changed');
  } finally { await handle.close(); }
}
async function entries(dir: string): Promise<import('node:fs').Dirent[]> {
  const result: import('node:fs').Dirent[] = [];
  try {
    for await (const entry of await fs.opendir(dir)) {
      if (result.length >= MAX_ENTRIES) fail('document_limit');
      result.push(entry);
    }
  } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
  return result;
}
/** Conservative accounting, bounded by inventory limits, once per new version.
 * Publication is serialized account-wide, so simultaneous batches cannot evade
 * the disk budget. Cleanup can only reduce this observed usage. */
async function accountUsage(uid: string) {
  const parent = path.dirname(userRegionQuestionSourcesDir(uid, 'inventory'));
  let bytes = 0, count = 0, visited = 0;
  for (const conv of await entries(parent)) {
    if (!conv.isDirectory()) continue;
    const base = path.join(parent, conv.name, 'snapshots');
    const physical = await checkedRoot(uid, conv.name).catch((e: NodeJS.ErrnoException) => {
      if (e.code === 'ENOENT') return undefined;
      throw e;
    });
    if (!physical) continue;
    if (!isPathAllowed(physical, [await fs.realpath(userLocalRoot(uid))])) fail('permission_denied');
    for (const version of await entries(base)) {
      if (++visited > MAX_ENTRIES) fail('document_limit');
      if (!version.isDirectory()) continue;
      count++;
      if (count >= REGION_SNAPSHOT_ACCOUNT_LIMIT) return { bytes, count };
      for (const file of await entries(path.join(base, version.name))) {
        if (file.isSymbolicLink()) fail('permission_denied');
        if (file.isFile()) bytes += (await fs.stat(path.join(base, version.name, file.name))).size;
      }
    }
  }
  return { bytes, count };
}
/** Caller keeps its seal/record commit inside this critical section. A crash
 * before seal leaves a collectable publication, never an accepted unpinned job. */
export async function pinAndCommit<T>(uid: string, source: RegionSource, originalPath: string,
  bytes: Buffer, guard: () => void, commit: () => Promise<T>): Promise<T> {
  return fileEditLock(path.join(userLocalRoot(uid), 'region-snapshot-budget')).runExclusive(() =>
    withSnapshotLifetime(uid, source.conversationId, async () => {
      guard();
      const base = await secureRoot(uid, source.conversationId);
      const existing = await pinned(uid, source);
      if (existing) await verifyPinnedBytes(existing);
      if (!existing) {
        if (!bytes.length || bytes.length > REGION_DOCUMENT_MAX_BYTES) fail('document_limit');
        if (createHash('sha256').update(bytes).digest('hex') !== source.contentHash) fail('source_changed');
        const extension = path.extname(originalPath).toLowerCase();
        if (!/^\.[a-z0-9]{1,12}$/.test(extension)) fail('unsupported_document');
        const usage = await accountUsage(uid);
        if (usage.count >= REGION_SNAPSHOT_ACCOUNT_LIMIT || usage.bytes + bytes.length + 32768 > REGION_SNAPSHOT_ACCOUNT_BYTES) fail('document_limit');
        const stage = path.join(base, 'pending-' + genId12());
        await fs.mkdir(stage, { mode: 0o700 });
        try {
          await writeBytesAtomic(path.join(stage, documentName(extension)), bytes);
          await writeJson(path.join(stage, 'source.json'), { version: 1, source, originalPath, extension });
          guard();
          await fs.rename(stage, path.join(base, snapshotKey(source)));
        } finally { await fs.rm(stage, { recursive: true, force: true }); }
      }
      guard();
      await writeJson(marker(uid, source), { version: 1, source },
        { shouldCommit: () => { guard(); return true; } });
      guard();
      return commit();
    }));
}
/** No age/status heuristic: all durable drafts and batches, including failed,
 * cancelled and completed history, retain their version. Invalid inventory
 * aborts collection. Readers/publishers and conversation purge share this lock. */
export async function collectSourceSnapshots(uid: string, cid: string, guard: () => void): Promise<void> {
  await withSnapshotLifetime(uid, cid, async () => {
    guard();
    const retained = new Set((await retainedSnapshotSources(uid, cid)).map(snapshotKey));
    const base = root(uid, cid);
    const physical = await checkedRoot(uid, cid).catch((e: NodeJS.ErrnoException) => {
      if (e.code === 'ENOENT') return undefined;
      throw e;
    });
    if (!physical) return;
    if (!isPathAllowed(physical, [await fs.realpath(userLocalRoot(uid))])) fail('permission_denied');
    const candidates = await entries(base);
    guard();
    for (const entry of candidates) {
      if (!entry.isDirectory() || (!/^pending-[A-Za-z0-9_-]+$/.test(entry.name) && !/^[a-f0-9]{64}$/.test(entry.name))) continue;
      if (retained.has(entry.name)) continue;
      guard();
      await fs.rm(path.join(base, entry.name), { recursive: true, force: true });
      if (/^[a-f0-9]{64}$/.test(entry.name)) {
        await fs.rm(path.join(conversationLayout(uid, cid).groupDir, 'region-questions', `snapshot-${entry.name}.json`), { force: true });
      }
    }
  });
}
