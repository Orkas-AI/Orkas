/** Machine-private request identities and completed outputs; no account spending state. */
import { isDeepStrictEqual } from 'node:util';
import { readDirectionSnapshot, timelinePolicy } from './video_shot_plan';
import { revisionOf } from './video_storyboard_view';
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { appConversationRoot, userLocalRoot } from '../paths';
import { writeJson } from '../storage';
import { fileEditLock } from '../util/locks';

export type ProductionRequestKind = 'image' | 'video';
export type ConfiguredQuoteItem = {
  kind: ProductionRequestKind;
  shot: string;
  route: string;
  parameters: string;
  count: number;
};
type ConfiguredQuote = {
  id: string;
  reviewId: string;
  proposedTurn: string;
  expires: number;
  items: ConfiguredQuoteItem[];
  narration?: boolean;
  answer?: { accepted: boolean; formMessageId: string };
  executionTurn?: string;
};

function validConfiguredQuote(value: unknown): value is ConfiguredQuote {
  if (!value || typeof value !== 'object') return false;
  const q = value as Partial<ConfiguredQuote>;
  return typeof q.id === 'string' && typeof q.reviewId === 'string' && typeof q.proposedTurn === 'string'
    && Number.isSafeInteger(q.expires) && Array.isArray(q.items) && q.items.length > 0
    && q.items.every(item => item && (item.kind === 'image' || item.kind === 'video')
      && typeof item.shot === 'string' && typeof item.route === 'string' && typeof item.parameters === 'string'
      && Number.isSafeInteger(item.count) && item.count > 0)
    && (q.narration === undefined || q.narration === true)
    && (q.answer === undefined || (!!q.answer && typeof q.answer.accepted === 'boolean' && typeof q.answer.formMessageId === 'string'))
    && (q.executionTurn === undefined || typeof q.executionTurn === 'string');
}

const CONFIGURED_QUOTE_LIFETIME_MS = 23 * 60 * 60 * 1000;

type RequestKey = { userId: string; scope: string };
export type ProductionRequestRecord = {
  kind: ProductionRequestKind;
  state: 'reserved' | 'settled';
  at: string;
  output?: string;
  video_route?: string;
  quote_slot?: { quote: string; shot: string; route: string; parameters: string };
  production?: { dir: string; shot: string };
};
type RequestBook = { version: 1; scope: string; entries: Record<string, ProductionRequestRecord> };

export function productionRequestStatePath({ userId, scope }: RequestKey): string {
  const id = createHash('sha256').update(scope).digest('hex').slice(0, 32);
  const root = appConversationRoot(userId, scope) ?? userLocalRoot(userId);
  return path.join(root, 'video_studio', 'requests', `${id}.json`);
}

async function readRequests(file: string): Promise<RequestBook | null> {
  let raw: string;
  try { raw = await fs.readFile(file, 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error('The generation request history could not be read. It was preserved.');
  }
  try {
    const book = JSON.parse(raw) as RequestBook;
    if (book?.version !== 1 || typeof book.scope !== 'string' || !book.entries
      || typeof book.entries !== 'object' || Array.isArray(book.entries)) throw new Error();
    for (const entry of Object.values(book.entries)) {
      if (!entry || !['image', 'video'].includes(entry.kind) || !['reserved', 'settled'].includes(entry.state)
        || typeof entry.at !== 'string' || !Number.isFinite(Date.parse(entry.at))
        || (entry.output !== undefined && typeof entry.output !== 'string')
        || (entry.video_route !== undefined && typeof entry.video_route !== 'string')
        || (entry.quote_slot !== undefined && (!entry.quote_slot
          || typeof entry.quote_slot.quote !== 'string' || typeof entry.quote_slot.shot !== 'string'
          || typeof entry.quote_slot.route !== 'string' || typeof entry.quote_slot.parameters !== 'string'))
        || (entry.production !== undefined && (!entry.production || typeof entry.production !== 'object'
          || typeof entry.production.dir !== 'string' || typeof entry.production.shot !== 'string'))) throw new Error();
    }
    return book;
  } catch {
    throw new Error('The generation request history could not be read. It was preserved.');
  }
}

export async function productionRequestHold(input: RequestKey & { fingerprint: string }): Promise<ProductionRequestRecord | null> {
  const book = await readRequests(productionRequestStatePath(input));
  return book && Object.hasOwn(book.entries, input.fingerprint) ? book.entries[input.fingerprint] : null;
}

/** Reserve one structured identity atomically. A pending identity is not permission to replay it. */
export async function reserveProductionRequest(input: RequestKey & {
  fingerprint: string;
  kind: ProductionRequestKind;
  sendAgain?: boolean;
  videoRoute?: string;
  production?: { dir: string; shot: string };
  quoteSlot?: ProductionRequestRecord['quote_slot'];
}): Promise<{ status: 'reserved' | 'already_reserved' | 'already_settled' }> {
  if (!/^[a-f0-9]{64}$/.test(input.fingerprint)) throw new Error('Invalid generation request identity.');
  const file = productionRequestStatePath(input);
  return fileEditLock(file).runExclusive(async () => {
    const book: RequestBook = await readRequests(file) ?? { version: 1, scope: input.scope, entries: {} };
    const existing = Object.hasOwn(book.entries, input.fingerprint) ? book.entries[input.fingerprint] : undefined;
    if (existing && !(input.sendAgain && existing.state === 'settled')) {
      return { status: existing.state === 'settled' ? 'already_settled' : 'already_reserved' };
    }
    if (existing) {
      const stem = `${input.fingerprint}#${existing.at}`;
      let key = stem;
      for (let index = 2;Object.hasOwn(book.entries, key);index += 1) key = `${stem}#${index}`;
      book.entries[key] = existing;
    }
    book.entries[input.fingerprint] = {
      kind: input.kind,
      state: 'reserved',
      at: new Date().toISOString(),
      ...(input.videoRoute ? { video_route: input.videoRoute } : {}),
      ...(input.quoteSlot ? { quote_slot: input.quoteSlot } : {}),
      ...(input.production ? { production: input.production } : {}),
    };
    await writeJson(file, book);
    return { status: 'reserved' };
  });
}

export async function settleProductionRequest(input: RequestKey & { fingerprint: string; output?: string }): Promise<void> {
  const file = productionRequestStatePath(input);
  await fileEditLock(file).runExclusive(async () => {
    const book = await readRequests(file);
    const entry = book && Object.hasOwn(book.entries, input.fingerprint) ? book.entries[input.fingerprint] : undefined;
    if (!book || !entry) throw new Error('Generation request reservation is unavailable.');
    entry.state = 'settled';
    if (input.output) entry.output = input.output;
    await writeJson(file, book);
  });
}

/** Only a definite failure before dispatch releases a pending identity. */
export async function releaseProductionRequest(input: RequestKey & { fingerprint: string }): Promise<void> {
  const file = productionRequestStatePath(input);
  await fileEditLock(file).runExclusive(async () => {
    const book = await readRequests(file);
    if (!book || !Object.hasOwn(book.entries, input.fingerprint) || book.entries[input.fingerprint].state === 'settled') return;
    delete book.entries[input.fingerprint];
    await writeJson(file, book);
  });
}

/** Local request facts only; no provider charge or account-balance assertion. */
export async function productionRequestStatus(input: RequestKey): Promise<{ pending: number; completed: number }> {
  const book = await readRequests(productionRequestStatePath(input));
  const counts = { pending: 0, completed: 0 };
  for (const entry of Object.values(book?.entries ?? {})) {
    if (entry.state === 'reserved') counts.pending += 1;
    else counts.completed += 1;
  }
  return counts;
}

/** A canvas shot stays blocked while any earlier generation for it is unresolved. */
export async function hasPendingProductionRequest(input: RequestKey & {
  productionDirAbs: string;
  shot: string;
  kind: ProductionRequestKind;
}): Promise<boolean> {
  const book = await readRequests(productionRequestStatePath(input));
  return Object.values(book?.entries ?? {}).some(entry => entry.state === 'reserved' && entry.kind === input.kind
    && entry.production?.shot === input.shot
    && path.resolve(entry.production.dir) === path.resolve(input.productionDirAbs));
}

// Storyboard approval belongs to a specific local production and revision.
// Keep it separate from the generation ledger and provider authorization.
type VideoRef = { root: string; video: string };
type BudgetKey = RequestKey;
type ProductionBudget = {
  version: 1;
  scope: string;
  review?: Review;
  configuredQuote?: ConfiguredQuote;
  review_wanted?: VideoRef[];
  reviewed?: VideoRef[];
};
function emptyBudget(scope: string): ProductionBudget { return { version: 1, scope }; }
function budgetPath(key: BudgetKey): string {
  return productionRequestStatePath(key).replace(/\.json$/, '.storyboard.json');
}
async function readBudget(file: string, requireReadable = false): Promise<ProductionBudget | null> {
  try {
    const data = JSON.parse(await fs.readFile(file, 'utf8'));
    const valid = (v: VideoRef) => typeof v?.root === 'string' && typeof v.video === 'string';
    if (data?.version !== 1 || typeof data.scope !== 'string'
      || (data.reviewed !== undefined && (!Array.isArray(data.reviewed) || !data.reviewed.every(valid)))
      || (data.review_wanted !== undefined && (!Array.isArray(data.review_wanted) || !data.review_wanted.every(valid)))
      || (data.review !== undefined && (!valid(data.review) || !['selected', 'approved', 'unpriced'].includes(data.review.stage)
        || typeof data.review.revision !== 'string' || typeof data.review.id !== 'string'))
      || (data.configuredQuote !== undefined && !validConfiguredQuote(data.configuredQuote))) throw new Error();
    return data;
  } catch (err) {
    if (requireReadable && (err as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('The saved storyboard review could not be read.');
    return null;
  }
}

type ReviewTarget = BudgetKey & { root: string; video: string; revision: string; route: string; model?: string };
type Review = Omit<ReviewTarget, keyof BudgetKey> & {
  id: string;
  number: number;
  /** A direct edit may be reviewed before there is a corresponding numbered export. */
  projectedContent?: string;
  cutRevision?: string;
  stage: 'selected' | 'approved' | 'unpriced';
  unpricedTurnId?: string;
  narration?: boolean;
  videoOff: boolean;
  strict: boolean;
};

/** Validate a shot-bound plan against the same saved cut the host reviewed. */
export async function validateTimelinePlan(
  userId: string, review: Review, planned: unknown[],
): Promise<{ reason: string } | { disabled: true } | undefined> {
  if (planned.length > 300) return { reason: 'List up to 300 planned services.' };
  const cut = review.cutRevision
    ? await timelinePolicy(userId, review.root, review.video).catch(() => undefined)
    : undefined;
  if (!cut || revisionOf(cut.manifest) !== review.cutRevision) {
    return { reason: 'Save the current timeline with video.import and review its latest revision.' };
  }
  for (const [index, value] of planned.entries()) {
    const row = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
    const count = row.count === undefined ? 1 : row.count;
    if (typeof count !== 'number' || !Number.isInteger(count) || count < 1 || count > 20) {
      return { reason: `planned[${index}].count must be an integer from 1 to 20.` };
    }
    const scene = cut.manifest.scenes.find(scene => scene.id === row.shot);
    const policy = cut.policy.shots.find(shot => shot.id === row.shot);
    if (row.kind === 'video' && cut.videoOff) return { disabled: true };
    if (!scene || scene.design?.scene3d || scene.design?.locked || policy?.locked
        || (row.kind === 'video' && (scene.design?.need !== 'motion' || scene.design.use_source))) {
      return { reason: `planned[${index}].shot must be an eligible, unlocked scene ID for that service on this video.` };
    }
  }
}

function editable(snapshot: Awaited<ReturnType<typeof readDirectionSnapshot>>, revision: string, archived = false) {
  // A saved cut stays open to more media while it is in production. Earlier approval grants no provider access.
  const open = snapshot?.data.next === 'review'
    || (!archived && !!snapshot && 'timeline' in snapshot && snapshot.data.next === 'produce' && !snapshot.data.delivery);
  return snapshot?.revision === revision && open && !('pendingImport' in snapshot) && snapshot.data.output === 'video'
    && (archived || snapshot.data.timeline_base === undefined || 'timeline' in snapshot);
}

function reviewedContent({ number, next, approvedAt, shots, ...data }: Record<string, any>) {
  return { ...data, shots: shots.map(({ redo, ...shot }: Record<string, unknown>) => shot) };
}

function reviewDigest(data: Record<string, any>) {
  return createHash('sha256').update(JSON.stringify(reviewedContent(data))).digest('hex');
}

// The hash covers all creative fields. Only the approval stamp and completion
// of planned retakes can change between the review and the final export.
async function currentReview(review: Review, executing = false): Promise<boolean> {
  const read = (n?: number) => readDirectionSnapshot(review.root, review.video, n).catch(() => undefined);
  const latest = await read();
  if (!latest || 'pendingImport' in latest || (review.cutRevision && !('timeline' in latest))) return false;
  if (editable(latest, review.revision)) return true;
  if (!executing) return false;
  if (latest.data.next !== 'produce' || !latest.data.approvedAt || latest.data.delivery) return false;
  const original = await read(review.number);
  const approved = await read(review.number + 1);
  if (!approved || approved.data.next !== 'produce' || approved.data.approvedAt !== latest.data.approvedAt) return false;
  if (review.projectedContent) {
    if (reviewDigest(approved.data) !== review.projectedContent) return false;
  } else if (!original || !editable(original, review.revision, true)
    || !isDeepStrictEqual(reviewedContent(original.data), reviewedContent(approved.data))) return false;
  return isDeepStrictEqual(reviewedContent(approved.data), reviewedContent(latest.data));
}

export async function canvasReviewRoute(key: BudgetKey & { root: string; video: string; revision: string }) {
  const review = (await readBudget(budgetPath(key)))?.review;
  return review && review.root === key.root && review.video === key.video && review.revision === key.revision
    ? review.route : undefined;
}

/** Keep the storyboard's configured route on its own reviewed shots. This is
 * routing only. The provider and request still go through normal admission. */
export async function configuredReviewRoute(key: BudgetKey & { root: string; shot?: string }): Promise<string | undefined> {
  if (!key.shot) return;
  const review = (await readBudget(budgetPath(key), true))?.review;
  if (!review?.route || review.root !== key.root || review.stage === 'selected' || !await currentReview(review, true)) return;
  const snapshot = await readDirectionSnapshot(review.root, review.video).catch(() => undefined);
  if (snapshot?.data.shots.some((shot: { id?: string }) => shot.id === key.shot)) return review.route;
}

function makeReview(input: ReviewTarget, data: Record<string, any>, stage: 'selected' | 'approved'): Review {
  const { root, video, route, revision, model } = input;
  return {
    root, video, route, revision, number: data.number, ...(model ? { model } : {}), id: randomUUID(),
    videoOff: data.production?.video === 'off',
    strict: data.production?.limit != null || data.shots.some((shot: { limit?: number }) => shot.limit != null),
    stage,
  };
}
export async function updateCanvasReview(input: ReviewTarget, action: 'select' | 'approve') {
  const file = budgetPath(input);
  return fileEditLock(file).runExclusive(async () => {
    const snapshot = await readDirectionSnapshot(input.root, input.video).catch(() => undefined);
    if (!snapshot || !editable(snapshot, input.revision)) return false;
    if (snapshot.data.production?.video === 'off' && input.route) return false;
    const budget = await readBudget(file, true) ?? emptyBudget(input.scope);
    budget.review = makeReview(input, snapshot.data, action === 'approve' ? 'approved' : 'selected');
    if (action === 'approve') acceptStoryboard(budget, input);
    if ('timeline' in snapshot) budget.review.cutRevision = snapshot.timeline;
    if ('projected' in snapshot) budget.review.projectedContent = reviewDigest(snapshot.data);
    await writeJson(file, budget);
    return true;
  });
}
export async function prepareChatReview(key: BudgetKey & { root: string; video: string }) {
  const snapshot = await readDirectionSnapshot(key.root, key.video).catch(() => undefined);
  if (!snapshot || !editable(snapshot, snapshot.revision)) return;
  const revision = snapshot.revision;
  const budget = await readBudget(budgetPath(key), true);
  const previous = budget?.review;
  const kept = previous && previous.root === key.root && previous.video === key.video && previous.revision === revision
    && snapshot.data.production?.video !== 'off' ? previous : undefined;
  const review = makeReview({ ...key, revision, route: kept?.route ?? '', model: kept?.model }, snapshot.data, 'approved');
  if ('timeline' in snapshot) review.cutRevision = snapshot.timeline;
  if ('projected' in snapshot) review.projectedContent = reviewDigest(snapshot.data);

  return { review, previous };
}

type ChatReview = NonNullable<Awaited<ReturnType<typeof prepareChatReview>>> & { automatic?: boolean };

/** A new board up to these limits needs no storyboard confirmation (requester, 2026-12-19). */
export const SIMPLE_BOARD_MAX_SHOTS = 15;
export const SIMPLE_BOARD_MAX_SECONDS = 60;
const MAX_VERSIONS_BYTES = 8 * 1024 * 1024;

/** Whether this video already exists for the user: its board was approved before, or the
 *  production records a delivered version of it (a finished video or a template's film). */
async function knownVideo(key: BudgetKey & { root: string; video: string }) {
  const budget = await readBudget(budgetPath(key), true);
  if (budget?.reviewed?.some(row => sameVideo(row, key))) return true;
  const review = budget?.review;
  if (review?.root === key.root && review.video === key.video && (review.stage !== 'selected')) return true;
  const file = path.join(key.root, 'versions.json');
  try {
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.size > MAX_VERSIONS_BYTES) return false;
    const versions = JSON.parse(await fs.readFile(file, 'utf8'))?.versions;
    return Array.isArray(versions) && versions.some(version => version?.video_id === key.video);
  } catch {
    return false;
  }
}

/** At most 15 shots and 60 seconds, from the board's own frames and fps. A board whose length
 *  cannot be told is not taken as short. */
function simpleBoard(data: { shots: unknown[]; fps?: unknown }) {
  const { shots, fps } = data;
  if (!shots.length || shots.length > SIMPLE_BOARD_MAX_SHOTS || !Number.isInteger(fps) || (fps as number) < 1) return false;
  let frames = 0;
  for (const shot of shots) {
    const length = (shot as { frames?: unknown } | null)?.frames;
    if (!Number.isInteger(length) || (length as number) < 1) return false;
    frames += length as number;
  }
  return frames <= SIMPLE_BOARD_MAX_SECONDS * (fps as number);
}

/** Whether the user need not confirm this board: a short new video or a change to one they already
 *  approved or received, and they did not ask to see it first. */
async function needsNoReview(key: BudgetKey & { root: string; video: string }, data: Record<string, any>) {
  if (reviewRequested(await readBudget(budgetPath(key), true), key)) return false;
  return Array.isArray(data.shots) && (simpleBoard(data as { shots: unknown[] }) || await knownVideo(key));
}

/** The host approves the board itself for a simple video or a change to an existing one, so the
 *  user is not asked to confirm it. External generation needs separate authorization. */
export async function prepareAutoReview(key: BudgetKey & { root: string; video: string }) {
  const snapshot = await readDirectionSnapshot(key.root, key.video).catch(() => undefined);
  if (!snapshot || !editable(snapshot, snapshot.revision) || !await needsNoReview(key, snapshot.data)) return;
  const pending = await prepareChatReview(key);
  if (pending?.review.revision !== snapshot.revision) return;
  return { ...pending, automatic: true };
}

/** The user asked to see this storyboard first. It waits for their confirmation from now on, whatever
 *  its length and whichever step the Agent tries next. Their confirmation clears it. */
export async function holdForUserReview(key: BudgetKey & { root: string; video: string }) {
  const file = budgetPath(key);
  await fileEditLock(file).runExclusive(async () => {
    const budget = await readBudget(file, true) ?? emptyBudget(key.scope);
    if (reviewRequested(budget, key)) return;
    (budget.review_wanted ??= []).push({ root: key.root, video: key.video });
    await writeJson(file, budget);
  });
}

/** What still stands between this video and a local render or delivery, or nothing. This never
 *  records an approval: paid generation has its own provider authorization check. */
export async function productionBlock(key: BudgetKey & { turnId?: string; root: string; video: string }) {
  if (await reviewForExecution(key)) return;
  return storyboardBlock(key);
}

// Read-only canvas checks do not grant execution rights.
async function storyboardBlock(key: BudgetKey & { root: string; video: string }) {
  const issue = await storyboardIssue(key);
  // A direct edit has no storyboard, nor has a cut in the earlier format. Neither waits for one.
  if (issue === 'storyboard_missing' || issue === 'production_mismatch') return;
  if (!['confirmation_required', 'revision_changed', 'plan_required', 'plan_not_covered', 'not_in_review'].includes(issue)) return issue;
  const snapshot = await readDirectionSnapshot(key.root, key.video).catch(() => undefined);
  if (snapshot?.data.output !== 'video') return issue;
  return await needsNoReview(key, snapshot.data) ? undefined : issue;
}

/** Whether the canvas asks the user to confirm this storyboard. Not once they have, nor for a short
 *  or known video, nor while the Agent has yet to save it. */
export async function awaitsStoryboard(key: BudgetKey & { root: string; video: string }) {
  const issue = await storyboardBlock(key).catch(() => undefined);
  return issue === 'confirmation_required' || issue === 'revision_changed' || issue === 'not_in_review';
}

const sameVideo = (a: VideoRef | undefined, b: VideoRef) => a?.root === b.root && a.video === b.video;

function reviewRequested(budget: ProductionBudget | null, key: VideoRef): boolean {
  return !!budget?.review_wanted?.some(row => sameVideo(row, key));
}

function acceptStoryboard(budget: ProductionBudget, { root, video }: VideoRef) {
  budget.review_wanted = budget.review_wanted?.filter(row => !sameVideo(row, { root, video }));
  budget.reviewed = [...(budget.reviewed ?? []).filter(row => !sameVideo(row, { root, video })), { root, video }].slice(-100);
}

// Called under the budget lock. A newer canvas action wins
// over a chat confirmation that was still waiting for an estimate.
function applyChatReview(budget: ProductionBudget, pending: ChatReview) {
  // A request to wait can arrive while the host is preparing a review.
  if (pending.automatic && reviewRequested(budget, pending.review)) return false;

  if (!isDeepStrictEqual(budget.review, pending.previous)) return false;
  budget.review = { ...pending.review };
  acceptStoryboard(budget, pending.review);
  return true;
}

/** Failure-only lookup. Never infer approval or disclose a different production's path. */
export async function storyboardIssue(key: BudgetKey & { root: string; video: string }) {
  const budget = await readBudget(budgetPath(key), true);
  const review = budget?.review;
  try {
    if (!(await fs.stat(key.root)).isDirectory()) return 'production_missing';
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'production_missing' : 'unreadable';
  }
  const snapshot = await readDirectionSnapshot(key.root, key.video).catch(() => null);
  if (snapshot === null) return 'unreadable';
  if (!snapshot && review?.video === key.video && review.root !== key.root) return 'production_mismatch';
  if (!snapshot) return reviewRequested(budget, key) ? 'confirmation_required' : 'storyboard_missing';
  if ('pendingImport' in snapshot) return 'timeline_pending';
  const same = review?.root === key.root && review.video === key.video;
  if (same && review.revision !== snapshot.revision) return 'revision_changed';
  if (!editable(snapshot, snapshot.revision)) return 'not_in_review';
  if (reviewRequested(budget, key) || !same || review.stage === 'selected') return 'confirmation_required';
  return 'plan_required';
}

async function bindReview<T>(key: BudgetKey, source: string | ChatReview,
  apply: (review: Review, budget: ProductionBudget) => T | undefined) {
  const file = budgetPath(key);
  return fileEditLock(file).runExclusive(async () => {
    const budget = await readBudget(file, true) ?? emptyBudget(key.scope);
    if (typeof source === 'string') {
      if (budget.review?.id !== source) return;
    } else if (!applyChatReview(budget, source)) return;
    // The running stage may have the direction script's approval stamp.
    // Recheck the creative content under the lock. The caller still checks the turn and services.
    const review = budget.review;
    if (!review || !await currentReview(review, review.stage === 'unpriced')) return;
    const result = apply(review, budget);
    if (result !== undefined) await writeJson(file, budget);
    return result;
  });
}

export async function configuredReviewForQuote(key: BudgetKey & VideoRef) {
  const budget = await readBudget(budgetPath(key), true);
  const review = budget?.review;
  if (review && review.stage !== 'selected' && sameVideo(review, key)
    && !reviewRequested(budget, review) && await currentReview(review, true)) return review;
}

/** Store a host-owned quote for the exact cut and configured routes. An
 * offer alone has no generation permission. Same-turn repeated asks reuse it. */
export async function bindConfiguredQuote(
  key: BudgetKey & { turnId: string }, source: string | ChatReview, items: ConfiguredQuoteItem[], narration = false,
) {
  return bindReview(key, source, (review, budget) => {
    if (!review.cutRevision || !items.length || reviewRequested(budget, review)) return;
    const previous = budget.configuredQuote;
    if (previous?.reviewId === review.id && previous.expires > Date.now()
      && previous.answer?.accepted && previous.executionTurn === key.turnId
      && narration === !!previous.narration && isDeepStrictEqual(items, previous.items)) return previous.id;
    if (previous?.reviewId === review.id && previous.expires > Date.now()) {
      if (!previous.answer && narration === !!previous.narration && isDeepStrictEqual(items, previous.items)) {
        previous.proposedTurn = key.turnId;
        return previous.id;
      }
      // An already rendered price card must never silently grow the plan.
      if (!previous.answer) return;
    }
    const quote: ConfiguredQuote = {
      id: randomUUID(), reviewId: review.id, proposedTurn: key.turnId,
      expires: Date.now() + CONFIGURED_QUOTE_LIFETIME_MS, items, ...(narration ? { narration: true } : {}),
    };
    budget.configuredQuote = quote;
    return quote.id;
  });
}

function quoteMatches(budget: ProductionBudget | null, quote: ConfiguredQuote | undefined, id: string) {
  return !!budget && !!quote && quote.id === id && quote.reviewId === budget.review?.id
    && quote.expires > Date.now() && !reviewRequested(budget, budget.review!);
}

/** Build form information from the local quote, never the model's event text. */
export async function configuredQuoteForForm(key: BudgetKey & { id: string; turnId: string }) {
  const budget = await readBudget(budgetPath(key), true);
  const quote = budget?.configuredQuote;
  if (!quote || !quoteMatches(budget, quote, key.id) || quote.answer || quote.proposedTurn !== key.turnId
    || !await currentReview(budget!.review!, true)) return;
  return { id: quote.id, items: quote.items.map(({ kind, count }) => ({ kind, count })) };
}

/** Only the host form handler records this decision. Replaying the same
 * validated form is harmless if its transcript update failed after this write. */
export async function answerConfiguredQuote(
  key: BudgetKey & { id: string; accepted: boolean; formMessageId: string },
): Promise<boolean> {
  const file = budgetPath(key);
  return fileEditLock(file).runExclusive(async () => {
    const budget = await readBudget(file, true);
    const quote = budget?.configuredQuote;
    if (!budget || !quote || !quoteMatches(budget, quote, key.id) || !await currentReview(budget.review!, true)) return false;
    const answer = { accepted: key.accepted, formMessageId: key.formMessageId };
    if (quote.answer) return isDeepStrictEqual(quote.answer, answer);
    quote.answer = answer;
    await writeJson(file, budget);
    return true;
  });
}

export async function answerConfiguredQuoteFromChat(
  key: BudgetKey & VideoRef & { id: string; turnId: string; accepted: boolean },
): Promise<boolean> {
  const file = budgetPath(key);
  return fileEditLock(file).runExclusive(async () => {
    const budget = await readBudget(file, true);
    const quote = budget?.configuredQuote;
    if (!budget || !quote || !budget.review || !quoteMatches(budget, quote, key.id)
      || !sameVideo(budget.review, key) || quote.proposedTurn === key.turnId
      || !await currentReview(budget.review, true)) return false;
    const answer = { accepted: key.accepted, formMessageId: 'chat:' + key.turnId };
    if (quote.answer) return isDeepStrictEqual(quote.answer, answer);
    quote.answer = answer;
    if (key.accepted) quote.executionTurn = key.turnId;
    await writeJson(file, budget);
    return true;
  });
}

export async function hasConfiguredNarration(key: BudgetKey & { root: string; turnId: string }) {
  const budget = await readBudget(budgetPath(key), true);
  const review = budget?.review;
  const quote = budget?.configuredQuote;
  if (!review || review.root !== key.root || reviewRequested(budget, review) || !await currentReview(review, true)) return false;
  if (quote && quote.reviewId === review.id && quote.answer?.accepted === false) return false;
  if (review.narration && review.unpricedTurnId === key.turnId) return true;
  return !!(quote?.narration && quoteMatches(budget, quote, quote.id) && quote.answer?.accepted
    && quote.proposedTurn !== key.turnId && (!quote.executionTurn || quote.executionTurn === key.turnId));
}

export async function configuredQuoteForGeneration(key: BudgetKey & { root: string; turnId: string }) {
  const budget = await readBudget(budgetPath(key), true);
  const quote = budget?.configuredQuote;
  const review = budget?.review;
  if (!quote || !review || !quoteMatches(budget, quote, quote.id) || !quote.answer?.accepted
    || review.root !== key.root || quote.proposedTurn === key.turnId
    || (quote.executionTurn && quote.executionTurn !== key.turnId)
    || !await currentReview(review, true)) return;
  return { id: quote.id, video: review.video, revision: review.cutRevision, items: quote.items, narration: quote.narration };
}

type ConfiguredReservation = Parameters<typeof reserveProductionRequest>[0] & {
  root: string;
  turnId: string;
  quoteId: string;
  revision: string;
  shot: string;
  route: string;
  parameters: string;
};

/** The budget lock covers both the quantity decision and the durable request
 * reservation. Failed pre-dispatch reservations relinquish their quantity
 * when released. A lost or completed provider receipt keeps its slot. */
export async function reserveConfiguredGeneration(input: ConfiguredReservation) {
  const file = budgetPath(input);
  return fileEditLock(file).runExclusive(async () => {
    const budget = await readBudget(file, true);
    const quote = budget?.configuredQuote;
    const review = budget?.review;
    if (!budget || !quote || !review || !quoteMatches(budget, quote, input.quoteId)
      || !quote.answer?.accepted || review.root !== input.root || review.cutRevision !== input.revision
      || quote.proposedTurn === input.turnId || (quote.executionTurn && quote.executionTurn !== input.turnId)
      || !await currentReview(review, true)) return { status: 'uncovered' } as const;
    const slot = { quote: quote.id, shot: input.shot, route: input.route, parameters: input.parameters };
    const matches = (item: ConfiguredQuoteItem) => item.kind === input.kind && item.shot === slot.shot
      && item.route === slot.route && item.parameters === slot.parameters;
    const total = quote.items.filter(matches).reduce((sum, item) => sum + item.count, 0);
    const book = await readRequests(productionRequestStatePath(input));
    const used = Object.values(book?.entries ?? {}).filter(row =>
      row.kind === input.kind && isDeepStrictEqual(row.quote_slot, slot)).length;
    if (used >= total) return { status: 'uncovered' } as const;
    if (!quote.executionTurn) {
      quote.executionTurn = input.turnId;
      await writeJson(file, budget);
    }
    return reserveProductionRequest({ ...input, quoteSlot: slot });
  });
}

export async function approveReviewFromChat(key: BudgetKey & { root: string; video: string }) {
  const pending = await prepareChatReview(key);
  return !!pending && !!await bindReview(key, pending, () => true);
}


/** Bind only the local render. No provider call is authorized by this record. */
export async function bindUnpricedReview(key: BudgetKey & { turnId?: string }, source: string | ChatReview, audio: readonly 'narration'[]) {
  return !!await bindReview(key, source, (review, budget) => {
    const quote = budget.configuredQuote;
    const turnId = key.turnId ?? '';
    if (quote && quoteMatches(budget, quote, quote.id) && !quote.answer) return;
    if (review.stage !== 'approved' && (review.stage !== 'unpriced' || review.unpricedTurnId !== turnId)) return;
    review.stage = 'unpriced';
    review.unpricedTurnId = turnId;
    review.narration = review.narration || audio.includes('narration');
    return true;
  });
}

type ExecutionKey = BudgetKey & { turnId?: string; root?: string; video?: unknown; kind?: string };
export async function reviewForExecution(key: ExecutionKey) {
  if (key.kind !== undefined) return;
  const file = budgetPath(key);
  return fileEditLock(file).runExclusive(async () => {
    const budget = await readBudget(file, true);
    const review = budget?.review;
    if (!review || review.stage !== 'unpriced' || review.unpricedTurnId !== (key.turnId ?? '')
      || reviewRequested(budget, review)
      || key.root !== review.root || key.video !== review.video || !await currentReview(review, true)) return;
    return review;
  });
}
