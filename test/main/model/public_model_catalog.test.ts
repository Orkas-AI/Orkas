import { describe, expect, it } from 'vitest';
import { PUBLIC_PROVIDER_MODELS } from '../../../src/main/model/public_model_catalog';

describe('public model catalog', () => {
  it('contains only public providers with unique model ids', () => {
    expect(Object.keys(PUBLIC_PROVIDER_MODELS).sort()).toEqual([
      'anthropic',
      'deepseek',
      'doubao',
      'google',
      'kimi-coding',
      'minimax-cn',
      'minimax-portal',
      'minimax-portal-cn',
      'moonshot',
      'openai',
      'openai-codex',
      'openrouter',
      'zai',
    ]);
    for (const models of Object.values(PUBLIC_PROVIDER_MODELS)) {
      const ids = models.map((model) => model.id);
      expect(new Set(ids).size).toBe(ids.length);
      expect(ids.every(Boolean)).toBe(true);
    }
  });

  it('offers GPT tiers newest first while retaining the GPT-5.6 selections', () => {
    const expected = ['gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.1-sol', 'gpt-6.1-terra',
      'gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna'];
    expect(PUBLIC_PROVIDER_MODELS.openai?.map((model) => model.id)).toEqual(expected);
    expect(PUBLIC_PROVIDER_MODELS['openai-codex']?.map((model) => model.id)).toEqual(expected);
    expect(PUBLIC_PROVIDER_MODELS.openai?.every((model) => model.maxInputImages === 20)).toBe(true);
    expect(PUBLIC_PROVIDER_MODELS['openai-codex']?.every((model) => model.maxInputImages === 20)).toBe(true);
  });

  it('orders Claude by descending version across tiers', () => {
    expect(PUBLIC_PROVIDER_MODELS.anthropic?.map((model) => model.id)).toEqual([
      'claude-opus-5-6',
      'claude-sonnet-5-6',
      'claude-opus-5-5',
      'claude-sonnet-5-5',
      'claude-haiku-5-5',
      'claude-fable-5-2',
      'claude-fable-5-1',
      'claude-opus-5',
      'claude-fable-5',
      'claude-sonnet-5',
    ]);
  });

  it('orders stable Gemini choices newest first on both supported routes', () => {
    const expected = [
      'gemini-4-neon',
      'gemini-4-hydrogen',
      'gemini-4-carbon',
      'gemini-4-argon',
      'gemini-3.8-flash',
      'gemini-3.5-flash-lite',
    ];
    const google = PUBLIC_PROVIDER_MODELS.google;
    const openrouter = PUBLIC_PROVIDER_MODELS.openrouter.filter(model => model.id.startsWith('google/'));
    expect(google.filter(model => !model.hiddenFromPicker).map(model => model.id)).toEqual(expected);
    expect(openrouter.filter(model => !model.hiddenFromPicker).map(model => model.id))
      .toEqual(expected.map(id => `google/${id}`));
    const hidden = [
      'gemini-3.7-flash',
      'gemini-3.1-pro-preview',
    ];
    expect(google.filter(model => model.hiddenFromPicker).map(model => model.id)).toEqual(hidden);
    expect(openrouter.filter(model => model.hiddenFromPicker).map(model => model.id))
      .toEqual(hidden.map(id => `google/${id}`));
  });

  it('leaves Terra protocol, pricing and windows to its native SDK entries', () => {
    for (const [provider, id] of [['openai', 'gpt-6.1-terra'], ['openai-codex', 'gpt-6.1-terra'],
      ['openrouter', 'openai/gpt-6.1-terra']] as const) {
      const row = PUBLIC_PROVIDER_MODELS[provider].find(model => model.id === id)!;
      expect(row).toBeDefined();
      expect(row.template).toBeUndefined();
      expect(row.contextWindow).toBeUndefined();
      expect(row.maxInputImages).toBe(20);
    }
  });

  it('keeps only compatibility records for retired OpenRouter MiMo 2.5 models', () => {
    expect(PUBLIC_PROVIDER_MODELS.openrouter.filter(model => model.id.startsWith('xiaomi/mimo-v2.5')))
      .toEqual([
        expect.objectContaining({ id: 'xiaomi/mimo-v2.5-pro', hiddenFromPicker: true }),
        expect.objectContaining({ id: 'xiaomi/mimo-v2.5', hiddenFromPicker: true }),
      ]);
  });

  it('publishes DeepSeek V4.1 Flash and the V4 models with their window and the host output reservation', () => {
    expect(PUBLIC_PROVIDER_MODELS.deepseek?.map((model) => model.id)).toEqual([
      'deepseek-flash',
      'deepseek-v4-pro',
      'deepseek-v4-flash-vision-exp',
      'deepseek-v4-flash',
    ]);
    expect(PUBLIC_PROVIDER_MODELS.deepseek?.map((model) => model.contextWindow))
      .toEqual([1_000_000, 1_000_000, 1_000_000, 1_000_000]);
    expect(PUBLIC_PROVIDER_MODELS.deepseek?.[0]).toMatchObject({
      name: 'DeepSeek V4.1 Flash',
      contextWindow: 1_000_000,
      maxTokens: 128_000,
      supportsVision: true,
      maxInputImages: 600,
    });
    expect(PUBLIC_PROVIDER_MODELS.deepseek?.[2]).toMatchObject({
      name: 'DeepSeek V4 Flash Vision',
      contextWindow: 1_000_000,
      maxTokens: 128_000,
      supportsVision: true,
      maxInputImages: 600,
    });
    expect(PUBLIC_PROVIDER_MODELS.deepseek?.[1]).toMatchObject({ supportsVision: false });
    expect(PUBLIC_PROVIDER_MODELS.deepseek?.[3]).toMatchObject({ supportsVision: false });
  });

  // `maxTokens` is the host's output reservation and is subtracted from the
  // window; a row where it is not smaller than the window has no room for
  // input at all. The Doubao Seed 2.1 rows once mirrored a vendor spec that
  // lists a 256K output on a 256K window; the runtime sanitizer still guards
  // the shape, but the catalog itself must not ship it.
  it('reserves less output than the window on every row that declares both', () => {
    const violators: string[] = [];
    for (const [provider, models] of Object.entries(PUBLIC_PROVIDER_MODELS)) {
      for (const model of models) {
        if (typeof model.contextWindow !== 'number' || typeof model.maxTokens !== 'number') continue;
        if (model.maxTokens >= model.contextWindow) violators.push(`${provider}/${model.id}`);
      }
    }
    expect(violators).toEqual([]);
    expect(PUBLIC_PROVIDER_MODELS.doubao?.filter((m) => m.id.startsWith('doubao-seed-2-1-')).map((m) => m.maxTokens))
      .toEqual([32768, 32768]);
    expect(PUBLIC_PROVIDER_MODELS.doubao?.slice(0, 2)).toMatchObject([
      { id: 'doubao-seed-2-1-pro-260915', contextWindow: 1_000_000, maxTokens: 32768 },
      { id: 'doubao-seed-2-1-turbo-260628', contextWindow: 256000, maxTokens: 32768 },
    ]);
  });

  it('groups bundled OpenRouter shortcuts by vendor and orders each group by version', () => {
    expect(PUBLIC_PROVIDER_MODELS.openrouter?.map((model) => model.id)).toEqual([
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
      'google/gemini-4-neon',
      'google/gemini-4-hydrogen',
      'google/gemini-4-carbon',
      'google/gemini-4-argon',
      'google/gemini-3.8-flash',
      'google/gemini-3.5-flash-lite',
      'google/gemini-3.7-flash',
      'google/gemini-3.1-pro-preview',
      'deepseek/deepseek-v4.1-flash',
      'deepseek/deepseek-v4-pro',
      'deepseek/deepseek-v4-flash-0731',
      'moonshotai/kimi-k3.1-pro',
      'moonshotai/kimi-k3',
      'moonshotai/kimi-k2.7-code',
      'qwen/qwen4-max',
      'qwen/qwen4-35b-a3b',
      'qwen/qwen3.8-max-0902',
      'qwen/qwen3.8-flash',
      'qwen/qwen3.7-plus',
      'qwen/qwen3-coder-next',
      'z-ai/glm-5.4',
      'z-ai/glm-5.2',
      'z-ai/glm-5.1',
      'minimax/minimax-m4',
      'minimax/minimax-m3',
      'minimax/minimax-m2.7',
      'xiaomi/mimo-v2.5-pro',
      'xiaomi/mimo-v2.5',
      'x-ai/grok-4.20',
      'x-ai/grok-4.5',
    ]);
  });

  it('declares compatibility metadata for models newer than older runtimes', () => {
    for (const provider of ['openai', 'openai-codex'] as const) {
      // GPT windows belong to the SDK catalog, including compatibility templates.
      expect(PUBLIC_PROVIDER_MODELS[provider]?.find(model => model.id === 'gpt-6-astra')).toEqual({
        id: 'gpt-6-astra',
        name: 'GPT-6 Astra',
        maxTokens: 128_000,
        maxInputImages: 20,
      });
      for (const model of PUBLIC_PROVIDER_MODELS[provider]?.filter((model) => /^gpt-6(?:\.1)?-(sol|luna)$/.test(model.id)) || []) {
        expect(model.template).toBeUndefined();
        expect(model.contextWindow).toBeUndefined();
        expect(model.maxTokens).toBe(64_000);
      }
      for (const model of PUBLIC_PROVIDER_MODELS[provider]?.filter((model) => model.id.startsWith('gpt-5.6-')) || []) {
        expect(model.template).toBe('gpt-5.5');
        expect(model.contextWindow).toBeUndefined();
        // 64K is the host's output reservation, not
        // OpenAI's 128K ceiling; the request itself carries no limit.
        expect(model.maxTokens).toBe(64000);
      }
    }
    expect(PUBLIC_PROVIDER_MODELS['kimi-coding']?.[0]).toMatchObject({
      id: 'k3',
      template: 'kimi-for-coding',
      contextWindow: 1_000_000,
      maxTokens: 131072,
    });
  });
});
