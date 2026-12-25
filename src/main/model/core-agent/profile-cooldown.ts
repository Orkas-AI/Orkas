/**
 * In-process cooldown map for auth-profiles whose key hit a credential/account
 * failure (401 / 403 / 429 / 402 — see `auth-error.ts::classifyKeyFailure`).
 *
 * When a profile fails with a key-specific error:
 *   1. `rotating-provider.ts` marks the profile cooled-down here.
 *   2. `features/auth.ts::pickChatEntry` / `pickChatEntryGroup` skip
 *      cooled-down profiles so subsequent requests don't even try them.
 *   3. `features/auth.ts::addApiKey` / successful `testConnection` clear
 *      the cooldown — user intervention wins over auto-cooldown.
 *
 * A provider Retry-After is a wait on one configured model (`modelCooldownId`;
 * official models already have per-model ids), capped by the rotating provider.
 *
 * State is in-memory only (process-local). Restart resets everything. We
 * don't persist because:
 *   - Cooldown is a short-horizon hint (10 min), not a durable decision.
 *   - Avoid disk I/O on every failure path.
 *   - A fresh process is a reasonable moment to re-probe.
 */

import { createLogger } from '../../logger';
import { maskId } from '../../util/log-redact';
import type { KeyFailureKind } from './auth-error';

const log = createLogger('auth-cooldown');

/** Default cooldown duration: 10 minutes. Tests override via parameter. */
export const DEFAULT_COOLDOWN_MS = 10 * 60 * 1000;

export interface CooldownEntry {
  cooledUntil: number;
  kind: Exclude<KeyFailureKind, 'network'> | 'unavailable';
  reason: string;
  providerWait?: true;
  httpStatus?: number;
}

const state = new Map<string, CooldownEntry>();

function cooldownReasonKindForLog(reason: string): string {
  const text = String(reason || '').toLowerCase();
  if (/401|unauthori[sz]ed|invalid\s+(api\s+)?key|authentication|auth/.test(text)) return 'auth';
  if (/402|credit|quota|balance|insufficient|payment/.test(text)) return 'balance';
  if (/403|forbidden|permission|access denied/.test(text)) return 'forbidden';
  if (/429|rate.?limit|too many requests|throttle/.test(text)) return 'rate_limit';
  if (/timeout|timed out/.test(text)) return 'timeout';
  if (/network|fetch|econn|socket|dns|enotfound|etimedout/.test(text)) return 'network';
  if (/context|token|too long/.test(text)) return 'context';
  return 'provider';
}

/** Cooldown id of one configured model of one credential. */
export function modelCooldownId(profileId: string, providerId: string, modelId: string): string {
  return JSON.stringify([profileId, providerId, modelId]);
}

/** For tests / forced resets (e.g. on uid switch). */
export function _clearAll(): void {
  state.clear();
}

/**
 * Mark a profile as cooled-down. `durationMs` overridable for testing;
 * defaults to 10 min. Subsequent calls on the same profileId replace the
 * entry (fresh cooldown window starts from now).
 */
export function markCooldown(
  profileId: string,
  kind: KeyFailureKind | 'unavailable',
  reason: string,
  durationMs?: number,
  // A stream can reject the request after a successful HTTP handshake.
  waitSource?: number | 'stream',
): void {
  if (!profileId) return;
  if (kind === 'network') {
    log.info('skip cooldown', {
      profile_id: maskId(profileId),
      kind: 'network',
      reason_kind: cooldownReasonKindForLog(reason),
      reason_chars: reason.length,
    });
    return;
  }
  const key = profileId;
  if (!key) return;
  const ms = durationMs ?? DEFAULT_COOLDOWN_MS;
  const now = Date.now();
  const cooledUntil = now + Math.max(0, ms);
  const current = state.get(key);
  const providerWait = waitSource !== undefined;
  if (current?.providerWait && current.cooledUntil > now
    && (!providerWait || current.cooledUntil >= cooledUntil)) return;
  state.set(key, { cooledUntil, kind, reason,
    ...(providerWait ? { providerWait: true } : {}),
    ...(typeof waitSource === 'number' ? { httpStatus: waitSource } : {}),
  });
  log.info('profile cooldown set', {
    profile_id: maskId(profileId),
    kind,
    ms,
    reason_kind: cooldownReasonKindForLog(reason),
    reason_chars: reason.length,
  });
}

/**
 * True if the profile is currently cooled down. Expired entries are
 * lazily swept on read, so long-lived processes don't leak entries.
 */
export function isCooledDown(profileId: string): boolean {
  if (!profileId) return false;
  const key = profileId;
  if (!key) return false;
  const entry = state.get(key);
  if (!entry) return false;
  if (Date.now() >= entry.cooledUntil) {
    state.delete(key);
    return false;
  }
  return true;
}

/** Inspect the current cooldown entry (or undefined). Used by diagnostics. */
export function getCooldown(profileId: string): Readonly<CooldownEntry> | undefined {
  const key = profileId;
  if (!key) return undefined;
  const entry = state.get(key);
  if (!entry) return undefined;
  if (Date.now() >= entry.cooledUntil) {
    state.delete(key);
    return undefined;
  }
  return entry;
}

/**
 * Remove a profile from cooldown, together with the provider waits of its
 * models. Called when the user edits the key or a successful testConnection
 * runs — their manual intervention overrides the auto-cooldown.
 */
export function clearCooldown(profileId: string): void {
  if (!profileId) return;
  const key = profileId;
  if (!key) return;
  // Every modelCooldownId of this profile starts with its JSON-escaped id.
  const models = `${JSON.stringify([profileId]).slice(0, -1)},`;
  let cleared = state.delete(key);
  for (const other of state.keys()) {
    if (models && other.startsWith(models) && state.delete(other)) cleared = true;
  }
  if (cleared) log.info('profile cooldown cleared', { profile_id: maskId(profileId) });
}

/** Remove exactly one entry. A model that served proves its credential works,
 *  not that a provider wait on another of its models is over. */
export function clearCooldownEntry(id: string): void {
  if (!id) return;
  const key = id;
  if (key && state.delete(key)) {
    log.info('profile cooldown cleared', { profile_id: maskId(id) });
  }
}

/** List cooled-down profile ids + metadata (sorted by cooledUntil asc). */
export function listCooldowns(): (CooldownEntry & { profileId: string })[] {
  const now = Date.now();
  const out: (CooldownEntry & { profileId: string })[] = [];
  for (const [key, entry] of state) {
    if (now >= entry.cooledUntil) {
      state.delete(key);
      continue;
    }
    out.push({ profileId: key, ...entry });
  }
  out.sort((a, b) => a.cooledUntil - b.cooledUntil);
  return out;
}
