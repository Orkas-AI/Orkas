/**
 * Context window for a user-configured ("custom") model.
 *
 * An unpinned 131,072 is the historical default. A known model id takes its
 * window from the bundled pi-ai catalog and Orkas's curated rows:
 *
 * - exact id match, case-insensitive, with an optional `vendor/` prefix;
 * - the smallest window any provider lists for that id (the same rule that
 *   gives the official models 272K: OpenAI-direct GPT-6 rows are the smallest);
 * - capped at 1,000,000 for catalog-derived values.
 *
 * An upstream context overflow on a larger catalog window reverts that
 * runtime configuration to the default. Nothing is persisted.
 */

import { createHash } from 'node:crypto';
import { createLogger } from '../../logger';
import { MIN_NATIVE_MODEL_CONTEXT_WINDOW } from '../../util/model-context-window';
import type { CustomOpenAICompatibleRuntimeConfig } from '../provider_catalog';
import { PUBLIC_PROVIDER_MODELS } from '../public_model_catalog';

const log = createLogger('custom-model-window');

export const DEFAULT_CUSTOM_CONTEXT_WINDOW = 131_072;
export const CUSTOM_CATALOG_WINDOW_CAP = 1_000_000;

export interface CustomModelCatalog {
  listPiProviders(): string[];
  listPiModels(provider: string): Array<{ id: string; contextWindow: number }>;
}

let knownWindows: Map<string, number> | undefined;
const reverted = new Set<string>();
const MAX_REVERTED_CONFIGURATIONS = 256;

function lookupKeys(modelId: string): string[] {
  const full = String(modelId || '').trim().toLowerCase();
  if (!full) return [];
  const bare = full.slice(full.lastIndexOf('/') + 1);
  return bare && bare !== full ? [full, bare] : [full];
}

/** Build the id → smallest-window index once from the loaded core-agent
 *  catalog. Until then every custom model keeps its stored window. */
export function primeCustomModelWindows(catalog: CustomModelCatalog): void {
  if (knownWindows) return;
  const next = new Map<string, number>();
  const add = (id: string, window: unknown) => {
    // Below the native minimum a model would become unselectable; keep the
    // stored default for those instead of changing availability.
    if (typeof window !== 'number' || !Number.isSafeInteger(window) || window < MIN_NATIVE_MODEL_CONTEXT_WINDOW) return;
    for (const key of lookupKeys(id)) {
      const current = next.get(key);
      if (current === undefined || window < current) next.set(key, window);
    }
  };
  try {
    for (const provider of catalog.listPiProviders()) {
      for (const model of catalog.listPiModels(provider)) add(model.id, model.contextWindow);
    }
  } catch (err) {
    log.warn('custom model window catalog unavailable; keeping stored windows', {
      error: err instanceof Error ? err.name : typeof err,
    });
  }
  for (const rows of Object.values(PUBLIC_PROVIDER_MODELS)) {
    for (const row of rows) add(row.id, row.contextWindow);
  }
  knownWindows = next;
}

function catalogWindow(modelId: string): number | undefined {
  if (!knownWindows) return undefined;
  const keys = lookupKeys(modelId);
  if (!keys.length) return undefined;
  let smallest: number | undefined;
  for (const key of keys) {
    const window = knownWindows.get(key);
    if (window !== undefined && (smallest === undefined || window < smallest)) smallest = window;
  }
  return smallest === undefined ? undefined : Math.min(smallest, CUSTOM_CATALOG_WINDOW_CAP);
}

/** Window for building a custom model. A pinned value or a value other than the
 *  historical default wins; a catalog window must leave room
 *  above the configured output limit. */
export function customModelContextWindow(modelId: string, storedWindow: number, maxTokens: number, pinned = false): number {
  if (pinned || storedWindow !== DEFAULT_CUSTOM_CONTEXT_WINDOW) return storedWindow;
  const window = catalogWindow(modelId);
  return window !== undefined && window > maxTokens ? window : storedWindow;
}

/** A run keeps its own window. Later runs inherit a downgrade only for the
 * same saved configuration and credential. The process cache keeps hashes. */
export function customModelWindowRecovery(scope: {
  userId?: string;
  profileId: string;
  modelId: string;
  apiKey: string;
  config: CustomOpenAICompatibleRuntimeConfig;
}): { readonly window: number; noteOverflow(): void } | undefined {
  const { userId, profileId, modelId, apiKey, config } = scope;
  const { baseUrl, protocol, contextWindow, maxTokens, contextWindowPinned } = config;
  const catalog = customModelContextWindow(modelId, contextWindow, maxTokens, contextWindowPinned);
  if (catalog <= contextWindow || maxTokens >= contextWindow) return undefined;
  const key = userId ? createHash('sha256').update(JSON.stringify([
    userId, profileId, modelId, apiKey, baseUrl, protocol ?? 'openai', contextWindow, maxTokens,
  ])).digest('hex') : undefined;
  let window = key && reverted.has(key) ? contextWindow : catalog;
  return {
    get window() { return window; },
    noteOverflow() {
      if (window === contextWindow) return;
      window = contextWindow;
      if (key) {
        reverted.delete(key);
        reverted.add(key);
        if (reverted.size > MAX_REVERTED_CONFIGURATIONS) reverted.delete(reverted.values().next().value!);
      }
      log.info('custom model window reverted to the default after an upstream context overflow', {
        catalog_window: catalog,
        default_window: contextWindow,
      });
    },
  };
}

export function _resetCustomModelWindowsForTest(): void {
  knownWindows = undefined;
  reverted.clear();
}
