/** Restrictive production settings. No value read here can grant spend,
 * approve a price card, choose a provider or replace an existing receipt. */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { userLocalRoot } from '../paths';
import { isPathAllowed } from '../util/path-sandbox';
import { sha256OfFileStream } from '../util/sha256';
import { fileEditLock } from '../util/locks';
import { writeJson } from '../storage';
import { revisionOf, directContext, storyboardView } from './video_storyboard_view';
import { deriveVideoTimeline, editableManifest, type EditableVideoManifest } from './video_timeline';

const credits = z.number().finite().min(0).max(1e9).optional();
const timelineId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/);
const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/);
const plan = z.object({
  next: z.enum(['produce', 'review', 'document']),
  output: z.enum(['script', 'storyboard', 'video']),
  sources: z.record(z.string(), z.object({ sha256: z.string() })).optional(),
  production: z.object({ video: z.enum(['auto', 'off', 'hybrid']), limit: credits }).strict(),
  shots: z.array(z.object({
    id, need: z.enum(['motion', 'graphics', 'still', 'edit']).optional(), locked: z.boolean().optional(),
    source: id.optional(), scene3d: z.unknown().optional(), limit: credits, retries: z.number().int().min(0).max(2).optional(),
    carry: z.enum(['auto', 'first_frame', 'reference', 'none', 'motion']).optional(), join: z.string().optional(),
  })).min(1).max(300),
});

export type ShotGuard = {
  project: string;
  cut?: { root: string; video: string; revision: string; quote?: string; kind?: string };
  shot: string;
  ceiling?: number;
  shotCeiling?: number;
  retries?: number;
  revision: string;
};

export const stopShot = (errorCode: string, message: string) =>
  ({ ok: false as const, errorCode, message: message + ' Nothing was sent.', requires_user_decision: true });
export const invalidShot = () => stopShot('E_SHOT_PLAN', 'Reopen the current production plan and check the shot ID, approval and locks.');
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

async function entries(dir: string) {
  const stat = await fs.lstat(dir).catch(err => {
    if (err.code !== 'ENOENT') throw err;
    return null;
  });
  if (!stat) return [];
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Invalid shot directory');
  return fs.readdir(dir);
}

const plateId = /^s3-[0-9a-f]{28}$/;

async function boundedText(root: string, file: string) {
  if (!isPathAllowed(file, [root])) throw new Error('Invalid local video path');
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.size > 8 * 1024 * 1024) throw new Error('Invalid local video file');
  return fs.readFile(file, 'utf8');
}

// A one-scene render is an intermediate asset, never an editable production
// or a grant to generate. A name alone cannot make a timeline a local plate.
async function isRenderPlate(root: string, manifest: EditableVideoManifest) {
  if (!plateId.test(manifest.id) || manifest.storyboard || manifest.scenes.length !== 1) return false;
  const folder = path.join(root, 'videos', manifest.id);
  const scene = manifest.scenes[0];
  if (scene.id !== 'shot' || !scene.duration || Object.keys(scene).length !== 2) return false;
  const recipe = await boundedText(root, path.join(folder, 'scene3d.json')).catch(() => null);
  if (!recipe) return false;
  const spec = JSON.parse(recipe);
  if (spec?.schema !== 1 || !id.safeParse(spec.id).success || manifest.label !== '3D ' + spec.id
      || spec.fps !== manifest.canvas.fps || spec.frames / spec.fps !== scene.duration
      || !isDeepStrictEqual(spec.size, [manifest.canvas.width, manifest.canvas.height])) return false;
  return true;
}

// A numbered snapshot always means that historical document. The live board is a
// projection of the cut. Only an unchanged projection can reuse the archived receipts.
export async function readDirectionSnapshot(root: string, video: string, archived?: number, cached?: EditableVideoManifest) {
  let damaged: unknown;
  const record = await readPublishedDirection(root, video, archived).catch(err => {
    if (archived !== undefined) throw err;
    damaged = err;
    return undefined;
  });
  if (archived !== undefined || (record && record.data.output !== 'video')) return record;
  const dir = path.join(root, 'videos', video);
  const file = path.join(dir, 'manifest.json');
  if (!isPathAllowed(file, [root])) throw new Error('Invalid timeline path');
  const stat = await fs.lstat(file).catch(err => {
    if (err.code !== 'ENOENT') throw err;
    return null;
  });
  const uncommitted = record?.data.timeline_base === undefined ? record : { ...record, pendingImport: true };
  if (!stat) {
    if (damaged) throw damaged;
    return uncommitted;
  }
  if (!stat.isFile() || stat.size > 8 * 1024 * 1024) throw new Error('Invalid timeline');
  const raw = cached ?? JSON.parse((await fs.readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
  // Only a cut that never came from a storyboard document can do without a damaged one.
  if (damaged && (raw?.schema_version !== 4 || raw.storyboard)) throw damaged;
  if (raw?.schema_version === 3) return uncommitted;
  const manifest = cached ?? editableManifest(raw);
  if (manifest?.schema_version !== 4 || manifest.id !== video) throw new Error('Invalid timeline');
  if (!manifest.scenes.length || (!record && await isRenderPlate(root, manifest))) return;
  const pending = record && record.data.number > (manifest.storyboard?.number ?? 0)
    && record.data.timeline_base === revisionOf(raw);
  // A staged revision is neither the active sequence nor a confirmation. Keep
  // the current shots on screen, and require the host save before a decision.
  const view = storyboardView(manifest, pending ? undefined : record);
  if (!view) throw new Error('Missing storyboard view');
  const timeline = revisionOf(manifest);
  if (record && view === record) return { ...record, timeline };
  const folder = path.join(dir, 'direction', String(view.data.number).padStart(6, '0'));
  if (!isPathAllowed(folder, [root])) throw new Error('Invalid board');
  return { ...view, folder, updated: stat.mtimeMs, projected: true, timeline, ...(pending && { pendingImport: true }) };
}

export async function readPublishedDirection(root: string, video: string, archived?: number) {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(video)) throw new Error('Invalid shot directory');
  const dir = path.join(root, 'videos', video, 'direction');
  if (!isPathAllowed(dir, [root])) throw new Error('Invalid shot directory');
  const numbers = (await entries(dir)).filter(n => /^\d{6}$/.test(n));
  const number = archived === undefined ? numbers.sort().at(-1) : numbers.find(s => Number(s) === archived);
  if (!number) return;
  return readDirectionRecord(root, path.join(dir, number), Number(number));
}

// Staged cloud deliveries must satisfy the same file, number and revision
// checks as a published snapshot, before the directory becomes visible.
export async function readDirectionRecord(root: string, folder: string, number: number) {
  if (!isPathAllowed(folder, [root]) || !(await entries(folder)).includes('board.json')) throw new Error('Missing board');
  const file = path.join(folder, 'board.json');
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.size > 2 * 1024 * 1024) throw new Error('Invalid board');
  const { revision, ...data } = JSON.parse(await fs.readFile(file, 'utf8'));
  if (data.number !== number || hash(JSON.stringify(data)) !== revision) throw new Error('Stale board');
  return { data, revision: String(revision), folder, updated: stat.mtimeMs };
}

async function readBoard(root: string, video: string, target?: string) {
  const snapshot = await readDirectionSnapshot(root, video);
  if (!snapshot) return;
  const { data, revision, folder } = snapshot;
  // An unfinished sibling can contribute project limits, never an eligible
  // shot. For V3 edits the previous locks still need migration before use.
  if ('pendingImport' in snapshot && (!target || target === video ||
      (!('timeline' in snapshot) && data.timeline_base !== 'new'))) {
    throw new Error('Save the staged storyboard before production.');
  }
  if (data.production === undefined) {
    if ('timeline' in snapshot) throw new Error('Missing production settings');
    return;
  }
  return { ...plan.parse(data), revision: String(revision), folder, video,
    timeline: 'timeline' in snapshot ? snapshot.timeline : undefined };
}

export async function respectsShotLocks(root: string, video: string, before: EditableVideoManifest, after: EditableVideoManifest, uid?: string, storyboardEdit = false, upgrading = false) {
  try {
    const policy = uid && before.schema_version === 4 ? await timelinePolicy(uid, root, video) : undefined;
    const board = before.schema_version === 3 && !storyboardEdit ? await readBoard(root, video) : undefined;
    const locked = [...(policy?.policy.shots ?? []), ...(board?.output === 'video' ? board.shots : []),
      ...before.scenes.filter(s => s.design?.locked).map(s => ({ id: s.id, locked: true }))].filter(s => s.locked);
    if (!locked.length) return true;
    if (!isDeepStrictEqual(before.canvas, after.canvas) || !isDeepStrictEqual(before.art_direction, after.art_direction)
        || !isDeepStrictEqual(before.absolute_page, after.absolute_page)) return false;
    const first = deriveVideoTimeline(before), next = deriveVideoTimeline(after);
    return locked.every(s => {
      const index = before.scenes.findIndex(scene => scene.id === s.id);
      if (index < 0) return false;
      const prior = before.scenes[index];
      const unlock = storyboardEdit && prior.design?.locked && after.scenes[index]?.design?.locked === false
        && (upgrading || policy?.policy.shots.some(row => row.id === s.id && row.boardLock));
      const expected = unlock ? { ...prior, design: { ...prior.design, locked: false } } : prior;
      return isDeepStrictEqual(expected, after.scenes[index])
        && first.scenes[index].startFrame === next.scenes[index].startFrame
        && first.scenes[index].frameCount === next.scenes[index].frameCount;
    });
  } catch { return false; }
}

// A valid PNG alone is insufficient: a trim, source replacement or a new
// revision can invalidate a previously prepared handoff.
async function matchesSource(root: string, file: string, revision: string, predecessor: {
  id: string; source?: string;
}, sourceHash: string | undefined, frameHash: string) {
  const read = async (name: string, max: number) => {
    const stat = await fs.lstat(name);
    if (!stat.isFile() || stat.size > max || !isPathAllowed(name, [root])) throw new Error('Invalid video reference');
    return JSON.parse((await fs.readFile(name, 'utf8')).replace(/^\uFEFF/, ''));
  };
  const link = await read(file + '.json', 2048);
  if (link.revision !== revision || link.from !== predecessor.id || link.sha256 !== frameHash) return false;
  if (predecessor.source && (link.asset !== predecessor.source || sourceHash !== link.source_sha256)) return false;
  const ledger = await read(path.join(root, 'assets.json'), 4 * 1024 * 1024);
  const rows = ledger.assets.filter((row: { id: string }) => row.id === link.asset);
  if (rows.length !== 1 || rows[0].kind !== 'video') return false;
  if (!predecessor.source && rows[0].shot && rows[0].shot !== predecessor.id) return false;
  const source = path.resolve(root, rows[0].path);
  return isPathAllowed(source, [root]) && (await fs.lstat(source)).isFile()
    && await sha256OfFileStream(source) === link.source_sha256;
}

export function projectBudgetIndex(uid: string, project: string) {
  return path.join(userLocalRoot(uid), 'video_studio', 'projects', project + '.json');
}

// Host-owned restrictions only. Never copy the editable sequence or a price
// answer here. Original Web indexes are scope arrays without policies.
const restriction = z.object({
  id: timelineId, limit: credits, retries: z.number().int().min(0).max(2).optional(), locked: z.boolean().optional(),
}).strict();
const constraints = z.object({
  video: z.literal('off').optional(), limit: credits, shots: z.array(restriction).max(300).optional(),
}).strict();
const policySchema = z.object({
  // `userOff`: the user ruled out generated video. A plan that makes none is only how its version is
  // made, so it stays in the plan (2026-12-23). `off` recorded both alike before that and is not read.
  video: timelineId, userOff: z.literal(true).optional(), off: z.boolean().optional(), limit: credits, lockedDigest: z.string().length(64).optional(),
  // Only a distinct storyboard unlock may release an editor lock. Explicit
  // restrictions from the host/tool cannot be removed by a document.
  shots: z.array(restriction.extend({ boardLock: z.literal(true).optional() })),
}).strict();
type Policy = z.infer<typeof policySchema>;
const indexSchema = z.object({
  version: z.literal(4), scopes: z.array(z.string()), policies: z.array(policySchema).min(1),
}).strict();

export async function readBudgetIndex(file: string) {
  const raw = await fs.readFile(file, 'utf8').catch(err => {
    if (err.code === 'ENOENT') return null;
    throw err;
  });
  if (raw === null) return { scopes: [] as string[], policies: [] as Policy[] };
  const data = JSON.parse(raw);
  if (Array.isArray(data)) return { scopes: z.array(z.string()).parse(data), policies: [] as Policy[] };
  const { scopes, policies } = indexSchema.parse(data);
  return { scopes, policies };
}

export async function projectId(root: string) {
  const location = await fs.realpath(root).catch(err => {
    if (err.code !== 'ENOENT') throw err;
    return path.resolve(root);
  });
  return hash(process.platform === 'win32' ? location.toLowerCase() : location);
}

export const VIDEO_OFF_BY_USER = 'The user ruled out generated video for this project. Reuse footage or compose locally.';
export const VIDEO_OFF_BY_PLAN = 'This plan makes no generated video. Reuse footage or compose locally. If the user now asks for generated footage, revise production.video first.';

function narrow(old?: number, next?: number) {
  return next === undefined ? old : old === undefined ? next : Math.min(old, next);
}

function lockedDigest(policy: Pick<Policy, 'shots'>, manifest: EditableVideoManifest, unlocking = false) {
  const locked = policy.shots.filter(s => s.locked);
  if (!locked.length) return;
  const times = deriveVideoTimeline(manifest);
  const shots: unknown[] = locked.map(s => {
    const i = manifest.scenes.findIndex(scene => scene.id === s.id);
    if (i < 0) throw new Error('Missing locked shot');
    const scene = manifest.scenes[i];
    // An unlock can only change the lock flag. Include timing, selected look and
    // referenced subjects in the check even when releasing the last lock.
    const compared = unlocking && s.boardLock && scene.design?.locked === false
      ? { ...scene, design: { ...scene.design, locked: true } } : scene;
    return [i, times.scenes[i].startFrame, compared];
  });
  const context = manifest.storyboard;
  if (context) {
    const subjects = new Set(locked.flatMap(s => manifest.scenes.find(scene => scene.id === s.id)?.design?.subjects ?? []));
    shots.push([context.looks.find(look => look.id === context.look), context.creative?.art,
      context.subjects.filter(s => subjects.has(s.id))]);
  }
  return hash(JSON.stringify([manifest.canvas, manifest.absolute_page, manifest.art_direction, shots]));
}

export async function adoptTimeline(uid: string, root: string, before: EditableVideoManifest | null,
  next: EditableVideoManifest, limits: unknown, publish: () => Promise<void>, storyboardEdit = false,
  legacy?: EditableVideoManifest) {
  const file = projectBudgetIndex(uid, await projectId(root));
  return fileEditLock(file).runExclusive(async () => {
    const { scopes, policies } = await readBudgetIndex(file);
    const video = next.id;
    const parsed = constraints.safeParse(limits ?? {});
    if (!parsed.success || !timelineId.safeParse(video).success) return false;
    const restrictions = parsed.data;
    let policy = policies.find(p => p.video === video);
    if (!policy) {
      // Pre-storyboard manifests have no per-project generation policy.
      // Never use a missing policy to reset limits for an existing V4 cut.
      if (before?.schema_version === 4) return false;
      policy = { video, shots: [] };
      policies.push(policy);
    }
    const canonical = editableManifest(next);
    if (!canonical) return false;
    if (before?.schema_version === 4 && policy.lockedDigest !== lockedDigest(policy, before)) return false;
    // On a first-import retry the policy may be the only surviving record.
    // Refuse missing locks before computing the digest of the proposed cut.
    if (!before && policy.shots.some(s => s.locked &&
      (!policy.lockedDigest || !canonical.scenes.some(scene => scene.id === s.id)))) return false;
    if (legacy) {
      const previous = { shots: legacy.scenes.filter(s => s.design?.locked)
        .map(s => ({ id: s.id, locked: true, boardLock: true as const })) };
      if (lockedDigest(previous, legacy) !== lockedDigest(previous, canonical, storyboardEdit)) return false;
    }
    if (storyboardEdit && before?.schema_version === 4) {
      // The first review of a direct cut can materialize its neutral look.
      // After checking the stored digest, compare with that same look only.
      const original = !before.storyboard && canonical.storyboard && policy.lockedDigest
        ? { ...before, storyboard: directContext(before) } : before;
      if (lockedDigest(policy, original) !== lockedDigest(policy, canonical, true)) return false;
      for (const row of policy.shots) {
        if (!row.boardLock || !row.locked) continue;
        const index = before.scenes.findIndex(s => s.id === row.id);
        const previous = before.scenes[index];
        if (!previous?.design?.locked || canonical.scenes[index]?.design?.locked !== false) continue;
        delete row.locked;
        delete row.boardLock;
      }
      policy.lockedDigest = lockedDigest(policy, original);
    }
    if (policy.lockedDigest && policy.lockedDigest !== lockedDigest(policy, canonical)) return false;
    // Board limits and explicit tool limits can only narrow the host's record.
    const production = canonical.storyboard?.production;
    const prior = legacy?.storyboard?.production;
    if (restrictions.video === 'off') policy.userOff = true;
    delete policy.off;
    policy.limit = narrow(policy.limit, narrow(prior?.limit, narrow(restrictions.limit, production?.limit)));
    const existing = legacy?.scenes.flatMap(({ id, design }) => design && (design.limit !== undefined || design.retries !== undefined)
      ? [{ id, locked: false, limit: design.limit, retries: design.retries }] : []) ?? [];
    const fromDesign = canonical.scenes.flatMap(({ id, design }) =>
      design && (design.locked || design.limit !== undefined || design.retries !== undefined)
        ? [{ id, locked: design.locked, limit: design.limit, retries: design.retries }] : []);
    // Keep inherited caps even while an unlocked shot is in the restore list.
    // Only new, explicit restrictions must identify a scene in the proposed cut.
    if (restrictions.shots?.some(r => !canonical.scenes.some(s => s.id === r.id))) return false;
    for (const r of [...existing, ...fromDesign, ...(restrictions.shots ?? [])]) {
      let row = policy.shots.find(s => s.id === r.id);
      if (!row) policy.shots.push(row = { id: r.id });
      if (r.locked) {
        if (restrictions.shots?.includes(r)) delete row.boardLock;
        else if (!row.locked && (storyboardEdit || before?.schema_version === 3)) row.boardLock = true;
        row.locked = true;
      }
      row.limit = narrow(row.limit, r.limit);
      row.retries = narrow(row.retries, r.retries);
    }
    policy.lockedDigest = lockedDigest(policy, canonical);
    // Write restrictions first. An interrupted import may be retried but
    // cannot enable an unprotected V4 request or discard a prior reservation.
    await writeJson(file, indexSchema.parse({ version: 4, scopes, policies }));
    await publish();
    return true;
  });
}

export async function timelinePolicy(uid: string, root: string, video: string) {
  if (!timelineId.safeParse(video).success) return;
  const project = await projectId(root);
  const { policies } = await readBudgetIndex(projectBudgetIndex(uid, project));
  const policy = policies.find(p => p.video === video);
  if (!policy) return;
  const folder = path.join(root, 'videos', video);
  const file = path.join(folder, 'manifest.json');
  if (!isPathAllowed(file, [root]) || !(await fs.lstat(file)).isFile()) return;
  const manifest = editableManifest(JSON.parse((await fs.readFile(file, 'utf8')).replace(/^\uFEFF/, '')));
  if (manifest?.schema_version !== 4 || manifest.id !== video) return;
  if (lockedDigest(policy, manifest) !== policy.lockedDigest) throw new Error('Locked timeline changed');
  const revision = hash(JSON.stringify({ policies, manifest }));
  const limits = policies.flatMap(p => p.limit === undefined ? [] : [p.limit]);
  return { policy, project, folder, manifest, revision, videoOff: policies.some(p => p.userOff),
    ceiling: limits.length ? Math.round(Math.min(...limits) * 1000) : undefined };
}

export async function readShotGuard(uid: string, root: string, kind: 'image' | 'video', request?: Record<string, unknown>,
  scope?: 'canvas' | { video: string; quote?: string; kind?: string }): Promise<ShotGuard | ReturnType<typeof stopShot> | undefined> {
  try {
    const videos = path.join(root, 'videos');
    const project = await projectId(root);
    const { policies } = await readBudgetIndex(projectBudgetIndex(uid, project));
    const canvas = scope === 'canvas';
    // Older canvas productions without a host-registered cut keep the
    // existing direct remake path.
    if (canvas && !policies.length) return;
    let target = canvas ? undefined : scope;
    let shot = request?.shot;
    // A new shot or a take beside the film, which no scene uses yet.
    let loose = false;
    const alsoIn: Policy['shots'] = [];
    if (canvas) {
      const { readVideoCanvasDraft } = await import('./video_canvas');
      loose = 'draft' in await readVideoCanvasDraft(root, shot);
    }
    if (canvas && !loose && policies.length) {
      // The canvas prices the original asset's shot. A scene can have a
      // different ID, so resolve its actual clip binding before applying limits.
      const { readProductionLedger } = await import('./video_canvas');
      const ledger = await readProductionLedger(root);
      if (!ledger || typeof shot !== 'string') return invalidShot();
      const assets = new Set(ledger.filter(a => (a.shot || a.id) === shot).map(a => a.id));
      const using = [], named = [];
      for (const policy of policies) {
        const cut = await timelinePolicy(uid, root, policy.video);
        if (!cut) return invalidShot();
        for (const scene of cut.manifest.scenes) {
          const uses = !!scene.clips?.some(c => assets.has(c.asset));
          if (!uses && scene.id !== shot) continue;
          (uses ? using : named).push({ video: policy.video, id: scene.id });
          alsoIn.push(...policy.shots.filter(row => row.id === scene.id));
        }
      }
      // Another format of the film can use the same take, and every scene found keeps its lock and
      // limits. Scenes that only share a name are not one shot.
      const scene = using[0] ?? (named.length === 1 ? named[0] : undefined);
      if (scene) {
        target = { video: scene.video };
        shot = scene.id;
      } else if (!named.length && assets.size) loose = true;
      else return invalidShot();
    }
    const boards = [];
    const cuts = new Map<string, NonNullable<Awaited<ReturnType<typeof timelinePolicy>>>>();
    for (const video of await entries(videos)) {
      if (!timelineId.safeParse(video).success) continue;
      const info = await fs.lstat(path.join(videos, video));
      if (info.isSymbolicLink()) return invalidShot();
      if (!info.isDirectory()) continue;
      const board = await readBoard(root, video, target?.video);
      if (board && board.output === 'video') boards.push(board);
      // Keep the policy for an empty, registered V4 draft. Missing or
      // corrupt cuts still block the project, as does pricing the draft itself.
      const recorded = policies.some(p => p.video === video);
      const sibling = !board && (loose || (target && target.video !== video)) && recorded;
      // Another cut the host has not verified yet cannot be generated from, and does not stop this one.
      const unverified = !!board?.timeline && !!target && target.video !== video && !recorded;
      if ((board?.timeline || sibling) && !unverified) {
        const cut = await timelinePolicy(uid, root, video);
        if (!cut || (sibling ? cut.manifest.scenes.length !== 0 : revisionOf(cut.manifest) !== board?.timeline)) return invalidShot();
        cuts.set(video, cut);
      }
    }
    if (policies.some(policy => !cuts.has(policy.video))) return invalidShot();
    if (!boards.length) {
      const pinned = await fs.stat(projectBudgetIndex(uid, project)).catch(err => {
        if (err.code !== 'ENOENT') throw err;
        return null;
      });
      return pinned ? invalidShot() : undefined;
    }
    if (kind === 'video' && policies.some(p => p.userOff)) return stopShot('E_VIDEO_DISABLED', VIDEO_OFF_BY_USER);
    // On the canvas the user picked the service and confirmed its price, which a plan does not overrule.
    if (kind === 'video' && !canvas && boards.some(b => b.production.video === 'off')) return stopShot('E_VIDEO_DISABLED', VIDEO_OFF_BY_PLAN);
    const limits = boards.flatMap(item => item.production.limit === undefined ? [] : [item.production.limit]);
    for (const policy of policies) if (policy.limit !== undefined) limits.push(policy.limit);
    const whole = {
      project,
      revision: hash([...boards.map(item => item.revision), ...[...cuts.values()].map(c => c.revision)].sort().join(',')),
      ...(limits.length ? { ceiling: Math.round(Math.min(...limits) * 1000) } : {}),
    };
    // Only what holds for the whole project applies until it is in a film.
    if (loose) return { ...whole, shot: String(shot) } satisfies ShotGuard;
    const candidates = boards.filter(b => !target || target.video === b.video).flatMap(b => b.shots.filter(s => s.id === shot).map(s => ({ b, s })));
    if (candidates.length !== 1) {
      return !target && policies.length ? stopShot('E_BUDGET_REQUIRED', 'Request a current price for this timeline.') : invalidShot();
    }
    const { b, s } = candidates[0];
    const cut = cuts.get(b.video);
    const restriction = cut?.policy.shots.find(row => row.id === s.id);
    if (restriction?.locked || alsoIn.some(row => row.locked)) return invalidShot();
    const design = cut?.manifest.scenes.find(scene => scene.id === s.id)?.design;
    if (design?.scene3d || s.scene3d !== undefined) {
      return stopShot('E_LOCAL_RENDER', 'This shot uses local 3D. Resume the render or revise the production plan first.');
    }
    // The host's own review covers a saved cut. A board without one still needs its approval stamp.
    if (s.locked || (!cut && b.next !== 'produce')) return invalidShot();
    if (kind === 'video' && ((s.need ?? (canvas ? 'motion' : undefined)) !== 'motion' || s.source || design?.use_source)) return invalidShot();
    const carry = s.carry && s.carry !== 'auto' ? s.carry
      : s.join === 'action' ? 'first_frame' : s.join === 'match' ? 'reference' : 'none';
    if (kind === 'video' && (carry === 'first_frame' || carry === 'reference')) {
      const frames = carry === 'first_frame' ? [request?.first_frame] : request?.reference_image_paths;
      const cache = path.join(b.folder, 'continuity');
      const names = await entries(cache);
      const expected = names.find(name => name.startsWith(s.id + '-') && /^[a-f0-9]{64}\.png$/.test(name.slice(s.id.length + 1))
        && Array.isArray(frames) && frames.some(f => typeof f === 'string'
          && !path.relative(path.join(cache, name), path.resolve(path.dirname(videos), f))));
      if (!expected) return stopShot('E_CONTINUITY', 'Prepare the current handoff and supply its verified frame or revise this join.');
      const file = path.join(cache, expected);
      const stat = await fs.lstat(file);
      if (!stat.isFile() || stat.size > 24 * 1024 * 1024) return invalidShot();
      const digest = hash(await fs.readFile(file));
      const prior = b.shots[b.shots.indexOf(s) - 1];
      if (!prior || expected !== s.id + '-' + digest + '.png' ||
        !await matchesSource(root, file, b.revision, prior, prior.source && b.sources?.[prior.source]?.sha256, digest).catch(() => false)) {
        return stopShot('E_CONTINUITY', 'The preceding take or reference changed. Recheck the join before generating.');
      }
    }
    const only = (key: 'limit' | 'retries') => [restriction, ...alsoIn].reduce((least, row) => narrow(least, row?.[key]), s[key]);
    const limit = only('limit');
    const guard: ShotGuard = {
      ...whole,
      ...(cut ? { cut: { ...target, root, video: b.video, revision: cut.revision } } : {}),
      shot: cut ? b.video + '/' + s.id : s.id,
      ...(limit !== undefined ? { shotCeiling: Math.round(limit * 1000) } : {}),
      retries: only('retries') ?? 2,
    };
    return guard;
  } catch {
    return invalidShot();
  }
}
