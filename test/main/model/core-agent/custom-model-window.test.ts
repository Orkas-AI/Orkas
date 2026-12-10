import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_CUSTOM_CONTEXT_WINDOW,
  _resetCustomModelWindowsForTest,
  customModelContextWindow,
  customModelWindowRecovery,
  primeCustomModelWindows,
  type CustomModelCatalog,
} from '../../../../src/main/model/core-agent/custom-model-window';

function catalog(rows: Record<string, Array<{ id: string; contextWindow: number }>>): CustomModelCatalog {
  return {
    listPiProviders: () => Object.keys(rows),
    listPiModels: provider => rows[provider] ?? [],
  };
}

const FIXTURE = catalog({
  openai: [{ id: 'gpt-6-luna', contextWindow: 272_000 }],
  openrouter: [
    { id: 'openai/gpt-6-luna', contextWindow: 1_050_000 },
    { id: 'qwen/qwen3.6-35b-a3b', contextWindow: 262_144 },
  ],
  anthropic: [{ id: 'claude-opus-5-5', contextWindow: 1_000_000 }],
  cerebras: [{ id: 'qwen-3.8-27b', contextWindow: 131_072 }],
  local: [
    { id: 'large-model', contextWindow: 1_050_000 },
    { id: 'compact-64k', contextWindow: 64_000 },
    { id: 'tiny-model', contextWindow: 8_192 },
  ],
});

afterEach(() => _resetCustomModelWindowsForTest());

describe('custom model context window', () => {
  it('keeps the stored window until the catalog is loaded', () => {
    expect(customModelContextWindow('claude-opus-5-5', DEFAULT_CUSTOM_CONTEXT_WINDOW, 16_384))
      .toBe(DEFAULT_CUSTOM_CONTEXT_WINDOW);
  });

  it.each([
    ['claude-opus-5-5', 1_000_000],
    ['Claude-Opus-5-5', 1_000_000],
    ['anthropic/claude-opus-5-5', 1_000_000],
    ['large-model', 1_000_000],
    ['qwen3.6-35b-a3b', 262_144],
    ['compact-64k', 64_000],
    ['qwen-3.8-27b', 131_072],
  ])('resolves %s from the catalog', (modelId, expected) => {
    primeCustomModelWindows(FIXTURE);
    expect(customModelContextWindow(modelId, DEFAULT_CUSTOM_CONTEXT_WINDOW, 16_384)).toBe(expected);
  });

  it('uses the smallest window any provider lists for the same model', () => {
    primeCustomModelWindows(FIXTURE);
    expect(customModelContextWindow('gpt-6-luna', DEFAULT_CUSTOM_CONTEXT_WINDOW, 16_384)).toBe(272_000);
    expect(customModelContextWindow('openai/gpt-6-luna', DEFAULT_CUSTOM_CONTEXT_WINDOW, 16_384)).toBe(272_000);
  });

  it.each([
    ['unknown name', 'glm-5-3-flash-uncensored', DEFAULT_CUSTOM_CONTEXT_WINDOW, 16_384, DEFAULT_CUSTOM_CONTEXT_WINDOW],
    ['quantized local variant', 'Qwen3.8-27B-MLX-4bit', DEFAULT_CUSTOM_CONTEXT_WINDOW, 16_384, DEFAULT_CUSTOM_CONTEXT_WINDOW],
    ['catalog row below the native minimum', 'tiny-model', DEFAULT_CUSTOM_CONTEXT_WINDOW, 16_384, DEFAULT_CUSTOM_CONTEXT_WINDOW],
    ['explicit stored window', 'claude-opus-5-5', 96_000, 16_384, 96_000],
    ['explicit window above the catalog ceiling', 'large-model', 1_200_000, 16_384, 1_200_000],
    ['catalog window not above the output limit', 'compact-64k', DEFAULT_CUSTOM_CONTEXT_WINDOW, 64_000, DEFAULT_CUSTOM_CONTEXT_WINDOW],
  ])('keeps the stored window for %s', (_label, modelId, stored, maxTokens, expected) => {
    primeCustomModelWindows(FIXTURE);
    expect(customModelContextWindow(modelId, stored, maxTokens)).toBe(expected);
  });

  it('consults Orkas curated rows alongside the pi-ai catalog', () => {
    primeCustomModelWindows(catalog({}));
    // Curated rows: `deepseek/deepseek-v4.1-flash` declares 1M, Doubao Turbo 256K.
    expect(customModelContextWindow('deepseek-v4.1-flash', DEFAULT_CUSTOM_CONTEXT_WINDOW, 16_384))
      .toBe(1_000_000);
    expect(customModelContextWindow('doubao-seed-2-1-turbo-260628', DEFAULT_CUSTOM_CONTEXT_WINDOW, 16_384))
      .toBe(256_000);
  });

  it('retains an upstream downgrade only for the same custom configuration', () => {
    primeCustomModelWindows(FIXTURE);
    const config = { baseUrl: 'https://primary.invalid/v1',
      contextWindow: DEFAULT_CUSTOM_CONTEXT_WINDOW, maxTokens: 16_384 };
    const scope = { userId: 'user', profileId: 'profile', modelId: 'claude-opus-5-5', apiKey: 'fixture', config };
    const current = customModelWindowRecovery(scope)!;
    expect(current.window).toBe(1_000_000);
    current.noteOverflow();
    expect(current.window).toBe(DEFAULT_CUSTOM_CONTEXT_WINDOW);
    expect(customModelWindowRecovery(scope)?.window).toBe(DEFAULT_CUSTOM_CONTEXT_WINDOW);
    for (const other of [
      { ...scope, userId: 'other-user' },
      { ...scope, profileId: 'other-profile' },
      { ...scope, apiKey: 'edited-key' },
      { ...scope, config: { ...config, baseUrl: 'https://other.invalid/v1' } },
      { ...scope, config: { ...config, protocol: 'responses' as const } },
    ]) expect(customModelWindowRecovery(other)?.window).toBe(1_000_000);
    expect(customModelWindowRecovery({ ...scope, config: { ...config, contextWindowPinned: true } })).toBeUndefined();
    expect(customModelWindowRecovery({ ...scope, modelId: 'compact-64k' })).toBeUndefined();
    expect(customModelWindowRecovery({ ...scope, modelId: 'not-in-catalog' })).toBeUndefined();
    expect(customModelWindowRecovery({ ...scope, config: { ...config, maxTokens: DEFAULT_CUSTOM_CONTEXT_WINDOW } })).toBeUndefined();
    _resetCustomModelWindowsForTest();
    primeCustomModelWindows(FIXTURE);
    expect(customModelWindowRecovery(scope)?.window).toBe(1_000_000);
  });

  it('keeps stored windows when the catalog cannot be listed', () => {
    primeCustomModelWindows({ listPiProviders: () => { throw new Error('unavailable'); }, listPiModels: () => [] });
    expect(customModelContextWindow('claude-opus-5-5', DEFAULT_CUSTOM_CONTEXT_WINDOW, 16_384))
      .toBe(DEFAULT_CUSTOM_CONTEXT_WINDOW);
  });
});
