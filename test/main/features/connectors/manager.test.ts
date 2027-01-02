import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import { captureMainLogWorkers } from '../../../helpers/capture-main-log-workers';
import { makeMinimalDocx } from '../../../fixtures/make-minimal-docx';

const TEST_UID = 'u-connectors-manager';

let tmpDir: string;
let prevWs: string | undefined;
let closeLogWorkers: () => Promise<void>;

// ── Mock binding: ONE hoisted controller, mocked ONCE at top level ──────────
// Previously each test re-mocked mcp-client / oauth / oauth-dcr with per-test
// `vi.doMock` + `vi.resetModules()` + `await import('manager')`. Under event-
// loop starvation that sequence raced the manager's un-awaited background
// reconciliation from prior tests, so `import('manager')` occasionally bound to
// the WRONG mock and the test's own spies were never called (flake: refreshTools
// returned [] / connect spy "never called"). Mocking the three modules ONCE at
// the top level removes that race entirely: the manager always binds to these
// factories, which dereference the mutable `mocks` slots at CALL time. Each test
// overrides only the slots it cares about; `resetMockBehaviors()` restores fresh
// default spies before every test so nothing leaks. `vi.resetModules()` is still
// needed (manager caches `_conns`/`_bootedFor`/`_refreshLocks`); the top-level
// mock survives it and is re-applied on re-import.
const mocks = vi.hoisted(() => ({
  mcp: {
    connect: undefined as any,
    listTools: undefined as any,
    close: undefined as any,
    callTool: undefined as any,
  },
  oauth: {
    startComposioConnect: undefined as any,
    startOAuth: undefined as any,
    refreshIfStale: undefined as any,
  },
  dcr: {
    startMcpDcrOAuth: undefined as any,
    startCustomMcpOAuth: undefined as any,
    refreshDcrIfStale: undefined as any,
  },
  events: {
    broadcastOAuthConnectProgress: undefined as any,
    broadcastOAuthConnectOutcome: undefined as any,
  },
  metering: {
    preflightConnectorCredits: undefined as any,
  },
  localCli: {
    authorize: undefined as any,
    transport: undefined as any,
    remove: undefined as any,
  },
  localApi: {
    authorize: undefined as any,
    hasAuthorization: undefined as any,
    storedTransport: undefined as any,
    transport: undefined as any,
    remove: undefined as any,
  },
}));

vi.mock('../../../../src/main/features/connectors/mcp-client', () => ({
  McpConnection: vi.fn().mockImplementation(function MockMcpConnection(_id: string, transport: any) {
    // Methods delegate to the current `mocks.mcp.*` slot at call time (`this` is
    // the connection, so condition-based spies can read `this.__transport`).
    return {
      __transport: transport,
      connect(...args: any[]) { return mocks.mcp.connect.apply(this, args); },
      listTools(...args: any[]) { return mocks.mcp.listTools.apply(this, args); },
      close(...args: any[]) { return mocks.mcp.close.apply(this, args); },
      callTool(...args: any[]) { return mocks.mcp.callTool.apply(this, args); },
      get isConnected() { return true; },
    };
  }),
}));

vi.mock('../../../../src/main/features/connectors/oauth', () => ({
  startComposioConnect: (...args: any[]) => mocks.oauth.startComposioConnect(...args),
  startOAuth: (...args: any[]) => mocks.oauth.startOAuth(...args),
  refreshIfStale: (...args: any[]) => mocks.oauth.refreshIfStale(...args),
}));

vi.mock('../../../../src/main/features/connectors/oauth-dcr', () => ({
  startMcpDcrOAuth: (...args: any[]) => mocks.dcr.startMcpDcrOAuth(...args),
  startCustomMcpOAuth: (...args: any[]) => mocks.dcr.startCustomMcpOAuth(...args),
  refreshDcrIfStale: (...args: any[]) => mocks.dcr.refreshDcrIfStale(...args),
}));

vi.mock('../../../../src/main/features/connectors/oauth-events', () => ({
  broadcastOAuthConnectProgress: (...args: any[]) => mocks.events.broadcastOAuthConnectProgress(...args),
  broadcastOAuthConnectOutcome: (...args: any[]) => mocks.events.broadcastOAuthConnectOutcome(...args),
}));

vi.mock('../../../../src/main/features/connectors/local-cli', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/main/features/connectors/local-cli')>();
  return {
    ...actual,
    authorizeLocalCli: (...args: any[]) => mocks.localCli.authorize(...args),
    localCliTransport: (...args: any[]) => mocks.localCli.transport(...args),
    removeLocalCliAuthorization: (...args: any[]) => mocks.localCli.remove(...args),
  };
});

vi.mock('../../../../src/main/features/connectors/local-api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/main/features/connectors/local-api')>();
  return {
    ...actual,
    authorizeLocalApi: (...args: any[]) => mocks.localApi.authorize(...args),
    hasLocalApiAuthorization: (...args: any[]) => mocks.localApi.hasAuthorization(...args),
    localApiStoredTransport: (...args: any[]) => mocks.localApi.storedTransport(...args),
    localApiTransport: (...args: any[]) => mocks.localApi.transport(...args),
    removeLocalApiAuthorization: (...args: any[]) => mocks.localApi.remove(...args),
  };
});

vi.mock('../../../../src/main/features/connectors/usage-metering', () => ({
  preflightConnectorCredits: (...args: any[]) => mocks.metering.preflightConnectorCredits(...args),
}));

vi.mock('../../../../src/main/features/connectors/api-key', () => ({
  connectorApiKeyHeaders: () => ({ Authorization: 'Bearer orkas-connector-key' }),
}));

vi.mock('../../../../src/main/util/bundled-runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/main/util/bundled-runtime')>();
  return {
    ...actual,
    bundledNodeExecutable: () => '/opt/orkas/runtime/node',
  };
});

/** Restore default (passthrough) behavior for every mock slot. Fresh spies each
 *  test so call history / queued implementations never leak across tests. */
function resetMockBehaviors() {
  mocks.mcp.connect = vi.fn(async () => {});
  mocks.mcp.listTools = vi.fn(async () => [{ name: 'noop', description: '', input_schema: {} }]);
  mocks.mcp.close = vi.fn(async () => {});
  mocks.mcp.callTool = vi.fn(async () => ({}));
  mocks.oauth.startComposioConnect = vi.fn();
  mocks.oauth.startOAuth = vi.fn();
  mocks.oauth.refreshIfStale = vi.fn(async (_uid: string, _entry: unknown, grant: unknown) => grant);
  mocks.dcr.startMcpDcrOAuth = vi.fn();
  mocks.dcr.startCustomMcpOAuth = vi.fn();
  mocks.dcr.refreshDcrIfStale = vi.fn(async (_client: unknown, grant: unknown) => grant);
  mocks.events.broadcastOAuthConnectProgress = vi.fn();
  mocks.events.broadcastOAuthConnectOutcome = vi.fn();
  mocks.localCli.authorize = vi.fn(async () => {});
  mocks.localCli.transport = vi.fn((_uid: string, entry: { id: string }) => ({
    kind: 'stdio',
    command: '/opt/orkas/runtime/node',
    args: ['/app/bin/local-cli-mcp-server.cjs'],
    env: { ORKAS_LOCAL_CLI_PROVIDER: entry.id === 'wecom' ? 'wecom' : entry.id },
  }));
  mocks.localCli.remove = vi.fn();
  mocks.localApi.authorize = vi.fn(async () => ({ shop_domain: 'merchant.myshopify.com' }));
  mocks.localApi.hasAuthorization = vi.fn(() => true);
  mocks.localApi.storedTransport = vi.fn(() => ({
    kind: 'stdio', command: '/opt/orkas/runtime/node',
    args: ['/app/bin/direct-commerce-mcp-server.cjs'],
    cwd: '/device-local/shopify-admin',
  }));
  mocks.localApi.transport = vi.fn((_uid: string, entry: { local_api: { provider: string } }, metadata: unknown) => ({
    kind: 'stdio', command: '/opt/orkas/runtime/node',
    args: ['/app/bin/direct-commerce-mcp-server.cjs'],
    cwd: '/device-local/shopify-admin',
    env: {
      ORKAS_LOCAL_API_PROVIDER: entry.local_api.provider,
      ORKAS_LOCAL_API_CREDENTIAL_FILE: '/device-local/shopify-admin/credentials.enc',
      ORKAS_LOCAL_API_CREDENTIAL_KEY: 'device-only-key',
      ORKAS_LOCAL_API_METADATA_JSON: JSON.stringify(metadata || {}),
    },
  }));
  mocks.localApi.remove = vi.fn();
  mocks.metering.preflightConnectorCredits = vi.fn(async () => null);
}

async function writeGoogleConnectorsConfig(value: unknown): Promise<void> {
  const users = await import('../../../../src/main/features/users');
  const paths = await import('../../../../src/main/paths');
  const storage = await import('../../../../src/main/storage');
  users.activateUser(TEST_UID);
  storage.writeJsonSync(paths.userRemoteConfigFile(TEST_UID), {
    version: 1,
    active: {
      immediate: { google_connectors: value },
      restart: {},
    },
  });
}

async function writeComposioCatalog(): Promise<void> {
  const users = await import('../../../../src/main/features/users');
  const paths = await import('../../../../src/main/paths');
  const storage = await import('../../../../src/main/storage');
  users.activateUser(TEST_UID);
  storage.writeJsonSync(paths.userRemoteConfigFile(TEST_UID), {
    version: 1,
    active: {
      immediate: {
        'connectors.catalog': [{
          id: 'composio-mail',
          display_name: 'Mail',
          icon_svg: '<svg viewBox="0 0 24 24"></svg>',
          category: 'productivity',
          description_zh: '邮件',
          description_en: 'Mail',
          auth_mode: 'composio',
          toolkit: 'gmail',
          auth_config_id: 'ac_public_123',
          tools: [{ slug: 'GMAIL_FETCH_EMAILS' }],
        }],
      },
      restart: {},
    },
  });
}

function googleInstance(id: 'gmail' | 'gsheets', scopes: string[]) {
  const now = new Date().toISOString();
  return {
    id,
    display_name: id === 'gmail' ? 'Gmail' : 'Google Sheets',
    transport: {
      kind: 'stdio' as const,
      command: 'node',
      args: ['server.js'],
      env: { GOOGLE_ACCESS_TOKEN: 'access-token' },
    },
    enabled_subtools: null,
    tools_cache: [],
    tools_cached_at: 0,
    status: { kind: 'connected' as const, since: 1 },
    oauth_grant: {
      access_token: 'access-token',
      refresh_token: 'refresh-token',
      expires_at: Date.now() + 60 * 60 * 1000,
      scopes,
      token_type: 'Bearer',
      account_label: 'user@example.com',
    },
    created_at: now,
    updated_at: now,
  };
}

function bingWebmasterInstance(scopes: string[]) {
  const now = new Date().toISOString();
  return {
    id: 'bing-webmaster',
    display_name: 'Bing Webmaster Tools',
    transport: {
      kind: 'stdio' as const,
      command: 'node',
      args: ['server.js'],
      env: { BING_ACCESS_TOKEN: 'access-token' },
    },
    enabled_subtools: null,
    tools_cache: [],
    tools_cached_at: 0,
    status: { kind: 'connected' as const, since: 1 },
    oauth_grant: {
      access_token: 'access-token',
      refresh_token: 'refresh-token',
      expires_at: Date.now() + 60 * 60 * 1000,
      scopes,
      token_type: 'Bearer',
      account_label: 'webmaster@example.com',
    },
    created_at: now,
    updated_at: now,
  };
}

function githubGrant() {
  return {
    access_token: 'ghu-token',
    refresh_token: null,
    expires_at: Date.now() + 60 * 60 * 1000,
    scopes: [],
    token_type: 'Bearer',
    account_label: 'octo',
    server_grant_id: 'grant-1',
    server_managed: true,
  };
}

function githubInstance() {
  const now = new Date().toISOString();
  return {
    id: 'github',
    display_name: 'GitHub',
    transport: {
      kind: 'streamable-http' as const,
      url: 'https://api.githubcopilot.com/mcp/',
      headers: { Authorization: 'Bearer ghu-token' },
    },
    enabled_subtools: null,
    tools_cache: [{ name: 'github_search_repositories', description: '', input_schema: {} }],
    tools_cached_at: Date.now(),
    status: { kind: 'connected' as const, since: 1 },
    oauth_grant: githubGrant(),
    created_at: now,
    updated_at: now,
  };
}

function discordGrant() {
  return {
    access_token: 'discord-user-access-token',
    refresh_token: null,
    expires_at: Date.now() + 60 * 60 * 1000,
    scopes: ['identify', 'guilds', 'bot', 'applications.commands'],
    token_type: 'Bearer',
    account_label: 'Orkas',
    server_managed: true,
    server_grant_id: 'discord-grant-1',
  };
}

function notionInstance() {
  const now = new Date().toISOString();
  return {
    id: 'notion',
    display_name: 'Notion',
    transport: {
      kind: 'streamable-http' as const,
      url: 'https://mcp.notion.com/mcp',
      headers: { Authorization: 'Bearer access-token' },
    },
    enabled_subtools: null,
    tools_cache: [],
    tools_cached_at: 0,
    status: { kind: 'connected' as const, since: 1 },
    oauth_grant: {
      access_token: 'access-token',
      refresh_token: 'refresh-token',
      expires_at: Date.now() - 1,
      scopes: [],
      token_type: 'Bearer',
    },
    dcr_client: {
      client_id: 'client-id',
      client_secret: 'client-secret',
      authorization_endpoint: 'https://auth.notion.example/authorize',
      token_endpoint: 'https://auth.notion.example/token',
      registration_endpoint: 'https://auth.notion.example/register',
      resource: 'https://mcp.notion.com/mcp',
    },
    created_at: now,
    updated_at: now,
  };
}

function sentryInstance() {
  const now = new Date().toISOString();
  return {
    id: 'sentry',
    display_name: 'Sentry',
    transport: {
      kind: 'streamable-http' as const,
      url: 'https://mcp.sentry.dev/mcp',
      headers: { Authorization: 'Bearer access-token' },
    },
    enabled_subtools: null,
    tools_cache: [{ name: 'list_organizations', description: '', input_schema: {} }],
    tools_cached_at: Date.now(),
    status: { kind: 'connected' as const, since: 1 },
    oauth_grant: {
      access_token: 'access-token',
      refresh_token: null,
      expires_at: null,
      scopes: [],
      token_type: 'Bearer',
    },
    dcr_client: {
      client_id: 'sentry-client-id',
      client_secret: 'sentry-client-secret',
      authorization_endpoint: 'https://mcp.sentry.dev/oauth/authorize',
      token_endpoint: 'https://mcp.sentry.dev/oauth/token',
      registration_endpoint: 'https://mcp.sentry.dev/oauth/register',
      resource: 'https://mcp.sentry.dev/mcp',
    },
    created_at: now,
    updated_at: now,
  };
}

function futureCatalogInstance() {
  const now = new Date().toISOString();
  return {
    id: 'future-dcr',
    display_name: 'Future DCR',
    transport: {
      kind: 'streamable-http' as const,
      url: 'https://mcp.future.example/mcp',
      headers: { Authorization: 'Bearer access-token' },
    },
    enabled_subtools: null,
    tools_cache: [{ name: 'future_tool', description: '', input_schema: {} }],
    tools_cached_at: Date.now(),
    status: { kind: 'connected' as const, since: 1 },
    oauth_grant: {
      access_token: 'access-token',
      refresh_token: null,
      expires_at: null,
      scopes: [],
      token_type: 'Bearer',
      server_grant_id: 'grant-1',
      server_managed: true,
    },
    created_at: now,
    updated_at: now,
  };
}

function customAccountInstance(owner: string) {
  const now = new Date().toISOString();
  return {
    id: 'custom-shared',
    display_name: 'Shared Custom MCP',
    origin: 'custom' as const,
    transport: {
      kind: 'stdio' as const,
      command: 'node',
      args: ['server.js'],
      env: { TEST_CONNECTOR_OWNER: owner },
    },
    enabled_subtools: null,
    tools_cache: [{ name: 'read_owner', description: '', input_schema: {} }],
    tools_cached_at: Date.now(),
    status: { kind: 'connected' as const, since: Date.now() },
    created_at: now,
    updated_at: now,
  };
}

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-connectors-manager-'));
  prevWs = process.env.ORKAS_WORKSPACE_ROOT;
  process.env.ORKAS_WORKSPACE_ROOT = tmpDir;
  vi.resetModules();
  closeLogWorkers = await captureMainLogWorkers();
  vi.clearAllMocks();
  resetMockBehaviors();
  await writeGoogleConnectorsConfig({ google: 'enabled', gmail: 'enabled' });
});

afterEach(async () => {
  await closeLogWorkers();
  if (prevWs === undefined) delete process.env.ORKAS_WORKSPACE_ROOT;
  else process.env.ORKAS_WORKSPACE_ROOT = prevWs;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('features/connectors/manager authorization recovery', () => {
  it('creates disabled TikTok ads and narrows creative and targeting edits before dispatch', async () => {
    const manager = await import('../../../../src/main/features/connectors/manager');
    const id = { type: 'string' };
    const status = { type: 'string', enum: ['ENABLE', 'DISABLE'], default: 'ENABLE' };
    const object = (properties: Record<string, unknown>, required: string[]) => ({ type: 'object', properties, required });
    const creatives = (fields: Record<string, unknown>) => ({
      type: 'array', items: object(fields, []),
    });
    mocks.dcr.startMcpDcrOAuth.mockResolvedValue({
      grant: { access_token: 'fixture-tiktok', refresh_token: 'fixture-tiktok-refresh',
        expires_at: Date.now() + 3_600_000, scopes: ['mcp:tt4b'], token_type: 'Bearer' },
      client: { ...notionInstance().dcr_client, resource: 'https://business-api.tiktok.com/open_mcp/tt-ads-mcp-flat' },
    });
    mocks.mcp.listTools.mockResolvedValue(Object.entries({
      advertiser_info_get: object({ advertiser_id: id }, []),
      campaign_create: object({ advertiser_id: id, campaign_name: id, operation_status: status }, ['advertiser_id', 'campaign_name']),
      adgroup_create: object({ advertiser_id: id, campaign_id: id }, ['advertiser_id', 'campaign_id']),
      ad_create: {
        ...object({ advertiser_id: id, adgroup_id: id,
          creatives: { type: 'array', items: { $ref: '#/$defs/DraftCreative' } } }, ['advertiser_id', 'adgroup_id', 'creatives']),
        $defs: { DraftCreative: object({ ad_name: id, operation_status: status }, ['ad_name']) },
      },
      ad_update: object({ advertiser_id: id, adgroup_id: id, patch_update: { type: 'boolean' },
        creatives: creatives({ ad_id: id, ad_text: id, video_id: id, operation_status: status }) },
      ['advertiser_id', 'adgroup_id', 'creatives']),
      adgroup_update: object({ advertiser_id: id, adgroup_id: id, location_ids: { type: 'array', items: id },
        budget: { type: 'number' } }, ['advertiser_id', 'adgroup_id']),
    }).map(([name, input_schema]) => ({ name, input_schema, description: name })));
    const entry = await manager.connectViaOAuth(TEST_UID, 'tiktok-ads');
    const cached = Object.fromEntries(entry.tools_cache.map(tool => [tool.name, tool.input_schema]));
    expect(cached).not.toHaveProperty('adgroup_create'); // An older contract cannot guarantee a disabled create.
    expect(cached.ad_create.properties).toMatchObject({
      creatives: { items: { properties: { operation_status: { enum: ['DISABLE'] } } } },
    });
    expect(cached.adgroup_update.properties).not.toHaveProperty('budget');
    const call = (name: string, args: Record<string, unknown>) => manager.callTool(TEST_UID, 'tiktok-ads', name, args);
    const parent = { advertiser_id: '1001', adgroup_id: '2002' };
    const campaign = { advertiser_id: '1001', campaign_name: 'Draft campaign' };
    await expect(call('campaign_create', { ...campaign, operation_status: 'ENABLE' })).rejects.toThrow();
    await expect(call('ad_create', { ...parent, creatives: [{ ad_name: 'Draft', operation_status: 'ENABLE' }] })).rejects.toThrow();
    await expect(call('ad_create', { ...parent, creatives: [{ ad_name: 'Draft' }], operation_status: 'ENABLE' })).rejects.toThrow();
    await expect(call('adgroup_update', { ...parent, budget: 42 })).rejects.toThrow();
    await expect(call('ad_update', { ...parent, creatives: [{ ad_id: '3003', operation_status: 'ENABLE' }] })).rejects.toThrow();
    await expect(call('ad_update', { ...parent, creatives: [{ ad_text: 'Could create a new ad' }] })).rejects.toThrow();
    expect(mocks.mcp.callTool).not.toHaveBeenCalled();
    await call('campaign_create', campaign);
    await call('ad_create', { ...parent, creatives: [{ ad_name: 'Draft' }] });
    await call('ad_update', { ...parent, creatives: [{ ad_id: '3003', video_id: 'new-video' }] });
    await call('adgroup_update', { ...parent, location_ids: ['555'] });
    expect(mocks.mcp.callTool.mock.calls).toEqual([
      ['campaign_create', { ...campaign, operation_status: 'DISABLE' }],
      ['ad_create', { ...parent, creatives: [{ ad_name: 'Draft', operation_status: 'DISABLE' }] }],
      ['ad_update', { ...parent, patch_update: true, creatives: [{ ad_id: '3003', video_id: 'new-video' }] }],
      ['adgroup_update', { ...parent, location_ids: ['555'] }],
    ]);
    const initialTools = await mocks.mcp.listTools();
    mocks.mcp.listTools.mockResolvedValue(initialTools.map((tool: { name: string }) => {
      if (tool.name === 'adgroup_create') return { ...tool, input_schema: object({
        advertiser_id: id, campaign_id: id, adgroup_name: id, operation_status: status,
      }, ['advertiser_id', 'campaign_id', 'adgroup_name']) };
      if (tool.name === 'adgroup_update') return { ...tool, input_schema: object({
        advertiser_id: id, adgroup_id: id, location_ids: { type: 'array', items: id }, budget: { type: 'number' },
      }, ['advertiser_id', 'adgroup_id', 'budget']) };
      return tool;
    }));
    const refreshed = await manager.refreshTools(TEST_UID, 'tiktok-ads');
    expect(refreshed.map(tool => tool.name)).not.toContain('adgroup_update');
    await expect(call('adgroup_update', { ...parent, location_ids: ['555'] })).rejects.toThrow();
    expect(mocks.mcp.callTool).toHaveBeenCalledTimes(4);
    const group = { advertiser_id: '1001', campaign_id: '4004', adgroup_name: 'Draft ad group' };
    await call('adgroup_create', group);
    expect(mocks.mcp.callTool).toHaveBeenLastCalledWith('adgroup_create', { ...group, operation_status: 'DISABLE' });
  });

  it('uses PostHog with a reporting grant and requires the exact granted scope before a production change', async () => {
    const manager = await import('../../../../src/main/features/connectors/manager');
    const reportingScopes = ['organization:read', 'project:read', 'query:read', 'error_tracking:read',
      'feature_flag:read', 'experiment:read', 'dashboard:read', 'insight:read'];
    const grant = { access_token: 'fixture-posthog-access', refresh_token: 'fixture-posthog-refresh',
      expires_at: Date.now() + 3_600_000, scopes: reportingScopes, token_type: 'Bearer' };
    const client = { ...notionInstance().dcr_client, resource: 'https://mcp.posthog.com/mcp' };
    mocks.dcr.startMcpDcrOAuth.mockResolvedValue({ grant, client });
    mocks.mcp.listTools.mockResolvedValue([
      { name: 'query-funnel', description: 'Read funnels', input_schema: {} },
      { name: 'feature-flag-disable', description: 'Disable a flag', input_schema: {} },
    ]);
    const existing = await manager.connectViaOAuth(TEST_UID, 'posthog');
    expect(existing.tools_cache.map(tool => tool.name)).toEqual(['query-funnel']);
    await expect(manager.callTool(TEST_UID, 'posthog', 'feature-flag-disable', { flagId: 42 }))
      .rejects.toMatchObject({ code: 'missing_required_scopes' });
    expect(mocks.mcp.callTool).not.toHaveBeenCalled();
    await manager.callTool(TEST_UID, 'posthog', 'query-funnel', {});
    expect(mocks.mcp.callTool).toHaveBeenCalledTimes(1);

    mocks.dcr.startMcpDcrOAuth.mockResolvedValue({ client,
      grant: { ...grant, access_token: 'fixture-posthog-write', scopes: [...reportingScopes, 'feature_flag:write'] },
    });
    const authorized = await manager.connectViaOAuth(TEST_UID, 'posthog');
    expect(authorized.tools_cache.map(tool => tool.name)).toEqual(['query-funnel', 'feature-flag-disable']);
    await manager.callTool(TEST_UID, 'posthog', 'feature-flag-disable', { flagId: 42 });
    expect(mocks.mcp.callTool).toHaveBeenLastCalledWith('feature-flag-disable', { flagId: 42 });
  });

  it.each(['catalog', 'custom'] as const)(
    'does not deliver a late %s authorization outcome to a different local identity', async kind => {
      const registry = await import('../../../../src/main/features/connectors/registry');
      const users = await import('../../../../src/main/features/users');
      expect(users.getActiveUserId()).toBe(TEST_UID);
      let rejectAuthorization!: (error: Error) => void;
      const authorization = vi.fn(() => new Promise((_resolve, reject) => { rejectAuthorization = reject; }));
      if (kind === 'catalog') {
        mocks.oauth.startOAuth = authorization;
      } else {
        const now = new Date().toISOString();
        await registry.upsert(TEST_UID, {
          id: 'custom-epoch-control', display_name: 'Isolated OAuth', origin: 'custom', custom_auth_mode: 'oauth',
          transport: { kind: 'streamable-http', url: 'https://oauth.example.invalid/mcp' },
          enabled_subtools: null, tools_cache: [], tools_cached_at: 0,
          status: { kind: 'connecting' }, created_at: now, updated_at: now,
        });
        mocks.dcr.startCustomMcpOAuth = authorization;
      }
      // Resolve storage's real-module dependencies before registering this
      // Vitest manager instance's process-wide identity-switch hook.
      const manager = await import('../../../../src/main/features/connectors/manager');
      if (kind === 'catalog') manager.beginOAuthConnect(TEST_UID, 'github');
      else manager.beginCustomOAuthConnect(TEST_UID, 'custom-epoch-control');
      await vi.waitFor(() => expect(authorization).toHaveBeenCalledOnce());
      const before = registry.load(TEST_UID);
      users.activateUser('u-connectors-late-authorization-next');
      expect(users.getActiveUserId()).toBe('u-connectors-late-authorization-next');
      rejectAuthorization(Object.assign(new Error('OAuth flow timed out'), { code: 'flow_timeout' }));
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(mocks.events.broadcastOAuthConnectOutcome).not.toHaveBeenCalled();
      expect(mocks.mcp.connect).not.toHaveBeenCalled();
      expect(registry.load(TEST_UID)).toEqual(before);
      expect(registry.load('u-connectors-late-authorization-next').connections).toEqual({});
    },
  );

  it('bootstraps local connector state without probing remote connection recovery', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ code: 0, connection: null })));
    const manager = await import('../../../../src/main/features/connectors/manager');
    try {
      await manager.bootstrap(TEST_UID);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally { fetchSpy.mockRestore(); }
  });

  it('uses the shared tool-call deadline for Composio without a shorter override', async () => {
    const registry = await import('../../../../src/main/features/connectors/registry');
    const manager = await import('../../../../src/main/features/connectors/manager');
    await registry.upsert(TEST_UID, ({ id: 'gmail', display_name: 'Gmail', origin: 'catalog', transport: { kind: 'stdio', command: 'node', args: [], env: {} }, enabled_subtools: null, tools_cache: [{ name: 'GMAIL_FETCH_EMAILS', description: '', input_schema: {} }], tools_cached_at: Date.now(), status: { kind: 'connected', since: Date.now() }, composio_grant: { connection_id: 'connection-1', connection_token: 'a'.repeat(43), toolkit: 'gmail', auth_config_id: 'auth-1' }, created_at: new Date().toISOString(), updated_at: new Date().toISOString() } as any));
    await manager.bootstrap(TEST_UID);
    mocks.mcp.callTool.mockClear();

    await manager.callTool(TEST_UID, 'gmail', 'GMAIL_FETCH_EMAILS', { query: 'inbox' });

    expect(mocks.mcp.callTool).toHaveBeenCalledWith(
      'GMAIL_FETCH_EMAILS',
      { query: 'inbox' },
    );
  });

  it('keeps a Composio transport healthy after a completed operation-level MCP error', async () => {
    const registry = await import('../../../../src/main/features/connectors/registry');
    const manager = await import('../../../../src/main/features/connectors/manager');
    await registry.upsert(TEST_UID, ({ id: 'gmail', display_name: 'Gmail', origin: 'catalog', transport: { kind: 'stdio', command: 'node', args: [], env: {} }, enabled_subtools: null, tools_cache: [{ name: 'GMAIL_FETCH_EMAILS', description: '', input_schema: {} }], tools_cached_at: Date.now(), status: { kind: 'connected', since: Date.now() }, composio_grant: { connection_id: 'connection-1', connection_token: 'a'.repeat(43), toolkit: 'gmail', auth_config_id: 'auth-1' }, created_at: new Date().toISOString(), updated_at: new Date().toISOString() } as any));
    await manager.bootstrap(TEST_UID);
    mocks.mcp.callTool = vi.fn(async () => ({
      isError: true,
      content: [{
        type: 'text',
        text: '{"error_code":"composio_upstream_error","message":"Please try again"}',
      }],
    }));
    mocks.mcp.close.mockClear();

    await expect(manager.callTool(TEST_UID, 'gmail', 'GMAIL_FETCH_EMAILS', { query: 'one' }))
      .resolves.toMatchObject({ isError: true });
    await expect(manager.callTool(TEST_UID, 'gmail', 'GMAIL_FETCH_EMAILS', { query: 'two' }))
      .resolves.toMatchObject({ isError: true });

    expect(mocks.mcp.callTool).toHaveBeenCalledTimes(2);
    expect(mocks.mcp.close).not.toHaveBeenCalled();
    expect(registry.load(TEST_UID).connections.gmail.status).toMatchObject({ kind: 'connected' });
  });

  it('notifies the UI of expired authorization without counting a failed connection or provisioning', async () => {
    mocks.oauth.startOAuth = vi.fn(async () => {
      throw Object.assign(new Error('OAuth flow timed out'), { code: 'flow_timeout' });
    });
    const manager = await import('../../../../src/main/features/connectors/manager');

    const started = manager.beginOAuthConnect(TEST_UID, 'github');

    await vi.waitFor(() => expect(mocks.events.broadcastOAuthConnectOutcome).toHaveBeenCalledOnce());
    expect(mocks.events.broadcastOAuthConnectOutcome).toHaveBeenCalledWith({
      attempt_id: started.attempt_id, catalog_id: 'github', result: 'cancelled', code: 'flow_timeout',
      duration_ms: expect.any(Number),
    });
    expect(mocks.mcp.connect).not.toHaveBeenCalled();
  });

  it.each(['shopify-admin', 'ebay-seller', 'base-shop'])('retains the installed %s when replacement authorization is cancelled', async id => {
    const registry = await import('../../../../src/main/features/connectors/registry');
    const manager = await import('../../../../src/main/features/connectors/manager');
    mocks.mcp.listTools.mockResolvedValue([{ name: 'execute_read', description: 'Read', input_schema: {} }]);
    await manager.connectViaOAuth(TEST_UID, id, { connectionParameters: {} });
    const previous = registry.load(TEST_UID).connections[id];
    mocks.localApi.authorize.mockRejectedValueOnce(Object.assign(new Error('Cancelled'), { code: 'user_cancelled' }));
    mocks.localApi.remove.mockClear();
    await expect(manager.connectViaOAuth(TEST_UID, id, { connectionParameters: {} })).rejects.toMatchObject({ code: 'user_cancelled' });
    expect(registry.load(TEST_UID).connections[id]).toEqual(previous);
    expect(mocks.localApi.remove).not.toHaveBeenCalled();
  });

  it.each(['E_TOOL_CALL_AUTH', 'E_TOOL_CALL_UPSTREAM', 'E_TOOL_CALL_NETWORK'])('updates the local API connection after structured error %s without replaying', async code => {
    const registry = await import('../../../../src/main/features/connectors/registry');
    const manager = await import('../../../../src/main/features/connectors/manager');
    mocks.mcp.listTools.mockResolvedValue([{ name: 'execute_read', description: 'Read', input_schema: {} }]);
    await manager.connectViaOAuth(TEST_UID, 'shopify-admin', { connectionParameters: {} });
    const result = { isError: true, _meta: { orkas: { errorCode: code } }, content: [{ type: 'text', text: 'Fixture failure' }] };
    mocks.mcp.callTool.mockResolvedValueOnce(result);
    await expect(manager.callTool(TEST_UID, 'shopify-admin', 'execute_read', { action: 'products.list' })).resolves.toBe(result);
    const current = registry.load(TEST_UID).connections['shopify-admin'];
    expect(current.status.kind).toBe(code === 'E_TOOL_CALL_AUTH' ? 'error' : 'degraded');
    expect(!!current.auth_error).toBe(code === 'E_TOOL_CALL_AUTH');
    expect(current.tools_cache).toHaveLength(1);
    expect(mocks.localApi.remove).not.toHaveBeenCalled();
    expect(mocks.mcp.callTool).toHaveBeenCalledOnce();
    if (code !== 'E_TOOL_CALL_AUTH') {
      mocks.mcp.callTool.mockResolvedValueOnce({ content: [{ type: 'text', text: 'Recovered' }] });
      await manager.callTool(TEST_UID, 'shopify-admin', 'execute_read', { action: 'products.list' });
      expect(registry.load(TEST_UID).connections['shopify-admin'].status.kind).toBe('connected');
    }
  });

  it.each(['storefront_request_failed', 'E_TOOL_CALL_CANCELLED'])(
    'preserves structured MCP reason %s without additional provider calls', async code => {
      const registry = await import('../../../../src/main/features/connectors/registry');
      const manager = await import('../../../../src/main/features/connectors/manager');
      await registry.upsert(TEST_UID, githubInstance());
      const wire = { isError: true, _meta: { orkas: { errorCode: code } }, content: [{ type: 'text', text: 'Check permissions; private-payload-canary' }] };
      mocks.mcp.callTool = vi.fn(async () => wire);
      await expect(manager.callTool(TEST_UID, 'github', 'github_search_repositories', { query: 'private-payload-canary' })).resolves.toBe(wire);
      expect(mocks.mcp.callTool).toHaveBeenCalledOnce();
    },
  );

  it('keeps a localized merchant setup failure actionable in its single authorization terminal', async () => {
    const manager = await import('../../../../src/main/features/connectors/manager');
    mocks.localApi.authorize = vi.fn(async () => { throw Object.assign(new Error('请检查应用权限 private-payload-canary'), { code: 'storefront_network_failed' }); });
    manager.beginOAuthConnect(TEST_UID, 'bigcommerce', { store_hash: 'fixture', access_token: 'private-token-canary' });
    await vi.waitFor(() => expect(mocks.events.broadcastOAuthConnectOutcome).toHaveBeenCalledOnce());
    expect(mocks.events.broadcastOAuthConnectOutcome).toHaveBeenCalledOnce();
    expect(mocks.mcp.callTool).not.toHaveBeenCalled();
  });

  it('counts one real request after reconnect recovery and reports MCP business failure without private data', async () => {
    const registry = await import('../../../../src/main/features/connectors/registry');
    const manager = await import('../../../../src/main/features/connectors/manager');
    await registry.upsert(TEST_UID, githubInstance());
    mocks.mcp.connect = vi.fn().mockRejectedValueOnce(new Error('fetch failed')).mockResolvedValue(undefined);
    const wireResult = { isError: true, content: [{ type: 'text', text: 'HTTP 429 private_customer_canary' }] };
    mocks.mcp.callTool = vi.fn(async () => wireResult);

    await expect(manager.callTool(TEST_UID, 'github', 'github_search_repositories', {
      query: 'private_customer_canary',
    })).resolves.toBe(wireResult);

    expect(mocks.mcp.connect).toHaveBeenCalledTimes(2);
    expect(mocks.mcp.callTool).toHaveBeenCalledOnce();
  });

  it('excludes a pre-dispatch cancellation from attempted platform calls and never invokes MCP', async () => {
    const registry = await import('../../../../src/main/features/connectors/registry');
    const manager = await import('../../../../src/main/features/connectors/manager');
    await registry.upsert(TEST_UID, githubInstance());
    const controller = new AbortController();
    controller.abort('private cancellation reason');
    await expect(manager.callTool(TEST_UID, 'github', 'github_search_repositories', {}, {
      signal: controller.signal,
    })).rejects.toMatchObject({ code: 'E_TOOL_CALL_CANCELLED' });
    expect(mocks.mcp.callTool).not.toHaveBeenCalled();
    expect(mocks.mcp.connect).not.toHaveBeenCalled();
  });

  it('keeps local API business arguments separate from legacy sandbox connection parameters', async () => {
    const registry = await import('../../../../src/main/features/connectors/registry');
    const manager = await import('../../../../src/main/features/connectors/manager');
    mocks.mcp.listTools = vi.fn(async () => [{ name: 'execute_read', description: '', input_schema: {} }]);
    const now = new Date().toISOString();
    await registry.upsert(TEST_UID, {
      id: 'shopee', display_name: 'Shopee', transport: { kind: 'stdio', command: 'node', args: [] },
      enabled_subtools: null, tools_cache: [{ name: 'execute_read', description: '', input_schema: {} }],
      tools_cached_at: Date.now(), status: { kind: 'connected', since: Date.now() },
      connection_parameters: { environment: 'sandbox', shop_id: 'private_shop_canary' },
      created_at: now, updated_at: now,
    });
    const wire = { content: [{ type: 'text', text: 'Local provider receipt' }] };
    mocks.mcp.callTool = vi.fn(async () => wire);
    await expect(manager.callTool(TEST_UID, 'shopee', 'execute_read', {})).resolves.toBe(wire);
    expect(mocks.mcp.callTool).toHaveBeenCalledExactlyOnceWith('execute_read', {});
  });

  it('requires reconnect for legacy Google Gmail and replaces it with an API-key Composio grant', async () => {
    await writeGoogleConnectorsConfig({ google: 'disabled', gmail: 'disabled' });
    const registry = await import('../../../../src/main/features/connectors/registry');
    const manager = await import('../../../../src/main/features/connectors/manager');
    await registry.upsert(TEST_UID, googleInstance('gmail', ['https://www.googleapis.com/auth/gmail.modify']));

    await manager.bootstrap(TEST_UID);
    expect(manager.getInstance(TEST_UID, 'gmail')?.status).toMatchObject({
      kind: 'error', message: 'connector_reconnect_required',
    });
    expect(mocks.mcp.connect).not.toHaveBeenCalled();
    expect(mocks.oauth.refreshIfStale).not.toHaveBeenCalled();
    expect(mocks.oauth.startOAuth).not.toHaveBeenCalled();

    mocks.oauth.startComposioConnect.mockResolvedValue({
      connection_id: 'gmail-connection', connection_token: 'a'.repeat(43), toolkit: 'gmail',
    });
    mocks.mcp.listTools.mockResolvedValue([
      { name: 'GMAIL_FETCH_EMAILS', description: 'Fetch email', input_schema: {} },
    ]);
    await expect(manager.connectViaOAuth(TEST_UID, 'gmail')).resolves.toMatchObject({
      id: 'gmail', status: { kind: 'connected' },
      transport: { env: {
        ORKAS_API_KEY: 'orkas-connector-key', COMPOSIO_CONNECTION_ID: 'gmail-connection',
        COMPOSIO_CONNECTION_TOKEN: 'a'.repeat(43),
      } },
    });
    expect(mocks.oauth.startOAuth).not.toHaveBeenCalled();
    expect(mocks.metering.preflightConnectorCredits).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'gmail', auth_mode: 'composio', requires_credits: true }), 'connect',
    );
    const saved = registry.load(TEST_UID).connections.gmail;
    expect(saved.oauth_grant).toBeUndefined();
    expect(saved.composio_grant?.connection_token).toBe('a'.repeat(43));
    expect(saved.transport.kind === 'stdio' && saved.transport.env?.GOOGLE_ACCESS_TOKEN).toBeUndefined();
  });

  it('connects a server-catalog Composio connector through the API-key adapter', async () => {
    await writeComposioCatalog();
    mocks.oauth.startComposioConnect.mockResolvedValue({
      connection_id: 'connection-1',
      connection_token: 'a'.repeat(43),
      toolkit: 'gmail',
      auth_config_id: 'ac_public_123',
      account_label: 'user@example.com',
    });
    mocks.mcp.listTools.mockResolvedValue([
      { name: 'GMAIL_FETCH_EMAILS', description: 'Fetch email', input_schema: {} },
    ]);
    const manager = await import('../../../../src/main/features/connectors/manager');

    await expect(manager.connectViaOAuth(TEST_UID, 'composio-mail')).resolves.toMatchObject({
      id: 'composio-mail',
      composio_grant: { connection_id: 'connection-1', toolkit: 'gmail' },
      status: { kind: 'connected' },
      transport: {
        kind: 'stdio',
        env: {
          ORKAS_API_KEY: 'orkas-connector-key',
          COMPOSIO_CONNECTION_ID: 'connection-1',
          COMPOSIO_CONNECTION_TOKEN: 'a'.repeat(43),
          COMPOSIO_CONNECTOR_ID: 'composio-mail',
        },
      },
    });
    expect(mocks.metering.preflightConnectorCredits).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'composio-mail', auth_mode: 'composio' }),
      'connect',
    );
    expect(mocks.oauth.startComposioConnect).toHaveBeenCalledOnce();
  });

  it('marks a legacy paid connection for reconnect without fetching a replacement credential', async () => {
    await writeComposioCatalog();
    const registry = await import('../../../../src/main/features/connectors/registry');
    const manager = await import('../../../../src/main/features/connectors/manager');
    const now = new Date().toISOString();
    await registry.upsert(TEST_UID, {
      id: 'composio-mail', display_name: 'Mail',
      transport: { kind: 'stdio', command: 'node', args: [] },
      composio_grant: { connection_id: 'legacy', toolkit: 'gmail', auth_config_id: 'ac_public_123' },
      enabled_subtools: null, tools_cache: [], tools_cached_at: Date.now(),
      status: { kind: 'connected', since: Date.now() }, created_at: now, updated_at: now,
    });
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    try {
      expect(manager.listInstances(TEST_UID)[0].status).toMatchObject({ kind: 'error', message: 'connector_reconnect_required' });
      await manager.bootstrap(TEST_UID);
      expect(mocks.mcp.connect).not.toHaveBeenCalled();
      expect(mocks.oauth.startComposioConnect).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
      await manager.removeInstance(TEST_UID, 'composio-mail');
      expect(fetchMock).not.toHaveBeenCalled();
    } finally { vi.unstubAllGlobals(); }
  });

  it('sends the connection credential on explicit remote disconnect', async () => {
    await writeComposioCatalog();
    mocks.oauth.startComposioConnect.mockResolvedValue({
      connection_id: 'connection-1', connection_token: 'a'.repeat(43), toolkit: 'gmail', auth_config_id: 'ac_public_123',
    });
    const manager = await import('../../../../src/main/features/connectors/manager');
    await manager.connectViaOAuth(TEST_UID, 'composio-mail');
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ code: 0, removed: true })));
    vi.stubGlobal('fetch', fetchMock);
    try {
      expect(await manager.removeInstance(TEST_UID, 'composio-mail')).toBe(true);
      expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('/composio/disconnect'), expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer orkas-connector-key', 'X-Orkas-Connection-Token': 'a'.repeat(43) }),
      }));
      expect(manager.listInstances(TEST_UID)).toEqual([]);
    } finally { vi.unstubAllGlobals(); }
  });

  it('does not start a connector or recover the credential remotely when local persistence fails', async () => {
    await writeComposioCatalog();
    mocks.oauth.startComposioConnect.mockResolvedValue({
      connection_id: 'connection-1', connection_token: 'a'.repeat(43), toolkit: 'gmail', auth_config_id: 'ac_public_123',
    });
    const registry = await import('../../../../src/main/features/connectors/registry');
    const manager = await import('../../../../src/main/features/connectors/manager');
    const save = vi.spyOn(registry, 'upsert').mockRejectedValueOnce(new Error('local write failed'));
    try {
      await expect(manager.connectViaOAuth(TEST_UID, 'composio-mail')).rejects.toThrow('local write failed');
      expect(mocks.mcp.connect).not.toHaveBeenCalled();
      expect(manager.listInstances(TEST_UID)).toEqual([]);
      expect(mocks.oauth.startComposioConnect).toHaveBeenCalledOnce();
    } finally { save.mockRestore(); }
  });

  it('keeps persisted server-bridge auth error rows visible for reconnect', async () => {
    const registry = await import('../../../../src/main/features/connectors/registry');
    const manager = await import('../../../../src/main/features/connectors/manager');
    const inst = bingWebmasterInstance(['webmaster.read']);
    (inst as any).status = { kind: 'error', message: 'fetch failed', at: Date.now() };

    await registry.upsert(TEST_UID, inst);

    const row = manager.listInstances(TEST_UID).find((item) => item.id === 'bing-webmaster');
    expect(row?.status).toMatchObject({ kind: 'error', message: 'fetch failed' });
    expect(registry.load(TEST_UID).connections['bing-webmaster']).toBeTruthy();
  });

  it('projects stale transport-unresolved rows as degraded on list, without mutating them', async () => {
    // Two invariants, both new. The row must surface as recoverable (`degraded`) so it stays
    // routable and the next use repairs it — but listing must NOT write. This used to rewrite the
    // row to `connected` and fire-and-forget persist that, so merely enumerating connectors (which
    // happens on every agent turn via resolveVisibleConnectors) laundered a real failure into a
    // green card that nothing had verified.
    const registry = await import('../../../../src/main/features/connectors/registry');
    const manager = await import('../../../../src/main/features/connectors/manager');
    const inst = sentryInstance();
    (inst as any).status = { kind: 'error', message: 'transport unresolved', at: Date.now() };

    await registry.upsert(TEST_UID, inst);

    const row = manager.listInstances(TEST_UID).find((item) => item.id === 'sentry');
    expect(row?.status.kind).toBe('degraded');
    expect((row?.status as any).retry_after).toBeUndefined();

    // The read is pure: disk still holds the original row, untouched.
    await new Promise((r) => setTimeout(r, 20));
    expect(registry.load(TEST_UID).connections.sentry.status).toMatchObject({
      kind: 'error',
      message: 'transport unresolved',
    });
  });

  it('ignores synced connectors unknown to this app version without mutating them', async () => {
    const registry = await import('../../../../src/main/features/connectors/registry');
    const manager = await import('../../../../src/main/features/connectors/manager');

    await registry.upsert(TEST_UID, futureCatalogInstance());

    expect(manager.listInstances(TEST_UID).map((item) => item.id)).not.toContain('future-dcr');
    expect(manager.getInstance(TEST_UID, 'future-dcr')).toBeNull();

    await manager.bootstrap(TEST_UID);

    expect(registry.load(TEST_UID).connections['future-dcr'].status).toMatchObject({
      kind: 'connected',
    });
    expect(mocks.mcp.connect).not.toHaveBeenCalled();
  });

  it('reuses a healthy persisted tool cache at bootstrap and connects only on first tool call', async () => {
    const registry = await import('../../../../src/main/features/connectors/registry');
    const manager = await import('../../../../src/main/features/connectors/manager');
    await registry.upsert(TEST_UID, githubInstance());

    await manager.bootstrap(TEST_UID);

    expect(mocks.mcp.connect).not.toHaveBeenCalled();
    expect(mocks.mcp.listTools).not.toHaveBeenCalled();
    expect(manager.listInstances(TEST_UID)[0]?.tools_cache).toEqual([
      expect.objectContaining({ name: 'github_search_repositories' }),
    ]);

    await manager.callTool(TEST_UID, 'github', 'github_search_repositories', { query: 'orkas' });

    expect(mocks.mcp.connect).toHaveBeenCalledTimes(1);
    expect(mocks.mcp.listTools).toHaveBeenCalledTimes(1);
    expect(mocks.mcp.callTool).toHaveBeenCalledWith(
      'github_search_repositories',
      { query: 'orkas' },
    );
  });

  it('revokes the previous account connection before the same connector id is used by another account', async () => {
    const secondUid = 'u-connectors-second';
    const registry = await import('../../../../src/main/features/connectors/registry');
    const manager = await import('../../../../src/main/features/connectors/manager');
    const users = await import('../../../../src/main/features/users');
    await registry.upsert(TEST_UID, customAccountInstance('account-a'));
    await registry.upsert(secondUid, customAccountInstance('account-b'));
    mocks.mcp.callTool = vi.fn(async function ownerResult(this: any) {
      return { owner: this.__transport.env.TEST_CONNECTOR_OWNER };
    });

    await expect(manager.callTool(TEST_UID, 'custom-shared', 'read_owner', {}))
      .resolves.toEqual({ owner: 'account-a' });

    users.activateUser(secondUid);
    await vi.waitFor(() => expect(mocks.mcp.close).toHaveBeenCalledTimes(1));

    await expect(manager.callTool(secondUid, 'custom-shared', 'read_owner', {}))
      .resolves.toEqual({ owner: 'account-b' });
    expect(mocks.mcp.connect).toHaveBeenCalledTimes(2);
  });

  it('discards a previous account connection that finishes after the account switch', async () => {
    const secondUid = 'u-connectors-race';
    const registry = await import('../../../../src/main/features/connectors/registry');
    const users = await import('../../../../src/main/features/users');
    await registry.upsert(TEST_UID, customAccountInstance('account-a'));
    await registry.upsert(secondUid, customAccountInstance('account-b'));
    // Registry writes can initialize the CJS IPC graph. Load the Vitest manager
    // after that setup so the account switch runs the hook for the call under test.
    const manager = await import('../../../../src/main/features/connectors/manager');
    let releaseFirstConnect!: () => void;
    const firstConnect = new Promise<void>((resolve) => { releaseFirstConnect = resolve; });
    mocks.mcp.connect = vi.fn(async function connectByOwner(this: any) {
      if (this.__transport.env.TEST_CONNECTOR_OWNER === 'account-a') {
        await firstConnect;
      }
    });
    mocks.mcp.callTool = vi.fn(async function ownerResult(this: any) {
      return { owner: this.__transport.env.TEST_CONNECTOR_OWNER };
    });

    const staleCall = manager.callTool(TEST_UID, 'custom-shared', 'read_owner', {});
    await vi.waitFor(() => expect(mocks.mcp.connect).toHaveBeenCalledTimes(1));
    expect(mocks.mcp.callTool).not.toHaveBeenCalled();
    expect(users.getActiveUserId()).toBe(TEST_UID);
    users.activateUser(secondUid);
    releaseFirstConnect();

    await expect(staleCall).rejects.toMatchObject({
      code: 'E_CONNECTOR_ACCOUNT_CHANGED',
    });
    await expect(manager.callTool(secondUid, 'custom-shared', 'read_owner', {}))
      .resolves.toEqual({ owner: 'account-b' });
    expect(mocks.mcp.callTool).toHaveBeenCalledTimes(1);
  });



  it('does not disconnect the next account after waiting for the old local connection to close', async () => {
    const registry = await import('../../../../src/main/features/connectors/registry');
    const manager = await import('../../../../src/main/features/connectors/manager');
    const users = await import('../../../../src/main/features/users');
    await registry.upsert(TEST_UID, ({
      id: 'gmail', origin: 'catalog', enabled: true, transport: { kind: 'streamable-http', url: 'https://orkas.ai/api/connectors/composio/mcp' },
      composio_grant: { connection_id: 'gmail-connection', connection_token: 'a'.repeat(43), toolkit: 'gmail' },
      tools_cache: [], status: { kind: 'connected', since: Date.now() }, created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
    } as any));
    mocks.mcp.listTools = vi.fn(async () => [{ name: 'GMAIL_FETCH_EMAILS', description: '', input_schema: {} }]);
    await manager.bootstrap(TEST_UID);
    let releaseClose!: () => void;
    mocks.mcp.close = vi.fn(() => new Promise<void>((resolve) => { releaseClose = resolve; }));
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{"code":0}', { status: 200 }));
    try {
      const removal = manager.removeInstance(TEST_UID, 'gmail');
      await vi.waitFor(() => expect(mocks.mcp.close).toHaveBeenCalledOnce());
      const finishRemovalClose = releaseClose;
      users.activateUser('u-connectors-disconnect-second');
      releaseClose();
      finishRemovalClose();

      await expect(removal).rejects.toMatchObject({ code: 'E_CONNECTOR_ACCOUNT_CHANGED' });
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(registry.load(TEST_UID).connections.gmail).toBeTruthy();
    } finally {
      releaseClose?.();
      fetchSpy.mockRestore();
    }
  });

  it('does not dispatch old-account tools after a delayed credits preflight', async () => {
    const registry = await import('../../../../src/main/features/connectors/registry');
    const manager = await import('../../../../src/main/features/connectors/manager');
    const users = await import('../../../../src/main/features/users');
    await registry.upsert(TEST_UID, githubInstance());
    let releasePreflight!: () => void;
    mocks.metering.preflightConnectorCredits.mockImplementationOnce(
      () => new Promise((resolve) => { releasePreflight = () => resolve(null); }),
    );
    const pending = manager.callTool(TEST_UID, 'github', 'github_search_repositories', {});
    await vi.waitFor(() => expect(releasePreflight).toBeTypeOf('function'));
    users.activateUser('u-connectors-preflight-second');
    releasePreflight();

    await expect(pending).rejects.toMatchObject({ code: 'E_CONNECTOR_ACCOUNT_CHANGED' });
    expect(mocks.mcp.connect).not.toHaveBeenCalled();
    expect(mocks.mcp.callTool).not.toHaveBeenCalled();
  });

  it.each(['feishu', 'shopify-admin'])(
    'does not publish a late %s authorization after the account switch',
    async (id) => {
      const registry = await import('../../../../src/main/features/connectors/registry');
      const manager = await import('../../../../src/main/features/connectors/manager');
      const users = await import('../../../../src/main/features/users');
      let releaseAuthorization!: () => void;
      const authorization = new Promise<void>((resolve) => { releaseAuthorization = resolve; });
      const authorize = vi.fn(async () => {
        await authorization;
        return { shop_domain: 'merchant.myshopify.com' };
      });
      if (id === 'feishu') mocks.localCli.authorize = authorize;
      else mocks.localApi.authorize = authorize;
      const pending = manager.connectViaOAuth(TEST_UID, id);
      await vi.waitFor(() => expect(authorize).toHaveBeenCalledOnce());
      users.activateUser('u-connectors-authorization-second');
      releaseAuthorization();

      await expect(pending).rejects.toMatchObject({ code: 'E_CONNECTOR_ACCOUNT_CHANGED' });
      expect(registry.load(TEST_UID).connections[id]).toBeUndefined();
      expect(mocks.mcp.connect).not.toHaveBeenCalled();
      expect(mocks.localApi.remove).not.toHaveBeenCalled();
    },
  );

  it.each(['bootstrap', 'verifyUsableConnectors'] as const)(
    'stops queued %s work when the account changes during the first batch',
    async (operation) => {
      const registry = await import('../../../../src/main/features/connectors/registry');
      const manager = await import('../../../../src/main/features/connectors/manager');
      const users = await import('../../../../src/main/features/users');
      for (let i = 0; i < 4; i++) {
        await registry.upsert(TEST_UID, {
          ...customAccountInstance('account-a'),
          id: `custom-batch-${i}`,
          status: operation === 'bootstrap' ? { kind: 'connecting' } : { kind: 'connected', since: 1 },
        });
      }
      let releaseConnections!: () => void;
      const gate = new Promise<void>((resolve) => { releaseConnections = resolve; });
      mocks.mcp.connect = vi.fn(() => gate);
      const pending = manager[operation](TEST_UID);
      await vi.waitFor(() => expect(mocks.mcp.connect).toHaveBeenCalledTimes(3));
      users.activateUser('u-connectors-batch-second');
      releaseConnections();

      await expect(pending).rejects.toMatchObject({ code: 'E_CONNECTOR_ACCOUNT_CHANGED' });
      expect(mocks.mcp.connect).toHaveBeenCalledTimes(3);
      expect(mocks.mcp.listTools).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(mocks.mcp.close).toHaveBeenCalledTimes(3));
    },
  );

  it('persists an already-issued rotated grant to its original account without starting a stale transport', async () => {
    const registry = await import('../../../../src/main/features/connectors/registry');
    const manager = await import('../../../../src/main/features/connectors/manager');
    const users = await import('../../../../src/main/features/users');
    const original = githubInstance();
    original.oauth_grant.expires_at = Date.now() - 1;
    await registry.upsert(TEST_UID, original);
    let releaseRefresh!: () => void;
    const refresh = new Promise<void>((resolve) => { releaseRefresh = resolve; });
    mocks.oauth.refreshIfStale = vi.fn(async () => {
      await refresh;
      return { ...original.oauth_grant, access_token: 'rotated-access-fixture', refresh_token: 'rotated-refresh-fixture' };
    });
    const pending = manager.callTool(TEST_UID, 'github', 'github_search_repositories', {});
    await vi.waitFor(() => expect(mocks.oauth.refreshIfStale).toHaveBeenCalledOnce());
    users.activateUser('u-connectors-refresh-second');
    releaseRefresh();

    await expect(pending).rejects.toMatchObject({ code: 'E_CONNECTOR_ACCOUNT_CHANGED' });
    expect(registry.load(TEST_UID).connections.github.oauth_grant?.refresh_token).toBe('rotated-refresh-fixture');
    expect(registry.load('u-connectors-refresh-second').connections.github).toBeUndefined();
    expect(mocks.mcp.connect).not.toHaveBeenCalled();
    expect(mocks.mcp.callTool).not.toHaveBeenCalled();
  });

  it('closes every connection created by overlapping panel verification and a tool call', async () => {
    const registry = await import('../../../../src/main/features/connectors/registry');
    const manager = await import('../../../../src/main/features/connectors/manager');
    await registry.upsert(TEST_UID, {
      ...customAccountInstance('account-a'),
      status: { kind: 'connected', since: 1 },
    });
    let releaseConnect!: () => void;
    const gate = new Promise<void>((resolve) => { releaseConnect = resolve; });
    mocks.mcp.connect = vi.fn(() => gate);
    const verifying = manager.verifyUsableConnectors(TEST_UID);
    await vi.waitFor(() => expect(mocks.mcp.connect).toHaveBeenCalledOnce());
    const calling = manager.callTool(TEST_UID, 'custom-shared', 'read_owner', {});
    await new Promise((resolve) => setTimeout(resolve, 20));
    releaseConnect();
    await Promise.all([verifying, calling]);
    await manager.shutdownAll();

    const opened = new Set(mocks.mcp.connect.mock.contexts);
    const closed = new Set(mocks.mcp.close.mock.contexts);
    expect(closed).toEqual(opened);
    expect(mocks.mcp.callTool).toHaveBeenCalledOnce();
  });

  it.each(['refreshTools', 'removeInstance'] as const)(
    'settles pending discovery before %s replaces or removes its connection',
    async (operation) => {
      const registry = await import('../../../../src/main/features/connectors/registry');
      const manager = await import('../../../../src/main/features/connectors/manager');
      await registry.upsert(TEST_UID, {
        ...customAccountInstance('account-a'), status: { kind: 'connected', since: 1 },
      });
      let releaseTools!: () => void;
      const gate = new Promise<void>((resolve) => { releaseTools = resolve; });
      mocks.mcp.listTools.mockImplementationOnce(async () => {
        await gate;
        return [{ name: 'read_owner', description: '', input_schema: {} }];
      });
      mocks.mcp.close = vi.fn(async function close(this: any) { this.__closed = true; });
      mocks.mcp.callTool = vi.fn(async function call(this: any) {
        if (this.__closed) throw new Error('fixture connection was closed');
        return { ok: true };
      });
      const verifying = manager.verifyUsableConnectors(TEST_UID);
      await vi.waitFor(() => expect(mocks.mcp.listTools).toHaveBeenCalledOnce());
      const changing = manager[operation](TEST_UID, 'custom-shared');
      releaseTools();
      await Promise.all([verifying, changing]);
      if (operation === 'refreshTools') {
        await expect(manager.callTool(TEST_UID, 'custom-shared', 'read_owner', {})).resolves.toEqual({ ok: true });
      } else {
        expect(manager.getInstance(TEST_UID, 'custom-shared')).toBeNull();
        expect(new Set(mocks.mcp.close.mock.contexts)).toEqual(new Set(mocks.mcp.connect.mock.contexts));
      }
      await manager.shutdownAll();
      expect(new Set(mocks.mcp.close.mock.contexts)).toEqual(new Set(mocks.mcp.connect.mock.contexts));
    },
  );

  it('cancels a tool waiter without waiting for or disrupting shared panel discovery', async () => {
    const registry = await import('../../../../src/main/features/connectors/registry');
    const manager = await import('../../../../src/main/features/connectors/manager');
    await registry.upsert(TEST_UID, {
      ...customAccountInstance('account-a'), status: { kind: 'connected', since: 1 },
    });
    let releaseConnect!: () => void;
    const gate = new Promise<void>((resolve) => { releaseConnect = resolve; });
    mocks.mcp.connect = vi.fn(() => gate);
    const verifying = manager.verifyUsableConnectors(TEST_UID);
    await vi.waitFor(() => expect(mocks.mcp.connect).toHaveBeenCalledOnce());
    const controller = new AbortController();
    const calling = manager.callTool(TEST_UID, 'custom-shared', 'read_owner', {}, { signal: controller.signal });
    controller.abort();
    try {
      await expect(calling).rejects.toMatchObject({ code: 'E_TOOL_CALL_CANCELLED' });
      expect(mocks.mcp.callTool).not.toHaveBeenCalled();
      expect(mocks.mcp.connect).toHaveBeenCalledOnce();
    } finally {
      releaseConnect();
      await verifying;
      await manager.shutdownAll();
    }
  });

  it.each(['invoke', 'close'])('keeps the new grant when an old local API auth response finishes during %s', async phase => {
    const registry = await import('../../../../src/main/features/connectors/registry');
    const manager = await import('../../../../src/main/features/connectors/manager');
    const id = 'shopify-admin';
    mocks.mcp.listTools.mockResolvedValue([{ name: 'execute_read', description: 'Read', input_schema: {} }]);
    const connect = () => manager.connectViaOAuth(TEST_UID, id, { connectionParameters: {} });
    const invoke = () => manager.callTool(TEST_UID, id, 'execute_read', { action: 'products.list' });
    const result = { isError: true, _meta: { orkas: { errorCode: 'E_TOOL_CALL_AUTH' } }, content: [] };
    await connect();
    const { callTool: tool, close } = mocks.mcp;
    let entered!: () => void;
    let release!: () => void;
    const waiting = new Promise<void>(resolve => { entered = resolve; });
    const resume = new Promise<void>(resolve => { release = resolve; });
    const pause = () => { entered(); return resume; };
    tool.mockImplementationOnce(async () => {
      if (phase === 'invoke') await pause();
      return result;
    });
    if (phase === 'close') close.mockImplementationOnce(pause);
    const failed = expect(invoke()).resolves.toBe(result);
    try {
      await waiting;
      await connect();
      release();
      await failed;
      const current = registry.load(TEST_UID).connections[id];
      expect(current.auth_error).toBeUndefined();
      expect(current.status.kind).toBe('connected');
      await invoke();
      expect(tool).toHaveBeenCalledTimes(2);
    } finally {
      release();
      await manager.shutdownAll();
    }
  });

  it.each(['invoke', 'close'])('keeps the recovered connection when an old failure finishes during %s', async phase => {
    const registry = await import('../../../../src/main/features/connectors/registry');
    const manager = await import('../../../../src/main/features/connectors/manager');
    await registry.upsert(TEST_UID, githubInstance());
    const refresh = () => manager.refreshTools(TEST_UID, 'github');
    const invoke = () => manager.callTool(TEST_UID, 'github', 'github_search_repositories', {});
    const status = async () => registry.load(TEST_UID).connections.github.status;
    await refresh();
    const { callTool: tool, close } = mocks.mcp;
    let entered!: () => void;
    let release!: () => void;
    const waiting = new Promise<void>(resolve => { entered = resolve; });
    const resume = new Promise<void>(resolve => { release = resolve; });
    const pause = () => { entered(); return resume; };
    tool.mockImplementationOnce(async () => {
      if (phase === 'invoke') await pause();
      throw new Error('connection reset');
    });
    if (phase === 'close') close.mockImplementationOnce(pause);
    const failed = expect(invoke()).rejects.toThrow('connection reset');
    try {
      await waiting;
      await refresh();
      expect(await status()).toMatchObject({ kind: 'connected' });
      release();
      await failed;
      expect(await status()).toMatchObject({ kind: 'connected' });
      await invoke();
      expect(tool).toHaveBeenCalledTimes(2);
    } finally {
      release();
      await manager.shutdownAll();
    }
  });

  it('invalidates and degrades a live connection after a tool-call timeout', async () => {
    const registry = await import('../../../../src/main/features/connectors/registry');
    const manager = await import('../../../../src/main/features/connectors/manager');
    await registry.upsert(TEST_UID, githubInstance());
    await manager.bootstrap(TEST_UID);
    mocks.mcp.callTool = vi.fn(async () => { throw new Error('Request timed out'); });

    await expect(
      manager.callTool(TEST_UID, 'github', 'github_search_repositories', { query: 'slow' }),
    ).rejects.toThrow(/timed out/i);

    expect(mocks.mcp.close).toHaveBeenCalledTimes(1);
    expect(registry.load(TEST_UID).connections.github.status).toMatchObject({
      kind: 'degraded',
      failures: 1,
    });
    await expect(
      manager.callTool(TEST_UID, 'github', 'github_search_repositories', { query: 'again' }),
    ).rejects.toThrow(/not retrying/i);
    expect(mocks.mcp.callTool).toHaveBeenCalledTimes(1);
  });

  it('closes an in-flight connector on task cancellation without opening the failure circuit', async () => {
    const registry = await import('../../../../src/main/features/connectors/registry');
    const manager = await import('../../../../src/main/features/connectors/manager');
    await registry.upsert(TEST_UID, githubInstance());
    await manager.bootstrap(TEST_UID);
    mocks.mcp.callTool = vi.fn((_name: string, _args: unknown, opts: { signal?: AbortSignal }) => (
      new Promise((_resolve, reject) => {
        opts.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
      })
    ));
    const controller = new AbortController();
    const pending = manager.callTool(
      TEST_UID,
      'github',
      'github_search_repositories',
      { query: 'cancel' },
      { signal: controller.signal },
    );
    await vi.waitFor(() => expect(mocks.mcp.callTool).toHaveBeenCalledTimes(1));
    controller.abort('user stopped task');

    await expect(pending).rejects.toMatchObject({ name: 'AbortError', code: 'E_TOOL_CALL_CANCELLED' });
    expect(mocks.mcp.close).toHaveBeenCalledTimes(1);
    expect(registry.load(TEST_UID).connections.github.status).toMatchObject({ kind: 'connected' });
  });

  it('dispatches an explicit GitHub search only after refreshing authorization', async () => {
    const registry = await import('../../../../src/main/features/connectors/registry');
    const manager = await import('../../../../src/main/features/connectors/manager');
    const inst = githubInstance();
    await registry.upsert(TEST_UID, inst);
    await manager.callTool(TEST_UID, 'github', 'search_pull_requests', { query: 'is:open' });
    mocks.mcp.callTool.mockClear();
    mocks.oauth.refreshIfStale.mockClear();
    await registry.update(TEST_UID, 'github', current => ({
      ...current,
      oauth_grant: { ...inst.oauth_grant, expires_at: Date.now() - 1 },
    }));
    let finishRefresh!: () => void;
    const refresh = new Promise<void>(resolve => { finishRefresh = resolve; });
    mocks.oauth.refreshIfStale.mockImplementation(async () => {
      await refresh;
      return githubGrant();
    });
    mocks.mcp.callTool.mockResolvedValue({ structuredContent: { items: [] } });
    const signal = new AbortController().signal;
    const pending = manager.callTool(TEST_UID, 'github', 'search_pull_requests', { query: 'is:open' },
      { signal });
    try {
      await vi.waitFor(() => expect(mocks.oauth.refreshIfStale).toHaveBeenCalledOnce());
      expect(mocks.mcp.close).toHaveBeenCalledOnce();
      expect(mocks.mcp.callTool).not.toHaveBeenCalled();
    } finally {
      finishRefresh();
      await pending;
    }
    expect(mocks.mcp.callTool).toHaveBeenCalledExactlyOnceWith('search_pull_requests', { query: 'is:open' },
      { signal });
  });

  it.each(['connection deadline', 'run cancellation'] as const)(
    'never sends the GitHub search after %s while awaiting a shared refresh', async stop => {
      const registry = await import('../../../../src/main/features/connectors/registry');
      const manager = await import('../../../../src/main/features/connectors/manager');
      const inst = githubInstance();
      inst.oauth_grant.expires_at = Date.now() - 1;
      await registry.upsert(TEST_UID, inst);
      let finishRefresh!: () => void;
      const refresh = new Promise<void>(resolve => { finishRefresh = resolve; });
      mocks.oauth.refreshIfStale.mockImplementation(async () => {
        await refresh;
        return githubGrant();
      });
      const connection = new AbortController();
      const run = new AbortController();
      const args = { query: 'is:open' };
      const pending = manager.callTool(TEST_UID, 'github', 'search_pull_requests', args,
        { signal: AbortSignal.any([run.signal, connection.signal]) }).catch(error => error);
      try {
        await vi.waitFor(() => expect(mocks.oauth.refreshIfStale).toHaveBeenCalledOnce());
        if (stop === 'connection deadline') connection.abort(new DOMException('Fixture timeout', 'TimeoutError'));
        else run.abort();
        expect(await pending).toMatchObject({ name: 'AbortError', code: 'E_TOOL_CALL_CANCELLED' });
        expect(mocks.mcp.callTool).not.toHaveBeenCalled();
      } finally {
        finishRefresh();
        await pending;
        await vi.waitFor(() => expect(mocks.mcp.listTools).toHaveBeenCalledOnce());
      }
      await manager.callTool(TEST_UID, 'github', 'search_pull_requests', args);
      expect(mocks.oauth.refreshIfStale).toHaveBeenCalledOnce();
      expect(mocks.mcp.callTool).toHaveBeenCalledExactlyOnceWith('search_pull_requests', args);
    });

  it('returns a transient GitHub timeout without replaying or dropping the grant', async () => {
    const registry = await import('../../../../src/main/features/connectors/registry');
    const manager = await import('../../../../src/main/features/connectors/manager');
    const inst = githubInstance();
    await registry.upsert(TEST_UID, inst);
    mocks.mcp.callTool.mockRejectedValue(new McpError(ErrorCode.RequestTimeout, 'Request timed out'));

    await expect(manager.callTool(TEST_UID, 'github', 'search_pull_requests', { query: 'is:open' }))
      .rejects.toMatchObject({ code: ErrorCode.RequestTimeout });
    expect(mocks.mcp.callTool).toHaveBeenCalledOnce();
    const connection = registry.load(TEST_UID).connections.github;
    expect(connection.status).toMatchObject({ kind: 'degraded' });
    expect(connection.oauth_grant).toEqual(inst.oauth_grant);
  });

  it('reports the real reason when an on-demand connect fails transiently, not "connector unavailable"', async () => {
    // Regression: the exact production failure. The Server's session store went away, so
    // `/connectors/oauth/refresh` answered 503 系统繁忙 for every connector. The refresh error was
    // classified transient (correctly — 5xx is not an auth failure), the row was therefore NOT
    // marked `status:error`, and `callTool` keyed its message off `kind === 'error'` alone — so it
    // threw a bare `connector unavailable`, dropping the one string that explained everything. The
    // agent surfaced that to the user, who had no way to tell a backend outage from a dead grant.
    mocks.oauth.refreshIfStale = vi.fn(async () => {
      throw new Error('refresh HTTP 503: {"code":1,"msg":"系统繁忙，请稍后重试"}');
    });

    const registry = await import('../../../../src/main/features/connectors/registry');
    const manager = await import('../../../../src/main/features/connectors/manager');

    const inst = bingWebmasterInstance(['webmaster.read']);
    inst.oauth_grant.expires_at = Date.now() - 1; // stale → forces the refresh, which 503s
    await registry.upsert(TEST_UID, inst);

    await expect(
      manager.callTool(TEST_UID, 'bing-webmaster', 'list_sites', {}),
    ).rejects.toThrow(/503.*系统繁忙/);
    // …and it names which connector failed, so a multi-connector agent turn is attributable.
    await expect(
      manager.callTool(TEST_UID, 'bing-webmaster', 'list_sites', {}),
    ).rejects.toThrow(/bing-webmaster/);
  });

  it('opens a circuit breaker after repeated transient failures instead of retrying every call', async () => {
    // Each connect attempt is bounded on its own (3 tries in postConnectorBridgeJson), but nothing
    // bounded them ACROSS calls: a degraded connector stays routed to the model, so every tool call
    // re-ran the full refresh — 3 requests each, forever, against a backend already known to be
    // down. An agent turn could fire dozens. This pins the ceiling.
    const refresh = vi.fn(async () => {
      throw new Error('refresh HTTP 503: {"code":1,"msg":"系统繁忙，请稍后重试"}');
    });
    mocks.oauth.refreshIfStale = refresh;

    const registry = await import('../../../../src/main/features/connectors/registry');
    const manager = await import('../../../../src/main/features/connectors/manager');

    const inst = bingWebmasterInstance(['webmaster.read']);
    inst.oauth_grant.expires_at = Date.now() - 1;
    await registry.upsert(TEST_UID, inst);

    // First call: pays the refresh, fails, opens the circuit.
    await expect(manager.callTool(TEST_UID, 'bing-webmaster', 'list_sites', {})).rejects.toThrow(/503/);
    expect(refresh).toHaveBeenCalledTimes(1);
    const opened = registry.load(TEST_UID).connections['bing-webmaster'].status as any;
    expect(opened.failures).toBe(1);
    expect(opened.retry_after).toBeGreaterThan(Date.now());

    // Every subsequent call inside the cooldown must touch NO network at all…
    for (let i = 0; i < 5; i += 1) {
      await expect(manager.callTool(TEST_UID, 'bing-webmaster', 'list_sites', {})).rejects.toThrow(/not retrying/);
    }
    expect(refresh).toHaveBeenCalledTimes(1);  // ← still 1: the ceiling held across 5 more calls

    // …while still telling the caller the real reason, not just "wait".
    await expect(manager.callTool(TEST_UID, 'bing-webmaster', 'list_sites', {})).rejects.toThrow(/503.*系统繁忙/);
  });

  it('backs off further on each consecutive failure and resets the breaker on success', async () => {
    const registry = await import('../../../../src/main/features/connectors/registry');
    const manager = await import('../../../../src/main/features/connectors/manager');

    mocks.oauth.refreshIfStale = vi.fn(async () => {
      throw new Error('refresh HTTP 503: {"code":1,"msg":"系统繁忙"}');
    });

    const inst = bingWebmasterInstance(['webmaster.read']);
    inst.oauth_grant.expires_at = Date.now() - 1;
    await registry.upsert(TEST_UID, inst);

    // refreshTools is the user pressing 重试 — it deliberately ignores the cooldown, so it is also
    // the lever this test uses to drive consecutive failures.
    await manager.refreshTools(TEST_UID, 'bing-webmaster').catch(() => {});
    const first = registry.load(TEST_UID).connections['bing-webmaster'].status as any;
    await manager.refreshTools(TEST_UID, 'bing-webmaster').catch(() => {});
    const second = registry.load(TEST_UID).connections['bing-webmaster'].status as any;

    expect(first.failures).toBe(1);
    expect(second.failures).toBe(2);
    // Ladder grows (30s → 1m). Jitter is ±20%, so compare windows rather than exact values.
    expect(second.retry_after - Date.now()).toBeGreaterThan(first.retry_after - Date.now());

    // A success clears the breaker entirely — no lingering failure count.
    mocks.oauth.refreshIfStale = vi.fn(async (_uid: string, _entry: unknown, grant: unknown) => ({
      ...(grant as object),
      access_token: 'fresh',
      expires_at: Date.now() + 60 * 60 * 1000,
    }));
    await manager.refreshTools(TEST_UID, 'bing-webmaster');
    const healed = registry.load(TEST_UID).connections['bing-webmaster'].status as any;
    expect(healed.kind).toBe('connected');
    expect(healed.failures).toBeUndefined();
    expect(healed.retry_after).toBeUndefined();
  });

  it('skips bootstrap connects for connectors still in cooldown, so a restart cannot re-stampede', async () => {
    // The cooldown is persisted rather than in-memory precisely for this: quitting and reopening
    // the app during an outage used to start the retry storm over from zero on every launch.
    const registry = await import('../../../../src/main/features/connectors/registry');
    const manager = await import('../../../../src/main/features/connectors/manager');

    const inst = githubInstance();
    (inst as any).status = {
      kind: 'degraded',
      message: 'refresh HTTP 503: {"code":1,"msg":"系统繁忙"}',
      at: Date.now(),
      failures: 4,
      retry_after: Date.now() + 10 * 60 * 1000,
    };
    await registry.upsert(TEST_UID, inst);

    await manager.bootstrap(TEST_UID);

    expect(mocks.mcp.connect).not.toHaveBeenCalled();
    // Panel entry must not be an end-run around the ceiling either.
    expect(await manager.verifyUsableConnectors(TEST_UID, 'test')).toBe(0);
    expect(mocks.mcp.connect).not.toHaveBeenCalled();
  });

  it('verifies only connectors whose last successful connect aged out, and skips the rest', async () => {
    // Cost guard for `verifyUsableConnectors`: the Connectors panel calls this on entry, and each
    // verification is an OAuth refresh + process spawn + list_tools. (Verification stops before any tool invocation.) A recently-verified row must still cost nothing, or opening the panel would stampede every
    // connector — and hammer a backend that is already failing.
    const registry = await import('../../../../src/main/features/connectors/registry');
    const manager = await import('../../../../src/main/features/connectors/manager');

    const fresh = githubInstance();
    (fresh as any).status = { kind: 'connected', since: Date.now() };  // verified just now
    await registry.upsert(TEST_UID, fresh);

    expect(await manager.verifyUsableConnectors(TEST_UID, 'test')).toBe(0);
    expect(mocks.mcp.connect).not.toHaveBeenCalled();

    // Same row, but last verified 6h ago → now due.
    const stale = githubInstance();
    (stale as any).status = { kind: 'connected', since: Date.now() - 6 * 60 * 60 * 1000 };
    await registry.upsert(TEST_UID, stale);

    expect(await manager.verifyUsableConnectors(TEST_UID, 'test')).toBe(1);
    expect(mocks.mcp.connect).toHaveBeenCalledTimes(1);
  });

  it('coalesces concurrent first tool calls onto one on-demand connection', async () => {
    const registry = await import('../../../../src/main/features/connectors/registry');
    const manager = await import('../../../../src/main/features/connectors/manager');
    await registry.upsert(TEST_UID, githubInstance());
    await manager.bootstrap(TEST_UID);
    let releaseConnect!: () => void;
    mocks.mcp.connect = vi.fn(() => new Promise<void>((resolve) => { releaseConnect = resolve; }));

    const first = manager.callTool(TEST_UID, 'github', 'github_search_repositories', { query: 'one' });
    const second = manager.callTool(TEST_UID, 'github', 'github_search_repositories', { query: 'two' });
    await vi.waitFor(() => expect(mocks.mcp.connect).toHaveBeenCalledTimes(1));
    releaseConnect();
    await Promise.all([first, second]);

    expect(mocks.mcp.connect).toHaveBeenCalledTimes(1);
    expect(mocks.mcp.listTools).toHaveBeenCalledTimes(1);
    expect(mocks.mcp.callTool).toHaveBeenCalledTimes(2);
  });

  it('still repairs an unfinished connector row even when it has cached tools', async () => {
    const registry = await import('../../../../src/main/features/connectors/registry');
    const manager = await import('../../../../src/main/features/connectors/manager');
    const inst = sentryInstance();
    inst.status = { kind: 'connecting' };
    await registry.upsert(TEST_UID, inst);

    await manager.bootstrap(TEST_UID);

    expect(mocks.mcp.connect).toHaveBeenCalledTimes(1);
    expect(mocks.mcp.listTools).toHaveBeenCalledTimes(1);
    expect(registry.load(TEST_UID).connections.sentry.status).toMatchObject({ kind: 'connected' });
  });

  it('caps bootstrap connection concurrency and batches final status persistence', async () => {
    const registry = await import('../../../../src/main/features/connectors/registry');
    for (let i = 0; i < 7; i++) {
      const now = new Date().toISOString();
      await registry.upsert(TEST_UID, {
        id: `custom-startup-${i}`,
        display_name: `Custom startup ${i}`,
        origin: 'custom',
        transport: { kind: 'stdio', command: 'node', args: ['server.js'] },
        enabled_subtools: null,
        tools_cache: [],
        tools_cached_at: 0,
        status: { kind: 'connecting' },
        created_at: now,
        updated_at: now,
      });
    }
    let active = 0;
    let maxActive = 0;
    mocks.mcp.connect = vi.fn(async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise<void>((resolve) => setImmediate(resolve));
      active--;
    });
    const updateManySpy = vi.spyOn(registry, 'updateMany');
    const manager = await import('../../../../src/main/features/connectors/manager');

    await manager.bootstrap(TEST_UID);

    expect(maxActive).toBeGreaterThan(1);
    expect(maxActive).toBeLessThanOrEqual(3);
    expect(updateManySpy).toHaveBeenCalledTimes(1);
    expect((updateManySpy.mock.calls[0][1] as Map<string, unknown>).size).toBe(7);
    expect(Object.values(registry.load(TEST_UID).connections).every(
      (inst) => inst.status.kind === 'connected' && inst.tools_cache.length === 1,
    )).toBe(true);
  });

  it('clears the previous connector row when reauthorization returns missing required scopes', async () => {
    mocks.oauth.startOAuth = vi.fn(async () => {
      const err = new Error('missing_required_scopes') as Error & { code?: string };
      err.code = 'missing_required_scopes';
      throw err;
    });

    const registry = await import('../../../../src/main/features/connectors/registry');
    const manager = await import('../../../../src/main/features/connectors/manager');

    await registry.upsert(TEST_UID, bingWebmasterInstance(['webmaster.read']));

    await expect(manager.connectViaOAuth(TEST_UID, 'bing-webmaster')).rejects.toMatchObject({
      message: 'missing_required_scopes',
      code: 'missing_required_scopes',
    });
    expect(registry.load(TEST_UID).connections['bing-webmaster']).toBeUndefined();
  });

  it('keeps the previous connector row connected when server-bridge reauthorization hits a transient fetch failure', async () => {
    mocks.oauth.startOAuth = vi.fn(async () => {
      throw new Error('fetch failed');
    });

    const registry = await import('../../../../src/main/features/connectors/registry');
    const manager = await import('../../../../src/main/features/connectors/manager');

    await registry.upsert(TEST_UID, bingWebmasterInstance(['webmaster.read']));

    await expect(manager.connectViaOAuth(TEST_UID, 'bing-webmaster')).rejects.toThrow(/fetch failed/);
    expect(registry.load(TEST_UID).connections['bing-webmaster'].status).toMatchObject({ kind: 'connected' });
  });

  it('degrades (not errors, not "connected") an established connector when the refresh bridge replies 5xx', async () => {
    mocks.oauth.refreshIfStale = vi.fn(async () => {
      throw new Error('refresh HTTP 503: {"code":1,"msg":"系统繁忙，请稍后重试"}');
    });

    const registry = await import('../../../../src/main/features/connectors/registry');
    const manager = await import('../../../../src/main/features/connectors/manager');

    const inst = bingWebmasterInstance(['webmaster.read']);
    inst.oauth_grant.expires_at = Date.now() - 1;
    await registry.upsert(TEST_UID, inst);

    await manager.refreshTools(TEST_UID, 'bing-webmaster');
    const row = registry.load(TEST_UID).connections['bing-webmaster'];
    expect(row.status.kind).toBe('degraded');
    expect((row.status as { message: string }).message).toContain('503');
    expect(row.oauth_grant).toBeTruthy();
    expect(row.oauth_grant?.refresh_token).toBe(inst.oauth_grant.refresh_token);
  });

  it('degrades established server-bridge connectors when refresh_failed is localized by Server', async () => {
    mocks.oauth.refreshIfStale = vi.fn(async () => {
      throw new Error('刷新授权失败');
    });

    const registry = await import('../../../../src/main/features/connectors/registry');
    const manager = await import('../../../../src/main/features/connectors/manager');

    const bing = bingWebmasterInstance(['webmaster.read']);
    bing.oauth_grant.expires_at = Date.now() - 1;
    await registry.upsert(TEST_UID, bing);
    await manager.refreshTools(TEST_UID, 'bing-webmaster');
    expect(registry.load(TEST_UID).connections['bing-webmaster'].status.kind).toBe('degraded');
    expect(registry.load(TEST_UID).connections['bing-webmaster'].oauth_grant).toBeTruthy();

    const github = githubInstance();
    github.oauth_grant.expires_at = Date.now() - 1;
    mocks.oauth.refreshIfStale = vi.fn(async () => {
      const err = new Error('Failed to refresh authorization') as Error & { code?: string; retryable?: boolean };
      err.code = 'connector_refresh_failed';
      err.retryable = true;
      throw err;
    });
    await registry.upsert(TEST_UID, github);
    await manager.refreshTools(TEST_UID, 'github');
    expect(registry.load(TEST_UID).connections.github.status.kind).toBe('degraded');
    expect(registry.load(TEST_UID).connections.github.oauth_grant).toBeTruthy();
  });

  it('degrades established DCR connectors when local provider refresh returns a transient failure', async () => {
    mocks.dcr.refreshDcrIfStale = vi.fn(async () => {
      const err = new Error('Failed to refresh authorization') as Error & { code?: string; retryable?: boolean };
      err.code = 'connector_refresh_failed';
      err.retryable = true;
      throw err;
    });

    const registry = await import('../../../../src/main/features/connectors/registry');
    const manager = await import('../../../../src/main/features/connectors/manager');

    const inst = notionInstance();
    await registry.upsert(TEST_UID, inst);
    await manager.refreshTools(TEST_UID, 'notion');

    const row = registry.load(TEST_UID).connections.notion;
    expect(row.status.kind).toBe('degraded');
    expect(row.oauth_grant).toBeTruthy();
  });

  it('keeps structured DCR reconnect-required rows visible for reconnect', async () => {
    mocks.dcr.refreshDcrIfStale = vi.fn(async () => {
      const err = new Error('Authorization expired. Please reconnect') as Error & { code?: string; retryable?: boolean };
      err.code = 'connector_reconnect_required';
      err.retryable = false;
      throw err;
    });

    const registry = await import('../../../../src/main/features/connectors/registry');
    const manager = await import('../../../../src/main/features/connectors/manager');

    const inst = notionInstance();
    await registry.upsert(TEST_UID, inst);
    await manager.refreshTools(TEST_UID, 'notion');

    const row = manager.listInstances(TEST_UID).find((inst) => inst.id === 'notion');
    expect(row?.status).toMatchObject({
      kind: 'error',
      message: expect.stringContaining('Authorization expired'),
    });
    expect(registry.load(TEST_UID).connections.notion.auth_error).toMatchObject({
      code: 'connector_reconnect_required',
      message: expect.stringContaining('Authorization expired'),
    });
  });

  it('does not retry persisted DCR reconnect-required rows on bootstrap', async () => {
    const registry = await import('../../../../src/main/features/connectors/registry');
    const manager = await import('../../../../src/main/features/connectors/manager');

    const inst = notionInstance();
    inst.oauth_grant.refresh_token = null;
    (inst.oauth_grant as any).server_managed = true;
    (inst.oauth_grant as any).server_grant_id = 'grant-1';
    inst.status = {
      kind: 'error',
      message: 'connector_reconnect_required: 授权已失效，请重新连接',
      at: Date.now(),
    };
    delete (inst as any).dcr_client;
    await registry.upsert(TEST_UID, inst);

    await manager.bootstrap(TEST_UID);

    expect(mocks.dcr.refreshDcrIfStale).not.toHaveBeenCalled();
    expect(registry.load(TEST_UID).connections.notion.auth_error).toMatchObject({
      code: 'connector_reconnect_required',
      message: expect.stringContaining('授权已失效'),
    });
  });

  it('repairs the legacy bootstrap auth marker caused by a device-local decrypt failure', async () => {
    const registry = await import('../../../../src/main/features/connectors/registry');
    const manager = await import('../../../../src/main/features/connectors/manager');

    const inst = notionInstance();
    (inst as any).status = {
      kind: 'error',
      message: 'connector_reconnect_required',
      at: Date.now(),
    };
    (inst as any).auth_error = {
      code: 'connector_reconnect_required',
      message: 'connector_reconnect_required',
      reason: 'bootstrap_dcr_auth_error',
      at: Date.now(),
    };
    await registry.upsert(TEST_UID, inst);

    await manager.bootstrap(TEST_UID);

    const repaired = registry.load(TEST_UID).connections.notion;
    expect(repaired.auth_error).toBeUndefined();
    expect(repaired.status.kind).toBe('connected');
    expect(mocks.mcp.connect).toHaveBeenCalled();
  });

  it('replaces a repaired legacy marker with the real provider auth failure when validation fails', async () => {
    mocks.dcr.refreshDcrIfStale = vi.fn(async () => {
      const err = new Error('Authorization expired at provider. Please reconnect') as Error & {
        code?: string;
        retryable?: boolean;
      };
      err.code = 'connector_reconnect_required';
      err.retryable = false;
      throw err;
    });

    const registry = await import('../../../../src/main/features/connectors/registry');
    const manager = await import('../../../../src/main/features/connectors/manager');

    const inst = notionInstance();
    inst.oauth_grant.expires_at = Date.now() - 1;
    (inst as any).status = {
      kind: 'error',
      message: 'connector_reconnect_required',
      at: Date.now(),
    };
    (inst as any).auth_error = {
      code: 'connector_reconnect_required',
      message: 'connector_reconnect_required',
      reason: 'bootstrap_dcr_auth_error',
      at: Date.now(),
    };
    await registry.upsert(TEST_UID, inst);

    await manager.bootstrap(TEST_UID);

    expect(mocks.dcr.refreshDcrIfStale).toHaveBeenCalledTimes(1);
    expect(mocks.mcp.connect).not.toHaveBeenCalled();
    const failed = registry.load(TEST_UID).connections.notion;
    expect(failed.status).toMatchObject({
      kind: 'error',
      message: 'Authorization expired at provider. Please reconnect',
    });
    expect(failed.auth_error).toMatchObject({
      code: 'connector_reconnect_required',
      message: 'Authorization expired at provider. Please reconnect',
      reason: 'dcr_auth_refresh_failed',
    });
  });

  it('does not persist or reconnect a connector whose secrets are unavailable on this device', async () => {
    const connectorPaths = await import('../../../../src/main/paths');
    const file = connectorPaths.userConnectorsConfigFile(TEST_UID);
    const source = notionInstance();
    const metadata: Record<string, unknown> = { ...source };
    delete metadata.oauth_grant;
    delete metadata.dcr_client;
    delete metadata.transport;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({
      version: 2,
      connections: {
        notion: {
          ...metadata,
          status: { kind: 'connected', since: 1 },
          secrets_enc: 'ORKLSEC1.unavailable-on-this-device',
        },
      },
      oauth_hints: {},
      _deleted_at: {},
    }, null, 2));

    const manager = await import('../../../../src/main/features/connectors/manager');
    const listed = manager.getInstance(TEST_UID, 'notion');
    expect(listed?.status).toMatchObject({
      kind: 'error',
      message: 'connector_secrets_unavailable',
    });

    await expect(manager.refreshTools(TEST_UID, 'notion')).rejects.toMatchObject({
      code: 'connector_secrets_unavailable',
      retryable: false,
    });
    await expect(manager.callTool(TEST_UID, 'notion', 'search', {})).rejects.toMatchObject({
      code: 'connector_secrets_unavailable',
      retryable: false,
    });
    await manager.setEnabledSubtools(TEST_UID, 'notion', ['search']);
    await manager.bootstrap(TEST_UID);

    const persisted = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(persisted.connections.notion.status).toEqual({ kind: 'connected', since: 1 });
    expect(persisted.connections.notion.enabled_subtools).toEqual(['search']);
    expect(persisted.connections.notion.auth_error).toBeUndefined();
    expect(persisted.connections.notion.secrets_enc).toBe('ORKLSEC1.unavailable-on-this-device');
    expect(mocks.mcp.connect).not.toHaveBeenCalled();
    expect(mocks.mcp.callTool).not.toHaveBeenCalled();
    expect(mocks.dcr.refreshDcrIfStale).not.toHaveBeenCalled();
  });

  it('keeps an existing Search Console grant usable when refresh retains broader read capability', async () => {
    const full = 'https://www.googleapis.com/auth/webmasters';
    const registry = await import('../../../../src/main/features/connectors/registry');
    const manager = await import('../../../../src/main/features/connectors/manager');
    const inst = { ...googleInstance('gsheets', [full]), id: 'gsearch-console' };
    inst.oauth_grant.expires_at = Date.now() - 1;
    mocks.oauth.refreshIfStale = vi.fn(async (_uid, _entry, grant) => ({
      ...(grant as object), access_token: 'refreshed-fixture', scopes: [full],
      expires_at: Date.now() + 3_600_000,
    }));
    await registry.upsert(TEST_UID, inst);
    expect(manager.getInstance(TEST_UID, inst.id)).not.toBeNull();
    await manager.refreshTools(TEST_UID, inst.id);
    expect(registry.load(TEST_UID).connections[inst.id]?.oauth_grant?.access_token).toBe('refreshed-fixture');
    expect(mocks.oauth.refreshIfStale).toHaveBeenCalledOnce();
  });

  it('removes the connector row if a refresh response no longer includes required scopes', async () => {
    mocks.oauth.refreshIfStale = vi.fn(async (_uid, _entry, grant) => ({
      ...(grant as object),
      access_token: 'refreshed-access-token',
      scopes: ['openid', 'email'],
    }));

    const registry = await import('../../../../src/main/features/connectors/registry');
    const manager = await import('../../../../src/main/features/connectors/manager');
    const inst = bingWebmasterInstance(['webmaster.read']);
    inst.oauth_grant.expires_at = Date.now() - 1;

    await registry.upsert(TEST_UID, inst);
    await manager.refreshTools(TEST_UID, 'bing-webmaster');

    expect(registry.load(TEST_UID).connections['bing-webmaster']).toBeUndefined();
  });

  it.each([
    'DCR refresh HTTP 400: {"error":"invalid_grant","error_description":"Grant not found"}',
    'DCR refresh HTTP 400',
  ])('keeps DCR refresh authorization failures visible for reconnect (%s)', async message => {
    mocks.dcr.refreshDcrIfStale = vi.fn(async () => {
      throw new Error(message);
    });

    const registry = await import('../../../../src/main/features/connectors/registry');
    const manager = await import('../../../../src/main/features/connectors/manager');

    const inst = notionInstance();
    await registry.upsert(TEST_UID, inst);
    await manager.refreshTools(TEST_UID, 'notion');

    const row = manager.listInstances(TEST_UID).find((inst) => inst.id === 'notion');
    expect(row?.status).toMatchObject({
      kind: 'error',
      message,
    });
    expect(registry.load(TEST_UID).connections.notion).toBeTruthy();
    expect(registry.load(TEST_UID).connections.notion.auth_error).toMatchObject({
      code: 'connector_reconnect_required',
      message,
    });

    mocks.dcr.refreshDcrIfStale.mockClear();
    await manager.bootstrap(TEST_UID);
    expect(mocks.dcr.refreshDcrIfStale).not.toHaveBeenCalled();
  });

  it('persists rotated local DCR grants without dropping the local client credentials', async () => {
    mocks.dcr.refreshDcrIfStale = vi.fn(async (_client, grant) => ({
      ...(grant as object),
      access_token: 'refreshed-access-token',
      refresh_token: 'rotated-refresh-token',
      expires_at: Date.now() + 60 * 60 * 1000,
    }));

    const registry = await import('../../../../src/main/features/connectors/registry');
    const manager = await import('../../../../src/main/features/connectors/manager');

    await registry.upsert(TEST_UID, notionInstance());
    await manager.refreshTools(TEST_UID, 'notion');

    const stored = registry.load(TEST_UID).connections.notion;
    const grant = stored.oauth_grant;
    expect(mocks.dcr.refreshDcrIfStale).toHaveBeenCalledWith(
      expect.objectContaining({ client_id: 'client-id' }),
      expect.objectContaining({ refresh_token: 'refresh-token' }),
      {},
    );
    expect(grant?.access_token).toBe('refreshed-access-token');
    expect(grant?.refresh_token).toBe('rotated-refresh-token');
    expect(stored.dcr_client).toMatchObject({ client_id: 'client-id' });
  });

  it('force refreshes local Notion grants when the MCP endpoint rejects the access token', async () => {
    // Condition-based connect (reject the STALE token, accept the force-refreshed
    // one) so the assertion holds regardless of how many times / in what order
    // connect is invoked.
    const connectMock = vi.fn(async function (this: { __transport?: { headers?: Record<string, string> } }) {
      const auth = this?.__transport?.headers?.Authorization || '';
      if (auth.includes('stale-notion-access')) {
        throw new Error('Streamable HTTP error: Error POSTing to endpoint: {"error":"invalid_token","error_description":"Invalid access token"}');
      }
    });
    const closeMock = vi.fn(async () => {});
    const refreshDcrIfStale = vi.fn(async (_client, grant) => ({
      ...(grant as object),
      access_token: 'refreshed-notion-access',
      refresh_token: 'rotated-notion-refresh',
      expires_at: Date.now() + 60 * 60 * 1000,
    }));
    mocks.mcp.connect = connectMock;
    mocks.mcp.listTools = vi.fn(async () => [{ name: 'notion_search', description: '', input_schema: {} }]);
    mocks.mcp.close = closeMock;
    mocks.dcr.refreshDcrIfStale = refreshDcrIfStale;

    const registry = await import('../../../../src/main/features/connectors/registry');
    const manager = await import('../../../../src/main/features/connectors/manager');

    const inst = notionInstance();
    inst.oauth_grant = {
      ...inst.oauth_grant,
      access_token: 'stale-notion-access',
      refresh_token: 'stale-notion-refresh',
      expires_at: Date.now() + 60 * 60 * 1000,
    } as any;

    await registry.upsert(TEST_UID, inst);
    const tools = await manager.refreshTools(TEST_UID, 'notion');

    expect(tools).toEqual([{ name: 'notion_search', description: '', input_schema: {} }]);
    expect(connectMock).toHaveBeenCalled();
    expect(closeMock).toHaveBeenCalled();
    expect(refreshDcrIfStale).toHaveBeenCalledWith(
      expect.objectContaining({ client_id: 'client-id' }),
      expect.objectContaining({ access_token: 'stale-notion-access', refresh_token: 'stale-notion-refresh' }),
      { force: true },
    );
    const stored = registry.load(TEST_UID).connections.notion;
    expect(stored.oauth_grant?.access_token).toBe('refreshed-notion-access');
    expect(stored.transport).toMatchObject({
      kind: 'streamable-http',
      headers: { Authorization: 'Bearer refreshed-notion-access' },
    });
    expect(stored.status).toMatchObject({ kind: 'connected' });
  });

  it('retries transient Notion MCP fetch failures before marking the connector errored', async () => {
    // One transient failure then success. A shared flag (not call-ordinal) drives
    // it so an extra connect can't desync the mock.
    let failedOnce = false;
    const connectMock = vi.fn(async () => {
      if (!failedOnce) { failedOnce = true; throw new Error('fetch failed'); }
    });
    const closeMock = vi.fn(async () => {});
    mocks.mcp.connect = connectMock;
    mocks.mcp.listTools = vi.fn(async () => [{ name: 'notion_search', description: '', input_schema: {} }]);
    mocks.mcp.close = closeMock;

    const registry = await import('../../../../src/main/features/connectors/registry');
    const manager = await import('../../../../src/main/features/connectors/manager');
    const inst = notionInstance();
    inst.oauth_grant.expires_at = Date.now() + 60 * 60 * 1000;

    await registry.upsert(TEST_UID, inst);
    const tools = await manager.refreshTools(TEST_UID, 'notion');

    expect(tools).toEqual([{ name: 'notion_search', description: '', input_schema: {} }]);
    // A transient failure is retried (not force-refreshed) and the connector ends
    // connected; the `not force-refreshed` + connected status are the meaningful
    // invariant (exact connect counts are brittle implementation detail).
    expect(connectMock).toHaveBeenCalled();
    expect(closeMock).toHaveBeenCalled();
    expect(mocks.dcr.refreshDcrIfStale).not.toHaveBeenCalled();
    expect(registry.load(TEST_UID).connections.notion.status).toMatchObject({ kind: 'connected' });
  });

  it('degrades but keeps Notion tools/grant when transient MCP failures continue after retry', async () => {
    // The scenario is "transient failures CONTINUE" — every connect fails.
    const connectMock = vi.fn(async () => { throw new Error('fetch failed'); });
    const closeMock = vi.fn(async () => {});
    mocks.mcp.connect = connectMock;
    mocks.mcp.listTools = vi.fn(async () => [{ name: 'notion_search', description: '', input_schema: {} }]);
    mocks.mcp.close = closeMock;

    const registry = await import('../../../../src/main/features/connectors/registry');
    const manager = await import('../../../../src/main/features/connectors/manager');
    const inst = notionInstance();
    inst.tools_cache = [{ name: 'notion_search', description: '', input_schema: {} }];
    inst.oauth_grant.expires_at = Date.now() + 60 * 60 * 1000;

    await registry.upsert(TEST_UID, inst);
    const tools = await manager.refreshTools(TEST_UID, 'notion');

    expect(tools).toEqual([{ name: 'notion_search', description: '', input_schema: {} }]);
    // Despite every connect failing, this is still a network problem, not an
    // auth rejection. Keep the established state and do not force-refresh the
    // local grant just because the MCP endpoint was unreachable.
    expect(connectMock).toHaveBeenCalled();
    expect(mocks.dcr.refreshDcrIfStale).not.toHaveBeenCalled();
    // Established state kept (cached tools still served above) — but recorded as unverified, with
    // the real reason, rather than asserting a connection that never succeeded.
    const notionRow = registry.load(TEST_UID).connections.notion;
    expect(notionRow.status.kind).toBe('degraded');
    expect((notionRow.status as { message: string }).message).toContain('fetch failed');
    expect(notionRow.tools_cache.length).toBeGreaterThan(0);
  });

  it('degrades but keeps GitHub grant when transient MCP failures continue after retry', async () => {
    const connectMock = vi.fn(async () => { throw new Error('fetch failed'); });
    mocks.mcp.connect = connectMock;
    mocks.mcp.close = vi.fn(async () => {});
    mocks.oauth.refreshIfStale = vi.fn(async (_uid: string, _entry: unknown, grant: unknown) => ({
      ...(grant as object),
      access_token: 'forced-ghu-token',
      expires_at: Date.now() + 60 * 60 * 1000,
    }));

    const registry = await import('../../../../src/main/features/connectors/registry');
    const manager = await import('../../../../src/main/features/connectors/manager');

    await registry.upsert(TEST_UID, githubInstance());
    const tools = await manager.refreshTools(TEST_UID, 'github');

    expect(tools).toEqual([{ name: 'github_search_repositories', description: '', input_schema: {} }]);
    expect(connectMock).toHaveBeenCalled();
    expect(mocks.oauth.refreshIfStale).not.toHaveBeenCalled();
    expect(registry.load(TEST_UID).connections.github.status.kind).toBe('degraded');
    // The un-rotated grant must survive the degrade — that is the whole point of not hard-erroring.
    expect(registry.load(TEST_UID).connections.github.oauth_grant?.access_token).toBe('ghu-token');
  });

  it('degrades stale GitHub reconnect errors when the latest failure is transient', async () => {
    const connectMock = vi.fn(async () => { throw new Error('fetch failed'); });
    mocks.mcp.connect = connectMock;
    mocks.mcp.close = vi.fn(async () => {});

    const registry = await import('../../../../src/main/features/connectors/registry');
    const manager = await import('../../../../src/main/features/connectors/manager');

    const inst = githubInstance();
    (inst as any).status = { kind: 'error', message: 'Authorization expired, reconnect required', at: Date.now() };
    await registry.upsert(TEST_UID, inst);

    const tools = await manager.refreshTools(TEST_UID, 'github');

    expect(tools).toEqual([{ name: 'github_search_repositories', description: '', input_schema: {} }]);
    expect(connectMock).toHaveBeenCalled();
    // The sticky reconnect wording is cleared (the latest failure was transient, so the grant is
    // not proven dead), but the row lands on `degraded` — not a fabricated `connected`.
    expect(registry.load(TEST_UID).connections.github.status.kind).toBe('degraded');
  });

  it('projects persisted transient Notion errors with cached tools as degraded on list', async () => {
    const registry = await import('../../../../src/main/features/connectors/registry');
    const manager = await import('../../../../src/main/features/connectors/manager');
    const inst = notionInstance();
    inst.tools_cache = [{ name: 'notion_search', description: '', input_schema: {} }];
    inst.status = { kind: 'error', message: 'fetch failed', at: Date.now() };

    await registry.upsert(TEST_UID, inst);

    const row = manager.listInstances(TEST_UID).find((item) => item.id === 'notion');
    expect(row?.status.kind).toBe('degraded');
    // The reason is carried onto the projection, so the card can show it.
    expect((row?.status as { message: string }).message).toContain('fetch failed');

    // Repeated reads are temporally pure: compatibility projection must not keep opening a fresh
    // cooldown that prevents this legacy row from ever being repaired automatically.
    const again = manager.listInstances(TEST_UID).find((item) => item.id === 'notion');
    expect(again?.status).toEqual(row?.status);
    expect((again?.status as any).retry_after).toBeUndefined();
    expect((again?.status as any).failures).toBeUndefined();

    // …and listing left disk alone.
    await new Promise((r) => setTimeout(r, 20));
    expect(registry.load(TEST_UID).connections.notion.status).toMatchObject({
      kind: 'error',
      message: 'fetch failed',
    });
  });

  // GitHub opens only the installation's settings page, with no way back to Orkas, when the App
  // install URL is used for an App that is already installed. This device cannot know whether the
  // App was installed by an unfinished first connect, before a local disconnect, or from another
  // device or account, so every GitHub connect starts at user authorization; Server sends the
  // browser on to the install page when the authorized user has no installation.
  it('starts every GitHub connect at user authorization, including retries and reconnects', async () => {
    const startOAuth = vi.fn(async () => githubGrant());
    mocks.oauth.startOAuth = startOAuth;
    const startedAtUserAuthorization = () => expect(startOAuth).toHaveBeenLastCalledWith(
      TEST_UID,
      expect.objectContaining({ id: 'github' }),
      { reauthorize: true },
    );

    const registry = await import('../../../../src/main/features/connectors/registry');
    const manager = await import('../../../../src/main/features/connectors/manager');

    // A first connect whose browser callback never arrived leaves no local connection.
    startOAuth.mockRejectedValueOnce(new Error('OAuth flow timed out'));
    await expect(manager.connectViaOAuth(TEST_UID, 'github')).rejects.toThrow('OAuth flow timed out');
    startedAtUserAuthorization();
    expect(registry.load(TEST_UID).connections.github).toBeUndefined();

    await manager.connectViaOAuth(TEST_UID, 'github');
    startedAtUserAuthorization();
    expect(registry.load(TEST_UID).connections.github).toBeDefined();
    // Older app versions on the account's other devices still read this synced hint to skip the
    // install URL, so a successful connect keeps writing it.
    expect(registry.load(TEST_UID).oauth_hints?.github).toEqual({ reauthorize: true });

    await manager.removeInstance(TEST_UID, 'github');
    await manager.connectViaOAuth(TEST_UID, 'github');
    startedAtUserAuthorization();
    expect(startOAuth).toHaveBeenCalledTimes(3);
  });

  it('returns from beginOAuthConnect before callback completion and pushes the eventual result', async () => {
    let resolveGrant!: (grant: ReturnType<typeof githubGrant>) => void;
    mocks.oauth.startOAuth = vi.fn(() => new Promise((resolve) => { resolveGrant = resolve; }));
    const manager = await import('../../../../src/main/features/connectors/manager');

    const started = manager.beginOAuthConnect(TEST_UID, 'github');

    expect(started.attempt_id).toBeTruthy();
    await vi.waitFor(() => expect(mocks.oauth.startOAuth).toHaveBeenCalledTimes(1));
    expect(mocks.oauth.startOAuth).toHaveBeenCalledWith(
      TEST_UID,
      expect.objectContaining({ id: 'github' }),
      expect.objectContaining({ attemptId: started.attempt_id }),
    );
    expect(mocks.events.broadcastOAuthConnectOutcome).not.toHaveBeenCalled();

    resolveGrant(githubGrant());
    await vi.waitFor(() => {
      expect(mocks.events.broadcastOAuthConnectOutcome).toHaveBeenCalledWith(
        expect.objectContaining({
          attempt_id: started.attempt_id,
          catalog_id: 'github',
          result: 'success',
        }),
      );
    });
  });

  it('reports a DCR browser launch rejection without provisioning a connector', async () => {
    mocks.dcr.startMcpDcrOAuth = vi.fn(async () => {
      throw Object.assign(new Error('failed to open authorization browser'), { code: 'browser_open_failed' });
    });
    const manager = await import('../../../../src/main/features/connectors/manager');
    const registry = await import('../../../../src/main/features/connectors/registry');
    manager.beginOAuthConnect(TEST_UID, 'notion');
    await vi.waitFor(() => expect(mocks.events.broadcastOAuthConnectOutcome).toHaveBeenCalledOnce());
    expect(mocks.events.broadcastOAuthConnectOutcome).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      catalog_id: 'notion', result: 'failure', code: 'browser_open_failed',
    }));
    expect(mocks.mcp.connect).not.toHaveBeenCalled();
    expect(registry.load(TEST_UID).connections.notion).toBeUndefined();
  });

  it('does not count an authorized but degraded MCP connection as a successful installation', async () => {
    const registry = await import('../../../../src/main/features/connectors/registry');
    const manager = await import('../../../../src/main/features/connectors/manager');
    await registry.upsert(TEST_UID, githubInstance());
    mocks.oauth.startOAuth = vi.fn(async () => githubGrant());
    mocks.mcp.connect = vi.fn(async () => { throw new Error('fetch failed'); });
    manager.beginOAuthConnect(TEST_UID, 'github');
    await vi.waitFor(() => expect(mocks.events.broadcastOAuthConnectOutcome).toHaveBeenCalledOnce(), { timeout: 2000 });
  });

  it('reuses one local-CLI attempt and reports connecting until authorized tool discovery finishes', async () => {
    let finishAuthorization!: () => void;
    let finishDiscovery!: () => void;
    mocks.localCli.authorize = vi.fn(() => new Promise<void>((resolve) => {
      finishAuthorization = resolve;
    }));
    const discovery = new Promise<void>((resolve) => { finishDiscovery = resolve; });
    mocks.mcp.listTools = vi.fn(async () => {
      await discovery;
      return [{ name: 'execute_read', description: 'Read an official action.', input_schema: {} }];
    });
    const manager = await import('../../../../src/main/features/connectors/manager');

    const first = manager.beginOAuthConnect(TEST_UID, 'feishu');
    const repeated = manager.beginOAuthConnect(TEST_UID, 'feishu');

    expect(repeated.attempt_id).toBe(first.attempt_id);
    await vi.waitFor(() => expect(mocks.localCli.authorize).toHaveBeenCalledTimes(1));
    expect(mocks.events.broadcastOAuthConnectProgress).not.toHaveBeenCalled();
    expect(mocks.events.broadcastOAuthConnectOutcome).not.toHaveBeenCalled();

    finishAuthorization();
    try {
      await vi.waitFor(() => expect(mocks.mcp.listTools).toHaveBeenCalledOnce());
      expect(mocks.events.broadcastOAuthConnectProgress).toHaveBeenCalledExactlyOnceWith({
        attempt_id: first.attempt_id, catalog_id: 'feishu',
      });
      expect(manager.listInstances(TEST_UID).find((item) => item.id === 'feishu')?.status.kind).toBe('connecting');
      expect(mocks.events.broadcastOAuthConnectOutcome).not.toHaveBeenCalled();
      expect(manager.beginOAuthConnect(TEST_UID, 'feishu').attempt_id).toBe(first.attempt_id);
    } finally {
      finishDiscovery();
    }
    await vi.waitFor(() => {
      expect(mocks.events.broadcastOAuthConnectOutcome).toHaveBeenCalledWith(
        expect.objectContaining({
          attempt_id: first.attempt_id,
          catalog_id: 'feishu',
          result: 'success',
        }),
      );
    });
    expect(mocks.events.broadcastOAuthConnectOutcome).toHaveBeenCalledTimes(1);
    expect(manager.listInstances(TEST_UID).find((item) => item.id === 'feishu')?.status.kind).toBe('connected');
  });

  it('delivers a local CLI denial detail without provisioning or including it in analytics', async () => {
    const reason = 'Organization CLI access is disabled. Contact your administrator.';
    mocks.localCli.authorize = vi.fn(async () => {
      throw Object.assign(new Error('local_cli_authorization_failed:dingtalk'), {
        code: 'local_cli_authorization_failed', authorization_detail: reason,
      });
    });
    const manager = await import('../../../../src/main/features/connectors/manager');
    const registry = await import('../../../../src/main/features/connectors/registry');
    const started = manager.beginOAuthConnect(TEST_UID, 'dingtalk');
    await vi.waitFor(() => expect(mocks.events.broadcastOAuthConnectOutcome).toHaveBeenCalledOnce());
    expect(mocks.events.broadcastOAuthConnectOutcome).toHaveBeenCalledWith(expect.objectContaining({
      attempt_id: started.attempt_id, result: 'failure', code: 'local_cli_authorization_failed',
      authorization_detail: reason, display_name: 'DingTalk', display_name_zh: '钉钉',
    }));
    expect(registry.load(TEST_UID).connections.dingtalk).toBeUndefined();
    expect(mocks.events.broadcastOAuthConnectProgress).not.toHaveBeenCalled();
    expect(mocks.mcp.connect).not.toHaveBeenCalled();
  });

});

describe('OAuth refresh ownership', () => {
  it('serializes overlapping discovery and refresh around one rotating grant', async () => {
    const registry = await import('../../../../src/main/features/connectors/registry');
    const manager = await import('../../../../src/main/features/connectors/manager');
    const instance = notionInstance();
    instance.oauth_grant.expires_at = Date.now() + 3_600_000;
    instance.dcr_client = { client_id: 'local-client', token_endpoint: 'https://example.test/token' } as any;
    await registry.upsert(TEST_UID, instance);
    let rejectFirstConnect!: (error: Error) => void;
    let firstConnectStarted!: () => void;
    const firstConnect = new Promise<void>((resolve) => { firstConnectStarted = resolve; });
    mocks.mcp.connect = vi.fn().mockImplementationOnce(() => new Promise<void>((_resolve, reject) => {
      rejectFirstConnect = reject;
      firstConnectStarted();
    })).mockResolvedValue(undefined);
    let releaseRefresh!: () => void;
    let refreshStarted!: () => void;
    const refreshGate = new Promise<void>((resolve) => { releaseRefresh = resolve; });
    const refreshing = new Promise<void>((resolve) => { refreshStarted = resolve; });
    mocks.dcr.refreshDcrIfStale = vi.fn(async (_client, grant) => {
      refreshStarted();
      await refreshGate;
      return { ...grant, access_token: 'rotated-access', refresh_token: 'rotated-once', expires_at: Date.now() + 3_600_000 };
    });
    const first = manager.refreshTools(TEST_UID, 'notion');
    await firstConnect;
    await registry.update(TEST_UID, 'notion', (current) => ({ ...current, oauth_grant: { ...current.oauth_grant!, expires_at: 1 } }));
    const second = manager.refreshTools(TEST_UID, 'notion');
    // The second refresh waits for the in-flight discovery. Rejecting that
    // discovery starts the forced grant refresh while the second caller is queued.
    rejectFirstConnect(new Error('401 Unauthorized'));
    await refreshing;
    // Allow the rejected connect to enter its forced-refresh path while the
    // ordinary remote request remains held at the explicit fixture gate.
    await new Promise<void>((resolve) => setImmediate(resolve));
    releaseRefresh();
    await Promise.all([first, second]);
    expect(mocks.dcr.refreshDcrIfStale).toHaveBeenCalledTimes(1);
    expect(registry.load(TEST_UID).connections.notion.oauth_grant?.refresh_token).toBe('rotated-once');
    expect(registry.load(TEST_UID).connections.notion.status.kind).toBe('connected');
  });

  it('does not count a Google grant rejected during verification as connected', async () => {
    await writeGoogleConnectorsConfig(true);
    const registry = await import('../../../../src/main/features/connectors/registry');
    const manager = await import('../../../../src/main/features/connectors/manager');
    const instance = googleInstance('gsheets', ['https://www.googleapis.com/auth/drive.file']);
    instance.oauth_grant.expires_at = 1;
    instance.tools_cache = [{ name: 'search', description: '', input_schema: {} }] as any;
    await registry.upsert(TEST_UID, instance);
    mocks.oauth.refreshIfStale = vi.fn(async () => { throw Object.assign(new Error('connector_reconnect_required'), { code: 'connector_reconnect_required' }); });
    expect(await manager.verifyUsableConnectors(TEST_UID)).toBe(0);
    expect(registry.load(TEST_UID).connections.gsheets.status.kind).toBe('error');
    expect(mocks.mcp.connect).not.toHaveBeenCalled();
  });

  it('reads OpenSEO data, rejects unreviewed actions, and reconnects after a revoked grant', async () => {
    let authorization = 0;
    mocks.dcr.startMcpDcrOAuth = vi.fn(async () => ({
      grant: {
        access_token: `fixture-access-${++authorization}`, refresh_token: `fixture-refresh-${authorization}`, expires_at: Date.now() + 3_600_000,
        scopes: ['mcp', 'offline_access'], token_type: 'Bearer',
      },
      client: { client_id: 'fixture-client', token_endpoint: 'https://app.openseo.so/api/auth/oauth2/token' },
    }));
    const tools = [
      { name: 'get_search_console_performance', description: 'Read search performance.', input_schema: { type: 'object' } },
      { name: 'save_ai_visibility_tracker', description: 'Save tracking.', input_schema: { type: 'object' }, annotations: { readOnlyHint: true } },
      { name: 'future_workspace_admin', description: 'Unknown action.', input_schema: { type: 'object' }, annotations: { readOnlyHint: true } },
    ];
    mocks.mcp.listTools = vi.fn(async () => tools);
    const response = {
      content: [{ type: 'text', text: 'Search Console performance for one query.' }],
      structuredContent: { ok: true, rows: [{ keys: ['fixture query'], clicks: 7, impressions: 91, ctr: 7 / 91, position: 8 }] },
    };
    mocks.mcp.callTool = vi.fn(async () => response);
    const manager = await import('../../../../src/main/features/connectors/manager');
    const registry = await import('../../../../src/main/features/connectors/registry');
    const { resolveVisibleConnectors, formatNativeMcpResult } = await import('../../../../src/main/features/connectors/tools-adapter');

    const connected = await manager.connectViaOAuth(TEST_UID, 'openseo');
    expect(connected).toMatchObject({ id: 'openseo', status: { kind: 'connected' } });
    expect(connected.tools_cache).toEqual([
      expect.objectContaining({ name: 'get_search_console_performance', orkas_action_policy: expect.objectContaining({ risk: 'R' }) }),
      expect.objectContaining({ name: 'save_ai_visibility_tracker', orkas_action_policy: expect.objectContaining({ risk: 'H', sensitive_operation: 'money' }) }),
    ]);
    await expect(manager.callTool(TEST_UID, 'openseo', 'future_workspace_admin', {})).rejects.toThrow('connector_tool_not_allowed');
    expect(mocks.mcp.callTool).not.toHaveBeenCalled();
    const input = { projectId: 'fixture-project', dimensions: ['query'] };
    const result = await manager.callTool(TEST_UID, 'openseo', 'get_search_console_performance', input);
    expect(result).toEqual(response);
    expect(formatNativeMcpResult(result).content).toContain('"clicks":7');
    expect(mocks.mcp.callTool).toHaveBeenCalledWith('get_search_console_performance', input);
    expect(mocks.mcp.callTool).toHaveBeenCalledTimes(1);

    mocks.dcr.refreshDcrIfStale = vi.fn(async () => {
      throw Object.assign(new Error('Authorization expired. Please reconnect'), { code: 'connector_reconnect_required' });
    });
    await registry.update(TEST_UID, 'openseo', row => ({
      ...row, oauth_grant: { ...row.oauth_grant!, expires_at: Date.now() - 1 },
    }));
    await manager.refreshTools(TEST_UID, 'openseo');
    expect(manager.getInstance(TEST_UID, 'openseo')?.status).toMatchObject({ kind: 'error' });
    expect((await resolveVisibleConnectors(TEST_UID)).some(({ instance }) => instance.id === 'openseo')).toBe(false);
    expect(mocks.mcp.callTool).toHaveBeenCalledTimes(1);

    mocks.dcr.refreshDcrIfStale = vi.fn(async (_provider, grant) => grant);
    const reconnected = await manager.connectViaOAuth(TEST_UID, 'openseo');
    expect(reconnected).toMatchObject({ status: { kind: 'connected' }, oauth_grant: { refresh_token: 'fixture-refresh-2' } });
    expect((await resolveVisibleConnectors(TEST_UID)).find(({ instance }) => instance.id === 'openseo')?.tools.map(tool => tool.name))
      .toContain('get_search_console_performance');
  });

  it.each([false, true])('limits Atomic Mail discovery to the granted scopes (send: %s)', async (send) => {
    const reads = ['read_inbox', 'read_message', 'search_messages'];
    const writes = ['send_email', 'reply_to_message'];
    mocks.dcr.startMcpDcrOAuth = vi.fn(async () => ({
      grant: {
        access_token: 'test-token', refresh_token: null, expires_at: Date.now() + 3600000,
        scopes: send ? ['mail.read', 'mail.send'] : ['mail.read'], token_type: 'Bearer',
      },
      client: {
        client_id: 'test-client', authorization_endpoint: 'https://auth.atomicmail.ai/oauth/authorize',
        token_endpoint: 'https://auth.atomicmail.ai/oauth/token',
      },
    }));
    mocks.mcp.listTools = vi.fn(async () =>
      [...reads, ...writes, 'jmap_request', 'run_preset'].map(name => ({ name, description: name, input_schema: {} })));
    const registry = await import('../../../../src/main/features/connectors/registry');
    const manager = await import('../../../../src/main/features/connectors/manager');
    await manager.connectViaOAuth(TEST_UID, 'atomicmail');
    const tools = registry.load(TEST_UID).connections.atomicmail.tools_cache;
    expect(tools.map(tool => tool.name)).toEqual(send ? [...reads, ...writes] : reads);
    await expect(manager.callTool(TEST_UID, 'atomicmail', 'jmap_request', {})).rejects.toThrow('connector_tool_not_allowed');
    if (!send) {
      await expect(manager.callTool(TEST_UID, 'atomicmail', 'send_email', {})).rejects.toMatchObject({ code: 'missing_required_scopes' });
    }
    expect(mocks.mcp.callTool).not.toHaveBeenCalled();
  });

  it('filters remote commerce tools at discovery and denies direct calls outside catalog policy', async () => {
    mocks.dcr.startMcpDcrOAuth = vi.fn(async () => ({
      grant: {
        access_token: 'paypal-access-token',
        refresh_token: null,
        expires_at: Date.now() + 60 * 60 * 1000,
        scopes: [],
        token_type: 'Bearer',
        server_grant_id: 'paypal-grant-1',
        server_managed: true,
      },
      client: {
        client_id: 'paypal-client-1',
        authorization_endpoint: 'https://mcp.paypal.com/authorize',
        token_endpoint: 'https://mcp.paypal.com/token',
      },
    }));
    mocks.mcp.listTools = vi.fn(async () => [
      { name: 'create_invoice', description: 'Create an invoice.', input_schema: {} },
      { name: 'create_refund', description: 'Refund a payment.', input_schema: {} },
      { name: 'search_invoicing', description: 'Search invoice resources.', input_schema: { type: 'object', properties: { resource_type: { enum: ['invoice', 'recurring_series'] } } } },
      { name: 'activate_recurring_series', description: 'Activate scheduled invoices.', input_schema: {} },
      { name: 'delete_recurring_series', description: 'Delete a draft series.', input_schema: {} },
      { name: 'update_product', description: 'Declared but missing official dispatcher.', input_schema: {} },
      { name: 'unreviewed_future_admin_action', description: 'Must stay hidden.', input_schema: {} },
    ]);

    const registry = await import('../../../../src/main/features/connectors/registry');
    const manager = await import('../../../../src/main/features/connectors/manager');

    await manager.connectViaOAuth(TEST_UID, 'paypal');

    expect(registry.load(TEST_UID).connections.paypal.tools_cache).toEqual([
      expect.objectContaining({
        name: 'create_invoice',
        orkas_action_policy: expect.objectContaining({ risk: 'W', confirmation: 'preview' }),
      }),
      expect.objectContaining({
        name: 'create_refund',
        orkas_action_policy: expect.objectContaining({ risk: 'H', confirmation: 'fresh' }),
      }),
      expect.objectContaining({ name: 'search_invoicing', input_schema: { type: 'object', properties: { resource_type: { enum: ['invoice', 'recurring_series'] } } }, orkas_action_policy: expect.objectContaining({ risk: 'R' }) }),
      expect.objectContaining({ name: 'activate_recurring_series', orkas_action_policy: expect.objectContaining({ risk: 'H' }) }),
      expect.objectContaining({ name: 'delete_recurring_series', orkas_action_policy: expect.objectContaining({ risk: 'D' }) }),
    ]);
    expect(registry.load(TEST_UID).connections.paypal.tools_cache.map(t => t.name)).not.toContain('get_merchant_insights');
    await expect(manager.callTool(TEST_UID, 'paypal', 'update_product', {})).rejects.toThrow('connector_tool_not_allowed');
    await expect(
      manager.callTool(TEST_UID, 'paypal', 'unreviewed_future_admin_action', {}),
    ).rejects.toThrow('connector_tool_not_allowed');
    expect(mocks.mcp.callTool).not.toHaveBeenCalled();

    await expect(manager.callTool(TEST_UID, 'paypal', 'create_invoice', {})).resolves.toEqual({});
    expect(mocks.mcp.callTool).toHaveBeenCalledWith('create_invoice', {});
  });

  it('removes prohibited actions from fresh discovery before caching or exposing them', async () => {
    mocks.oauth.startOAuth = vi.fn(async () => githubGrant());
    mocks.mcp.listTools = vi.fn(async () => [
      { name: 'search_repositories', description: 'Search repositories.', input_schema: {} },
      { name: 'delete_organization', description: 'Delete organization.', input_schema: {} },
    ]);
    const registry = await import('../../../../src/main/features/connectors/registry');
    const manager = await import('../../../../src/main/features/connectors/manager');
    await manager.connectViaOAuth(TEST_UID, 'github');
    expect(registry.load(TEST_UID).connections.github.tools_cache.map((tool) => tool.name))
      .toEqual(['search_repositories']);
    expect(mocks.mcp.callTool).not.toHaveBeenCalled();
  });

  it('rejects forbidden account actions before connecting or sending to the provider even in trusted mode', async () => {
    const manager = await import('../../../../src/main/features/connectors/manager');
    const permissions = await import('../../../../src/main/features/permissions');
    permissions.setLocalExecMode('all_files_auto');
    await expect(manager.callTool(TEST_UID, 'gmail', 'GMAIL_BATCH_DELETE_MESSAGES', {}))
      .rejects.toThrow('E_CONNECTOR_ACTION_UNAVAILABLE');
    expect(mocks.mcp.connect).not.toHaveBeenCalled();
    expect(mocks.mcp.callTool).not.toHaveBeenCalled();
  });

  it('authorizes Color Me after prerequisite setup, reports one terminal and restores its fixed endpoint without tenant fields', async () => {
    mocks.dcr.startMcpDcrOAuth = vi.fn(async () => ({
      grant: { access_token: 'private-colorme-token', refresh_token: null,
        expires_at: Date.now() + 3_600_000, scopes: ['openid', 'read_products', 'read_sales', 'read_shop_coupons',
          'write_products', 'write_sales', 'write_shop_coupons', 'offline_access'], token_type: 'Bearer',
        server_grant_id: 'private-colorme-grant', server_managed: true },
      client: { client_id: 'fixture-client', authorization_endpoint: 'https://agent.colorme.app/api/auth/oauth2/authorize',
        token_endpoint: 'https://agent.colorme.app/api/auth/oauth2/token' },
    }));
    mocks.mcp.listTools = vi.fn(async () => [
      { name: 'getShop', description: 'Read shop.', input_schema: {} },
      { name: 'updateProduct', description: 'Update product.', input_schema: {} },
      { name: 'unreviewedAction', description: 'Unknown upstream addition.', input_schema: {} },
    ]);
    const transports: any[] = [];
    mocks.mcp.connect = vi.fn(function (this: any) { transports.push(this.__transport); return Promise.resolve(); });
    const registry = await import('../../../../src/main/features/connectors/registry');
    const manager = await import('../../../../src/main/features/connectors/manager');
    const started = manager.beginOAuthConnect(TEST_UID, 'colorme-shop', {});
    await vi.waitFor(() => expect(mocks.events.broadcastOAuthConnectOutcome).toHaveBeenCalledWith(
      expect.objectContaining({ attempt_id: started.attempt_id, result: 'success' }),
    ));
    const stored = registry.load(TEST_UID).connections['colorme-shop'];
    expect(stored.connection_parameters).toBeUndefined();
    expect(stored.tools_cache.map(tool => tool.name)).toEqual(['getShop', 'updateProduct']);
    expect(stored.tools_cache[1].orkas_action_policy).toMatchObject({ risk: 'H', confirmation: 'fresh' });
    await manager.refreshTools(TEST_UID, 'colorme-shop');
    expect(transports).toHaveLength(2);
    expect(transports.every(transport => transport.url === 'https://agent.colorme.app/api/mcp')).toBe(true);
    expect(mocks.dcr.startMcpDcrOAuth).toHaveBeenCalledOnce();
  });

  it('binds NetSuite OAuth and reconnects to the validated account-specific standard SuiteApp', async () => {
    mocks.dcr.startMcpDcrOAuth = vi.fn(async () => ({
      grant: {
        access_token: 'netsuite-access-token',
        refresh_token: null,
        expires_at: Date.now() + 60 * 60 * 1000,
        scopes: [],
        token_type: 'Bearer',
        server_grant_id: 'netsuite-grant-1',
        server_managed: true,
      },
      client: {
        client_id: 'netsuite-client-1',
        authorization_endpoint: 'https://123456-sb1.app.netsuite.com/app/login/oauth2/authorize.nl',
        token_endpoint: 'https://123456-sb1.suitetalk.api.netsuite.com/services/rest/auth/oauth2/v1/token',
      },
    }));
    mocks.mcp.listTools = vi.fn(async () => [
      { name: 'ns_getRecord', description: 'Get a record.', input_schema: {} },
      { name: 'ns_updateRecord', description: 'Update a record.', input_schema: {} },
      { name: 'tenant_custom_tool', description: 'Must stay hidden.', input_schema: {} },
    ]);
    const transports: any[] = [];
    mocks.mcp.connect = vi.fn(function (this: any) {
      transports.push(this.__transport);
      return Promise.resolve();
    });

    const registry = await import('../../../../src/main/features/connectors/registry');
    const manager = await import('../../../../src/main/features/connectors/manager');
    await manager.connectViaOAuth(TEST_UID, 'netsuite', {
      connectionParameters: { account_id: '123456_SB1' },
    });

    expect(mocks.dcr.startMcpDcrOAuth).toHaveBeenCalledWith(
      TEST_UID,
      expect.objectContaining({
        id: 'netsuite',
        transport_template: expect.objectContaining({
          url: 'https://123456-sb1.suitetalk.api.netsuite.com/services/mcp/v1/suiteapp/com.netsuite.mcpstandardtools',
        }),
      }),
      {},
    );
    const stored = registry.load(TEST_UID).connections.netsuite;
    expect(stored.connection_parameters).toEqual({ account_id: '123456_SB1' });
    expect(stored.tools_cache.map((tool) => tool.name)).toEqual(['ns_getRecord', 'ns_updateRecord']);
    expect(stored.tools_cache.find((tool) => tool.name === 'ns_updateRecord')?.orkas_action_policy)
      .toMatchObject({ risk: 'H', confirmation: 'fresh', sensitive_operation: 'business_record' });
    expect(transports.at(-1)?.url).toBe(
      'https://123456-sb1.suitetalk.api.netsuite.com/services/mcp/v1/suiteapp/com.netsuite.mcpstandardtools',
    );

    await manager.refreshTools(TEST_UID, 'netsuite');
    expect(transports.at(-1)?.url).toBe(
      'https://123456-sb1.suitetalk.api.netsuite.com/services/mcp/v1/suiteapp/com.netsuite.mcpstandardtools',
    );
  });

  it('rejects NetSuite endpoint injection synchronously before accepting an OAuth launch', async () => {
    const manager = await import('../../../../src/main/features/connectors/manager');

    expect(() => manager.beginOAuthConnect(TEST_UID, 'netsuite', {
      account_id: 'tenant.evil.example',
    })).toThrow('invalid NetSuite account ID');
    expect(mocks.dcr.startMcpDcrOAuth).not.toHaveBeenCalled();
    expect(mocks.events.broadcastOAuthConnectOutcome).not.toHaveBeenCalled();
  });

  it('keeps an existing PayPal Sandbox grant on its endpoint but rejects new sandbox installs', async () => {
    mocks.dcr.startMcpDcrOAuth = vi.fn(async () => ({
      grant: {
        access_token: 'paypal-sandbox-token',
        refresh_token: null,
        expires_at: Date.now() + 60 * 60 * 1000,
        scopes: [],
        token_type: 'Bearer',
        server_grant_id: 'paypal-sandbox-grant',
        server_managed: true,
      },
      client: {
        client_id: 'paypal-sandbox-client',
        authorization_endpoint: 'https://mcp.sandbox.paypal.com/authorize',
        token_endpoint: 'https://mcp.sandbox.paypal.com/token',
      },
    }));
    mocks.mcp.listTools = vi.fn(async () => [
      { name: 'list_transactions', description: 'List transactions.', input_schema: {} },
    ]);

    const manager = await import('../../../../src/main/features/connectors/manager');
    const registry = await import('../../../../src/main/features/connectors/registry');
    expect(() => manager.beginOAuthConnect(TEST_UID, 'paypal-sandbox'))
      .toThrow('New PayPal connections use production only');
    await expect(manager.connectViaOAuth(TEST_UID, 'paypal-sandbox'))
      .rejects.toThrow('New PayPal connections use production only');
    expect(mocks.dcr.startMcpDcrOAuth).not.toHaveBeenCalled();
    expect(registry.load(TEST_UID).connections['paypal-sandbox']).toBeUndefined();
    await registry.upsert(TEST_UID, {
      id: 'paypal-sandbox', display_name: 'PayPal Sandbox',
      transport: { kind: 'streamable-http', url: 'https://mcp.sandbox.paypal.com/http' },
      enabled_subtools: null, tools_cache: [], tools_cached_at: 0,
      status: { kind: 'error', message: 'connector_reconnect_required', at: 1 },
      created_at: '2026-09-01T00:00:00Z', updated_at: '2026-09-01T00:00:00Z',
    });
    await manager.connectViaOAuth(TEST_UID, 'paypal-sandbox');

    expect(mocks.dcr.startMcpDcrOAuth).toHaveBeenCalledWith(
      TEST_UID,
      expect.objectContaining({
        id: 'paypal-sandbox',
        transport_template: expect.objectContaining({ url: 'https://mcp.sandbox.paypal.com/http' }),
      }),
      {},
    );
    await expect(manager.connectViaOAuth(TEST_UID, 'paypal')).rejects.toThrow(
      'connector_variant_already_installed:paypal-sandbox',
    );
    await manager.refreshTools(TEST_UID, 'paypal-sandbox');
    expect(registry.load(TEST_UID).connections['paypal-sandbox'].transport)
      .toMatchObject({ url: 'https://mcp.sandbox.paypal.com/http' });
  });

  it.each(['square', 'instacart-shopping', 'reloadly', 'walmart-marketplace', 'ebay-seller', 'amazon-seller-central', 'shopee'])(
    'preserves the installed %s sandbox during refresh and rejects a production overwrite before cleanup', async (id) => {
      const manager = await import('../../../../src/main/features/connectors/manager');
      const registry = await import('../../../../src/main/features/connectors/registry');
      mocks.mcp.listTools = vi.fn(async () => [
        { name: 'list_capabilities', description: 'Reviewed actions.', input_schema: {} },
      ]);
      await registry.upsert(TEST_UID, {
        id, display_name: id,
        transport: { kind: 'stdio', command: 'node', args: ['direct-commerce-mcp-server.cjs'] },
        enabled_subtools: null, tools_cache: [], tools_cached_at: 0,
        connection_parameters: { environment: 'sandbox', market: 'us' },
        status: { kind: 'error', message: 'connector_reconnect_required', at: 1 },
        created_at: '2026-09-01T00:00:00Z', updated_at: '2026-09-01T00:00:00Z',
      });
      await manager.refreshTools(TEST_UID, id);
      expect(mocks.localApi.transport).toHaveBeenCalledWith(TEST_UID, expect.objectContaining({ id }),
        expect.objectContaining({ environment: 'sandbox' }));
      const before = registry.load(TEST_UID).connections[id];
      expect(() => manager.beginOAuthConnect(TEST_UID, id, {}))
        .toThrow('Disconnect the existing test connection');
      await expect(manager.connectViaOAuth(TEST_UID, id, { connectionParameters: {} }))
        .rejects.toThrow('Disconnect the existing test connection');
      expect(registry.load(TEST_UID).connections[id]).toEqual(before);
      expect(mocks.localApi.authorize).not.toHaveBeenCalled();
      expect(mocks.localApi.remove).not.toHaveBeenCalled();
      // Explicit disconnect is the recovery boundary; a later installation can use production.
      await manager.removeInstance(TEST_UID, id);
      mocks.localApi.authorize.mockResolvedValue({ environment: 'live' });
      await manager.connectViaOAuth(TEST_UID, id, { connectionParameters: {} });
      expect(registry.load(TEST_UID).connections[id].connection_parameters).toEqual({ environment: 'live' });
    },
  );

  it.each(['feishu', 'dingtalk', 'wecom'].flatMap(id =>
    ['user_cancelled', 'local_cli_authorization_failed'].map(code => [id, code])))(
    'keeps an existing CLI connection usable when additional authorization for %s ends with %s', async (id, code) => {
      mocks.mcp.listTools = vi.fn(async () => [
        { name: 'execute_read', description: 'Read an official action.', input_schema: {} },
      ]);
      const manager = await import('../../../../src/main/features/connectors/manager');
      await manager.connectViaOAuth(TEST_UID, id);
      mocks.localCli.authorize.mockRejectedValueOnce(Object.assign(new Error(code), { code }));
      await expect(manager.connectViaOAuth(TEST_UID, id)).rejects.toMatchObject({ code });
      expect(manager.getInstance(TEST_UID, id)?.status.kind).toBe('connected');
      await manager.callTool(TEST_UID, id, 'execute_read', { action: 'docs.+fetch' });
      expect(mocks.mcp.callTool).toHaveBeenCalledOnce();
    },
  );

  it('persists the first DingTalk connection after a verified partial authorization and keeps it readable', async () => {
    const { createRequire } = await import('node:module');
    const require = createRequire(import.meta.url);
    const auth = require('../../../../bin/local-cli-auth.cjs');
    const permissions = require('../../../../bin/local-cli-permissions.cjs');
    const fixture = require('./fixtures/dingtalk-cli-1.0.61.json').batch_product_not_found;
    const localCli = await import('../../../../src/main/features/connectors/local-cli');
    const env = { ORKAS_LOCAL_CLI_RUNTIME_DIR: localCli.localCliRuntimeDir(TEST_UID, 'dingtalk'),
      ORKAS_LOCAL_CLI_PROFILE: localCli.localCliProfileName(TEST_UID, 'dingtalk') };
    fs.mkdirSync(env.ORKAS_LOCAL_CLI_RUNTIME_DIR, { recursive: true });
    mocks.localCli.authorize.mockImplementationOnce(async () => auth.authorizeDingtalk('', '', auth.MANIFESTS.dingtalk, env, {
      execute: async (args: string[]) => {
        if (args[0] === 'pat') throw Object.assign(new Error('synthetic unsupported product'), {
          exitCode: 1, stderr: JSON.stringify(fixture),
        });
      },
      authorizationReady: () => true,
    }));
    mocks.mcp.listTools = vi.fn(async () => [
      { name: 'execute_read', description: 'Read.', input_schema: {} },
    ]);
    const registry = await import('../../../../src/main/features/connectors/registry');
    const manager = await import('../../../../src/main/features/connectors/manager');
    expect(registry.load(TEST_UID).connections.dingtalk).toBeUndefined();
    await manager.connectViaOAuth(TEST_UID, 'dingtalk');
    expect(registry.load(TEST_UID).connections.dingtalk).toMatchObject({ status: { kind: 'connected' } });
    expect(permissions.readPermissionRequest(env)).toMatchObject({ plan_missing: true, scopes: [], pat_scopes: [] });
    const readable = { content: [{ type: 'text', text: 'read fixture' }] };
    mocks.mcp.callTool.mockResolvedValueOnce(readable);
    expect(await manager.callTool(TEST_UID, 'dingtalk', 'execute_read', { action: 'contact.get' })).toEqual(readable);
    expect(mocks.mcp.callTool).toHaveBeenCalledOnce();
    expect(manager.getInstance(TEST_UID, 'dingtalk')?.status.kind).toBe('connected');
  });

  it.each(['feishu', 'dingtalk', 'wecom'])(
    'keeps %s connected and readable after one business operation is denied', async id => {
      mocks.mcp.listTools = vi.fn(async () => [
        { name: 'execute_high_impact', description: 'Send.', input_schema: {} },
        { name: 'execute_read', description: 'Read.', input_schema: {} },
      ]);
      const manager = await import('../../../../src/main/features/connectors/manager');
      await manager.connectViaOAuth(TEST_UID, id);
      const denial = { isError: true, content: [{ type: 'text', text: JSON.stringify({
        error_code: 'connector_permission_denied', provider_error: { type: 'authorization', recovery: 'reauthorize' },
      }) }] };
      mocks.mcp.callTool.mockResolvedValueOnce(denial);
      expect(await manager.callTool(TEST_UID, id, 'execute_high_impact', { action: 'message.send' })).toEqual(denial);
      expect(manager.getInstance(TEST_UID, id)?.status.kind).toBe('connected');
      const readable = { content: [{ type: 'text', text: 'read fixture' }] };
      mocks.mcp.callTool.mockResolvedValueOnce(readable);
      expect(await manager.callTool(TEST_UID, id, 'execute_read', { action: 'doc.get' })).toEqual(readable);
      expect(mocks.mcp.callTool).toHaveBeenCalledTimes(2);
      expect(manager.getInstance(TEST_UID, id)?.status.kind).toBe('connected');
    },
  );

  it('retains selected tools on CLI reauthorization and lets transfers finish within their own deadline', async () => {
    mocks.mcp.listTools = vi.fn(async () => [
      { name: 'execute_high_impact', description: 'Send a message.', input_schema: {} },
      { name: 'execute_read', description: 'Read.', input_schema: {} },
    ]);
    const manager = await import('../../../../src/main/features/connectors/manager');
    const registry = await import('../../../../src/main/features/connectors/registry');
    const initial = await manager.connectViaOAuth(TEST_UID, 'feishu');
    await registry.upsert(TEST_UID, { ...initial, enabled_subtools: ['execute_high_impact'], created_at: '2026-01-01T00:00:00Z' });
    const recovered = await manager.connectViaOAuth(TEST_UID, 'feishu');
    expect(recovered.enabled_subtools).toEqual(['execute_high_impact']);
    expect(recovered.created_at).toBe('2026-01-01T00:00:00Z');
    const controller = new AbortController();
    await manager.callTool(TEST_UID, 'feishu', 'execute_high_impact', {
      action: 'im.+messages-send', parameters: { file: '/fixture/attachment.md' },
    }, { signal: controller.signal });
    expect(mocks.mcp.callTool).toHaveBeenCalledOnce();
    const options = mocks.mcp.callTool.mock.calls[0][2];
    expect(options.signal).toBe(controller.signal);
    // Local CLI uses the same fixed deadline as all other MCP calls.
    expect(options).toEqual({ signal: controller.signal });
  });

  it('imports a Xero PDF only into its requesting conversation and rejects bogus PDF bytes', async () => {
    mocks.mcp.listTools = vi.fn(async () => [{ name: 'execute_read', description: 'Read invoice.', input_schema: {} }]);
    const manager = await import('../../../../src/main/features/connectors/manager');
    const attachments = await import('../../../../src/main/features/chat_attachments');
    await manager.connectViaOAuth(TEST_UID, 'xero');
    const pdf = Buffer.from('%PDF-1.7\nfixture\n%%EOF');
    let valid = true;
    const staging: string[] = [];
    mocks.mcp.callTool = vi.fn(async (_name, _args, options) => {
      const directory = options.localFileOutputDirectory;
      expect(typeof directory).toBe('string');
      staging.push(directory);
      const body = valid ? pdf : Buffer.from('not PDF');
      fs.writeFileSync(path.join(directory, 'invoice.pdf'), body);
      return { content: [{ type: 'text', text: JSON.stringify({ result: { ok: true,
        data: { saved_path: 'invoice.pdf', size_bytes: body.length, content_type: 'application/pdf' } } }) }] };
    });
    const args = { action: 'invoices.pdf', parameters: { invoice_id: '12345678-1234-1234-1234-123456789abc' } };
    await expect(manager.callTool(TEST_UID, 'xero', 'execute_read', args)).rejects.toThrow(/current conversation/);
    expect(mocks.mcp.callTool).not.toHaveBeenCalled();
    const raw: any = await manager.callTool(TEST_UID, 'xero', 'execute_read', args, { conversationId: 'xero-a' });
    const saved = JSON.parse(raw.content[0].text).result.data.saved_path;
    expect(attachments.resolveAttachmentAbsPath(TEST_UID, 'xero-a', path.basename(saved))).toMatchObject({ ok: true });
    expect(attachments.resolveAttachmentAbsPath(TEST_UID, 'xero-b', path.basename(saved))).toMatchObject({ ok: false });
    expect(fs.readFileSync(saved)).toEqual(pdf);
    valid = false;
    await expect(manager.callTool(TEST_UID, 'xero', 'execute_read', args, { conversationId: 'xero-b' }))
      .rejects.toThrow(/not a valid PDF/);
    expect(staging.every(directory => !fs.existsSync(directory))).toBe(true);
  });

  it('converts WPS download and export results into conversation attachments without exposing signed URLs', async () => {
    const proxy = await import('../../../../src/main/util/proxy-dispatcher');
    vi.spyOn(proxy, 'resolveProxyRouteForUrl').mockResolvedValue({ kind: 'direct' });
    const manager = await import('../../../../src/main/features/connectors/manager');
    const attachments = await import('../../../../src/main/features/chat_attachments');
    const names = ['drive_file_download', 'airpage_export_create', 'airpage_export_get'];
    mocks.mcp.listTools.mockResolvedValue(names.map(name => ({
      name, description: '', input_schema: { type: 'object', properties: { token_type: { enum: ['delegated', 'app'] } } },
    })));
    const url = 'https://files.wps.cn/read?signature=fixture-canary';
    const docx = makeMinimalDocx({ paragraphs: ['WPS download fixture'] });
    const download = vi.spyOn(proxy, 'downloadBinaryWithProxyPolicy').mockResolvedValue({ status: 200, body: docx });
    const receipt = (data: unknown) => ({ content: [{ type: 'text', text: JSON.stringify({ code: 0, data }) }] });
    mocks.mcp.callTool.mockImplementation(async (name: string) => {
      if (name === 'drive_file_get') return receipt({ name: 'Quarterly results.docx' });
      if (name === 'airpage_export_create') return receipt({ task_id: 'task-1', status: 'pending', version: 3, url: '' });
      return receipt({ task_id: 'task-1', status: 'success', version: 3, url });
    });
    await manager.connectViaOAuth(TEST_UID, 'wps365');
    const context = { conversationId: 'wps-download' };
    const file = await manager.callTool(TEST_UID, 'wps365', 'drive_file_download',
      { 'drive-id': 'drive-1', 'file-id': 'file-1', 'with-hash': true }, context);
    expect(mocks.mcp.callTool).toHaveBeenCalledWith('drive_file_get',
      { 'drive-id': 'drive-1', 'file-id': 'file-1', token_type: 'delegated' });
    const created = await manager.callTool(TEST_UID, 'wps365', 'airpage_export_create', { 'file-id': 'file-2' }, context);
    expect(JSON.stringify(created)).toContain('task-1');
    expect(download).toHaveBeenCalledTimes(1);
    const exported = await manager.callTool(TEST_UID, 'wps365', 'airpage_export_get',
      { 'file-id': 'file-2', 'task-id': 'task-1', format: 'docx', version: '3' }, context);
    expect(attachments.listAttachments(TEST_UID, 'wps-download').map(item => item.name).sort())
      .toEqual(['Quarterly results.docx', 'WPS document.docx']);
    expect(JSON.stringify([file, created, exported])).not.toContain('fixture-canary');
    expect(download).toHaveBeenCalledTimes(2);
    const policy = download.mock.calls[0][1];
    expect(policy.validateRedirectUrl?.(new URL('https://files.wps.cn.attacker.example/'))).toBe(false);
    expect(policy.validateRedirectUrl?.(new URL('https://127.0.0.1/'))).toBe(false);

    mocks.mcp.callTool.mockResolvedValueOnce(receipt({ url: 'https://files.wps.cn.attacker.example/unsafe' }));
    await expect(manager.callTool(TEST_UID, 'wps365', 'drive_file_download',
      { 'drive-id': 'drive-1', 'file-id': 'file-1' }, context)).rejects.toThrow(/download address/i);
    expect(download).toHaveBeenCalledTimes(2);
  });

  it('imports downloaded message files into only the calling conversation and keeps their document bytes readable', async () => {
    mocks.mcp.listTools = vi.fn(async () => [{ name: 'execute_write', description: 'Download.', input_schema: {} }]);
    const manager = await import('../../../../src/main/features/connectors/manager');
    const attachments = await import('../../../../src/main/features/chat_attachments');
    const { docxBufferToMarkdown } = await import('../../../../src/main/util/extract-docx');
    await manager.connectViaOAuth(TEST_UID, 'feishu');
    const body = makeMinimalDocx({ paragraphs: ['Cache reuse investigation fixture.'] });
    const directories: string[] = [];
    mocks.mcp.callTool = vi.fn(async (_name, _args, options) => {
      expect(typeof options?.localFileOutputDirectory).toBe('string');
      const directory = options.localFileOutputDirectory;
      directories.push(directory);
      const saved = path.join(directory, 'cache-report.docx');
      fs.writeFileSync(saved, body);
      return { content: [{ type: 'text', text: JSON.stringify({ action: 'im.+messages-resources-download', risk: 'W',
        result: { ok: true, data: { saved_path: saved, size_bytes: body.length } } }) }] };
    });
    const returned: string[] = [];
    for (const conversationId of ['download-a', 'download-a', 'download-b']) {
      const raw: any = await manager.callTool(TEST_UID, 'feishu', 'execute_write', {
        action: 'im.+messages-resources-download', parameters: { message_id: 'om_fixture', file_key: 'file_fixture', type: 'file' },
      }, { conversationId });
      const saved = JSON.parse(raw.content[0].text).result.data.saved_path;
      returned.push(saved);
      const resolved = attachments.resolveAttachmentAbsPath(TEST_UID, conversationId, path.basename(saved));
      expect(resolved).toMatchObject({ ok: true, absPath: saved });
      expect(fs.readFileSync(saved)).toEqual(body);
      expect(await docxBufferToMarkdown(fs.readFileSync(saved))).toContain('Cache reuse investigation fixture');
      expect(attachments.listPendingAttachments(TEST_UID, conversationId)).toEqual([]);
    }
    expect(new Set(returned).size).toBe(3);
    expect(new Set(directories).size).toBe(3);
    expect(directories.every(directory => !fs.existsSync(directory))).toBe(true);
  });

  it.each(['success', 'provider-error', 'throw'])('preserves the download outcome when staging cleanup fails (%s)', async mode => {
    mocks.mcp.listTools = vi.fn(async () => [{ name: 'execute_write', description: 'Download.', input_schema: {} }]);
    const denied = { isError: true, content: [{ type: 'text', text: '{"error_code":"connector_permission_denied"}' }] };
    const original = new Error('MCP tool call timed out');
    let directory = '';
    const realRm = fs.promises.rm;
    const remove = vi.fn(async (target: any, options: any) => {
      if (directory && String(target) === directory) throw new Error('private staging path: ' + directory);
      return realRm(target, options);
    });
    vi.doMock('node:fs/promises', async importOriginal => ({
      ...await importOriginal<typeof import('node:fs/promises')>(), rm: remove,
    }));
    const manager = await import('../../../../src/main/features/connectors/manager');
    const attachments = await import('../../../../src/main/features/chat_attachments');
    await manager.connectViaOAuth(TEST_UID, 'feishu');
    const { default: electronLog } = await import('electron-log/main');
    const records: unknown[][] = [];
    const hook = (message: any) => {
      if (message.scope === 'connectors:local-cli-downloads' && message.level === 'warn') records.push(message.data);
      return message;
    };
    electronLog.hooks.push(hook);
    mocks.mcp.callTool = vi.fn(async (_name, _args, options) => {
      directory = options.localFileOutputDirectory;
      if (mode === 'provider-error') return denied;
      if (mode === 'throw') throw original;
      const saved = path.join(directory, 'download.txt');
      fs.writeFileSync(saved, 'download fixture');
      return { content: [{ type: 'text', text: JSON.stringify({ result: { ok: true,
        data: { saved_path: saved, size_bytes: 16 } } }) }] };
    });
    try {
      const pending = manager.callTool(TEST_UID, 'feishu', 'execute_write', {
        action: 'im.+messages-resources-download',
      }, { conversationId: 'download-cleanup' });
      if (mode === 'throw') await expect(pending).rejects.toBe(original);
      else if (mode === 'provider-error') expect(await pending).toEqual(denied);
      else {
        const raw: any = await pending;
        const saved = JSON.parse(raw.content[0].text).result.data.saved_path;
        expect(fs.readFileSync(saved, 'utf8')).toBe('download fixture');
        expect(attachments.listAttachments(TEST_UID, 'download-cleanup')).toHaveLength(1);
        expect(attachments.listPendingAttachments(TEST_UID, 'download-cleanup')).toEqual([]);
      }
      expect(records).toEqual([['temporary download cleanup failed', { error: {
        message_hash: expect.stringMatching(/^[a-f0-9]{12}$/),
        message_chars: ('private staging path: ' + directory).length,
      } }]]);
      expect(JSON.stringify(records)).not.toContain(directory);
      expect(mocks.mcp.callTool).toHaveBeenCalledOnce();
      expect(remove).toHaveBeenCalledWith(directory, expect.objectContaining({ recursive: true, force: true }));
      if (mode !== 'success') expect(attachments.listAttachments(TEST_UID, 'download-cleanup')).toEqual([]);
    } finally {
      const hookIndex = electronLog.hooks.indexOf(hook);
      if (hookIndex >= 0) electronLog.hooks.splice(hookIndex, 1);
      vi.doUnmock('node:fs/promises');
      if (directory) await realRm(directory, { recursive: true, force: true });
    }
  });

  it.each(['outside', 'symlink', 'hardlink', 'directory', 'missing', 'no-receipt', 'wrong-size', 'unsupported', 'cancel', 'timeout', 'provider-error'])(
    'does not publish an unsafe or incomplete download (%s), cleans staging and never replays', async mode => {
      mocks.mcp.listTools = vi.fn(async () => [{ name: 'execute_write', description: 'Download.', input_schema: {} }]);
      const manager = await import('../../../../src/main/features/connectors/manager');
      const attachments = await import('../../../../src/main/features/chat_attachments');
      await manager.connectViaOAuth(TEST_UID, 'feishu');
      const outside = path.join(tmpDir, 'private.txt');
      fs.writeFileSync(outside, 'private');
      const controller = new AbortController();
      let directory = '';
      const denied = { isError: true, content: [{ type: 'text', text: '{"error_code":"connector_permission_denied"}' }] };
      mocks.mcp.callTool = vi.fn(async (_name, _args, options) => {
        expect(typeof options?.localFileOutputDirectory).toBe('string');
        directory = options.localFileOutputDirectory;
        let saved = path.join(directory, mode === 'unsupported' ? 'payload.exe' : 'download.txt');
        if (mode === 'outside') saved = outside;
        else if (mode === 'symlink') fs.symlinkSync(outside, saved);
        else if (mode === 'hardlink') fs.linkSync(outside, saved);
        else if (mode === 'directory') fs.mkdirSync(saved);
        else if (mode === 'missing') { /* A success receipt without file bytes must fail. */ }
        else fs.writeFileSync(saved, 'private');
        if (mode === 'timeout') throw new Error('MCP tool call timed out');
        if (mode === 'cancel') controller.abort();
        if (mode === 'provider-error') return denied;
        if (mode === 'no-receipt') return { content: [{ type: 'text', text: 'done' }] };
        return { content: [{ type: 'text', text: JSON.stringify({ result: { ok: true,
          data: { saved_path: saved, size_bytes: mode === 'wrong-size' ? 1 : 7 } } }) }] };
      });
      const pending = manager.callTool(TEST_UID, 'feishu', 'execute_write', {
        action: 'im.+messages-resources-download', parameters: { message_id: 'om_fixture', file_key: 'file_fixture', type: 'file' },
      }, { conversationId: 'download-failure', signal: controller.signal });
      if (mode === 'provider-error') expect(await pending).toEqual(denied);
      else {
        const error = await pending.catch(error => error);
        expect(error).toBeInstanceOf(Error);
        expect(error.message).toMatch(/download|cancelled|timed out/);
        expect(error.message).not.toContain(directory);
        expect(error.message).not.toContain(outside);
        if (mode === 'cancel') expect(error.code).toBe('E_TOOL_CALL_CANCELLED');
      }
      expect(mocks.mcp.callTool).toHaveBeenCalledOnce();
      expect(directory).not.toBe('');
      expect(fs.existsSync(directory)).toBe(false);
      expect(attachments.listAttachments(TEST_UID, 'download-failure')).toEqual([]);
      expect(fs.readFileSync(outside, 'utf8')).toBe('private');
    },
  );

  it('requires host conversation context before requesting a message download', async () => {
    mocks.mcp.listTools = vi.fn(async () => [{ name: 'execute_write', description: 'Download.', input_schema: {} }]);
    const manager = await import('../../../../src/main/features/connectors/manager');
    await manager.connectViaOAuth(TEST_UID, 'feishu');
    await expect(manager.callTool(TEST_UID, 'feishu', 'execute_write', { action: 'im.+messages-resources-download' }))
      .rejects.toThrow('conversation');
    expect(mocks.mcp.callTool).not.toHaveBeenCalled();
  });

  it('keeps legacy standalone Lark installs mutually exclusive with the unified Feishu entry', async () => {
    mocks.mcp.listTools = vi.fn(async () => [
      { name: 'execute_read', description: 'Read an official action.', input_schema: {} },
    ]);
    const manager = await import('../../../../src/main/features/connectors/manager');

    await manager.connectViaOAuth(TEST_UID, 'lark');

    await expect(manager.connectViaOAuth(TEST_UID, 'feishu')).rejects.toThrow(
      'connector_variant_already_installed:lark',
    );
    expect(mocks.localCli.authorize).toHaveBeenCalledTimes(1);
  });

  it('authorizes, provisions, reconnects and removes an official local-CLI connector without an OAuth grant', async () => {
    mocks.mcp.listTools = vi.fn(async () => [
      { name: 'execute_read', description: 'Read an official action.', input_schema: {} },
      { name: 'execute_write', description: 'Write an official action.', input_schema: {} },
      { name: 'raw_cli', description: 'Must stay hidden.', input_schema: {} },
    ]);
    const registry = await import('../../../../src/main/features/connectors/registry');
    const manager = await import('../../../../src/main/features/connectors/manager');

    await manager.connectViaOAuth(TEST_UID, 'wecom');

    expect(mocks.localCli.authorize).toHaveBeenCalledWith(
      TEST_UID,
      expect.objectContaining({ id: 'wecom', auth_mode: 'local_cli' }),
    );
    const stored = registry.load(TEST_UID).connections.wecom;
    expect(stored.oauth_grant).toBeUndefined();
    expect(stored.tools_cache).toEqual([
      expect.objectContaining({
        name: 'execute_read',
        orkas_action_policy: expect.objectContaining({ risk: 'R', confirmation: 'none' }),
      }),
      expect.objectContaining({
        name: 'execute_write',
        orkas_action_policy: expect.objectContaining({ risk: 'W', confirmation: 'preview' }),
      }),
    ]);

    await manager.refreshTools(TEST_UID, 'wecom');
    expect(mocks.localCli.transport).toHaveBeenCalledTimes(3);
    let releaseLogout!: () => void;
    mocks.localCli.remove = vi.fn(() => new Promise<void>((resolve) => { releaseLogout = resolve; }));
    const removal = manager.removeInstance(TEST_UID, 'wecom');
    try {
      await vi.waitFor(() => expect(mocks.localCli.remove).toHaveBeenCalledOnce());
      expect(registry.load(TEST_UID).connections.wecom).toBeDefined();
    } finally {
      releaseLogout();
      await removal;
    }
    expect(registry.load(TEST_UID).connections.wecom).toBeUndefined();
    expect(mocks.localCli.remove).toHaveBeenCalledWith(
      TEST_UID,
      expect.objectContaining({ id: 'wecom' }),
    );
  });

  it.each(['mercado-libre-global-selling', 'tiktok-shop'])('retains the previous %s binding and credentials when reauthorization is cancelled', async id => {
    const registry = await import('../../../../src/main/features/connectors/registry');
    const manager = await import('../../../../src/main/features/connectors/manager');
    const binding = id === 'tiktok-shop' ? { shop_id: '12345', region: 'us' } : { user_id: '12345' };
    mocks.localApi.authorize = vi.fn(async () => binding);
    mocks.mcp.listTools = vi.fn(async () => [{ name: 'execute_read', description: 'Read', input_schema: {} }]);
    await manager.connectViaOAuth(TEST_UID, id, { connectionParameters: {} });
    const previous = registry.load(TEST_UID).connections[id];
    mocks.localApi.authorize = vi.fn(async () => { throw Object.assign(new Error('Cancelled'), { code: 'user_cancelled' }); });
    mocks.localApi.remove.mockClear();
    await expect(manager.connectViaOAuth(TEST_UID, id, { connectionParameters: {} })).rejects.toMatchObject({ code: 'user_cancelled' });
    expect(mocks.localApi.authorize).toHaveBeenCalledWith(TEST_UID, expect.objectContaining({ id }), {}, expect.objectContaining({ existingBinding: binding }));
    expect(mocks.localApi.remove).not.toHaveBeenCalled();
    expect(registry.load(TEST_UID).connections[id]).toEqual(previous);
  });

  it('retains the installed WooCommerce store when a replacement authorization is cancelled', async () => {
    const registry = await import('../../../../src/main/features/connectors/registry');
    const manager = await import('../../../../src/main/features/connectors/manager');
    mocks.localApi.authorize = vi.fn(async () => ({ store_url: 'https://shop.example.com' }));
    mocks.mcp.listTools = vi.fn(async () => [{ name: 'execute_read', description: 'Read', input_schema: {} }]);
    await manager.connectViaOAuth(TEST_UID, 'woocommerce', { connectionParameters: {} });
    const previous = registry.load(TEST_UID).connections.woocommerce;
    mocks.localApi.authorize = vi.fn(async () => { throw Object.assign(new Error('Cancelled'), { code: 'user_cancelled' }); });
    mocks.localApi.remove.mockClear();
    await expect(manager.connectViaOAuth(TEST_UID, 'woocommerce', { connectionParameters: {} })).rejects.toMatchObject({ code: 'user_cancelled' });
    expect(mocks.localApi.remove).not.toHaveBeenCalled();
    expect(registry.load(TEST_UID).connections.woocommerce).toEqual(previous);
  });

  it('keeps direct-commerce credentials device-local across connect, refresh, list, and removal', async () => {
    const liveTransports: any[] = [];
    mocks.mcp.connect = vi.fn(function (this: any) {
      liveTransports.push(this.__transport);
      return Promise.resolve();
    });
    mocks.mcp.listTools = vi.fn(async () => [
      { name: 'list_capabilities', description: 'Reviewed actions.', input_schema: {} },
      { name: 'execute_read', description: 'Read.', input_schema: {} },
      { name: 'execute_high_impact', description: 'Financial.', input_schema: {} },
      { name: 'unreviewed_raw_request', description: 'Must stay hidden.', input_schema: {} },
    ]);
    const registry = await import('../../../../src/main/features/connectors/registry');
    const manager = await import('../../../../src/main/features/connectors/manager');
    const raw = {
      shop_domain: 'merchant.myshopify.com',
      client_id: 'shopify-client',
      client_secret: 'shopify-client-secret',
    };

    await manager.connectViaOAuth(TEST_UID, 'shopify-admin', { connectionParameters: raw, attemptId: 'direct-api-attempt' });

    expect(mocks.localApi.authorize).toHaveBeenCalledWith(
      TEST_UID,
      expect.objectContaining({ id: 'shopify-admin', auth_mode: 'local_api' }),
      raw,
      { attemptId: 'direct-api-attempt' },
    );
    const stored = registry.load(TEST_UID).connections['shopify-admin'];
    expect(stored.oauth_grant).toBeUndefined();
    expect(stored.connection_parameters).toEqual({ shop_domain: 'merchant.myshopify.com' });
    expect(JSON.stringify(stored)).not.toContain('shopify-client');
    expect(JSON.stringify(stored)).not.toContain('shopify-client-secret');
    expect(stored.transport.kind === 'stdio' ? stored.transport.env : undefined).toBeUndefined();
    expect(stored.tools_cache.map((tool) => tool.name)).toEqual([
      'list_capabilities', 'execute_read', 'execute_high_impact',
    ]);
    expect(stored.tools_cache.find((tool) => tool.name === 'execute_high_impact')?.orkas_action_policy)
      .toMatchObject({ risk: 'H', confirmation: 'fresh' });
    expect(liveTransports.at(-1)?.env).toMatchObject({
      ORKAS_LOCAL_API_CREDENTIAL_KEY: 'device-only-key',
      ORKAS_LOCAL_API_METADATA_JSON: JSON.stringify({ shop_domain: 'merchant.myshopify.com' }),
    });

    await manager.refreshTools(TEST_UID, 'shopify-admin');
    const refreshed = registry.load(TEST_UID).connections['shopify-admin'];
    expect(refreshed.transport.kind === 'stdio' ? refreshed.transport.env : undefined).toBeUndefined();
    expect(JSON.stringify(refreshed)).not.toContain('device-only-key');

    mocks.localApi.hasAuthorization.mockReturnValue(false);
    expect(manager.listInstances(TEST_UID).find((item) => item.id === 'shopify-admin')?.status)
      .toMatchObject({ kind: 'error', message: 'local_api_credentials_missing:shopify-admin' });
    expect(registry.load(TEST_UID).connections['shopify-admin'].status.kind).toBe('connected');

    await manager.removeInstance(TEST_UID, 'shopify-admin');
    expect(mocks.localApi.remove).toHaveBeenCalledWith(
      TEST_UID,
      expect.objectContaining({ id: 'shopify-admin' }),
    );
  });

});
