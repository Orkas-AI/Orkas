import { createHash } from 'node:crypto';
import { stat, unlink } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { createLogger } from '../../logger';
import { userActivityScanFile, userActivityScanStoreFile } from '../../paths';
import { readJson } from '../../storage';
import { ACTIVITY_SOURCE_MODEL_LIMIT, planActivityBatches, type ProjectSummary } from './batch';
import { activityCardSchema } from './digest';
import { activityUrlsSchema } from './links';
import { ACTIVITY_PAGE_LIMIT, ACTIVITY_SCAN_STREAM_LIMIT, type ActivityPager } from './paging';
import { ActivityReadFailure, activityFailureReason, activityToolReadFailure, isActivityReadFailure, larkReadFailure } from './failures';
import type { ReadTool } from './pollers';
import { withActivityScanStore, type ActivityScanStore } from './scan-store';
import { ACTIVITY_FAILURE_REASONS, ACTIVITY_LOOKBACK_MS, ACTIVITY_REFERENCE_ID_PATTERN, activityTimestampInWindow,
  type ActivityCard, type ActivityFailureReason, type ActivityItem, type ActivityResult, type ActivityRun, type ActivityWindow } from './state';

const PENDING_LIMIT = 160;
const PART_LIMIT = 32;
const INLINE_RETRY_MAX_DELAY_MS = 5000;
const log = createLogger('connector-activity');
const stamp = z.number().int().nonnegative();
const hash = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const itemSchema = z.object({ id: z.string().min(1).max(180), threadId: z.string().min(1).max(180), at: stamp,
  subject: z.string().max(240), sender: z.string().max(180), preview: z.string().max(600),
  referenceId: z.string().regex(ACTIVITY_REFERENCE_ID_PATTERN).optional(), urls: activityUrlsSchema, unread: z.literal(true).optional() });
const deltaCursor = z.string().min(1).max(16_384);
const streamSchema = z.object({ cursor: deltaCursor.nullable(), index: stamp,
  tokens: z.array(hash).max(ACTIVITY_SCAN_STREAM_LIMIT), done: z.boolean() });
const streamsSchema = z.record(z.string().min(1).max(250), streamSchema);
const scanSchema = z.object({ version: z.literal(1), deviceId: z.string().min(1).max(180),
  connection: z.string().regex(/^[a-f0-9]{64}$/), enabledAt: stamp, automatic: z.boolean(), base: stamp.nullable(),
  resourceScope: z.string().max(606).optional(), deltaCursor: deltaCursor.optional(), nextDeltaCursor: deltaCursor.optional(),
  from: stamp, until: stamp, collected: z.boolean(), part: z.object({ from: stamp, until: stamp, resets: stamp }),
  laterEnds: z.array(stamp).max(PART_LIMIT), streams: streamsSchema,
  latest: z.object({ from: stamp, until: stamp, streams: streamsSchema }).optional(),
  pending: z.array(itemSchema).max(PENDING_LIMIT), cards: z.array(activityCardSchema),
  readBackoff: z.object({ until: stamp, reason: z.enum(ACTIVITY_FAILURE_REASONS) }).optional() });
const legacyScanSchema = scanSchema.extend({ digested: z.array(hash).max(16_384) });

type Scan = z.infer<typeof scanSchema>;
type Source = ActivityRun['sources'][number];
type DigestBatch = ReturnType<typeof planActivityBatches>['batches'][number];
export type ActivityScanFailureStage = 'activity_collect' | 'activity_digest';
const fingerprint = (data: string) => createHash('sha256').update(data).digest('base64url');
const eventKey = (id: string, at: number) => fingerprint(JSON.stringify([id, at]));

function bisectPart(scan: Scan, resolution: number): Scan {
  const { from, until } = scan.part;
  const middle = Math.floor((from + (until - from) / 2) / resolution) * resolution;
  if (middle <= from || middle >= until || scan.laterEnds.length >= PART_LIMIT) return scan;
  return { ...scan, part: { from, until: middle, resets: 0 }, laterEnds: [until, ...scan.laterEnds], streams: {} };
}

function restoreScan(prior: Scan | undefined, deviceId: string, source: Source, chatCutoff: number | undefined) {
  const from = Math.max(source.from, chatCutoff ?? 0);
  let lastDeltaCursor: string | undefined;
  if (prior) {
    if (prior.deviceId === deviceId && prior.connection === source.connection && prior.enabledAt === source.enabledAt
      && prior.automatic === !!source.automatic && prior.resourceScope === source.resourceScope && prior.until <= source.until) {
      const compatibleStart = source.coveredUntil === null || prior.from === source.from
        || (chatCutoff !== undefined && prior.from >= source.from && prior.from <= from);
      const latest = prior.latest;
      const expired = chatCutoff !== undefined && prior.until <= chatCutoff;
      if (prior.base === source.coveredUntil && compatibleStart && (!expired || (latest && latest.until > chatCutoff))
        && (!latest || (latest.from >= prior.until && latest.from <= latest.until && latest.until <= source.until
          && Object.keys(latest.streams).length <= ACTIVITY_SCAN_STREAM_LIMIT))
        && prior.from <= prior.part.from && prior.part.from <= prior.part.until && prior.part.until <= prior.until
        && [prior.part.until, ...prior.laterEnds].every((end, index, ends) => index === 0 || end > ends[index - 1])
        && (prior.laterEnds.at(-1) ?? prior.part.until) === prior.until
        && Object.keys(prior.streams).length <= ACTIVITY_SCAN_STREAM_LIMIT) {
        return { scan: expired ? { ...prior, collected: true } : prior, resumed: true };
      }
      // Only the account's confirmed coverage can promote a delta cursor.
      if (prior.collected && !prior.pending.length && source.coveredUntil === prior.until) {
        lastDeltaCursor = prior.nextDeltaCursor;
      }
    }
  }
  const scan: Scan = { version: 1, deviceId, connection: source.connection, enabledAt: source.enabledAt, automatic: !!source.automatic,
    resourceScope: source.resourceScope, deltaCursor: lastDeltaCursor,
    base: source.coveredUntil, from, until: source.until, collected: false,
    part: { from, until: source.until, resets: 0 }, laterEnds: [], streams: {}, pending: [], cards: [] };
  return { scan, resumed: false };
}

async function readLegacyScan(file: string): Promise<z.infer<typeof legacyScanSchema> | undefined> {
  try {
    const parsed = legacyScanSchema.safeParse(await readJson(file, { strict: true }));
    return parsed.data;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
  }
}

interface ActivityScanOptions {
  collect(window: ActivityWindow, pager: ActivityPager, wrapRead: (read: ReadTool) => ReadTool): Promise<unknown>;
  signal?: AbortSignal;
  retryReads?: boolean;
  findReadStates?(items: readonly ActivityItem[]): Promise<ReadonlyMap<string, boolean | null>>;
  modelInput(): Promise<[language: string, projects: ProjectSummary[], maxChars: number]>;
  digest(batch: DigestBatch, projects: Set<string>, readRounds: number, consumeRequest: () => void): Promise<ActivityCard[]>;
  publishCards?(cards: ActivityCard[]): Promise<void>;
  canSave(): boolean;
  canAcknowledgeCards?(): boolean;
  onError(stage: ActivityScanFailureStage, reason: ActivityFailureReason): void;
}

/** Pages and completed model batches are persisted before exposing any coverage. */
export async function runActivityScan(uid: string, deviceId: string, source: Source, options: ActivityScanOptions): Promise<ActivityResult> {
  if (!options.canSave()) throw new Error('activity_cancelled');
  // Keep resuming a device-local database from the previous version if one exists.
  const deviceLocal = `device-local/${source.id}`;
  const previous = await stat(userActivityScanStoreFile(uid, deviceLocal)).catch(error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  });
  const storeId = previous?.isFile() ? deviceLocal : source.id;
  return withActivityScanStore(uid, storeId, store => scanActivity(uid, deviceId, source, options, storeId, store));
}

async function scanActivity(uid: string, deviceId: string, source: Source, options: ActivityScanOptions,
  storeId: string, store: ActivityScanStore): Promise<ActivityResult> {
  const lark = source.id === 'feishu' || source.id === 'lark';
  const larkApproval = source.id === 'feishu:approvals' || source.id === 'lark:approvals';
  const outlook = source.id === 'm365-mail' || source.id === 'm365-calendar';
  const chatCutoff = ['feishu', 'lark', 'dingtalk'].includes(source.id) ? Math.max(0, source.until - ACTIVITY_LOOKBACK_MS) : undefined;
  const checkpoint = store.readCheckpoint();
  const legacyFile = userActivityScanFile(uid, source.id);
  const legacy = checkpoint ? undefined : await readLegacyScan(legacyFile);
  const prior = scanSchema.safeParse(checkpoint?.snapshot ?? legacy).data;
  const restored = restoreScan(prior, deviceId, source, chatCutoff);
  const backoff = prior?.deviceId === deviceId && prior.connection === source.connection && prior.resourceScope === source.resourceScope
    && prior.readBackoff && prior.readBackoff.until > Date.now() ? prior.readBackoff : undefined;
  if (backoff && !restored.resumed) {
    // Switching fetch mode must not clear the provider's cooldown or replace the old checkpoint.
    options.onError('activity_collect', backoff.reason);
    return { ...source, count: 0, complete: false, madeProgress: false };
  }
  const initial = restored.scan;
  let scan = initial;
  let revision = checkpoint?.revision;
  // The CLI displays a message at minute resolution. The same message can be
  // clamped to the later window's start when the provider's second bounds overlap.
  const keyFor = (item: ActivityItem) => eventKey(item.id, lark ? Math.floor(item.at / 60_000) * 60_000 : item.at);
  const initialPending = new Set(initial.pending.map(keyFor));
  // Only positions that survive a cursor rewind count as saved page progress.
  const savedPositions = new WeakSet<Scan['streams'][string]>();
  const save = (next: Scan, receipts: readonly string[] = [], reset = false) => {
    revision = store.save(revision, next, receipts, reset, options.canSave);
    scan = next;
  };
  // Keep the original window for provider cursors, while dropping chat that
  // expired since the last run before it can use the pending or model budget.
  const currentPending = chatCutoff === undefined ? scan.pending : scan.pending.filter(item => item.at >= chatCutoff);
  if (!checkpoint || !restored.resumed || currentPending.length !== scan.pending.length) {
    save({ ...scan, pending: currentPending }, restored.resumed ? legacy?.digested : undefined, !restored.resumed);
  }
  if (legacy) await unlink(legacyFile).catch(error => {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') log.warn('legacy activity checkpoint cleanup failed');
  });
  // A zero-width latest window records the point reached after the old window.
  // The account checkpoint advances only after both windows finish.
  const latestThrough = scan.latest?.until ?? scan.until;
  if (lark && !scan.collected && source.until > latestThrough && (!scan.latest || scan.latest.from === latestThrough)) {
    save({ ...scan, latest: { from: latestThrough, until: source.until, streams: {} } });
  }
  // The latest window may borrow two pages per stream, leaving one for backfill.
  const usedPages = lark || outlook ? new Map<string, number>() : undefined;
  let retryUsed = false;
  let deferredRead = backoff && new ActivityReadFailure('activity_read_deferred', backoff.reason);
  const wrapRead = (read: ReadTool): ReadTool => async (tool, args) => {
    const larkSearch = lark && tool === 'execute_read' && args.action === 'im.+messages-search';
    const larkApprovalRead = larkApproval && tool === 'execute_read' && args.action === 'approval.tasks.query';
    const cursor = (args.parameters as { page_token?: unknown } | undefined)?.page_token;
    const readPage = async () => {
      if (!options.canSave()) throw new Error('activity_cancelled');
      if (deferredRead) throw deferredRead;
      const reply = await read(tool, args);
      const result = reply as Record<string, unknown> | null;
      if (result?.isError === true) {
        const failure = larkSearch || larkApprovalRead
          ? larkReadFailure(result, larkSearch && typeof cursor === 'string' && cursor.length > 0) : activityToolReadFailure(result);
        if (failure) throw failure;
      }
      return reply;
    };
    for (;;) {
      try {
        return await readPage();
      } catch (error) {
        if (!options.canSave()) throw new Error('activity_cancelled');
        const failure = activityToolReadFailure(error);
        if (!failure) throw error;
        const { reason, advice } = failure;
        if (advice?.rejectedLarkSearchCursor) throw failure;
        const pause = Math.max(1000, advice?.retryAfterMs ?? 0);
        if (!options.retryReads || retryUsed || !advice?.retryable || pause > INLINE_RETRY_MAX_DELAY_MS) {
          if (reason === 'rate_limit' || reason === 'auth' || reason === 'reconnect' || advice?.retryable) {
            deferredRead = failure;
            if (advice?.retryAfterMs) {
              save({ ...scan, readBackoff: { until: Math.min(Number.MAX_SAFE_INTEGER, Date.now() + advice.retryAfterMs), reason } });
            }
          }
          log.warn('Connector activity read failed', { source: source.id, reason, provider_code: advice?.providerCode });
          throw failure;
        }
        retryUsed = true;
        log.info('Retrying connector activity read', { source: source.id, wait_ms: pause, provider_code: advice.providerCode });
        await delay(pause, undefined, { signal: options.signal }).catch(error => {
          if (!options.canSave()) throw new Error('activity_cancelled');
          throw error;
        });
      }
    }
  };
  const collectPart = async (latest: boolean) => {
    const { from, until } = latest ? scan.latest! : scan.part;
    const window = { from, until };
    const streams = () => latest ? scan.latest!.streams : scan.streams;
    const withStream = (stream: string, position: z.infer<typeof streamSchema>): Scan => {
      const updated = { ...streams(), [stream]: position };
      return latest ? { ...scan, latest: { ...scan.latest!, streams: updated } } : { ...scan, streams: updated };
    };
    const initialPosition = () => ({ cursor: null, index: 0, tokens: [], done: false });
    const rewind = (stream: string, pending = scan.pending) => {
      const position = initialPosition();
      const next = { ...withStream(stream, position), pending };
      if (latest) save(next);
      else {
        const resets = scan.part.resets;
        next.part = { ...scan.part, resets: resets + 1 };
        // Gmail's search bounds have second resolution.
        save(source.id === 'gmail' && resets >= 1 ? bisectPart(next, 1000) : next);
      }
      return position;
    };
    let verified = true;
    const pager: ActivityPager = {
      get deltaCursor() { return scan.deltaCursor; },
      get initial() { return scan.base === null; },
      isDone(stream) { return Object.hasOwn(streams(), stream) && streams()[stream].done; },
      markUnverified() { verified = false; },
      async collect(stream, read, pageLimit = ACTIVITY_PAGE_LIMIT) {
        const exists = Object.hasOwn(streams(), stream);
        let position = exists ? streams()[stream] : initialPosition();
        const items: ActivityItem[] = [];
        if (position.done) return items;
        if (!exists && Object.keys(streams()).length >= ACTIVITY_SCAN_STREAM_LIMIT) { verified = false; return items; }
        const resumedPosition = position;
        const limit = Math.min(pageLimit, latest && !scan.collected ? ACTIVITY_PAGE_LIMIT - 1 : ACTIVITY_PAGE_LIMIT);
        for (let calls = usedPages?.get(stream) ?? 0; calls < limit && !position.done; calls++) {
          if (scan.pending.length >= PENDING_LIMIT) { verified = false; break; }
          usedPages?.set(stream, calls + 1);
          let response;
          try { response = await read(position.cursor, position.index); }
          catch (error) {
            if (!options.canSave() || error instanceof Error && error.message === 'activity_cancelled') throw error;
            if (isActivityReadFailure(error) && error.advice?.rejectedLarkSearchCursor) {
              // Keep receipts and pending items, but trust only cursors from the reopened search.
              position = rewind(stream);
              if (options.retryReads && !retryUsed && calls + 1 < limit) {
                retryUsed = true;
                log.info('Restarting connector activity search after cursor rejection', { source: source.id, provider_code: error.advice.providerCode });
                continue;
              }
              log.warn('Connector activity read failed', { source: source.id, reason: error.reason, provider_code: error.advice.providerCode });
              throw error;
            }
            if (isActivityReadFailure(error) && (error.reason !== 'unknown' || error.advice)) throw error;
            if (resumedPosition.index > 0 && resumedPosition === position) {
              rewind(stream);
            }
            throw error;
          }
          const pending = new Map(scan.pending.map(item => [keyFor(item), item]));
          for (const item of response.items) {
            if (chatCutoff !== undefined && item.at < chatCutoff) continue;
            // Graph orders changes by cursor, independent of the local run's clock.
            if (source.id !== 'sharepoint' && !activityTimestampInWindow(item.at, window)) continue;
            const key = keyFor(item);
            if (!store.hasReceipt(key) && (!lark || !store.hasReceipt(eventKey(item.id, item.at)))) pending.set(key, item);
          }
          if (pending.size > PENDING_LIMIT) {
            if (!scan.pending.length) throw new Error('activity_page_limit');
            verified = false;
            break;
          }
          if (response.unverified || response.splitWindow) {
            const next = { ...scan, pending: [...pending.values()] };
            save(response.splitWindow && !latest ? bisectPart(next, 1) : next);
            verified = false;
            break;
          }
          const token = response.next && fingerprint(response.next);
          if (token && (position.tokens.includes(token) || position.tokens.length >= ACTIVITY_SCAN_STREAM_LIMIT)) {
            rewind(stream, [...pending.values()]);
            throw new Error('activity_repeated_page');
          }
          position = { cursor: response.next, index: position.index + 1, done: response.next === null,
            tokens: token ? [...position.tokens, token] : [] };
          save({ ...withStream(stream, position), pending: [...pending.values()],
            deltaCursor: response.resetDeltaCursor ? undefined : scan.deltaCursor,
            nextDeltaCursor: response.deltaCursor ?? scan.nextDeltaCursor });
          savedPositions.add(position);
          items.push(...response.items);
        }
        if (!position.done) verified = false;
        return items;
      },
    };
    try {
      await options.collect(window, pager, wrapRead);
      if (deferredRead) throw deferredRead;
      if (verified) {
        if (latest) {
          save({ ...scan, latest: { from: until, until, streams: {} } });
        } else {
          const [nextEnd, ...laterEnds] = scan.laterEnds;
          save(nextEnd === undefined ? { ...scan, collected: true } : { ...scan, laterEnds, streams: {},
            part: { from: until, until: nextEnd, resets: 0 } });
        }
      }
    } catch (error) {
      if (!(error instanceof Error && error.message === 'activity_cancelled')) options.onError('activity_collect', activityFailureReason(error));
    }
  };
  if (deferredRead) options.onError('activity_collect', deferredRead.reason);
  else if (scan.latest && scan.latest.from < scan.latest.until) await collectPart(true);
  for (let part = 0; part < ACTIVITY_PAGE_LIMIT && !scan.collected && !deferredRead; part++) {
    const { from, until } = scan.part;
    await collectPart(false);
    if (!outlook || (from === scan.part.from && until === scan.part.until)) break;
  }

  let count = 0;
  let savedReadReceipts = false;
  if (scan.pending.length) {
    try {
      const readStates = deferredRead ? undefined : await options.findReadStates?.(scan.pending);
      if (readStates?.size) {
        const skipped: string[] = [];
        const pending = scan.pending.filter(item => {
          if (readStates.get(item.id) !== true) return true;
          skipped.push(keyFor(item));
          return false;
        });
        if (skipped.length) {
          save({ ...scan, pending }, skipped);
          savedReadReceipts = true;
        }
      }
      if (scan.pending.length) {
        const [language, projects, maxChars] = await options.modelInput();
        const { batches, projectIds } = planActivityBatches(language, projects, source.id, scan.pending, maxChars, readStates);
        let remaining = ACTIVITY_SOURCE_MODEL_LIMIT;
        for (const [index, batch] of batches.entries()) {
          const cards = await options.digest(batch, projectIds, remaining - (batches.length - index), () => {
            if (remaining <= 0) throw new Error('activity_model_budget');
            remaining--;
          });
          const covered = new Set(batch.items.map(keyFor));
          const merged = new Map(scan.cards.map(card => [card.id, card]));
          for (const card of cards) if (card.at >= (merged.get(card.id)?.at ?? 0)) merged.set(card.id, card);
          save({ ...scan, pending: scan.pending.filter(item => !covered.has(keyFor(item))),
            cards: [...merged.values()].sort((a, b) => b.at - a.at) }, [...covered]);
          count += covered.size;
          const updated = cards.filter(card => merged.get(card.id) === card);
          if (updated.length) await options.publishCards?.(updated);
        }
      }
    } catch (error) {
      // A token backstop is a normal incomplete window: committed batches stay
      // covered and the saved pending items can resume on the next source run.
      if (!(error instanceof Error && error.message === 'activity_cancelled')
        && (error as { code?: unknown } | undefined)?.code !== 'TASK_TOKEN_LIMIT_REACHED') options.onError('activity_digest', 'digest');
    }
  }
  const latest = scan.latest;
  const complete = scan.collected && !scan.pending.length && (!latest || latest.from === latest.until);
  const madeProgress = savedReadReceipts || (scan.collected && !initial.collected) || scan.part.from > initial.part.from
    || (latest?.from ?? initial.until) > (initial.latest?.from ?? initial.until)
    || Object.values(scan.streams).some(position => savedPositions.has(position))
    || Object.values(latest?.streams ?? {}).some(position => savedPositions.has(position))
    || scan.pending.some(item => !initialPending.has(keyFor(item)));
  return { ...source, count, cards: scan.cards, complete, madeProgress, coveredUntil: complete && latest ? latest.until : scan.until,
    acknowledgeCards: async () => {
      if (!scan.cards.length) return;
      await withActivityScanStore(uid, storeId, current => {
        if (current.readCheckpoint()?.revision !== revision) return;
        revision = current.save(revision, { ...scan, cards: [] }, [], false, options.canAcknowledgeCards ?? options.canSave);
        scan = { ...scan, cards: [] };
      });
    } };
}
