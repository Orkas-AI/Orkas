import { lstat, readdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { userActivityProcessedDir } from '../../paths';
import { writeJson } from '../../storage';
import { FileSnapshotCache } from '../../util/file-snapshot';
import { fileEditLock } from '../../util/locks';

const markerName = /^([a-f0-9]{32})-(\d{1,16})\.v2\.json$/;
type CardVersion = { id: string; at: number };
const versionLists = new FileSnapshotCache<ReadonlyMap<string, number>>(versions => 64 + 128 * versions.size, 4);

function processedVersion(name: string): CardVersion | undefined {
  const match = markerName.exec(name);
  if (match && Number.isSafeInteger(Number(match[2]))) return { id: match[1], at: Number(match[2]) };
}

async function readMarkers(folder: string) {
  const entries = await readdir(folder, { withFileTypes: true }).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  return entries.flatMap(entry => {
    const version = entry.isFile() && processedVersion(entry.name);
    return version ? [version] : [];
  });
}

export function rememberProcessedActivityVersion(versions: Map<string, number>, { id, at }: CardVersion): void {
  if (at > (versions.get(id) ?? -1)) versions.set(id, at);
}

export async function readProcessedActivityVersions(uid: string): Promise<ReadonlyMap<string, number>> {
  const folder = userActivityProcessedDir(uid);
  return await versionLists.read(folder, async () => {
    const versions = new Map<string, number>();
    for (const marker of await readMarkers(folder)) rememberProcessedActivityVersion(versions, marker);
    return versions;
  }) ?? new Map();
}

async function statMarker(file: string) {
  return lstat(file).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
}

export async function saveProcessedActivityVersion(uid: string, { id, at }: CardVersion, isCurrent: () => boolean): Promise<boolean> {
  const file = join(userActivityProcessedDir(uid), `${id}-${at}.v2.json`);
  return fileEditLock(file).runExclusive(async () => {
    if ((await statMarker(file))?.isFile()) return isCurrent();
    if (!isCurrent()) return false;
    let committed = false;
    await writeJson(file, { id, at }, { shouldCommit: () => committed = isCurrent() });
    return committed;
  });
}

export async function clearProcessedActivityVersions(uid: string, through: number, isCurrent: () => boolean): Promise<void> {
  const folder = userActivityProcessedDir(uid);
  for (const { id, at } of await readMarkers(folder)) {
    if (!isCurrent()) return;
    if (at <= through) await unlink(join(folder, `${id}-${at}.v2.json`)).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
  }
}
