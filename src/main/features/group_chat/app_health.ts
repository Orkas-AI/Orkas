/**
 * Read-only app-health probes for the Commander `app_health` tool.
 *
 * Every probe is side-effect free and sanitized: status kinds, counts, ids,
 * and already-localized user-facing messages only — never credentials, base
 * URLs, file paths, or free-form provider error text. The `tasks` probe is
 * injected by the bus (its running-state maps live there) to avoid an import
 * cycle. Every domain distinguishes a completed check from a failed check
 * whose actual state is unknown, without failing the whole snapshot.
 */

import * as auth from '../auth';
import { inspectLocalExecMode, type LocalExecMode } from '../permissions';
import { getActiveUserId, hasActiveUser } from '../users';
import type { ConversationRunPhase, RunHealth } from '../local_agents/run_health';
import * as connectorManager from '../connectors/manager';
import { isConnectorRuntimeEnabled } from '../connectors/availability';
import { isConnectorUsable } from '../connectors/types';
import {
  isConnectorEnabledFromSnapshot,
  readEnabledMap,
} from '../component_enabled';
import * as kbVector from '../kb_vector';
import { APP_HEALTH_QUERY_DOMAINS, type AppHealthDomain, appHealthProbeFailed, appHealthProbeSucceeded } from './app_health_contract';
export { APP_HEALTH_DOMAINS, APP_HEALTH_QUERY_DOMAINS, type AppHealthDomain } from './app_health_contract';

export function isAppHealthDomain(value: string): value is AppHealthDomain {
  return (APP_HEALTH_QUERY_DOMAINS as readonly string[]).includes(value);
}

export interface AppHealthTasksProbe {
  active_work: boolean;
  active_conversation_count: number;
  other_active_conversation_count: number;
  /** Counts can overlap when a conversation has multiple active phases. */
  other_active_conversation_phases: Record<ConversationRunPhase, number>;
  current_conversation: {
    processing: boolean;
    in_flight_actor_count: number;
    active_turn_count: number;
    /** Bounded current-conversation facts; absent from older probe callers. */
    runs?: RunHealth[];
    runs_truncated?: boolean;
  };
}

const CONNECTOR_ITEM_CAP = 20;

async function modelProbe(uid: string): Promise<Record<string, unknown>> {
  const inventory = await auth.getModelDiagnosticInventory(uid);
  if (!hasActiveUser() || getActiveUserId() !== uid) throw new Error('Model diagnostic account changed');
  const configured = auth.hasConfiguredModel().configured;
  const cooldown = auth.getConfiguredModelCooldown();
  return {
    configured,
    ...inventory,
    // `kind` is the bounded failure classification; the free-form reason and
    // profile label are deliberately dropped.
    credential_cooldown: cooldown
      ? {
        kind: String(cooldown.kind),
        seconds_remaining: Math.max(0, Math.ceil((cooldown.cooledUntil - Date.now()) / 1000)),
      }
      : null,
    // Already a localized, sanitized user-facing sentence (or null).
    oauth_expired: auth.getConfiguredModelOAuthExpiredMessage(),
  };
}

async function connectorsProbe(uid: string): Promise<Record<string, unknown>> {
  const instances = connectorManager.listInstances(uid);
  const enabledSnapshot = readEnabledMap(uid);
  const items = instances.map((instance) => {
    const enabled = isConnectorRuntimeEnabled(instance.id)
      && isConnectorEnabledFromSnapshot(enabledSnapshot, instance.id);
    return {
      id: instance.id,
      name: instance.display_name,
      status: String(instance.status?.kind || 'unknown'),
      enabled,
      usable: enabled && isConnectorUsable(instance.status),
    };
  });
  return {
    configured_count: items.length,
    connected_count: items.filter((item) => item.enabled && item.status === 'connected').length,
    usable_count: items.filter((item) => item.usable).length,
    items: items.slice(0, CONNECTOR_ITEM_CAP),
  };
}

/** Explicit query only: reuse the normal version probes and read account-owned
 * definitions. A configured Agent is not proof of a CLI login or a working run. */
async function localAgentsProbe(uid: string): Promise<Record<string, unknown>> {
  if (!hasActiveUser() || getActiveUserId() !== uid) throw new Error('Local Agent diagnostic account changed');
  const [{ detectAll }, { listLocalCliAgentsForUser }] = await Promise.all([
    import('../local_agents/registry'), import('../agents'),
  ]);
  const [entries, configured] = await Promise.all([
    detectAll({ force: true }), listLocalCliAgentsForUser(uid),
  ]);
  if (!hasActiveUser() || getActiveUserId() !== uid) throw new Error('Local Agent diagnostic account changed');
  return {
    items: entries.map(entry => ({
      type: entry.type,
      status: entry.error ?? (entry.validation === 'pending' ? 'pending' : entry.available ? 'compatible' : 'version_unknown'),
      version: entry.version,
      configured: !!configured[entry.type],
    })),
  };
}

const PERMISSION_MODES = {
  workspace_approval: 'cautious',
  all_files_approval: 'standard',
  all_files_auto: 'trusted',
} as const satisfies Record<LocalExecMode, string>;

export async function collectAppHealth(
  uid: string,
  domains: readonly AppHealthDomain[],
  tasksProbe: () => AppHealthTasksProbe,
): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  for (const domain of domains) {
    try {
      if (domain === 'model') out.model = appHealthProbeSucceeded(await modelProbe(uid));
      else if (domain === 'connectors') out.connectors = appHealthProbeSucceeded(await connectorsProbe(uid));
      else if (domain === 'kb') out.kb = appHealthProbeSucceeded(kbVector.statusSummary(uid));
      else if (domain === 'tasks') out.tasks = appHealthProbeSucceeded(tasksProbe());
      else if (domain === 'local_agents') out.local_agents = appHealthProbeSucceeded(await localAgentsProbe(uid));
      else if (domain === 'permissions') out.permissions = appHealthProbeSucceeded({ mode: PERMISSION_MODES[inspectLocalExecMode(uid)] });
    } catch {
      out[domain] = appHealthProbeFailed();
    }
  }
  return out;
}
