/**
 * Host↔skill contract handshake for the video_studio tool.
 *
 * The host tool's operations and the VideoStudio agent skills ship through
 * different channels: the host with the app release, the skills through
 * marketplace reconcile. A skill generation older than the host protocol loops
 * instead of failing visibly (observed in production when a reconcile
 * downgraded the installed agent by 25 versions). This module lets the host
 * detect that skew explicitly instead of degrading silently.
 *
 * Compatibility resolution, in order:
 * 1. `video_studio_contract` in the installed agent.json — must equal the
 *    host contract exactly.
 * 2. Both hosts require the exact declaration for timeline writes.
 *    A package version alone never selects a data protocol.
 * 3. Standalone use without an installed package remains possible for legacy operations.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

import { userMarketplaceAgentDir } from '../paths';

import { VIDEO_STUDIO_TOOL_CONTRACT } from './video_studio_protocol';
export { VIDEO_STUDIO_TOOL_CONTRACT };

export function videoStudioContract() {
  return VIDEO_STUDIO_TOOL_CONTRACT;
}

export type VideoStudioContractCheck =
  | { compatible: true }
  | {
    compatible: false;
    direction: 'skill_outdated' | 'host_outdated';
    installed_version: string;
    declared_contract: number | null;
  };

export function checkInstalledVideoStudioContract(
  uid: string,
  agentId: string,
  requireDeclaration = false,
): VideoStudioContractCheck {
  const missing: VideoStudioContractCheck = requireDeclaration
    ? { compatible: false, direction: 'skill_outdated', installed_version: '', declared_contract: null }
    : { compatible: true };
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(fs.readFileSync(
      path.join(userMarketplaceAgentDir(uid, agentId), 'agent.json'),
      'utf8',
    )) as Record<string, unknown>;
  } catch {
    return missing;
  }
  if (!parsed || typeof parsed !== 'object') return missing;
  const installedVersion = typeof parsed.version === 'string' ? parsed.version : '';
  const value = parsed.video_studio_contract;
  const declared = typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null;
  if (declared !== null) {
    if (declared === videoStudioContract()) return { compatible: true };
    return {
      compatible: false,
      direction: declared > videoStudioContract() ? 'host_outdated' : 'skill_outdated',
      installed_version: installedVersion,
      declared_contract: declared,
    };
  }
  return {
    compatible: false,
    direction: 'skill_outdated',
    installed_version: installedVersion,
    declared_contract: null,
  };
}
