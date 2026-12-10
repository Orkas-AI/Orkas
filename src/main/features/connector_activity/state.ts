import { SCHEDULE_CATCH_UP_WINDOW_MS } from '../../util/schedule-window';

const HOUR_MS = 60 * 60_000;
export const ACTIVITY_STARTUP_DELAY_MS = 5 * 60_000;
export const ACTIVITY_RUN_TIMEOUT_MS = 30 * 60_000;
export const ACTIVITY_LOOKBACK_MS = 48 * HOUR_MS;
export const WOO_FULFILLMENT_DEFAULT_HOURS = 48;
export const WOO_FULFILLMENT_MAX_HOURS = 336;
export const ACTIVITY_ARCHIVE_BYTE_LIMIT = 512 * 1024;
const MIN_INTERVAL_MS = 2 * HOUR_MS;
const MAX_HISTORY = 100;

export type ActivityDevice = { id: string; name: string };
export type ActivitySelection = { id: string; connection: string; automatic?: true };

const APPROVAL_CONNECTORS = ['feishu', 'lark', 'dingtalk'];

export function approvalActivitySourceId(connectorId: string): string | undefined {
  return APPROVAL_CONNECTORS.includes(connectorId) ? `${connectorId}:approvals` : undefined;
}

export function activityConnectorId(sourceId: string): string {
  if (sourceId === 'wecom:mail') return 'wecom';
  return APPROVAL_CONNECTORS.find(id => approvalActivitySourceId(id) === sourceId) ?? sourceId;
}

export type ActivitySource = ActivitySelection & {
  enabledAt: number; selectionRevision?: number; coveredUntil: number | null; windowStart?: number; fulfillmentHours?: number; resourceScope?: string;
};
type ActivityCheckpoint = ActivitySelection & { coveredUntil: number };
export type ActivityWindow = { from: number; until: number };
export const ACTIVITY_REFERENCE_ID_PATTERN = /^[A-Za-z0-9._:/+=-]{1,512}$/;
export interface ActivityItem {
  unread?: true;
  id: string;
  referenceId?: string;
  urls?: string[];
  threadId: string;
  /** When the source event occurred, including the time of a change to an older object. */
  at: number;
  subject: string;
  sender: string;
  preview: string;
}
export const ACTIVITY_CHECK_OUTCOMES = ['completed', 'partial', 'failed', 'interrupted'] as const;
export type ActivityCheckOutcome = typeof ACTIVITY_CHECK_OUTCOMES[number];
export const ACTIVITY_FAILURE_REASONS = ['reconnect', 'auth', 'timeout', 'rate_limit', 'digest', 'unknown'] as const;
export type ActivityFailureReason = typeof ACTIVITY_FAILURE_REASONS[number];
export type ActivityFailure = { id: string; reason: ActivityFailureReason };
type RunStatus = 'running' | 'cancelled' | ActivityCheckOutcome;

export interface ActivityReceipt {
  id: string;
  deviceName: string;
  startedAt: number;
  finishedAt: number | null;
  status: RunStatus;
  received: number;
  coverageIncomplete?: boolean;
  failures?: ActivityFailure[];
}

export interface ActivityRun {
  id: string;
  slot: number;
  deviceId: string;
  expiresAt: number;
  automatic?: true;
  sources: Array<ActivitySource & ActivityWindow>;
}

export interface ActivityState {
  version: 1;
  enabled: boolean;
  device: ActivityDevice | null;
  sources: ActivitySource[];
  inactiveCheckpoints?: ActivityCheckpoint[];
  excludedDefaults?: string[];
  lastSlot: number;
  lastStartedAt: number;
  /** Actual automatic start time, shared across assigned devices independently of their local slots. */
  lastAutomaticStartedAt?: number;
  active: ActivityRun | null;
  history: ActivityReceipt[];
  clearedAt?: number;
  selectionRevision?: number;
  settingsVersions?: ActivitySettingsVersions;
  sharedClearThrough?: number;
}

export type ActivityPatch = { enabled?: boolean; sources?: ActivityConfiguration[]; takeOver?: boolean; excludedDefaults?: string[] };
export interface ActivityCard {
  id: string;
  source: ActivitySelection & Pick<ActivitySource, 'resourceScope'>;
  messageIds: string[];
  referenceIds?: string[];
  urls?: string[];
  sourceExcerpt?: string;
  threadId: string;
  projectId: string | null;
  group: 'attention' | 'recent';
  title: string;
  summary: string;
  reason: string;
  action: { kind: 'reply' | 'review' | 'verify' | 'follow_up'; text: string; dueDate: string | null } | null;
  at: number;
}
export type ActivityResult = ActivitySelection & {
  count: number; cards?: ActivityCard[]; complete?: boolean; failed?: true; coveredUntil?: number; fulfillmentHours?: number; resourceScope?: string;
  madeProgress?: boolean;
  failureReason?: ActivityFailureReason;
  acknowledgeCards?: () => Promise<void>;
};

export type ActivityConfiguration = ActivitySelection & Pick<ActivitySource, 'fulfillmentHours' | 'resourceScope'>;
export type ActivityVersion = { at: number; device: string };
type Versioned<T> = ActivityVersion & { value: T };
export type ActivitySettingsVersions = {
  enabled?: Versioned<boolean>;
  assignment?: Versioned<ActivityDevice | null>;
  sources: Record<string, Versioned<ActivityConfiguration | null>>;
};

export function compareActivityVersions(a?: ActivityVersion, b?: ActivityVersion): number {
  if (!a) return b ? -1 : 0;
  if (!b) return 1;
  return a.at - b.at || (a.device === b.device ? 0 : a.device < b.device ? -1 : 1);
}

export function sameActivityConfiguration(a: ActivityConfiguration, b: ActivityConfiguration): boolean {
  return a.id === b.id && a.connection === b.connection && a.fulfillmentHours === b.fulfillmentHours && a.resourceScope === b.resourceScope;
}

export function emptyActivityState(): ActivityState {
  return { version: 1, enabled: false, device: null, sources: [], lastSlot: 0, lastStartedAt: 0, active: null, history: [] };
}

export function activityTimestampInWindow(at: number, window: ActivityWindow): boolean {
  return Number.isSafeInteger(at) && at >= window.from && at < window.until;
}

export function dailyActivitySlot(now: number): number {
  return new Date(now).setHours(9, 0, 0, 0);
}

export function isActivitySlotDue(slot: number, now: number): boolean {
  return slot <= now && now - slot <= SCHEDULE_CATCH_UP_WINDOW_MS;
}

export function recoverExpiredRun(state: ActivityState, now: number): ActivityState {
  return state.active && now >= state.active.expiresAt ? interruptActivityRun(state, now) : state;
}

export function interruptActivityRun(state: ActivityState, now: number): ActivityState {
  if (!state.active) return state;
  const id = state.active.id;
  return { ...state, active: null, history: state.history.map(row => row.id === id && row.status === 'running'
    ? { ...row, status: 'interrupted', finishedAt: now, coverageIncomplete: true } : row) };
}

export function updateActivitySettings(state: ActivityState, device: ActivityDevice, patch: ActivityPatch, now: number, serverNow = now): ActivityState {
  const current = recoverExpiredRun(state, serverNow);
  if (patch.takeOver && current.device?.id !== device.id && current.active) throw new Error('activity_busy');
  const enabled = patch.enabled ?? current.enabled;
  const selected = patch.sources ?? current.sources;
  const selectionRevision = (current.selectionRevision ?? 0) + 1;
  const inactive = new Map(current.inactiveCheckpoints?.map(row => [row.id, row]));
  for (const source of current.sources) {
    if (source.coveredUntil !== null && source.resourceScope === undefined && source.fulfillmentHours === undefined && !selected.some(row => row.id === source.id)) {
      inactive.set(source.id, { id: source.id, connection: source.connection, coveredUntil: source.coveredUntil });
    }
  }
  const sources = selected.map(selection => {
    const old = current.sources.find(row => sameActivityConfiguration(row, selection));
    const saved = inactive.get(selection.id);
    inactive.delete(selection.id);
    if (old && old.automatic === selection.automatic) return old;
    return { ...selection, enabledAt: serverNow, selectionRevision,
      coveredUntil: old?.coveredUntil ?? (selection.resourceScope === undefined && selection.fulfillmentHours === undefined
        && saved?.connection === selection.connection ? saved.coveredUntil : null) };
  });
  const resumed = enabled && !current.enabled;
  const transferred = patch.takeOver && current.device?.id !== device.id;
  const slot = dailyActivitySlot(now);
  return { ...current, enabled, device: patch.takeOver || (patch.enabled === true && !current.device) ? device : current.device,
    // Resume or transfer arms future slots, not an occurrence already missed.
    sources: resumed || transferred ? sources.map(source => ({ ...source, enabledAt: serverNow, selectionRevision })) : sources,
    selectionRevision,
    inactiveCheckpoints: inactive.size ? [...inactive.values()] : undefined,
    excludedDefaults: patch.excludedDefaults ?? current.excludedDefaults,
    lastSlot: resumed && slot <= now ? Math.max(current.lastSlot, slot) : current.lastSlot };
}

export function canCheckActivitySlot(state: ActivityState, deviceId: string, now: number, serverNow?: number): boolean {
  const slot = dailyActivitySlot(now);
  return state.enabled && state.device?.id === deviceId && isActivitySlotDue(slot, now) && slot > state.lastSlot
    && state.sources.some(source => !source.automatic && source.enabledAt <= slot)
    && (serverNow === undefined || !state.active || state.active.expiresAt <= serverNow);
}

export function beginActivityRun(state: ActivityState, deviceId: string, now: number, id: string, serverNow = now,
  manual?: { sources: ReadonlySet<string>; deviceName: string }): {
  state: ActivityState; run: ActivityRun | null;
} {
  const slot = dailyActivitySlot(now);
  const selected = (source: ActivitySource) => !source.automatic && (manual
    ? source.enabledAt <= serverNow && manual.sources.has(source.id) : source.enabledAt <= slot);
  if (manual ? !state.enabled || !state.sources.some(selected)
    || (state.active && state.active.expiresAt > serverNow) : !canCheckActivitySlot(state, deviceId, now, serverNow)) {
    return { state, run: null };
  }
  const current = recoverExpiredRun(state, serverNow);
  if (!manual && serverNow - Math.max(current.lastStartedAt, current.lastAutomaticStartedAt ?? 0) < MIN_INTERVAL_MS) return { state: { ...current, lastSlot: slot }, run: null };
  const sources = current.sources.map(source => selected(source) && source.coveredUntil === null && source.windowStart === undefined
    ? { ...source, windowStart: Math.max(0, serverNow - ACTIVITY_LOOKBACK_MS) } : source);
  const run: ActivityRun = { id, deviceId, slot: manual ? current.lastSlot : slot, expiresAt: serverNow + ACTIVITY_RUN_TIMEOUT_MS,
    ...(manual ? {} : { automatic: true as const }),
    sources: sources.filter(selected).map(source => ({ ...source, until: serverNow,
      from: source.coveredUntil ?? source.windowStart ?? Math.max(0, serverNow - ACTIVITY_LOOKBACK_MS) })) };
  const receipt: ActivityReceipt = { id, deviceName: manual?.deviceName ?? current.device!.name,
    startedAt: serverNow, finishedAt: null, received: 0, status: 'running' };
  return { state: { ...current, sources, active: run, lastStartedAt: serverNow, lastSlot: manual ? current.lastSlot : slot,
    lastAutomaticStartedAt: manual ? current.lastAutomaticStartedAt : serverNow,
    history: [receipt, ...current.history].slice(0, MAX_HISTORY) }, run };
}

function sameSelection(a: ActivitySource, b: ActivitySource): boolean {
  return sameActivityConfiguration(a, b) && a.enabledAt === b.enabledAt && a.automatic === b.automatic
    && a.selectionRevision === b.selectionRevision;
}

export function activeActivitySource(state: ActivityState, run: ActivityRun, source: ActivitySource, now: number): boolean {
  return !source.automatic && state.enabled && (!run.automatic || state.device?.id === run.deviceId) && state.active?.id === run.id && state.active.deviceId === run.deviceId && now < run.expiresAt
    && state.sources.some(current => sameSelection(source, current));
}

export function finishActivityRun(state: ActivityState, deviceId: string, id: string, now: number, results: ActivityResult[],
  timedOut = false): ActivityState {
  const run = state.active;
  if (!run || run.id !== id || run.deviceId !== deviceId) return state;
  if (now >= run.expiresAt) return recoverExpiredRun(state, now);
  let received = 0;
  let completed = 0;
  let stillSelected = 0;
  let hasFailure = timedOut;
  let hasProgress = false;
  const failures = new Map<string, ActivityFailureReason>();
  const sources = state.sources.map(source => {
    const original = run.sources.find(row => sameSelection(source, row));
    if (!original || !activeActivitySource(state, run, source, now)) return source;
    stillSelected++;
    const result = results.find(row => row.id === source.id && row.connection === source.connection);
    const end = result?.coveredUntil ?? original.until;
    const validEnd = end >= original.from && end <= original.until;
    const reason = !result ? (timedOut ? 'timeout' : 'unknown')
      : result.failureReason ?? (result.failed || !validEnd ? 'unknown' : undefined);
    if (reason) {
      const connector = activityConnectorId(source.id);
      const id = connector === 'lark' ? 'feishu' : connector;
      if (!failures.has(id) || failures.get(id) === 'unknown') failures.set(id, reason);
    }
    hasFailure ||= !result || result.failed === true || !validEnd;
    if (!result) return source;
    received += result.count;
    hasProgress ||= result.madeProgress === true || result.count > 0 || !!result.cards?.length;
    if (result.complete === false || result.failed || !validEnd) return source;
    completed++;
    return { ...source, coveredUntil: end, windowStart: undefined };
  });
  const coverageIncomplete = completed !== stillSelected;
  // A bounded check can finish successfully with more pages or batches saved for the next check.
  const status: RunStatus = !stillSelected ? 'cancelled' : !coverageIncomplete || !hasFailure ? 'completed'
    : completed > 0 || hasProgress ? 'partial' : timedOut ? 'interrupted' : 'failed';
  const details = (status === 'partial' || status === 'failed' || status === 'interrupted') && failures.size
    ? { failures: [...failures].map(([id, reason]) => ({ id, reason })) } : {};
  return { ...state, sources, active: null,
    history: state.history.map(row => {
      if (row.id === id) return { ...row, received, status, finishedAt: now, coverageIncomplete, ...details };
      if (status === 'cancelled' || !row.failures) return row;
      const { failures: _previous, ...previous } = row;
      return previous;
    }) };
}

export function latestActivityCards(states: { cards: ActivityCard[] }[]): ActivityCard[] {
  const cards = new Map<string, ActivityCard>();
  for (const state of states) {
    for (const card of state.cards) {
      const previous = cards.get(card.id);
      if (!previous || card.at >= previous.at) cards.set(card.id, card);
    }
  }
  return [...cards.values()].sort((a, b) => b.at - a.at);
}
