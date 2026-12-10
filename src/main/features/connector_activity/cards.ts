import { createHash } from 'node:crypto';
import { lstat, readdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { userActivityCardsDir } from '../../paths';
import { readJson, writeJson } from '../../storage';
import { fileEditLock } from '../../util/locks';
import { FileSnapshotCache, mapFileSnapshots } from '../../util/file-snapshot';
import { activityCardSchema } from './digest';
import { readProcessedActivityVersions } from './processing';
import type { ActivityCard } from './state';

const fileName = /^([a-f0-9]{32})-(\d{1,16})-[a-f0-9]{32}\.json$/;
const cardId = /^[a-f0-9]{32}$/;
const COMPACTION_BATCH = 64;
const cardWeight = (card: ActivityCard) =>
  256 + 4 * (card.title.length + card.summary.length + card.reason.length + card.threadId.length
    + (card.action?.text.length ?? 0) + (card.sourceExcerpt?.length ?? 0)
    + card.messageIds.reduce((size, id) => size + id.length, 0)
    + (card.referenceIds?.reduce((size, id) => size + id.length, 0) ?? 0)
    + (card.urls?.reduce((size, url) => size + url.length, 0) ?? 0));
const snapshots = new FileSnapshotCache<ActivityCard>(cardWeight);
// Card writes replace directory entries atomically.
// Incomplete lists exceed the cache budget so they can be retried immediately.
const lists = new FileSnapshotCache<{ cards: ActivityCard[]; incomplete: boolean }>(result =>
  result.incomplete ? Number.POSITIVE_INFINITY : result.cards.reduce((size, card) => size + cardWeight(card), 64), 4);
export async function saveActivityCards(
  uid: string, cards: readonly ActivityCard[], isCurrent: () => boolean,
): Promise<boolean> {
  for (const candidate of cards) {
    if (!isCurrent()) return false;
    // Very old compatibility archives can contain IDs outside the current card format.
    if (!cardId.test(candidate.id)) continue;
    const { sourceExcerpt: _sourceExcerpt, ...card } = activityCardSchema.parse(candidate);
    const hash = createHash('sha256').update(JSON.stringify(card)).digest('hex').slice(0, 32);
    const file = join(userActivityCardsDir(uid), `${card.id}-${card.at}-${hash}.json`);
    await fileEditLock(file).runExclusive(async () => {
      const exists = await lstat(file).catch(error => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      if (exists?.isFile() || !isCurrent()) return;
      await writeJson(file, card, { shouldCommit: isCurrent });
    });
  }
  return isCurrent();
}

export async function readActivityCardFiles(uid: string, cardIdFilter?: string, onIncomplete?: () => void): Promise<ActivityCard[]> {
  const folder = userActivityCardsDir(uid);
  return readCardFolder(folder, cardIdFilter, onIncomplete);
}

export async function readActivityCardList(uid: string, onIncomplete: () => void): Promise<ActivityCard[]> {
  const folder = userActivityCardsDir(uid);
  const result = await lists.read(folder, async () => {
    let incomplete = false;
    const cards = await readCardFolder(folder, undefined, () => { incomplete = true; });
    return { cards, incomplete };
  });
  if (result?.incomplete) onIncomplete();
  return result?.cards ?? [];
}

async function readCardFolder(folder: string, cardIdFilter?: string, onIncomplete?: () => void): Promise<ActivityCard[]> {
  const entries = await readdir(folder, { withFileTypes: true }).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const latest = new Map<string, { at: number; name: string }>();
  for (const entry of entries) {
    const match = entry.isFile() && fileName.exec(entry.name);
    if (!match) continue;
    const id = match[1]!;
    if (cardIdFilter && id !== cardIdFilter) continue;
    const at = Number(match[2]);
    const prior = latest.get(id);
    if (Number.isSafeInteger(at) && (!prior || at > prior.at || at === prior.at && entry.name > prior.name)) {
      latest.set(id, { at, name: entry.name });
    }
  }
  const cards = await mapFileSnapshots([...latest], async ([id, { at, name }]) => {
    const file = join(folder, name);
    try {
      const card = await snapshots.read(file, async () => {
        const parsed = activityCardSchema.safeParse(await readJson(file, { strict: true }));
        return parsed.success && parsed.data.id === id && parsed.data.at === at ? parsed.data : null;
      });
      if (!card) onIncomplete?.();
      return card;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      if (!onIncomplete && !(error instanceof SyntaxError)) throw error;
      onIncomplete?.();
      return null;
    }
  });
  return cards.filter((card): card is ActivityCard => card !== null);
}

export async function compactLocalActivityCardFiles(uid: string, isCurrent: () => boolean, clearedAt = 0, limit = COMPACTION_BATCH): Promise<void> {
  const processed = await readProcessedActivityVersions(uid);
  if (!isCurrent()) return;
  const folder = userActivityCardsDir(uid);
  const entries = await readdir(folder, { withFileTypes: true }).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  let removed = 0;
  for (const entry of entries) {
    if (!isCurrent() || removed >= limit) return;
    const match = entry.isFile() && fileName.exec(entry.name);
    if (!match) continue;
    const at = Number(match[2]);
    if (at <= clearedAt || at <= (processed.get(match[1]) ?? -1)) {
      await unlink(join(folder, entry.name)).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
      removed++;
    }
  }
}
