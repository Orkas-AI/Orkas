import { beforeEach, afterEach, it, expect, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { createHash } from 'node:crypto';
import type { RegionSource, Region } from '../../../../src/main/features/group_chat/region-question-state';
let root: string;
vi.mock('../../../../src/main/paths', () => ({
  userLocalRoot: (uid: string) => path.join(root, uid, 'local'),
  userRegionQuestionSourcesDir: (uid: string, cid: string) => path.join(root, uid, 'local', 'region-question-sources', cid),
}));
vi.mock('../../../../src/main/util/project-layout', () => ({
  conversationLayout: (uid: string, cid: string) => ({ groupDir: path.join(root, uid, 'groups', cid) }),
}));
const uid = 'account-a', cid = 'chat-a';
const bytes = Buffer.from('SELECTED and OUTSIDE source bytes');
const source: RegionSource = { conversationId: cid, fileId: 'file-a', format: 'preview',
  contentHash: createHash('sha256').update(bytes).digest('hex'), layoutHash: 'b'.repeat(64), rendererVersion: 'region-native-v1' };
const region: Region = { id: 'region-a', question: 'Selected only?', page: 1,
  rect: { x: 0, y: 0, width: .5, height: .5 }, evidence: { imageId: 'image-a', imageHash: 'c'.repeat(64) } };
const api = () => import('../../../../src/main/features/group_chat/region-question-snapshots');
const store = () => import('../../../../src/main/features/group_chat/region-question-store');
const guard = () => {};
const base = () => path.join(root, uid, 'local', 'region-question-sources', cid, 'snapshots');
beforeEach(async () => { root = await fs.mkdtemp(path.join(os.tmpdir(), 'orkas-region-pins-')); });
afterEach(async () => { vi.restoreAllMocks(); await fs.rm(root, { recursive: true, force: true }); });
async function seal() {
  const s = await store(), a = await api();
  await s.saveDraftRegion(uid, source, 0, region);
  return a.pinAndCommit(uid, source, path.join(root, 'original.txt'), bytes, guard, () => s.prepareBatch(uid, source, 1));
}
it('persists one source for concurrent seals, restart recovery, cancellation and terminal history', async () => {
  const s = await store(), a = await api();
  await s.saveDraftRegion(uid, source, 0, region);
  const batches = await Promise.all(Array.from({ length: 5 }, () => a.pinAndCommit(uid, source,
    path.join(root, 'original.txt'), bytes, guard, () => s.prepareBatch(uid, source, 1))));
  expect(new Set(batches.map(b => b.id)).size).toBe(1);
  expect(await fs.readdir(base())).toEqual([a.snapshotKey(source)]);
  const batch = batches[0];
  await s.updateAcceptance(uid, cid, batch.id, { status: 'accepted', messageId: batch.id });
  await s.claimBatchItem(uid, cid, batch.id, region.id, 'attempt-a');
  await s.recoverStoredBatch(uid, cid, batch.id);
  expect((await s.loadBatch(uid, cid, batch.id)).items[0].status).toBe('uncertain');
  await s.cancelStoredBatch(uid, cid, batch.id);
  await s.loadDraft(uid, source); // removes accepted sealed draft; batch owns history
  await a.collectSourceSnapshots(uid, cid, guard);
  expect(await a.readPinnedSource(uid, source, async pin => fs.readFile(pin!.path))).toEqual(bytes);
});
it('waits for an actual read, not cancellation, before collecting an unowned source', async () => {
  const a = await api();
  await a.pinAndCommit(uid, source, path.join(root, 'original.txt'), bytes, guard, async () => {});
  let release!: () => void, entered!: () => void;
  const ready = new Promise<void>(r => { entered = r; }), finish = new Promise<void>(r => { release = r; });
  const reading = a.readPinnedSource(uid, source, async pin => { entered(); await finish; return fs.readFile(pin!.path); });
  await ready;
  let collected = false;
  const cleanup = a.collectSourceSnapshots(uid, cid, guard).then(() => { collected = true; });
  await new Promise(r => setTimeout(r, 25));
  expect(collected).toBe(false);
  release();
  expect(await reading).toEqual(bytes);
  await cleanup;
  expect(await fs.readdir(base())).toEqual([]);
});
it('reclaims interrupted publications, keeps durable drafts, and fails closed on corrupt retention inventory', async () => {
  const a = await api();
  const batch = await seal();
  const pending = path.join(base(), 'pending-crashed');
  await fs.mkdir(pending); await fs.writeFile(path.join(pending, 'incomplete'), 'partial');
  const orphan = { ...source, fileId: 'orphan-file' };
  await a.pinAndCommit(uid, orphan, path.join(root, 'orphan.txt'), bytes, guard, async () => {});
  const group = path.join(root, uid, 'groups', cid, 'region-questions');
  await fs.writeFile(path.join(group, 'batch-broken.json'), '{');
  await expect(a.collectSourceSnapshots(uid, cid, guard)).rejects.toMatchObject({ code: 'invalid_record' });
  expect((await fs.readdir(base())).length).toBe(3);
  await fs.unlink(path.join(group, 'batch-broken.json'));
  await a.collectSourceSnapshots(uid, cid, guard);
  expect(await fs.readdir(base())).toEqual([a.snapshotKey(batch.source)]);
});
it('never seals after hash mismatch or revoked publication and never replaces an existing pinned file', async () => {
  const a = await api(); let committed = false;
  const commit = async () => { committed = true; };
  await expect(a.pinAndCommit(uid, source, path.join(root, 'original.txt'), Buffer.from('changed'), guard, commit)).rejects.toMatchObject({ code: 'source_changed' });
  await expect(a.pinAndCommit(uid, source, path.join(root, 'original.txt'), bytes,
    () => { throw Object.assign(new Error('denied'), { code: 'permission_denied' }); }, commit)).rejects.toMatchObject({ code: 'permission_denied' });
  expect(committed).toBe(false);
  await seal();
  const pin = await a.readPinnedSource(uid, source, async p => p!);
  await fs.writeFile(pin.path, 'corrupted');
  // Immutable publication is never repaired by overwriting a historical version.
  await expect(a.pinAndCommit(uid, source, path.join(root, 'original.txt'), bytes, guard, async () => {})).rejects.toMatchObject({ code: 'source_changed' });
  expect(await fs.readFile(pin.path, 'utf8')).toBe('corrupted');
});
it('never falls back to an original after a durable pin loses its local copy', async () => {
  const a = await api();
  await seal();
  await fs.rm(path.join(base(), a.snapshotKey(source)), { recursive: true });
  await expect(a.readPinnedSource(uid, source, async pin => pin)).rejects.toMatchObject({ code: 'source_unavailable' });
  await a.collectSourceSnapshots(uid, cid, guard);
  await expect(a.readPinnedSource(uid, source, async pin => pin)).rejects.toMatchObject({ code: 'source_unavailable' });
});
it('does not collect redirected same-account directories', async () => {
  const a = await api();
  const unrelated = path.join(root, uid, 'local', 'unrelated');
  const protectedFile = path.join(unrelated, 'e'.repeat(64), 'keep.txt');
  await fs.mkdir(path.dirname(protectedFile), { recursive: true });
  await fs.writeFile(protectedFile, 'Keep unrelated data');
  await fs.mkdir(path.dirname(base()), { recursive: true });
  await fs.symlink(unrelated, base(), process.platform === 'win32' ? 'junction' : 'dir');
  await expect(a.collectSourceSnapshots(uid, cid, guard)).rejects.toMatchObject({ code: 'permission_denied' });
  expect(await fs.readFile(protectedFile, 'utf8')).toBe('Keep unrelated data');
});
it('enforces account disk capacity before commit and bounds waiting verification work', async () => {
  const a = await api();
  const sparseDir = path.join(base(), 'd'.repeat(64));
  await fs.mkdir(sparseDir, { recursive: true });
  const sparse = await fs.open(path.join(sparseDir, 'source.txt'), 'w');
  await sparse.truncate(a.REGION_SNAPSHOT_ACCOUNT_BYTES); await sparse.close();
  let committed = false;
  await expect(a.pinAndCommit(uid, source, path.join(root, 'original.txt'), bytes, guard,
    async () => { committed = true; })).rejects.toMatchObject({ code: 'document_limit' });
  expect(committed).toBe(false);
  let release!: () => void;
  const gate = new Promise<void>(r => { release = r; });
  const jobs = Array.from({ length: 8 }, () => a.withSnapshotAdmission(() => gate));
  await expect(a.withSnapshotAdmission(async () => {})).rejects.toMatchObject({ code: 'document_limit' });
  release(); await Promise.all(jobs);
  await expect(a.withSnapshotAdmission(async () => 'released')).resolves.toBe('released');
});
