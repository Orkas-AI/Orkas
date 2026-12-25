/** Attach an existing shipment to its approved board. The worker streams the
 * archive privately. Only this process can make a new revision visible. */
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { Worker } from 'node:worker_threads';
import { packagedBuiltinDir } from '../paths';
import { bundledFfmpegPaths } from '../util/bundled-runtime';
import { fileEditLock } from '../util/locks';
import { isPathAllowed } from '../util/path-sandbox';
import { readVersions, videoDirIn } from './video_canvas';
import { canvasDeliveryReceipt, canvasDeliveryTarget } from './video_canvas_board';
import { readDirectionSnapshot } from './video_shot_plan';
import { BUNDLED_VIDEO_SKILL, RENDER_TIMEOUT_MS } from './video_studio';
import { timelineAheadOfDelivery } from './video_timeline_render';

type Delivery = {
  root: string; video: string; base: string; version: string; allowedRoots: readonly string[];
  signal: AbortSignal; isCurrent: () => Promise<boolean>;
};
type Result = { ok: true; revision: string } |
  { ok: false; code: 'changed' | 'failed' | 'mismatch' };
const changed = { ok: false, code: 'changed' } as const;
const failed = { ok: false, code: 'failed' } as const;

// Worker entry points must be real files in the installed Electron build.
export function canvasDeliveryWorkerPath(directory = __dirname): string {
  return path.join(directory, 'video-canvas-delivery-worker.js').replace(/([\\/])app\.asar([\\/])/g, '$1app.asar.unpacked$2');
}

type Preparation = Pick<Delivery, 'root' | 'video' | 'base' | 'version' | 'signal'> & { sha256: string; stage: string };

function prepare({ root, video, base, version, signal }: Delivery, sha256: string, stage: string): Promise<Result> {
  return writePackage({ root, video, base, version, signal, sha256, stage });
}

async function writePackage({ root, video, base, version, signal, sha256, stage }: Preparation): Promise<Result> {
  if (signal.aborted) return changed;
  const builtin = packagedBuiltinDir();
  if (!builtin) return failed;
  const script = path.join(builtin, BUNDLED_VIDEO_SKILL, 'scripts/direction.js');
  const worker = new Worker(canvasDeliveryWorkerPath(), {
    execArgv: [], workerData: { script, ...bundledFfmpegPaths(), input: { root, video, base, version, sha256, stage } },
  });
  // Wait for exit, including on cancellation. No writer may outlive cleanup.
  const stop = () => { void worker.terminate(); };
  const timer = setTimeout(stop, RENDER_TIMEOUT_MS);
  signal.addEventListener('abort', stop, { once: true });
  try {
    return await new Promise<Result>(resolve => {
      let result: Result = failed;
      worker.once('message', message => { result = message; });
      worker.once('error', () => { result = failed; });
      worker.once('exit', code => resolve(signal.aborted ? changed : code === 0 ? result : failed));
    });
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', stop);
  }
}

async function fileIdentity(file: string, document?: { root: string; signal: AbortSignal }) {
  const stat = await fs.lstat(file, { bigint: true }).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (!stat?.isFile()) return null;
  const stamp = [stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join(':');
  // Coarse timestamps can hide a same-size edit while the ledger is locked.
  // Read only editable source documents, never the movie or archive.
  if (!document || stat.ctimeNs % 1_000_000n !== 0n) return stamp;
  if (!isPathAllowed(file, [document.root])) throw new Error('Invalid delivery source');
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file, { signal: document.signal })) hash.update(chunk);
  return stamp + ':' + hash.digest('hex');
}

export async function publishCanvasDelivery(input: Delivery): Promise<Result> {
  const { root, video, base, version, allowedRoots, signal, isCurrent } = input;
  const videoDirAbs = videoDirIn(root, video);
  const ledger = path.join(root, 'versions.json');
  if (!videoDirAbs || !isPathAllowed(ledger, [root]) || signal.aborted) return changed;
  const paths = { productionDirAbs: root, videoDirAbs };
  async function current() {
    const snapshot = await readDirectionSnapshot(root, video);
    if (!snapshot || snapshot.revision !== base || signal.aborted) return;
    const target = canvasDeliveryTarget(snapshot.data, video, await readVersions(root));
    if (!target || target.id !== version) return;
    const receipt = await canvasDeliveryReceipt(root, video, target);
    if (!receipt) return;
    // The writer hashes the movie as it streams it. Pin its file identity too,
    // so a replacement after the last byte cannot be bound to the new board.
    if (typeof target.path !== 'string' || !/^versions\/[^/\\:]+\.mp4$/i.test(target.path)) return;
    const movie = path.resolve(root, target.path);
    if (!isPathAllowed(movie, [root])) return;
    // A different video can hold the shared versions ledger while the user
    // edits this one. Pin the input files across that wait without hashing
    // media under the lock. Opening or playing a file only changes its atime.
    const files = [movie, path.join(videoDirAbs, 'manifest.json'), path.join(videoDirAbs, 'index.html'), path.join(root, 'product.json')];
    const ids = await Promise.all(files.map((file, index) => fileIdentity(file, index ? { root, signal } : undefined)));
    if (!ids[0] || !ids[1]) return;
    const stamp = JSON.stringify([target, ids, receipt]);
    return { dir: path.dirname(snapshot.folder), number: snapshot.data.number, sha256: target.sha256, stamp };
  }

  let stage: string | undefined;
  try {
    const source = await current();
    if (!source || !await isCurrent() || await timelineAheadOfDelivery(paths, allowedRoots) || signal.aborted) return changed;
    stage = await fs.mkdtemp(path.join(source.dir, '.draft-'));
    const result = await prepare(input, source.sha256, path.basename(stage));
    if (!result.ok) return result;
    if (signal.aborted || await timelineAheadOfDelivery(paths, allowedRoots)) return changed;
    const draft = stage;
    const dest = path.join(source.dir, String(source.number + 1).padStart(6, '0'));
    // Keep the lock window short. The archive, frame analysis and audio
    // freshness checks run without blocking another edit or shipment.
    return await fileEditLock(ledger).runExclusive(async () => {
      if (!await isCurrent() || (await current())?.stamp !== source.stamp || !isPathAllowed(draft, [root]) ||
        signal.aborted) return changed;
      await fs.rename(draft, dest);
      stage = undefined;
      return result;
    });
  } catch (error) {
    return error.code === 'EEXIST' || error.code === 'ENOTEMPTY' ? changed : failed;
  } finally {
    if (stage && isPathAllowed(stage, [root])) await fs.rm(stage, { recursive: true, force: true }).catch(() => {});
  }
}
