import { describe, expect, it, vi } from 'vitest';

import {
  buildConnectorSetupTool,
  connectorSetupKind,
  inspectConnectorSetup,
} from '../../../../src/main/features/group_chat/connector_setup_tool';
import { CONNECTOR_CATALOG } from '../../../../src/main/features/connectors/catalog';
import shopifyRequirements from '../../../../bin/shopify-setup-requirements.cjs';
import { connectorSetupGuidance } from '../../../../src/main/features/connector_setup_context';
import type {
  CatalogEntry,
  ConnectorInstance,
} from '../../../../src/main/features/connectors/types';

function entry(overrides: Partial<CatalogEntry> = {}): CatalogEntry {
  return {
    id: 'xiaohongshu-seller',
    setup_guide_id: 'xiaohongshu-ark',
    display_name: 'Xiaohongshu Seller',
    display_name_zh: '小红书电商',
    display_name_en: 'Xiaohongshu Seller',
    category: 'commerce',
    description_zh: '连接小红书店铺。',
    description_en: 'Connect a Xiaohongshu shop.',
    auth_mode: 'local_api',
    local_api: { provider: 'xiaohongshu_ark' },
    connection_setup: {
      requirement: 'provider_application',
      instructions_zh: '先申请并通过平台对接测试。',
      instructions_en: 'Apply and complete the provider integration test first.',
      guide_url: 'https://school.xiaohongshu.com/en/open/quick-start/how-to-get-app-key.html',
      guide_label_zh: '查看官方指南',
      guide_label_en: 'Open the official guide',
      fields: [
        {
          key: 'app_key',
          input: 'text',
          storage: 'credential',
          required: true,
          format: 'app_key',
          label_zh: 'App Key',
          label_en: 'App Key',
          help_zh: '从平台复制。',
          help_en: 'Copy from the provider.',
        },
        {
          key: 'app_secret',
          input: 'secret',
          storage: 'credential',
          required: true,
          format: 'secret',
          label_zh: 'App Secret',
          label_en: 'App Secret',
        },
      ],
    },
    allowed_tools: [],
    transport_template: { kind: 'stdio', command: 'connector-adapter', args: [] },
    ...overrides,
  };
}

function instance(overrides: Partial<ConnectorInstance> = {}): ConnectorInstance {
  return {
    id: 'xiaohongshu-seller',
    display_name: 'private shop label',
    transport: { kind: 'stdio', command: 'connector-adapter', args: [] },
    enabled_subtools: null,
    tools_cache: [],
    tools_cached_at: 0,
    status: { kind: 'error', message: 'provider secret error detail', at: 1 },
    oauth_grant: {
      access_token: 'secret-access-token',
      refresh_token: 'secret-refresh-token',
      expires_at: null,
      scopes: [],
      token_type: 'Bearer',
      account_label: 'private@example.com',
    },
    created_at: '2026-09-07T00:00:00.000Z',
    updated_at: '2026-09-07T00:00:00.000Z',
    ...overrides,
  };
}

async function run(
  tool: ReturnType<typeof buildConnectorSetupTool>,
  input: Record<string, unknown>,
): Promise<{ result: Record<string, any>; isError?: boolean }> {
  const output = await tool.execute(input, {} as never);
  return {
    result: JSON.parse(String(output.content)),
    ...(output.isError ? { isError: true } : {}),
  };
}

describe('connector_setup', () => {
  it.each(['oauth', 'extra_configuration'] as const)('advertises show and refuses retired start without effects for %s', async kind => {
    const candidate = kind === 'oauth' ? CONNECTOR_CATALOG.find(item => item.id === 'github')! : entry();
    const instances: ConnectorInstance[] = [];
    const receipts: Record<string, any>[] = [];
    for (const operation of ['show']) {
      const stageConfigure = vi.fn(() => ({ ok: true as const }));
      const bindAssistance = vi.fn(async () => {});
      const openGuide = vi.fn(async () => ({ ok: true }));
      const options = { uid: 'u1', language: 'en' as const, stageConfigure, bindAssistance, openGuide,
        dependencies: { catalog: () => [candidate], instances: () => instances,
          enabledSnapshot: () => ({ connectors: {} }) } };
      const tool = buildConnectorSetupTool(options);
      const advertised = (tool.inputSchema as any).properties.operation;
      expect(advertised.enum).toContain('show');
      expect(advertised.enum).not.toContain('start');
      expect(advertised.description).toContain('does not connect or authorize');
      const shown = await run(tool, { operation, connector_id: candidate.id });
      expect(shown.isError).toBeUndefined();
      expect(shown.result).toMatchObject({ ok: true, operation, status: 'setup_card_staged' });
      expect(stageConfigure).toHaveBeenCalledExactlyOnceWith(candidate.id);
      expect(bindAssistance).toHaveBeenCalledTimes(kind === 'oauth' ? 0 : 1);
      expect(openGuide).toHaveBeenCalledTimes(kind === 'oauth' ? 0 : 1);
      const { operation: _operation, ...receipt } = shown.result;
      receipts.push(receipt);
      expect((await run(tool, { operation: 'status', connector_id: candidate.id })).result.connection)
        .toMatchObject({ configured: false, status: 'not_configured' });
      expect(instances).toEqual([]);
      stageConfigure.mockClear();
      const unavailable = buildConnectorSetupTool({ ...options, dependencies: {
        ...options.dependencies, catalog: () => [{ ...candidate, availability: 'visible_disabled' as const }],
      } });
      expect((await run(unavailable, { operation, connector_id: candidate.id })).isError).toBe(true);
      expect(stageConfigure).not.toHaveBeenCalled();
    }
    const stageConfigure = vi.fn(() => ({ ok: true as const }));
    const tool = buildConnectorSetupTool({ uid: 'u1', language: 'en', stageConfigure,
      dependencies: { catalog: () => [candidate], instances: () => instances, enabledSnapshot: () => ({ connectors: {} }) } });
    expect((await run(tool, { operation: 'start', connector_id: candidate.id })).isError).toBe(true);
    expect(stageConfigure).not.toHaveBeenCalled();
  });

  it('finds unconfigured Taobao in the built-in catalog without granting callable access', async () => {
    const stageConfigure = vi.fn(() => ({ ok: true as const }));
    const tool = buildConnectorSetupTool({
      uid: 'u1', language: 'zh', stageConfigure,
      dependencies: { catalog: () => CONNECTOR_CATALOG, instances: () => [],
        enabledSnapshot: () => ({ connectors: {} }) },
    });
    const searched = await run(tool, { operation: 'search', query: '淘宝' });
    expect(searched.result.results).toContainEqual(expect.objectContaining({
      connector_id: 'taobao-tmall-seller', setup_type: 'merchant_application',
      requires_extra_configuration: true, configured: false, status: 'not_configured', can_start: true,
    }));
    expect(stageConfigure).not.toHaveBeenCalled();
    const missing = await run(tool, { operation: 'search', query: 'no-such-catalog-service' });
    expect(missing.result.results).toEqual([]);
    expect(stageConfigure).not.toHaveBeenCalled();
  });

  it.each([
    ['es', ['pedidos', 'facturas', 'inventario', 'informes']],
    ['fr', ['commandes', 'factures', 'stocks', 'rapports']],
    ['ko', ['주문', '청구서', '재고', '보고서']],
    ['de', ['Bestellungen', 'Rechnungen', 'Lagerbestand', 'Berichte']],
    ['ru', ['заказы', 'счета', 'запасы', 'отчёты']],
    ['it', ['ordini', 'fatture', 'scorte', 'rapporti']],
  ] as const)('discovers connector families from authored %s descriptions and variant copy without starting setup', async (language, queries) => {
    const stageConfigure = vi.fn(() => ({ ok: true as const }));
    const catalog = [
      entry({ id: 'direct', [`description_${language}`]: queries[0] }),
      entry({ id: 'related-parent' }),
      entry({ id: 'related-child', catalog_parent_id: 'related-parent', [`description_${language}`]: queries[1] }),
      entry({ id: 'variant-parent', connection_variants: [{
        catalog_id: 'variant-child', label_zh: '子连接', label_en: 'Child connection',
        [`label_${language}`]: queries[2], [`description_${language}`]: queries[3],
      }] }),
    ];
    const tool = buildConnectorSetupTool({
      uid: 'u1', language, stageConfigure,
      dependencies: { catalog: () => catalog, instances: () => [], enabledSnapshot: () => ({ connectors: {} }) },
    });
    for (const [query, expectedId] of [
      [queries[0], 'direct'], [queries[1], 'related-parent'],
      [queries[2], 'variant-parent'], [queries[3], 'variant-parent'],
    ]) {
      const output = await run(tool, { operation: 'search', query });
      expect(output.result.results.map((item: { connector_id: string }) => item.connector_id)).toEqual([expectedId]);
    }
    expect(stageConfigure).not.toHaveBeenCalled();
  });

  // Queries below are verbatim from a live onboarding run (2026-09-29) against the real catalog.
  function builtInSearchTool() {
    const stageConfigure = vi.fn(() => ({ ok: true as const }));
    const tool = buildConnectorSetupTool({
      uid: 'u1', language: 'zh', stageConfigure,
      dependencies: { catalog: () => CONNECTOR_CATALOG, instances: () => [],
        enabledSnapshot: () => ({ connectors: {} }) },
    });
    const search = async (query: string) => (await run(tool, { operation: 'search', query }))
      .result.results as Array<{ connector_id: string; name: string; matched_terms?: string[] }>;
    return { search, stageConfigure };
  }

  it('finds Atomic Mail by name or inbox search without starting authorization', async () => {
    const { search, stageConfigure } = builtInSearchTool();
    expect((await search('Atomic Mail'))[0]).toMatchObject({
      connector_id: 'atomicmail', setup_type: 'one_click_oauth', requires_extra_configuration: false,
    });
    for (const query of ['inbox', '收件箱']) {
      expect((await search(query)).map(item => item.connector_id)).toContain('atomicmail');
    }
    expect(stageConfigure).not.toHaveBeenCalled();
  });

  it('offers mail-capable Microsoft access when Outlook or a mailbox is named, without renaming the card', async () => {
    const { search, stageConfigure } = builtInSearchTool();
    // The general Outlook entry reads profile, contacts, settings and tasks, not mail.
    const outlook = await search('Outlook');
    expect(outlook.map((item) => item.connector_id)).toEqual(expect.arrayContaining(['outlook', 'm365-mail']));
    expect(outlook.find((item) => item.connector_id === 'm365-mail')?.name).toBe('Microsoft 365 Mail');
    expect(outlook.some((item) => item.matched_terms)).toBe(false);
    const mailbox = (await search('邮箱')).map((item) => item.connector_id);
    expect(mailbox).toEqual(expect.arrayContaining(['gmail', 'm365-mail']));
    expect(stageConfigure).not.toHaveBeenCalled();
  });

  it('returns mailbox capabilities before staging cards for the reproduced onboarding query', async () => {
    const { search, stageConfigure } = builtInSearchTool();
    const candidates = await search('email inbox Gmail Outlook email reading and management');
    expect(candidates.slice(0, 3)).toEqual([
      expect.objectContaining({ connector_id: 'gmail', description: '读 / 发邮件、整理收件箱。' }),
      expect.objectContaining({ connector_id: 'm365-mail', description: '搜索、读取、撰写和发送 Microsoft 365 邮件。' }),
      expect.objectContaining({
        connector_id: 'outlook',
        name: 'Outlook 联系人与任务',
        description: '读取 Outlook 个人资料、联系人、邮箱设置和任务。 Cannot read email messages.',
        matched_terms: ['outlook', 'and'],
      }),
    ]);
    expect(candidates.length).toBeLessThanOrEqual(8);
    expect(stageConfigure).not.toHaveBeenCalled();
  });

  it('names the non-mail Outlook entry by its scope so it is not taken for mail access', async () => {
    for (const [language, expected] of [['zh', 'Outlook 联系人与任务'], ['en', 'Outlook Contacts & Tasks'], ['ja', 'Outlook Contacts & Tasks']] as const) {
      const tool = buildConnectorSetupTool({
        uid: 'u1', language, stageConfigure: vi.fn(() => ({ ok: true as const })),
        dependencies: { catalog: () => CONNECTOR_CATALOG, instances: () => [], enabledSnapshot: () => ({ connectors: {} }) },
      });
      const results = (await run(tool, { operation: 'search', query: 'Outlook' })).result.results as Array<{ connector_id: string; name: string }>;
      expect(results.find((item) => item.connector_id === 'outlook')?.name, language).toBe(expected);
      expect(results.find((item) => item.connector_id === 'm365-mail')?.name, language).toBe('Microsoft 365 Mail');
    }
    // The stable fallback name, used by installed instances and older data, is unchanged.
    expect(CONNECTOR_CATALOG.find((entry) => entry.id === 'outlook')?.display_name).toBe('Outlook');
  });

  it.each([
    ['email Gmail Outlook 邮箱', ['gmail', 'outlook', 'm365-mail']],
    ['Outlook Microsoft 365 mail calendar', ['m365-mail', 'outlook']],
    ['Feishu 文档 日历 消息 企业协作', ['feishu']],
    ['Notion documents workspace', ['notion']],
    ['GitHub repositories issues pull requests', ['github']],
  ])('ranks named services first when no connector contains every word of %s', async (query, named) => {
    const { search, stageConfigure } = builtInSearchTool();
    const results = await search(query);
    expect(results.slice(0, named.length).map((item) => item.connector_id).sort()).toEqual([...named].sort());
    for (const item of results) {
      expect(item.matched_terms?.length).toBeGreaterThan(0);
      expect(item.matched_terms!.every((term) => query.toLocaleLowerCase().split(/\s+/).includes(term))).toBe(true);
    }
    expect(stageConfigure).not.toHaveBeenCalled();
  });

  it('keeps precise and empty searches unchanged when the any-term fallback does not apply', async () => {
    const { search } = builtInSearchTool();
    // Every word matches one connector: no fallback candidates are mixed in.
    expect(await search('飞书 Lark')).toEqual([expect.objectContaining({ connector_id: 'feishu' })]);
    expect((await search('飞书 Lark'))[0]).not.toHaveProperty('matched_terms');
    // A single unknown service name is still an empty result, not a guess.
    expect(await search('twitter')).toEqual([]);
    // Several words that match nothing stay empty too.
    expect(await search('qzxv wkjp')).toEqual([]);
  });

  it('keeps hidden child entries out of any-term fallback results', async () => {
    const tool = buildConnectorSetupTool({
      uid: 'u1', language: 'en', stageConfigure: vi.fn(() => ({ ok: true as const })),
      dependencies: {
        catalog: () => [
          entry({ id: 'parent', display_name: 'Parent', description_en: 'Team chat.' }),
          entry({ id: 'child', catalog_parent_id: 'parent', display_name: 'Child', description_en: 'Legacy edition.' }),
          entry({ id: 'other', display_name: 'Other', description_en: 'Chat archive.' }),
        ],
        instances: () => [], enabledSnapshot: () => ({ connectors: {} }),
      },
    });
    const output = await run(tool, { operation: 'search', query: 'child chat calendar' });
    expect(output.result.results.map((item: { connector_id: string }) => item.connector_id))
      .toEqual(['parent', 'other']);
    expect(output.result.results[0].matched_terms).toEqual(['child', 'chat']);
  });

  it('keeps existing related-description search ordering when new translations have different lengths', async () => {
    const parent = (id: string, descriptionFr: string) => entry({
      id, display_name: 'Catalog', description_fr: descriptionFr,
    });
    const child = (prefix: string) => entry({
      id: `${prefix}-child`, catalog_parent_id: `${prefix}-parent`, description_en: 'Ledger',
    });
    const tool = buildConnectorSetupTool({
      uid: 'u1', language: 'en', stageConfigure: vi.fn(() => ({ ok: true as const })),
      dependencies: {
        catalog: () => [parent('bb-parent', 'Court'), child('bb'), parent('aa-parent', 'Une description française beaucoup plus longue'), child('aa')],
        instances: () => [], enabledSnapshot: () => ({ connectors: {} }),
      },
    });
    const output = await run(tool, { operation: 'search', query: 'Ledger' });
    expect(output.result.results.map((item: { connector_id: string }) => item.connector_id)).toEqual(['aa-parent', 'bb-parent']);
  });

  it.each(['rakuten-rms', 'colorme-shop', 'base-shop', 'qoo10-japan', 'futureshop', 'yahoo-shopping'])(
    'provides the exact %s setup guide and Commander handoff before authorization', async id => {
      const candidate = CONNECTOR_CATALOG.find(row => row.id === id)!;
      const bindAssistance = vi.fn(async () => {});
      const stageConfigure = vi.fn(() => ({ ok: true as const }));
      const openGuide = vi.fn(async () => ({ ok: true }));
      const tool = buildConnectorSetupTool({ uid: 'u1', language: 'en', bindAssistance, stageConfigure, openGuide,
        dependencies: { catalog: () => CONNECTOR_CATALOG, instances: () => [], enabledSnapshot: () => ({ connectors: {} }) } });
      const inspected = await run(tool, { operation: 'inspect', connector_id: id });
      expect(inspected.result).toMatchObject({ ok: true, guidance: connectorSetupGuidance(), connector: {
        connector_id: id, requires_extra_configuration: true, setup_guide: { available: true, id },
        connection: { configured: false, status: 'not_configured' },
      } });
      expect(openGuide).not.toHaveBeenCalled();
      expect(bindAssistance).not.toHaveBeenCalled();
      if (id === 'colorme-shop') {
        expect(inspected.result.connector.protected_fields).toEqual([]);
        expect(inspected.result.connector.setup_guide.content).toContain('must be installed');
      } else {
        expect(inspected.result.connector.protected_fields.every(field => field.help)).toBe(true);
      }
      const started = await run(tool, { operation: 'show', connector_id: id });
      expect(started.result).toMatchObject({ status: 'setup_card_staged', web_assist: { opened: true }, connector: {
        connection: { configured: false, status: 'not_configured' },
      } });
      expect(bindAssistance).toHaveBeenCalledExactlyOnceWith(id);
      expect(stageConfigure).toHaveBeenCalledExactlyOnceWith(id);
      expect(openGuide).toHaveBeenCalledExactlyOnceWith({ connectorId: id,
        url: candidate.connection_setup!.guide_url, label: candidate.display_name });
    },
  );

  it.each(['not_configured', 'disconnected', 'connected'] as const)(
    'offers only the connection entry for simple OAuth (%s), without complex setup or false verification', async state => {
      const candidate = CONNECTOR_CATALOG.find(item => item.id === 'notion')!;
      const bindAssistance = vi.fn(async () => {});
      const stageConfigure = vi.fn(() => ({ ok: true as const }));
      const openGuide = vi.fn(async () => ({ ok: true }));
      const observePage = vi.fn(async () => ({ ok: false, code: 'no_session' }));
      const tool = buildConnectorSetupTool({
        uid: 'u1', language: 'en', bindAssistance, stageConfigure, openGuide, observePage,
        dependencies: { catalog: () => [candidate],
          instances: () => state === 'not_configured' ? [] : [instance({ id: candidate.id,
            status: state === 'connected' ? { kind: state, since: 1 } : { kind: state } })],
          enabledSnapshot: () => ({ connectors: {} }) },
      });
      for (const operation of ['inspect', 'show']) {
        const output = await run(tool, { operation, connector_id: candidate.id });
        expect(output.result).toMatchObject({ ok: true, connector: {
          connector_id: candidate.id, setup_type: 'one_click_oauth', requires_extra_configuration: false,
          connection: { status: state }, user_actions: expect.arrayContaining(['complete_provider_login_and_consent']),
        } });
        expect(output.result).not.toHaveProperty('guidance');
        expect(output.result.connector).not.toHaveProperty('setup_guide');
        expect(output.result).not.toHaveProperty('web_assist');
        expect(output.result.connector.connection).not.toHaveProperty('verified');
      }
      expect(stageConfigure).toHaveBeenCalledExactlyOnceWith(candidate.id);
      expect(bindAssistance).not.toHaveBeenCalled();
      expect(openGuide).not.toHaveBeenCalled();
      expect(observePage).not.toHaveBeenCalled();
    },
  );

  it.each(['disabled', 'stage_rejected'] as const)('keeps simple OAuth %s recoverable without browser or binding side effects', async failure => {
    const candidate = { ...CONNECTOR_CATALOG.find(item => item.id === 'notion')!,
      ...(failure === 'disabled' ? { availability: 'visible_disabled' as const } : {}) };
    const bindAssistance = vi.fn(async () => {});
    const stageConfigure = vi.fn(() => ({ ok: false as const, error: 'Open Connectors and try again.' }));
    const openGuide = vi.fn(async () => ({ ok: true }));
    const tool = buildConnectorSetupTool({ uid: 'u1', language: 'en', bindAssistance, stageConfigure, openGuide,
      dependencies: { catalog: () => [candidate], instances: () => [], enabledSnapshot: () => ({ connectors: {} }) } });
    const output = await run(tool, { operation: 'show', connector_id: candidate.id });
    expect(output).toMatchObject({ isError: true, result: { ok: false, error: expect.any(String) } });
    expect(output.result).not.toHaveProperty('status');
    expect(stageConfigure).toHaveBeenCalledTimes(failure === 'disabled' ? 0 : 1);
    expect(bindAssistance).not.toHaveBeenCalled();
    expect(openGuide).not.toHaveBeenCalled();
  });

  it.each(['zh', 'en', 'ja', 'pt'] as const)('delivers corrected setup facts through inspect in %s without cross-connector scope leakage', language => {
    const inspect = (id: string) => inspectConnectorSetup(
      CONNECTOR_CATALOG.find(candidate => candidate.id === id)!, language, CONNECTOR_CATALOG, [], { connectors: {} },
    );
    const shopify = inspect('shopify-admin');
    const fields = shopify.protected_fields as Array<{ key: string; help: string }>;
    const help = fields.find(field => field.key === 'client_id')!.help;
    const expectedScopes = [...shopifyRequirements.required_scopes, ...shopifyRequirements.fulfillment_scopes_any_of];
    expect(help.match(/\b(?:read|write)_[a-z_]+\b/g)).toEqual(expectedScopes);
    expect(shopify.connection).toMatchObject({ configured: false, status: 'not_configured' });
    expect(shopify.setup_guide).toMatchObject({ available: true, entry_url: 'https://dev.shopify.com/dashboard/' });
    const xhs = inspect('xiaohongshu-seller');
    const xhsFields = JSON.stringify(xhs.protected_fields);
    expect(xhsFields).not.toContain('Developer > App Key & Secret');
    for (const scope of expectedScopes) expect(xhsFields).not.toContain(scope);
    const netsuite = inspect('netsuite');
    expect(netsuite.instructions).toContain('MCP Server Connection');
    expect(netsuite.instructions).toContain('Log in using OAuth 2.0 Access Tokens');
    expect(netsuite.instructions).toContain('REST Web Services');
  });

  it('derives guidance for every built-in connector that declares extra setup', () => {
    const entries = CONNECTOR_CATALOG.filter((candidate) => (
      candidate.auth_mode === 'local_cli'
      || Boolean(candidate.connection_setup)
    ));
    expect(entries.length).toBeGreaterThan(30);
    for (const candidate of entries) {
      const inspected = inspectConnectorSetup(
        candidate,
        'zh',
        CONNECTOR_CATALOG,
        [],
        { connectors: {} },
      );
      expect(inspected).toMatchObject({
        connector_id: candidate.id,
        setup_type: expect.stringMatching(/^(one_click_oauth|api_credentials|merchant_application|enterprise_qualification|local_cli)$/),
        protected_fields: expect.any(Array),
        connection: { configured: false, status: 'not_configured' },
      });
      expect(inspected.protected_fields).toHaveLength(candidate.connection_setup?.fields.length || 0);
    }
  });

  it('classifies setup from catalog metadata without provider-specific control flow', () => {
    expect(connectorSetupKind(entry())).toBe('merchant_application');
    expect(connectorSetupKind(entry({
      connection_setup: { ...entry().connection_setup!, requirement: 'business_qualification' },
    }))).toBe('enterprise_qualification');
    expect(connectorSetupKind(entry({
      auth_mode: 'local_cli',
      local_api: undefined,
      local_cli: {
        provider: 'dingtalk',
        package_name: 'dingtalk-cli',
        package_version: '1.0.0',
        package_integrity: 'sha512-test',
        executable: 'dingtalk',
        allowed_domains: ['chat'],
      },
      connection_setup: undefined,
    }))).toBe('local_cli');
    expect(connectorSetupKind(entry({
      auth_mode: 'mcp_dcr',
      local_api: undefined,
      connection_setup: undefined,
    }))).toBe('one_click_oauth');
  });

  it('searches authored catalog text but never starts from a fuzzy result', async () => {
    const stageConfigure = vi.fn(() => ({ ok: true as const }));
    const tool = buildConnectorSetupTool({
      uid: 'u1',
      language: 'zh',
      stageConfigure,
      dependencies: {
        catalog: () => [entry()],
        instances: () => [],
        enabledSnapshot: () => ({ connectors: {} }),
      },
    });

    const searched = await run(tool, { operation: 'search', query: '小红书' });
    expect(searched.result).toMatchObject({
      ok: true,
      operation: 'search',
      results: [{
        connector_id: 'xiaohongshu-seller',
        name: '小红书电商',
        setup_type: 'merchant_application',
        configured: false,
      }],
    });
    expect(stageConfigure).not.toHaveBeenCalled();
    // The "copy an exact id, search never starts setup" rule lives in the
    // parameter descriptions; the result does not repeat it on every search.
    expect(searched.result).not.toHaveProperty('instruction');
    expect((tool.inputSchema as any).properties.connector_id.description)
      .toMatch(/exact catalog ID.*never start/i);

    const fuzzyStart = await run(tool, { operation: 'show', connector_id: '小红书' });
    expect(fuzzyStart).toMatchObject({
      isError: true,
      result: { ok: false, error: expect.stringContaining('exact catalog ID') },
    });
    expect(stageConfigure).not.toHaveBeenCalled();
  });

  it('returns catalog-authored guidance without credential values or private status details', async () => {
    const tool = buildConnectorSetupTool({
      uid: 'u1',
      language: 'zh',
      stageConfigure: () => ({ ok: true }),
      dependencies: {
        catalog: () => [entry()],
        instances: () => [instance()],
        enabledSnapshot: () => ({ connectors: { 'xiaohongshu-seller': false } }),
      },
    });

    expect(tool.inputSchema).not.toHaveProperty('properties.credentials');
    const inspected = await run(tool, {
      operation: 'inspect', connector_id: 'xiaohongshu-seller',
    });
    expect(inspected.result.connector).toMatchObject({
      connector_id: 'xiaohongshu-seller',
      setup_type: 'merchant_application',
      instructions: '先申请并通过平台对接测试。',
      protected_fields: [
        { key: 'app_key', secret: true },
        { key: 'app_secret', secret: true },
      ],
      connection: {
        configured: true,
        status: 'error',
        enabled: false,
        instances: [{ connector_id: 'xiaohongshu-seller', status: 'error', enabled: false }],
      },
    });
    const serialized = JSON.stringify(inspected.result);
    expect(inspected.result.guidance).toBe(connectorSetupGuidance());
    expect(inspected.result.connector.setup_guide).toMatchObject({
      available: true, id: 'xiaohongshu-ark',
      content: expect.stringContaining('production Ark credentials only'),
    });
    expect(inspected.result.connector.setup_guide.content).not.toContain('Taobao');
    expect(inspected.result.connector.user_actions).not.toContain('create_or_configure_provider_application');
    expect(serialized).not.toContain('provider secret error detail');
    expect(serialized).not.toContain('secret-access-token');
    expect(serialized).not.toContain('private@example.com');
    // What Commander may do and the credential boundary are stated once in the
    // tool description; inspect returns only connector-specific facts.
    expect(inspected.result.connector).not.toHaveProperty('commander_can');
    expect(inspected.result.connector).not.toHaveProperty('credential_boundary');
    expect(inspected.result.connector.user_actions).toContain('confirm_provider_application_submission_or_authorization');
    expect(tool.description).toMatch(/never put credentials in chat/i);

    const status = await run(tool, {
      operation: 'status', connector_id: 'xiaohongshu-seller',
    });
    expect(status.result).not.toHaveProperty('connector.setup_guide');
    expect(status.result.connection).toEqual({
      configured: true,
      status: 'error',
      enabled: false,
      instances: [{ connector_id: 'xiaohongshu-seller', status: 'error', enabled: false }],
    });
  });

  it('starts JD setup at the migrated portal with matching on-demand guidance, without claiming authorization', async () => {
    const candidate = CONNECTOR_CATALOG.find(item => item.id === 'jd-seller')!;
    const stageConfigure = vi.fn(() => ({ ok: true as const }));
    const openGuide = vi.fn(async () => ({ ok: true }));
    const tool = buildConnectorSetupTool({
      uid: 'u1', language: 'en', stageConfigure, openGuide,
      dependencies: { catalog: () => [candidate], instances: () => [], enabledSnapshot: () => ({ connectors: {} }) },
    });
    const inspected = await run(tool, { operation: 'inspect', connector_id: candidate.id });
    expect(openGuide).not.toHaveBeenCalled();
    expect(stageConfigure).not.toHaveBeenCalled();
    const started = await run(tool, { operation: 'show', connector_id: candidate.id });
    expect(started.result).toMatchObject({ ok: true, status: 'setup_card_staged', web_assist: { opened: true } });
    expect(started.result.connector.connection).toMatchObject({ configured: false, status: 'not_configured' });
    expect(started.result.connector.connection).not.toHaveProperty('verified');
    expect(started.result.connector.setup_guide).toEqual(inspected.result.connector.setup_guide);
    expect(started.result.connector.setup_guide).toMatchObject({
      available: true, entry_url: 'https://open.jd.com/',
      content: expect.stringContaining('existing migrated application'),
    });
    expect(stageConfigure).toHaveBeenCalledExactlyOnceWith('jd-seller');
    expect(openGuide).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      connectorId: 'jd-seller', url: 'https://open.jd.com/',
    }));
  });

  it('opens the authored console rather than its documentation when starting protected setup', async () => {
    const stageConfigure = vi.fn(() => ({ ok: true as const }));
    const openGuide = vi.fn(async () => ({ ok: true, state: { open: true } }));
    const tool = buildConnectorSetupTool({
      uid: 'u1',
      language: 'en',
      stageConfigure,
      openGuide,
      dependencies: {
        catalog: () => [entry()],
        instances: () => [],
        enabledSnapshot: () => ({ connectors: {} }),
      },
    });

    const started = await run(tool, {
      operation: 'show', connector_id: 'xiaohongshu-seller',
    });
    expect(started.result).toMatchObject({
      ok: true,
      operation: 'show',
      connector_id: 'xiaohongshu-seller',
      status: 'setup_card_staged',
      web_assist: { opened: true },
    });
    expect(stageConfigure).toHaveBeenCalledOnce();
    expect(stageConfigure).toHaveBeenCalledWith('xiaohongshu-seller');
    expect(openGuide).toHaveBeenCalledWith({
      connectorId: 'xiaohongshu-seller',
      url: 'https://ark.xiaohongshu.com/',
      label: 'Xiaohongshu Seller',
    });
    expect(started.result.guidance).toBe(connectorSetupGuidance());
    expect(started.result.connector.instructions).toBe(entry().connection_setup!.instructions_en);
    const inspected = await run(tool, { operation: 'inspect', connector_id: entry().id });
    expect(started.result.connector.setup_guide).toEqual(inspected.result.connector.setup_guide);
    expect(started.result.connector.setup_guide.available).toBe(true);
    // The staged card and guide outcome are the result facts; the static
    // follow-up guidance lives on the operation description instead.
    expect(started.result).not.toHaveProperty('instruction');
    expect((tool.inputSchema as any).properties.operation.description)
      .toMatch(/show stages a protected connection card/);
  });

  it.each(['not_authored', 'missing_resource', 'incompatible', 'no_entry'] as const)(
    'uses reference documentation when the entry is unavailable (%s), without inferring a console', async fault => {
      const candidate = entry({ setup_guide_id: fault === 'not_authored' ? undefined
        : fault === 'missing_resource' ? 'missing-resource'
          : fault === 'incompatible' ? 'taobao-tmall-seller' : 'woocommerce' });
      if (fault === 'no_entry') {
        // A compatible guide can intentionally omit the optional console entry.
        const tenantStore = CONNECTOR_CATALOG.find(item => item.id === 'woocommerce')!;
        Object.assign(candidate, tenantStore);
      }
      const openGuide = vi.fn(async () => ({ ok: true }));
      const tool = buildConnectorSetupTool({
        uid: 'u1', language: 'en', openGuide, stageConfigure: () => ({ ok: true }),
        dependencies: { catalog: () => [candidate], instances: () => [], enabledSnapshot: () => ({ connectors: {} }) },
      });
      const result = await run(tool, { operation: 'show', connector_id: candidate.id });
      expect(openGuide).toHaveBeenCalledWith(expect.objectContaining({ url: candidate.connection_setup!.guide_url }));
      expect(result.result.connector.connection).toMatchObject({ configured: false });
      expect(result.result.connector.setup_guide).not.toHaveProperty('entry_url');
      expect(result.result.status).toBe('setup_card_staged');
    },
  );

  it('can open a verified entry without a documentation URL while inspect and status remain read-only', async () => {
    const candidate = entry({ connection_setup: { ...entry().connection_setup!, guide_url: undefined } });
    const openGuide = vi.fn(async () => ({ ok: true }));
    const stageConfigure = vi.fn(() => ({ ok: true as const }));
    const tool = buildConnectorSetupTool({
      uid: 'u1', language: 'en', openGuide, stageConfigure,
      dependencies: { catalog: () => [candidate], instances: () => [], enabledSnapshot: () => ({ connectors: {} }) },
    });
    await run(tool, { operation: 'inspect', connector_id: candidate.id });
    await run(tool, { operation: 'status', connector_id: candidate.id });
    expect(openGuide).not.toHaveBeenCalled();
    expect(stageConfigure).not.toHaveBeenCalled();
    await run(tool, { operation: 'show', connector_id: candidate.id });
    expect(openGuide).toHaveBeenCalledWith(expect.objectContaining({ url: 'https://ark.xiaohongshu.com/' }));
  });

  it('binds only explicit start and preserves an existing page on continuation', async () => {
    const bindAssistance = vi.fn(async () => {});
    const openGuide = vi.fn(async () => ({ ok: true }));
    const stageConfigure = vi.fn(() => ({ ok: true as const }));
    const tool = buildConnectorSetupTool({
      uid: 'u1', language: 'en', bindAssistance, openGuide, stageConfigure,
      observePage: async () => ({ ok: true, title: 'Application details', page_id: 'current-page' }),
      dependencies: { catalog: () => [entry()], instances: () => [], enabledSnapshot: () => ({ connectors: {} }) },
    });
    await run(tool, { operation: 'inspect', connector_id: entry().id });
    await run(tool, { operation: 'status', connector_id: entry().id });
    await run(tool, { operation: 'show', connector_id: 'missing' });
    expect(bindAssistance).not.toHaveBeenCalled();
    expect(stageConfigure).not.toHaveBeenCalled();
    const result = await run(tool, { operation: 'show', connector_id: entry().id });
    expect(bindAssistance).toHaveBeenCalledWith(entry().id);
    expect(result.result.web_assist).toEqual({ opened: true });
    expect(openGuide).not.toHaveBeenCalled();
    bindAssistance.mockRejectedValueOnce(new Error('missing conversation'));
    stageConfigure.mockClear();
    const failed = await run(tool, { operation: 'show', connector_id: entry().id });
    expect(failed.isError).toBe(true);
    expect(stageConfigure).not.toHaveBeenCalled();
    expect(openGuide).not.toHaveBeenCalled();
  });

  it.each([
    { observed: { ok: false, code: 'page_loading' }, opens: 0 },
    { observed: { ok: false, code: 'no_session' }, opens: 1 },
  ])('continues a $observed.code page without discarding an in-progress form', async ({ observed, opens }) => {
    const openGuide = vi.fn(async () => ({ ok: true }));
    const observePage = vi.fn(async () => observed);
    const tool = buildConnectorSetupTool({
      uid: 'u1', language: 'en', openGuide, observePage,
      stageConfigure: () => ({ ok: true }),
      dependencies: { catalog: () => [entry()], instances: () => [], enabledSnapshot: () => ({ connectors: {} }) },
    });
    const result = await run(tool, { operation: 'show', connector_id: entry().id });
    expect(observePage).toHaveBeenCalledWith(entry().id);
    expect(openGuide).toHaveBeenCalledTimes(opens);
    expect(result.result).toMatchObject({
      status: 'setup_card_staged', web_assist: { opened: true },
      connector: { connection: { configured: false, status: 'not_configured' } },
    });
  });

  it.each(['no_guide', 'no_browser', 'open_throws', 'open_denied', 'observe_throws'] as const)(
    'keeps the protected setup card recoverable when %s, without claiming connection success', async (failure) => {
      const candidate = entry();
      if (failure === 'no_guide') {
        candidate.setup_guide_id = undefined;
        candidate.connection_setup = { ...candidate.connection_setup!, guide_url: undefined };
      }
      const stageConfigure = vi.fn(() => ({ ok: true as const }));
      const bindAssistance = vi.fn(async () => {});
      const openGuide = vi.fn(async () => {
        if (failure === 'open_throws') throw new Error('private browser diagnostics');
        return { ok: false, code: 'window_unavailable' };
      });
      const tool = buildConnectorSetupTool({
        uid: 'u1', language: 'en', bindAssistance, stageConfigure,
        ...(failure === 'no_browser' ? {} : { openGuide }),
        observePage: async () => {
          if (failure === 'observe_throws') throw new Error('private browser diagnostics');
          return { ok: false, code: 'no_session' };
        },
        dependencies: { catalog: () => [candidate], instances: () => [], enabledSnapshot: () => ({ connectors: {} }) },
      });
      const result = await run(tool, { operation: 'show', connector_id: candidate.id });
      expect(result.isError).toBeUndefined();
      expect(bindAssistance).toHaveBeenCalledWith(candidate.id);
      expect(stageConfigure).toHaveBeenCalledWith(candidate.id);
      expect(result.result).toMatchObject({
        ok: true, status: 'setup_card_staged', guidance: connectorSetupGuidance(),
        web_assist: { opened: false },
        connector: { connection: { configured: false, status: 'not_configured' } },
      });
      expect(result.result.connector.protected_fields).toHaveLength(2);
      expect(JSON.stringify(result)).not.toContain('private browser diagnostics');
      expect(openGuide).toHaveBeenCalledTimes(['open_throws', 'open_denied'].includes(failure) ? 1 : 0);
    },
  );

  it.each(['disabled', 'unavailable_reason', 'stage_rejected'] as const)(
    'does not open a page after %s', async (failure) => {
      const candidate = entry(failure === 'disabled' ? { availability: 'visible_disabled' }
        : failure === 'unavailable_reason' ? { unavailable_reason: 'oauth_pending' } : {});
      const bindAssistance = vi.fn(async () => {});
      const stageConfigure = vi.fn(() => ({ ok: false as const, error: 'configuration view unavailable' }));
      const openGuide = vi.fn(async () => ({ ok: true }));
      const tool = buildConnectorSetupTool({
        uid: 'u1', language: 'en', bindAssistance, stageConfigure, openGuide,
        dependencies: { catalog: () => [candidate], instances: () => [], enabledSnapshot: () => ({ connectors: {} }) },
      });
      const result = await run(tool, { operation: 'show', connector_id: candidate.id });
      expect(result.isError).toBe(true);
      expect(result.result.ok).toBe(false);
      expect(result.result).not.toHaveProperty('status');
      expect(openGuide).not.toHaveBeenCalled();
      expect(bindAssistance).toHaveBeenCalledTimes(failure === 'stage_rejected' ? 1 : 0);
      expect(stageConfigure).toHaveBeenCalledTimes(failure === 'stage_rejected' ? 1 : 0);
    },
  );

  it('reads fresh stored status without treating configuration or connection as proof of usable permissions', async () => {
    let instances: ConnectorInstance[] = [];
    let enabled = true;
    const bindAssistance = vi.fn(async () => {});
    const stageConfigure = vi.fn(() => ({ ok: true as const }));
    const tool = buildConnectorSetupTool({
      uid: 'u1', language: 'en', bindAssistance, stageConfigure,
      dependencies: { catalog: () => [entry()], instances: () => instances,
        enabledSnapshot: () => ({ connectors: { [entry().id]: enabled } }) },
    });
    for (const kind of ['not_configured', 'disconnected', 'connected', 'error', 'disconnected'] as const) {
      instances = kind === 'not_configured' ? [] : [instance({ status: kind === 'connected'
        ? { kind, since: 1 } : kind === 'error' ? { kind, at: 1, message: 'private error' } : { kind } })];
      enabled = kind !== 'error';
      const result = await run(tool, { operation: 'status', connector_id: entry().id });
      expect(result.result.connection).toMatchObject({
        configured: kind !== 'not_configured', status: kind, enabled: kind === 'not_configured' ? null : enabled,
      });
      expect(result.result.connection).not.toHaveProperty('verified');
      expect(result.result.connection).not.toHaveProperty('permissions');
    }
    expect(bindAssistance).not.toHaveBeenCalled();
    expect(stageConfigure).not.toHaveBeenCalled();
    expect(tool.inputSchema).toMatchObject({ properties: {
      operation: { description: expect.stringContaining('not a live verification') },
    } });
  });

  it('delegates page operations only within the exact connector scope', async () => {
    const observePage = vi.fn(async () => ({
      ok: true,
      page_id: 'page-1',
      untrusted_content: true,
      elements: [{ ref: 'e1', label: 'Create app' }],
    }));
    const actPage = vi.fn(async () => ({
      ok: false,
      code: 'user_action_required',
      reason: 'form_submission_or_authorization',
    }));
    const waitPage = vi.fn(async () => ({ ok: true, condition: 'loaded' }));
    const tool = buildConnectorSetupTool({
      uid: 'u1',
      language: 'en',
      stageConfigure: () => ({ ok: true }),
      observePage,
      actPage,
      waitPage,
      dependencies: {
        catalog: () => [entry()],
        instances: () => [],
        enabledSnapshot: () => ({ connectors: {} }),
      },
    });

    const observed = await run(tool, {
      operation: 'page_observe', connector_id: 'xiaohongshu-seller',
    });
    expect(observed.result).toMatchObject({
      ok: true,
      operation: 'page_observe',
      connector_id: 'xiaohongshu-seller',
      page_id: 'page-1',
      untrusted_content: true,
    });
    // The page gets the read_files allowance less this reply's own fields.
    const [, budget] = (observePage.mock.calls.at(-1) || []) as unknown as [string, number];
    expect(observePage).toHaveBeenLastCalledWith('xiaohongshu-seller', budget);
    expect(budget).toBeGreaterThan(9_900);
    expect(budget).toBeLessThan(10_000);
    await tool.execute({ operation: 'page_observe', connector_id: 'xiaohongshu-seller' }, {
      state: { toolResultInlineLedger: { initialTokens: 20_000, remainingTokens: 3_000, perResultTokens: 10_000 } },
    } as never);
    const [, roundBudget] = (observePage.mock.calls.at(-1) || []) as unknown as [string, number];
    expect(roundBudget).toBeGreaterThan(2_900);
    expect(roundBudget).toBeLessThan(3_000);

    const acted = await run(tool, {
      operation: 'page_act',
      connector_id: 'xiaohongshu-seller',
      page_id: 'page-1',
      element_ref: 'e1',
      page_action: 'click',
    });
    expect(acted.result).toMatchObject({
      ok: false,
      operation: 'page_act',
      code: 'user_action_required',
    });
    expect(acted.isError).toBe(true);
    expect(actPage).toHaveBeenCalledWith('xiaohongshu-seller', expect.objectContaining({
      page_id: 'page-1', element_ref: 'e1', page_action: 'click',
    }), undefined);

    const waited = await run(tool, {
      operation: 'page_wait',
      connector_id: 'xiaohongshu-seller',
      wait_condition: 'loaded',
      timeout_ms: 1000,
    });
    expect(waited.result).toMatchObject({ ok: true, operation: 'page_wait', condition: 'loaded' });
    expect(waitPage).toHaveBeenCalledWith('xiaohongshu-seller', expect.any(Object), undefined);

    // Web Assist accepts up to 100000 characters for fill/select but only 240
    // for a page_wait text condition. The schema keeps the wider bound and the
    // parameter description states the narrower one, so the model does not
    // spend a round trip discovering it; the tool forwards the text unchanged
    // and leaves enforcement to the page layer.
    const textProperty = (tool.inputSchema as any).properties.text;
    expect(textProperty.maxLength).toBe(100000);
    expect(textProperty.description).toMatch(/page_wait \(up to 240 characters\)/);
    const longText = 'x'.repeat(300);
    await run(tool, {
      operation: 'page_wait',
      connector_id: 'xiaohongshu-seller',
      wait_condition: 'text',
      text: longText,
    });
    expect(waitPage).toHaveBeenLastCalledWith('xiaohongshu-seller', expect.objectContaining({
      wait_condition: 'text', text: longText,
    }), undefined);
  });

  it.each([
    ['page_observe', 'observePage', { ok: false, code: 'observation_failed' }],
    ['page_act', 'actPage', { ok: false, code: 'stale_page' }],
    ['page_act', 'actPage', { ok: false, code: 'user_action_required', reason: 'mfa_or_captcha' }],
    ['page_wait', 'waitPage', { ok: false, code: 'wait_timeout', timeout_ms: 1000 }],
  ] as const)('preserves %s failure and permits an explicit later recovery (%s)', async (operation, callback, failure) => {
    const recovered = { ok: true, page_id: 'fresh-page', untrusted_content: true };
    const delegate = vi.fn().mockResolvedValueOnce(failure).mockResolvedValueOnce(recovered);
    const stageConfigure = vi.fn(() => ({ ok: true as const }));
    const tool = buildConnectorSetupTool({
      uid: 'u1', language: 'en', stageConfigure, [callback]: delegate,
      dependencies: { catalog: () => [entry()], instances: () => [], enabledSnapshot: () => ({ connectors: {} }) },
    });
    const input = { operation, connector_id: 'xiaohongshu-seller', page_action: 'click' };
    const failed = await run(tool, input);
    expect(failed).toEqual({ isError: true, result: { operation, connector_id: input.connector_id, ...failure } });
    expect(delegate).toHaveBeenCalledOnce();
    expect(stageConfigure).not.toHaveBeenCalled();
    expect(await run(tool, input)).toEqual({ result: { operation, connector_id: input.connector_id, ...recovered } });
    expect(delegate).toHaveBeenCalledTimes(2);
    expect(stageConfigure).not.toHaveBeenCalled();
  });

  it.each(['page_act', 'page_wait'] as const)('passes the executor cancellation signal to a pending connector %s', async operation => {
    const controller = new AbortController();
    let received: AbortSignal | undefined;
    let release!: () => void;
    const delegate = vi.fn(async (_id, _input, signal?: AbortSignal) => {
      received = signal;
      await new Promise<void>(resolve => { release = resolve; });
      return signal?.aborted ? { ok: false, code: 'task_run_ended' } : { ok: true };
    });
    const tool = buildConnectorSetupTool({ uid: 'u1', language: 'en', stageConfigure: () => ({ ok: true }),
      [operation === 'page_act' ? 'actPage' : 'waitPage']: delegate,
      dependencies: { catalog: () => [entry()], instances: () => [], enabledSnapshot: () => ({ connectors: {} }) } });
    const pending = tool.execute({ operation, connector_id: entry().id, page_action: 'click' }, { signal: controller.signal } as any);
    controller.abort(); release();
    const result = await pending;
    expect(received).toBe(controller.signal);
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content)).toMatchObject({ ok: false, code: 'task_run_ended' });
    expect(delegate).toHaveBeenCalledTimes(1);
  });

  it('keeps connector page continuation inline together with argument feedback', async () => {
    const { fitWebAssistObservation } = await import('../../../../src/main/features/web_assist');
    const { estimateToolResultTokens } = await import('../../../../src/main/util/tool-result-cap');
    const { appendInputReceipt } = require('../../../../bin/tool-input-compat.cjs');
    const inputReceipt = { ignored_fields: Array.from({ length: 10 }, (_, i) => `${i}${'x'.repeat(79)}`) };
    const raw = { ok: true, page_id: 'page-1', text: '界'.repeat(6000), text_offset: 0,
      elements: Array.from({ length: 80 }, (_, i) => ({ ref: `e${i}`, tag: 'button', label: '格'.repeat(40) })) };
    const tool = buildConnectorSetupTool({ uid: 'u1', language: 'en',
      observePage: async (_id, budget) => fitWebAssistObservation(raw, budget!),
      dependencies: { catalog: () => [entry()], instances: () => [], enabledSnapshot: () => ({ connectors: {} }) } });
    const result = await tool.execute({ operation: 'page_observe', connector_id: entry().id }, { inputReceipt,
      state: { toolResultInlineLedger: { initialTokens: 10_000, remainingTokens: 10_000, perResultTokens: 10_000 } } });
    const delivered = result.appliedInputReceipt === inputReceipt ? result.content : appendInputReceipt(result.content, inputReceipt);
    expect(estimateToolResultTokens(delivered)).toBeLessThanOrEqual(10_000);
    const body = JSON.parse(delivered);
    expect(body.connector_id).toBe(entry().id);
    expect(body.elements).toHaveLength(80);
    expect(body.ignored_fields).toEqual(inputReceipt.ignored_fields);
    expect(body.text_next_offset).toBe(body.text.length);
    expect(body.text_next_offset).toBeGreaterThan(0);
    expect(body.text_next_offset).toBeLessThan(raw.text.length);
  });

  it('records a failed wait in the real runner and resumes with one explicit browser submission', async () => {
    const { AgentRunner, ProviderRegistry, createConfig } = await import('../../../../src/core-agent/src/index');
    const waitPage = vi.fn(async () => ({ ok: false, code: 'wait_timeout', condition: 'text' }));
    const observePage = vi.fn(async () => ({ ok: true, page_id: 'fresh-page', elements: [{ ref: 'e1', label: 'Save application' }] }));
    const submissions: string[] = [];
    const actPage = vi.fn(async (_id: string, input: Record<string, unknown>) => {
      submissions.push(String(input.element_ref));
      return { ok: true, text: 'Application saved' };
    });
    const tool = buildConnectorSetupTool({ uid: 'u1', language: 'en', stageConfigure: () => ({ ok: true }),
      waitPage, observePage, actPage,
      dependencies: { catalog: () => [entry()], instances: () => [], enabledSnapshot: () => ({ connectors: {} }) },
    });
    const inputs = [
      { operation: 'page_wait', connector_id: 'xiaohongshu-seller', wait_condition: 'text', text: 'Ready' },
      { operation: 'page_observe', connector_id: 'xiaohongshu-seller' },
      { operation: 'page_act', connector_id: 'xiaohongshu-seller', page_id: 'fresh-page', element_ref: 'e1', page_action: 'click' },
    ];
    let requests = 0;
    const received: Array<{ isError?: boolean; result: unknown }> = [];
    const provider: any = { id: 'fixture', name: 'Fixture', validateAuth: async () => true,
      complete: async () => { throw new Error('Unexpected nonstream fixture request'); },
      async *stream(params: any) {
        const index = requests++;
        if (index > 3) throw new Error('Unexpected retry or replay');
        const result = params.messages.flatMap((message: any) => message.content)
          .filter((block: any) => block.type === 'tool_result').at(-1);
        if (result) received.push({ isError: result.isError, result: JSON.parse(result.content) });
        if (index === 3) {
          yield { type: 'text_delta', text: 'Application saved.' };
          yield { type: 'message_end', stopReason: 'end_turn' }; return;
        }
        const call = { type: 'tool_use', id: 'fixture-' + index, name: tool.name, input: inputs[index] };
        yield { type: 'tool_use_start', id: call.id, name: call.name };
        yield { type: 'tool_use_delta', id: call.id, input: JSON.stringify(call.input) };
        yield { type: 'tool_use_end', id: call.id };
        yield { type: 'message_end', stopReason: 'tool_use', content: [call] };
      },
    };
    const providers = new ProviderRegistry();
    providers.registerFactory('fixture', () => provider);
    const runner = new AgentRunner({ tools: [tool], providers, config: createConfig({
      agent: { defaultProvider: 'fixture', defaultModel: 'fixture' }, evolution: { enabled: false },
    }) });
    const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const events: any[] = [];
      for await (const event of runner.runStream({ message: 'Finish the application after the page becomes ready.' })) events.push(event);
      expect(received[0]).toEqual({ isError: true, result: {
        operation: 'page_wait', connector_id: 'xiaohongshu-seller', ok: false, code: 'wait_timeout', condition: 'text',
      } });
      expect(events.filter(event => event.type === 'tool_end').map(event => Boolean(event.isError))).toEqual([true, false, false]);
      expect(events.findLast(event => event.type === 'done')?.result).toMatchObject({ text: 'Application saved.', meta: { permanentToolErrors: 1 } });
      expect(events.findLast(event => event.type === 'done')?.result.meta.error).toBeUndefined();
      expect(waitPage).toHaveBeenCalledOnce();
      expect(observePage).toHaveBeenCalledOnce();
      expect(actPage).toHaveBeenCalledOnce();
      expect(submissions).toEqual(['e1']);
      expect(requests).toBe(4);
      const errors = warnings.mock.calls.filter(call => call[1] === 'Tool returned error');
      const descriptionWarnings = warnings.mock.calls.filter(call => call[1] !== 'Tool returned error');
      // This existing warning is emitted once per definition identity. Account
      // for it when present without depending on another case's cache state.
      for (const warning of descriptionWarnings) {
        expect(warning[1]).toBe('tool definition description exceeds soft budget; sent untruncated');
        expect(warning[2]).toMatchObject({ tool: 'connector_setup' });
      }
      expect(errors).toHaveLength(1);
      expect(errors[0][2]).toMatchObject({ tool: 'connector_setup' });
      console.log('[connector-setup:recovery]', JSON.stringify({ failedTools: errors.length,
        descriptionWarnings: descriptionWarnings.length, submissions: submissions.length, recovered: true }));
    } finally { warnings.mockRestore(); }
  });
});


it('keeps model configuration inspection and status results free of private fields', async () => {
  const candidate = CONNECTOR_CATALOG.find(item => item.id === 'notion')!;
  const tool = buildConnectorSetupTool({ uid: 'u1', language: 'en', dependencies: {
    catalog: () => [candidate], instances: () => [], enabledSnapshot: () => ({ connectors: {} }),
  } });
  const inspected = await run(tool, { operation: 'inspect', connector_id: 'notion' });
  const status = await run(tool, { operation: 'status', connector_id: 'notion' });
  expect(inspected.isError).toBeFalsy();
  expect(status.isError).toBeFalsy();
  const output = JSON.stringify([inspected.result, status.result]);
  expect(output).not.toMatch(/entry_point|telemetry|account|credit/i);
});
