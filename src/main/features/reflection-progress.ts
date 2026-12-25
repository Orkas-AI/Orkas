/** Only confirmed, content-free checkpoints cross installations. A device's
 * activity cursor, retries and parked pages cannot certify another's history. */
export const REFLECTION_PROGRESS_PATH = 'cloud/config/reflection-state.json';
export const REFLECTION_LOOKBACK_MS = 48 * 3600 * 1000;
export const MAX_CHECKPOINTS = 512;
export const MAX_SEEN_PER_CHAT = 256;
const MAX_SEEN_TOTAL = 8192;
// SHA-256 of an empty prefix. Older readers ignore count zero and may
// re-review a suffix, but cannot mistake it for a completed prefix.
const EMPTY_PREFIX = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

export type MessageCheckpoint = {
  count: number;
  digest: string;
  reviewedAtMs?: number;
  /** Truncated evidence hashes for overlapping branches of the same conversation. */
  seen?: string[];
};
export type MessageProgress = Record<string, MessageCheckpoint>;
export type ReflectionProgress = { messageProgress: Record<string, MessageProgress> };

export function validProgress(row: MessageCheckpoint | null): row is MessageCheckpoint {
  return !!row && Number.isSafeInteger(row.count) && typeof row.digest === 'string'
    && (row.count > 0 ? /^[a-f0-9]{64}$/.test(row.digest)
      : row.count === 0 && row.digest === EMPTY_PREFIX && Array.isArray(row.seen)
        && row.seen.slice(-MAX_SEEN_PER_CHAT).some(key => typeof key === 'string' && /^[a-f0-9]{32}$/.test(key)));
}

function order(a: MessageCheckpoint, b: MessageCheckpoint): number {
  return (a.reviewedAtMs ?? 0) - (b.reviewedAtMs ?? 0) || a.count - b.count
    || (a.digest < b.digest ? -1 : a.digest === b.digest ? 0 : 1);
}

export function mergeCheckpoint(a: MessageCheckpoint | undefined, b: MessageCheckpoint): MessageCheckpoint {
  const best = a && order(a, b) > 0 ? a : b;
  const result: MessageCheckpoint = { count: best.count, digest: best.digest };
  if (best.reviewedAtMs) result.reviewedAtMs = best.reviewedAtMs;
  const hashes = new Set<string>();
  for (const row of [a, b]) {
    if (!Array.isArray(row?.seen)) continue;
    for (const key of row.seen.slice(-MAX_SEEN_PER_CHAT)) {
      if (typeof key === 'string' && /^[0-9a-f]{32}$/.test(key)) hashes.add(key);
    }
  }
  if (hashes.size) result.seen = [...hashes].sort().slice(-MAX_SEEN_PER_CHAT);
  return result;
}

// A prefix is a fast path only after verifying it against the local index.
// Divergent prefixes also carry individual receipts. Retain a deterministic
// bounded union so reversing the sync direction never oscillates the file.
export function mergeReflectionProgress(...files: unknown[]): ReflectionProgress {
  const actors = new Map<string, Map<string, MessageCheckpoint>>();
  for (const file of files) {
    const progress = (file as ReflectionProgress | null)?.messageProgress;
    if (!progress || typeof progress !== 'object' || Array.isArray(progress)) continue;
    for (const [actor, rows] of Object.entries(progress)) {
      if (!actor || !rows || typeof rows !== 'object' || Array.isArray(rows)) continue;
      const chats = actors.get(actor) ?? new Map<string, MessageCheckpoint>();
      for (const [cid, row] of Object.entries(rows)) {
        if (!cid || !validProgress(row)) continue;
        if (row.reviewedAtMs !== undefined && (!Number.isSafeInteger(row.reviewedAtMs) || row.reviewedAtMs < 0)) continue;
        chats.set(cid, mergeCheckpoint(chats.get(cid), row));
      }
      if (chats.size) actors.set(actor, chats);
    }
  }
  const retained = [...actors].flatMap(([actor, chats]) => [...chats].map(([cid, row]) => ({ actor, cid, row })));
  retained.sort((a, b) => order(b.row, a.row) || (a.actor !== b.actor ? (a.actor < b.actor ? -1 : 1)
    : a.cid === b.cid ? 0 : a.cid < b.cid ? -1 : 1));
  const result = new Map<string, Array<[string, MessageCheckpoint]>>();
  let remaining = MAX_SEEN_TOTAL;
  for (const { actor, cid, row } of retained) {
    const rows = result.get(actor) ?? [];
    if (rows.length >= MAX_CHECKPOINTS) continue;
    if (row.seen) {
      if (!remaining) delete row.seen;
      else {
        row.seen = row.seen.slice(-remaining);
        remaining -= row.seen.length;
      }
    }
    if (!row.count && !row.seen?.length) continue;
    rows.push([cid, row]);
    result.set(actor, rows);
  }
  return { messageProgress: Object.fromEntries([...result].map(([actor, rows]) => [actor, Object.fromEntries(rows.reverse())])) };
}
