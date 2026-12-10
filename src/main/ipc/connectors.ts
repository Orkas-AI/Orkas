/**
 * IPC handlers for the connectors feature. Renderer reaches these via
 * `window.orkas.invoke('connectors.*', payload)`.
 *
 *   connectors.catalog       → { catalog }
 *   connectors.list          → { instances }
 *   connectors.start_oauth   → { started, attempt_id }  (returns after accepting the browser flow)
 *   connectors.add_custom    → { instance, started?, attempt_id? } (custom MCP; OAuth detaches)
 *   connectors.authorize_custom → { started, attempt_id } (reconnect custom OAuth)
 *   connectors.remove        → { removed }
 *   connectors.refresh       → { tools, instance }
 *   connectors.set_subtools  → { instance }
 *
 * Catalog installs use provider OAuth. Paid Composio rows authenticate Orkas Server with the
 * user's shared Orkas API Key, while ordinary server-bridge and MCP DCR providers keep their
 * existing open-device flow. Custom MCP servers are the separate, explicitly user-authored
 * path: `connectors.add_custom` is the single validated route
 * (features/connectors/custom-transport.ts), the renderer form is the consent surface, and the
 * stored transport lives inside `secrets_enc`. See docs/plans/open-ecosystem-architecture.md §C.
 */
import * as path from 'node:path';

import * as connectors from '../features/connectors';
import type { ConnectorInstance, ConnectorStatus, DiscordWebhookTarget, ToolSchema } from '../features/connectors';
import { isConnectorEnabled, setConnectorEnabled } from '../features/component_enabled';
import { catalogWithAvailability, isConnectorRuntimeEnabled } from '../features/connectors/availability';
import { requireConnectorApiKey } from '../features/connectors/api-key';
import { checkLocalCliPermissions, localCliPermissionRecovery } from '../features/connectors/local-cli';
import { setWooCommerceManagement, wooCommerceManagementEnabled } from '../features/connectors/local-api';

/**
 * Renderer-safe view of a connector instance. The hydrated `ConnectorInstance`
 * carries live secrets — `oauth_grant.access_token` / `refresh_token`,
 * `dcr_client.client_secret`, and a `transport` whose env/headers can bake in a
 * `Authorization: Bearer <token>` — none of which the renderer needs. A renderer
 * compromise (XSS in rendered content) must not be able to exfiltrate live
 * provider tokens, so every instance crossing IPC is mapped to this DTO. Only
 * fields the renderer actually reads are exposed (see modules/connectors.js);
 * `oauth_grant` is reduced to its display label.
 */
interface ClientConnectorInstance {
  id: string;
  display_name: string;
  origin?: 'catalog' | 'custom';
  custom_auth_mode?: 'oauth';
  connection_environment?: 'sandbox' | 'live';
  transport?:
    | { kind: 'stdio'; summary: string; command?: string; argument_count?: number }
    | { kind: 'streamable-http'; summary: string };
  enabled_subtools: string[] | null;
  woocommerce_management_enabled?: boolean;
  /** How many tools the last successful list returned. The renderer only needs
   * to know whether a connector ever listed tools; schemas stay in main. */
  tools_count: number;
  tools_cached_at: number;
  status: ConnectorStatus;
  oauth_grant?: { account_label: string };
  created_at: string;
  updated_at: string;
  enabled?: boolean;
  reauthorization_required?: boolean;
  missing_permissions?: string[];
  access_advisories?: string[];
}

function _safeTransportSummary(inst: ConnectorInstance): ClientConnectorInstance['transport'] | undefined {
  const transport = inst.transport;
  if (!transport) return undefined;
  if (transport.kind === 'stdio') {
    const command = path.basename(transport.command || '');
    const argCount = transport.args?.length ?? 0;
    const suffix = argCount === 1 ? '1 arg' : `${argCount} args`;
    return { kind: 'stdio', summary: argCount > 0 ? `${command} (${suffix})` : command, command, argument_count: argCount };
  }
  try {
    const url = new URL(transport.url);
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    return { kind: 'streamable-http', summary: url.origin + url.pathname };
  } catch {
    return { kind: 'streamable-http', summary: '' };
  }
}

/** Strip every secret-bearing field; never spread the raw instance to the renderer. */
function toClientInstance(inst: ConnectorInstance, enabled?: boolean, uid?: string): ClientConnectorInstance {
  const transport = _safeTransportSummary(inst);
  const out: ClientConnectorInstance = {
    id: inst.id,
    display_name: inst.display_name,
    ...(inst.origin ? { origin: inst.origin } : {}),
    ...(inst.custom_auth_mode ? { custom_auth_mode: inst.custom_auth_mode } : {}),
    ...(transport ? { transport } : {}),
    enabled_subtools: inst.enabled_subtools,
    tools_count: Array.isArray(inst.tools_cache) ? inst.tools_cache.length : 0,
    tools_cached_at: inst.tools_cached_at,
    status: inst.status,
    created_at: inst.created_at,
    updated_at: inst.updated_at,
  };
  const environment = inst.connection_parameters?.environment;
  if (uid && inst.id === 'woocommerce' && inst.origin !== 'custom') {
    const entry = connectors.findCatalogEntry(inst.id);
    if (entry?.local_api?.provider === 'woocommerce') {
      out.woocommerce_management_enabled = wooCommerceManagementEnabled(uid, entry, inst.connection_parameters?.store_url);
    }
  }
  if (environment === 'sandbox' || environment === 'live') out.connection_environment = environment;
  if (inst.oauth_grant?.account_label) {
    out.oauth_grant = { account_label: inst.oauth_grant.account_label };
  } else if (inst.composio_grant?.account_label) {
    out.oauth_grant = { account_label: inst.composio_grant.account_label };
  }
  if (typeof enabled === 'boolean') out.enabled = enabled;
  if (uid && inst.origin !== 'custom') {
    const recovery = localCliPermissionRecovery(uid, inst.id);
    if (recovery.missingPermissions !== null) {
      out.reauthorization_required = true;
      out.missing_permissions = recovery.missingPermissions;
    }
    if (recovery.accessAdvisories.length) out.access_advisories = recovery.accessAdvisories;
  }
  return out;
}

export const _toClientInstanceForTest = toClientInstance;

export async function removeApiKeyConnectorsForCredentialChange(userId: string): Promise<number> {
  return connectors.removeApiKeyConnectors(userId);
}

export const invokeHandlers = {
  'connectors.catalog': async () => ({ catalog: catalogWithAvailability(connectors.connectorCatalog()) }),

  'connectors.list': async (_payload: unknown, ctx: { userId: string }) => {
    // Attach the per-user `enabled` flag so the renderer can render the "停用 / 启用" toggle
    // without a second IPC. Defaults to true when the user hasn't toggled it (the file only
    // stores `false` overrides — see features/component_enabled.ts).
    const raw = connectors.listInstances(ctx.userId).filter((inst) => isConnectorRuntimeEnabled(inst.id));
    const instances = raw.map((inst) => toClientInstance(inst, isConnectorEnabled(ctx.userId, inst.id), ctx.userId));
    return { instances };
  },

  /** Re-verify installed connectors whose last successful connect is older than the verify TTL,
   *  then hand back the fresh rows. Called on Connectors-panel entry: `connectors.list` alone only
   *  re-reads persisted status, so a connector whose backend died stays green until something
   *  happens to call one of its tools. TTL + live-connection checks live in the manager, so repeat
   *  panel opens cost nothing — see `verifyUsableConnectors` for the full cost rationale. */
  'connectors.verify': async (_payload: unknown, ctx: { userId: string }) => {
    const catalog = connectors.connectorCatalog();
    const checks = connectors.listInstances(ctx.userId).filter(inst => inst.origin !== 'custom'
      && isConnectorRuntimeEnabled(inst.id)).map(inst => {
      const entry = catalog.find(entry => entry.id === inst.id);
      return entry ? checkLocalCliPermissions(ctx.userId, entry) : Promise.resolve();
    });
    const [verified] = await Promise.all([
      connectors.verifyUsableConnectors(ctx.userId, 'connectors_panel'), ...checks,
    ]);
    const raw = connectors.listInstances(ctx.userId).filter((inst) => isConnectorRuntimeEnabled(inst.id));
    const instances = raw.map((inst) => toClientInstance(inst, isConnectorEnabled(ctx.userId, inst.id), ctx.userId));
    return { verified, instances };
  },

  'connectors.set_enabled': async (
    payload: { id?: unknown; enabled?: unknown },
    ctx: { userId: string },
  ) => {
    if (typeof payload?.id !== 'string' || !connectors.isValidInstanceId(payload.id)) throw new Error('invalid id');
    if (typeof payload?.enabled !== 'boolean') throw new Error('invalid enabled flag');
    setConnectorEnabled(ctx.userId, payload.id, payload.enabled);
    return { ok: true, enabled: payload.enabled };
  },

  'connectors.set_woocommerce_management': async (
    payload: { enabled?: unknown; created_at?: unknown },
    ctx: { userId: string },
  ) => {
    if (typeof payload?.enabled !== 'boolean' || typeof payload.created_at !== 'string') {
      throw new Error('Invalid WooCommerce management preference');
    }
    const entry = connectors.findCatalogEntry('woocommerce');
    const instance = connectors.getInstance(ctx.userId, 'woocommerce');
    const storeUrl = instance?.connection_parameters?.store_url;
    if (!entry || !instance || instance.origin === 'custom' || instance.created_at !== payload.created_at
      || !storeUrl || !isConnectorRuntimeEnabled(instance.id)) {
      throw new Error('The WooCommerce connection changed; reopen its connector card');
    }
    setWooCommerceManagement(ctx.userId, entry, storeUrl, payload.enabled);
    return { instance: toClientInstance(instance, isConnectorEnabled(ctx.userId, instance.id), ctx.userId) };
  },

  'connectors.start_oauth': async (
    payload: { catalog_id?: unknown; connection_parameters?: unknown },
    ctx: { userId: string },
  ) => {
    if (typeof payload?.catalog_id !== 'string') throw new Error('invalid catalog_id');
    const entry = connectors.findCatalogEntry(payload.catalog_id);
    if (entry?.auth_mode === 'composio' || entry?.requires_credits) {
      try {
        requireConnectorApiKey();
      } catch (err) {
        return {
          ok: false,
          code: String((err as { code?: unknown }).code || 'orkas_api_key_required'),
          error: String((err as Error).message || 'Configure an Orkas API Key first.'),
          requires_api_key: true,
          settings_tab: 'credentials',
        };
      }
    }
    const started = payload.connection_parameters === undefined
      ? connectors.beginOAuthConnect(ctx.userId, payload.catalog_id)
      : connectors.beginOAuthConnect(ctx.userId, payload.catalog_id, payload.connection_parameters);
    return { started: true, attempt_id: started.attempt_id };
  },

  'connectors.local_cli_status': async (
    payload: { catalog_id?: unknown },
    ctx: { userId: string },
  ) => {
    if (typeof payload?.catalog_id !== 'string') throw new Error('invalid catalog_id');
    const entry = connectors.findCatalogEntry(payload.catalog_id);
    if (!entry || entry.auth_mode !== 'local_cli' || !entry.local_cli) {
      throw new Error('catalog entry is not a local CLI connector');
    }
    return { status: connectors.localCliInstallStatus(ctx.userId, entry) };
  },

  'connectors.install_local_cli': async (
    payload: { catalog_id?: unknown },
    ctx: { userId: string },
  ) => {
    if (typeof payload?.catalog_id !== 'string') throw new Error('invalid catalog_id');
    const entry = connectors.findCatalogEntry(payload.catalog_id);
    if (!entry || entry.auth_mode !== 'local_cli' || !entry.local_cli) {
      throw new Error('catalog entry is not a local CLI connector');
    }
    return { status: await connectors.installLocalCli(ctx.userId, entry) };
  },

  'connectors.open_local_cli_auth_url': async (payload: { url?: unknown }) => {
    await connectors.openLocalCliAuthorizationUrl(payload?.url);
    return { opened: true };
  },

  'connectors.cancel_oauth': async () => {
    const cancelled = connectors.cancelInFlightOAuth();
    return { cancelled };
  },

  /** Renderer answer to a `connectors:install-confirm` push (commander
   *  `add_custom_connector` flow). Shape-only validation; verdict
   *  semantics live in features/connectors/install_confirm.ts. */
  'connectors.install_confirm_response': async (payload: { request_id?: unknown; approved?: unknown }) => {
    if (typeof payload?.request_id !== 'string' || !payload.request_id) throw new Error('invalid request_id');
    if (typeof payload?.approved !== 'boolean') throw new Error('invalid approved flag');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const installConfirm = require('../features/connectors/install_confirm') as typeof import('../features/connectors/install_confirm');
    return { handled: installConfirm.respond(payload.request_id, payload.approved) };
  },

  'connectors.account_choice_response': async (payload: { request_id?: unknown; choice_id?: unknown }, ctx: { userId: string }) => {
    if (typeof payload?.request_id !== 'string' || !/^[a-f0-9]{32}$/.test(payload.request_id)) throw new Error('invalid request_id');
    if (payload.choice_id !== null && (typeof payload.choice_id !== 'string' || !/^[1-9][0-9]{0,24}$/.test(payload.choice_id))) throw new Error('invalid choice_id');
    const { respondAccountChoice } = await import('../features/connectors/account-choice');
    return { handled: respondAccountChoice(ctx.userId, payload.request_id, payload.choice_id as string | null) };
  },

  /** Renderer answer to a per-action sensitive connector confirmation. */
  'connectors.action_confirm_response': async (payload: { request_id?: unknown; approved?: unknown; scope?: unknown }, ctx: { sender: { id: number } }) => {
    if (typeof payload?.request_id !== 'string' || !payload.request_id) throw new Error('invalid request_id');
    if (typeof payload?.approved !== 'boolean') throw new Error('invalid approved flag');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const actionConfirm = require('../features/connectors/action_confirm') as typeof import('../features/connectors/action_confirm');
    if (payload.scope !== undefined && payload.scope !== 'once' && payload.scope !== 'task' && payload.scope !== 'usage') throw new Error('invalid approval scope');
    return { handled: actionConfirm.respond(payload.request_id, payload.approved, payload.scope === 'task' || payload.scope === 'usage' ? payload.scope : 'once', ctx.sender.id) };
  },

  'connectors.add_custom': async (
    payload: { display_name?: unknown; transport?: unknown; auth_mode?: unknown },
    ctx: { userId: string },
  ) => {
    // Validation (shape, HTTPS/explicit-loopback rule, header/env hygiene) lives in
    // custom-transport.ts — this handler stays logic-free per CLAUDE.md §2.
    const instance = await connectors.addCustomInstance(ctx.userId, {
      display_name: payload?.display_name as string,
      transport: payload?.transport as never,
      auth_mode: payload?.auth_mode as 'none' | 'oauth',
    }, { deferOAuth: payload?.auth_mode === 'oauth' });
    const started = instance.custom_auth_mode === 'oauth'
      ? connectors.beginCustomOAuthConnect(ctx.userId, instance.id) : null;
    return { instance: toClientInstance(instance, isConnectorEnabled(ctx.userId, instance.id), ctx.userId),
      ...(started ? { started: true, attempt_id: started.attempt_id } : {}) };
  },

  'connectors.authorize_custom': async (payload: { id?: unknown }, ctx: { userId: string }) => {
    if (typeof payload?.id !== 'string' || !connectors.isValidInstanceId(payload.id)) throw new Error('invalid id');
    const started = connectors.beginCustomOAuthConnect(ctx.userId, payload.id);
    return { started: true, attempt_id: started.attempt_id };
  },

  'connectors.remove': async (payload: { id?: unknown }, ctx: { userId: string }) => {
    if (typeof payload?.id !== 'string' || !connectors.isValidInstanceId(payload.id)) throw new Error('invalid id');
    const removed = await connectors.removeInstance(ctx.userId, payload.id);
    return { removed };
  },

  'connectors.refresh': async (payload: { id?: unknown }, ctx: { userId: string }) => {
    if (typeof payload?.id !== 'string' || !connectors.isValidInstanceId(payload.id)) throw new Error('invalid id');
    const tools = await connectors.refreshTools(ctx.userId, payload.id);
    const instance = connectors.getInstance(ctx.userId, payload.id);
    if (!instance) throw new Error('instance not found after refresh');
    if (instance.origin !== 'custom') {
      const entry = connectors.connectorCatalog().find(entry => entry.id === instance.id);
      if (entry) await checkLocalCliPermissions(ctx.userId, entry, true);
    }
    return {
      tools,
      instance: toClientInstance(instance, isConnectorEnabled(ctx.userId, instance.id), ctx.userId),
    };
  },

  'connectors.set_subtools': async (
    payload: { id?: unknown; subtools?: unknown },
    ctx: { userId: string },
  ) => {
    if (typeof payload?.id !== 'string' || !connectors.isValidInstanceId(payload.id)) throw new Error('invalid id');
    let subset: string[] | null;
    if (payload.subtools === null) subset = null;
    else if (Array.isArray(payload.subtools)) {
      subset = payload.subtools.filter((s): s is string => typeof s === 'string');
    } else throw new Error('subtools must be null or string[]');
    const instance = await connectors.setEnabledSubtools(ctx.userId, payload.id, subset);
    if (!instance) throw new Error('instance not found');
    return { instance: toClientInstance(instance, isConnectorEnabled(ctx.userId, instance.id), ctx.userId) };
  },

  'connectors.google_sheets_authorize_files': async (
    payload: { file_ids?: unknown },
    ctx: { userId: string },
  ) => {
    const fileIds = Array.isArray(payload?.file_ids)
      ? payload.file_ids.filter((x): x is string => typeof x === 'string' && !!x.trim())
      : [];
    const picked_file_ids = await connectors.authorizeGoogleSheetsFiles(ctx.userId, fileIds);
    return { picked_file_ids };
  },
};
