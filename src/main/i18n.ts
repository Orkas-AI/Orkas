/**
 * i18n — minimal lookup for main-side user-facing strings.
 *
 * Tables live in `src/main/locales/*.json` as flat key → string maps
 * (dot-separated keys like `errors.not_utf8`).
 *
 * Lookup order: current lang → `en` → raw key (so missing keys stand out in
 * UI instead of going silently blank).
 *
 * Used by features/* to produce localized `error` fields returned to the
 * renderer. LLM prompts, logs, and telemetry remain in their source language
 * and are NOT routed through here.
 */

import * as path from 'node:path';
import * as fs from 'node:fs';

import { SRC_ROOT } from './paths';
import { buildLanguageDirectiveText, buildHostTurnLanguageDirectiveText } from './prompts/chat_prompt_composer';

export type Lang = 'ar' | 'zh' | 'zh-tw' | 'en' | 'fr' | 'de' | 'hi' | 'id' | 'it' | 'ja' | 'ko' | 'pt' | 'pt-pt' | 'ru' | 'es' | 'es-419' | 'th' | 'tr' | 'vi';

export interface LocaleMeta {
  code: Lang;
  label: string;
  htmlLang: string;
  intlLocale: string;
  llmName: string;
  fallback: Lang | null;
}

// English-name order with adjacent regional variants; Arabic is last by product choice.
export const LOCALES: readonly LocaleMeta[] = [
  {"code": "zh", "label": "简体中文", "htmlLang": "zh-CN", "intlLocale": "zh-CN", "llmName": "Chinese (简体中文)", "fallback": "en"},
  {"code": "zh-tw", "label": "繁體中文", "htmlLang": "zh-TW", "intlLocale": "zh-TW", "llmName": "Traditional Chinese (繁體中文)", "fallback": "en"},
  {"code": "en", "label": "English", "htmlLang": "en", "intlLocale": "en-US", "llmName": "English", "fallback": null},
  {"code": "fr", "label": "Français", "htmlLang": "fr", "intlLocale": "fr-FR", "llmName": "French (Français)", "fallback": "en"},
  {"code": "de", "label": "Deutsch", "htmlLang": "de", "intlLocale": "de-DE", "llmName": "German (Deutsch)", "fallback": "en"},
  {"code": "hi", "label": "हिन्दी", "htmlLang": "hi", "intlLocale": "hi-IN", "llmName": "Hindi (हिन्दी)", "fallback": "en"},
  {"code": "id", "label": "Bahasa Indonesia", "htmlLang": "id", "intlLocale": "id-ID", "llmName": "Indonesian (Bahasa Indonesia)", "fallback": "en"},
  {"code": "it", "label": "Italiano", "htmlLang": "it", "intlLocale": "it-IT", "llmName": "Italian (Italiano)", "fallback": "en"},
  {"code": "ja", "label": "日本語", "htmlLang": "ja", "intlLocale": "ja-JP", "llmName": "Japanese (日本語)", "fallback": "en"},
  {"code": "ko", "label": "한국어", "htmlLang": "ko", "intlLocale": "ko-KR", "llmName": "Korean (한국어)", "fallback": "en"},
  {"code": "pt", "label": "Português (Brasil)", "htmlLang": "pt-BR", "intlLocale": "pt-BR", "llmName": "Brazilian Portuguese (Português do Brasil)", "fallback": "en"},
  {"code": "pt-pt", "label": "Português (Portugal)", "htmlLang": "pt-PT", "intlLocale": "pt-PT", "llmName": "European Portuguese (Português de Portugal)", "fallback": "en"},
  {"code": "ru", "label": "Русский", "htmlLang": "ru", "intlLocale": "ru-RU", "llmName": "Russian (Русский)", "fallback": "en"},
  {"code": "es", "label": "Español", "htmlLang": "es", "intlLocale": "es-ES", "llmName": "Spanish (Español)", "fallback": "en"},
  {"code": "es-419", "label": "Español (Latinoamérica)", "htmlLang": "es-419", "intlLocale": "es-419", "llmName": "Latin American Spanish (Español latinoamericano)", "fallback": "en"},
  {"code": "th", "label": "ไทย", "htmlLang": "th", "intlLocale": "th-TH", "llmName": "Thai (ไทย)", "fallback": "en"},
  {"code": "tr", "label": "Türkçe", "htmlLang": "tr", "intlLocale": "tr-TR", "llmName": "Turkish (Türkçe)", "fallback": "en"},
  {"code": "vi", "label": "Tiếng Việt", "htmlLang": "vi", "intlLocale": "vi-VN", "llmName": "Vietnamese (Tiếng Việt)", "fallback": "en"},
  {"code": "ar", "label": "العربية", "htmlLang": "ar", "intlLocale": "ar-SA", "llmName": "Arabic (العربية)", "fallback": "en"},
] as const;

export const SUPPORTED_LANGS: readonly Lang[] = LOCALES.map((l) => l.code);
const LOCALE_BY_CODE: Readonly<Record<Lang, LocaleMeta>> = LOCALES.reduce((acc, meta) => {
  acc[meta.code] = meta;
  return acc;
}, {} as Record<Lang, LocaleMeta>);

export function isLang(v: unknown): v is Lang {
  return typeof v === 'string' && SUPPORTED_LANGS.includes(v as Lang);
}

export function normalizeLang(rawLocale: unknown): Lang | null {
  const value = typeof rawLocale === 'string' ? rawLocale.trim().replace(/_/g, '-') : '';
  if (!value) return null;
  const exact = value.toLowerCase();
  if (isLang(exact)) return exact;
  try {
    const locale = new Intl.Locale(value);
    const base = locale.language;
    if (base === 'zh') return locale.maximize().script === 'Hant' ? 'zh-tw' : 'zh';
    if (base === 'pt' && locale.region && locale.region !== 'BR') return 'pt-pt';
    if (base === 'es' && ['419', 'AR', 'BO', 'BR', 'BZ', 'CL', 'CO', 'CR', 'CU', 'DO', 'EC', 'GT', 'HN', 'MX', 'NI', 'PA', 'PE', 'PR', 'PY', 'SV', 'US', 'UY', 'VE'].includes(locale.region || '')) return 'es-419';
    return isLang(base) ? base : null;
  } catch { return null; }
}

export function getLocaleMeta(lang: Lang): LocaleMeta {
  return LOCALE_BY_CODE[lang] ?? LOCALE_BY_CODE.en;
}

export function acceptLanguageHeader(lang: Lang): string {
  const parts: string[] = [];
  for (const [idx, candidate] of fallbackChain(lang).entries()) {
    const meta = getLocaleMeta(candidate);
    const q = idx === 0 ? '' : `;q=${Math.max(0.1, 0.9 - idx * 0.1).toFixed(1)}`;
    parts.push(`${meta.intlLocale}${q}`);
    if (candidate !== meta.intlLocale.split('-')[0]) parts.push(`${candidate}${q}`);
  }
  return parts.join(',');
}

export function fallbackChain(lang: Lang): Lang[] {
  const out: Lang[] = [];
  const seen = new Set<Lang>();
  let cur: Lang | null = lang;
  while (cur && !seen.has(cur)) {
    out.push(cur);
    seen.add(cur);
    cur = getLocaleMeta(cur).fallback;
  }
  return out;
}

export function descriptionLang(lang: Lang): 'zh' | 'en' {
  return lang === 'zh' ? 'zh' : 'en';
}

/**
 * Map an Electron `app.getLocale()` / BCP-47 tag to the supported UI language
 * space. Unknown input falls back to English.
 */
export function detectSystemLang(rawLocale: unknown): Lang {
  const preferences = Array.isArray(rawLocale) ? rawLocale : [rawLocale];
  for (const candidate of preferences) {
    const lang = normalizeLang(candidate);
    if (lang) return lang;
  }
  return 'en';
}

// ── Table loading ────────────────────────────────────────────────────────
// Locale JSON lives next to this file in `locales/`. In packaged builds
// (asar), `__dirname` still resolves inside the archive and fs can read it
// because locale tables are tiny JSON (no asar-unpack needed).

type Table = Record<string, string>;
const _tables: Partial<Record<Lang, Table>> = {};

function normalizeTable(value: unknown): Table {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const table: Table = {};
  for (const [key, raw] of Object.entries(value)) {
    if (typeof raw === 'string') table[key] = raw;
  }
  return table;
}

function localeFile(lang: Lang): string {
  return path.join(__dirname, 'locales', `${lang}.json`);
}

function loadTable(lang: Lang): Table {
  const cached = _tables[lang];
  if (cached) return cached;
  let table: Table = {};
  try {
    const raw = fs.readFileSync(localeFile(lang), 'utf8');
    const parsed = JSON.parse(raw);
    table = normalizeTable(parsed);
  } catch { /* missing or malformed → empty table, lookup falls through */ }
  _tables[lang] = table;
  return table;
}

/** Clear cached tables; test-only — app code never needs this. */
export function _resetCacheForTests(): void {
  for (const lang of SUPPORTED_LANGS) {
    _tables[lang] = undefined;
    _rendererTables[lang] = undefined;
    _rendererTableVersions[lang] = undefined;
  }
}

// ── Renderer-side tables (shipped under src/renderer/locales/) ───────────
// Main reads these too so the IPC handler can hand them to the renderer on
// boot. Separate namespace from the main tables above because UI strings
// (buttons, placeholders) have no reason to overlap with feature error
// strings.

const _rendererTables: Partial<Record<Lang, Table>> = {};
const _rendererTableVersions: Partial<Record<Lang, string>> = {};

function rendererLocaleFile(lang: Lang): string {
  return path.join(SRC_ROOT, 'renderer', 'locales', `${lang}.json`);
}

export function getRendererTable(lang: Lang): Table {
  try {
    const file = rendererLocaleFile(lang);
    // Preview windows load renderer scripts from disk. Their synchronous boot
    // bundle must use the matching locale revision, not the main process's
    // first-ever snapshot. Stat only at bundle/locale requests, never per t().
    const stat = fs.statSync(file);
    const version = `${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}`;
    const cached = _rendererTables[lang];
    if (cached && _rendererTableVersions[lang] === version) return cached;
    const raw = fs.readFileSync(file, 'utf8');
    const parsed = JSON.parse(raw);
    const table = normalizeTable(parsed);
    _rendererTables[lang] = table;
    _rendererTableVersions[lang] = version;
    return table;
  } catch {
    // Do not permanently cache a transient missing/partially written resource.
    _rendererTables[lang] = undefined;
    _rendererTableVersions[lang] = undefined;
    return {};
  }
}

/** Returns all renderer tables for the renderer-side i18n module. */
export function getRendererTables(): Record<Lang, Table> {
  const out = {} as Record<Lang, Table>;
  for (const lang of SUPPORTED_LANGS) out[lang] = getRendererTable(lang);
  return out;
}

/** Minimal synchronous preload bundle: active UI language plus its fallback.
 * Other locale tables stay off the first-paint IPC payload and are fetched
 * through `config.getLocales` only if the user switches language later. */
export function getRendererBootTables(lang: Lang): Partial<Record<Lang, Table>> {
  const out: Partial<Record<Lang, Table>> = { [lang]: getRendererTable(lang) };
  const fallback = LOCALE_BY_CODE[lang]?.fallback;
  if (fallback && fallback !== lang) out[fallback] = getRendererTable(fallback);
  return out;
}

// ── Current lang ─────────────────────────────────────────────────────────
let _current: Lang = 'en';
const languageListeners = new Set<() => void>();

export function onCurrentLanguageChange(listener: () => void): () => void {
  languageListeners.add(listener);
  return () => { languageListeners.delete(listener); };
}

export function setCurrentLang(lang: Lang): void {
  const changed = lang !== _current;
  _current = lang;
  try { process.env.ORKAS_ACCEPT_LANGUAGE = acceptLanguageHeader(lang); } catch { /* non-node test harness */ }
  if (changed) for (const listener of languageListeners) listener();
}

export function getCurrentLang(): Lang {
  return _current;
}

// ── LLM language directive ───────────────────────────────────────────────
// Prompt composers place this after host-owned role/workflow/runtime context.
// The host runner keeps it last in its base prompt; learned-Skill guidance and
// repository instructions may be appended later by core-agent.

export function buildLanguageDirective(lang: Lang = getCurrentLang(), options: { descriptionFields?: boolean } = {}): string {
  const name = getLocaleMeta(lang).llmName;
  return buildLanguageDirectiveText(name, options);
}

export function buildHostTurnLanguageDirective(lang: Lang, continuation = false): string {
  return buildHostTurnLanguageDirectiveText(getLocaleMeta(lang).llmName, continuation);
}

// ── Lookup ───────────────────────────────────────────────────────────────

/**
 * Resolve a key to its localized string.
 *
 * Order: current lang → `en` → raw key. Optional `vars` replaces `{name}`
 * placeholders (curly-brace style). Passing `lang` overrides the current
 * locale for this single call (rare — reserved for callers that know the
 * target locale, e.g. per-user UIs if we ever support that).
 */
export function t(key: string, vars?: Record<string, string | number>, lang?: Lang): string {
  const primary = lang && isLang(lang) ? lang : getCurrentLang();
  let raw: string | undefined;
  for (const candidate of fallbackChain(primary)) {
    raw = loadTable(candidate)[key];
    if (raw != null) break;
  }
  raw = raw ?? key;
  if (!vars) return raw;
  return raw.replace(/\{(\w+)\}/g, (m, name: string) => {
    const v = vars[name];
    return v == null ? m : String(v);
  });
}
