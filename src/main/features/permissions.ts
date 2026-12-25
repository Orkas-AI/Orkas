/**
 * Operation permission state.
 *
 * This is the account-level local posture for local machine access
 * and connector action approval.
 * The product has three modes:
 *
 *   - `workspace_approval` — cautious. Agents may work inside the active
 *                            workspace / conversation attachments; sensitive
 *                            operations require user approval.
 *   - `all_files_approval` — default / regular. Agents may access paths
 *                            outside the workspace; sensitive operations
 *                            still require approval.
 *   - `all_files_auto`     — agents may access paths outside the workspace;
 *                            most sensitive operations skip confirmation.
 *
 * Stored in the active account’s local permission file.
 * Corrupt / missing file falls back to `all_files_approval`.
 *
 * Back-compat: older builds stored `off | risk_prompt | allow_all` or
 * `localExec.granted: boolean`. Those shapes are accepted and migrated to the
 * new safe equivalents on read.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

import { userLocalConfigDir, userPermissionsFile } from '../paths';
import { getActiveUserId, hasActiveUser } from './users';
import { createLogger } from '../logger';

const log = createLogger('permissions');

export type LocalExecMode = 'workspace_approval' | 'all_files_approval' | 'all_files_auto';
type LegacyLocalExecMode = 'off' | 'risk_prompt' | 'allow_all';

const MODES: readonly LocalExecMode[] = ['workspace_approval', 'all_files_approval', 'all_files_auto'];
const LEGACY_MODES: readonly LegacyLocalExecMode[] = ['off', 'risk_prompt', 'allow_all'];

/** Damaged / missing file falls back here; never to the no-approval mode. */
const DEFAULT_MODE: LocalExecMode = 'all_files_approval';

export interface LocalExecState {
  mode: LocalExecMode;
}

interface StoredState {
  mode: LocalExecMode;
}

interface StoredFile {
  version?: number;
  localExec?: unknown;
  _field_updated_at?: {
    localExec?: number;
  };
}

function isMode(v: unknown): v is LocalExecMode {
  return typeof v === 'string' && (MODES as readonly string[]).includes(v);
}

function isLegacyMode(v: unknown): v is LegacyLocalExecMode {
  return typeof v === 'string' && (LEGACY_MODES as readonly string[]).includes(v);
}

function migrateLegacyMode(mode: LegacyLocalExecMode): LocalExecMode {
  if (mode === 'allow_all') return 'all_files_auto';
  if (mode === 'risk_prompt') return 'all_files_approval';
  return 'workspace_approval';
}

function filePath(): string {
  return userPermissionsFile(getActiveUserId());
}

function legacyFilePath(): string {
  return path.join(userLocalConfigDir(getActiveUserId()), 'permissions.json');
}

function parseStoredFile(raw: string): StoredState | null {
  const parsed = JSON.parse(raw) as StoredFile;
  const le = parsed?.localExec;
  if (!le || typeof le !== 'object') return null;

  const rec = le as Record<string, unknown>;
  if (isMode(rec.mode)) {
    return { mode: rec.mode };
  }
  if (isLegacyMode(rec.mode)) {
    return { mode: migrateLegacyMode(rec.mode) };
  }
  if (typeof rec.granted === 'boolean') {
    return { mode: rec.granted ? 'all_files_approval' : 'workspace_approval' };
  }
  return null;
}

/** Return:
 *   - `undefined` when the file is missing,
 *   - `null` when present but invalid/corrupt,
 *   - StoredState when valid.
 */
function readStoredAt(p: string): StoredState | null | undefined {
  try {
    if (!fs.existsSync(p)) return undefined;
    const state = parseStoredFile(fs.readFileSync(p, 'utf8'));
    if (!state) {
      log.warn(`${path.basename(p)} did not contain a valid localExec state, defaulting to ${DEFAULT_MODE}`);
      return null;
    }
    return state;
  } catch {
    log.warn(`Local access permission read failed, defaulting to ${DEFAULT_MODE}`);
    return null;
  }
}

function readClock(p: string): number {
  try {
    if (!fs.existsSync(p)) return 0;
    const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
    const n = Number(parsed?._field_updated_at?.localExec);
    return Number.isFinite(n) && n > 0 ? n : 0;
  } catch {
    return 0;
  }
}

function readStored(purpose: 'normal' | 'diagnostic' = 'normal'): StoredState {
  const current = readStoredAt(filePath());
  const state = current === undefined ? readStoredAt(legacyFilePath()) : current;
  if (state === null && purpose === 'diagnostic') throw new Error('Operation permissions unavailable');
  if (!state) return { mode: DEFAULT_MODE };
  if (current === undefined && purpose === 'normal') {
    writeStored(state);
    try { fs.rmSync(legacyFilePath(), { force: true }); } catch { /* best effort */ }
    log.info('migrated local access permission to current config');
  }
  return state;
}

function writeStored(state: StoredState): void {
  const p = filePath();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.tmp`;
  const clock = Math.max(Date.now(), readClock(p) + 1);
  fs.writeFileSync(tmp, JSON.stringify({
    version: 2,
    localExec: state,
    _field_updated_at: { localExec: clock },
  }, null, 2), 'utf8');
  fs.renameSync(tmp, p);
}

function toPublic(state: StoredState): LocalExecState {
  return { mode: state.mode };
}

export function getLocalExecState(): LocalExecState {
  return toPublic(readStored());
}

export function getLocalExecMode(): LocalExecMode {
  return readStored().mode;
}

/** Read-only diagnostics use the settings of the active local account. */
export function inspectLocalExecMode(uid: string): LocalExecMode {
  if (!hasActiveUser() || getActiveUserId() !== uid) {
    throw new Error('Desktop permission context unavailable');
  }
  return readStored('diagnostic').mode;
}

export function localAccessAllowsOutsideWorkspace(mode: LocalExecMode = getLocalExecMode()): boolean {
  return mode === 'all_files_approval' || mode === 'all_files_auto';
}

export function localAccessRequiresSensitiveApproval(mode: LocalExecMode = getLocalExecMode()): boolean {
  return mode !== 'all_files_auto';
}

export function setLocalExecMode(mode: LocalExecMode): LocalExecState {
  if (!isMode(mode)) throw new Error(`invalid local-access mode: ${String(mode)}`);
  const next: StoredState = { mode };
  writeStored(next);
  log.info(`local access mode set: ${mode}`);
  return toPublic(next);
}
