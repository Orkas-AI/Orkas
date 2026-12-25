import { frontmatterCloseIndex } from '../util/skill-frontmatter';
/**
 * Skills — listing, custom CRUD, inline edit chat.
 *
 * Four sections:
 *   1. Builtin skill sync (startup)
 *   2. Skill reading / listing (frontmatter, tree, file content)
 *   3. Custom skill CRUD (create/update/delete/write-file)
 *   4. Skill inline edit chat (per user × skill, prefix injection, file-block extraction)
 *
 * Two skill sources:
 *   marketplace — <uid>/local/marketplace/skills/<id>/
 *   custom      — <uid>/cloud/skills/<id>/
 *
 * core-agent integration: after any custom-skill mutation we call
 * `invalidateSkills()` from `model/core-agent/skill-registry` so the next
 * chat turn picks up the new / updated / removed skill.
 */

import { validateWithOperatorPolicy, hasBlockingOperatorPolicy } from './operator-policy';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import AdmZip from 'adm-zip';
import { parseFrontmatter as parsePortableSkillFrontmatter } from '../../core-agent/src/skills/frontmatter';

import {
  userSkillsDir, userSkillChatDir, userSessionFile, WS_ROOT, SRC_ROOT,
  userMarketplaceSkillsDir, userSkillCatalogCacheFile,
  userRoot, userSystemSkillsDir,
} from '../paths';
import { matchesSkillAttachment, type SkillAttachmentRef } from './group_chat/skill_import_sources';
import { chatAttachmentDirForConversation } from '../util/project-layout';
import { evictSession } from '../model/core-agent/session-store';
import { getActiveUserId } from './users';
import { createLogger } from '../logger';
import { t, buildLanguageDirective, descriptionLang } from '../i18n';
import { buildAttachmentManifest } from './chat_attachments';
import { getLanguage } from './config';
import { logErrorSummary } from '../util/log-redact';
import { binaryDownloadFailure, downloadBinaryWithProxyPolicy, isPublicRemoteIp, publicHttpsDownloadUrl } from '../util/proxy-dispatcher';
import { repositoryCliNames } from './packages';
import {
  appendEditChatCommentaryProcessItem,
  ensureEditChatRuntimeProcessItem,
  isEditChatWaitingForInputEvent,
  normalizeEditChatRuntimeEvent,
  discardEditChatDraft,
  sanitizeEditChatCommentaryProcessItems,
} from './edit_chat_runtime';

// Custom skills live per-user at `<uid>/cloud/skills/`. Resolved lazily
// from the active uid.
function CUSTOM_SKILLS_DIR(): string {
  return userSkillsDir(getActiveUserId());
}

const log = createLogger('skills');
import { prompts } from '../prompts/loader';
import { buildRuntimeDatetimeBlock } from '../prompts/runtime_context';
import {
  nowIso, readJson, readJsonSync, writeJson, writeJsonSync, writeTextAtomicSync,
  appendJsonlAtomic, invalidateLineCount, readJsonl, renameWithRetry,
} from '../storage';
import { invalidateSkills as invalidateCoreAgentSkills } from '../model/core-agent/skill-registry';
import {
  migrateComponentEnabledId,
  readDisabledSets,
  setSkillEnabled,
} from './component_enabled';
import { findOuterTagRanges } from '../util/markdown-prose-code';
import {
  validateSkillFile,
  ValidationReport as QualityReport,
} from '../quality';
import { persistReport as persistQualityReport } from '../quality/report';
import {
  DEFAULT_MARKETPLACE_CATEGORY_CODE,
  normalizeMarketplaceCategoryCode,
} from './marketplace_biz';
import { normalizeInstallVersion } from './marketplace_installs';
import { NAME_DISPLAY_MAX_UNITS, nameDisplayWidth } from '../util/name-limit';
import {
  type ArchiveFailure,
  extractBundleSafely,
  inspectMarketplaceBundle,
  MarketplaceArchiveError,
  MAX_MARKETPLACE_BUNDLE_BYTES,
  parseMarketplaceBundle,
} from './marketplace_bundle';

// Names hidden from the in-app skill source-tree view. Marketplace sidecars are tooling
// metadata, not authored content — surfacing them confuses users and looks like noise.
const SKILL_TREE_IGNORE: ReadonlySet<string> = new Set([
  '.DS_Store', '__pycache__', '.git', 'node_modules',
  '.venv', 'venv', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.uv-cache',
  '.tox', '.nox', '.nyc_output', 'htmlcov',
  'dist', 'build', 'out', 'target', 'coverage',
  '.cache', '.parcel-cache', '.next', '.nuxt', '.turbo',
  '.npm', '.pnpm-store', '.yarn', '.vite', '.svelte-kit',
  'tmp', 'temp', '.tmp', 'logs', 'log',
  '_install.json', '_cache.json', '_resource_manifest.json', '_meta.json',
]);

function _isGeneratedSkillSidecarName(name: string): boolean {
  if (/\.(pyc|pyo|log|tmp|temp|tsbuildinfo)$/.test(name)) return true;
  if (name === '.coverage' || name === '.eslintcache') return true;
  if (name.includes('.bak-')) return true;
  return false;
}
// Starts with a letter, then letters/digits/_/-. Spaces are not allowed.
const SKILL_NAME_RE = /^[A-Za-z][A-Za-z0-9_-]*$/;
const CATEGORY_LINE_RE = /(^|\n)category\s*:\s*(.*?)(?=\n|$)/;
// Block syntax: `<<<skill-file path=<rel> ... >>>`. Cross-skill writes (the
// old `skill=<id>` attribute) are no longer supported — every skill is
// self-contained. Attribute order is flexible. File deletion is NOT done
// through this block — use the `delete_file` tool (per-call UI confirm).
const SKILL_FILE_BLOCK_RE = /<<<skill-file((?:\s+\w+=\S+)+)\s*\n(.*?)\n>>>/gs;
const SKILL_REPLY_TAG = 'skill-reply';
const SKILL_EDIT_PROTOCOL_LEADERS = ['<<<skill-file', '<skill-meta', '<skill-as-package', '<skill'];

function _parseSkillFileAttrs(raw: string): { path?: string } {
  const out: { path?: string } = {};
  const re = /\s+(\w+)=(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw)) !== null) {
    const [, k, v] = m;
    if (k === 'path') out[k] = v;
  }
  return out;
}

export type SkillSource = 'marketplace' | 'custom';
type SkillSourceInput = SkillSource | 'builtin';

export interface SkillListing {
  id: string;
  name: string;
  source: SkillSource;
  description_zh: string;
  description_en: string;
  /** Marketplace category code. `_meta.json` is authoritative; legacy
   *  frontmatter remains a fallback. Empty values render as "uncategorized". */
  category: string;
  /** **Computed at load time, not persisted.** Filled by `listSkills` from
   *  `features/component_enabled.ts`. Defaults to true unless the user has
   *  explicitly disabled the skill. */
  enabled: boolean;
  /** Marketplace install version for `source==='marketplace'`. Read from `_install.json` so the
   *  skills-tab card can render a `v1.0.0` chip. Undefined for custom skills. */
  version?: string;
  /** Marketplace install freshness read from `_install.json`. Renderer marketplace uses this
   *  to decide whether the server listing is newer than the local install. */
  marketplace_published_at?: number;
  marketplace_updated_at?: number;
  /** Server-side fresh-install seed flag mirrored from marketplace metadata. */
  default_install?: boolean;
  /** Dev-only publishing metadata mirrored from marketplace metadata. */
  is_open_source?: boolean;
  /** Marketplace review lifecycle status. Custom skills read it from SKILL.md, marketplace skills from `_install.json`. */
  status?: string;
  /** Owning agent's `agent_id` when the skill is agent-private (SKILL.md
   *  frontmatter `ownerAgent`). Set only on entries returned by
   *  `listAgentPrivateSkills`; `listSkills` filters these out entirely. */
  ownerAgent?: string;
}

export interface CustomSkill {
  id: string;
  name: string;
  description_zh: string;
  description_en: string;
  category: string;
  status?: string;
  source: 'custom';
  dir: string;
}

/** Like `CustomSkill` but `source` is open — used by edit-chat resolution
 *  which has to handle built-ins in dev mode. */
export interface SkillForEdit {
  id: string;
  name: string;
  description_zh: string;
  description_en: string;
  category: string;
  status?: string;
  source: SkillSource;
  dir: string;
}

/** Migrate legacy single-`description` frontmatter into the bilingual pair.
 *  Mirrors the logic in core-agent's SkillLoader and main's normalizeAgent —
 *  CJK ideograph in legacy → `_zh`, otherwise → `_en`. Explicit fields win. */
function migrateDescriptionPair(meta: { description?: string; description_zh?: string; description_en?: string }):
  { description_zh: string; description_en: string } {
  const legacy = _normalizeDisplayDescription(meta.description || '');
  const zh = _normalizeDisplayDescription(meta.description_zh || '');
  const en = _normalizeDisplayDescription(meta.description_en || '');
  const hasChinese = /[一-鿿]/.test(legacy);
  return {
    description_zh: zh || (legacy && hasChinese ? legacy : ''),
    description_en: en || (legacy && !hasChinese ? legacy : ''),
  };
}

function _normalizeDisplayDescription(value: string): string {
  return String(value || '')
    .replace(/\\"/g, '"')
    .replace(/\\'/g, "'")
    .replace(/\\{2,}/g, '\\')
    .replace(/\s+/g, ' ')
    .trim();
}

function _sidecarBilingualDescriptions(sidecar: SkillOrkasMeta): { description_zh: string; description_en: string } {
  const descriptions = sidecar.descriptions && typeof sidecar.descriptions === 'object'
    ? sidecar.descriptions
    : {};
  const zh = _normalizeDisplayDescription(descriptions.zh || sidecar.description_zh || '');
  const en = _normalizeDisplayDescription(descriptions.en || sidecar.description_en || '');
  return zh && en ? { description_zh: zh, description_en: en } : { description_zh: '', description_en: '' };
}

function _resolveSkillDescriptions(meta: SkillFrontmatter, sidecar: SkillOrkasMeta): { description_zh: string; description_en: string } {
  const pair = migrateDescriptionPair(meta as any);
  const sidecarPair = _sidecarBilingualDescriptions(sidecar);
  const explicitZh = _normalizeDisplayDescription(meta.description_zh || '');
  const explicitEn = _normalizeDisplayDescription(meta.description_en || '');
  return {
    description_zh: _normalizeDisplayDescription(
      explicitZh || sidecarPair.description_zh || pair.description_zh || '',
    ),
    description_en: _normalizeDisplayDescription(
      explicitEn || sidecarPair.description_en || pair.description_en || '',
    ),
  };
}

function _resolveSkillCategory(meta: SkillFrontmatter, sidecar: SkillOrkasMeta): string {
  const fromSidecar = typeof sidecar.category === 'string' ? sidecar.category.trim() : '';
  if (fromSidecar) return normalizeMarketplaceCategoryCode(fromSidecar);
  const fromFrontmatter = typeof meta.category === 'string' ? meta.category.trim() : '';
  return fromFrontmatter ? normalizeMarketplaceCategoryCode(fromFrontmatter) : '';
}

function _resolveSkillStatus(meta: SkillFrontmatter, sidecar: SkillOrkasMeta): string {
  const status = typeof sidecar.status === 'string' ? sidecar.status : (
    typeof sidecar.state === 'string' ? sidecar.state : (
      typeof meta.status === 'string' ? meta.status : (
        typeof meta.state === 'string' ? meta.state : ''
      )
    )
  );
  return status.trim();
}

function _skillSidecarPatchFromFrontmatter(meta: SkillFrontmatter): SkillOrkasMeta {
  const patch: SkillOrkasMeta = {};
  const desc: { zh?: string; en?: string } = {};
  if (typeof meta.description_zh === 'string' && meta.description_zh.trim()) desc.zh = meta.description_zh;
  if (typeof meta.description_en === 'string' && meta.description_en.trim()) desc.en = meta.description_en;
  if (desc.zh && desc.en) patch.descriptions = desc;
  if (typeof meta.category === 'string' && meta.category.trim()) patch.category = meta.category;
  if (typeof meta.status === 'string' && meta.status.trim()) patch.status = meta.status;
  else if (typeof meta.state === 'string' && meta.state.trim()) patch.status = meta.state;
  return patch;
}

function _hasSkillSidecarPatch(patch: SkillOrkasMeta): boolean {
  return !!(
    patch.category
    || patch.status
    || patch.state
    || (patch.descriptions && Object.keys(patch.descriptions).length)
    || patch.description_zh
    || patch.description_en
    || patch.routing
  );
}

export interface SkillTreeNode {
  name: string;
  path: string;
  type: 'dir' | 'file';
  children?: SkillTreeNode[];
  ext?: string;
}

export interface SkillFileInfo { path: string; bytes: number }

export interface SkillFrontmatter {
  name?: string;
  description?: string;
  description_zh?: string;
  description_en?: string;
  /** Marketplace category code. Model-authored SKILL.md writes must choose one of the known
   *  category codes; legacy/manual entries without one still list as "uncategorized". */
  category?: string;
  [key: string]: string | string[] | undefined;
}

interface SkillImportMetadata {
  id: string;
  targets: Record<string, string>;
}

interface SkillUrlImport {
  id: string;
  url: string;
  version: string;
  preview?: { fingerprint: string; offset: number; choices: { key: string; name: string }[] };
}

export interface SkillChatMeta {
  session_id?: string;
  import_metadata?: SkillImportMetadata;
  url_import?: SkillUrlImport;
  [k: string]: unknown;
}

export interface SkillOrkasMeta {
  imported_name?: string;
  category?: string;
  descriptions?: { zh?: string; en?: string; [lang: string]: string | undefined };
  description_zh?: string;
  description_en?: string;
  routing?: {
    negative_examples?: string[];
    applicable_domain?: string | string[];
    prerequisites?: string[];
    [key: string]: unknown;
  };
  status?: string;
  state?: string;
  [key: string]: unknown;
}

// `syncBuiltinSkills` / `hashTree` / `_isMarketplaceInstalled` removed — there is no longer a
// shipped-builtin tree (`PC/src/builtin/skills/` is gone). Marketplace installs land directly
// in `<uid>/local/marketplace/skills/<id>/` via `features/marketplace.ts::installMarketplaceSkill`
// and are reconciled across devices through the cloud-synced installs.json manifest. Source
// 'builtin' is a legacy enum name; on disk it now resolves to `userMarketplaceSkillsDir(uid)`.

// ═══════════════════════════════════════════════════════════════════════
// 2. Skill reading / listing
// ═══════════════════════════════════════════════════════════════════════

/**
 * Minimal YAML-subset parser for SKILL.md frontmatter. Only extracts
 * top-level scalar keys (name/description/allowed-tools/…); list blocks and
 * nested maps are skipped. Handles:
 *   - unquoted scalars: `name: agent-browser`
 *   - double-quoted with C-style escapes: `description: "foo \"bar\""`
 *   - single-quoted with '' escape: `description: 'it''s fine'`
 */
export function parseSkillFrontmatter(text: string): SkillFrontmatter {
  if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
  const meta: SkillFrontmatter = {};
  if (!text.startsWith('---')) return meta;
  const end = frontmatterCloseIndex(text);
  if (end === -1) return meta;
  const lines = text.slice(3, end).split('\n');
  let portable: Record<string, string> | undefined;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line || !line.trim()) continue;
    if (line.startsWith('#')) continue;
    if (/^\s/.test(line) || line.trim().startsWith('-')) continue;
    const colonIdx = line.indexOf(':');
    if (colonIdx <= 0) continue;
    const key = line.slice(0, colonIdx).trim();
    const raw = line.slice(colonIdx + 1).trim();
    if (!key) continue;

    if (!raw) continue;
    if (/^[|>][+-]?\d*$/.test(raw)) {
      portable ??= parsePortableSkillFrontmatter(text).data;
      meta[key] = portable[key] || '';
    } else {
      meta[key] = _parseFrontmatterScalar(raw);
    }
  }
  return meta;
}

function _parseFrontmatterScalar(raw: string): string {
  if (raw[0] === '"') {
    const end = _findQuoteEnd(raw, 1, '"');
    return end < 0 ? raw : _unescapeDoubleQuoted(raw.slice(1, end));
  }
  if (raw[0] === "'") {
    const end = _findQuoteEnd(raw, 1, "'");
    return end < 0 ? raw : raw.slice(1, end).replace(/''/g, "'");
  }
  return raw;
}

function _findQuoteEnd(s: string, from: number, quote: string): number {
  if (quote === '"') {
    for (let i = from; i < s.length; i++) {
      if (s[i] === '\\') { i++; continue; }
      if (s[i] === '"') return i;
    }
    return -1;
  }
  for (let i = from; i < s.length; i++) {
    if (s[i] === "'" && s[i + 1] === "'") { i++; continue; }
    if (s[i] === "'") return i;
  }
  return -1;
}

function _unescapeDoubleQuoted(s: string): string {
  return s.replace(/\\(.)/g, (_, ch) => {
    switch (ch) {
      case 'n': return '\n';
      case 't': return '\t';
      case 'r': return '\r';
      case '"': return '"';
      case '\\': return '\\';
      default: return ch;
    }
  });
}

function normalizeSkillSource(source: SkillSourceInput): SkillSource {
  return source === 'builtin' ? 'marketplace' : source;
}

function isMarketplaceSource(source: SkillSourceInput): boolean {
  return normalizeSkillSource(source) === 'marketplace';
}

function skillBaseDir(source: SkillSourceInput): string {
  return normalizeSkillSource(source) === 'custom' ? CUSTOM_SKILLS_DIR() : userMarketplaceSkillsDir(getActiveUserId());
}

function skillMdFile(dir: string): string {
  return path.join(dir, 'SKILL.md');
}

function skillMetaFile(dir: string): string {
  return path.join(dir, '_meta.json');
}

function hasSkillMd(dir: string, strict = false): boolean {
  try { return fs.statSync(skillMdFile(dir)).isFile(); }
  catch (error) {
    if (strict && (error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
    return false;
  }
}

function readSkillOrkasMetaSync(dir: string): SkillOrkasMeta {
  const file = skillMetaFile(dir);
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as SkillOrkasMeta : {};
  } catch {
    return {};
  }
}

function mergeSkillOrkasMeta(current: SkillOrkasMeta, patch: SkillOrkasMeta): SkillOrkasMeta {
  const next: SkillOrkasMeta = { ...current };
  if (Object.prototype.hasOwnProperty.call(patch, 'category')) {
    const raw = typeof patch.category === 'string' ? patch.category.trim() : '';
    if (raw) next.category = normalizeMarketplaceCategoryCode(raw);
    else delete next.category;
  }
  if (patch.descriptions && typeof patch.descriptions === 'object') {
    const descriptions = { ...(next.descriptions || {}) };
    for (const [lang, value] of Object.entries(patch.descriptions)) {
      const clean = typeof value === 'string' ? _normalizeDisplayDescription(value) : '';
      if (clean) descriptions[lang] = clean;
      else delete descriptions[lang];
    }
    if (Object.keys(descriptions).length) next.descriptions = descriptions;
    else delete next.descriptions;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'description_zh')) {
    const clean = _normalizeDisplayDescription(String(patch.description_zh || ''));
    if (clean) next.description_zh = clean;
    else delete next.description_zh;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'description_en')) {
    const clean = _normalizeDisplayDescription(String(patch.description_en || ''));
    if (clean) next.description_en = clean;
    else delete next.description_en;
  }
  if (patch.routing && typeof patch.routing === 'object') {
    next.routing = { ...(next.routing || {}), ...patch.routing };
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'status')) {
    const clean = typeof patch.status === 'string' ? patch.status.trim() : '';
    if (clean) next.status = clean;
    else delete next.status;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'state')) {
    const clean = typeof patch.state === 'string' ? patch.state.trim() : '';
    if (clean) next.state = clean;
    else delete next.state;
  }
  return next;
}

function writeSkillOrkasMetaSync(dir: string, patch: SkillOrkasMeta): void {
  writeJsonSync(skillMetaFile(dir), mergeSkillOrkasMeta(readSkillOrkasMetaSync(dir), patch));
}

function _stripSkillSidecarDescriptions(meta: SkillOrkasMeta): SkillOrkasMeta {
  const next: SkillOrkasMeta = { ...meta };
  delete next.descriptions;
  delete next.description_zh;
  delete next.description_en;
  return next;
}

function writeSkillOrkasMetaFullSync(dir: string, meta: SkillOrkasMeta): void {
  writeJsonSync(skillMetaFile(dir), _stripSkillSidecarDescriptions(meta));
}

function markSkillImportDraftSync(dir: string, source: 'url' | 'dir'): void {
  const current = readSkillOrkasMetaSync(dir);
  writeJsonSync(skillMetaFile(dir), {
    ...current,
    _import: {
      draft: true,
      source,
      created_at: nowIso(),
    },
  });
}

function isMarkedImportDraftDirSync(dir: string): boolean {
  const marker = readSkillOrkasMetaSync(dir)._import;
  return !!marker
    && typeof marker === 'object'
    && !Array.isArray(marker)
    && (marker as Record<string, unknown>).draft === true;
}

function clearSkillImportDraftMarkerSync(skillId: string): void {
  const dir = customSkillDir(skillId);
  const current = readSkillOrkasMetaSync(dir);
  if (!current._import) return;
  const next = { ...current };
  delete next._import;
  writeJsonSync(skillMetaFile(dir), next);
}

function removeSkillSidecarDescriptionsSync(dir: string): void {
  const current = readSkillOrkasMetaSync(dir);
  if (!current.descriptions && !current.description_zh && !current.description_en) return;
  writeJsonSync(skillMetaFile(dir), _stripSkillSidecarDescriptions(current));
}

// Module-level cache for `listSkills`.
// Older projections may have lost ownership metadata after a failed entry read
// or on BOM-prefixed files.
// Rebuild derived rows once; the original Skill files stay untouched.
const SKILL_CATALOG_CACHE_VERSION = 4;
const SKILL_PERSISTED_TRUST_MS = 2_000;
// A scan that skipped an unreadable Skill is reused only briefly, then
// retried, so a repaired file reappears without a directory change.
const SKILL_PARTIAL_CATALOG_TTL_MS = 2_000;

interface SkillListCache {
  stamp: string;
  rootStamp: string;
  trustUntil: number;
  data: SkillListing[];
  // Set only for partial scans; complete scans live until the stamp changes.
  partialUntil?: number;
}
let _skillListCache: SkillListCache | null = null;

interface SkillCatalogSnapshot {
  data: SkillListing[];
  // True when at least one Skill was skipped because it could not be read.
  partial: boolean;
}

// Six content-free source/stage buckets bound diagnostics during read failures.
const _skillCatalogFailureWarnedAt = new Map<string, number>();
const SKILL_CATALOG_READ_ERROR_CODES = new Set([
  'ENOENT', 'EACCES', 'EPERM', 'EIO', 'EBUSY', 'ENOTDIR', 'EISDIR',
  'EMFILE', 'ENFILE', 'ENOSPC', 'EINVAL', 'ENAMETOOLONG', 'ELOOP',
]);

function _skillCatalogReadFailure(source: SkillSource, stage: 'stamp' | 'enumerate', error: unknown): Error {
  _warnSkillCatalogReadFailure(source, stage, error);
  return new Error('Skill catalog unavailable');
}

function _warnSkillCatalogReadFailure(source: SkillSource, stage: 'stamp' | 'enumerate' | 'definition', error: unknown): void {
  const key = `${source}:${stage}`;
  const now = Date.now();
  const previous = _skillCatalogFailureWarnedAt.get(key);
  if (previous === undefined || now < previous || now - previous >= 60_000) {
    _skillCatalogFailureWarnedAt.set(key, now);
    const code = (error as NodeJS.ErrnoException | null)?.code;
    log.warn('skill catalog read failed', {
      source, stage,
      error_code: typeof code === 'string' && SKILL_CATALOG_READ_ERROR_CODES.has(code) ? code : 'unknown',
    });
  }
}

function _skillCatalogCacheFile(): string {
  return userSkillCatalogCacheFile(getActiveUserId());
}

function _skillRootStamp(): string {
  let stamp = '';
  for (const [source, dir] of [['custom', CUSTOM_SKILLS_DIR()], ['marketplace', userMarketplaceSkillsDir(getActiveUserId())]] as const) {
    try { stamp += `${dir}:${fs.statSync(dir).mtimeMs};`; }
    catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw _skillCatalogReadFailure(source, 'stamp', error);
      stamp += `${dir}:0;`;
    }
  }
  return stamp;
}

function _readPersistedSkillCatalog(rootStamp: string): { stamp: string; data: SkillListing[] } | null {
  try {
    const raw = JSON.parse(fs.readFileSync(_skillCatalogCacheFile(), 'utf8'));
    if (
      raw?.version !== SKILL_CATALOG_CACHE_VERSION
      || raw?.rootStamp !== rootStamp
      || typeof raw?.stamp !== 'string'
      || !Array.isArray(raw?.data)
    ) return null;
    return { stamp: raw.stamp, data: raw.data as SkillListing[] };
  } catch {
    return null;
  }
}

function _writePersistedSkillCatalog(rootStamp: string, stamp: string, data: SkillListing[]): void {
  try {
    writeJsonSync(_skillCatalogCacheFile(), {
      version: SKILL_CATALOG_CACHE_VERSION,
      rootStamp,
      stamp,
      data,
    });
  } catch (err) {
    log.warn(`skill catalog cache write failed: ${(err as Error).message}`);
  }
}

function _invalidateSkillListCache(opts: { userId?: string } = {}): void {
  const userId = opts.userId || getActiveUserId();
  _skillListCache = null;
  try { fs.rmSync(userSkillCatalogCacheFile(userId), { force: true }); } catch { /* cache is best-effort */ }

}

/** Invalidate the local Skill list and core-agent registry after an edit. */
export function invalidateSkillCachesForEdit(): void {
  _invalidateSkillListCache();
  invalidateCoreAgentSkills().catch(() => { /* runner may not be loaded yet */ });
}

/** Drop the derived Skill list after local marketplace reconciliation. */
export function clearSkillListCache(): void {
  _invalidateSkillListCache();
}

/** A skill id resolves to a built-in iff there's a directory with that name
 *  under the runtime built-in tree. The src tree may be missing in packaged
 *  builds, so the runtime tree is the authoritative check. */
export function isBuiltinSkill(skillId: string): boolean {
  if (!skillId) return false;
  const d = path.join(userMarketplaceSkillsDir(getActiveUserId()), skillId);
  try { return fs.statSync(d).isDirectory(); } catch { return false; }
}

/** Resolve a skill id for edit-chat use, regardless of source. Returns the
 *  same shape as `getCustomSkill` but with `source` reflecting where the dir
 *  was found. Platform/builtin is checked first to match runtime conflict
 *  precedence. */
export async function getSkillForEdit(skillId: string): Promise<SkillForEdit | null> {
  if (!skillId) return null;
  const sources: Array<[SkillSource, string]> = [
    ['marketplace', userMarketplaceSkillsDir(getActiveUserId())],
    ['custom', CUSTOM_SKILLS_DIR()],
  ];
  for (const [source, base] of sources) {
    const d = path.join(base, skillId);
    if (!fs.existsSync(d) || !fs.statSync(d).isDirectory()) continue;
    if (!hasSkillMd(d)) continue;
    let name = skillId;
    let descPair = { description_zh: '', description_en: '' };
    let category = '';
    let status = '';
    const md = skillMdFile(d);
    if (fs.existsSync(md)) {
      try {
        const { meta } = splitSkillMd(fs.readFileSync(md, 'utf8'));
        name = meta.name || skillId;
        const sidecar = readSkillOrkasMetaSync(d);
        descPair = _resolveSkillDescriptions(meta, sidecar);
        category = _resolveSkillCategory(meta, sidecar);
        status = _resolveSkillStatus(meta, sidecar);
      } catch { /* ignore */ }
    }
    return {
      id: skillId, name, ...descPair, category,
      ...(status ? { status } : {}), source, dir: d,
    };
  }
  return null;
}

function _skillDirStamp(): string {
  let stamp = '';
  for (const [source, d] of [['custom', CUSTOM_SKILLS_DIR()], ['marketplace', userMarketplaceSkillsDir(getActiveUserId())]] as const) {
    try {
      const root = fs.statSync(d);
      stamp += `${d}:${root.mtimeMs};`;
      const children = fs.readdirSync(d, { withFileTypes: true })
        .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
        .map((e) => e.name)
        .sort();
      for (const child of children) {
        const childDir = path.join(d, child);
        // One unreadable Skill is skipped by the scan; it must not fail the stamp.
        try {
          let childMtime = 0;
          try { childMtime = fs.statSync(childDir).mtimeMs; }
          catch (error) { if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error; }
          stamp += `${child}:${childMtime}:${hasSkillMd(childDir, true) ? 1 : 0};`;
        } catch { stamp += `${child}:?;`; }
      }
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw _skillCatalogReadFailure(source, 'stamp', error);
      stamp += `${d}:0;`;
    }
  }
  return stamp;
}

/** Full on-disk scan (custom + marketplace), INCLUDING agent-private
 *  (`ownerAgent`) skills, cached by per-dir mtime. The two public listers
 *  below filter this: `listSkills` drops owner-private entries (the user
 *  panel), `listAgentPrivateSkills` keeps only them (dev inspection). */
async function _allSkillListingsCached(): Promise<SkillCatalogSnapshot> {
  const rootStamp = _skillRootStamp();
  if (
    _skillListCache
    && _skillListCache.rootStamp === rootStamp
    && _skillListCache.trustUntil > Date.now()
  ) {
    return { data: _skillListCache.data, partial: _skillListCache.partialUntil !== undefined };
  }
  if (!_skillListCache) {
    const persisted = _readPersistedSkillCatalog(rootStamp);
    if (persisted) {
      _skillListCache = {
        stamp: persisted.stamp,
        rootStamp,
        trustUntil: Date.now() + SKILL_PERSISTED_TRUST_MS,
        data: persisted.data,
      };
      return { data: persisted.data, partial: false };
    }
  }
  const stamp = _skillDirStamp();
  let out: SkillListing[];
  let partial = false;
  const now = Date.now();
  const partialUntil = _skillListCache?.partialUntil;
  if (
    _skillListCache
    && _skillListCache.rootStamp === rootStamp
    && _skillListCache.stamp === stamp
    // A backwards clock jump must not extend a partial scan's lifetime.
    && (partialUntil === undefined || (partialUntil > now && partialUntil - now <= SKILL_PARTIAL_CATALOG_TTL_MS))
  ) {
    out = _skillListCache.data;
    partial = partialUntil !== undefined;
  } else {
    out = [];
    const seen = new Set<string>();
    // Platform/builtin first so product-owned skills win id conflicts.
    const sources: Array<[SkillSource, string]> = [['marketplace', userMarketplaceSkillsDir(getActiveUserId())], ['custom', CUSTOM_SKILLS_DIR()]];
    for (const [source, baseDir] of sources) {
      if (!fs.existsSync(baseDir)) continue;
      // An unreadable root hides every Skill in that source, so the catalog
      // is unknown rather than smaller.
      let entries: fs.Dirent[];
      try { entries = fs.readdirSync(baseDir, { withFileTypes: true }); }
      catch (error) { throw _skillCatalogReadFailure(source, 'enumerate', error); }
      const names = entries
        .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
        .map((e) => e.name)
        .sort();
      for (const name of names) {
        if (seen.has(name)) {
          if (normalizeSkillSource(source) === 'custom') {
            log.warn(`id conflict: marketplace and custom both define "${name}" — marketplace wins, rename one`);
          }
          continue;
        }
        const skillDir = path.join(baseDir, name);
        const skillMd = skillMdFile(skillDir);
        // One unreadable Skill hides only itself. Its id stays reserved so a
        // same-id custom copy cannot take an unreadable platform Skill's place,
        // and no default row can publish an agent-private Skill as public.
        const skip = (error: unknown) => {
          _warnSkillCatalogReadFailure(source, 'definition', error);
          partial = true;
          seen.add(name);
        };
        try { if (!hasSkillMd(skillDir, true)) continue; }
        catch (error) { skip(error); continue; }
        seen.add(name);
        let displayName = name;
        let descPair = { description_zh: '', description_en: '' };
        let category = '';
        let status: string | undefined;
        let version: string | undefined;
        let marketplacePublishedAt: number | undefined;
        let marketplaceUpdatedAt: number | undefined;
        let defaultInstall: boolean | undefined;
        let isOpenSource: boolean | undefined;
        let ownerAgent = '';
        try {
          const meta = parseSkillFrontmatter(fs.readFileSync(skillMd, 'utf8'));
          const sidecar = readSkillOrkasMetaSync(skillDir);
          descPair = _resolveSkillDescriptions(meta, sidecar);
          displayName = sidecar.imported_name === meta.name ? name : meta.name as string || name;
          category = _resolveSkillCategory(meta, sidecar);
          status = _resolveSkillStatus(meta, sidecar) || undefined;
          ownerAgent = typeof meta.ownerAgent === 'string' ? meta.ownerAgent.trim() : '';
        } catch (error) { skip(error); continue; }
        // Marketplace-installed skills carry `_install.json` with `version`. Author uid may also
        // be present for install/reconcile compatibility, but the global UI intentionally does
        // not surface it.
        if (isMarketplaceSource(source)) {
          try {
            const metaFile = path.join(baseDir, name, '_install.json');
            if (fs.existsSync(metaFile)) {
              const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
              if (meta) version = normalizeInstallVersion(meta.version);
              if (meta && typeof meta.published_at === 'number') marketplacePublishedAt = meta.published_at;
              if (meta && typeof meta.updated_at === 'number') marketplaceUpdatedAt = meta.updated_at;
              if (meta && typeof meta.default_install === 'boolean') defaultInstall = meta.default_install;
              if (meta && typeof meta.is_open_source === 'boolean') isOpenSource = meta.is_open_source;
              if (meta && typeof meta.status === 'string') status = meta.status;
              else if (meta && typeof meta.state === 'string') status = meta.state;
            }
          } catch (err) {
            log.warn(`marketplace skill install metadata unreadable id=${name}: ${(err as Error).message}`);
          }
        }
        out.push({
          id: name, name: displayName, source: normalizeSkillSource(source), ...descPair,
          category, enabled: true, version,
          ...(typeof status === 'string' ? { status } : {}),
          ...(typeof marketplacePublishedAt === 'number' ? { marketplace_published_at: marketplacePublishedAt } : {}),
          ...(typeof marketplaceUpdatedAt === 'number' ? { marketplace_updated_at: marketplaceUpdatedAt } : {}),
          ...(typeof defaultInstall === 'boolean' ? { default_install: defaultInstall } : {}),
          ...(typeof isOpenSource === 'boolean' ? { is_open_source: isOpenSource } : {}),
          ...(ownerAgent ? { ownerAgent } : {}),
        });
      }
    }
    _skillListCache = {
      stamp,
      rootStamp,
      trustUntil: 0,
      data: out,
      ...(partial ? { partialUntil: Date.now() + SKILL_PARTIAL_CATALOG_TTL_MS } : {}),
    };
    // Never persist a partial scan: a later restart must retry the skipped Skill.
    if (!partial) _writePersistedSkillCatalog(rootStamp, stamp, out);
  }
  return { data: out, partial };
}

/** Overlay per-user enabled overrides outside the cache (same pattern as
 *  listAgents). Cheap per-call read so a toggle takes effect immediately
 *  without having to bump dir mtime. */
function _overlaySkillEnabled(list: SkillListing[]): SkillListing[] {
  const { skills: disabledSkillIds } = readDisabledSets(getActiveUserId());
  return list.map((s) => ({ ...s, enabled: !disabledSkillIds.has(s.id) }));
}

const CANONICAL_PLATFORM_SKILL_ID_RE = /^[0-9a-f]{12}$/;

/**
 * Compatibility repair for builds that persisted a platform skill's authored
 * name (for example `agent-browser`) before marketplace ids became canonical
 * 12-hex ids. This never resolves or deduplicates skill content by display
 * name: it only moves a stale preference when the old key is not a current id
 * and exactly one installed marketplace skill advertises that exact name.
 * Existing ids and ambiguous names are deliberately left untouched.
 */
function _repairLegacySkillEnabledIds(uid: string, listings: SkillListing[]): number {
  const disabled = readDisabledSets(uid).skills;
  let migrated = 0;
  for (const legacyId of [...disabled].sort()) {
    if (CANONICAL_PLATFORM_SKILL_ID_RE.test(legacyId)) continue;
    if (listings.some((skill) => skill.id === legacyId)) continue;
    const matches = listings.filter((skill) => (
      !skill.ownerAgent
      && skill.source === 'marketplace'
      && CANONICAL_PLATFORM_SKILL_ID_RE.test(skill.id)
      && skill.name === legacyId
    ));
    if (matches.length !== 1) continue;
    try {
      if (migrateComponentEnabledId(uid, 'skill', legacyId, matches[0].id)) migrated++;
    } catch (err) {
      log.warn('legacy skill enabled-state repair failed', { error: logErrorSummary(err) });
    }
  }
  if (migrated) invalidateCoreAgentSkills();
  return migrated;
}

/** Repair stale platform-name preference keys for the active user. Throws
 *  while a Skill is unreadable so callers keep their retry-later path. */
export async function repairLegacySkillEnabledIdsForActiveUser(): Promise<number> {
  const uid = getActiveUserId();
  const catalog = await _allSkillListingsCached();
  // The skipped Skill may own the legacy id or be a second same-name match;
  // moving a preference on an incomplete list could not be undone later.
  if (catalog.partial) throw new Error('Skill catalog incomplete');
  return _repairLegacySkillEnabledIds(uid, catalog.data);
}

/** User-facing skill list — custom + marketplace, EXCLUDING agent-private
 *  (`ownerAgent`) skills (those belong to one agent's internal pipeline and
 *  must not appear in the panel; see PC CLAUDE.md §Skills). */
export async function listSkills(): Promise<SkillListing[]> {
  const { data: all, partial } = await _allSkillListingsCached();
  if (!partial) _repairLegacySkillEnabledIds(getActiveUserId(), all);
  return _overlaySkillEnabled(all.filter((s) => !s.ownerAgent));
}

/** Dev-only: the agent-private (`ownerAgent`) skills hidden from `listSkills`.
 *  Surfaced behind a dev-gated IPC so the skill panel can show an inspection
 *  section in development; gated off in production. */
export async function listAgentPrivateSkills(): Promise<SkillListing[]> {
  return _overlaySkillEnabled((await _allSkillListingsCached()).data.filter((s) => !!s.ownerAgent));
}

/** Toggle the active user's enabled override for a skill. Triggers the
 *  same invalidation chain as a custom-skill mutation so the next runner
 *  build re-renders the skills system-prompt block. */
export function setSkillEnabledForActiveUser(skillId: string, enabled: boolean): void {
  setSkillEnabled(getActiveUserId(), skillId, enabled);
  // `enabled` is overlaid outside the catalog cache, so toggling it must not
  // discard and rebuild the unchanged SKILL.md snapshot.
  invalidateCoreAgentSkills();
}

export type Result<T = Record<string, unknown>> = ({ ok: true } & T) | { ok: false; error: string };

function _pathIsWithin(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === ''
    || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`));
}

function _resolveContainedSkillRoot(
  source: SkillSourceInput,
  skillId: string,
): { ok: true; skillDir: string; realSkillDir: string } | { ok: false; invalid: boolean } {
  const base = path.resolve(skillBaseDir(source));
  const skillDir = path.resolve(base, skillId);
  if (!_pathIsWithin(base, skillDir)) return { ok: false, invalid: true };
  try {
    if (!fs.statSync(skillDir).isDirectory()) return { ok: false, invalid: false };
    const realBase = fs.realpathSync(base);
    const realSkillDir = fs.realpathSync(skillDir);
    if (!_pathIsWithin(realBase, realSkillDir)) return { ok: false, invalid: true };
    return { ok: true, skillDir, realSkillDir };
  } catch {
    return { ok: false, invalid: false };
  }
}

export async function readSkillFile(
  source: SkillSourceInput, skillId: string, filepath = 'SKILL.md',
): Promise<Result<{ content: string; ext: string; path: string }>> {
  const root = _resolveContainedSkillRoot(source, skillId);
  if ('invalid' in root) {
    return { ok: false, error: root.invalid ? 'invalid path' : 'file not found' };
  }
  const target = path.resolve(root.skillDir, filepath);
  if (!_pathIsWithin(root.skillDir, target)) {
    return { ok: false, error: 'invalid path' };
  }
  try {
    if (!fs.statSync(target).isFile()) return { ok: false, error: 'file not found' };
    const realTarget = fs.realpathSync(target);
    if (!_pathIsWithin(root.realSkillDir, realTarget)) {
      return { ok: false, error: 'invalid path' };
    }
    const content = fs.readFileSync(target, 'utf8');
    const ext = path.extname(target).toLowerCase().replace(/^\./, '');
    return { ok: true, content, ext, path: filepath };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { ok: false, error: 'file not found' };
    }
    return { ok: false, error: (err as Error).message };
  }
}

export async function listSkillTree(
  source: SkillSourceInput, skillId: string,
): Promise<Result<{ tree: SkillTreeNode[] }>> {
  const root = _resolveContainedSkillRoot(source, skillId);
  if ('invalid' in root) {
    return { ok: false, error: root.invalid ? 'invalid path' : 'skill not found' };
  }

  function walk(dir: string, rel = ''): SkillTreeNode[] {
    let items: fs.Dirent[];
    try {
      items = fs.readdirSync(dir, { withFileTypes: true })
        .sort((a, b) => {
          if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
          return a.name.toLowerCase().localeCompare(b.name.toLowerCase());
        });
    } catch { return []; }

    const out: SkillTreeNode[] = [];
    for (const e of items) {
      if (SKILL_TREE_IGNORE.has(e.name) || e.name.startsWith('.')) continue;
      if (_isGeneratedSkillSidecarName(e.name)) continue;
      const relPath = rel ? `${rel}/${e.name}` : e.name;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        out.push({ name: e.name, path: relPath, type: 'dir', children: walk(full, relPath) });
      } else if (e.isFile()) {
        out.push({
          name: e.name,
          path: relPath,
          type: 'file',
          ext: path.extname(e.name).toLowerCase().replace(/^\./, ''),
        });
      }
    }
    return out;
  }

  return { ok: true, tree: walk(root.skillDir) };
}

// ═══════════════════════════════════════════════════════════════════════
// 4. Custom skill CRUD
// ═══════════════════════════════════════════════════════════════════════

export function validateSkillName(name: string): string {
  if (!name) return t('skills.errors.name_required');
  if (nameDisplayWidth(name) > NAME_DISPLAY_MAX_UNITS) return t('skills.errors.name_too_long');
  if (!SKILL_NAME_RE.test(name)) {
    return t('skills.errors.name_invalid');
  }
  return '';
}

// Skill-id shape check used by IPC handlers. Accepts EITHER a user-typed skill name
// (SKILL_NAME_RE — letter-led, no spaces) for custom skills, OR a 12-hex
// server-assigned id for marketplace-installed skills (which can begin with a digit).
// Without the hex branch, dev uploading a platform-installed skill whose id starts with a
// digit (e.g. `9720e1e263fd` Word/DOCX) bounced as "invalid skill id" — root cause of the
// "skill upload error" event seen in main log.
const SKILL_HEX_ID_RE = /^[a-f0-9]{12}$/;
export function isValidSkillId(id: unknown): boolean {
  if (typeof id !== 'string' || !id) return false;
  return SKILL_HEX_ID_RE.test(id) || SKILL_NAME_RE.test(id);
}

function customSkillDir(skillId: string, userId = getActiveUserId()): string {
  return path.join(userSkillsDir(userId), skillId);
}

export function skillMdContent(
  name: string,
  description: string | { zh?: string; en?: string },
  body = '',
  category = '',
  status = '',
): string {
  const cleanName = (name || '').replace(/\n/g, ' ').replace(/"/g, '\\"');
  const sanitize = (s: string) => _normalizeDisplayDescription(s).replace(/\n/g, ' ').replace(/"/g, '\\"');
  // SKILL.md stays host-generic: only `name` + a single dispatch
  // `description`. Orkas-only metadata (category / localized descriptions /
  // routing hints) lives in _meta.json next to the file.
  let desc = '';
  if (typeof description === 'string') {
    desc = description;
  } else if (description && typeof description === 'object') {
    const lang = descriptionLang(getLanguage());
    desc = lang === 'zh'
      ? (description.zh || description.en || '')
      : (description.en || description.zh || '');
  }
  const cleanDesc = sanitize(desc);
  const trimmedBody = body.replace(/^\n+/, '');
  void category;
  void status;
  return `---\nname: "${cleanName}"\ndescription: "${cleanDesc}"\n---\n\n${trimmedBody}`;
}

function platformSkillMdContent(
  name: string,
  descriptionZh: string,
  descriptionEn: string,
  body = '',
  existingMeta: SkillFrontmatter = {},
): string {
  const cleanName = (name || '').replace(/\n/g, ' ').replace(/"/g, '\\"');
  const sanitize = (value: string) => _normalizeDisplayDescription(value)
    .replace(/\n/g, ' ')
    .replace(/"/g, '\\"');
  const trimmedBody = body.replace(/^\n+/, '');
  const reserved = new Set(['name', 'description', 'description_zh', 'description_en']);
  const preservedScalars = Object.entries(existingMeta)
    .filter(([key, value]) => !reserved.has(key) && typeof value === 'string')
    .map(([key, value]) => `${key}: "${sanitize(value as string)}"`);
  const lines = [
    '---',
    `name: "${cleanName}"`,
    `description_zh: "${sanitize(descriptionZh)}"`,
    `description_en: "${sanitize(descriptionEn)}"`,
    ...preservedScalars,
    '---',
    '',
    trimmedBody,
  ];
  return lines.join('\n');
}

export function splitSkillMd(text: string): { meta: SkillFrontmatter; body: string } {
  if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
  if (!text.startsWith('---')) return { meta: {}, body: text };
  const end = frontmatterCloseIndex(text);
  if (end === -1) return { meta: {}, body: text };
  return {
    meta: parseSkillFrontmatter(text),
    body: text.slice(end + 3).replace(/^\n+/, ''),
  };
}

function ensureSkillMdCategoryForWrite(content: string): string {
  if (!content.startsWith('---')) return content;
  const end = frontmatterCloseIndex(content);
  if (end === -1) return content;
  const meta = parseSkillFrontmatter(content);
  const current = String(meta.category || '').trim();
  const repaired = current
    ? normalizeMarketplaceCategoryCode(current)
    : DEFAULT_MARKETPLACE_CATEGORY_CODE;
  if (current && repaired === current) {
    return content;
  }
  const line = `category: "${repaired}"`;
  let fm = content.slice(3, end);
  if (CATEGORY_LINE_RE.test(fm)) {
    fm = fm.replace(CATEGORY_LINE_RE, (m, prefix) => `${prefix}${line}`);
  } else {
    fm = `${fm}${fm.endsWith('\n') ? '' : '\n'}${line}\n`;
  }
  return `---${fm}${content.slice(end)}`;
}

function normalizeSkillMdForWrite(content: string, fallbackName = ''): string {
  if (!content.startsWith('---')) return content;
  const { meta, body } = splitSkillMd(content);
  const name = String(meta.name || fallbackName || '').trim();
  const descPair = migrateDescriptionPair(meta as any);
  return skillMdContent(name, { zh: descPair.description_zh, en: descPair.description_en }, body);
}

function normalizePlatformSkillMdForWrite(content: string, fallbackName = ''): string {
  if (!content.startsWith('---')) return content;
  const { meta, body } = splitSkillMd(content);
  const name = String(meta.name || fallbackName || '').trim();
  const descriptionZh = _normalizeDisplayDescription(meta.description_zh || '');
  const descriptionEn = _normalizeDisplayDescription(meta.description_en || '');
  if (descriptionZh && descriptionEn) {
    return platformSkillMdContent(name, descriptionZh, descriptionEn, body, meta);
  }
  // Historical installed packages may still carry only one portable
  // description. Keep those readable instead of fabricating a translation;
  // repository-managed and newly published platform resources are gated to
  // the bilingual shape separately.
  return normalizeSkillMdForWrite(content, fallbackName);
}

function _getCustomSkillForUser(skillId: string, userId: string): CustomSkill | null {
  const d = customSkillDir(skillId, userId);
  if (!fs.existsSync(d) || !fs.statSync(d).isDirectory()) return null;
  if (!hasSkillMd(d)) return null;
  const md = skillMdFile(d);
  let name = skillId;
  let descPair = { description_zh: '', description_en: '' };
  let category = '';
  let status = '';
  if (fs.existsSync(md)) {
    try {
      const { meta } = splitSkillMd(fs.readFileSync(md, 'utf8'));
      const sidecar = readSkillOrkasMetaSync(d);
      name = sidecar.imported_name === meta.name ? skillId : meta.name || skillId;
      descPair = _resolveSkillDescriptions(meta, sidecar);
      category = _resolveSkillCategory(meta, sidecar);
      status = _resolveSkillStatus(meta, sidecar);
    } catch { /* ignore */ }
  }
  return {
    id: skillId, name, ...descPair, category,
    status, source: 'custom', dir: d,
  };
}

export async function getCustomSkill(skillId: string): Promise<CustomSkill | null> {
  return _getCustomSkillForUser(skillId, getActiveUserId());
}

export async function listCustomSkillFiles(skillId: string): Promise<SkillFileInfo[]> {
  return _listSkillFilesAt(customSkillDir(skillId));
}

/** Internal: walk a skill directory (custom or built-in) and return its file
 *  manifest. Same ignore-set as the dir-tree walker. */
async function _listSkillFilesAt(skillDir: string): Promise<SkillFileInfo[]> {
  const d = path.resolve(skillDir);
  if (!fs.existsSync(d) || !fs.statSync(d).isDirectory()) return [];
  const out: SkillFileInfo[] = [];

  function walk(dir: string, relBase = ''): void {
    for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const rel = relBase ? `${relBase}/${e.name}` : e.name;
      const parts = rel.split('/');
      if (parts.some((p) => p.startsWith('.') || SKILL_TREE_IGNORE.has(p))) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full, rel);
      else if (e.isFile()) {
        let size = 0;
        try { size = fs.statSync(full).size; } catch { /* ignore */ }
        out.push({ path: rel, bytes: size });
      }
    }
  }
  walk(d);
  return out;
}

export async function createCustomSkill(
  name: string, description: string, category = '',
): Promise<CustomSkill | null> {
  const uid = getActiveUserId();
  const reports = await validateWithOperatorPolicy(uid, { kind: 'files', files: [
    { relpath: 'SKILL.md', content: skillMdContent(name, description, '', category, 'approved') },
    { relpath: '_meta.json', content: JSON.stringify(mergeSkillOrkasMeta({}, { category, status: 'approved' }), null, 2) },
  ] });
  if (uid !== getActiveUserId() || reports.some(hasBlockingOperatorPolicy)) throw new Error(t('quality.operator.incomplete'));
  return _createCustomSkillSync(name, description, category);
}

// Keep allocation and the commander's validated file writes in one synchronous
// commit section; an account switch or Stop cannot interleave with a seed.
function _createCustomSkillSync(
  name: string, description: string, category = '',
): CustomSkill | null {
  const err = validateSkillName(name);
  if (err) throw new Error(err);
  const d = customSkillDir(name);
  if (fs.existsSync(d)) throw new Error(t('skills.errors.skill_exists', { name }));
  // Custom skills would silently shadow a same-named builtin in the
  // skill-registry first-wins resolution. Reject the create so the user
  // renames up front.
  if (fs.existsSync(path.join(userMarketplaceSkillsDir(getActiveUserId()), name))) {
    throw new Error(t('skills.errors.builtin_conflict', { name }));
  }
  fs.mkdirSync(d, { recursive: true });
  const skillMdPath = path.join(d, 'SKILL.md');
  writeTextAtomicSync(skillMdPath, skillMdContent(name, description, '', category, 'approved'));
  const metaPatch: SkillOrkasMeta = {
    ...(category && String(category).trim() ? { category } : {}),
    status: 'approved',
  };
  if (_hasSkillSidecarPatch(metaPatch)) writeSkillOrkasMetaSync(d, metaPatch);
  // Force-stamp mtime to "now" so the sync engine's tombstone resurrection
  // guard (`engine.ts` step 3 — `df.mtime_ms > tombMs`) treats this file as
  // unambiguously fresh. Without this, atomic rename can leave the final
  // mtime pinned to the .tmp creation moment (slightly older than the
  // current Date.now()), and if a recent in-UI delete left a tombstone with
  // deleted_at_ms close to now, the guard fails — the next sync pass
  // re-deletes the file. Documented occurrence: skill recreated right after
  // its delete-tombstone propagated to server (`evidence-deep-research`,
  // 2026-05-22 17:14 sync pass deleted_local=4).
  try { fs.utimesSync(skillMdPath, new Date(), new Date()); } catch { /* best effort */ }
  log.info(`created name=${name} category=${category || '(none)'}`);
  _invalidateSkillListCache();
  invalidateCoreAgentSkills().catch(() => { /* runner may not be loaded yet */ });
  return _getCustomSkillForUser(name, getActiveUserId());
}

export async function updateCustomSkill(
  skillId: string,
  updates: {
    name?: string;
    description?: string;
    description_zh?: string;
    description_en?: string;
    category?: string;
  },
  options: { skipRename?: boolean; isCancelled?: () => boolean } = {},
): Promise<CustomSkill | null> {
  const userId = getActiveUserId();
  let d = customSkillDir(skillId, userId);
  if (!fs.existsSync(d) || !fs.statSync(d).isDirectory()) return null;
  let md = path.join(d, 'SKILL.md');
  let meta: SkillFrontmatter = {}; let body = '';
  if (fs.existsSync(md)) {
    try { ({ meta, body } = splitSkillMd(fs.readFileSync(md, 'utf8'))); }
    catch { /* ignore */ }
  }
  const sidecar = readSkillOrkasMetaSync(d);
  if (sidecar.imported_name && Object.keys(updates).every(key => key === 'category')) {
    const proposed = mergeSkillOrkasMeta(sidecar, updates);
    const reports = await validateWithOperatorPolicy(userId, { kind: 'files', files: [
      { relpath: '_meta.json', content: JSON.stringify(proposed, null, 2) },
    ] });
    if (userId !== getActiveUserId() || options.isCancelled?.() || reports.some(hasBlockingOperatorPolicy)
      || JSON.stringify(readSkillOrkasMetaSync(d)) !== JSON.stringify(sidecar)) {
      throw new Error(t('quality.operator.incomplete'));
    }
    writeJsonSync(skillMetaFile(d), proposed);
    _invalidateSkillListCache({ userId });
    invalidateCoreAgentSkills().catch(() => {});
    return _getCustomSkillForUser(skillId, userId);
  }
  const newName = Object.prototype.hasOwnProperty.call(updates, 'name') ? (updates.name as string)
    : (sidecar.imported_name === meta.name ? skillId : meta.name || skillId);
  // Resolve descriptions: explicit localized updates win; a single
  // `description` update belongs to the current UI language; otherwise carry
  // over the persisted pair (re-parsed from frontmatter).
  const persisted = migrateDescriptionPair(meta as any);
  const explicitZh = Object.prototype.hasOwnProperty.call(updates, 'description_zh');
  const explicitEn = Object.prototype.hasOwnProperty.call(updates, 'description_en');
  const explicitLegacy = Object.prototype.hasOwnProperty.call(updates, 'description');
  let newZh = explicitZh ? String(updates.description_zh || '') : persisted.description_zh;
  let newEn = explicitEn ? String(updates.description_en || '') : persisted.description_en;
  if (explicitLegacy) {
    const legacy = String(updates.description || '').trim();
    const lang = descriptionLang(getLanguage());
    if (legacy && lang === 'zh' && !explicitZh) newZh = legacy;
    if (legacy && lang !== 'zh' && !explicitEn) newEn = legacy;
  }
  // category: explicit update wins, otherwise carry over persisted value.
  const newCategory = Object.prototype.hasOwnProperty.call(updates, 'category')
    ? String(updates.category || '')
    : _resolveSkillCategory(meta, readSkillOrkasMetaSync(d));

  const proposedSidecar = _stripSkillSidecarDescriptions(mergeSkillOrkasMeta(sidecar, {
    category: newCategory,
    status: String(meta.status || meta.state || sidecar.status || 'approved'),
  }));
  delete proposedSidecar._import;
  const policyReports = await validateWithOperatorPolicy(userId, { kind: 'files', files: [
    { relpath: 'SKILL.md', content: skillMdContent(newName, { zh: newZh, en: newEn }, body) },
    { relpath: '_meta.json', content: JSON.stringify(proposedSidecar, null, 2) },
  ] });
  if (userId !== getActiveUserId() || options.isCancelled?.() || policyReports.some(hasBlockingOperatorPolicy)) throw new Error(t('quality.operator.incomplete'));
  let currentId = skillId;
  // `skipRename` is the in-progress-edit hook used by the skill detail name
  // editor: while the user is typing, write the new `name:` into SKILL.md
  // frontmatter but DO NOT rename the directory yet. The Done click fires a
  // second update with `skipRename: false` to commit the rename. Same write
  // path takes care of both passes — no separate IPC. Auto-heal on next
  // listSkills (`_renameSkillByFrontmatterIfNeeded`) is the safety net for
  // the edge case where the user crashes mid-edit before clicking Done.
  if (newName !== skillId && !options.skipRename) {
    const err = validateSkillName(newName);
    if (err) throw Object.assign(new Error(err), { code: 'invalid_skill_name' });
    const target = customSkillDir(newName, userId);
    if (fs.existsSync(target)) throw Object.assign(new Error(t('skills.errors.skill_exists', { name: newName })), { code: 'skill_exists' });
    if (fs.existsSync(path.join(userMarketplaceSkillsDir(userId), newName))) {
      throw Object.assign(new Error(t('skills.errors.builtin_conflict', { name: newName })), { code: 'builtin_conflict' });
    }
    fs.renameSync(d, target);
    d = target;
    md = path.join(d, 'SKILL.md');

    // Rename each user's per-skill edit chat dir and reset its session.
    // The chat.json session_id is bumped to the new id so future turns open
    // a fresh jsonl; the old session jsonl + cache entry are dropped here
    // so the next "create skill named OLDID" doesn't inherit its memory.
    const oldChatDir = userSkillChatDir(userId, skillId);
    const newChatDir = userSkillChatDir(userId, newName);
    if (fs.existsSync(oldChatDir) && !fs.existsSync(newChatDir)) {
      try {
        fs.renameSync(oldChatDir, newChatDir);
        invalidateLineCount(path.join(oldChatDir, 'chat.jsonl'));
        invalidateLineCount(path.join(newChatDir, 'chat.jsonl'));
        const m = await loadSkillChatMeta(userId, newName);
        m.session_id = defaultSkillSessionId(newName);
        await saveSkillChatMeta(userId, newName, m);
      } catch (err) {
        log.warn(`rename user=${userId} ${oldChatDir} -> ${newChatDir} failed: ${(err as Error).message}`);
      }
    }
    const oldSid = defaultSkillSessionId(skillId);
    try { evictSession(oldSid); } catch { /* not in cache */ }
    const oldSessionJsonl = userSessionFile(userId, oldSid);
    try { fs.unlinkSync(oldSessionJsonl); }
    catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        log.warn(`session unlink user=${userId} skill=${skillId} (rename): ${(err as Error).message}`);
      }
    }
    log.info(`renamed ${skillId} -> ${newName}`);
    currentId = newName;
  }

  writeTextAtomicSync(md, skillMdContent(newName, { zh: newZh, en: newEn }, body));
  writeJsonSync(skillMetaFile(d), proposedSidecar);
  log.info(`updated name=${currentId} category=${newCategory || '(none)'}`);
  _invalidateSkillListCache({ userId });
  invalidateCoreAgentSkills().catch(() => { /* runner may not be loaded yet */ });
  return _getCustomSkillForUser(currentId, userId);
}

export async function deleteCustomSkill(skillId: string): Promise<boolean> {
  return deleteCustomSkillForUser(skillId, getActiveUserId());
}

function deleteCustomSkillForUser(skillId: string, userId: string): boolean {
  const d = customSkillDir(skillId, userId);
  if (!fs.existsSync(d) || !fs.statSync(d).isDirectory()) return false;
  try { fs.rmSync(d, { recursive: true, force: true }); }
  catch (err) { log.warn('Skill rmtree failed', { error: logErrorSummary(err, { closed: true }) }); return false; }

  // Drop this account's per-skill edit chat directory + the matching
  // core-agent session jsonl. Without the session purge, recreating a
  // skill with the same name would reload the deleted skill's transcript
  // and the LLM would appear to "remember" the previous attempt.
  const chatDir = userSkillChatDir(userId, skillId);
  if (fs.existsSync(chatDir)) {
    try { fs.rmSync(chatDir, { recursive: true, force: true }); }
    catch (err) { log.warn('Skill chat directory rm failed', { error: logErrorSummary(err, { closed: true }) }); }
    invalidateLineCount(path.join(chatDir, 'chat.jsonl'));
  }
  const sessionId = defaultSkillSessionId(skillId);
  if (getActiveUserId() === userId) {
    try { evictSession(sessionId); } catch { /* cache may not hold it */ }
  }
  const sessionJsonl = userSessionFile(userId, sessionId);
  try { fs.unlinkSync(sessionJsonl); }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      log.warn('Skill session unlink failed', { error: logErrorSummary(err, { closed: true }) });
    }
  }

  log.info('Deleted custom Skill');
  _invalidateSkillListCache({ userId });
  invalidateCoreAgentSkills().catch(() => { /* runner may not be loaded yet */ });
  return true;
}

// ── Import-from-URL / Import-from-Dir ─────────────────────────────────────

const IMPORT_FILTER_NAMES: ReadonlySet<string> = new Set([
  '.git', '.svn', '.hg', 'node_modules', '.DS_Store', 'Thumbs.db',
  '__pycache__', '.vscode', '.idea', '.pytest_cache',
  '.venv', 'venv', '.mypy_cache', '.ruff_cache', '.uv-cache',
  '.tox', '.nox', '.nyc_output', 'htmlcov',
  'dist', 'build', 'out', 'target', 'coverage',
  '.cache', '.parcel-cache', '.next', '.nuxt', '.turbo',
  '.npm', '.pnpm-store', '.yarn', '.vite', '.svelte-kit',
  'tmp', 'temp', '.tmp', 'logs', 'log',
  // Foreign skill-platform metadata (clawhub/etc. publish manifests with
  // ownerId/slug/version/publishedAt — irrelevant to this app and shows
  // up as "header noise" in the UI).
  // Orkas `_meta.json` is intentionally kept: source-backed imports should
  // restore an existing Orkas skill as faithfully as possible.
  // Marketplace sidecars: `_install.json` (version pin written by install / reconcile),
  // `_cache.json` (detail-page cache), and `_resource_manifest.json` (Resource dev-sync
  // ownership map). These are tooling internal — must never propagate when a user imports
  // a skill dir or when dev re-uploads a platform skill (see also marketplace_dev::SKIP_NAMES).
  '_install.json', '_cache.json', '_resource_manifest.json',
  // npm packaging artefacts — skill dirs are forbidden from carrying their
  // own node_modules or package.json (see core conventions); strip the
  // sidecars too so partial copies don't linger.
  'package.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock',
]);

const IMPORT_MAX_FILES = 200;
const IMPORT_MAX_BYTES = 10 * 1024 * 1024; // 10 MiB

/** Paths that must never be selected as the source of a folder import.
 *  Check the *realpath* of the chosen dir against this list so symlinks
 *  can't dodge the guard. */
interface ImportPathPolicyOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  sourceRoot?: string;
  workspaceRoot?: string;
  homeDir?: string;
  tempDir?: string;
}

function _realPathForImportPolicy(value: string): string {
  try { return fs.realpathSync.native(value); }
  catch { return value; }
}

function _pathPolicyContains(candidate: string, root: string, platform: NodeJS.Platform): boolean {
  if (!candidate || !root) return false;
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const normalize = (value: string) => {
    const normalized = pathApi.resolve(value);
    return platform === 'win32' ? normalized.toLowerCase() : normalized;
  };
  const dir = normalize(candidate);
  const base = normalize(root);
  const relative = pathApi.relative(base, dir);
  return relative === ''
    || (relative !== '..' && !relative.startsWith(`..${pathApi.sep}`) && !pathApi.isAbsolute(relative));
}

export function _isBlacklistedImportSourceForTest(
  realDir: string,
  options: ImportPathPolicyOptions = {},
): { blocked: true; reason: string } | { blocked: false } {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const sourceRoot = _realPathForImportPolicy(options.sourceRoot ?? SRC_ROOT);
  const workspaceRoot = _realPathForImportPolicy(options.workspaceRoot ?? WS_ROOT);
  const home = _realPathForImportPolicy(options.homeDir ?? os.homedir());
  const configuredTempDir = options.tempDir ?? os.tmpdir();
  const tempDir = _realPathForImportPolicy(configuredTempDir);
  const contains = (root: string): boolean => _pathPolicyContains(realDir, root, platform);

  // Orkas's own trees — pulling these in would recursion-bomb and/or leak
  // the source/data.
  for (const root of [sourceRoot, workspaceRoot]) {
    if (root && contains(root)) {
      return { blocked: true, reason: t('skills.import_block.self_dir') };
    }
  }

  // Home-dir root exactly — would trigger the import byte cap only after
  // hoovering plenty of sensitive files.
  if (home && contains(home) && _pathPolicyContains(home, realDir, platform)) {
    return { blocked: true, reason: t('skills.import_block.home_root') };
  }

  // Platform blacklists (absolute or prefix match).
  const mac = ['/System', '/private', '/etc', '/var', '/usr'];
  // macOS resolves its per-user temporary directory beneath
  // /private/var/folders. ZIP extraction and ordinary user-selected files in
  // that exact temp tree are safe import sources; the rest of /private and
  // /var remain blocked.
  const macExcept = ['/usr/local', '/private/tmp', tempDir];
  const systemRoot = env.SystemRoot || env.WINDIR || 'C:\\Windows';
  const systemDriveRoot = path.win32.parse(systemRoot).root || 'C:\\';
  const win = [
    systemRoot,
    env.ProgramFiles || path.win32.join(systemDriveRoot, 'Program Files'),
    env['ProgramFiles(x86)'] || path.win32.join(systemDriveRoot, 'Program Files (x86)'),
    env.ProgramW6432 || '',
  ].filter((value, index, all): value is string => !!value && all.indexOf(value) === index);

  const hitsPrefix = (roots: string[]): boolean => roots.some(contains);

  if (platform === 'darwin' || platform === 'linux') {
    if (hitsPrefix(mac) && !hitsPrefix(macExcept)) {
      return { blocked: true, reason: t('skills.import_block.system_dir') };
    }
  }
  if (platform === 'win32') {
    if (hitsPrefix(win)) return { blocked: true, reason: t('skills.import_block.system_dir') };
  }

  // User-sensitive subdirs (SSH / GPG / AWS creds).
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const sensitive = [
    pathApi.join(home, '.ssh'),
    pathApi.join(home, '.gnupg'),
    pathApi.join(home, '.aws'),
  ];
  if (hitsPrefix(sensitive)) return { blocked: true, reason: t('skills.import_block.credentials_dir') };

  return { blocked: false };
}

function _isBlacklistedImportSource(realDir: string): { blocked: true; reason: string } | { blocked: false } {
  return _isBlacklistedImportSourceForTest(realDir);
}

function _walkImportSource(root: string): {
  files: { src: string; rel: string; size: number }[];
  fileCount: number;
  totalBytes: number;
} {
  const files: { src: string; rel: string; size: number }[] = [];
  let fileCount = 0;
  let totalBytes = 0;

  function walk(dir: string, relBase: string): void {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const e of entries) {
      if (IMPORT_FILTER_NAMES.has(e.name)) continue;
      if (_isGeneratedSkillSidecarName(e.name)) continue;
      const rel = relBase ? `${relBase}/${e.name}` : e.name;
      const full = path.join(dir, e.name);
      if (e.isSymbolicLink()) continue; // skip symlinks defensively
      if (e.isDirectory()) {
        walk(full, rel);
      } else if (e.isFile()) {
        let size = 0;
        try { size = fs.statSync(full).size; } catch { /* ignore */ }
        fileCount += 1;
        totalBytes += size;
        // Count the whole import accurately, but keep the copy manifest bounded.
        // Once fileCount exceeds the cap, createFromDir rejects before copying.
        if (fileCount <= IMPORT_MAX_FILES) {
          files.push({ src: full, rel, size });
        }
      }
    }
  }
  walk(root, '');
  return { files, fileCount, totalBytes };
}

// Closed, content-free directory import diagnostics. Preserve the localized error
// and all import decisions; only the desktop result carries this locating code.
type DirectoryImportFailureCode =
  | 'name_invalid' | 'import_path_not_absolute' | 'import_source_unavailable'
  | 'import_source_inaccessible' | 'import_path_not_dir' | 'import_source_refused'
  | 'import_empty' | 'import_too_many_files' | 'import_too_large' | 'import_no_skill_md'
  | 'import_name_conflict' | 'import_source_validation' | 'import_stage_prepare_failed'
  | 'import_copy_failed' | 'import_metadata_failed' | 'quality_validation'
  | 'import_activation_failed' | 'import_create_failed';

export interface ImportResult {
  ok: boolean;
  code?: DirectoryImportFailureCode;
  skill?: CustomSkill;
  skills?: CustomSkill[];
  seedModelText?: string;
  importMetadataId?: string;
  // Deprecated compatibility alias. Import flows should treat this as model
  // text, not as visible UI copy.
  seedMessage?: string | false;
  report?: QualityReport;
  forceable?: false;
  skillId?: string;
  failures?: ImportFailure[];
  error?: string;
}

export interface ImportFailure {
  sourceName: string;
  skillId?: string;
  error: string;
  report?: QualityReport;
  package_failure?: PackageFailure;
}

function _defaultSkillNameFromUrl(url: string): string {
  try {
    const u = new URL(url);
    const last = u.pathname.split('/').filter(Boolean).pop() || 'imported-skill';
    const base = last.replace(/\.(md|txt|json|zip|tar|gz)$/i, '');
    const safe = base.replace(/[^A-Za-z0-9_-]/g, '-').replace(/^-+|-+$/g, '');
    return safe && SKILL_NAME_RE.test(safe) ? safe : `imported-${Date.now().toString(36)}`;
  } catch {
    return `imported-${Date.now().toString(36)}`;
  }
}

function _defaultSkillNameFromDir(dir: string): string {
  const base = path.basename(dir);
  const safe = base.replace(/[^A-Za-z0-9_-]/g, '-').replace(/^-+|-+$/g, '');
  return safe && SKILL_NAME_RE.test(safe) ? safe : `imported-${Date.now().toString(36)}`;
}

function _isGitHubHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === 'github.com' || host === 'www.github.com';
}

function _urlImportSourceType(rawUrl: string): 'raw_skill' | 'archive' | 'github_repo' | 'web' {
  let u: URL;
  try { u = new URL(rawUrl); }
  catch { return 'web'; }
  const pathname = u.pathname || '';
  const last = pathname.split('/').filter(Boolean).pop() || '';
  if (last.toUpperCase() === 'SKILL.MD') return 'raw_skill';
  if (/\.zip(?:$|[?#])/i.test(pathname)) return 'archive';
  if (_isGitHubHost(u.hostname) && pathname.split('/').filter(Boolean).length >= 2) return 'github_repo';
  return 'web';
}

function _skillNameFromSourceSkillMd(skillMdPath: string, fallbackDir: string): string {
  try {
    const meta = parseSkillFrontmatter(fs.readFileSync(skillMdPath, 'utf8'));
    const declared = String(meta.name || '').trim();
    if (declared && SKILL_NAME_RE.test(declared)) return declared;
  } catch { /* fall back below */ }
  return _defaultSkillNameFromDir(fallbackDir);
}

function _dedupeImportName(baseName: string, reserved: Set<string>): string {
  let name = baseName;
  let i = 2;
  while (
    reserved.has(name)
    || fs.existsSync(customSkillDir(name))
    || fs.existsSync(path.join(userMarketplaceSkillsDir(getActiveUserId()), name))
  ) {
    const suffix = `-${i}`;
    const stem = baseName.slice(0, Math.max(1, NAME_DISPLAY_MAX_UNITS - suffix.length));
    name = `${stem}${suffix}`;
    i += 1;
  }
  reserved.add(name);
  return name;
}

function _findSourceSkillRoots(
  realSrc: string,
  files: { src: string; rel: string; size: number }[],
): string[] {
  const roots = files
    .filter((f) => path.basename(f.rel).toUpperCase() === 'SKILL.MD')
    .map((f) => path.dirname(f.src))
    .sort((a, b) => {
      const ar = path.relative(realSrc, a);
      const br = path.relative(realSrc, b);
      const ad = ar ? ar.split(path.sep).length : 0;
      const bd = br ? br.split(path.sep).length : 0;
      return ad - bd || ar.localeCompare(br);
    });
  const unique = [...new Set(roots)];
  return unique.filter((root) => !_isEmptyWrapperSourceSkillRoot(root, unique));
}

function _isEmptyWrapperSourceSkillRoot(root: string, allRoots: string[]): boolean {
  const resolvedRoot = path.resolve(root);
  const hasNestedSkillRoots = allRoots.some((other) => {
    const resolvedOther = path.resolve(other);
    return resolvedOther !== resolvedRoot && resolvedOther.startsWith(resolvedRoot + path.sep);
  });
  if (!hasNestedSkillRoots) return false;
  try {
    const body = splitSkillMd(fs.readFileSync(path.join(root, 'SKILL.md'), 'utf8')).body.trim();
    return body.length === 0;
  } catch {
    return false;
  }
}

function _filesForSourceSkillRoot(
  root: string,
  files: { src: string; rel: string; size: number }[],
  allRoots: string[],
): { src: string; rel: string; size: number }[] {
  const resolvedRoot = path.resolve(root);
  const nestedRoots = allRoots
    .map((r) => path.resolve(r))
    .filter((r) => r !== resolvedRoot && r.startsWith(resolvedRoot + path.sep));
  return files
    .filter((f) => {
      const resolved = path.resolve(f.src);
      if (resolved !== resolvedRoot && !resolved.startsWith(resolvedRoot + path.sep)) return false;
      for (const nested of nestedRoots) {
        if (resolved === nested || resolved.startsWith(nested + path.sep)) return false;
      }
      return true;
    })
    .map((f) => ({ ...f, rel: path.relative(resolvedRoot, f.src).split(path.sep).join('/') }))
    .filter((f) => f.rel && !f.rel.startsWith('..') && f.rel !== '.');
}

function _checkImportPaths(entries: Iterable<{ rel: string; file: boolean }>): boolean {
  const seen = new Map<string, { name: string; file: boolean }>();
  for (const { rel, file } of entries) {
    const parts = rel.split('/');
    let name = '';
    for (const [index, part] of parts.entries()) {
      if (!part || part === '.' || part === '..' || /[\\:*?"<>|\u0000-\u001f]/.test(part)
        || /[. ]$/.test(part) || /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part)) return false;
      name += (name ? '/' : '') + part;
      const isFile = file && index === parts.length - 1;
      const key = name.normalize('NFC').toLowerCase();
      const previous = seen.get(key);
      if (previous && (previous.name !== name || previous.file || isFile)) return false;
      if (!previous) seen.set(key, { name, file: isFile });
    }
  }
  return true;
}

function _copyImportedSkillFilesPreservingSource(skillDir: string, files: { src: string; rel: string; size: number }[]): void {
  for (const { src, rel, size } of files) {
    const dst = path.join(skillDir, rel);
    const stat = fs.lstatSync(src);
    if (!stat.isFile() || stat.size !== size || fs.realpathSync.native(src) !== src) {
      throw new Error('Skill source changed before copying');
    }
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst, fs.constants.COPYFILE_EXCL);
  }
}

function _copyImportedDraftFiles(skillDir: string, files: { src: string; rel: string; size: number }[], fallbackName = path.basename(skillDir)): void {
  for (const { src, rel } of files) {
    if (path.basename(rel).toLowerCase() === '_meta.json') continue;
    const dst = path.join(skillDir, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    if (rel.toUpperCase() === 'SKILL.MD') {
      const raw = fs.readFileSync(src, 'utf8');
      writeTextAtomicSync(dst, normalizeSkillMdForWrite(raw, fallbackName));
    } else {
      fs.copyFileSync(src, dst);
    }
  }
}

function _dropSourceMetaFiles(files: { src: string; rel: string; size: number }[]): { src: string; rel: string; size: number }[] {
  return files.filter((f) => path.basename(f.rel).toLowerCase() !== '_meta.json');
}

function _readSourceSkillSidecar(root: string): SkillOrkasMeta {
  const file = skillMetaFile(root);
  try {
    const stat = fs.lstatSync(file);
    if (stat.isFile() && stat.size <= 64 * 1024 && fs.realpathSync.native(file) === file) {
      return readSkillOrkasMetaSync(root);
    }
  } catch { /* optional legacy metadata */ }
  return {};
}

function _sourceSkillImportDescription(sourceSkillMd: string, fallback: string): string {
  try {
    const meta = parseSkillFrontmatter(fs.readFileSync(sourceSkillMd, 'utf8'));
    const sidecar = _readSourceSkillSidecar(path.dirname(sourceSkillMd));
    const desc = _resolveSkillDescriptions(meta, sidecar);
    const lang = descriptionLang(getLanguage());
    return lang === 'zh'
      ? (desc.description_zh || desc.description_en || fallback)
      : (desc.description_en || desc.description_zh || fallback);
  } catch {
    return fallback;
  }
}

function _sourceSkillInstallMeta(sourceRoot: string, meta: SkillFrontmatter): SkillOrkasMeta {
  const sourceMeta = _readSourceSkillSidecar(sourceRoot);
  const category = normalizeMarketplaceCategoryCode(
    typeof meta.category === 'string' ? meta.category : (
      typeof sourceMeta.category === 'string' ? sourceMeta.category : ''
    ),
    DEFAULT_MARKETPLACE_CATEGORY_CODE,
  );
  const legacyDescriptions = _sidecarBilingualDescriptions(sourceMeta);
  return {
    category,
    status: 'approved',
    imported_name: String(meta.name || '').trim(),
    ...(!meta.description && !meta.description_zh && !meta.description_en && legacyDescriptions.description_en
      ? { descriptions: { zh: legacyDescriptions.description_zh, en: legacyDescriptions.description_en } }
      : {}),
  };
}

function _sourceSkillMetadataSeed(createdSkills: CustomSkill[]): string {
  const ids = createdSkills.map((skill) => skill.id).filter(Boolean).join(', ');
  return t('skills.import.seed_existing_meta', { skills: ids });
}

function _sourceSkillMetadataVersion(dir: string): string | undefined {
  try {
    const root = fs.lstatSync(dir, { bigint: true });
    const entry = fs.lstatSync(path.join(dir, 'SKILL.md'), { bigint: true });
    const sidecar = fs.lstatSync(skillMetaFile(dir), { bigint: true });
    if (!root.isDirectory() || !entry.isFile() || !sidecar.isFile()) return;
    return [root.dev, root.ino, root.birthtimeNs,
      entry.ino, entry.ctimeNs, entry.size, sidecar.ino, sidecar.ctimeNs, sidecar.size].join(':');
  } catch {
    return undefined;
  }
}

function _hasNonOverrideableAuthoringViolation(report: QualityReport): boolean {
  return hasBlockingOperatorPolicy(report) || report.violations.some((violation) => violation.rule === 'skill_script_requires_runner');
}

interface SkillInstallDraft {
  id: string;
  version: string;
}

async function _installSourceSkillRoots(
  name: string | null,
  files: { src: string; rel: string; size: number }[],
  sourceRoots: string[],
  totalBytes: number,
  opts: {
    continueOnError?: boolean;
    rejectExisting?: boolean;
    beforeCopy?: () => void;
    checkAttachment?: () => void;
    seedMetadataChat?: boolean;
    draft?: SkillInstallDraft;
    signal?: AbortSignal;
  } = {},
): Promise<ImportResult> {
  const uid = getActiveUserId();
  const parent = userSkillsDir(uid);
  // The sync scanner excludes .tmp trees within Skills.
  const stagingRoot = path.join(parent, '.tmp');
  const metadataTargets: Record<string, string> = Object.create(null);
  const reserved = new Set<string>();
  const createdSkills: CustomSkill[] = [];
  const failures: ImportFailure[] = [];
  let firstFailureCode: DirectoryImportFailureCode | undefined;

  for (const sourceRoot of sourceRoots) {
    const sourceName = path.basename(sourceRoot) || 'skill';
    const sourceSkillMd = path.join(sourceRoot, 'SKILL.md');
    const baseName = (sourceRoots.length === 1 ? name?.trim() : '') || _skillNameFromSourceSkillMd(sourceSkillMd, sourceRoot);
    const replacingDraft = opts.draft?.id === baseName;
    const marketplaceConflict = fs.existsSync(path.join(userMarketplaceSkillsDir(uid), baseName));
    const nameTaken = marketplaceConflict || reserved.has(baseName)
      || (!replacingDraft && fs.existsSync(customSkillDir(baseName, uid)));
    const effectiveName = opts.rejectExisting ? baseName : _dedupeImportName(baseName, reserved);
    const target = customSkillDir(effectiveName, uid);
    let failure: ImportFailure | undefined;
    let failureCode: DirectoryImportFailureCode = 'import_source_validation';
    let stage = '';
    let draftBackup = '';
    let activated = false;
    try {
      if (opts.rejectExisting && nameTaken) {
        failureCode = 'import_name_conflict';
        failure = { sourceName, skillId: baseName, error: t('skills.errors.skill_exists', { name: baseName }) };
      } else {
        if (validateSkillName(effectiveName) || !_checkImportPaths([{ rel: effectiveName, file: false }])) {
          throw new Error('Invalid Skill install id');
        }
        opts.beforeCopy?.();
        const rootFiles = _dropSourceMetaFiles(_filesForSourceSkillRoot(sourceRoot, files, sourceRoots));
        if (!rootFiles.some(file => file.rel === 'SKILL.md' && file.size <= 64 * 1024)
          || !_checkImportPaths(rootFiles.map(file => ({ rel: file.rel, file: true })))) {
          throw new Error('Skill entry exceeds limits or package paths are unsafe');
        }
        failureCode = 'import_stage_prepare_failed';
        fs.mkdirSync(stagingRoot, { recursive: true });
        if (!fs.lstatSync(stagingRoot).isDirectory()) throw new Error('Invalid Skill staging directory');
        stage = fs.mkdtempSync(path.join(stagingRoot, 'skill-import-'));
        failureCode = 'import_copy_failed';
        _copyImportedSkillFilesPreservingSource(stage, rootFiles);
        failureCode = 'import_metadata_failed';
        const entryFile = path.join(stage, 'SKILL.md');
        const entry = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(fs.readFileSync(entryFile));
        const frontmatter = parseSkillFrontmatter(entry);
        const meta = _sourceSkillInstallMeta(sourceRoot, frontmatter);
        writeJsonSync(skillMetaFile(stage), meta);
    failureCode = 'quality_validation';
        const [report] = await validateWithOperatorPolicy(uid, {
          kind: 'directory', dir: stage, options: { externalImport: true },
        });
        if (!/^\uFEFF?---[ \t]*\r?\n/.test(entry) || validateSkillName(meta.imported_name || '')) report.ok = false;
        if (!report.ok) {
          failure = { sourceName, skillId: effectiveName, error: t('skills.errors.validation_blocked'), report };
        } else {
          failureCode = 'import_activation_failed';
          if (getActiveUserId() !== uid || opts.signal?.aborted) throw new Error('Account changed or Skill install cancelled');
          // Keep the ordinary create path's freshness for sync tombstones.
          fs.utimesSync(entryFile, new Date(), new Date());
          if (replacingDraft) {
            if (_sourceSkillMetadataVersion(target) !== opts.draft!.version || !_isPristineImportDraftSkillSync(effectiveName)) {
              throw new Error('Skill draft changed before import');
            }
            draftBackup = stage + '.draft';
            fs.renameSync(target, draftBackup);
            fs.renameSync(stage, target);
          } else {
            // A transient Windows lock may clear after a delay. Recheck the
            // account, cancellation and destination before every rename attempt.
            await renameWithRetry(stage, target, () => {
              opts.checkAttachment?.();
              if (getActiveUserId() !== uid || opts.signal?.aborted) {
                throw new Error('Account changed or Skill install cancelled');
              }
              if (fs.existsSync(target) || fs.existsSync(path.join(userMarketplaceSkillsDir(uid), effectiveName))) {
                throw new Error('Skill install target changed');
              }
              return true;
            });
          }
          stage = '';
          activated = true;
          const fresh = _getCustomSkillForUser(effectiveName, uid)!;
          createdSkills.push(fresh);
          reserved.add(effectiveName);
          if (opts.seedMetadataChat) metadataTargets[effectiveName] = _sourceSkillMetadataVersion(target) || '';
          void persistQualityReport({ uid, kind: 'skill', id: effectiveName, report });
        }
      }
    } catch (error) {
      if (draftBackup && !fs.existsSync(target)) {
        try { fs.renameSync(draftBackup, target); }
        catch (restoreError) {
          log.warn('Could not restore Skill import draft', { error: logErrorSummary(restoreError) });
        }
      }
      failure = {
        sourceName, skillId: effectiveName, error: t('skills.errors.package_item_failed'),
        ...(opts.rejectExisting ? { package_failure: _packageFailure(error, failureCode) } : {}),
      };
      log.warn('Skill package install failed', { error: logErrorSummary(error) });
    } finally {
      try {
        if (stage) fs.rmSync(stage, { recursive: true, force: true });
        if (activated && draftBackup) fs.rmSync(draftBackup, { recursive: true, force: true });
        fs.rmdirSync(stagingRoot);
      } catch { /* another import or a recoverable staging artifact may exist */ }
    }
    if (failure) {
      failures.push(failure);
      firstFailureCode ??= failureCode;
      if (!opts.continueOnError) {
        // A sibling rename can yield while the account or an earlier installation changes.
        for (const created of createdSkills) {
          const version = metadataTargets[created.id];
          if (version && _sourceSkillMetadataVersion(customSkillDir(created.id, uid)) === version) {
            deleteCustomSkillForUser(created.id, uid);
          }
        }
        return { ok: false, error: failure.error, report: failure.report, forceable: false, skillId: failure.skillId, failures,
          ...(opts.seedMetadataChat ? { code: failureCode } : {}) };
      }
    }
  }

  if (createdSkills.length === 0) {
    return {
      ok: false,
      error: failures[0]?.error || t('skills.errors.create_failed'),
      ...(opts.seedMetadataChat ? { code: firstFailureCode ?? 'import_create_failed' } : {}),
      ...(failures.length ? { failures } : {}),
    };
  }

  _invalidateSkillListCache({ userId: uid });
  invalidateCoreAgentSkills().catch(() => { /* runner may not be loaded yet */ });
  const firstId = createdSkills[0].id;
  let importMetadataId: string | undefined;
  if (opts.seedMetadataChat && getActiveUserId() === uid && metadataTargets[firstId]) {
    try {
      const file = skillChatMetaPath(uid, firstId);
      const current = readJsonSync<SkillChatMeta>(file);
      const id = crypto.randomUUID();
      writeJsonSync(file, { ...current, import_metadata: { id, targets: metadataTargets } });
      importMetadataId = id;
    } catch (error) {
      log.warn('Could not save Skill import metadata operation', logErrorSummary(error));
    }
  }

  log.info('created-from-dir direct skill install', {
    skill_count: createdSkills.length,
    failure_count: failures.length,
    files: files.length,
    bytes: totalBytes,
    source_type: 'directory',
  });
  const seedModelText = _sourceSkillMetadataSeed(createdSkills);
  return {
    ok: true,
    skill: createdSkills[0],
    skills: createdSkills,
    seedModelText,
    seedMessage: opts.seedMetadataChat && !importMetadataId ? false : seedModelText,
    ...(importMetadataId ? { importMetadataId } : {}),
    ...(failures.length ? { failures } : {}),
  };
}

async function _createEditableDraftFromImportDir(
  name: string | null,
  description: string | null,
  realSrc: string,
  files: { src: string; rel: string; size: number }[],
  totalBytes: number,
  opts: { force?: boolean } = {},
): Promise<ImportResult> {
  const effectiveName = (name || '').trim() || _defaultSkillNameFromDir(realSrc);
  const effectiveDesc = (description || '').trim() || t('skills.import.default_desc_dir');
  const uid = getActiveUserId();
  const staged = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-policy-draft-'));
  let created: CustomSkill | null = null;
  try {
    writeTextAtomicSync(path.join(staged, 'SKILL.md'), skillMdContent(effectiveName, effectiveDesc, '', '', 'approved'));
    _copyImportedDraftFiles(staged, files, effectiveName);
    markSkillImportDraftSync(staged, 'dir');
    const [report] = await validateWithOperatorPolicy(uid, { kind: 'directory', dir: staged });
    void persistQualityReport({ uid, kind: 'skill', id: effectiveName, report });
    if (uid !== getActiveUserId() || (!report.ok && (opts.force !== true || _hasNonOverrideableAuthoringViolation(report)))) {
      return { ok: false, error: t('skills.errors.validation_blocked'), report, skillId: effectiveName };
    }
    created = _createCustomSkillSync(effectiveName, effectiveDesc);
    if (!created) return { ok: false, error: t('skills.errors.create_failed') };
    fs.cpSync(staged, customSkillDir(created.id), { recursive: true });
  } catch {
    if (created) await deleteCustomSkill(created.id);
    return { ok: false, error: t('skills.errors.create_failed') };
  } finally { fs.rmSync(staged, { recursive: true, force: true }); }
  _invalidateSkillListCache();
  invalidateCoreAgentSkills().catch(() => {});

  const fresh = await getCustomSkill(created.id) || created;
  log.info('created-from-dir import draft', {
    skill_id: fresh.id,
    files: files.length,
    bytes: totalBytes,
  });
  const seedModelText = t('skills.import.seed_dir');
  return {
    ok: true,
    skill: fresh,
    skills: [fresh],
    seedModelText,
    seedMessage: seedModelText,
  };
}

/** Create an editable URL-import draft. The actual URL inspection/import runs
 *  in the visible skill edit chat so the user sees progress and the model can
 *  decide whether to restore SKILL.md, split multiple skills, or use the
 *  external-package route. */
export async function createFromUrl(
  name: string | null,
  description: string | null,
  url: string,
): Promise<ImportResult> {
  const trimmedUrl = (url || '').trim();
  if (!/^https?:\/\//i.test(trimmedUrl)) {
    return { ok: false, error: t('skills.errors.url_scheme') };
  }
  const startedAt = Date.now();
  const sourceType = _urlImportSourceType(trimmedUrl);

  const effectiveName = (name || '').trim() || _defaultSkillNameFromUrl(trimmedUrl);
  const effectiveDesc = (description || '').trim() || t('skills.import.default_desc_url', { url: trimmedUrl });

  const created = await createCustomSkill(effectiveName, effectiveDesc);
  if (!created) {
    log.warn('url import placeholder create failed', {
      source_type: sourceType,
      duration_ms: Date.now() - startedAt,
    });
    return { ok: false, error: t('skills.errors.create_failed') };
  }
  const dir = customSkillDir(created.id);
  markSkillImportDraftSync(dir, 'url');
  let importMetadataId: string | undefined;
  if (_skillUrlSource(trimmedUrl) || sourceType === 'raw_skill' || sourceType === 'archive') {
    const version = _sourceSkillMetadataVersion(dir);
    if (version) {
      importMetadataId = crypto.randomUUID();
      writeJsonSync(skillChatMetaPath(getActiveUserId(), created.id), {
        url_import: { id: importMetadataId, url: trimmedUrl, version },
      } satisfies SkillChatMeta);
    }
  }

  log.info('url import seeded edit chat', {
    source_type: sourceType,
    skill_id: created.id,
    duration_ms: Date.now() - startedAt,
  });

  const seedModelText = t('skills.import.seed_url', { url: trimmedUrl });
  return {
    ok: true,
    skill: created,
    seedModelText,
    seedMessage: seedModelText,
    ...(importMetadataId ? { importMetadataId } : {}),
  };
}

interface ImportDraftActivity {
  chats: Set<Promise<void>>;
  revision: number;
  cleanup?: Promise<boolean>;
}

const importDraftActivity = new Map<string, ImportDraftActivity>();

function getImportDraftActivity(key: string): ImportDraftActivity {
  let activity = importDraftActivity.get(key);
  if (!activity) {
    activity = { chats: new Set(), revision: 0 };
    importDraftActivity.set(key, activity);
  }
  return activity;
}

/** Wait for both Skill edit-chat entry points, including abort settlement. */
function trackSkillEditChat(userId: string, skillId: string): () => void {
  const key = `${userId}\0${skillId}`;
  const activity = getImportDraftActivity(key);
  activity.revision += 1;
  let release!: () => void;
  const settled = new Promise<void>((resolve) => { release = resolve; });
  activity.chats.add(settled);
  return () => {
    release();
    activity.chats.delete(settled);
    if (!activity.chats.size && !activity.cleanup) importDraftActivity.delete(key);
  };
}

function readImportDraftIdentity(dir: string): { source: 'url' | 'dir'; createdAt: string } | undefined {
  const marker = readSkillOrkasMetaSync(dir)._import;
  if (!marker || typeof marker !== 'object') return;
  const { draft, source, created_at } = marker as Record<string, unknown>;
  if (draft === true && (source === 'url' || source === 'dir') && typeof created_at === 'string' && created_at) {
    return { source, createdAt: created_at };
  }
}

/** Move only a system-created, unedited import placeholder to the recycle bin. */
export async function discardImportDraftIfPristine(skillId: string, userId = getActiveUserId()): Promise<boolean> {
  if (userId !== getActiveUserId()) return false;
  const dir = customSkillDir(skillId, userId);
  const draft = readImportDraftIdentity(dir);
  if (!draft) return false;
  const key = `${userId}\0${skillId}`;
  const activity = getImportDraftActivity(key);
  if (activity.cleanup) return activity.cleanup;

  const isSameEmptyDraft = () => {
    if (userId !== getActiveUserId()) return false;
    const current = readImportDraftIdentity(dir);
    return current?.createdAt === draft.createdAt && current.source === draft.source
      && _isPristineImportDraftSkillSync(skillId);
  };

  activity.cleanup = (async () => {
    await Promise.all(activity.chats);
    if (activity.chats.size || !isSameEmptyDraft()) return false;
    const revision = activity.revision;
    const { createAppRecycleBatchForSkill, deleteRecycleBatch } = await import('./recycle_bin');
    const batch = await createAppRecycleBatchForSkill(userId, skillId);
    if (!batch?.items.length) return false;
    if (activity.revision !== revision || !isSameEmptyDraft()) {
      await deleteRecycleBatch(userId, batch.id);
      return false;
    }
    return deleteCustomSkill(skillId);
  })();

  try {
    return await activity.cleanup;
  } finally {
    activity.cleanup = undefined;
    if (!activity.chats.size) importDraftActivity.delete(key);
  }
}

function _isPristineImportDraftSkillSync(skillId: string): boolean {
  const dir = customSkillDir(skillId);
  try { if (!fs.statSync(dir).isDirectory()) return false; }
  catch { return false; }
  // Pristine = nothing but SKILL.md plus the generated Orkas sidecar on disk...
  let entries: string[];
  try { entries = fs.readdirSync(dir); }
  catch { return false; }
  if (entries.some((e) => {
    const upper = e.toUpperCase();
    return upper !== 'SKILL.MD' && upper !== '_META.JSON';
  })) return false;
  // ...and an empty body (createCustomSkill writes body '').
  let raw: string;
  try { raw = fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8'); }
  catch { return false; }
  if (splitSkillMd(raw).body.trim().length > 0) return false;
  return true;
}

function _isImportDraftForExternalSkillContainersSync(skillId: string): boolean {
  const dir = customSkillDir(skillId);
  try { if (!fs.statSync(dir).isDirectory()) return false; }
  catch { return false; }
  return isMarkedImportDraftDirSync(dir) || _isPristineImportDraftSkillSync(skillId);
}

/** Create skills from a local folder. Existing source SKILL.md roots are
 *  installed directly as one-or-more skills; folders without a SKILL.md become
 *  editable drafts that the visible inline skill chat can organize. */
export async function createFromDir(
  name: string | null,
  description: string | null,
  srcDir: string,
  opts: {
    force?: boolean;
    continueOnError?: boolean;
    rejectExisting?: boolean;
    requireSkillMd?: boolean;
  } = {},
): Promise<ImportResult> {
  const nameError = name?.trim() ? validateSkillName(name.trim()) : '';
  if (nameError) return { ok: false, code: 'name_invalid', error: nameError };
  if (!srcDir || !path.isAbsolute(srcDir)) {
    return { ok: false, code: 'import_path_not_absolute', error: t('skills.errors.path_not_absolute') };
  }
  let realSrc: string;
  try { realSrc = fs.realpathSync.native(srcDir); }
  catch { return { ok: false, code: 'import_source_unavailable', error: t('errors.dir_not_exists') }; }

  let st: fs.Stats;
  try { st = fs.statSync(realSrc); }
  catch { return { ok: false, code: 'import_source_inaccessible', error: t('skills.errors.dir_inaccessible') }; }
  if (!st.isDirectory()) return { ok: false, code: 'import_path_not_dir', error: t('skills.errors.path_not_dir') };

  const black = _isBlacklistedImportSource(realSrc);
  if (black.blocked) return { ok: false, code: 'import_source_refused', error: t('skills.errors.import_refused', { reason: black.reason || '' }) };

  // Stats walk first so we fail fast before any copy.
  const { files, fileCount, totalBytes } = _walkImportSource(realSrc);
  if (fileCount === 0) return { ok: false, code: 'import_empty', error: t('skills.errors.dir_empty') };
  if (fileCount > IMPORT_MAX_FILES) {
    return { ok: false, code: 'import_too_many_files', error: t('skills.errors.too_many_files', { count: fileCount, max: IMPORT_MAX_FILES }) };
  }
  if (totalBytes > IMPORT_MAX_BYTES) {
    return { ok: false, code: 'import_too_large', error: t('skills.errors.too_large', { mb: (totalBytes / 1024 / 1024).toFixed(1) }) };
  }

  const sourceRoots = _findSourceSkillRoots(realSrc, files);
  if (sourceRoots.length > 0) {
    return _installSourceSkillRoots(
      name, files, sourceRoots, totalBytes, {
        continueOnError: opts.continueOnError,
        rejectExisting: opts.rejectExisting,
        seedMetadataChat: true,
      },
    );
  }

  if (opts.requireSkillMd) {
    return { ok: false, code: 'import_no_skill_md', error: t('skills.errors.no_skill_md') };
  }

  return _createEditableDraftFromImportDir(
    name, description, realSrc, files, totalBytes, { force: opts.force },
  );
}

type PackageStage = 'source' | 'read' | 'inspect' | 'extract' | 'import' | 'discover' | DirectoryImportFailureCode;
type PackageFailure = { stage: PackageStage } & (
  | ArchiveFailure
  | { code: 'archive_too_large'; actual_bytes: number; limit_bytes: number }
  | { code: 'disk_full' | 'permission_denied' | 'read_only_filesystem' | 'file_not_found'
    | 'archive_unsafe' | 'skill_package_import_failed' }
);

/** Only host-owned categories and measurements may cross the tool boundary. */
function _packageFailure(error: unknown, stage: PackageStage): PackageFailure {
  if (error instanceof MarketplaceArchiveError) return { stage, ...error.facts };
  switch ((error as NodeJS.ErrnoException | null)?.code) {
    case 'ENOSPC': return { stage, code: 'disk_full' };
    case 'EACCES':
    case 'EPERM': return { stage, code: 'permission_denied' };
    case 'EROFS': return { stage, code: 'read_only_filesystem' };
    case 'ENOENT': return { stage, code: 'file_not_found' };
    default: return { stage, code: 'skill_package_import_failed' };
  }
}

function _archiveFailureMessage(failure: PackageFailure): string {
  switch (failure.code) {
    case 'archive_too_many_entries':
      return t('skills.errors.archive_entries', { count: failure.actual, max: failure.limit });
    case 'archive_uncompressed_too_large':
      return t('skills.errors.archive_expanded', { max: failure.limit_bytes / (1024 * 1024) });
    case 'archive_invalid':
    case 'archive_entry_unreadable':
    case 'archive_unsupported':
      return t('skills.errors.archive_invalid');
    case 'disk_full': return t('errors.storage_full');
    case 'permission_denied':
    case 'read_only_filesystem': return t('skills.errors.archive_access');
    default: return t('skills.errors.package_item_failed');
  }
}

/** Import a user-selected local Skill directory or ZIP package without asking
 * the model to serialize unchanged files. This stricter package entry point
 * requires at least one SKILL.md, rejects existing ids instead of suffixing
 * duplicates, and lets valid siblings survive an independently rejected one. */
async function _withSkillPackage(
  uid: string, sourcePath: string, attachment: SkillAttachmentRef | undefined,
  visit: (root: string, archiveStamp?: string, checkAttachment?: () => void) => Promise<SkillPackageResult>,
): Promise<SkillPackageResult> {
  const trimmed = String(sourcePath || '').trim();
  if (!trimmed || !path.isAbsolute(trimmed)) {
    return { ok: false, error: t('skills.errors.path_not_absolute') };
  }

  let realSource: string;
  let st: fs.Stats;
  try {
    realSource = fs.realpathSync.native(trimmed);
    st = fs.statSync(realSource);
  } catch (error) {
    return { ok: false, error: t('skills.errors.dir_inaccessible'), package_failure: _packageFailure(error, 'source') };
  }

  // Host-scoped account storage may live outside the desktop workspace.
  const black = _isBlacklistedImportSource(realSource);
  const allowed = attachment
    ? matchesSkillAttachment(uid, attachment, trimmed, realSource)
    : !black.blocked && !_pathPolicyContains(realSource, _realPathForImportPolicy(userRoot(uid)), process.platform);
  if (!allowed) {
    const reason = black.blocked ? black.reason : t('skills.import_block.self_dir');
    return { ok: false, error: t('skills.errors.import_refused', { reason }) };
  }

  if (st.isDirectory()) {
    return visit(realSource);
  }
  if (!st.isFile() || path.extname(realSource).toLowerCase() !== '.zip') {
    return { ok: false, error: t('skills.errors.path_not_package') };
  }
  if (st.size > MAX_MARKETPLACE_BUNDLE_BYTES) {
    return {
      ok: false,
      package_failure: { stage: 'source', code: 'archive_too_large', actual_bytes: st.size, limit_bytes: MAX_MARKETPLACE_BUNDLE_BYTES },
      error: t('skills.errors.archive_too_large', {
        mb: (st.size / 1024 / 1024).toFixed(1),
        max: Math.round(MAX_MARKETPLACE_BUNDLE_BYTES / 1024 / 1024),
      }),
    };
  }

  const checkAttachment = attachment ? () => {
    const current = fs.statSync(realSource);
    if (current.dev !== st.dev || current.ino !== st.ino || current.size !== st.size
      || current.ctimeMs !== st.ctimeMs || current.mtimeMs !== st.mtimeMs
      || !matchesSkillAttachment(uid, attachment, trimmed, realSource)) throw new Error('Skill attachment changed');
  } : undefined;
  return _withSkillArchive(() => fs.readFileSync(realSource), (root, stamp) => visit(root, stamp, checkAttachment));
}

async function _withSkillArchive(
  readArchive: () => Buffer,
  visit: (root: string, archiveStamp: string, files: ReturnType<typeof inspectMarketplaceBundle>) => Promise<SkillPackageResult>,
): Promise<SkillPackageResult> {
  let extractDir = '';
  let stage: PackageStage = 'read';
  try {
    const archiveBytes = readArchive();
    stage = 'inspect';
    const zip: AdmZip = parseMarketplaceBundle(archiveBytes);
    const files = inspectMarketplaceBundle(zip);
    const archivePaths = new Set<string>();
    if (files.some(({ entry, relPath }) => {
      if (!relPath
      || entry.entryName.replace(/\/$/, '') !== relPath.replace(/\/$/, '')
      || ((entry.attr >>> 16) & 0o170000) === 0o120000) return true;
      const key = relPath.replace(/\/$/, '');
      if (archivePaths.has(key)) return true;
      archivePaths.add(key);
      return false;
    }) || !_checkImportPaths(files.map(({ entry, relPath }) => ({ rel: relPath!.replace(/\/$/, ''), file: !entry.isDirectory })))) {
      return { ok: false, error: t('skills.errors.archive_unsafe'), package_failure: { stage, code: 'archive_unsafe' } };
    }

    stage = 'extract';
    extractDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-skill-package-'));
    extractBundleSafely(zip, extractDir);
    stage = 'import';
    return await visit(fs.realpathSync.native(extractDir), crypto.createHash('sha256').update(archiveBytes).digest('hex'), files);
  } catch (err) {
    log.warn('skill package archive import failed', {
      source_type: 'zip',
      error: logErrorSummary(err),
    });
    const failure = _packageFailure(err, stage);
    return { ok: false, error: _archiveFailureMessage(failure), package_failure: failure };
  } finally {
    if (extractDir) {
      try { fs.rmSync(extractDir, { recursive: true, force: true }); } catch { /* temp cleanup */ }
    }
  }
}

export interface SkillPackageCandidate {
  key: string;
  name: string;
  description: string;
  file_count: number;
  bytes: number;
  duplicate: boolean;
  installed: boolean;
  issue?: string;
}

export interface SkillPackageResult extends ImportResult {
  /** Model-facing recovery facts; existing editor copy remains localized. */
  package_failure?: PackageFailure;
  download_failure?: { code: string; message: string; http_status?: number; limit_bytes?: number };
  preview?: { fingerprint: string; candidates: SkillPackageCandidate[]; unsupported: string[] };
  nextOffset?: number | null;
  externalCliNames?: string[];
}

/** Feedback only: this neither retries a download nor changes import eligibility. */
function _skillDownloadFailure(error: unknown, signal?: AbortSignal, maxBytes = MAX_MARKETPLACE_BUNDLE_BYTES): NonNullable<SkillPackageResult['download_failure']> {
  if (signal?.aborted) return { code: 'download_cancelled', message: 'Skill download was cancelled. Nothing was imported.' };
  const failure = binaryDownloadFailure(error);
  switch (failure.kind) {
    case 'size_limit': return { code: 'download_too_large', limit_bytes: maxBytes,
      message: 'The download exceeds the import size limit.' };
    case 'timeout': return { code: 'download_timeout',
      message: 'The Skill download timed out.' };
    case 'network': return { code: 'download_network_error',
      message: 'The Skill download connection failed.' };
    case 'redirect': return { code: 'download_link_unavailable',
      message: 'The Skill download link could not be followed within the allowed source rules.' };
    case 'http': {
      const status = failure.http_status!;
      const temporary = status === 408 || status === 429 || status >= 500;
      return { code: temporary ? 'download_temporarily_unavailable' : 'download_link_unavailable', http_status: status,
        message: `The Skill download failed (HTTP ${status}).` };
    }
    default: return { code: 'download_failed',
      message: 'The Skill download failed for an unknown reason.' };
  }
}

function _githubSkillSource(source: string): { archiveUrl: string; folder: string[] } | undefined {
  if (source.length > 2_048 || !/^https:\/\/(?:www\.)?github\.com\//i.test(source)) return;
  // Parse the literal path, since URL normalizes dot segments before validation.
  const match = /^https:\/\/(?:www\.)?github\.com\/([A-Za-z0-9][A-Za-z0-9-]*)\/([A-Za-z0-9_.-]+)(?:\/tree\/([^?#]+?))?\/?$/i.exec(source);
  if (!match) return;
  const [, owner, repository, tree] = match;
  const repo = repository.replace(/\.git$/i, '');
  if (!repo || repo === '.' || repo === '..') return;
  const parts = tree ? tree.split('/').map(decodeURIComponent) : [];
  const [ref, ...folder] = parts;
  const safePathPart = (part: string) => !!part && part !== '.' && part !== '..'
    && !/[\\/:*?"<>|\u0000-\u001f]/.test(part);
  if ((ref && !ref.split('/').every(safePathPart)) || !folder.every(safePathPart)) return;
  const base = 'https://api.github.com/repos/' + encodeURIComponent(owner) + '/' + encodeURIComponent(repo) + '/zipball';
  return { archiveUrl: ref ? base + '/' + encodeURIComponent(ref) : base, folder };
}

/** A GitHub file URL still identifies a repository-backed Skill and its resources. */
function _skillUrlSource(source: string): { repository: string } | { url: URL; raw: boolean } | undefined {
  if (source.length > 2_048) return;
  const url = publicHttpsDownloadUrl(source);
  if (!url) return;
  try {
    if (_githubSkillSource(source)) return { repository: source };
    const entry = _isGitHubHost(url.hostname)
      ? /^\/([^/]+)\/([^/]+)\/blob\/([^/]+)(\/.*)?\/SKILL\.md$/.exec(url.pathname)
      : url.hostname === 'raw.githubusercontent.com'
        ? /^\/([^/]+)\/([^/]+)\/([^/]+)(\/.*)?\/SKILL\.md$/.exec(url.pathname)
        : null;
    if (entry) {
      const [, owner, repo, ref, folder = ''] = entry;
      const repository = `https://github.com/${owner}/${repo}/tree/${ref}${folder}`;
      if (_githubSkillSource(repository)) return { repository };
    }
  } catch { return; }
  if (/\/SKILL\.md$/i.test(url.pathname) && !_isGitHubHost(url.hostname)) return { url, raw: true };
  if (/\.zip$/i.test(url.pathname)) return { url, raw: false };
}

type SkillPackageOptions = {
  preview?: boolean;
  selection?: string[];
  all?: boolean;
  offset?: number;
  expectedFingerprint?: string;
  signal?: AbortSignal;
  draft?: SkillInstallDraft;
};

export async function importSkillPackageFromUrl(source: string, options: SkillPackageOptions = {}): Promise<SkillPackageResult> {
  const detected = _skillUrlSource(source);
  if (!detected) return { ok: false, error: t('skills.errors.path_not_package') };
  if ('repository' in detected) return importSkillPackageFromGitHub(detected.repository, options);
  const uid = getActiveUserId();
  const maxBytes = detected.raw ? 64 * 1024 : MAX_MARKETPLACE_BUNDLE_BYTES;
  try {
    const timeout = AbortSignal.timeout(10 * 60 * 1000);
    const { body } = await downloadBinaryWithProxyPolicy(detected.url.href, {
      label: 'skill download',
      maxBytes,
      signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
      validateRedirectUrl: url => !!publicHttpsDownloadUrl(url.href),
      isAllowedDirectAddress: isPublicRemoteIp,
    });
    if (getActiveUserId() !== uid || options.signal?.aborted) return { ok: false, error: t('skills.errors.package_item_failed') };
    return _withSkillArchive(() => {
      if (!detected.raw) return body;
      const zip = new AdmZip();
      zip.addFile('SKILL.md', body);
      return zip.toBuffer();
    }, (root, stamp) => _importNativeSkillPackage(uid, root, stamp, options));
  } catch (error) {
    const failure = _skillDownloadFailure(error, options.signal, maxBytes);
    log.warn('Skill download failed', { code: failure.code, http_status: failure.http_status });
    return { ok: false, error: t('skills.errors.package_item_failed'), download_failure: failure };
  }
}

export async function importSkillPackageFromGitHub(source: string, options: SkillPackageOptions = {}): Promise<SkillPackageResult> {
  const uid = getActiveUserId();
  let github: ReturnType<typeof _githubSkillSource>;
  try { github = _githubSkillSource(source); } catch { /* malformed URL escape */ }
  if (!github) return { ok: false, error: 'The source is not a supported public HTTPS GitHub repository or tree URL.' };
  if (options.signal?.aborted) return { ok: false, error: 'Skill import cancelled.',
    download_failure: _skillDownloadFailure(undefined, options.signal) };

  let body: Buffer;
  try {
    const timeout = AbortSignal.timeout(10 * 60 * 1000);
    const download = await downloadBinaryWithProxyPolicy(github.archiveUrl, {
      label: 'skill repository download',
      headers: { 'User-Agent': 'Orkas' },
      maxBytes: MAX_MARKETPLACE_BUNDLE_BYTES,
      signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
      validateRedirectUrl: (url) => url.origin === 'https://codeload.github.com' && !url.username && !url.password,
    });
    body = download.body;
  } catch (err) {
    const failure = _skillDownloadFailure(err, options.signal);
    log.warn('skill repository download failed', { code: failure.code, http_status: failure.http_status });
    return { ok: false, error: failure.message, download_failure: failure };
  }
  if (getActiveUserId() !== uid || options.signal?.aborted) return { ok: false, error: 'Skill import cancelled or account changed.' };

  const folder = github.folder;
  return _withSkillArchive(() => body, async (root, archiveStamp, files): Promise<SkillPackageResult> => {
    const wrappers = new Set(files.filter(({ entry }) => !entry.isDirectory).map(({ relPath }) => relPath!.split('/')[0]));
    const [wrapper] = wrappers;
    if (wrappers.size !== 1 || !wrapper || !fs.statSync(path.join(root, wrapper)).isDirectory()) {
      return { ok: false, error: t('skills.errors.archive_invalid'), package_failure: { stage: 'import', code: 'archive_invalid' } };
    }
    const repoRoot = path.join(root, wrapper);
    const selectedRoot = path.join(repoRoot, ...folder);
    if (!fs.existsSync(selectedRoot) || !fs.statSync(selectedRoot).isDirectory()) {
      return { ok: false, error: 'The directory is missing from the selected GitHub ref.' };
    }
    if (options.expectedFingerprint && options.expectedFingerprint !== archiveStamp) {
      return { ok: false, error: 'The source changed after preview.' };
    }
    if (!folder.length) {
      const executablePaths = new Set(files.filter(({ entry }) => !entry.isDirectory && ((entry.attr >>> 16) & 0o111))
        .map(({ relPath }) => relPath!.slice(wrapper.length + 1)));
      const cliNames = repositoryCliNames(repoRoot, executablePaths);
      if (cliNames.length) return { ok: true, externalCliNames: cliNames.slice(0, 20) };
    }
    return _importNativeSkillPackage(uid, selectedRoot, archiveStamp, options);
  });
}

/** Native package limits apply to individual Skills, not the entire source.
 * Discovery inspects bounded metadata, and install commits at most ten roots.
 * The editable-draft importer keeps its separate 200-file contract. */
export const SKILL_PACKAGE_BATCH_SIZE = 10;
const SKILL_PACKAGE_MAX_FILES = 1_000;
const SKILL_PACKAGE_SCAN_ENTRIES = 50_000;

async function _scanNativeSkillPackage(root: string, archiveStamp?: string, signal?: AbortSignal) {
  type File = { src: string; rel: string; size: number; stamp: string };
  const files: File[] = [];
  const stamps: string[] = [];
  const unsupported = new Set<string>();
  let visited = 0;
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > 32) throw new Error('Skill discovery exceeds the directory depth limit (32).');
    if (await fsp.realpath(dir) !== dir) throw new Error('The source changed during discovery.');
    const handle = await fsp.opendir(dir);
    for await (const entry of handle) {
      if (signal?.aborted) throw new Error('Skill import cancelled.');
      if (++visited > SKILL_PACKAGE_SCAN_ENTRIES) throw new Error('Skill discovery exceeds 50,000 entries. Select a narrower source directory.');
      if (IMPORT_FILTER_NAMES.has(entry.name) || entry.name === '.trash' || _isGeneratedSkillSidecarName(entry.name)) continue;
      const src = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) { unsupported.add('symbolic_links'); continue; }
      if (['hooks', 'commands', 'agents'].includes(entry.name) && entry.isDirectory()) unsupported.add(entry.name);
      if (entry.name === '.mcp.json') unsupported.add('connectors');
      if (entry.isDirectory()) await walk(src, depth + 1);
      else if (entry.isFile()) {
        const st = await fsp.lstat(src);
        if (!st.isFile()) throw new Error('The source changed during discovery. Scan it again.');
        const rel = path.relative(root, src).split(path.sep).join('/');
        files.push({ src, rel, size: st.size, stamp: JSON.stringify([st.size, st.mtimeMs, st.ctimeMs, st.ino]) });
        // ZIP extraction timestamps/inodes change between calls; its complete
        // compressed-byte digest is the stable source version instead.
        stamps.push(JSON.stringify([rel, st.size, ...(archiveStamp ? [] : [st.mtimeMs, st.ctimeMs, st.ino])]));
      }
    }
  };
  await walk(root, 0);
  const entryFiles = files.filter(file => path.basename(file.rel).toUpperCase() === 'SKILL.MD');
  if (entryFiles.length > 1_000) throw new Error('Skill discovery exceeds 1,000 entries.');
  const discovered = [...new Set(entryFiles.map(file => path.dirname(file.src)))].sort();
  const nonWrappers = discovered.filter(sourceRoot => {
    const entry = entryFiles.find(file => file.src === path.join(sourceRoot, 'SKILL.md'));
    return !entry || entry.size > 64 * 1024 || !_isEmptyWrapperSourceSkillRoot(sourceRoot, discovered);
  });
  // A nested SKILL.md can be a parent's reference. Keep the invokable outer
  // root intact rather than splitting its relative resources into other Skills.
  const roots = nonWrappers.filter(r => !nonWrappers.some(other => other !== r && r.startsWith(other + path.sep)));
  if (roots.length > 1_000) throw new Error('Skill discovery exceeds 1,000 Skills. Select a narrower source directory.');
  const grouped = new Map(roots.map(sourceRoot => [sourceRoot, [] as File[]]));
  for (const file of files) {
    for (let parent = path.dirname(file.src);;) {
      const group = grouped.get(parent);
      if (group) { group.push({ ...file, rel: path.relative(parent, file.src).split(path.sep).join('/') }); break; }
      if (parent === root || path.dirname(parent) === parent) break;
      parent = path.dirname(parent);
    }
  }
  const entries = roots.map(sourceRoot => {
    const rootFiles = grouped.get(sourceRoot)!;
    const bytes = rootFiles.reduce((n, file) => n + file.size, 0);
    const entry = rootFiles.find(file => file.rel === 'SKILL.md');
    const name = entry && entry.size <= 64 * 1024 ? _skillNameFromSourceSkillMd(entry.src, sourceRoot) : path.basename(sourceRoot);
    const issue = rootFiles.length > SKILL_PACKAGE_MAX_FILES ? 'file_limit'
      : bytes > IMPORT_MAX_BYTES ? 'byte_limit'
      : !entry || entry.size > 64 * 1024 ? 'entry_limit' : undefined;
    return { sourceRoot, files: rootFiles, candidate: {
      key: path.relative(root, sourceRoot).split(path.sep).join('/') || '.', name,
      description: !issue && entry ? _sourceSkillImportDescription(entry.src, '').slice(0, 300) : '',
      file_count: rootFiles.length, bytes, duplicate: false,
      installed: fs.existsSync(customSkillDir(name)) || fs.existsSync(path.join(userMarketplaceSkillsDir(getActiveUserId()), name)),
      ...(issue ? { issue } : {}),
    } as SkillPackageCandidate };
  });
  const names = new Map<string, number>();
  for (const { candidate } of entries) names.set(candidate.name, (names.get(candidate.name) || 0) + 1);
  for (const { candidate } of entries) candidate.duplicate = names.get(candidate.name)! > 1;
  return { entries, fingerprint: archiveStamp || crypto.createHash('sha256').update(root).update(stamps.sort().join('\n')).digest('hex'), unsupported: [...unsupported].sort() };
}

export async function importSkillPackageFromPath(
  sourcePath: string, options: SkillPackageOptions & { attachment?: SkillAttachmentRef } = {},
): Promise<SkillPackageResult> {
  const uid = getActiveUserId();
  return _withSkillPackage(uid, sourcePath, options.attachment, (root, archiveStamp, checkAttachment) =>
    _importNativeSkillPackage(uid, root, archiveStamp, options, checkAttachment));
}

async function _importNativeSkillPackage(
  uid: string, root: string, archiveStamp: string | undefined, options: SkillPackageOptions, checkAttachment?: () => void,
): Promise<SkillPackageResult> {
  let stage: PackageStage = 'discover';
  try {
    const scan = await _scanNativeSkillPackage(root, archiveStamp, options.signal);
    stage = 'import';
    if (getActiveUserId() !== uid || options.signal?.aborted) return { ok: false, error: 'Skill import cancelled or account changed.' };
    if (options.draft && _sourceSkillMetadataVersion(customSkillDir(options.draft.id, uid)) !== options.draft.version) {
      return { ok: false, error: t('process.skill.final_no_changes') };
    }
    if (!scan.entries.length) return { ok: false, error: t('skills.errors.no_skill_md') };
    if (options.expectedFingerprint && options.expectedFingerprint !== scan.fingerprint) {
      return { ok: false, error: 'The source changed after preview.' };
    }
    checkAttachment?.();
    if (options.preview || (scan.entries.length > 1 && !options.selection && !options.all)) {
      return { ok: true, preview: { fingerprint: scan.fingerprint, candidates: scan.entries.map(e => e.candidate), unsupported: scan.unsupported } };
    }
    const offset = options.offset ?? 0;
    if (!Number.isSafeInteger(offset) || offset < 0 || (options.selection && (options.all || offset !== 0
      || !options.selection.length || options.selection.length > SKILL_PACKAGE_BATCH_SIZE
      || new Set(options.selection).size !== options.selection.length
      || options.selection.some(key => !scan.entries.some(e => e.candidate.key === key))))) {
      return { ok: false, error: 'Selection requires 1–10 distinct preview keys, or all with a non-negative offset.' };
    }
    const selected = options.selection ? scan.entries.filter(e => options.selection!.includes(e.candidate.key))
      : scan.entries.slice(offset, offset + SKILL_PACKAGE_BATCH_SIZE);
    const skills: CustomSkill[] = [];
    const failures: ImportFailure[] = [];
    let processed = 0;
    let draft = options.draft;
    for (const item of selected) {
      if (getActiveUserId() !== uid || options.signal?.aborted
        || (draft && _sourceSkillMetadataVersion(customSkillDir(draft.id, uid)) !== draft.version)) {
        failures.push({ sourceName: item.candidate.name, error: 'Skill import cancelled or account changed.' });
        break;
      }
      if (item.candidate.issue) {
        failures.push({ sourceName: item.candidate.name, error: `${item.candidate.issue}: each Skill supports at most 1,000 files, 10 MiB, and a 64 KiB SKILL.md.` });
        processed++;
        continue;
      }
      const result = await _installSourceSkillRoots(null, item.files, [item.sourceRoot], item.candidate.bytes,
        { continueOnError: true, rejectExisting: true, draft, signal: options.signal, checkAttachment, beforeCopy: () => {
          if (getActiveUserId() !== uid || options.signal?.aborted) throw new Error('Skill import cancelled.');
          for (const file of item.files) {
            const st = fs.lstatSync(file.src);
            if (!st.isFile() || fs.realpathSync.native(file.src) !== file.src
              || JSON.stringify([st.size, st.mtimeMs, st.ctimeMs, st.ino]) !== file.stamp) {
              throw new Error('The source changed before copying.');
            }
          }
        } });
      if (draft && result.skills?.some(skill => skill.id === draft?.id)) draft = undefined;
      skills.push(...(result.skills || []));
      failures.push(...(result.failures || []));
      processed++;
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    return { ok: skills.length > 0, skills, skill: skills[0], failures,
      ...(!skills.length ? { error: failures[0]?.error || 'No Skills selected at this offset.' } : {}),
      nextOffset: options.all && offset + processed < scan.entries.length ? offset + processed : null };
  } catch (error) {
    return { ok: false, error: t('skills.errors.package_item_failed'), package_failure: _packageFailure(error, stage) };
  }
}

// ── target skill write guard ─────────────────────────────────────────────

/**
 * After SKILL.md is written, the `name:` in its frontmatter may not match
 * the dir-id we used to create the skill (especially in URL / Dir import
 * mode where the LLM picks a more meaningful name). Auto-rename to keep
 * the dir id and `name:` in sync.
 *
 * Returns the new id if renamed, null otherwise.
 */
async function _renameSkillByFrontmatterIfNeeded(currentId: string, isCancelled?: () => boolean): Promise<string | null> {
  if (isCancelled?.()) return null;
  const md = path.join(customSkillDir(currentId), 'SKILL.md');
  if (!fs.existsSync(md)) return null;
  let meta: SkillFrontmatter;
  try { meta = parseSkillFrontmatter(fs.readFileSync(md, 'utf8')); }
  catch { return null; }
  const intended = (meta.name || '').trim();
  if (!intended || intended === currentId) return null;
  if (readSkillOrkasMetaSync(path.dirname(md)).imported_name === intended) return null;
  if (validateSkillName(intended) !== '') return null;
  // Don't clobber an existing skill (custom or builtin) at the new id
  if (fs.existsSync(customSkillDir(intended))) return null;
  if (fs.existsSync(path.join(userMarketplaceSkillsDir(getActiveUserId()), intended))) return null;
  try {
    const updated = await updateCustomSkill(currentId, { name: intended }, { isCancelled });
    if (updated) {
      log.info(`auto-renamed skill ${currentId} -> ${intended} (from SKILL.md frontmatter)`);
      return intended;
    }
  } catch (err) {
    log.warn(`auto-rename failed ${currentId} -> ${intended}: ${(err as Error).message}`);
  }
  return null;
}

export interface WriteSkillFileResult {
  ok: boolean;
  /** Quality report from the file scan. `undefined` only when the call
   *  rejected on a non-quality reason (missing dir, path-escape). */
  report?: QualityReport;
  /** Non-quality rejection reason: 'missing_dir' | 'invalid_path'. */
  reason?: 'missing_dir' | 'invalid_path';
}

/**
 * Safely write content to `<skill_dir>/<relpath>` after running the quality
 * validator. Rejects:
 *   - path-escape attempts (`reason: 'invalid_path'`)
 *   - missing skill dir (`reason: 'missing_dir'`)
 *   - quality EXTREME violations (`report.ok === false`)
 *
 * MEDIUM / LOW violations don't block the write — the report is still
 * persisted so the UI / reflection layer can surface advice.
 *
 * Used by authoring flows that want the structured report back (commander
 * `<<<skill-file>>>` apply path; future inline edit chat). Callers that
 * only need a yes/no go through the legacy `writeCustomSkillFile()` wrapper.
 */
export async function writeCustomSkillFileChecked(
  skillId: string,
  relpath: string,
  content: string,
  isCancelled?: () => boolean,
): Promise<WriteSkillFileResult> {
  const uid = getActiveUserId();
  const d = path.resolve(customSkillDir(skillId));
  if (!fs.existsSync(d) || !fs.statSync(d).isDirectory()) {
    return { ok: false, reason: 'missing_dir' };
  }
  const canonicalPath = normalizeSkillWritePath(relpath);
  if (!canonicalPath) return { ok: false, reason: 'invalid_path' };
  relpath = canonicalPath;
  const isSkillMdWrite = relpath.toUpperCase() === 'SKILL.MD';
  let sidecarPatch: SkillOrkasMeta = {};
  if (isSkillMdWrite) {
    sidecarPatch = _skillSidecarPatchFromFrontmatter(splitSkillMd(content).meta);
  }
  let contentForWrite = isSkillMdWrite ? normalizeSkillMdForWrite(content, skillId) : content;
  const currentSidecar = readSkillOrkasMetaSync(d);
  let proposedSidecar: SkillOrkasMeta | undefined;
  if (relpath === '_meta.json') {
    try {
      const parsed = JSON.parse(contentForWrite);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed._import) {
        delete parsed._import;
        contentForWrite = JSON.stringify(parsed, null, 2);
      }
    } catch { /* The validator below reports malformed JSON. */ }
  } else if ((isSkillMdWrite && _hasSkillSidecarPatch(sidecarPatch)) || currentSidecar._import) {
    proposedSidecar = mergeSkillOrkasMeta(currentSidecar, sidecarPatch);
    delete proposedSidecar._import;
  }
  const files = [{ relpath, content: contentForWrite }];
  if (proposedSidecar) {
    files.push({ relpath: '_meta.json', content: JSON.stringify(proposedSidecar, null, 2) });
  }
  const reports = await validateWithOperatorPolicy(uid, { kind: 'files', files });
  const violations = reports.flatMap((r, index) => index === 0 ? r.violations : r.violations.filter(v => v.source === 'operator-policy'));
  const report = { ...reports[0], violations, ok: !violations.some(v => v.level === 'EXTREME') };
  if (uid !== getActiveUserId() || isCancelled?.() || !fs.existsSync(d)) return { ok: false, reason: 'missing_dir' };
  // Persist best-effort regardless of outcome — the report's also the input
  // for the future evolution / reflection signal stream.
  void persistQualityReport({
    uid: getActiveUserId(), kind: 'skill', id: skillId, report,
  });
  if (!report.ok) {
    return { ok: false, report };
  }
  const written = _writeSkillFileAt(d, relpath, contentForWrite, /* invalidateOnSkillMd */ true);
  if (!written) return { ok: false, report, reason: 'invalid_path' };
  if (proposedSidecar) writeJsonSync(skillMetaFile(d), proposedSidecar);
  return { ok: true, report };
}

/**
 * Boolean-returning wrapper for callers that don't consume the quality
 * report. Internally delegates to `writeCustomSkillFileChecked`.
 */
export async function writeCustomSkillFile(
  skillId: string,
  relpath: string,
  content: string,
): Promise<boolean> {
  return (await writeCustomSkillFileChecked(skillId, relpath, content)).ok;
}

/** Use the writer's accepted path spelling for validation too. On Windows,
 * separators must be canonical before checking components and file kinds. */
function normalizeSkillWritePath(relpath: string): string | null {
  const rel = relpath.trim().split(path.sep).join('/').replace(/^\/+/, '');
  if (!rel || rel.startsWith('..')) return null;
  if (rel.split('/').some(part => part === '' || part === '.' || part === '..')) return null;
  // Win32 removes trailing dots/spaces and treats colons as alternate streams.
  if (process.platform === 'win32' && rel.split('/').some(part => /[. ]$|:/.test(part))) return null;
  if (rel.toLowerCase() === '_meta.json') return '_meta.json';
  if (rel.toUpperCase() === 'SKILL.MD') return 'SKILL.md';
  return rel;
}

/** Path-validated write into a resolved skill directory. Returns false on
 *  any path-escape attempt or missing dir. SKILL.md writes also bust the
 *  shared list cache + core-agent skill registry cache when requested. */
export function _writeSkillFileAt(
  resolvedDir: string,
  relpath: string,
  content: string,
  invalidateOnSkillMd = true,
): boolean {
  const rel = normalizeSkillWritePath(relpath);
  if (!rel) return false;
  const target = path.resolve(resolvedDir, rel);
  try {
    const relative = path.relative(resolvedDir, target);
    if (relative.startsWith('..') || path.isAbsolute(relative)) return false;
  } catch { return false; }
  writeTextAtomicSync(target, content);
  // SKILL.md change → drop list cache + core-agent skill registry cache.
  // SkillLoader's mtime-keyed cache uses the parent dir's mtime, but POSIX
  // doesn't bump dir mtime on file content changes — so without explicit
  // invalidation the system prompt keeps showing stale skill descriptions
  // until the next app restart.
  if (invalidateOnSkillMd && rel.toUpperCase() === 'SKILL.MD') {
    invalidateSkillCachesForEdit();
  }
  return true;
}

/** Edit-chat dispatcher (with validation report). Routes to custom write for
 *  custom ids, and to the dev-only built-in dual-write for built-in ids in
 *  dev mode. Validation runs on both branches — platform installs are not
 *  exempt; if a dev edit introduces an EXTREME pattern it's still rejected.
 *
 *  Returns `{ ok: false }` (no report) for missing-id / built-in-outside-dev. */
export async function writeSkillFileForEditChecked(
  skillId: string,
  relpath: string,
  content: string,
  isCancelled?: () => boolean,
): Promise<WriteSkillFileResult> {
  const isSkillMdWrite = relpath.toUpperCase() === 'SKILL.MD';
  const sidecarPatch = isSkillMdWrite
    ? _skillSidecarPatchFromFrontmatter(splitSkillMd(content).meta)
    : {};
  const contentForWrite = isSkillMdWrite ? normalizeSkillMdForWrite(content, skillId) : content;
  const customDir = customSkillDir(skillId);
  if (fs.existsSync(customDir) && fs.statSync(customDir).isDirectory()) {
    return writeCustomSkillFileChecked(skillId, relpath, content, isCancelled);
  }
  if (isBuiltinSkill(skillId)) {
    return { ok: false };
  }
  return { ok: false };
}

/** Boolean wrapper around `writeSkillFileForEditChecked` for callers that
 *  don't consume the quality report. */
export async function writeSkillFileForEdit(
  skillId: string,
  relpath: string,
  content: string,
  isCancelled?: () => boolean,
): Promise<boolean> {
  return (await writeSkillFileForEditChecked(skillId, relpath, content, isCancelled)).ok;
}

interface SkillMetadataApplyResult {
  ok: boolean;
  skillId: string;
  name?: string;
  written: boolean;
  report?: QualityReport;
  /** `not_applied`: the write finished but the Skill does not report the
   *  requested description, so the edit must not be presented as done. */
  reason?: WriteSkillFileResult['reason'] | 'not_applied';
}

export async function applySkillMetadataForEdit(
  skillId: string,
  updates: SkillMetadataUpdate,
  opts: { isCancelled?: () => boolean } = {},
): Promise<SkillMetadataApplyResult> {
  const uid = getActiveUserId();
  const skill = await getSkillForEdit(skillId);
  if (!skill || uid !== getActiveUserId() || opts.isCancelled?.()) {
    return { ok: false, skillId, written: false, reason: 'missing_dir' };
  }
  const mdPath = path.join(skill.dir, 'SKILL.md');
  const current = fs.existsSync(mdPath) ? fs.readFileSync(mdPath, 'utf8') : '';
  const has = (key: keyof SkillMetadataUpdate) => Object.prototype.hasOwnProperty.call(updates, key);
  // A custom Skill keeps one description in SKILL.md and stores a sidecar
  // pair only when both languages exist. Resolve a one-sided localized edit
  // against the current pair; otherwise the old SKILL.md description wins on
  // read and the edit silently has no effect.
  const localized = skill.source === 'custom' && (has('description_zh') || has('description_en'))
    ? (() => {
      const cur = _resolveSkillDescriptions(splitSkillMd(current).meta, readSkillOrkasMetaSync(skill.dir));
      const lang = descriptionLang(getLanguage());
      const legacy = has('description') ? _normalizeDisplayDescription(String(updates.description || '')) : '';
      let zh = has('description_zh') ? _normalizeDisplayDescription(String(updates.description_zh || '')) : cur.description_zh;
      let en = has('description_en') ? _normalizeDisplayDescription(String(updates.description_en || '')) : cur.description_en;
      if (legacy && lang === 'zh' && !has('description_zh')) zh = legacy;
      if (legacy && lang !== 'zh' && !has('description_en')) en = legacy;
      return { zh, en, primary: lang === 'zh' ? (zh || en) : (en || zh) };
    })()
    : null;
  const mdUpdates: SkillMetadataUpdate = localized
    ? (() => {
      const next: SkillMetadataUpdate = { ...updates, description: localized.primary };
      delete next.description_zh;
      delete next.description_en;
      return next;
    })()
    : updates;
  const next = _applyMetadataToSkillMdContent(current, mdUpdates, skill.id, skill.source);
  const rawSidecarPatch = _skillSidecarPatchFromMetadataUpdate(updates);
  const sidecarPatch = skill.source === 'marketplace' || localized
    ? _stripSkillSidecarDescriptions(rawSidecarPatch)
    : rawSidecarPatch;
  const writesMarkdown = next !== current;
  if (writesMarkdown && skill.source !== 'custom') return { ok: false, skillId, written: false };
  const wrote = writesMarkdown || _hasSkillSidecarPatch(sidecarPatch) || !!localized;
  const currentSidecar = readSkillOrkasMetaSync(skill.dir);
  const proposedSidecar = mergeSkillOrkasMeta(currentSidecar, sidecarPatch);
  if (localized) {
    if (localized.zh && localized.en) proposedSidecar.descriptions = { zh: localized.zh, en: localized.en };
    else delete proposedSidecar.descriptions;
  }
  if (wrote && skill.source === 'custom') delete proposedSidecar._import;
  const policyReports = await validateWithOperatorPolicy(uid, { kind: 'files', files: [
    { relpath: 'SKILL.md', content: next }, { relpath: '_meta.json', content: JSON.stringify(proposedSidecar, null, 2) },
  ] });
  const blocked = policyReports.find(hasBlockingOperatorPolicy)
    || (writesMarkdown && !policyReports[0].ok ? policyReports[0] : undefined);
  if (blocked || uid !== getActiveUserId() || opts.isCancelled?.() || !fs.existsSync(skill.dir)) {
    return { ok: false, skillId, written: false, report: blocked };
  }
  const report = writesMarkdown ? policyReports[0] : undefined;
  // No asynchronous yield between the final gate and these exact writes.
  if (writesMarkdown && !_writeSkillFileAt(skill.dir, 'SKILL.md', next)) {
    return { ok: false, skillId, written: false, report, reason: 'invalid_path' };
  }
  if (localized || _hasSkillSidecarPatch(sidecarPatch) || (wrote && currentSidecar._import)) {
    writeJsonSync(skillMetaFile(skill.dir), proposedSidecar);
    _invalidateSkillListCache();
    invalidateCoreAgentSkills().catch(() => { /* runner may not be loaded yet */ });
  }
  if (report) void persistQualityReport({ uid, kind: 'skill', id: skillId, report });

  let resolvedId = skillId;
  if (skill.source === 'custom') {
    const newId = await _renameSkillByFrontmatterIfNeeded(skillId, opts.isCancelled);
    if (newId && newId !== skillId) resolvedId = newId;
  }
  if (localized) {
    const persisted = await _getCustomSkillForUser(resolvedId, uid);
    const applied = (!has('description_zh') || persisted?.description_zh === localized.zh)
      && (!has('description_en') || persisted?.description_en === localized.en);
    if (!applied) {
      log.warn('description edit not reflected after write');
      return { ok: false, skillId: resolvedId, written: wrote, reason: 'not_applied' };
    }
  }
  const post = await getSkillForEdit(resolvedId);
  log.info(`skill=${skillId}${resolvedId !== skillId ? ` -> ${resolvedId}` : ''} metadata updated`);
  return { ok: true, skillId: resolvedId, name: post?.name || resolvedId, written: wrote, report };
}

// ═══════════════════════════════════════════════════════════════════════
// 5. Skill inline edit chat (per user × skill)
// ═══════════════════════════════════════════════════════════════════════

function skillChatDir(userId: string, skillId: string): string {
  const d = userSkillChatDir(userId, skillId);
  fs.mkdirSync(d, { recursive: true });
  return d;
}

function skillChatMsgsPath(userId: string, skillId: string): string {
  return path.join(skillChatDir(userId, skillId), 'chat.jsonl');
}

function skillChatMetaPath(userId: string, skillId: string): string {
  return path.join(skillChatDir(userId, skillId), 'chat.json');
}

function defaultSkillSessionId(skillId: string): string {
  return `skill-${skillId}`;
}

async function loadSkillChatMeta(userId: string, skillId: string): Promise<SkillChatMeta> {
  const p = skillChatMetaPath(userId, skillId);
  if (!fs.existsSync(p)) return {};
  const data: any = await readJson(p);
  return (data && typeof data === 'object') ? (data as SkillChatMeta) : {};
}

async function saveSkillChatMeta(userId: string, skillId: string, meta: SkillChatMeta): Promise<void> {
  await writeJson(skillChatMetaPath(userId, skillId), meta);
}

function _rememberSkillChatSession(userId: string, skillId: string, sessionId: string): void {
  const file = skillChatMetaPath(userId, skillId);
  const current = readJsonSync<SkillChatMeta>(file);
  if (current?.session_id !== sessionId) writeJsonSync(file, { ...current, session_id: sessionId });
}

function _isSkillImportMetadataRequest(meta: SkillChatMeta, skillId: string, requestId: unknown): boolean {
  const operation = meta?.import_metadata;
  return typeof requestId === 'string' && !!requestId && operation?.id === requestId
    && !!operation.targets && Object.prototype.hasOwnProperty.call(operation.targets, skillId);
}

export async function getSkillChatMessages(userId: string, skillId: string, limit = 500): Promise<any[]> {
  return readJsonl(skillChatMsgsPath(userId, skillId), limit);
}

async function _appendSkillChatMessage(userId: string, skillId: string, record: any): Promise<void> {
  const file = skillChatMsgsPath(userId, skillId);
  await appendJsonlAtomic(file, record);
}

export async function clearSkillChat(userId: string, skillId: string): Promise<boolean> {
  // Allow clearing for either custom or built-in (dev mode reaches built-in
  // edit chats). Path is id-keyed regardless of source.
  if (!fs.existsSync(customSkillDir(skillId)) && !isBuiltinSkill(skillId)) return false;
  for (const p of [skillChatMsgsPath(userId, skillId), skillChatMetaPath(userId, skillId)]) {
    if (fs.existsSync(p)) {
      try { await fsp.unlink(p); }
      catch (err) { log.warn('Skill chat rm failed', { error: logErrorSummary(err, { closed: true }) }); }
    }
  }
  invalidateLineCount(skillChatMsgsPath(userId, skillId));
  // Also evict + drop the core-agent persistent session jsonl. Without this
  // the LLM retains its full prior context (tool calls, paths, file contents)
  // even though the UI history is empty — visible as the LLM "remembering"
  // pre-clear state, e.g. trying to read paths that no longer exist after a
  // promote-to-builtin. Session id is id-keyed so it survives source changes.
  const sessionId = defaultSkillSessionId(skillId);
  try { evictSession(sessionId); } catch { /* not in cache */ }
  try { await fsp.unlink(userSessionFile(userId, sessionId)); }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      log.warn('Skill session unlink failed', { error: logErrorSummary(err, { closed: true }) });
    }
  }
  log.info('Cleared Skill chat');
  return true;
}

export interface SkillFileBlock {
  path: string;
  content: string;
}

const SKILL_METADATA_TAGS = ['name', 'description', 'description_zh', 'description_en', 'category'] as const;
const SKILL_ROUTING_METADATA_TAGS = ['negative_examples', 'applicable_domain', 'prerequisites'] as const;
type SkillMetadataKey = typeof SKILL_METADATA_TAGS[number];

export type SkillMetadataUpdate = Partial<Record<SkillMetadataKey, string>> & {
  routing?: {
    negative_examples?: string[];
    applicable_domain?: string | string[];
    prerequisites?: string[];
  };
};

function _extractSimpleXmlTag(inner: string, tag: string): string | undefined {
  const re = new RegExp(`<${tag}>\\s*([\\s\\S]*?)\\s*<\\/${tag}>`);
  const m = inner.match(re);
  return m ? m[1].trim() : undefined;
}

function _parseSkillMetadataUpdate(inner: string): SkillMetadataUpdate {
  const out: SkillMetadataUpdate = {};
  for (const tag of SKILL_METADATA_TAGS) {
    const value = _extractSimpleXmlTag(inner, tag);
    if (value !== undefined) out[tag] = value;
  }
  const routing = _parseSkillRoutingMetadata(inner);
  if (routing) out.routing = routing;
  return out;
}

function _hasSkillMetadataUpdate(updates?: SkillMetadataUpdate): boolean {
  return !!updates && (
    SKILL_METADATA_TAGS.some((k) => Object.prototype.hasOwnProperty.call(updates, k))
    || !!updates.routing
  );
}

function _mergeSkillMetadataUpdates(updates: SkillMetadataUpdate[]): SkillMetadataUpdate {
  const merged: SkillMetadataUpdate = {};
  for (const update of updates) {
    for (const tag of SKILL_METADATA_TAGS) {
      if (Object.prototype.hasOwnProperty.call(update, tag)) {
        merged[tag] = String(update[tag] || '');
      }
    }
    if (update.routing) {
      merged.routing = { ...(merged.routing || {}), ...update.routing };
    }
  }
  return merged;
}

function _parseMetadataListValue(raw: string): string[] {
  const text = String(raw || '').trim();
  if (!text) return [];
  try {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed)) {
      return parsed.map((v) => String(v || '').trim()).filter(Boolean);
    }
  } catch { /* fall through to line parsing */ }
  return text
    .split(/\r?\n|[；;]/)
    .map((line) => line.replace(/^\s*(?:[-*]|\d+[.)])\s*/, '').trim())
    .filter(Boolean);
}

function _parseSkillRoutingMetadata(inner: string): SkillMetadataUpdate['routing'] | undefined {
  const blocks = [inner];
  const routingInner = _extractSimpleXmlTag(inner, 'routing');
  if (routingInner !== undefined) blocks.unshift(routingInner);
  const routing: NonNullable<SkillMetadataUpdate['routing']> = {};
  for (const block of blocks) {
    for (const tag of SKILL_ROUTING_METADATA_TAGS) {
      const value = _extractSimpleXmlTag(block, tag);
      if (value === undefined) continue;
      if (tag === 'applicable_domain') {
        const list = _parseMetadataListValue(value);
        routing.applicable_domain = list.length > 1 ? list : (list[0] || value.trim());
      } else {
        routing[tag] = _parseMetadataListValue(value);
      }
    }
  }
  return Object.keys(routing).length ? routing : undefined;
}

function _importSidecarOnlyMetadata(updates?: SkillMetadataUpdate): SkillMetadataUpdate {
  const next: SkillMetadataUpdate = {};
  if (!updates) return next;
  if (Object.prototype.hasOwnProperty.call(updates, 'category')) {
    next.category = String(updates.category || '');
  }
  if (updates.routing) next.routing = updates.routing;
  return next;
}

function _applyMetadataToSkillMdContent(
  content: string,
  updates: SkillMetadataUpdate,
  fallbackName = '',
  source: SkillSource = 'custom',
): string {
  if (!_hasSkillMetadataUpdate(updates)) return content;
  const touchesSkillMd = ['name', 'description', 'description_zh', 'description_en']
    .some((k) => Object.prototype.hasOwnProperty.call(updates, k));
  if (!touchesSkillMd) return content;
  const { meta, body } = splitSkillMd(content || '');
  const persisted = migrateDescriptionPair(meta as any);
  const name = Object.prototype.hasOwnProperty.call(updates, 'name')
    ? String(updates.name || '')
    : String(meta.name || fallbackName || '');
  const legacyDescription = Object.prototype.hasOwnProperty.call(updates, 'description')
    ? String(updates.description || '')
    : String(meta.description || '');
  const descriptionZh = Object.prototype.hasOwnProperty.call(updates, 'description_zh')
    ? String(updates.description_zh || '')
    : persisted.description_zh;
  const descriptionEn = Object.prototype.hasOwnProperty.call(updates, 'description_en')
    ? String(updates.description_en || '')
    : persisted.description_en;
  if (source === 'marketplace') {
    let platformZh = descriptionZh;
    let platformEn = descriptionEn;
    if (Object.prototype.hasOwnProperty.call(updates, 'description')) {
      if (descriptionLang(getLanguage()) === 'zh') platformZh = legacyDescription;
      else platformEn = legacyDescription;
    }
    if (platformZh && platformEn) {
      return platformSkillMdContent(name, platformZh, platformEn, body, meta);
    }
  }
  return skillMdContent(name, legacyDescription || { zh: descriptionZh, en: descriptionEn }, body);
}

function _skillSidecarPatchFromMetadataUpdate(updates: SkillMetadataUpdate): SkillOrkasMeta {
  const patch: SkillOrkasMeta = {};
  if (Object.prototype.hasOwnProperty.call(updates, 'category')) {
    patch.category = String(updates.category || '');
  }
  const descriptions: { zh?: string; en?: string } = {};
  if (Object.prototype.hasOwnProperty.call(updates, 'description_zh')) {
    descriptions.zh = String(updates.description_zh || '');
  }
  if (Object.prototype.hasOwnProperty.call(updates, 'description_en')) {
    descriptions.en = String(updates.description_en || '');
  }
  if (descriptions.zh && descriptions.en) patch.descriptions = descriptions;
  if (updates.routing) patch.routing = updates.routing;
  return patch;
}

function _cleanSkillMetaList(values: unknown): string[] {
  const arr = Array.isArray(values) ? values : (typeof values === 'string' ? [values] : []);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of arr) {
    const clean = String(value || '').replace(/\s+/g, ' ').trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

function _sanitizedRoutingForSidecar(routing: SkillMetadataUpdate['routing']): SkillOrkasMeta['routing'] | undefined {
  if (!routing || typeof routing !== 'object') return undefined;
  const next: NonNullable<SkillOrkasMeta['routing']> = {};
  const negative = _cleanSkillMetaList(routing.negative_examples);
  const prereq = _cleanSkillMetaList(routing.prerequisites);
  const domain = Array.isArray(routing.applicable_domain)
    ? _cleanSkillMetaList(routing.applicable_domain)
    : String(routing.applicable_domain || '').replace(/\s+/g, ' ').trim();
  if (negative.length) next.negative_examples = negative;
  if (prereq.length) next.prerequisites = prereq;
  if (Array.isArray(domain)) {
    if (domain.length === 1) next.applicable_domain = domain[0];
    else if (domain.length > 1) next.applicable_domain = domain;
  } else if (domain) {
    next.applicable_domain = domain;
  }
  return Object.keys(next).length ? next : undefined;
}

function _skillSidecarReplacementFromMetadataUpdate(
  updates: SkillMetadataUpdate,
  current: SkillOrkasMeta,
): SkillOrkasMeta {
  const category = normalizeMarketplaceCategoryCode(
    typeof updates.category === 'string' ? updates.category : '',
    DEFAULT_MARKETPLACE_CATEGORY_CODE,
  );
  const next: SkillOrkasMeta = { category };
  if (current.imported_name) {
    next.imported_name = current.imported_name;
    if (current.descriptions) next.descriptions = current.descriptions;
  }
  if (typeof current.requires_credits === 'boolean') next.requires_credits = current.requires_credits;
  const routing = _sanitizedRoutingForSidecar(updates.routing);
  if (routing) next.routing = routing;
  const status = typeof current.status === 'string' ? current.status.trim() : '';
  if (status) next.status = status;
  return next;
}

/** Strip `<skill-meta>...</skill-meta>` blocks from per-skill edit chat output.
 *  Commander metadata lives inside the outer `<skill>` container and is parsed
 *  by `_parseSkillContainer` below. */
export function extractSkillMetadataBlocks(text: string): { cleanText: string; updates: SkillMetadataUpdate[] } {
  if (!text || text.indexOf('<skill-meta') < 0) return { cleanText: text, updates: [] };
  const ranges = findOuterTagRanges(text, 'skill-meta');
  if (!ranges.length) return { cleanText: text, updates: [] };
  const updates: SkillMetadataUpdate[] = [];
  let cleaned = '';
  let cursor = 0;
  for (const [s, e] of ranges) {
    cleaned += text.slice(cursor, s);
    const block = text.slice(s, e);
    if (block.endsWith('</skill-meta>')) {
      const tagEnd = block.indexOf('>');
      const inner = tagEnd >= 0
        ? block.slice(tagEnd + 1, block.length - '</skill-meta>'.length)
        : '';
      const parsed = _parseSkillMetadataUpdate(inner);
      if (_hasSkillMetadataUpdate(parsed)) updates.push(parsed);
    }
    cursor = e;
  }
  cleaned += text.slice(cursor);
  cleaned = cleaned.replace(/\n{3,}/g, '\n\n').trim();
  return { cleanText: cleaned, updates };
}

/** Strip <<<skill-file path=X … >>> blocks. Returns { cleanText, files }. */
export function extractSkillFileBlocks(text: string): { cleanText: string; files: SkillFileBlock[] } {
  if (!text || !text.includes('<<<skill-file')) return { cleanText: text, files: [] };
  const files: SkillFileBlock[] = [];
  const cleaned = text.replace(SKILL_FILE_BLOCK_RE, (_m, attrsRaw, content) => {
    const attrs = _parseSkillFileAttrs(attrsRaw || '');
    const trimmedPath = (attrs.path || '').trim();
    if (trimmedPath) {
      files.push({ path: trimmedPath, content: content || '' });
    }
    return '';
  });
  const compact = cleaned.replace(/\n{3,}/g, '\n\n').trim();
  return { cleanText: compact, files };
}

/** Self-closing marker the URL-import edit chat emits AFTER it has already
 *  installed the source as an external package (via `orkas-pkg` over bash).
 *  It is a result view signal; install itself stays on the bash/CLI path. */
// Require an actual self-closing marker (`.../>`) or a paired close tag —
// a bare `<skill-as-package>` mention in prose must not switch the view.
const SKILL_AS_PACKAGE_RE = /<skill-as-package\b([^>]*?)\/>|<skill-as-package\b([^>]*?)>\s*<\/skill-as-package>/i;

/** Detect + strip the `<skill-as-package name="..."/>` marker. Returns null
 *  when absent so callers fall through to normal file/metadata handling. */
export function extractSkillAsPackageMarker(text: string): { cleanText: string; name: string | null } | null {
  if (!text || text.toLowerCase().indexOf('<skill-as-package') < 0) return null;
  const m = SKILL_AS_PACKAGE_RE.exec(text);
  if (!m) return null;
  const attrs = m[1] ?? m[2] ?? '';
  const nameMatch = /name\s*=\s*"([^"]*)"/i.exec(attrs) || /name\s*=\s*'([^']*)'/i.exec(attrs);
  const name = nameMatch ? nameMatch[1].trim() : null;
  const cleanText = text.replace(SKILL_AS_PACKAGE_RE, '').replace(/\n{3,}/g, '\n\n').trim();
  return { cleanText, name: name || null };
}

/** Optional user-visible reply channel for skill edit outputs that also carry
 *  machine-write protocol. Raw prose around write blocks is treated as
 *  protocol-adjacent and is not trusted as the final chat message. */
export function extractSkillReplyBlocks(text: string): { cleanText: string; replies: string[] } {
  if (!text || text.indexOf(`<${SKILL_REPLY_TAG}`) < 0) return { cleanText: text, replies: [] };
  const ranges = findOuterTagRanges(text, SKILL_REPLY_TAG);
  if (!ranges.length) return { cleanText: text, replies: [] };
  const replies: string[] = [];
  let cleaned = '';
  let cursor = 0;
  const closeLiteral = `</${SKILL_REPLY_TAG}>`;
  for (const [s, e] of ranges) {
    cleaned += text.slice(cursor, s);
    const block = text.slice(s, e);
    if (block.endsWith(closeLiteral)) {
      const tagEnd = block.indexOf('>');
      const inner = tagEnd >= 0
        ? block.slice(tagEnd + 1, block.length - closeLiteral.length)
        : '';
      const reply = inner.replace(/\n{3,}/g, '\n\n').trim();
      if (reply) replies.push(reply);
    }
    cursor = e;
  }
  cleaned += text.slice(cursor);
  cleaned = cleaned.replace(/\n{3,}/g, '\n\n').trim();
  return { cleanText: cleaned, replies };
}

// ── Commander `<skill>` container ────────────────────────────────────────
// Outer container the commander emits to create / patch a skill mid-turn
// (parallel to `extractAgentFieldBlocks`). Only the inner `<<<skill-file>>>`
// blocks are processed; stray blocks outside the container stay visible as
// prose so the LLM gets feedback on its own malformed output rather than
// silently writing files.
//
// **Prose/code guard**: `findOuterTagRanges` skips `<skill>` mentions that
// fall inside fenced ``` code blocks or inline backtick spans, so an LLM
// teaching the user the protocol (e.g. "the format is `<skill>...</skill>`"
// or showing it in a fenced example) doesn't accidentally trigger a real
// skill write. Same guard the renderer uses (`strip-structural-blocks.js`).
const OPEN_TAG = '<skill>';
const CLOSE_TAG = '</skill>';
const SKILL_ID_RE = /<skill_id>\s*([\s\S]*?)\s*<\/skill_id>/;

export interface SkillContainerExtracted {
  /** Empty/undefined → create flow; non-empty → edit flow targeting this id. */
  skillId?: string;
  /** All `<<<skill-file>>>` blocks parsed from inside the container. */
  files: SkillFileBlock[];
  /** Optional field-level metadata updates, used for cheap category/description edits. */
  metadata?: SkillMetadataUpdate;
  /** Verbatim inner text of the container, kept so a caller can echo what the
   *  model actually wrote when parsing yields nothing. `extractSkillContainers`
   *  strips the container from the visible text before the apply step runs, so
   *  without this the malformed payload is unrecoverable and the next turn sees
   *  only "container empty" with no evidence of its own mistake. */
  raw?: string;
}

function _parseSkillContainer(inner: string): SkillContainerExtracted {
  const idM = inner.match(SKILL_ID_RE);
  const skillId = idM ? idM[1].trim() : '';
  const { cleanText, files } = extractSkillFileBlocks(inner);
  const metadata = _parseSkillMetadataUpdate(cleanText);
  return {
    ...(skillId ? { skillId } : {}),
    files,
    ...(_hasSkillMetadataUpdate(metadata) ? { metadata } : {}),
    ...(inner.trim() ? { raw: inner } : {}),
  };
}

/**
 * Extract every `<skill>...</skill>` container in emission order. Each
 * container is parsed independently. Returns `containers: []` when none
 * is present.
 *
 * Containers inside fenced code blocks / inline backtick spans are
 * NOT extracted (prose/code guard); unclosed containers (no `</skill>`
 * before EOF — should not happen on final-event text but guarded
 * defensively) are skipped from `containers` but stripped from
 * `cleanText` so half-baked tokens don't leak into the bubble.
 */
export function extractSkillContainers(
  text: string,
): { cleanText: string; containers: SkillContainerExtracted[] } {
  if (!text || text.indexOf(OPEN_TAG) < 0) return { cleanText: text, containers: [] };
  const ranges = findOuterTagRanges(text, 'skill');
  if (!ranges.length) return { cleanText: text, containers: [] };
  const containers: SkillContainerExtracted[] = [];
  let cleaned = '';
  let cursor = 0;
  for (const [s, e] of ranges) {
    cleaned += text.slice(cursor, s);
    const block = text.slice(s, e);
    if (block.startsWith(OPEN_TAG) && block.endsWith(CLOSE_TAG)) {
      const inner = block.slice(OPEN_TAG.length, block.length - CLOSE_TAG.length);
      containers.push(_parseSkillContainer(inner));
    }
    cursor = e;
  }
  cleaned += text.slice(cursor);
  cleaned = cleaned.replace(/\n{3,}/g, '\n\n').trim();
  return { cleanText: cleaned, containers };
}

interface InlineSkillEditExtraction {
  cleanText: string;
  visibleReply: string;
  files: SkillFileBlock[];
  metadataUpdate: SkillMetadataUpdate;
  externalContainers: SkillContainerExtracted[];
  rejectedContainerCount: number;
}

function _extractInlineSkillEditMutations(text: string, currentSkillId: string): InlineSkillEditExtraction {
  const replyExtract = extractSkillReplyBlocks(text);
  const containerExtract = extractSkillContainers(replyExtract.cleanText);
  const fileExtract = extractSkillFileBlocks(containerExtract.cleanText);
  const metaExtract = extractSkillMetadataBlocks(fileExtract.cleanText);
  const files: SkillFileBlock[] = [...fileExtract.files];
  const metadataUpdates: SkillMetadataUpdate[] = [...metaExtract.updates];
  const externalContainers: SkillContainerExtracted[] = [];
  let rejectedContainerCount = 0;

  for (const container of containerExtract.containers) {
    const target = String(container.skillId || '').trim();
    const metadataOnlyCurrentFallback = !target
      && !container.files.length
      && _hasSkillMetadataUpdate(container.metadata);
    if (target === currentSkillId || metadataOnlyCurrentFallback) {
      files.push(...container.files);
      if (_hasSkillMetadataUpdate(container.metadata)) metadataUpdates.push(container.metadata || {});
      continue;
    }
    externalContainers.push(container);
  }
  return {
    cleanText: metaExtract.cleanText,
    visibleReply: replyExtract.replies.join('\n\n').trim(),
    files,
    metadataUpdate: _mergeSkillMetadataUpdates(metadataUpdates),
    externalContainers,
    rejectedContainerCount,
  };
}

function _skillEditMutationFinalText(args: {
  extracted: InlineSkillEditExtraction;
  wroteFiles: boolean;
  updatedMetadata: boolean;
  createdSkills: Array<{ skill_id: string; name: string; kind?: 'created' | 'updated' }>;
  sawMutationProtocol: boolean;
}): string {
  const explicit = (args.extracted.visibleReply || '').trim();
  if (explicit) return explicit;
  if (args.createdSkills.some((skill) => skill.kind === 'created')) {
    return t('process.skill.final_imported', { count: args.createdSkills.length });
  }
  if (args.wroteFiles || args.updatedMetadata || args.createdSkills.length) {
    return t('process.skill.final_updated');
  }
  if (args.sawMutationProtocol) {
    return t('process.skill.final_no_changes');
  }
  return args.extracted.cleanText;
}

function _stripIncompleteSkillEditProtocolTail(text: string): string {
  let cleaned = text || '';
  for (const [open, close] of [
    ['<<<skill-file', '>>>'],
    ['<skill-meta', '</skill-meta>'],
    ['<skill-as-package', '>'],
    ['<skill', '</skill>'],
  ] as const) {
    const start = cleaned.lastIndexOf(open);
    if (start >= 0 && cleaned.indexOf(close, start + open.length) < 0) {
      cleaned = cleaned.slice(0, start);
    }
  }

  const scanStart = Math.max(0, cleaned.length - 32);
  for (let i = scanStart; i < cleaned.length; i++) {
    const tail = cleaned.slice(i);
    if (tail.length >= 2 && SKILL_EDIT_PROTOCOL_LEADERS.some((leader) => leader.startsWith(tail))) {
      cleaned = cleaned.slice(0, i);
      break;
    }
  }
  return cleaned.replace(/\n{3,}/g, '\n\n').trimEnd();
}

function _visibleInlineSkillEditText(text: string, currentSkillId: string): string {
  const withoutPackageMarker = extractSkillAsPackageMarker(text)?.cleanText ?? text;
  const extracted = _extractInlineSkillEditMutations(withoutPackageMarker, currentSkillId);
  if (extracted.visibleReply) return extracted.visibleReply;
  if (SKILL_EDIT_PROTOCOL_LEADERS.some((leader) => withoutPackageMarker.includes(leader))) return '';
  return _stripIncompleteSkillEditProtocolTail(extracted.cleanText);
}

export interface SkillContainerResult {
  ok: boolean;
  /** Structured, pre-write creation failures. Correction additionally requires
   * an unbound container; the legacy missing-edit-target fallback is excluded. */
  creationError?: 'container_no_blocks' | 'missing_skill_md' | 'missing_name' | 'invalid_name' | 'invalid_frontmatter';
  /** 'created' for the no-skill-id branch; 'updated' for the edit branch.
   *  Undefined on `ok: false`. */
  kind?: 'created' | 'updated';
  /** Resolved skill id after the operation — for `created`: the id we
   *  allocated; for `updated`: the post-rename id when SKILL.md frontmatter
   *  changed `name`, otherwise the original id. */
  skillId?: string;
  /** Display name from SKILL.md frontmatter (post-write). */
  name?: string;
  /** Paths successfully written, in container order. */
  written?: string[];
  /** Paths whose write was rejected (path-escape, missing dir, etc.). Never
   *  causes total failure — best-effort policy mirrors the skill-edit chat. */
  rejected?: string[];
  /** Quality-validator rejections. Each entry pairs the rejected path with
   *  the report (EXTREME violations only land here — MEDIUM passes through).
   *  Surfaced to the LLM as structured retry feedback. */
  validation_failed?: { path: string; report: QualityReport }[];
  /** Quality-validator advisories. Files that wrote successfully but have
   *  MEDIUM-level findings the LLM / UI should display. */
  validation_warnings?: { path: string; report: QualityReport }[];
  /** Total-failure cause when `ok: false`. Already localized via `t()`. */
  error?: string;
}

const SKILL_READ_REF_TARGET_RE = /^@skill\/([^/\s]*)(\/.*)?$/;

/** Resolve a run-scoped `@skill/<ref>` edit target to the host Skill id.
 *  The model edits the Skill it read through that ref, so the host id stays
 *  hidden from discovery results. Plain ids keep their existing behavior. An
 *  unknown or malformed ref is a failed edit, never a create: the missing-id
 *  create fallback must not turn a mistyped ref into a duplicate Skill. */
export function resolveSkillContainerTarget(
  container: SkillContainerExtracted,
  bindings: ReadonlyMap<string, { id: string }>,
): { ok: true; container: SkillContainerExtracted } | { ok: false; error: string } {
  const raw = (container.skillId || '').trim();
  const m = SKILL_READ_REF_TARGET_RE.exec(raw);
  if (!m) return { ok: true, container };
  const tail = (m[2] || '').replace(/\/+$/, '');
  const binding = m[1] && (!tail || /^\/SKILL\.md$/i.test(tail)) ? bindings.get(m[1]) : undefined;
  if (!binding) return { ok: false, error: t('skills.errors.skill_not_found', { id: raw }) };
  return { ok: true, container: { ...container, skillId: binding.id } };
}

/** Apply a parsed `<skill>` container from commander. Routes to edit when
 *  `container.skillId` resolves to an existing skill; otherwise a full
 *  SKILL.md payload is treated as create. This makes the commander path
 *  resilient to LLMs that mistakenly include `<skill_id>` while creating a
 *  brand-new skill. Built-in skills are read-only here — same policy as the
 *  per-skill edit chat outside dev mode. Best-effort writes per-file: a
 *  single rejected path doesn't roll back earlier successes (matches
 *  `streamSendToSkillChat`'s file-by-file outcome). */
export async function applySkillContainerFromCommander(
  container: SkillContainerExtracted,
  opts: { isCancelled?: () => boolean } = {},
): Promise<SkillContainerResult> {
  const hasMetadata = _hasSkillMetadataUpdate(container.metadata);
  if (!container.files.length && !hasMetadata) {
    // Distinguish "the model wrote nothing" from "the model wrote a payload we
    // could not parse". Both land here, but only the second is a protocol-shape
    // mistake the model can fix, and calling it "empty" actively misleads it
    // into re-sending the same malformed blocks.
    return {
      ok: false,
      ...(!container.skillId && (container.raw || '').trim()
        ? { creationError: 'container_no_blocks' as const } : {}),
      error: (container.raw || '').trim()
        ? t('skills.errors.container_no_blocks')
        : t('skills.errors.container_empty'),
    };
  }
  if (container.skillId) {
    return _applySkillContainerEdit(container.skillId, container.files, container.metadata, opts);
  }
  return _applySkillContainerCreate(container.files, container.metadata, opts);
}

async function _applySkillContainerCreate(
  files: SkillFileBlock[],
  metadata?: SkillMetadataUpdate,
  opts: { isCancelled?: () => boolean } = {},
): Promise<SkillContainerResult> {
  files = files.map(f => ({ ...f, path: normalizeSkillWritePath(f.path) || f.path }));
  files = files.map((f) => (
    f.path.toUpperCase() === 'SKILL.MD'
      ? {
        ...f,
        content: _applyMetadataToSkillMdContent(f.content || '', metadata || {}),
      }
      : f
  ));
  // SKILL.md is mandatory in the create branch — that's where the skill id
  // (frontmatter `name`) and bilingual descriptions are sourced from.
  const skillMd = files.find((f) => f.path.toUpperCase() === 'SKILL.MD');
  if (!skillMd) return { ok: false, creationError: 'missing_skill_md', error: t('skills.errors.create_missing_skill_md') };
  const { meta } = splitSkillMd(skillMd.content || '');
  const rawName = (meta.name || '');
  const name = rawName.trim();
  if (!name) return { ok: false, creationError: 'missing_name', error: t('skills.errors.create_missing_name') };
  const validateErr = validateSkillName(rawName);
  if (validateErr) return { ok: false, creationError: 'invalid_name', error: validateErr };
  // Collision checks — same gates as the IPC create path so commander and
  // detail panel produce identical failure modes.
  if (fs.existsSync(customSkillDir(name))) {
    return { ok: false, error: t('skills.errors.skill_exists', { name }) };
  }
  if (fs.existsSync(path.join(userMarketplaceSkillsDir(getActiveUserId()), name))) {
    return { ok: false, error: t('skills.errors.builtin_conflict', { name }) };
  }
  // Pre-validate every file BEFORE any FS mutation. Without this, the path
  // is "create dir + write boilerplate SKILL.md" → "write LLM files (each
  // gated by validator)" → if every file gets rejected by EXTREME, the
  // boilerplate SKILL.md remains and `listSkills` still shows the
  // half-created skill. Pre-validation moves the EXTREME gate to a single
  // decision point: any EXTREME → abort the whole create, no dir touched.
  const uid = getActiveUserId();
  const metadataSidecar = metadata ? _skillSidecarPatchFromMetadataUpdate(metadata) : {};
  const fileSidecar = _skillSidecarPatchFromFrontmatter(meta);
  const seedCategory = String(metadataSidecar.category || fileSidecar.category || '');
  let proposedSidecar = mergeSkillOrkasMeta({}, { category: seedCategory, status: 'approved' });
  for (const file of files) {
    if (file.path !== '_meta.json') continue;
    try {
      const parsed = JSON.parse(file.content);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) proposedSidecar = parsed;
    } catch { /* File validation below rejects malformed metadata. */ }
  }
  proposedSidecar = mergeSkillOrkasMeta(proposedSidecar, { ...fileSidecar, ...metadataSidecar });
  const policyFiles = files.map(f => ({ relpath: f.path, content: f.path.toUpperCase() === 'SKILL.MD' ? normalizeSkillMdForWrite(f.content, name) : f.content }));
  policyFiles.push({ relpath: '_meta.json', content: JSON.stringify(proposedSidecar, null, 2) });
  const reports = await validateWithOperatorPolicy(uid, { kind: 'files', files: policyFiles });
  if (uid !== getActiveUserId() || opts.isCancelled?.()) return { ok: false, error: t('skills.errors.validation_blocked') };
  const validationFailed: { path: string; report: QualityReport }[] = [];
  const validationWarnings: { path: string; report: QualityReport }[] = [];
  for (const [index, report] of reports.entries()) {
    if (index === files.length) {
      report.violations = report.violations.filter(v => v.source === 'operator-policy');
      report.ok = !report.violations.some(v => v.level === 'EXTREME');
    }
    const fb = { path: policyFiles[index].relpath };
    if (!report.ok) {
      validationFailed.push({ path: fb.path, report });
    } else if (report.violations.length > 0) {
      validationWarnings.push({ path: fb.path, report });
    }
  }
  if (validationFailed.length > 0) {
    log.info(`commander create skill=${name} aborted by validator (files=${validationFailed.map((v) => v.path).join(',')})`);
    return {
      ok: false,
      error: t('skills.errors.validation_blocked'),
      validation_failed: validationFailed,
      ...(validationFailed.every((entry) => entry.path === 'SKILL.md'
        && entry.report.violations.filter((v) => v.level === 'EXTREME')
          .every((v) => v.rule === 'frontmatter_unparseable'))
        ? { creationError: 'invalid_frontmatter' as const } : {}),
    };
  }

  // All files passed EXTREME — proceed with the actual create.
  const desc = migrateDescriptionPair(meta as any);
  const seedDescription = desc.description_zh || desc.description_en || '';
  const created = _createCustomSkillSync(name, seedDescription, seedCategory);
  if (!created) return { ok: false, error: t('skills.errors.create_failed') };

  const written: string[] = [];
  const rejected: string[] = [];
  for (const fb of files) {
    // After pre-validation passed, the only remaining reason to reject is
    // a path-escape attempt (handled inside `_writeSkillFileAt`).
    const content = fb.path.toUpperCase() === 'SKILL.MD' ? normalizeSkillMdForWrite(fb.content, name) : fb.content;
    if (_writeSkillFileAt(customSkillDir(name), fb.path, content)) {
      written.push(fb.path);
    } else {
      rejected.push(fb.path);
    }
  }
  // Force-stamp mtime on every freshly-written file so the sync engine's
  // tombstone resurrection guard treats them as fresh (see the matching
  // comment in `createCustomSkill`). Atomic rename can otherwise leave the
  // final mtime pinned to the .tmp creation moment, falling below a recent
  // delete tombstone's deleted_at_ms and triggering re-deletion next pass.
  const stampNow = new Date();
  for (const w of written) {
    try { fs.utimesSync(path.join(customSkillDir(name), w), stampNow, stampNow); }
    catch { /* best effort */ }
  }
  writeJsonSync(skillMetaFile(customSkillDir(name)), proposedSidecar);
  const violations = reports.flatMap(report => report.violations);
  void persistQualityReport({ uid, kind: 'skill', id: name,
    report: { ...reports[0], violations, ok: !violations.some(v => v.level === 'EXTREME') } });
  if (written.length) log.info(`commander created skill=${name} files=${written.length}`);
  return {
    ok: true,
    kind: 'created',
    skillId: name,
    name,
    written,
    ...(rejected.length ? { rejected } : {}),
    ...(validationWarnings.length ? { validation_warnings: validationWarnings } : {}),
  };
}

async function _applySkillContainerEdit(
  skillId: string,
  files: SkillFileBlock[],
  metadata?: SkillMetadataUpdate,
  opts: { isCancelled?: () => boolean } = {},
): Promise<SkillContainerResult> {
  const hasMetadata = _hasSkillMetadataUpdate(metadata);
  if (!files.length && !hasMetadata) {
    return { ok: false, error: t('skills.errors.container_empty') };
  }
  const skill = await getSkillForEdit(skillId);
  if (!skill) {
    const hasSkillMd = files.some((f) => f.path.toUpperCase() === 'SKILL.MD');
    if (hasSkillMd) {
      log.info(`commander target skill=${skillId} missing; treating SKILL.md payload as create`);
      return _applySkillContainerCreate(files, undefined, opts);
    }
    return { ok: false, error: t('skills.errors.skill_not_found', { id: skillId }) };
  }
  if (skill.source !== 'custom') {
    return { ok: false, error: t('errors.builtin_skill_not_editable') };
  }
  const written: string[] = [];
  const rejected: string[] = [];
  const validationFailed: { path: string; report: QualityReport }[] = [];
  const validationWarnings: { path: string; report: QualityReport }[] = [];
  let touchedSkillMd = false;
  for (const fb of files) {
    const res = await writeSkillFileForEditChecked(skillId, fb.path, fb.content, opts.isCancelled);
    if (res.ok) {
      written.push(fb.path);
      if (fb.path.toUpperCase() === 'SKILL.MD') touchedSkillMd = true;
      if (res.report && res.report.violations.length > 0) {
        validationWarnings.push({ path: fb.path, report: res.report });
      }
    } else {
      rejected.push(fb.path);
      if (res.report) validationFailed.push({ path: fb.path, report: res.report });
    }
  }
  // Force-stamp mtime on every freshly-written file so the sync engine's
  // tombstone resurrection guard treats them as fresh (see the matching
  // comment in `createCustomSkill`). Edit path matters when a user deletes
  // a skill and immediately re-edits the same id — without this stamp the
  // atomic rename's mtime can fall under the lingering tombstone's
  // deleted_at_ms and the next sync pass wipes the new bytes.
  const editStampNow = new Date();
  for (const w of written) {
    try { fs.utimesSync(path.join(skill.dir, w), editStampNow, editStampNow); }
    catch { /* best effort */ }
  }
  // Auto-rename when SKILL.md frontmatter `name` differs from the dir id —
  // same hook as the per-skill edit chat (`streamSendToSkillChat`).
  let resolvedId = skillId;
  if (touchedSkillMd) {
    const newId = await _renameSkillByFrontmatterIfNeeded(skillId, opts.isCancelled);
    if (newId && newId !== skillId) resolvedId = newId;
  }

  let metadataOk = !hasMetadata;
  if (hasMetadata) {
    const metaRes = await applySkillMetadataForEdit(resolvedId, metadata || {});
    if (metaRes.ok) {
      metadataOk = true;
      resolvedId = metaRes.skillId;
      if (metaRes.written) {
        if (!written.includes('SKILL.md')) written.push('SKILL.md');
        if (metaRes.report && metaRes.report.violations.length > 0) {
          validationWarnings.push({ path: 'SKILL.md', report: metaRes.report });
        }
      }
    } else if (metaRes.report) {
      validationFailed.push({ path: 'SKILL.md', report: metaRes.report });
    } else {
      rejected.push('SKILL.md');
    }
  }
  const post = await getSkillForEdit(resolvedId);
  if (written.length) log.info(`commander updated skill=${skillId}${resolvedId !== skillId ? ` -> ${resolvedId}` : ''} files=${written.length}`);
  const ok = files.length > 0 || metadataOk;
  return {
    ok,
    kind: 'updated',
    skillId: resolvedId,
    name: post?.name || resolvedId,
    written,
    ...(rejected.length ? { rejected } : {}),
    ...(validationFailed.length ? { validation_failed: validationFailed } : {}),
    ...(validationWarnings.length ? { validation_warnings: validationWarnings } : {}),
  };
}

function skillFilesBlock(files: SkillFileInfo[]): string {
  if (!files.length) return '  (empty)';
  return files.map((f) => `  - ${f.path}  (${f.bytes || 0} B)`).join('\n');
}

/**
 * Build the system prompt for the skill-edit chat. Includes the current
 * skill metadata + file listing so the LLM always sees up-to-date state —
 * re-run every turn.
 */
export async function buildSkillEditSystemPrompt(skill: {
  id?: string;
  name?: string;
  /** Legacy single-language seed; auto-routed via Chinese-character heuristic. */
  description?: string;
  description_zh?: string;
  description_en?: string;
  category?: string;
  dir?: string;
  /** Picks the file-listing path: `marketplace` reads files from `dir`
   *  directly (per-machine install root), `custom` resolves via id under
   *  the user's custom skills dir. */
  source?: SkillSource;
}): Promise<string> {
  const files = isMarketplaceSource(skill.source || 'custom') && skill.dir
    ? await _listSkillFilesAt(skill.dir)
    : await listCustomSkillFiles(skill.id || '');
  // Resolve all three forms into a single legacy `$skill_description` for the
  // current template, plus the bilingual pair for forward-compat. Phase 2
  // splits the template; this keeps existing prompt rendering working.
  const legacy = (skill.description || '').trim();
  const isChinese = /[一-鿿]/.test(legacy);
  const zh = (skill.description_zh || '').trim() || (legacy && isChinese ? legacy : '');
  const en = (skill.description_en || '').trim() || (legacy && !isChinese ? legacy : '');
  const display = legacy || zh || en;
  const body = prompts.load('chat_skill_setup', {
    skill_name: skill.name || '',
    skill_description: display || '(not provided)',
    skill_description_zh: zh || '(not provided)',
    skill_description_en: en || '(not provided)',
    skill_dir: skill.dir || '',
    skill_files: skillFilesBlock(files),
  });
  const tail = buildLanguageDirective(getLanguage());
  return `${body}\n\n---\n\n${tail}\n\n---\n\n${buildRuntimeDatetimeBlock()}`;
}

export interface SkillChatResult {
  ok: boolean;
  message?: string;
  error?: string;
  written?: string[];
  /** Frontmatter `name` edits trigger a rename of the skill dir; this list surfaces
   *  every (oldId → newId) pair so the renderer can re-anchor open tabs. */
  renamed?: Array<{ oldId: string; newId: string }>;
}

function skillEditAttachmentCid(skillId: string): string {
  return `skill-edit-${skillId}`;
}

async function buildSkillEditMessageWithAttachments(
  userId: string,
  skillId: string,
  content: string,
  attachments?: string[],
): Promise<{
  message: string;
  images: Array<{ data: string; mediaType: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp' }>;
  attachmentNames: string[];
  attachmentCid: string;
  attachmentMetadata: { hasAttachments: boolean; attachmentTypes: string[] };
}> {
  const attachmentNames = Array.isArray(attachments)
    ? attachments.filter((n): n is string => typeof n === 'string' && !!n.trim())
    : [];
  const attachmentCid = skillEditAttachmentCid(skillId);
  if (!attachmentNames.length) {
    return {
      message: content,
      images: [],
      attachmentNames,
      attachmentCid,
      attachmentMetadata: { hasAttachments: false, attachmentTypes: [] },
    };
  }
  const { manifest, images, metadata } = await buildAttachmentManifest(userId, attachmentCid, attachmentNames);
  return {
    message: manifest ? `${manifest}\n${content}` : content,
    images,
    attachmentNames,
    attachmentCid,
    attachmentMetadata: metadata,
  };
}

export async function sendToSkillChat(
  userId: string,
  skillId: string,
  content: string,
  opts: { attachments?: string[]; modelText?: string } = {},
): Promise<SkillChatResult> {
  const settled = trackSkillEditChat(userId, skillId);
  try {
    return await _sendToSkillChat(userId, skillId, content, opts);
  } finally {
    settled();
  }
}

async function _sendToSkillChat(
  userId: string,
  skillId: string,
  content: string,
  opts: { attachments?: string[]; modelText?: string },
): Promise<SkillChatResult> {
  const skill = await getSkillForEdit(skillId);
  if (!skill) return { ok: false, error: 'skill not found' };
  if (isMarketplaceSource(skill.source)) {
    return { ok: false, error: t('errors.builtin_skill_not_editable') };
  }

  const meta = await loadSkillChatMeta(userId, skillId);
  const sessionId = meta.session_id || defaultSkillSessionId(skillId);

  const systemPrompt = await buildSkillEditSystemPrompt(skill);
  const modelText = typeof opts.modelText === 'string' ? opts.modelText.trim() : '';
  const modelContent = modelText || content;
  const attachmentCtx = await buildSkillEditMessageWithAttachments(userId, skillId, modelContent, opts.attachments);

  await _appendSkillChatMessage(userId, skillId,
    {
      time: nowIso(), role: 'user', content,
      ...(modelText ? { model_text: modelText } : {}),
      ...(attachmentCtx.attachmentNames.length ? { attachments: attachmentCtx.attachmentNames, attachment_cid: attachmentCtx.attachmentCid } : {}),
    });

  const { chatWithModel } = await import('../model/client');
  const result = await chatWithModel({
    userId, message: attachmentCtx.message, sessionId, systemPrompt,
    agentName: 'orkas_chat', timeout: 300,
    skillList: [],
    systemSkillList: ['skill-creator', 'package-installer'],
    // Read-only: the LLM in per-skill edit chat sees the skill dir for
    // inspection (read_file / search_files / grep_files / stat_file), but
    // every mutation goes through `<<<skill-file>>>` blocks parsed
    // post-stream (which routes through `writeSkillFileForEdit` →
    // rename-by-frontmatter / registry invalidation / progress events).
    // Direct edit_file / write_file / bash on this dir would skip all
    // that, so it's blocked at the sandbox level.
    readOnlyExtraRoots: [
      ...(skill.dir ? [skill.dir] : []),
      ...(attachmentCtx.attachmentNames.length ? [chatAttachmentDirForConversation(userId, attachmentCtx.attachmentCid)] : []),
    ],
    attachmentMetadata: attachmentCtx.attachmentMetadata,
    ...(attachmentCtx.images.length ? { images: attachmentCtx.images } : {}),
  });

  if (!result.ok) {
    const errMsg = `Model response failed: ${result.error || 'unknown'}`;
    const partial = String(result.text || '').trim();
    const content = partial ? `${result.text}\n\n${errMsg}` : errMsg;
    await _appendSkillChatMessage(userId, skillId,
      { time: nowIso(), role: 'assistant', content });
    return { ok: false, message: content, error: result.error || '' };
  }

  const extracted = _extractInlineSkillEditMutations(result.text, skillId);
  const fileBlocks = extracted.files;
  const metadataUpdate = extracted.metadataUpdate;
  const sawMutationProtocol = fileBlocks.length > 0
    || _hasSkillMetadataUpdate(metadataUpdate)
    || extracted.externalContainers.length > 0;
  const written: string[] = [];
  const skillsTouchingMd = new Set<string>();
  for (const fb of fileBlocks) {
    if (await writeSkillFileForEdit(skillId, fb.path, fb.content)) {
      written.push(fb.path);
      if (fb.path.toUpperCase() === 'SKILL.MD') {
        skillsTouchingMd.add(skillId);
      }
    } else {
      log.warn(`rejected write skill=${skillId} path=${JSON.stringify(fb.path)}`);
    }
  }
  if (written.length) log.info(`skill=${skillId} wrote ${written.length} file(s): ${JSON.stringify(written)}`);

  // Auto-rename any skill whose SKILL.md `name:` differs from its dir id.
  // Built-in dirs are tracked in git; renaming would orphan history and
  // miss the dual-write — skip for built-ins entirely.
  const renamed: Array<{ oldId: string; newId: string }> = [];
  let currentSkillId = skillId;
  if (skill.source === 'custom') {
    for (const sid of skillsTouchingMd) {
      const newId = await _renameSkillByFrontmatterIfNeeded(sid);
      if (newId && newId !== sid) {
        renamed.push({ oldId: sid, newId });
        if (sid === currentSkillId) currentSkillId = newId;
      }
    }
  }

  let updatedMetadata = false;
  if (_hasSkillMetadataUpdate(metadataUpdate)) {
    const metaRes = await applySkillMetadataForEdit(currentSkillId, metadataUpdate);
    if (metaRes.ok) {
      updatedMetadata = true;
      if (metaRes.written && !written.includes('SKILL.md')) written.push('SKILL.md');
      if (metaRes.skillId !== currentSkillId) {
        renamed.push({ oldId: currentSkillId, newId: metaRes.skillId });
        currentSkillId = metaRes.skillId;
      }
    } else {
      log.warn(`rejected metadata update skill=${currentSkillId}`);
    }
  }
  if (skill.source === 'custom' && (written.length > 0 || updatedMetadata)) {
    clearSkillImportDraftMarkerSync(currentSkillId);
  }

  const assistantText = _skillEditMutationFinalText({
    extracted,
    wroteFiles: written.length > 0,
    updatedMetadata,
    createdSkills: [],
    sawMutationProtocol,
  });

  await _appendSkillChatMessage(userId, skillId,
    { time: nowIso(), role: 'assistant', content: assistantText });

  _rememberSkillChatSession(userId, skillId, sessionId);

  return { ok: true, message: assistantText, written, renamed };
}

const MAX_SKILL_PROCESS_ITEMS = 300;

interface SkillEditStreamOptions {
  abortSignal?: AbortSignal;
  attachments?: string[];
  modelText?: string;
  importMetadataId?: unknown;
}

const URL_SKILL_PREVIEW_PAGE_SIZE = 20;
const activeUrlSkillImports = new Set<string>();

async function _runUrlSkillImport(
  userId: string, skillId: string, content: string, meta: SkillChatMeta, operation: SkillUrlImport,
  opts: SkillEditStreamOptions,
): Promise<{ text: string; failed?: boolean; skills?: CustomSkill[] } | undefined> {
  const dir = customSkillDir(skillId, userId);
  const key = `${userId}:${skillId}`;
  if (getActiveUserId() !== userId || activeUrlSkillImports.has(key)
    || _sourceSkillMetadataVersion(dir) !== operation.version) {
    return { text: t('process.skill.final_no_changes'), failed: true };
  }
  activeUrlSkillImports.add(key);
  try {
    const preview = operation.preview;
    const initial = opts.importMetadataId === operation.id;
    const draft = { id: skillId, version: operation.version };
    const selection = preview && !initial
      ? content.split(/[,，\n]/).map(value => value.trim()).filter(Boolean)
        .map(value => {
          const numeric = /^[1-9]\d*$/.test(value) ? preview.choices[Number(value) - 1] : undefined;
          const named = preview.choices.filter(choice => choice.key === value || choice.name === value);
          return numeric?.key || (named.length === 1 ? named[0].key : '');
        })
      : undefined;
    const validSelection = selection?.length && selection.length <= SKILL_PACKAGE_BATCH_SIZE
      && selection.every(Boolean) && new Set(selection).size === selection.length;
    const result = !preview || initial || validSelection
      ? await importSkillPackageFromUrl(operation.url, {
        draft, signal: opts.abortSignal,
        ...(validSelection ? { selection, expectedFingerprint: preview!.fingerprint } : {}),
      })
      : undefined;
    if (getActiveUserId() !== userId || (opts.abortSignal?.aborted && !result?.skills?.length)) {
      return { text: '', failed: true };
    }
    if (result?.externalCliNames?.length) {
      const { url_import: _retired, ...remaining } = meta;
      writeJsonSync(skillChatMetaPath(userId, skillId), remaining);
      return undefined;
    }
    if (result?.preview || (!result && preview)) {
      const next = result?.preview
        ? { fingerprint: result.preview.fingerprint, offset: 0, choices: result.preview.candidates.map(({ key, name }) => ({ key, name })) }
        : { ...preview!, offset: content.trim() === '+' ? preview!.offset + URL_SKILL_PREVIEW_PAGE_SIZE : preview!.offset };
      if (next.offset >= next.choices.length) next.offset = 0;
      writeJsonSync(skillChatMetaPath(userId, skillId), { ...meta, url_import: { ...operation, preview: next } });
      const rows = next.choices.slice(next.offset, next.offset + URL_SKILL_PREVIEW_PAGE_SIZE)
        .map((choice, index) => `${next.offset + index + 1}. ${choice.name}`);
      const more = next.choices.length > URL_SKILL_PREVIEW_PAGE_SIZE ? t('skills.import.more_choices') : '';
      return { text: [t('skills.import.choose'), rows.join('\n'), more].filter(Boolean).join('\n\n') };
    }
    if (!result?.ok || !result.skills?.length) {
      if (validSelection) {
        const { preview: _previous, ...retry } = operation;
        writeJsonSync(skillChatMetaPath(userId, skillId), { ...meta, url_import: retry });
      }
      return { text: result?.error || t('skills.errors.package_item_failed'), failed: true };
    }
    const { url_import: _retired, ...remaining } = meta;
    writeJsonSync(skillChatMetaPath(userId, skillId), remaining);
    const summary = t('process.skill.final_imported', { count: result.skills.length });
    const failures = (result.failures || []).map(failure => `- ${failure.skillId || failure.sourceName} · ${failure.error}`);
    return { text: [summary, ...failures].join('\n'), skills: result.skills };
  } finally {
    activeUrlSkillImports.delete(key);
  }
}

async function _applyImportedSkillMetadata(
  userId: string, skillId: string, requestId: unknown, extracted: InlineSkillEditExtraction,
  signal?: AbortSignal,
): Promise<string[]> {
  if (getActiveUserId() !== userId || signal?.aborted) return [];
  const file = skillChatMetaPath(userId, skillId);
  const current = readJsonSync<SkillChatMeta>(file);
  if (!_isSkillImportMetadataRequest(current, skillId, requestId)) return [];
  const operation = current.import_metadata!;
  const proposals = new Map([[skillId, extracted.metadataUpdate]]);
  for (const container of extracted.externalContainers) {
    if (container.skillId) proposals.set(container.skillId, container.metadata || {});
  }

  const permitted: Array<{ id: string; dir: string; version: string; sidecar: SkillOrkasMeta }> = [];
  for (const [id, version] of Object.entries(operation.targets)) {
    if (getActiveUserId() !== userId || signal?.aborted) return [];
    const patch = _importSidecarOnlyMetadata(proposals.get(id));
    if (!isValidSkillId(id) || !_hasSkillMetadataUpdate(patch)) continue;
    const dir = customSkillDir(id, userId);
    if (typeof version !== 'string' || _sourceSkillMetadataVersion(dir) !== version
      || hasSkillMd(path.join(userMarketplaceSkillsDir(userId), id))) continue;
    const sidecar = _skillSidecarReplacementFromMetadataUpdate(patch, readSkillOrkasMetaSync(dir));
    const reports = await validateWithOperatorPolicy(userId, { kind: 'files', files: [
      { relpath: '_meta.json', content: JSON.stringify(sidecar, null, 2) },
    ] });
    if (!reports.some(hasBlockingOperatorPolicy)) permitted.push({ id, dir, version, sidecar });
  }

  if (getActiveUserId() !== userId || signal?.aborted) return [];
  const latest = readJsonSync<SkillChatMeta>(file);
  if (!_isSkillImportMetadataRequest(latest, skillId, requestId)) return [];
  const { import_metadata: currentOperation, ...remaining } = latest;
  const updated: string[] = [];
  let retired = false;
  // Validate the recorded version again at the synchronous commit boundary.
  // Once any part is attempted, a later retry cannot replay the batch.
  for (const { id, dir, version, sidecar } of permitted) {
    if (currentOperation!.targets[id] !== version || _sourceSkillMetadataVersion(dir) !== version
      || hasSkillMd(path.join(userMarketplaceSkillsDir(userId), id))) continue;
    if (!retired) {
      try {
        writeJsonSync(file, remaining);
      } catch (error) {
        log.warn('Could not settle Skill import metadata operation', logErrorSummary(error));
        return [];
      }
      retired = true;
    }
    try {
      writeJsonSync(skillMetaFile(dir), sidecar);
      updated.push(id);
    } catch (error) {
      log.warn('Could not update imported Skill metadata', logErrorSummary(error));
    }
  }
  if (updated.length) invalidateSkillCachesForEdit();
  return updated;
}

/**
 * Streaming variant of `sendToSkillChat`. Mirrors the event protocol of
 * chats.streamSendToConversation so the renderer can reuse the same event
 * handler for skill edit chats.
 */
export async function* streamSendToSkillChat(
  userId: string, skillId: string, content: string,
  opts: SkillEditStreamOptions = {},
): AsyncGenerator<any, void, unknown> {
  const settled = trackSkillEditChat(userId, skillId);
  let replacedUrlDraft = false;
  try {
    for await (const event of _streamSendToSkillChat(userId, skillId, content, opts)) {
      if (event.type === 'event' && event.event?.stream === 'skill_import_replaced') replacedUrlDraft = true;
      yield event;
    }
  } finally {
    settled();
    if (replacedUrlDraft) {
      await discardImportDraftIfPristine(skillId, userId).catch(error =>
        log.warn('Could not recycle replaced Skill draft', { error: logErrorSummary(error) }));
    }
  }
}

async function* _streamSendToSkillChat(
  userId: string, skillId: string, content: string,
  opts: SkillEditStreamOptions,
): AsyncGenerator<any, void, unknown> {
  const skill = await getSkillForEdit(skillId);
  if (!skill) {
    yield { type: 'error', text: 'skill not found' };
    yield { type: 'done' };
    return;
  }
  if (isMarketplaceSource(skill.source)) {
    yield { type: 'error', text: t('errors.builtin_skill_not_editable') };
    yield { type: 'done' };
    return;
  }

  const meta = await loadSkillChatMeta(userId, skillId);
  const sessionId = meta.session_id || defaultSkillSessionId(skillId);
  let importMetadataId = opts.importMetadataId;
  const operation = meta.url_import;
  if (operation && (importMetadataId === operation.id || (importMetadataId === undefined && operation.preview))) {
    const imported = await _runUrlSkillImport(userId, skillId, content, meta, operation, opts);
    if (imported) {
      if (!imported.text) return;
      const target = imported.skills?.find(item => item.id === skillId)?.id || imported.skills?.[0]?.id || skillId;
      await _appendSkillChatMessage(userId, target, {
        time: nowIso(), role: 'user', content,
        ...(imported.failed ? { import_metadata_id: operation.id } : {}),
      });
      await _appendSkillChatMessage(userId, target, {
        time: nowIso(), role: 'assistant', content: imported.text, ...(imported.failed ? { failed: true } : {}),
      });
      if (imported.failed) {
        yield { type: 'error', text: imported.text };
        return;
      }
      const created = imported.skills?.map(item => ({ skill_id: item.id, name: item.name, kind: 'created' }));
      if (target !== skillId) yield { type: 'event', event: { stream: 'skill_import_replaced', data: { skillId: target, skills: created } } };
      yield { type: 'final', text: imported.text, written: [], ...(created ? { created } : {}) };
      return;
    }
    importMetadataId = undefined;
  }
  const directImportMetadataOnly = importMetadataId !== undefined;
  if (directImportMetadataOnly && (skill.source !== 'custom' || getActiveUserId() !== userId
    || !_isSkillImportMetadataRequest(meta, skillId, importMetadataId))) {
    yield { type: 'error', text: t('process.skill.final_no_changes') };
    yield { type: 'done' };
    return;
  }

  const systemPrompt = await buildSkillEditSystemPrompt(skill);
  const modelText = typeof opts.modelText === 'string' ? opts.modelText.trim() : '';
  const modelContent = modelText || content;
  const attachmentCtx = await buildSkillEditMessageWithAttachments(userId, skillId, modelContent, opts.attachments);

  await _appendSkillChatMessage(userId, skillId,
    {
      time: nowIso(), role: 'user', content,
      ...(modelText ? { model_text: modelText } : {}),
      ...(directImportMetadataOnly ? { import_metadata_id: importMetadataId } : {}),
      ...(attachmentCtx.attachmentNames.length ? { attachments: attachmentCtx.attachmentNames, attachment_cid: attachmentCtx.attachmentCid } : {}),
    });

  const { streamChatWithModel } = await import('../model/client');
  let finalText: string | null = null;
  let errMsg: string | null = null;
  let waitingForInput = false;
  // Running assistant delta buffer. When the user aborts mid-stream the IPC
  // layer's `break` triggers `return()` on this generator, which skips the
  // post-loop append — finally has to salvage what's been rendered.
  let streamingText = '';
  const processItems: any[] = [];
  const written: string[] = [];
  const runStartedAt = Date.now();
  try {
    for await (let event of streamChatWithModel({
      userId, message: attachmentCtx.message, sessionId, systemPrompt,
      agentName: 'orkas_chat',
      skillList: [],
      systemSkillList: ['skill-creator', 'package-installer'],
      cacheRetention: 'short',
      readOnlyExtraRoots: [
        ...(skill.dir ? [skill.dir] : []),
        ...(attachmentCtx.attachmentNames.length ? [chatAttachmentDirForConversation(userId, attachmentCtx.attachmentCid)] : []),
      ],
      attachmentMetadata: attachmentCtx.attachmentMetadata,
      ...(attachmentCtx.images.length ? { images: attachmentCtx.images } : {}),
      ...(opts.abortSignal ? { abortSignal: opts.abortSignal } : {}),
    }) as AsyncIterable<any>) {
      event = normalizeEditChatRuntimeEvent(event);
      if (isEditChatWaitingForInputEvent(event)) waitingForInput = true;
      const etype = event.type;
      if (etype === 'draft-discard') streamingText = discardEditChatDraft(streamingText, event);
      if (etype === 'delta' && typeof event.text === 'string') {
        if (event.phase === 'commentary') {
          appendEditChatCommentaryProcessItem(
            processItems,
            event.text,
            MAX_SKILL_PROCESS_ITEMS,
          );
          // Commentary is safe to route through the renderer's phase-aware
          // process rail. Its cumulative streaming scrub still hides any
          // authoring protocol that a provider misclassifies as commentary.
          yield event;
          continue;
        }
        // Skill final-answer deltas can contain write protocol before final
        // parsing knows which parts are user prose. Keep them out of the
        // bubble while the turn streams; the final event below repaints the
        // canonical user-visible message. Legacy unphased deltas follow this
        // conservative path too.
        streamingText += event.text;
        continue;
      }
      // Domain events: each `<<<skill-file path=...>>>` block the LLM wrote
      // (or got rejected on) gets a dedicated progress line, so the process
      // rail surfaces these otherwise-invisible disk mutations.
      const synthesizedProgress: string[] = [];
      if (etype === 'final') {
        const raw = event.text || '';
        if (directImportMetadataOnly) {
          if (opts.abortSignal?.aborted) break;
          const extracted = _extractInlineSkillEditMutations(raw, skillId);
          const updated = await _applyImportedSkillMetadata(userId, skillId, importMetadataId, extracted, opts.abortSignal);
          if (opts.abortSignal?.aborted || getActiveUserId() !== userId) break;
          const targets = Object.keys(meta.import_metadata!.targets);
          const skipped = targets.filter((id) => !updated.includes(id));
          const lines = updated.map((name) => t('process.skill.import_updated', { name }));
          const files = extracted.files.concat(...extracted.externalContainers.map((container) => container.files));
          const progress = files.map(({ path }) => t('process.skill.file_rejected', { path }));
          if (extracted.rejectedContainerCount || extracted.externalContainers.some(
            (container) => !container.skillId || !targets.includes(container.skillId),
          )) progress.push(t('process.skill.metadata_rejected'));
          if (skipped.length) lines.push(`${t('process.skill.metadata_rejected')} (${skipped.join(', ')})`);
          if (updated.length) finalText = skipped.length ? lines.join('\n')
            : extracted.visibleReply.trim() || t('process.skill.final_updated');
          else errMsg = t('process.skill.final_no_changes');
          for (const text of [...progress, ...lines]) {
            if (processItems.length < MAX_SKILL_PROCESS_ITEMS) processItems.push({ type: 'progress', text });
            yield { type: 'progress', text };
          }
          if (finalText !== null) yield { type: 'final', text: finalText, written };
          else yield { type: 'error', text: errMsg };
          continue;
        }
        // This marker controls only the package result view. The host
        // evaluates draft cleanup when the user finishes or leaves the view.
        const pkgMarker = skill.source === 'custom' ? extractSkillAsPackageMarker(raw) : null;
        if (pkgMarker) {
          const inner = { stream: 'skill_as_package', data: { name: pkgMarker.name || '' } };
          processItems.push({ type: 'event', event: inner });
          yield { type: 'event', event: inner };
          finalText = pkgMarker.cleanText;
          yield { type: 'final', text: pkgMarker.cleanText, written };
          continue;
        }
        const extracted = _extractInlineSkillEditMutations(raw, skillId);
        const fileBlocks = extracted.files;
        const metadataUpdate = extracted.metadataUpdate;
        const externalContainers = extracted.externalContainers;
        const sawMutationProtocol = fileBlocks.length > 0
          || _hasSkillMetadataUpdate(metadataUpdate)
          || externalContainers.length > 0;
        if (extracted.rejectedContainerCount > 0) {
          synthesizedProgress.push(t('process.skill.metadata_rejected'));
        }
        // Track which skill ids had their SKILL.md (re)written this turn —
        // those are the ones we should auto-rename to match the new
        // frontmatter `name` field.
        const skillsTouchingMd = new Set<string>();
        let currentSkillId = skillId;
        let updatedMetadata = false;
        let usedImportDraftAsSkill = false;
        for (const fb of fileBlocks) {
          if (await writeSkillFileForEdit(skillId, fb.path, fb.content, () => !!opts.abortSignal?.aborted || getActiveUserId() !== userId)) {
            written.push(fb.path);
            synthesizedProgress.push(t('process.skill.file_written', { path: fb.path }));
            if (fb.path.toUpperCase() === 'SKILL.MD') {
              skillsTouchingMd.add(skillId);
            }
          } else {
            log.warn(`rejected write skill=${skillId} path=${JSON.stringify(fb.path)}`);
            synthesizedProgress.push(t('process.skill.file_rejected', { path: fb.path }));
          }
        }
        const createdSkills: Array<{ skill_id: string; name: string; kind?: 'created' | 'updated' }> = [];
        let processedExternalContainers = false;
        if (externalContainers.length) {
          const allowExternalImportDraft = skill.source === 'custom'
            && _isImportDraftForExternalSkillContainersSync(skillId);
          if (allowExternalImportDraft) {
            for (const container of externalContainers) {
              const useCurrentDraft = !usedImportDraftAsSkill
                && container.files.some((f) => f.path.toUpperCase() === 'SKILL.MD');
              const targetBefore = currentSkillId;
              const res = useCurrentDraft
                ? await _applySkillContainerEdit(currentSkillId, container.files, container.metadata, { isCancelled: () => !!opts.abortSignal?.aborted || getActiveUserId() !== userId })
                : await applySkillContainerFromCommander(container, { isCancelled: () => !!opts.abortSignal?.aborted || getActiveUserId() !== userId });
              if (res.ok && res.skillId) {
                if (useCurrentDraft) {
                  usedImportDraftAsSkill = true;
                  currentSkillId = res.skillId;
                  clearSkillImportDraftMarkerSync(currentSkillId);
                  if (res.skillId !== targetBefore) {
                    const evt = {
                      type: 'event',
                      event: { stream: 'skill_renamed', data: { oldId: targetBefore, newId: res.skillId } },
                    };
                    processItems.push({ type: 'event', event: evt.event });
                    yield evt;
                  }
                }
                createdSkills.push({
                  skill_id: res.skillId,
                  name: res.name || res.skillId,
                  kind: res.kind,
                });
                processedExternalContainers = true;
                if (res.kind === 'updated') clearSkillImportDraftMarkerSync(res.skillId);
                synthesizedProgress.push(t(
                  res.kind === 'updated' ? 'process.skill.import_updated' : 'process.skill.import_created',
                  { name: res.name || res.skillId },
                ));
              } else {
                log.warn(`rejected inline import skill container skill=${skillId}: ${res.error || 'unknown'}`);
                synthesizedProgress.push(t('process.skill.metadata_rejected'));
              }
            }
          } else {
            log.warn(`rejected ${externalContainers.length} cross-skill container(s) in non-import skill chat skill=${skillId}`);
            synthesizedProgress.push(t('process.skill.metadata_rejected'));
          }
        }
        if (written.length) log.info(`skill=${skillId} wrote ${written.length} file(s): ${JSON.stringify(written)}`);
        // Auto-rename any skill whose SKILL.md `name:` differs from its
        // current dir-id. Yields `skill_renamed` events so the renderer
        // can switch the active edit chat to the new id transparently.
        // Built-in renames are skipped — git-tracked dir, dual-write would
        // also need to rename src and data trees plus migrate user chat dirs.
        if (skill.source === 'custom') {
          for (const sid of skillsTouchingMd) {
            const newId = await _renameSkillByFrontmatterIfNeeded(sid, () => !!opts.abortSignal?.aborted || getActiveUserId() !== userId);
            if (newId && newId !== sid) {
              if (sid === currentSkillId) currentSkillId = newId;
              const evt = {
                type: 'event',
                event: { stream: 'skill_renamed', data: { oldId: sid, newId } },
              };
              processItems.push({ type: 'event', event: evt.event });
              yield evt;
            }
          }
        }
        if (_hasSkillMetadataUpdate(metadataUpdate)) {
          const metaRes = await applySkillMetadataForEdit(
            currentSkillId,
            metadataUpdate,
            { isCancelled: () => !!opts.abortSignal?.aborted || getActiveUserId() !== userId },
          );
          if (metaRes.ok) {
            updatedMetadata = true;
            if (metaRes.written && !written.includes('SKILL.md')) {
              written.push('SKILL.md');
              synthesizedProgress.push(t('process.skill.metadata_updated'));
            }
            if (metaRes.skillId !== currentSkillId) {
              const evt = {
                type: 'event',
                event: { stream: 'skill_renamed', data: { oldId: currentSkillId, newId: metaRes.skillId } },
              };
              processItems.push({ type: 'event', event: evt.event });
              yield evt;
              currentSkillId = metaRes.skillId;
            }
          } else {
            log.warn(`rejected metadata update skill=${currentSkillId}`);
            synthesizedProgress.push(t('process.skill.metadata_rejected'));
          }
        }
        if (skill.source === 'custom' && (
          written.length > 0
          || updatedMetadata
          || usedImportDraftAsSkill
          || processedExternalContainers
        )) {
          clearSkillImportDraftMarkerSync(currentSkillId);
        }
        finalText = _skillEditMutationFinalText({
          extracted,
          wroteFiles: written.length > 0,
          updatedMetadata,
          createdSkills,
          sawMutationProtocol,
        });
        event = { type: 'final', text: finalText, written, ...(createdSkills.length ? { created: createdSkills } : {}) };
      } else if (etype === 'error') {
        errMsg = `Model response failed: ${event.text || 'unknown'}`;
      }

      for (const text of synthesizedProgress) {
        if (processItems.length < MAX_SKILL_PROCESS_ITEMS) {
          processItems.push({ type: 'progress', text });
        }
        yield { type: 'progress', text };
      }

      if (processItems.length < MAX_SKILL_PROCESS_ITEMS) {
        if (etype === 'progress' && event.text) {
          processItems.push({ type: 'progress', text: event.text });
        } else if (etype === 'event') {
          const inner = event.event || {};
          if (inner.stream && inner.stream !== 'assistant') {
            processItems.push({ type: 'event', event: inner });
          }
        }
      }
      yield event;
    }

  } catch (err) {
    log.error('stream failed:', err);
    const msg = (err as Error).message || String(err);
    errMsg = `Model response failed: ${msg}`;
    yield { type: 'error', text: msg };
  } finally {
    // Must live in finally: on user abort the IPC layer breaks out of the
    // for-await, which triggers `return()` on this generator — bypassing any
    // append placed after the loop. Keeping it here covers normal finish,
    // caught errors, and abort-driven returns alike.
    const hadProcessItems = processItems.length > 0;
    ensureEditChatRuntimeProcessItem(processItems, runStartedAt, {
      aborted: opts.abortSignal?.aborted,
      errored: !!errMsg,
    });
    const saved = sanitizeEditChatCommentaryProcessItems(
      processItems,
      (text) => _visibleInlineSkillEditText(text, skillId),
    );
    try {
      if (finalText !== null) {
        await _appendSkillChatMessage(userId, skillId,
          { time: nowIso(), role: 'assistant', content: finalText, ...(saved ? { process: saved } : {}) });
        _rememberSkillChatSession(userId, skillId, sessionId);
      } else if (errMsg) {
        const partial = _visibleInlineSkillEditText(streamingText, skillId).trim();
        const content = partial ? `${partial}\n\n${errMsg}` : errMsg;
        // A reopened chat keeps Retry on a failed reply, as Agent edit chats do.
        const failed = directImportMetadataOnly || !opts.abortSignal?.aborted;
        await _appendSkillChatMessage(userId, skillId,
          { time: nowIso(), role: 'assistant', content, ...(failed ? { failed: true } : {}), ...(saved ? { process: saved } : {}) });
      } else if (waitingForInput && !opts.abortSignal?.aborted) {
        await _appendSkillChatMessage(userId, skillId,
          { time: nowIso(), role: 'assistant', content: '', process: saved });
        _rememberSkillChatSession(userId, skillId, sessionId);
      } else if (streamingText.trim() || hadProcessItems || directImportMetadataOnly) {
        const partial = _visibleInlineSkillEditText(streamingText, skillId).trim();
        const content = partial
          ? `${partial}\n\n(reply interrupted)`
          : '(reply interrupted)';
        await _appendSkillChatMessage(userId, skillId,
          { time: nowIso(), role: 'assistant', content, ...(directImportMetadataOnly ? { failed: true } : {}), ...(saved ? { process: saved } : {}) });
      }
    } catch (e) {
      log.warn(`persist skill chat assistant failed skill=${skillId}: ${(e as Error).message}`);
    }
  }
}
