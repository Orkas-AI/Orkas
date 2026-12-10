import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { findCatalogEntry } from '../../../../src/main/features/connectors/catalog';

const require = createRequire(import.meta.url);

describe('official reporting and collaboration connectors', () => {
  it('offers Square sign-in and an existing seller token under the same catalog card', () => {
    const square = findCatalogEntry('square');
    expect(square?.auth_mode).toBe('local_api');
    expect(square?.connection_variants?.map(variant => variant.catalog_id)).toEqual(['square-oauth', 'square']);
    expect(findCatalogEntry('square-oauth')).toMatchObject({
      catalog_parent_id: 'square', auth_mode: 'mcp_dcr',
      oauth_resource_url: 'https://mcp.squareup.com/mcp',
      transport_template: { kind: 'stdio', oauth_env_key: 'ORKAS_SQUARE_MCP_ACCESS_TOKEN' },
    });
  });

  it.each([
    ['resend', 'https://mcp.resend.com/mcp', ['list-emails', 'get-email', 'list-templates'], 'create-api-key'],
    ['posthog', 'https://mcp.posthog.com/mcp', ['projects-get', 'query-trends', 'query-error-tracking-issues-list'], 'feature-flag-roll-out-to-everyone'],
    ['vercel', 'https://mcp.vercel.com', ['list_projects', 'list_deployments', 'get_runtime_logs'], 'web_fetch_vercel_url'],
  ])('connects %s directly with reviewed operations and no Composio metering', (id, url, tools, disallowed) => {
    const entry = findCatalogEntry(id);
    expect(entry).toMatchObject({ auth_mode: 'mcp_dcr', transport_template: { kind: 'streamable-http', url } });
    expect(entry?.allowed_tools).toEqual(expect.arrayContaining(tools));
    expect(entry?.allowed_tools).not.toContain(disallowed);
    expect(Object.keys(entry?.tool_policies ?? {}).sort()).toEqual(entry?.allowed_tools?.slice().sort());
    expect(entry?.usage_metering).toBeUndefined();
    if (id === 'resend') expect(entry?.tool_policies?.['send-email']?.risk).toBe('H');
  });

  it('connects TikTok Ads directly with the published OAuth scope and covers the report families', () => {
    const entry = findCatalogEntry('tiktok-ads');
    expect(entry).toMatchObject({
      auth_mode: 'mcp_dcr', required_oauth_scopes: ['mcp:tt4b'],
      transport_template: {
        kind: 'streamable-http', url: 'https://business-api.tiktok.com/open_mcp/tt-ads-mcp-flat',
        oauth_header_key: 'Authorization',
      },
    });
    expect(entry?.allowed_tools).toEqual(expect.arrayContaining([
      'advertiser_info_get', 'campaign_get', 'adgroup_get', 'ad_get',
      'report_integrated_get', 'creative_report_get', 'report_video_performance_get',
      'smart_plus_campaign_get', 'smart_plus_material_report_overview_run',
      'smart_plus_material_report_breakdown_run', 'gmv_max_report_get',
      'dmp_custom_audience_list_get', 'pixel_list_get',
      'report_task_create', 'report_task_check', 'report_task_download', 'report_task_cancel',
    ]));
    for (const name of ['campaign_create', 'adgroup_create', 'ad_create']) {
      expect(entry?.tool_policies?.[name]).toMatchObject({ risk: 'W', confirmation: 'preview' });
    }
    for (const name of ['ad_update', 'adgroup_update']) {
      expect(entry?.tool_policies?.[name]).toMatchObject({ risk: 'H', confirmation: 'fresh' });
    }
    for (const name of ['campaign_status_update', 'adgroup_status_update', 'ad_status_update',
      'adgroup_budget_update', 'bc_member_get']) {
      expect(entry?.allowed_tools).not.toContain(name);
    }
    expect(Object.keys(entry?.tool_policies ?? {}).sort()).toEqual(entry?.allowed_tools?.slice().sort());
    expect(entry?.tool_policies?.report_task_create).toMatchObject({ risk: 'W', confirmation: 'preview' });
    expect(entry?.tool_policies?.report_task_cancel).toMatchObject({ risk: 'W', confirmation: 'preview' });
    expect(entry?.tool_policies?.pixel_list_get?.risk).toBe('R');
    expect(entry?.usage_metering).toBeUndefined();
  });

  it.each([
    ['resend', {
      'list-contacts': 'R', 'list-contact-segments': 'R', 'list-contact-topics': 'R',
      'list-broadcasts': 'R', 'get-broadcast': 'R', 'list-inbox-drafts': 'R',
      'create-template': 'W', 'update-template': 'W', 'create-inbox-draft': 'W',
      'publish-template': 'H', 'send-broadcast': 'H', 'send-inbox-draft': 'H',
      'cancel-email': 'H', 'remove-contact': 'D', 'remove-template': 'D',
    }, ['get-log', 'list-api-keys', 'create-api-key', 'create-webhook', 'list-oauth-grants']],
    ['posthog', {
      'query-paths': 'R', 'query-lifecycle': 'R', 'query-stickiness': 'R',
      'experiment-health-get': 'R', 'feature-flag-get-definition-by-key': 'R',
      'dashboard-create': 'W', 'insight-update': 'W', 'experiment-launch': 'H', 'feature-flag-disable': 'H',
      'dashboard-delete': 'D',
    }, ['feature-flag-roll-out-to-everyone', 'feature-flags-bulk-delete-create']],
    ['vercel', {
      'get_deployment_build_logs': 'R', 'list_deployment_events': 'R',
      'list_project_domains': 'R', 'get_project_domain': 'R', 'get_domain_config': 'R',
      'create_deployment': 'H', 'cancel_deployment': 'H',
    }, ['buy_domains', 'web_fetch_vercel_url', 'get_access_to_vercel_url', 'upload_file']],
  ] as const)('enables complete common workflows for %s with review at the mutating steps', (id, actions, blocked) => {
    const entry = findCatalogEntry(id);
    const confirmations = { R: 'none', W: 'preview', H: 'fresh', D: 'destructive' };
    for (const [action, risk] of Object.entries(actions)) {
      expect(entry?.allowed_tools).toContain(action);
      expect(entry?.tool_policies?.[action]).toMatchObject({ risk, confirmation: confirmations[risk] });
    }
    for (const action of blocked) expect(entry?.allowed_tools).not.toContain(action);
  });

  it('keeps PostHog reporting available separately from production changes', () => {
    const entry = findCatalogEntry('posthog')!;
    expect(entry.required_oauth_scopes).not.toContain('feature_flag:write');
    expect(entry.tool_policies?.['query-funnel']?.oauth_scopes).toBeUndefined();
    expect(entry.tool_policies?.['feature-flag-disable']?.oauth_scopes).toEqual(['feature_flag:write']);
    expect(entry.tool_policies?.['experiment-launch']?.oauth_scopes)
      .toEqual(['experiment:write', 'feature_flag:write']);
    expect(entry.tool_policies?.['insight-update']?.oauth_scopes).toEqual(['insight:write']);
  });

  it('keeps all SharePoint Graph actions discoverable and backed by the delegated server grant', () => {
    const entry = findCatalogEntry('sharepoint');
    const { TOOLS } = require('../../../../bin/sharepoint-graph-mcp-server.cjs');
    expect(entry).toMatchObject({
      auth_mode: 'server_bridge', oauth: { provider_id: 'sharepoint' },
      required_oauth_scopes: ['Sites.Read.All'],
      transport_template: {
        kind: 'stdio', args: ['${ORKAS_PC_DIR}/bin/sharepoint-graph-mcp-server.cjs'],
        oauth_env_key: 'SHAREPOINT_ACCESS_TOKEN', proxy_target_url: 'https://graph.microsoft.com/v1.0',
      },
    });
    expect(entry?.allowed_tools?.slice().sort()).toEqual(
      TOOLS.map((tool: { name: string }) => tool.name).sort(),
    );
    expect(Object.values(entry?.tool_policies ?? {}).every(policy => policy.risk === 'R')).toBe(true);
  });
});
