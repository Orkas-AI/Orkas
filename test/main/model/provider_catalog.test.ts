import { modelCatalogFixtureFile } from '../../helpers/model-catalog-fixture';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import { getBuiltinModel } from '@earendil-works/pi-ai/providers/all';
import { PUBLIC_PROVIDER_MODELS } from '../../../src/main/model/public_model_catalog';
import { modelThinkingLevels } from '../../../src/main/model/thinking-levels';
import {
  CATALOG,
  CURATED_MODELS,
  VISIBLE_PROVIDERS,
  FEATURED_API_PROVIDERS,
  EXTERNAL_API_PROVIDERS,
  OAUTH_ALIAS_FOR,
  EXTRA_LABELS,
  configuredOpenAICompatibleProviders,
  getConfiguredOpenAICompatibleProvider,
  isExternalApiProvider,
  isVisibleProvider,
  isKnownModelProvider,
  isUserAddableProvider,
  providerLabel,
  providerDocsUrl,
  providerSubscriptionNote,
  sortProviderIds,
  curatedModelsFor,
  isSelectableModel,
  findImageGenCapability,
  resolveConfiguredPiModel,
  resolveModelUpgrade,
  modelCatalogEntryFromModel,
  modelOutputLimitExceedsWindow,
  modelInputImageLimit,
  modelInputFromConfiguredCapabilities,
  pickLatestGenerations,
} from '../../../src/main/model/provider_catalog';

describe('provider_catalog › CATALOG', () => {
  it('holds unique provider ids in display order', () => {
    const ids = CATALOG.map((p) => p.id);
    expect(new Set(ids).size).toBe(ids.length);
    // Preserve the public user-owned API service alongside the shared direct
    // providers and aggregators. Official account-managed models stay absent.
    expect(ids).toEqual([
      'orkas-api',
      'deepseek',
      'openai-codex',
      'openai',
      'google',
      'anthropic',
      'zai',
      'moonshot',
      'kimi-coding',
      'minimax-portal',
      'minimax-portal-cn',
      'minimax-cn',
      'doubao',
      'openrouter',
      'custom',
    ]);
  });

  

  it('has VISIBLE_PROVIDERS derived from CATALOG order', () => {
    expect([...VISIBLE_PROVIDERS]).toEqual(CATALOG.map((p) => p.id));
  });

  it('excludes oauthOnly entries from FEATURED_API_PROVIDERS (API-key docs list)', () => {
    const featuredIds = FEATURED_API_PROVIDERS.map((p) => p.id);
    expect(featuredIds).not.toContain('openai-codex');
    expect(featuredIds).toContain('openai');
    expect(featuredIds).toContain('zai');
    for (const p of FEATURED_API_PROVIDERS) {
      expect(p.docsUrl).toBeTruthy();
    }
  });

  it('tags Chinese providers with region=cn', () => {
    const cnIds = CATALOG.filter((p) => p.region === 'cn').map((p) => p.id);
    expect(cnIds).toEqual([
      'zai',
      'moonshot',
      'kimi-coding',
      'minimax-portal',
      'minimax-portal-cn',
      'minimax-cn',
      'doubao',
    ]);
  });

  it('aliases minimax-cn to minimax-portal-cn with distinct authentication at the same endpoint', () => {
    // OpenAI and Codex keep separate cards. MiniMax API-key and OAuth access
    // share the same endpoint, so their aliases resolve to one provider card.
    expect(OAUTH_ALIAS_FOR).toEqual({ 'minimax-cn': 'minimax-portal-cn' });
  });
});

describe('provider_catalog › CURATED_MODELS', () => {
  it.each([
    ['anthropic', 'claude-fable-5-2'],
    ['openrouter', 'anthropic/claude-fable-5.2'],
  ])('offers %s Fable 5.2 with its native protocol and retains the previous generation', (providerId, modelId) => {
    expect(isSelectableModel(providerId, modelId)).toBe(true);
    const resolved = resolveConfiguredPiModel({ getPiModel: getBuiltinModel as any }, providerId, modelId);
    expect(resolved).toMatchObject({ isConfiguredFallback: false, templateModelId: modelId,
      model: { id: modelId, provider: providerId, api: 'anthropic-messages',
        contextWindow: 1_000_000, maxTokens: 128_000, input: ['text', 'image'] },
    });
    expect(modelInputImageLimit(providerId, modelId, resolved!.model)).toBe(20);
    expect(isSelectableModel(providerId, providerId === 'anthropic' ? 'claude-fable-5-1' : 'anthropic/claude-fable-5.1')).toBe(true);
  });

  it('keeps the existing OpenRouter M2.7 output reservation when its upstream ceiling grows', () => {
    const native = (getBuiltinModel as any)('openrouter', 'minimax/minimax-m2.7');
    const resolved = resolveConfiguredPiModel({ getPiModel: getBuiltinModel as any }, 'openrouter', 'minimax/minimax-m2.7');
    expect(resolved!.model.maxTokens).toBe(131_072);
    expect(resolved!.model.contextWindow).toBe(native.contextWindow);
    expect(resolved!.model.maxTokens).toBeLessThanOrEqual(native.maxTokens);
  });

  it.each([
    ['openai-codex', 'gpt-6.1-terra', 'openai-codex-responses', 500_000, 64_000],
    ['openai', 'gpt-6.1-terra', 'openai-responses', 272_000, 64_000],
    ['openrouter', 'openai/gpt-6.1-terra', 'openai-completions', 1_050_000, 128_000],
  ] as const)('selects native %s Terra with its own identity, pricing and capabilities', (providerId, modelId, api, contextWindow, maxTokens) => {
    const native = (getBuiltinModel as any)(providerId, modelId);
    expect(native).toBeDefined();
    const original = structuredClone(native);
    const catalog = { getPiModel: getBuiltinModel as any };
    expect(curatedModelsFor(providerId).map(model => model.id)).toContain(modelId);
    expect(isSelectableModel(providerId, modelId)).toBe(true);
    expect(resolveModelUpgrade(providerId, modelId)).toMatchObject({
      modelId, upgraded: false,
    });
    const resolved = resolveConfiguredPiModel(catalog, providerId, modelId);
    expect(resolved).toMatchObject({
      isConfiguredFallback: false, needsCustomModel: true, templateModelId: modelId,
      model: { id: modelId, api, provider: providerId,
        contextWindow, maxTokens, input: ['text', 'image'],
        cost: { input: 1, output: 5, cacheRead: 0.05, cacheWrite: 1.25 },
        thinkingLevelMap: { off: 'none', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' },
      },
    });
    expect(modelInputImageLimit(providerId, modelId, resolved!.model)).toBe(20);
    expect(resolved!.model.compat).toEqual(native.compat);
    if (providerId === 'openai-codex') {
      expect(resolved!.model.compat).toMatchObject({ supportsOpenAIGrammarTools: true, supportsToolSearch: true, supportsAdditionalTools: true });
    }
    expect(native).toEqual(original);
  });

  it.each(['off', 'low', 'high'] as const)('sends the real Terra id, tools and vision through the existing Codex SDK at %s', async reasoning => {
    const resolved = resolveConfiguredPiModel({ getPiModel: getBuiltinModel as any }, 'openai-codex', 'gpt-6.1-terra');
    expect(resolved).not.toBeNull();
    const { createPiProvider } = await import('#core-agent');
    const token = Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'fixture' } })).toString('base64url');
    let payload: any;
    const provider = createPiProvider({ provider: 'openai-codex', customModel: resolved!.model,
      apiKey: `fixture.${token}.fixture`,
      onPayload(value) { payload = value; throw new Error('captured-before-transport'); },
    });
    await expect(provider.complete({ model: 'gpt-6.1-terra', reasoning,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Inspect the image.' },
        { type: 'image', data: 'AQID', mediaType: 'image/png' }] }],
      tools: [{ name: 'read_file', description: 'Read a file', inputSchema: {
        type: 'object', properties: { path: { type: 'string' } }, required: ['path'],
      } }], onRequestFailure() {},
    })).rejects.toThrow('captured-before-transport');
    expect(payload).toMatchObject({ model: 'gpt-6.1-terra', stream: true });
    expect(payload.reasoning).toMatchObject({ effort: reasoning === 'off' ? 'none' : reasoning });
    expect(payload.input.some((item: { type?: string }) => item.type === 'configuration_update')).toBe(false);
    expect(JSON.stringify(payload.input)).toContain('input_image');
    expect(JSON.stringify(payload.input)).toContain('data:image/png;base64,AQID');
    expect(JSON.stringify(payload.input)).toContain('read_file');
  });

  it.each([
    ['openai', 'gpt-6.1-terra', 'off'], ['openai', 'gpt-6.1-terra', 'low'], ['openai', 'gpt-6.1-terra', 'high'],
    ['openrouter', 'openai/gpt-6.1-terra', 'off'], ['openrouter', 'openai/gpt-6.1-terra', 'low'], ['openrouter', 'openai/gpt-6.1-terra', 'high'],
  ] as const)('preserves %s / %s / %s tool and image requests without transport', async (providerId, modelId, reasoning) => {
    const resolved = resolveConfiguredPiModel({ getPiModel: getBuiltinModel as any }, providerId, modelId);
    expect(resolved).not.toBeNull();
    const { createPiProvider } = await import('#core-agent');
    const transport = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('transport-must-not-run'));
    try {
      for (const method of ['complete', 'stream'] as const) {
        let payload: any;
        const provider = createPiProvider({ provider: providerId, customModel: resolved!.model, apiKey: 'sk-fixture-only',
          onPayload(value) { payload = value; throw new Error('captured-before-transport'); },
        });
        const params = { model: modelId, reasoning, maxTokens: 512,
          messages: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'Inspect the image.' },
            { type: 'image' as const, data: 'AQID', mediaType: 'image/png' }] }],
          tools: [{ name: 'read_file', description: 'Read a file', inputSchema: {
            type: 'object' as const, properties: { path: { type: 'string' } }, required: ['path'],
          } }], onRequestFailure() {},
        };
        if (method === 'complete') {
          await expect(provider.complete(params)).rejects.toThrow('captured-before-transport');
        } else {
          const events = [];
          for await (const event of provider.stream(params)) events.push(event);
          expect(events.filter(event => event.type === 'error')).toHaveLength(1);
          expect(events.find(event => event.type === 'error')?.error.message).toContain('captured-before-transport');
          expect(events.some(event => event.type === 'message_end')).toBe(false);
        }
        expect(payload).toMatchObject({ model: modelId, stream: true,
          reasoning: { effort: reasoning === 'off' ? 'none' : providerId === 'openai' ? 'medium' : reasoning } });
        expect(payload.max_output_tokens ?? payload.max_tokens ?? payload.max_completion_tokens).toBe(512);
        if (providerId === 'openai') {
          // API-key Responses pins the prefix effort and sends the selected
          // effort in a later configuration update. A non-sk fixture would
          // exercise the SDK's ChatGPT sign-in branch instead.
          if (reasoning !== 'off') {
            expect(payload.input.findLast((item: any) => item.type === 'configuration_update' && item.reasoning))
              .toMatchObject({ reasoning: { effort: reasoning } });
          }
          expect(payload.input).toContainEqual(expect.objectContaining({ type: 'additional_tools', tools: expect.arrayContaining([
            expect.objectContaining({ type: 'function', name: 'read_file', parameters: expect.objectContaining({ required: ['path'] }) }),
          ]) }));
          expect(JSON.stringify(payload.input)).toContain('input_image');
          expect(JSON.stringify(payload.input)).toContain('data:image/png;base64,AQID');
        } else {
          expect(payload.tools).toContainEqual(expect.objectContaining({ type: 'function', function: expect.objectContaining({ name: 'read_file' }) }));
          expect(payload.messages[0].content).toContainEqual({ type: 'image_url', image_url: { url: 'data:image/png;base64,AQID' } });
        }
      }
      expect(transport).not.toHaveBeenCalled();
    } finally {
      transport.mockRestore();
    }
  });

  it('uses the confirmed Seedream 5.0 Flash default for direct Doubao images', () => {
    expect(findImageGenCapability('doubao')).toMatchObject({
      model: 'doubao-seedream-5-0-flash-260915',
      api: 'doubao',
      supportsEdit: true,
    });
  });

  it('curates every visible non-oauth-only provider', () => {
    // Every visible provider should have a curated list — no silent fall-
    // through to pickLatestGenerations for providers we advertise.
    for (const p of CATALOG) {
      if (p.customOpenAICompatible) {
        // The exact model id is part of the user's custom endpoint config.
        expect(CURATED_MODELS[p.id]).toBeUndefined();
        continue;
      }
      if (p.oauthOnly && p.id === 'openai-codex') {
        // openai-codex has a curated whitelist (ChatGPT subscription accepts
        // only 2 models — probed empirically).
        expect(CURATED_MODELS[p.id]?.length).toBeGreaterThan(0);
        continue;
      }
      expect(CURATED_MODELS[p.id]).toBeTruthy();
      expect(CURATED_MODELS[p.id]!.length).toBeGreaterThan(0);
    }
  });

  it('lists Chinese provider models', () => {
    expect(CURATED_MODELS.zai?.length).toBeGreaterThan(0);
    expect(CURATED_MODELS['kimi-coding']?.length).toBeGreaterThan(0);
    expect(CURATED_MODELS['minimax-cn']?.length).toBeGreaterThan(0);
    expect(CURATED_MODELS['moonshot']?.length).toBeGreaterThan(0);
  });

  it('moonshot catalog exposes only K3 and K2.7', () => {
    const ids = (CURATED_MODELS['moonshot'] || []).map((m) => m.id);
    // Order matters: the UI dropdown defaults to the first listed model.
    expect(ids).toEqual(['kimi-k3', 'kimi-k2.7-code']);
  });

  it('offers two recent Kimi Coding generations with native SDK metadata and retains legacy identity', () => {
    const rows = CURATED_MODELS['kimi-coding'] || [];
    expect(rows.filter(m => !('hiddenFromPicker' in m && m.hiddenFromPicker)).map(m => m.id))
      .toEqual(['k3', 'k3-256k', 'kimi-for-coding']);
    expect(rows.find(m => m.id === 'k2p7')).toMatchObject({ hiddenFromPicker: true });
    for (const row of rows.filter(m => m.id !== 'k2p7')) {
      const resolved = resolveConfiguredPiModel({ getPiModel: getBuiltinModel as any }, 'kimi-coding', row.id);
      expect(resolved).toMatchObject({ templateModelId: row.id, isConfiguredFallback: false,
        model: { id: row.id, api: 'openai-completions', baseUrl: 'https://api.kimi.com/coding/v1', compat: { requiresReasoningContentOnAssistantMessages: true } } });
    }
    expect(isSelectableModel('kimi-coding', 'k2p7')).toBe(true);
    expect(resolveModelUpgrade('kimi-coding', 'k2p7')).toMatchObject({ modelId: 'k2p7', upgraded: false });
  });

  it('resolves kimi-coding K3 as a native pi-ai model', async () => {
    const { getBuiltinModel } = await import('@earendil-works/pi-ai/providers/all');
    const catalog = {
      getPiModel(provider: string, modelId: string) {
        return (getBuiltinModel as (p: string, m: string) => any)(provider, modelId);
      },
    };
    const resolved = resolveConfiguredPiModel(catalog, 'kimi-coding', 'k3');
    expect(resolved).toMatchObject({
      requestedModelId: 'k3',
      templateModelId: 'k3',
      isConfiguredFallback: false,
      needsCustomModel: true,
      model: {
        api: 'openai-completions',
        baseUrl: 'https://api.kimi.com/coding/v1',
        reasoning: true,
        contextWindow: 1_000_000,
        maxTokens: 131_072,
        compat: {
          requiresReasoningContentOnAssistantMessages: true,
          supportsReasoningEffort: true,
        },
      },
    });
  });

  it('offers MiniMax Flash and M3 while retaining hidden M2.7 compatibility', () => {
    const directIds = (CURATED_MODELS['minimax-cn'] || []).map((m) => m.id);
    expect(directIds).toEqual([
      'MiniMax-M3.1-Flash',
      'MiniMax-M3',
      'MiniMax-M2.7',
    ]);

    const globalPortalIds = (CURATED_MODELS['minimax-portal'] || []).map((m) => m.id);
    expect(globalPortalIds).toEqual(directIds);

    const portalIds = (CURATED_MODELS['minimax-portal-cn'] || []).map((m) => m.id);
    expect(portalIds).toEqual(directIds);
    for (const provider of ['minimax-cn', 'minimax-portal', 'minimax-portal-cn']) {
      expect(curatedModelsFor(provider).filter(m => !m.hiddenFromPicker).map(m => m.id))
        .toEqual(['MiniMax-M3.1-Flash', 'MiniMax-M3']);
      expect(resolveModelUpgrade(provider, 'MiniMax-M2.7').modelId).toBe('MiniMax-M2.7');
      expect(isSelectableModel(provider, 'MiniMax-M2.7')).toBe(true);
    }
  });

  it.each(['minimax-cn', 'minimax-portal', 'minimax-portal-cn'])('retains Flash fallback controls on older SDK catalogs through %s', async (providerId) => {
    const catalog = { getPiModel: (provider: string, id: string) => id === 'MiniMax-M3.1-Flash'
      ? undefined : (getBuiltinModel as any)(provider, id) };
    const original = structuredClone(catalog.getPiModel(providerId === 'minimax-portal' ? 'minimax' : 'minimax-cn', 'MiniMax-M3'));
    const resolved = resolveConfiguredPiModel(catalog, providerId, 'MiniMax-M3.1-Flash');
    expect(resolved).not.toBeNull();
    expect(resolved!.model).toMatchObject({ id: 'MiniMax-M3.1-Flash', api: 'anthropic-messages',
      baseUrl: providerId === 'minimax-portal' ? 'https://api.minimax.io/anthropic' : 'https://api.minimaxi.com/anthropic',
      contextWindow: 1_000_000, maxTokens: 131072, reasoning: true, input: ['text', 'image'],
      cost: { input: 0.15, output: 0.6, cacheRead: 0.015, cacheWrite: 0 },
    });
    expect(resolved!.model.cost).not.toHaveProperty('tiers');
    const { createPiProvider } = await import('#core-agent');
    for (const reasoning of [undefined, 'off', 'low', 'high'] as const) {
      let payload: any;
      const provider = createPiProvider({ provider: providerId, apiKey: 'fixture-only', customModel: resolved!.model,
        onPayload(value) { payload = value; throw new Error('captured-before-transport'); } });
      await expect(provider.complete({ model: 'MiniMax-M3.1-Flash', reasoning, temperature: 0.25,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Answer' }] }], onRequestFailure() {},
      })).rejects.toThrow('captured-before-transport');
      expect(payload.model).toBe('MiniMax-M3.1-Flash');
      expect(payload.thinking?.type).not.toBe('disabled');
      expect(payload).not.toHaveProperty('temperature');
      expect(payload).not.toHaveProperty('service_tier');
      if (reasoning && reasoning !== 'off') {
        expect(payload.thinking).toMatchObject({ type: 'adaptive' });
        expect(payload.thinking).not.toHaveProperty('budget_tokens');
        expect(payload.output_config.effort).toBe(reasoning);
      }
    }
    expect(catalog.getPiModel(providerId === 'minimax-portal' ? 'minimax' : 'minimax-cn', 'MiniMax-M3')).toEqual(original);
  });

  it.each(['minimax-cn', 'minimax-portal', 'minimax-portal-cn'])('keeps Flash request controls when %s gains native SDK metadata', async (providerId) => {
    const sdkProvider = providerId === 'minimax-portal' ? 'minimax' : 'minimax-cn';
    const native = (getBuiltinModel as any)(sdkProvider, 'MiniMax-M3.1-Flash');
    expect(native).toBeDefined();
    const original = structuredClone(native);
    const resolved = resolveConfiguredPiModel({ getPiModel: (provider, id) =>
      provider === sdkProvider && id === native.id ? native : undefined }, providerId, native.id)!;
    expect(resolved).toMatchObject({ isConfiguredFallback: false, needsCustomModel: true,
      model: { contextWindow: 1_000_000, maxTokens: 131072, cost: native.cost } });
    const { createPiProvider } = await import('#core-agent');
    for (const reasoning of ['off', 'minimal', 'low', 'high'] as const) {
      let payload: any;
      const provider = createPiProvider({ provider: providerId, apiKey: 'fixture-only', customModel: resolved.model,
        onPayload(value) { payload = value; throw new Error('captured-before-transport'); } });
      await expect(provider.complete({ model: native.id, reasoning, temperature: 0.25,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Answer' }] }], onRequestFailure() {},
      })).rejects.toThrow('captured-before-transport');
      expect(payload).not.toHaveProperty('temperature');
      expect(payload.thinking?.type).not.toBe('disabled');
      if (reasoning !== 'off') expect(payload.output_config.effort).toBe(reasoning === 'minimal' ? 'low' : reasoning);
    }
    expect(native).toEqual(original);
  });

  it.each([
    ['minimax/minimax-m4', 1_000_000, 131_072],
    ['qwen/qwen4-35b-a3b', 500_000, 65_536],
  ] as const)('resolves the curated OpenRouter option %s with its own capabilities', (id, contextWindow, maxTokens) => {
    const catalog = { getPiModel: (provider: string, modelId: string) => (getBuiltinModel as any)(provider, modelId) };
    expect(resolveConfiguredPiModel(catalog, 'openrouter', id)).toMatchObject({
      isConfiguredFallback: false,
      templateModelId: id,
      model: { id, api: 'openai-completions', contextWindow, maxTokens, input: ['text', 'image'] },
    });
  });

  it.each([
    ['anthropic', 'claude-opus-5-6', 'anthropic-messages', 1_000_000],
    ['anthropic', 'claude-sonnet-5-6', 'anthropic-messages', 1_000_000],
    ['openrouter', 'anthropic/claude-opus-5.6', 'anthropic-messages', 1_000_000],
    ['openrouter', 'anthropic/claude-sonnet-5.6', 'anthropic-messages', 1_000_000],
    ['openrouter', 'moonshotai/kimi-k3.1-pro', 'openai-completions', 770_000],
    ['openrouter', 'qwen/qwen4-max', 'openai-completions', 1_000_000],
    ['openrouter', 'z-ai/glm-5.4', 'openai-completions', 1_048_576],
  ] as const)('offers %s / %s with its native protocol before receiving Server config', (provider, id, api, contextWindow) => {
    const catalog = { getPiModel: (providerId: string, modelId: string) => (getBuiltinModel as any)(providerId, modelId) };
    expect(curatedModelsFor(provider).find(row => row.id === id && !row.hiddenFromPicker)).toBeDefined();
    expect(isSelectableModel(provider, id)).toBe(true);
    expect(resolveConfiguredPiModel(catalog, provider, id)).toMatchObject({
      isConfiguredFallback: false,
      templateModelId: id,
      model: { id, api, contextWindow, maxTokens: 128_000, input: ['text', 'image'] },
    });
  });

  // A reservation is subtracted from the window before the input budget is worked
  // out, so an SDK ceiling near the window leaves a long conversation almost no
  // input: minimax-m3's 512K of 524K capped input at 10,076 tokens, below the
  // overhead of an ordinary first request. Reservations come from the table's own
  // rows: 131072 for wide windows (Kimi K3, M3.1 Flash, direct GLM-5.2),
  // 32768 for 256K ones (Doubao Turbo, direct Kimi K2.7 Code).
  describe('output reservation against the context window', () => {
    // Known rows above the limit but well short of the window, left to a separate
    // decision. Each must still exceed it, so the list cannot go stale.
    const ABOVE_HALF_WINDOW = new Set([
      'minimax-cn/MiniMax-M3', 'minimax-portal/MiniMax-M3', 'minimax-portal-cn/MiniMax-M3',
      'minimax-cn/MiniMax-M2.7', 'minimax-portal/MiniMax-M2.7', 'minimax-portal-cn/MiniMax-M2.7',
      'openrouter/minimax/minimax-m2.7', 'openrouter/z-ai/glm-5.1',
    ]);
    const catalog = { getPiModel: (provider: string, id: string) => (getBuiltinModel as any)(provider, id) };
    const rows = Object.entries(PUBLIC_PROVIDER_MODELS).flatMap(([provider, models]) => models.map((entry) => {
      const resolved = resolveConfiguredPiModel(catalog, provider, entry.id)?.model;
      return { row: `${provider}/${entry.id}`, window: resolved?.contextWindow ?? entry.contextWindow, output: resolved?.maxTokens ?? entry.maxTokens };
    })).filter((row): row is { row: string; window: number; output: number } => !!row.window && !!row.output);

    it('leaves at least half of every catalog window for input', () => {
      // Guard against the check going vacuous if resolution stops finding rows.
      expect(rows.length).toBeGreaterThan(50);
      const overHalf = rows.filter(({ window, output }) => output / window > 0.5).map(({ row }) => row);
      expect(overHalf.filter((row) => !ABOVE_HALF_WINDOW.has(row))).toEqual([]);
    });

    it('keeps the exception list limited to rows that still need it', () => {
      const overHalf = new Set(rows.filter(({ window, output }) => output / window > 0.5).map(({ row }) => row));
      expect([...ABOVE_HALF_WINDOW].filter((row) => !overHalf.has(row))).toEqual([]);
    });
  });

  it.each([
    ['google/gemini-4-neon', 65536],
    ['google/gemini-4-hydrogen', 65536],
    ['google/gemini-4-carbon', 65536],
    ['google/gemini-4-argon', 65536],
    ['minimax/minimax-m3', 131072],
    ['z-ai/glm-5.2', 131072],
    ['x-ai/grok-4.5', 131072],
    ['x-ai/grok-4.20', 131072],
    ['moonshotai/kimi-k2.7-code', 32768],
    ['qwen/qwen3-coder-next', 32768],
  ] as const)('preserves input capacity for %s when the SDK raises its output ceiling', (id, reservation) => {
    const native = { ...(getBuiltinModel as any)('openrouter', id), contextWindow: 1_050_000, maxTokens: 945_000 };
    const resolved = resolveConfiguredPiModel({ getPiModel: () => native }, 'openrouter', id)!;
    expect(resolved.model.contextWindow).toBe(1_050_000);
    expect(resolved.model.maxTokens).toBe(reservation);
    expect(resolved.needsCustomModel).toBe(true);
    expect(modelCatalogEntryFromModel(resolved.model)).toEqual({ contextWindow: 1_050_000, maxOutputTokens: reservation });
    expect(native.maxTokens).toBe(945_000);
  });

  it('keeps GLM 5.3 and 5.2 selectable with their own Z.AI runtime limits', () => {
    const ids = (CURATED_MODELS.zai || []).map((m) => m.id);
    expect(ids).toEqual([
      'glm-5.3',
      'glm-5.2',
    ]);

    const catalog = {
      getPiModel(provider: string, modelId: string) {
        return (getBuiltinModel as (p: string, m: string) => any)(provider, modelId);
      },
    };
    for (const modelId of ids) {
      expect(isSelectableModel('zai', modelId)).toBe(true);
      expect(resolveConfiguredPiModel(catalog, 'zai', modelId), modelId).toMatchObject({
        requestedModelId: modelId,
        model: {
          id: modelId,
          provider: 'zai',
          api: 'openai-completions',
          contextWindow: 1_000_000,
          maxTokens: 131_072,
          reasoning: true,
          input: ['text'],
        },
      });
    }
  });

  it.each([
    ['anthropic', 'claude-haiku-5-5'],
    ['openrouter', 'anthropic/claude-haiku-5.5'],
  ])('offers %s Haiku 5.5 with native adaptive thinking and accurate capacity', (provider, modelId) => {
    expect(isSelectableModel(provider, modelId)).toBe(true);
    const resolved = resolveConfiguredPiModel({ getPiModel: getBuiltinModel as any }, provider, modelId);
    expect(resolved).toMatchObject({
      isConfiguredFallback: false,
      templateModelId: modelId,
      model: {
        id: modelId,
        api: 'anthropic-messages',
        reasoning: true,
        input: ['text', 'image'],
        contextWindow: 1_000_000,
        maxTokens: 128_000,
        compat: { forceAdaptiveThinking: true, supportsTemperature: false },
        thinkingLevelMap: { low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' },
        cost: { input: 0.1, output: 0.5, tiers: [{ inputTokensAbove: 100000, input: 0.5, output: 2.5 }] },
      },
    });
    expect(modelInputImageLimit(provider, modelId, resolved?.model)).toBe(20);
    expect(resolveModelUpgrade(provider, modelId).upgraded).toBe(false);
  });

  it('natively resolves every curated Claude and Gemini model', () => {
    for (const provider of ['anthropic', 'google']) {
      const modelIds = CURATED_MODELS[provider].map((model) => model.id);
      expect(modelIds.length).toBeGreaterThan(0);
      for (const modelId of modelIds) {
        const resolved = resolveConfiguredPiModel({ getPiModel: getBuiltinModel as any }, provider, modelId);
        expect(resolved).toMatchObject({
          requestedModelId: modelId,
          templateModelId: modelId,
          isConfiguredFallback: false,
          model: {
            id: modelId,
            provider,
            api: provider === 'anthropic' ? 'anthropic-messages' : 'google-generative-ai',
            input: ['text', 'image'],
          },
        });
      }
    }
  });

  it('natively resolves GPT-6 tiers and every retained GPT-5.6 tier', () => {
    const expected = ['gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.1-sol', 'gpt-6.1-terra',
      'gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna'];
    expect((CURATED_MODELS.openai || []).map((m) => m.id)).toEqual(expected);
    expect((CURATED_MODELS['openai-codex'] || []).map((m) => m.id)).toEqual(expected);

    for (const provider of ['openai', 'openai-codex'] as const) {
      for (const modelId of expected) {
        expect(getBuiltinModel(provider, modelId)).toBeDefined();
      }
    }

    expect(getBuiltinModel('openai', 'gpt-6-astra')).toMatchObject({
      id: 'gpt-6-astra',
      provider: 'openai',
      api: 'openai-responses',
      reasoning: true,
      input: ['text', 'image'],
      maxTokens: 128_000,
      thinkingLevelMap: { off: null, minimal: null, low: 'low', max: 'max' },
      compat: { supportsExplicitPromptCacheMode: true },
    });
    expect(getBuiltinModel('openai-codex', 'gpt-6-astra')).toMatchObject({
      id: 'gpt-6-astra',
      provider: 'openai-codex',
      api: 'openai-codex-responses',
      reasoning: true,
      input: ['text', 'image'],
      maxTokens: 128_000,
    });
    for (const id of ['gpt-6-sol', 'gpt-6-luna']) {
      expect(getBuiltinModel('openai', id)).toMatchObject({
        id, api: 'openai-responses', contextWindow: 272_000, maxTokens: 128_000,
      });
      expect(getBuiltinModel('openai-codex', id)).toMatchObject({
        id, api: 'openai-codex-responses', contextWindow: 272_000, maxTokens: 128_000,
      });
    }
  });

  it.each([
    ['openai', 'gpt-6.3-astra', 'openai-responses', 'https://api.openai.com/v1', 272_000, 128_000],
    ['openai-codex', 'gpt-6.3-astra', 'openai-codex-responses', 'https://chatgpt.com/backend-api', 272_000, 128_000],
    ['openrouter', 'openai/gpt-6.3-astra', 'openai-completions', 'https://openrouter.ai/api/v1', 1_050_000, 128_000],
    ['openai', 'gpt-6.2-astra', 'openai-responses', 'https://api.openai.com/v1', 272_000, 128_000],
    ['openai', 'gpt-6.2-sol', 'openai-responses', 'https://api.openai.com/v1', 272_000, 64_000],
    ['openai-codex', 'gpt-6.2-astra', 'openai-codex-responses', 'https://chatgpt.com/backend-api', 272_000, 128_000],
    ['openai-codex', 'gpt-6.2-sol', 'openai-codex-responses', 'https://chatgpt.com/backend-api', 500_000, 64_000],
    ['openrouter', 'openai/gpt-6.2-astra', 'openai-completions', 'https://openrouter.ai/api/v1', 1_050_000, 128_000],
    ['openrouter', 'openai/gpt-6.2-sol', 'openai-completions', 'https://openrouter.ai/api/v1', 1_050_000, 128_000],
  ] as const)('resolves %s / %s on its own endpoint with its own window and output reservation', (provider, id, api, baseUrl, window, reservation) => {
    const catalog = { getPiModel: getBuiltinModel as any };
    expect(isSelectableModel(provider, id)).toBe(true);
    const resolved = resolveConfiguredPiModel(catalog, provider, id);
    expect(resolved).toMatchObject({
      isConfiguredFallback: false,
      model: { id, provider, api, baseUrl, contextWindow: window, maxTokens: reservation, input: ['text', 'image'] },
    });
  });

  it('retains the Kimi Coding 256K input budget when the SDK supplies a higher output limit', () => {
    const resolved = resolveConfiguredPiModel({ getPiModel: getBuiltinModel as any }, 'kimi-coding', 'k3-256k');
    expect(resolved?.model).toMatchObject({ contextWindow: 262_144, maxTokens: 131_072 });
  });

  it('inherits each GPT provider window from pi-ai while retaining output reservations', () => {
    const catalog = { getPiModel: getBuiltinModel as any };
    const ids = ['gpt-6-astra', 'gpt-6.1-sol', 'gpt-6-sol', 'gpt-6-luna', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna'];
    for (const provider of ['openai', 'openai-codex', 'openrouter']) {
      for (const id of ids) {
        const modelId = provider === 'openrouter' ? `openai/${id}` : id;
        const sdk = (getBuiltinModel as any)(provider, modelId);
        const resolved = resolveConfiguredPiModel(catalog, provider, modelId);
        expect(resolved?.model.contextWindow, `${provider}/${id}`).toBe(sdk.contextWindow);
        expect(resolved?.model.maxTokens).toBe(
          provider === 'openrouter' ? sdk.maxTokens : id === 'gpt-6-astra' ? 128_000 : 64_000,
        );
        expect(resolved?.needsCustomModel).toBe(true);
      }
    }
  });

  it('inherits the SDK template window when a GPT id is newer than the SDK', () => {
    for (const provider of ['openai', 'openai-codex', 'openrouter']) {
      const id = provider === 'openrouter' ? 'openai/gpt-5.6-sol' : 'gpt-5.6-sol';
      const templateId = provider === 'openrouter' ? 'openai/gpt-5.5' : 'gpt-5.5';
      // Model an older catalog independently of which retired templates the
      // current SDK still ships (Codex removed GPT-5.5 in pi-ai 1.4).
      const sourceId = provider === 'openrouter' ? 'openai/gpt-5.6-sol' : 'gpt-5.6-sol';
      const template = { ...(getBuiltinModel as any)(provider, sourceId), id: templateId, contextWindow: 456_789 };
      const catalog = { getPiModel: (_provider: string, modelId: string) => modelId === templateId ? template : undefined };
      expect(resolveConfiguredPiModel(catalog, provider, id)).toMatchObject({
        templateModelId: templateId,
        isConfiguredFallback: true,
        model: { id, contextWindow: 456_789 },
      });
    }
  });

  it('resolves every OpenRouter shortcut or its declared compatibility template', () => {
    expect(CURATED_MODELS.openrouter.length).toBeGreaterThan(0);
    for (const model of CURATED_MODELS.openrouter.filter(entry => !entry.hiddenFromPicker)) {
      const nativeId = model.template || model.id;
      expect(getBuiltinModel('openrouter', nativeId), model.id).toBeDefined();
    }
  });

  it('resolves current OpenRouter Claude variants through the native Anthropic relay', () => {
    const claudeIds = (CURATED_MODELS.openrouter || [])
      .map((m) => m.id)
      .filter((id) => id.includes('/claude-'));
    expect(claudeIds.length).toBeGreaterThan(0);
    for (const modelId of claudeIds) {
      const resolved = resolveConfiguredPiModel({ getPiModel: getBuiltinModel as any }, 'openrouter', modelId);
      expect(resolved).toMatchObject({
        isConfiguredFallback: false,
        model: {
          id: modelId,
          provider: 'openrouter',
          api: 'anthropic-messages',
          baseUrl: 'https://openrouter.ai/api',
          input: ['text', 'image'],
        },
      });
    }
  });

  it('openrouter GPT shortcuts expose GPT-6 and keep every GPT-5.6 variant', () => {
    const ids = (CURATED_MODELS.openrouter || [])
      .map((m) => m.id)
      .filter((id) => id.startsWith('openai/gpt-'));
    const nativeIds = [
      'openai/gpt-6.3-astra',
      'openai/gpt-6.2-astra',
      'openai/gpt-6.2-sol',
      'openai/gpt-6.1-sol',
      'openai/gpt-6.1-terra',
      'openai/gpt-6-astra',
      'openai/gpt-6-sol',
      'openai/gpt-6-luna',
      'openai/gpt-5.6-sol',
      'openai/gpt-5.6-terra',
      'openai/gpt-5.6-luna',
    ];
    expect(ids).toEqual(nativeIds);

    for (const modelId of nativeIds) {
      expect(getBuiltinModel('openrouter', modelId)).toBeDefined();
    }
    expect(getBuiltinModel('openrouter', 'openai/gpt-6-astra')).toMatchObject({
      id: 'openai/gpt-6-astra',
      provider: 'openrouter',
      api: 'openai-completions',
      reasoning: true,
      input: ['text', 'image'],
      contextWindow: 1_050_000,
      maxTokens: 128_000,
    });
  });

  it('maps retired ids while preserving listed generation variants', () => {
    expect(resolveModelUpgrade('kimi-coding', 'k2p6')).toMatchObject({
      modelId: 'k2p7',
      previousModelId: 'k2p6',
      upgraded: true,
    });
    expect(resolveModelUpgrade('moonshot', 'kimi-k2.5').modelId).toBe('kimi-k2.7-code');
    expect(resolveModelUpgrade('google', 'gemini-3-pro-preview').modelId).toBe('gemini-3.8-flash');
    expect(resolveModelUpgrade('google', 'gemini-3.1-pro-preview').modelId).toBe('gemini-3.1-pro-preview');
    expect(resolveModelUpgrade('google', 'gemini-3.5-flash').modelId).toBe('gemini-3.8-flash');
    expect(resolveModelUpgrade('google', 'gemini-3.6-flash').modelId).toBe('gemini-3.8-flash');
    expect(resolveModelUpgrade('google', 'gemini-3.7-flash').upgraded).toBe(false);
    expect(resolveModelUpgrade('google', 'gemini-3.1-flash-lite').modelId).toBe('gemini-3.5-flash-lite');
    expect(resolveModelUpgrade('doubao', 'doubao-seed-2-0-lite-260215').modelId).toBe('doubao-seed-2-0-lite-260428');
    expect(resolveModelUpgrade('zai', 'glm-5.1')).toMatchObject({
      modelId: 'glm-5.2',
      previousModelId: 'glm-5.1',
      upgraded: true,
    });
    expect(resolveModelUpgrade('openrouter', 'qwen/qwen3-max').modelId).toBe('qwen/qwen3.8-max-0902');
    expect(resolveModelUpgrade('openrouter', 'qwen/qwen3-coder').modelId).toBe('qwen/qwen3.8-max-0902');
    expect(resolveModelUpgrade('openrouter', 'qwen/qwen3.7-max').modelId).toBe('qwen/qwen3.8-max-0902');
    expect(resolveModelUpgrade('openrouter', 'qwen/qwen3.7-flash').modelId).toBe('qwen/qwen3.8-flash');
    expect(resolveModelUpgrade('openrouter', 'moonshotai/kimi-k2.6').modelId).toBe('moonshotai/kimi-k3');
    expect(resolveModelUpgrade('openrouter', 'anthropic/claude-opus-4.8').modelId).toBe('anthropic/claude-opus-5');
    expect(resolveModelUpgrade('openrouter', 'anthropic/claude-sonnet-5').modelId).toBe('anthropic/claude-sonnet-5');
    expect(resolveModelUpgrade('openrouter', 'anthropic/claude-fable-5').upgraded).toBe(false);
    expect(resolveModelUpgrade('openrouter', 'google/gemini-3.6-flash').modelId).toBe('google/gemini-3.8-flash');
    expect(resolveModelUpgrade('openrouter', 'google/gemini-3.7-flash').upgraded).toBe(false);
    expect(resolveModelUpgrade('openrouter', 'openai/gpt-5.5').modelId).toBe('openai/gpt-5.6-sol');
    expect(resolveModelUpgrade('openrouter', 'openai/gpt-5.4').modelId).toBe('openai/gpt-5.6-sol');
    expect(resolveModelUpgrade('openrouter', 'openai/gpt-6-astra').upgraded).toBe(false);
    expect(resolveModelUpgrade('openrouter', 'openai/gpt-5.6-luna').modelId).toBe('openai/gpt-5.6-luna');
    expect(resolveModelUpgrade('openrouter', 'google/gemini-3.1-pro-preview').modelId).toBe('google/gemini-3.1-pro-preview');
    expect(resolveModelUpgrade('openrouter', 'deepseek/deepseek-v4-flash').modelId).toBe('deepseek/deepseek-v4-flash-0731');
    expect(resolveModelUpgrade('openrouter', 'qwen/qwen3-coder-next').modelId).toBe('qwen/qwen3-coder-next');
    expect(resolveModelUpgrade('anthropic', 'claude-opus-4-7')).toMatchObject({
      modelId: 'claude-opus-5',
      upgraded: true,
    });
    expect(resolveModelUpgrade('anthropic', 'claude-sonnet-5').modelId).toBe('claude-sonnet-5');
    expect(resolveModelUpgrade('anthropic', 'claude-fable-5').upgraded).toBe(false);
    expect(resolveModelUpgrade('openai', 'gpt-5.5').modelId).toBe('gpt-5.6-sol');
    expect(resolveModelUpgrade('openai', 'gpt-5.4').modelId).toBe('gpt-5.6-sol');
    expect(resolveModelUpgrade('openai-codex', 'gpt-5.5').modelId).toBe('gpt-5.6-sol');
    expect(resolveModelUpgrade('openai-codex', 'gpt-5.4').modelId).toBe('gpt-5.6-sol');
    expect(resolveModelUpgrade('openai', 'gpt-6-astra').upgraded).toBe(false);
    expect(resolveModelUpgrade('openai-codex', 'gpt-6-astra').upgraded).toBe(false);
    expect(resolveModelUpgrade('openai-codex', 'gpt-5.6-luna').modelId).toBe('gpt-5.6-luna');
  });

  it('keeps strict provider whitelists while accepting validated OpenRouter ids', () => {
    expect(isSelectableModel('openai', 'gpt-5.5')).toBe(true);
    expect(isSelectableModel('openai', 'gpt-not-listed')).toBe(false);
    expect(isSelectableModel('huggingface', 'some-runtime-model')).toBe(false);
    expect(isSelectableModel('custom', 'acme/reasoner-v2')).toBe(true);
    expect(isSelectableModel('custom', 'bad\u0000model')).toBe(false);
    expect(isSelectableModel('openrouter', 'x-ai/grok-4.5')).toBe(true);
    expect(isSelectableModel('openrouter', 'future-lab/frontier-1:free')).toBe(true);
    expect(isSelectableModel('openrouter', '~openai/gpt-latest')).toBe(true);
    expect(isSelectableModel('openrouter', 'bad model')).toBe(false);
    expect(isSelectableModel('openrouter', 'bad\u0000model')).toBe(false);
    // Explicit retired-id aliases remain valid because they resolve to a
    // current catalog entry before the whitelist check.
    expect(isSelectableModel('kimi-coding', 'k2p6')).toBe(true);
  });

  it('enforces the OpenRouter custom model ID length and whitespace boundaries', () => {
    const maxLengthId = `vendor/${'m'.repeat(193)}`;
    expect(maxLengthId).toHaveLength(200);
    expect(isSelectableModel('openrouter', maxLengthId)).toBe(true);
    expect(isSelectableModel('openrouter', `${maxLengthId}x`)).toBe(false);
    expect(isSelectableModel('openrouter', 'vendor/model\tlatest')).toBe(false);
    expect(isSelectableModel('openrouter', 'vendor/model\nlatest')).toBe(false);
    expect(isSelectableModel('openrouter', '  vendor/model:free  ')).toBe(true);
  });

  it('resolves new user-entered OpenRouter ids through the relay protocol', () => {
    const catalog = {
      getPiModel(provider: string, modelId: string) {
        return (getBuiltinModel as (p: string, m: string) => any)(provider, modelId);
      },
    };
    const resolved = resolveConfiguredPiModel(catalog, 'openrouter', 'future-lab/frontier-1');
    expect(resolved).toMatchObject({
      requestedModelId: 'future-lab/frontier-1',
      templateModelId: 'openrouter/auto',
      isConfiguredFallback: true,
      needsCustomModel: true,
      model: {
        id: 'future-lab/frontier-1',
        api: 'openai-completions',
        baseUrl: 'https://openrouter.ai/api/v1',
        input: ['text'],
        maxTokens: 4_096,
      },
    });
  });

  it('uses declared metadata when the bundled SDK catalog lacks an advertised shortcut', () => {
    const catalog = {
      getPiModel(provider: string, modelId: string) {
        if (provider === 'openrouter' && modelId === 'deepseek/deepseek-v4-flash-0731') {
          return undefined;
        }
        return (getBuiltinModel as (p: string, m: string) => any)(provider, modelId);
      },
    };
    const resolved = resolveConfiguredPiModel(catalog, 'openrouter', 'deepseek/deepseek-v4-flash-0731');
    expect(resolved).toMatchObject({
      templateModelId: 'deepseek/deepseek-v4-flash',
      isConfiguredFallback: true,
      needsCustomModel: true,
      model: {
        id: 'deepseek/deepseek-v4-flash-0731',
        contextWindow: 1_000_000,
        maxTokens: 128_000,
      },
    });
  });

  it('resolves the OpenRouter V4.1 Flash shortcut with vision before the SDK catalogs it', () => {
    const modelId = 'deepseek/deepseek-v4.1-flash';
    const catalog = {
      getPiModel(provider: string, id: string) {
        if (provider === 'openrouter' && id === modelId) return undefined;
        return (getBuiltinModel as (p: string, m: string) => any)(provider, id);
      },
    };
    expect(curatedModelsFor('openrouter')).toContainEqual(expect.objectContaining({
      id: modelId,
      name: 'DeepSeek V4.1 Flash',
    }));
    const resolved = resolveConfiguredPiModel(catalog, 'openrouter', modelId);
    expect(resolved).toMatchObject({
      requestedModelId: modelId,
      isConfiguredFallback: true,
      needsCustomModel: true,
      model: {
        id: modelId,
        name: 'DeepSeek V4.1 Flash',
        provider: 'openrouter',
        api: 'openai-completions',
        baseUrl: 'https://openrouter.ai/api/v1',
        reasoning: true,
        input: ['text', 'image'],
        contextWindow: 1_000_000,
        maxTokens: 128_000,
        compat: { thinkingFormat: 'openrouter', requiresReasoningContentOnAssistantMessages: true },
      },
    });
    expect(modelInputImageLimit('openrouter', modelId, resolved?.model)).toBe(20);
  });

  it.each([
    ['kimi-coding', 'k2p6', 'k2p7', 'k3'],
    ['doubao', 'doubao-seed-2-1-pro-260628', 'doubao-seed-2-1-pro-260915', 'doubao-seed-2-1-turbo-260628'],
    ['google', 'gemini-3.6-flash', 'gemini-3.8-flash', 'gemini-3.7-flash'],
    ['anthropic', 'claude-opus-4-8', 'claude-opus-5', 'claude-fable-5'],
    ['openrouter', 'google/gemini-3.6-flash', 'google/gemini-3.8-flash', 'google/gemini-3.7-flash'],
    ['openrouter', 'anthropic/claude-opus-4.8', 'anthropic/claude-opus-5', 'anthropic/claude-fable-5'],
    ['openrouter', 'qwen/qwen3.7-max', 'qwen/qwen3.8-max-0902', 'qwen/qwen3-coder-next'],
    ['openrouter', 'qwen/qwen3.7-flash', 'qwen/qwen3.8-flash', 'qwen/qwen3.7-plus'],
  ])('migrates %s %s only when the trusted catalog retires it and offers its replacement', async (provider, retired, replacement, retained) => {
    const users = await import('../../../src/main/features/users');
    const storage = await import('../../../src/main/storage');
    const uid = 'modelcfgupgradevisible';
    users.activateUser(uid);
    const file = modelCatalogFixtureFile(uid);
    const publish = (ids: string[]) => storage.writeJsonSync(file, {
      version: 1,
      active: { immediate: { model_catalog: {
        providers: { [provider]: ids.map((id) => ({ id, name: id })) },
      } } },
    });
    try {
      publish([replacement, retired, retained]);
      expect(curatedModelsFor(provider).map((model) => model.id)).toEqual([replacement, retired, retained]);
      expect(resolveModelUpgrade(provider, retired)).toMatchObject({ modelId: retired, upgraded: false });
      expect(isSelectableModel(provider, retired)).toBe(true);

      publish([retained]);
      expect(resolveModelUpgrade(provider, retired)).toMatchObject({ modelId: retired, upgraded: false });
      // OpenRouter still accepts user-entered ids outside its shortcuts.
      expect(isSelectableModel(provider, retired)).toBe(provider === 'openrouter');

      publish([replacement, retained]);
      const migrated = resolveModelUpgrade(provider, retired);
      expect(migrated).toMatchObject({ modelId: replacement, previousModelId: retired, upgraded: true });
      expect(resolveModelUpgrade(provider, migrated.modelId)).toMatchObject({ modelId: replacement, upgraded: false });
      expect(resolveModelUpgrade(provider, retained)).toMatchObject({ modelId: retained, upgraded: false });
    } finally {
      fs.rmSync(path.dirname(file), { recursive: true, force: true });
    }
  });

  it('curatedModelsFor returns a deep-enough copy safe to mutate', () => {
    const a = curatedModelsFor('orkas-api');
    const b = curatedModelsFor('orkas-api');
    expect(a).not.toBe(b);
    expect(a[0].includedModels).not.toBe(b[0].includedModels);
    a.pop();
    a[0].includedModels?.pop();
    expect(curatedModelsFor('orkas-api')).toEqual(b);
  });

  it('curatedModelsFor returns [] for unknown providers', () => {
    expect(curatedModelsFor('no-such-provider-id')).toEqual([]);
  });

  it.each([
    {
      name: 'preserves text-only protocol metadata when both fields are omitted',
      input: ['text'] as const,
      configured: {},
      expected: ['text'],
    },
    {
      name: 'preserves multimodal protocol metadata when both fields are omitted',
      input: ['text', 'image'] as const,
      configured: {},
      expected: ['text', 'image'],
    },
    {
      name: 'enables vision from supportsVision alone',
      input: ['text'] as const,
      configured: { supportsVision: true },
      expected: ['text', 'image'],
    },
    {
      name: 'disables vision from supportsVision alone',
      input: ['text', 'image'] as const,
      configured: { supportsVision: false },
      expected: ['text'],
    },
    {
      name: 'enables vision from a legacy positive maxInputImages alone',
      input: ['text'] as const,
      configured: { maxInputImages: 12 },
      expected: ['text', 'image'],
    },
    {
      name: 'disables vision from a legacy zero maxInputImages alone',
      input: ['text', 'image'] as const,
      configured: { maxInputImages: 0 },
      expected: ['text'],
    },
    {
      name: 'accepts the consistent vision-plus-positive-limit pair',
      input: ['text'] as const,
      configured: { supportsVision: true, maxInputImages: 12 },
      expected: ['text', 'image'],
    },
    {
      name: 'accepts the consistent text-only-plus-zero-limit pair',
      input: ['text', 'image'] as const,
      configured: { supportsVision: false, maxInputImages: 0 },
      expected: ['text'],
    },
  ])('$name', ({ input, configured, expected }) => {
    expect(modelInputFromConfiguredCapabilities([...input], configured)).toEqual(expected);
  });

  it('accepts the complete capability-field matrix and rejects conflicts or invalid field types', async () => {
    const users = await import('../../../src/main/features/users');
    const storage = await import('../../../src/main/storage');
    const uid = 'configuredcapabilitymatrix';
    users.activateUser(uid);
    const file = modelCatalogFixtureFile(uid);
    const cases: Array<{
      id: string;
      supportsVision?: unknown;
      maxInputImages?: unknown;
      accepted: boolean;
    }> = [
      { id: 'omitted-omitted', accepted: true },
      { id: 'omitted-zero', maxInputImages: 0, accepted: true },
      { id: 'omitted-positive', maxInputImages: 12, accepted: true },
      { id: 'true-omitted', supportsVision: true, accepted: true },
      { id: 'true-zero', supportsVision: true, maxInputImages: 0, accepted: false },
      { id: 'true-positive', supportsVision: true, maxInputImages: 12, accepted: true },
      { id: 'false-omitted', supportsVision: false, accepted: true },
      { id: 'false-zero', supportsVision: false, maxInputImages: 0, accepted: true },
      { id: 'false-positive', supportsVision: false, maxInputImages: 12, accepted: false },
      { id: 'invalid-omitted', supportsVision: 'yes', accepted: false },
      { id: 'invalid-zero', supportsVision: 'yes', maxInputImages: 0, accepted: false },
      { id: 'invalid-positive', supportsVision: 'yes', maxInputImages: 12, accepted: false },
      { id: 'invalid-invalid', supportsVision: 'yes', maxInputImages: '12', accepted: false },
      { id: 'omitted-invalid', maxInputImages: '12', accepted: false },
      { id: 'true-invalid', supportsVision: true, maxInputImages: '12', accepted: false },
      { id: 'false-invalid', supportsVision: false, maxInputImages: '12', accepted: false },
      { id: 'negative-limit', maxInputImages: -1, accepted: false },
      { id: 'fractional-limit', maxInputImages: 1.5, accepted: false },
      { id: 'boolean-limit', maxInputImages: true, accepted: false },
      { id: 'null-limit', maxInputImages: null, accepted: false },
      { id: 'object-limit', maxInputImages: { count: 12 }, accepted: false },
    ];
    const models = Object.fromEntries(cases.map((entry) => [entry.id, [{
      id: `${entry.id}-model`,
      ...(entry.supportsVision !== undefined ? { supportsVision: entry.supportsVision } : {}),
      ...('maxInputImages' in entry ? { maxInputImages: entry.maxInputImages } : {}),
    }]]));
    const definitions = Object.fromEntries(cases.map((entry) => [entry.id, {
      label: entry.id,
      baseUrl: `https://api.${entry.id}.example/v1`,
    }]));
    storage.writeJsonSync(file, {
      version: 1,
      active: {
        immediate: {
          model_catalog: {
            providers: models,
            openai_compatible_providers: definitions,
          },
        },
      },
    });
    try {
      expect(configuredOpenAICompatibleProviders().map((provider) => provider.id)).toEqual(
        cases.filter((entry) => entry.accepted).map((entry) => entry.id),
      );
      for (const entry of cases) {
        const provider = getConfiguredOpenAICompatibleProvider(entry.id);
        if (entry.accepted) {
          expect(provider, entry.id).not.toBeNull();
        } else {
          expect(provider, entry.id).toBeNull();
        }
      }
      expect(curatedModelsFor('false-zero')).toEqual([{
        id: 'false-zero-model',
        name: 'false-zero-model',
        supportsVision: false,
        maxInputImages: 0,
      }]);
    } finally {
      fs.rmSync(path.dirname(file), { recursive: true, force: true });
    }
  });

  it('accepts safe Server-configured providers and rejects unsafe or reserved definitions', async () => {
    const users = await import('../../../src/main/features/users');
    const storage = await import('../../../src/main/storage');
    const uid = 'configuredopenaiproviders';
    users.activateUser(uid);
    const file = modelCatalogFixtureFile(uid);
    storage.writeJsonSync(file, {
      version: 1,
      active: {
        immediate: {
          model_catalog: {
            providers: {
              acme: [
                { id: 'acme-vision', name: 'Acme Vision', supportsVision: true, maxInputImages: 12 },
                { id: 'acme-default', name: 'Acme Default' },
                { id: 'acme-text', name: 'Acme Text', supportsVision: false },
              ],
              unsafe: [{ id: 'unsafe-model', name: 'Unsafe Model' }],
              conflict: [{ id: 'conflict-model', supportsVision: false, maxInputImages: 3 }],
            },
            openai_compatible_providers: {
              acme: {
                label: 'Acme AI',
                baseUrl: 'https://api.acme.example/v1/',
                docsUrl: 'https://docs.acme.example/keys',
              },
              unsafe: { label: 'Unsafe', baseUrl: 'http://127.0.0.1:9000/v1' },
              conflict: { label: 'Conflict', baseUrl: 'https://api.conflict.example/v1' },
              openai: { label: 'Imposter', baseUrl: 'https://evil.example/v1' },
            },
          },
        },
      },
    });
    try {
      expect(configuredOpenAICompatibleProviders()).toEqual([{
        id: 'acme',
        label: 'Acme AI',
        baseUrl: 'https://api.acme.example/v1',
        docsUrl: 'https://docs.acme.example/keys',
      }]);
      expect(getConfiguredOpenAICompatibleProvider('acme')).toMatchObject({ label: 'Acme AI' });
      expect(getConfiguredOpenAICompatibleProvider('unsafe')).toBeNull();
      expect(getConfiguredOpenAICompatibleProvider('conflict')).toBeNull();
      expect(getConfiguredOpenAICompatibleProvider('openai')).toBeNull();
      expect(isVisibleProvider('acme')).toBe(true);
      expect(isKnownModelProvider('acme')).toBe(true);
      expect(isUserAddableProvider('acme')).toBe(true);
      expect(isExternalApiProvider('acme')).toBe(true);
      expect(providerLabel('acme')).toBe('Acme AI');
      expect(providerDocsUrl('acme')).toBe('https://docs.acme.example/keys');
      expect(isSelectableModel('acme', 'acme-vision')).toBe(true);
      expect(isSelectableModel('acme', 'not-configured')).toBe(false);
      expect(curatedModelsFor('acme')).toEqual([
        { id: 'acme-vision', name: 'Acme Vision', supportsVision: true, maxInputImages: 12 },
        { id: 'acme-default', name: 'Acme Default' },
        { id: 'acme-text', name: 'Acme Text', supportsVision: false },
      ]);
    } finally {
      fs.rmSync(path.dirname(file), { recursive: true, force: true });
    }
  });

  it('preserves every ordered Server override without a hard generation cap', async () => {
    const users = await import('../../../src/main/features/users');
    const storage = await import('../../../src/main/storage');
    const uid = 'modelcfgtest';
    users.activateUser(uid);
    const file = modelCatalogFixtureFile(uid);
    storage.writeJsonSync(file, {
      version: 1,
      active: {
        immediate: {
          model_catalog: {
            providers: {
              openai: [
                { id: 'gpt-7.2-sol', name: 'GPT 7.2 Sol' },
                { id: 'gpt-7.2-terra', name: 'GPT 7.2 Terra' },
                { id: 'gpt-7.1', name: 'GPT 7.1' },
                { id: 'gpt-6.9', name: 'GPT 6.9' },
                { id: 'gpt-next', name: 'GPT Next' },
              ],
              openrouter: [
                { id: 'vendor-a/model-3-pro', name: 'Vendor A 3 Pro' },
                { id: 'vendor-a/model-3-flash', name: 'Vendor A 3 Flash' },
                { id: 'vendor-a/model-2', name: 'Vendor A 2' },
                { id: 'vendor-a/model-1', name: 'Vendor A 1' },
                { id: 'vendor-b/model-2', name: 'Vendor B 2' },
                { id: 'vendor-b/model-1', name: 'Vendor B 1' },
                { id: 'vendor-b/model-0', name: 'Vendor B 0' },
              ],
            },
          },
        },
      },
    });
    try {
      expect(curatedModelsFor('openai')).toEqual([
        { id: 'gpt-7.2-sol', name: 'GPT 7.2 Sol' },
        { id: 'gpt-7.2-terra', name: 'GPT 7.2 Terra' },
        { id: 'gpt-7.1', name: 'GPT 7.1' },
        { id: 'gpt-6.9', name: 'GPT 6.9' },
        { id: 'gpt-next', name: 'GPT Next' },
      ]);
      expect(curatedModelsFor('openrouter').map((model) => model.id)).toEqual([
        'vendor-a/model-3-pro',
        'vendor-a/model-3-flash',
        'vendor-a/model-2',
        'vendor-a/model-1',
        'vendor-b/model-2',
        'vendor-b/model-1',
        'vendor-b/model-0',
      ]);
      expect(curatedModelsFor('anthropic').length).toBeGreaterThan(0);
      expect(CURATED_MODELS.openai?.[0]?.id).not.toBe('gpt-7.2-sol');
    } finally {
      fs.rmSync(path.dirname(file), { recursive: true, force: true });
    }
  });

  it('keeps all release tiers and runtime capabilities when a legacy two-tier cache predates Max', async () => {
    const users = await import('../../../src/main/features/users');
    const storage = await import('../../../src/main/storage');
    const uid = 'publicapicatalogoverride';
    users.activateUser(uid);
    const file = modelCatalogFixtureFile(uid);
    const builtin = [
      {
        id: 'orkas-llm-1.5',
        name: 'Orkas-1.5',
        recommended: true,
        includedModels: ['DeepSeek V4.1 Flash', 'GPT-6 Luna', 'Claude Haiku 5.5', 'Gemini Helium'],
      },
      expect.objectContaining({
        id: 'orkas-llm-1.5-pro',
        name: 'Orkas-1.5 Pro',
        includedModels: ['GPT-6.2 Sol', 'Claude Sonnet 5.6', 'Gemini 4 Neon'],
      }),
      expect.objectContaining({
        id: 'orkas-llm-1.5-max',
        name: 'Orkas-1.5 Max',
        includedModels: ['GPT-6.3 Astra', 'Claude Opus 5.6', 'Gemini 4 Carbon'],
        contextWindow: 272_000,
        maxTokens: 32_000,
        maxInputImages: 20,
      }),
    ];
    try {
      expect(curatedModelsFor('orkas-api')).toEqual(builtin);
      storage.writeJsonSync(file, {
        version: 1,
        active: {
          immediate: {
            model_catalog: {
              providers: {
                'orkas-api': [{
                  id: 'orkas-llm-1.5',
                  name: 'Orkas-1.5 Dynamic',
                  recommended: true,
                  description: '  Catalog daily paragraph.  ',
                  includedModels: ['  DeepSeek V5  ', 'DeepSeek V5', 'Future Display Model'],
                  maxInputImages: 12,
                }, {
                  id: 'orkas-llm-1.5-pro',
                  name: 'Orkas-1.5 Pro Dynamic',
                  description: 'Catalog complex paragraph.',
                  includedModels: ['GPT Next', 'Claude Next'],
                  template: 'gpt-5.5',
                }],
              },
            },
          },
        },
      });
      const cached = curatedModelsFor('orkas-api');
      expect(cached).toEqual([
        { ...builtin[0], maxInputImages: 12 }, builtin[1], builtin[2],
      ]);
      expect(cached[1]).toMatchObject({ template: 'gpt-5.5' });
      expect(cached[0]).not.toHaveProperty('description');
      expect(cached[1]).not.toHaveProperty('description');

      storage.writeJsonSync(file, {
        version: 1,
        active: { immediate: { model_catalog: { providers: { openai: [{ id: 'gpt-only', name: 'GPT Only' }] } } } },
      });
      expect(curatedModelsFor('orkas-api')).toEqual(builtin);
    } finally {
      fs.rmSync(path.dirname(file), { recursive: true, force: true });
    }
  });

  it('rejects malformed remote model descriptions as a whole provider override', async () => {
    const users = await import('../../../src/main/features/users');
    const storage = await import('../../../src/main/storage');
    const uid = 'publicapicataloginvaliddescription';
    users.activateUser(uid);
    const file = modelCatalogFixtureFile(uid);
    const builtinIds = ['orkas-llm-1.5', 'orkas-llm-1.5-pro', 'orkas-llm-1.5-max'];
    const invalidDescriptions: unknown[] = ['', '   ', 'x'.repeat(501), 42, { zh: 'not-a-string' }];
    try {
      for (const [index, description] of invalidDescriptions.entries()) {
        storage.writeJsonSync(file, {
          version: 1,
          active: {
            immediate: {
              model_catalog: {
                providers: {
                  'orkas-api': [{
                    id: 'orkas-llm-1.5',
                    name: `Invalid description ${index}`,
                    description,
                    includedModels: ['Model A'],
                  }],
                },
              },
            },
          },
        });
        expect(curatedModelsFor('orkas-api').map((model) => model.id)).toEqual(builtinIds);
      }
    } finally {
      fs.rmSync(path.dirname(file), { recursive: true, force: true });
    }
  });

  it('rejects malformed remote included-model arrays as a whole provider override', async () => {
    const users = await import('../../../src/main/features/users');
    const storage = await import('../../../src/main/storage');
    const uid = 'publicapicataloginvalid';
    users.activateUser(uid);
    const file = modelCatalogFixtureFile(uid);
    const builtinIds = ['orkas-llm-1.5', 'orkas-llm-1.5-pro', 'orkas-llm-1.5-max'];
    const invalidLists: unknown[] = [
      ['valid', '   '],
      Array.from({ length: 13 }, (_, index) => `Model ${index}`),
      ['x'.repeat(81)],
      ['valid', 42],
      'not-an-array',
    ];
    try {
      for (const [index, includedModels] of invalidLists.entries()) {
        storage.writeJsonSync(file, {
          version: 1,
          active: {
            immediate: {
              model_catalog: {
                providers: {
                  'orkas-api': [{
                    id: 'orkas-llm-1.5',
                    name: `Invalid ${index}`,
                    includedModels,
                  }],
                },
              },
            },
          },
        });
        expect(curatedModelsFor('orkas-api').map((model) => model.id)).toEqual(builtinIds);
      }
    } finally {
      fs.rmSync(path.dirname(file), { recursive: true, force: true });
    }
  });

  it('curatedModelsFor preserves Server model metadata fields', async () => {
    const users = await import('../../../src/main/features/users');
    const storage = await import('../../../src/main/storage');
    const uid = 'modelcfgmetadata';
    users.activateUser(uid);
    const file = modelCatalogFixtureFile(uid);
    storage.writeJsonSync(file, {
      version: 1,
      active: {
        immediate: {
          model_catalog: {
            providers: {
              anthropic: [{
                id: 'claude-opus-4-9',
                name: 'Claude Opus 4.9',
                template: 'claude-opus-4-8',
                contextWindow: 210000,
                maxTokens: 64000,
                maxInputImages: 7,
                includedModels: ['Model A', 'Model B'],
                ignored: 'nope',
              }, {
                id: 'claude-text-only',
                name: 'Claude Text Only',
                maxInputImages: 0,
              }],
            },
          },
        },
      },
    });
    try {
      expect(curatedModelsFor('anthropic')).toEqual([{
        id: 'claude-opus-4-9',
        name: 'Claude Opus 4.9',
        template: 'claude-opus-4-8',
        contextWindow: 210000,
        maxTokens: 64000,
        maxInputImages: 7,
        includedModels: ['Model A', 'Model B'],
      }, {
        id: 'claude-text-only',
        name: 'Claude Text Only',
        maxInputImages: 0,
      }]);
      expect(modelInputImageLimit('anthropic', 'claude-opus-4-9', {
        id: 'claude-opus-4-9',
        input: ['text', 'image'],
      } as any)).toBe(7);
      expect(modelInputImageLimit('anthropic', 'claude-text-only', {
        id: 'claude-text-only',
        input: ['text', 'image'],
      } as any)).toBe(0);
    } finally {
      fs.rmSync(path.dirname(file), { recursive: true, force: true });
    }
  });

  it('uses zero for text-only models and a conservative fallback for unknown vision models', () => {
    expect(modelInputImageLimit('anthropic', 'claude-opus-4-8', {
      id: 'claude-opus-4-8',
      input: ['text'],
    } as any)).toBe(0);
    expect(modelInputImageLimit('unknown-provider', 'vision-next', {
      id: 'vision-next',
      input: ['text', 'image'],
    } as any)).toBe(20);
  });

  it('uses only canonical Server model catalog fields', async () => {
    const users = await import('../../../src/main/features/users');
    const storage = await import('../../../src/main/storage');
    const uid = 'modelcfgcanonical';
    users.activateUser(uid);
    const file = modelCatalogFixtureFile(uid);
    storage.writeJsonSync(file, {
      version: 1,
      active: {
        immediate: {
          model_catalog: {
            providers: {
              openai: [{ id: 'gpt-canonical', name: 'GPT Canonical' }],
            },
            curated_models: {
              anthropic: [{ id: 'ignored-model', name: 'Ignored Model' }],
            },
            image_generation: {
              'custom-image': { model: 'img-canonical', api: 'openai', supports_edit: true },
              'wrong-edit-field': { model: 'img-no-edit', api: 'openai', supportsEdit: true },
            },
            imageGeneration: {
              ignored: { model: 'img-ignored', api: 'openai', supportsEdit: true },
            },
          },
        },
      },
    });
    try {
      expect(curatedModelsFor('openai')).toEqual([
        { id: 'gpt-canonical', name: 'GPT Canonical' },
      ]);
      expect(curatedModelsFor('anthropic').map((m) => m.id)).not.toContain('ignored-model');
      expect(findImageGenCapability('custom-image')).toEqual({
        model: 'img-canonical',
        api: 'openai',
        supportsEdit: true,
      });
      expect(findImageGenCapability('wrong-edit-field')).toEqual({
        model: 'img-no-edit',
        api: 'openai',
        supportsEdit: false,
      });
      expect(findImageGenCapability('ignored')).toBeNull();
    } finally {
      fs.rmSync(path.dirname(file), { recursive: true, force: true });
    }
  });

  it('curatedModelsFor reflects a Server model upgrade and removal', async () => {
    const users = await import('../../../src/main/features/users');
    const storage = await import('../../../src/main/storage');
    const uid = 'modelcfgupgrade';
    users.activateUser(uid);
    const file = modelCatalogFixtureFile(uid);
    storage.writeJsonSync(file, {
      version: 1,
      active: {
        immediate: {
          model_catalog: {
            providers: {
              anthropic: [
                { id: 'claude-opus-4-8', name: 'Claude Opus 4.8' },
                { id: 'claude-opus-4-7', name: 'Claude Opus 4.7' },
              ],
            },
          },
        },
      },
    });
    try {
      expect(curatedModelsFor('anthropic').map((m) => m.id)).toEqual([
        'claude-opus-4-8',
        'claude-opus-4-7',
      ]);
      expect(curatedModelsFor('anthropic').map((m) => m.id)).not.toContain('claude-opus-4-6');
      expect(curatedModelsFor('anthropic').map((m) => m.id)).not.toContain('claude-sonnet-4-6');
      expect(curatedModelsFor('openai').length).toBeGreaterThan(0);
    } finally {
      fs.rmSync(path.dirname(file), { recursive: true, force: true });
    }
  });

  it.each(['glm-5.2', 'glm-5.1'])('preserves the saved Z.ai %s selection and its Off setting after SDK removal', (savedId) => {
    const getPiModel = (provider: string, id: string) =>
      id === 'glm-5.2' ? undefined : getBuiltinModel(provider as never, id as never);

    expect(isSelectableModel('zai', savedId)).toBe(true);
    const resolved = resolveConfiguredPiModel({ getPiModel }, 'zai', savedId);
    expect(resolved?.needsCustomModel).toBe(true);
    expect(resolved?.model).toMatchObject({
      id: 'glm-5.2',
      provider: 'zai',
      api: 'openai-completions',
      baseUrl: 'https://api.z.ai/api/coding/paas/v4',
      contextWindow: 1_000_000,
      maxTokens: 131_072,
      thinkingLevelMap: { off: 'none' },
      compat: { thinkingFormat: 'zai', zaiToolStream: true },
    });
    expect(modelThinkingLevels(resolved!.model)).toEqual(['off', 'high', 'max']);
  });

  it('resolves configured model ids by cloning a same-family pi-ai template', async () => {
    const users = await import('../../../src/main/features/users');
    const storage = await import('../../../src/main/storage');
    const uid = 'modelcfgfallback';
    users.activateUser(uid);
    const file = modelCatalogFixtureFile(uid);
    storage.writeJsonSync(file, {
      version: 1,
      active: {
        immediate: {
          model_catalog: {
            providers: {
              anthropic: [
                { id: 'claude-opus-4-8', name: 'Claude Opus 4.8' },
                { id: 'claude-opus-4-7', name: 'Claude Opus 4.7' },
              ],
            },
          },
        },
      },
    });
    const template = {
      id: 'claude-opus-4-7',
      name: 'Claude Opus 4.7',
      api: 'anthropic-messages',
      provider: 'anthropic',
      baseUrl: 'https://api.anthropic.com',
      reasoning: true,
      input: ['text'],
      cost: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1 },
      contextWindow: 200000,
      maxTokens: 32000,
    };
    const catalog = {
      getPiModel(provider: string, model: string) {
        return provider === 'anthropic' && model === 'claude-opus-4-7'
          ? template as any
          : undefined;
      },
    };
    try {
      const resolved = resolveConfiguredPiModel(catalog, 'anthropic', 'claude-opus-4-8');
      expect(resolved?.needsCustomModel).toBe(true);
      expect(resolved?.isConfiguredFallback).toBe(true);
      expect(resolved?.templateModelId).toBe('claude-opus-4-7');
      expect(resolved?.model.id).toBe('claude-opus-4-8');
      expect(resolved?.model.name).toBe('Claude Opus 4.8');
      expect(resolved?.model.api).toBe(template.api);

      const exactCatalog = {
        getPiModel(provider: string, model: string) {
          return provider === 'anthropic' && model === 'claude-opus-4-8'
            ? { ...template, id: 'claude-opus-4-8', name: 'Claude Opus 4.8' } as any
            : undefined;
        },
      };
      const exact = resolveConfiguredPiModel(exactCatalog, 'anthropic', 'claude-opus-4-8');
      expect(exact?.needsCustomModel).toBe(false);
      expect(exact?.isConfiguredFallback).toBe(false);
      expect(exact?.templateModelId).toBe('claude-opus-4-8');

      const wrongFamilyCatalog = {
        getPiModel(provider: string, model: string) {
          return provider === 'anthropic' && model === 'claude-haiku-4-8'
            ? { ...template, id: 'claude-haiku-4-8', name: 'Claude Haiku 4.8' } as any
            : undefined;
        },
      };
      expect(resolveConfiguredPiModel(wrongFamilyCatalog, 'anthropic', 'claude-opus-4-8')).toBeNull();
      expect(resolveConfiguredPiModel(catalog, 'anthropic', 'claude-opus-4-9')).toBeNull();
    } finally {
      fs.rmSync(path.dirname(file), { recursive: true, force: true });
    }
  });

  it('resolves configured model ids by cloning a Server-declared template and applying limits', async () => {
    const users = await import('../../../src/main/features/users');
    const storage = await import('../../../src/main/storage');
    const uid = 'modelcfgtemplate';
    users.activateUser(uid);
    const file = modelCatalogFixtureFile(uid);
    storage.writeJsonSync(file, {
      version: 1,
      active: {
        immediate: {
          model_catalog: {
            providers: {
              anthropic: [{
                id: 'claude-opus-4-9',
                name: 'Claude Opus 4.9',
                template: 'claude-opus-4-8',
                contextWindow: 210000,
                maxTokens: 64000,
              }],
            },
          },
        },
      },
    });
    const template = {
      id: 'claude-opus-4-8',
      name: 'Claude Opus 4.8',
      api: 'anthropic-messages',
      provider: 'anthropic',
      baseUrl: 'https://api.anthropic.com',
      reasoning: true,
      input: ['text'],
      cost: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1 },
      contextWindow: 200000,
      maxTokens: 32000,
    };
    const catalog = {
      getPiModel(provider: string, model: string) {
        return provider === 'anthropic' && model === 'claude-opus-4-8'
          ? template as any
          : undefined;
      },
    };
    try {
      const resolved = resolveConfiguredPiModel(catalog, 'anthropic', 'claude-opus-4-9');
      expect(resolved?.needsCustomModel).toBe(true);
      expect(resolved?.isConfiguredFallback).toBe(true);
      expect(resolved?.templateModelId).toBe('claude-opus-4-8');
      expect(resolved?.model.id).toBe('claude-opus-4-9');
      expect(resolved?.model.name).toBe('Claude Opus 4.9');
      expect(resolved?.model.api).toBe(template.api);
      expect(resolved?.model.contextWindow).toBe(210000);
      expect(resolved?.model.maxTokens).toBe(64000);
    } finally {
      fs.rmSync(path.dirname(file), { recursive: true, force: true });
    }
  });

  it('applies Server limits to exact pi-ai model matches', async () => {
    const users = await import('../../../src/main/features/users');
    const storage = await import('../../../src/main/storage');
    const uid = 'modelcfgexactlimits';
    users.activateUser(uid);
    const file = modelCatalogFixtureFile(uid);
    storage.writeJsonSync(file, {
      version: 1,
      active: {
        immediate: {
          model_catalog: {
            providers: {
              anthropic: [{
                id: 'claude-opus-4-8',
                name: 'Claude Opus 4.8',
                contextWindow: 180000,
                maxTokens: 24000,
              }],
            },
          },
        },
      },
    });
    const catalog = {
      getPiModel(provider: string, model: string) {
        return provider === 'anthropic' && model === 'claude-opus-4-8'
          ? {
              id: 'claude-opus-4-8',
              name: 'Claude Opus 4.8',
              api: 'anthropic-messages',
              provider: 'anthropic',
              baseUrl: 'https://api.anthropic.com',
              input: ['text'],
              cost: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1 },
              contextWindow: 200000,
              maxTokens: 32000,
            } as any
          : undefined;
      },
    };
    try {
      const resolved = resolveConfiguredPiModel(catalog, 'anthropic', 'claude-opus-4-8');
      expect(resolved?.isConfiguredFallback).toBe(false);
      expect(resolved?.needsCustomModel).toBe(true);
      expect(resolved?.model.contextWindow).toBe(180000);
      expect(resolved?.model.maxTokens).toBe(24000);
    } finally {
      fs.rmSync(path.dirname(file), { recursive: true, force: true });
    }
  });

  it('applies explicit Server vision declarations to exact and template models without changing omitted capabilities', async () => {
    const users = await import('../../../src/main/features/users');
    const storage = await import('../../../src/main/storage');
    const uid = 'modelcfgvisionoverride';
    users.activateUser(uid);
    const file = modelCatalogFixtureFile(uid);
    storage.writeJsonSync(file, {
      version: 1,
      active: {
        immediate: {
          model_catalog: {
            providers: {
              anthropic: [
                { id: 'exact-preserved', name: 'Exact Preserved' },
                { id: 'exact-text', name: 'Exact Text', supportsVision: false },
                { id: 'exact-vision', name: 'Exact Vision', maxInputImages: 20 },
                {
                  id: 'future-vision',
                  name: 'Future Vision',
                  template: 'template-text',
                  supportsVision: true,
                },
                {
                  id: 'future-text',
                  name: 'Future Text',
                  template: 'template-vision',
                  maxInputImages: 0,
                },
              ],
            },
          },
        },
      },
    });
    const model = (id: string, input: ('text' | 'image')[]) => ({
      id,
      name: id,
      api: 'anthropic-messages',
      provider: 'anthropic',
      baseUrl: 'https://api.anthropic.com',
      reasoning: true,
      input,
      cost: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1 },
      contextWindow: 200000,
      maxTokens: 32000,
    });
    const known = new Map([
      ['exact-preserved', model('exact-preserved', ['text', 'image'])],
      ['exact-text', model('exact-text', ['text', 'image'])],
      ['exact-vision', model('exact-vision', ['text'])],
      ['template-text', model('template-text', ['text'])],
      ['template-vision', model('template-vision', ['text', 'image'])],
    ]);
    const catalog = {
      getPiModel(provider: string, modelId: string) {
        return provider === 'anthropic' ? known.get(modelId) as any : undefined;
      },
    };
    try {
      expect(resolveConfiguredPiModel(catalog, 'anthropic', 'exact-preserved')).toMatchObject({
        needsCustomModel: false,
        model: { input: ['text', 'image'] },
      });
      expect(resolveConfiguredPiModel(catalog, 'anthropic', 'exact-text')).toMatchObject({
        needsCustomModel: true,
        model: { input: ['text'] },
      });
      expect(resolveConfiguredPiModel(catalog, 'anthropic', 'exact-vision')).toMatchObject({
        needsCustomModel: true,
        model: { input: ['text', 'image'] },
      });
      expect(resolveConfiguredPiModel(catalog, 'anthropic', 'future-vision')).toMatchObject({
        needsCustomModel: true,
        templateModelId: 'template-text',
        model: { input: ['text', 'image'] },
      });
      expect(resolveConfiguredPiModel(catalog, 'anthropic', 'future-text')).toMatchObject({
        needsCustomModel: true,
        templateModelId: 'template-vision',
        model: { input: ['text'] },
      });
    } finally {
      fs.rmSync(path.dirname(file), { recursive: true, force: true });
    }
  });

  it('resolves configured model ids by cloning an explicit pi-ai template alias', () => {
    const template = {
      id: 'kimi-for-coding',
      name: 'Kimi For Coding',
      api: 'anthropic-messages',
      provider: 'kimi-coding',
      baseUrl: 'https://api.kimi.com/coding',
      headers: { 'User-Agent': 'KimiCLI/1.5' },
      reasoning: true,
      input: ['text', 'image'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 262144,
      maxTokens: 32768,
    };
    const catalog = {
      getPiModel(provider: string, model: string) {
        return provider === 'kimi-coding' && model === 'kimi-for-coding'
          ? template as any
          : undefined;
      },
    };

    for (const modelId of ['k2p7', 'k2p6']) {
      const resolved = resolveConfiguredPiModel(catalog, 'kimi-coding', modelId);
      expect(resolved?.needsCustomModel).toBe(true);
      expect(resolved?.isConfiguredFallback).toBe(true);
      expect(resolved?.templateModelId).toBe('kimi-for-coding');
      expect(resolved?.model.id).toBe('k2p7');
      expect(resolved?.model.name).toBe('Kimi K2.7 Code');
      expect(resolved?.model.api).toBe('anthropic-messages');
      expect(resolved?.model.provider).toBe('kimi-coding');
    }
  });
});

describe('provider_catalog › modelCatalogEntryFromModel', () => {
  it('maps pi-ai window fields to a core-agent catalog entry (maxTokens → maxOutputTokens)', () => {
    expect(modelCatalogEntryFromModel({ contextWindow: 1_048_576, maxTokens: 32_768 })).toEqual({
      contextWindow: 1_048_576,
      maxOutputTokens: 32_768,
    });
  });

  it('drops missing or non-positive fields so the runner keeps its fallback for them', () => {
    expect(modelCatalogEntryFromModel({ contextWindow: 200_000 })).toEqual({ contextWindow: 200_000 });
    expect(modelCatalogEntryFromModel({ maxTokens: 8_192 })).toEqual({ maxOutputTokens: 8_192 });
    // Zero/negative are not real windows — treat as unknown.
    expect(modelCatalogEntryFromModel({ contextWindow: 0, maxTokens: -1 })).toBeNull();
  });

  // Two catalog rows shipped as contextWindow 256000 / maxTokens 256000. Every
  // provider this host talks to shares the window between input and output,
  // so that row left 1,024 tokens of usable input: a 61-token compaction
  // trigger and an emergency reduction on every request. The row is still
  // usable once the impossible limit is dropped — the runner reserves its
  // default output allowance — and the caller must be able to report it.
  it('drops an output limit that is not smaller than the window and lets the caller report it', () => {
    const row = { contextWindow: 256_000, maxTokens: 256_000 };
    expect(modelOutputLimitExceedsWindow(row)).toBe(true);
    expect(modelCatalogEntryFromModel(row)).toEqual({ contextWindow: 256_000 });
    expect(modelOutputLimitExceedsWindow({ contextWindow: 256_000, maxTokens: 300_000 })).toBe(true);
    // A limit inside the window is a normal row.
    expect(modelOutputLimitExceedsWindow({ contextWindow: 256_000, maxTokens: 255_999 })).toBe(false);
    expect(modelCatalogEntryFromModel({ contextWindow: 256_000, maxTokens: 255_999 }))
      .toEqual({ contextWindow: 256_000, maxOutputTokens: 255_999 });
    // Without a window there is nothing to compare against.
    expect(modelOutputLimitExceedsWindow({ maxTokens: 256_000 })).toBe(false);
  });

  it('returns null when nothing is known (so 200K fallback stays in effect)', () => {
    expect(modelCatalogEntryFromModel(null)).toBeNull();
    expect(modelCatalogEntryFromModel(undefined)).toBeNull();
    expect(modelCatalogEntryFromModel({})).toBeNull();
  });

  it('a buildRunner-shaped catalog entry satisfies core-agent ModelConfigSchema', async () => {
    // Regression for P1-6: buildRunner fills `models.catalog`, whose entries
    // must satisfy ModelConfigSchema (provider + model REQUIRED; windows
    // optional). modelCatalogEntryFromModel supplies only the windows, so the
    // caller MUST add provider/model — omitting them crashed createConfig with
    // a Zod "provider/model Required" error once a candidate carried a window.
    const { ModelConfigSchema } = await import('../../../src/core-agent/src/config/schema');
    const windows = modelCatalogEntryFromModel({ contextWindow: 1_048_576, maxTokens: 32_768 });
    // The shape buildRunner now writes — valid.
    expect(ModelConfigSchema.safeParse({ provider: 'openai', model: 'gpt-5.5', ...windows }).success).toBe(true);
    // The bug shape (window-only, no provider/model) — must NOT validate.
    expect(ModelConfigSchema.safeParse({ ...windows }).success).toBe(false);
    // The impossible row, sanitized by the mapper, is a valid entry; the same
    // row written straight into a config is rejected by the library itself.
    const sanitized = modelCatalogEntryFromModel({ contextWindow: 256_000, maxTokens: 256_000 });
    expect(ModelConfigSchema.safeParse({ provider: 'doubao', model: 'seed', ...sanitized }).success).toBe(true);
    expect(ModelConfigSchema.safeParse({
      provider: 'doubao', model: 'seed', contextWindow: 256_000, maxOutputTokens: 256_000,
    }).success).toBe(false);
  });
});

describe('provider_catalog › labels and docs', () => {
  it('providerLabel prefers CATALOG, then EXTRA_LABELS, then the raw id', () => {
    expect(providerLabel('zai')).toBe('Zhipu GLM');
    expect(providerLabel('minimax')).toBe(EXTRA_LABELS['minimax']);
    expect(providerLabel('totally-unknown-id')).toBe('totally-unknown-id');
  });

  it('providerDocsUrl is defined for every FEATURED_API_PROVIDERS entry', () => {
    for (const p of FEATURED_API_PROVIDERS) {
      expect(providerDocsUrl(p.id)).toBeTruthy();
    }
  });

  it('providerDocsUrl is undefined for oauthOnly providers', () => {
    expect(providerDocsUrl('openai-codex')).toBeUndefined();
  });

  it('providerDocsUrl is undefined for orphan providers', () => {
    expect(providerDocsUrl('huggingface')).toBeUndefined();
  });

  it('distinguishes Moonshot pay-as-you-go credentials from Coding Plan subscriptions', () => {
    // These endpoints require distinct credentials. Their localized note keys
    // must preserve the pay-as-you-go versus subscription distinction.
    expect(providerSubscriptionNote('moonshot')).toBe('provider.moonshot.note_paygo');
    expect(providerSubscriptionNote('kimi-coding')).toBe('provider.kimi_coding.note_subscription');
  });

  it('keeps providers without subscription prerequisites free of a subscription note', () => {
    // Missing notes and the explicit empty Doubao placeholder both mean
    // there is no subscription prerequisite.
    expect(providerSubscriptionNote('anthropic')).toBeUndefined();
    expect(providerSubscriptionNote('openai')).toBeUndefined();
    expect(providerSubscriptionNote('totally-unknown')).toBeUndefined();
    expect(providerSubscriptionNote('doubao') || undefined).toBeUndefined();
  });
});

describe('provider_catalog › EXTERNAL_API_PROVIDERS', () => {
  it('lists providers routed through Orkas custom adapters', () => {
    // EXTERNAL_API_PROVIDERS drives listProviders, runner build dispatch, and
    // auth testConnection. It must match the CATALOG entries backed by custom
    // adapters, otherwise a selectable provider can fail with "No model found".
    expect([...EXTERNAL_API_PROVIDERS]).toEqual([
      'orkas-api',
      'moonshot',
      'deepseek',
      'doubao',
      'custom',
    ]);
  });

  it('keeps every external provider visible and every curated adapter modeled', () => {
    for (const id of EXTERNAL_API_PROVIDERS) {
      expect(CATALOG.find((p) => p.id === id)).toBeTruthy();
      if (id === 'custom') {
        expect(CURATED_MODELS[id]).toBeUndefined();
      } else {
        expect(CURATED_MODELS[id]?.length).toBeGreaterThan(0);
      }
    }
  });
});

describe('provider_catalog › isVisibleProvider / sortProviderIds', () => {
  it('isVisibleProvider mirrors CATALOG membership', () => {
    expect(isVisibleProvider('anthropic')).toBe(true);
    expect(isVisibleProvider('zai')).toBe(true);
    expect(isVisibleProvider('minimax')).toBe(false); // only minimax-cn is visible
  });

  it('sortProviderIds puts CATALOG ids first in CATALOG order, orphans last alphabetically', () => {
    const input = ['minimax', 'huggingface', 'openrouter', 'anthropic', 'zai'];
    expect(sortProviderIds(input)).toEqual([
      'anthropic',
      'zai',
      'openrouter',
      'huggingface',
      'minimax',
    ]);
  });
});

describe('provider_catalog › pickLatestGenerations (fallback)', () => {
  it('defaults to the three newest version bands and respects an explicit limit', () => {
    const raw = [
      { id: 'foo-1.0', name: 'Foo 1.0' },
      { id: 'foo-2.0', name: 'Foo 2.0' },
      { id: 'foo-2.1', name: 'Foo 2.1' },
      { id: 'foo-2.1-mini', name: 'Foo 2.1 Mini' },
      { id: 'foo-3.0', name: 'Foo 3.0' },
    ];
    expect(pickLatestGenerations(raw).map((m) => m.id)).toEqual([
      'foo-3.0',
      'foo-2.1',
      'foo-2.1-mini',
      'foo-2.0',
    ]);
    const picked = pickLatestGenerations(raw, 2);
    expect(picked.map((m) => m.id)).toEqual([
      'foo-3.0',
      'foo-2.1',
      'foo-2.1-mini',
    ]);
  });

  it('drops preview / dated / :free variants', () => {
    const raw = [
      { id: 'foo-2.0' },
      { id: 'foo-2.0-preview' },
      { id: 'foo-2.0-2025-01-15' },
      { id: 'vendor/foo-2.0:free' },
    ];
    const picked = pickLatestGenerations(raw, 1);
    expect(picked.map((m) => m.id)).toEqual(['foo-2.0']);
  });

  it('returns [] on empty / invalid input', () => {
    expect(pickLatestGenerations([], 2)).toEqual([]);
    expect(pickLatestGenerations(null as any, 2)).toEqual([]);
  });
});


it('describes the existing public API models with their product-facing names', () => {
    expect(providerLabel('orkas-api')).toBe('Orkas');
    expect(curatedModelsFor('orkas-api')).toEqual([
      expect.objectContaining({
        id: 'orkas-llm-1.5',
        name: 'Orkas-1.5',
        recommended: true,
        includedModels: ['DeepSeek V4.1 Flash', 'GPT-6 Luna', 'Claude Haiku 5.5', 'Gemini Helium'],
      }),
      expect.objectContaining({
        id: 'orkas-llm-1.5-pro',
        name: 'Orkas-1.5 Pro',
        includedModels: ['GPT-6.2 Sol', 'Claude Sonnet 5.6', 'Gemini 4 Neon'],
      }),
      expect.objectContaining({
        id: 'orkas-llm-1.5-max',
        name: 'Orkas-1.5 Max',
        includedModels: ['GPT-6.3 Astra', 'Claude Opus 5.6', 'Gemini 4 Carbon'],
        contextWindow: 272_000,
        maxTokens: 32_000,
        maxInputImages: 20,
      }),
    ]);
  });


it('openrouter catalog includes DeepSeek / Qwen / GLM / Kimi / MiniMax', () => {
    const ids = (CURATED_MODELS.openrouter || []).map((m) => m.id);
    expect(ids.some((id) => id.startsWith('deepseek/'))).toBe(true);
    expect(ids.some((id) => id.startsWith('qwen/'))).toBe(true);
    expect(ids.some((id) => id.startsWith('z-ai/'))).toBe(true);
    expect(ids.some((id) => id.startsWith('moonshotai/'))).toBe(true);
    expect(ids.some((id) => id.startsWith('minimax/'))).toBe(true);
    expect(ids).toContain('minimax/minimax-m3');
    expect(ids).toContain('minimax/minimax-m2.7');
  });


it('openrouter Claude shortcuts keep every Claude 5 variant', () => {
    const claudeIds = (CURATED_MODELS.openrouter || [])
      .map((m) => m.id)
      .filter((id) => id.includes('/claude-'));
    expect(claudeIds).toEqual([
      'anthropic/claude-opus-5.6',
      'anthropic/claude-sonnet-5.6',
      'anthropic/claude-opus-5.5',
      'anthropic/claude-sonnet-5.5',
      'anthropic/claude-haiku-5.5',
      'anthropic/claude-fable-5.2',
      'anthropic/claude-fable-5.1',
      'anthropic/claude-opus-5',
      'anthropic/claude-fable-5',
      'anthropic/claude-sonnet-5',
    ]);
  });


describe('current public model upgrade aliases', () => {
  it.each([
    ['openai', 'gpt-5.4', 'gpt-5.6-sol'],
    ['openai-codex', 'gpt-5.4', 'gpt-5.6-sol'],
    ['google', 'gemini-3.6-flash', 'gemini-3.8-flash'],
    ['doubao', 'doubao-seed-2-1-pro-260628', 'doubao-seed-2-1-pro-260915'],
    ['openrouter', 'qwen/qwen3.7-max', 'qwen/qwen3.8-max-0902'],
  ])('upgrades %s %s only into an available public catalog row', (provider, oldId, expected) => {
    expect(resolveModelUpgrade(provider, oldId)).toMatchObject({ modelId: expected, upgraded: true });
  });
});


it('static OAuth capabilities match installed native providers and the two local MiniMax adapters', async () => {
  const { builtinProviders } = await import('@earendil-works/pi-ai/providers/all');
  const { OAUTH_PROVIDERS } = await import('../../../src/main/model/provider_catalog');
  const native = builtinProviders().filter(provider => !!provider.auth.oauth).map(provider => provider.id);
  const declared = OAUTH_PROVIDERS.filter(provider => provider.supportsOAuth !== false).map(provider => provider.id);
  expect([...declared].sort()).toEqual([...native, 'minimax-portal', 'minimax-portal-cn'].sort());
});
