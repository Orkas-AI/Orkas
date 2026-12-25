/**
 * File-scoped tools injected into every main-conv runner.
 *
 *   - `read_files`    — read one or more files through a `paths` array. Each
 *                       item may carry an exact tagged line/character range;
 *                       `metadata_only` prepares rich-document extraction and
 *                       returns metadata for every path without file bodies.
 *                       Ordinary unbounded reads are token-budgeted and return
 *                       a continuation range instead of spilling to Result Store.
 *   - `search_files`  — locate files by name/glob across the current
 *                       conversation's attachment dir + active workspace.
 *                       Never triggers extract; `total_chars` is included
 *                       only when the cache already has it.
 *   - `grep_files`    — cross-file text search in that same scanned scope.
 *                       text/md/code → direct; PDF/modern Office → extract
 *                       (cached); image and unsupported legacy Office skipped.
 *
 * Scope is enforced via `util/path-sandbox.isPathAllowed`: path-taking tools
 * first verify the target falls under the active workspace, chat attachments,
 * caller-provided extra roots, or the current session's read-only tool-results
 * directory.
 * Paths outside that set return an explicit E_PATH_OUT_OF_SCOPE error.
 *
 * These tools do NOT require localExec permission — they only read from
 * paths visible to the current conv. Permission-gated tools (bash,
 * write_file) live in local-tools.ts.
 */

import { lookupSkillRuntimeRef } from './skill-runtime-ref';
import { parameterError } from '../../../../bin/tool-parameter-errors.cjs';
import { fileFailure, type FileFailureDiagnostic } from '../../../core-agent/src/tools/file-diagnostics';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileSystemForPath } from '../../util/user-file-fs';

import type { AgentTool, ProgramSourceLoader, ToolContext, ToolObservations, ToolResult } from '#core-agent';
import { createLogger } from '../../logger';
import {
  statFile,
  readRange,
  readImageAsJpeg,
  imagePreview,
  readArchiveSource,
  readArchiveRange,
  getExtractedText,
  getCachedMeta,
  kindOf,
  isRichDocument,
  NON_TEXT_FILE_EXTENSIONS,
  NoTextError,
  resolveTextEncoding,
  TextEncodingMismatchError,
  UnsupportedFileKindError,
  type FileMeta,
} from '../../features/file_indexer';
import { ZipReadError } from '../../util/zip-reader';
import { userMarketplaceSkillsDir, userSkillsDir } from '../../paths';
import { chatAttachmentDirForConversation } from '../../util/project-layout';
import { getWorkspacePath, workspaceAccessError } from '../../features/user_workspace';
import { isPathAllowed, resolveSandboxRoot } from '../../util/path-sandbox';
import { localAccessAllowsOutsideWorkspace, localAccessRequiresSensitiveApproval } from '../../features/permissions';
import { locationOnlyRead, sensitivePathReasons } from '../../features/local_access_policy';
import { withApprovalProgress } from './approval-timing';
import { requestBashDecision } from './bash-permissions';
import { macosTccSensitivePath } from '../../util/macos-tcc';
import { parseSkillPath } from '../../features/expert_signals/skill_path';
import { isSkillEnabled } from '../../features/component_enabled';
import { recordRead } from './read-tracker';
import { issueFileRevision } from './file-revision';
import { fileToolReadPath, formatSearchFileResults, type SearchFileHit } from './search-file-result';
import { formatGrepFileResults, formatGrepSnippet, type GrepHit } from './grep-file-result';
import { logErrorRef, logPathRef, maskId } from '../../util/log-redact';
import {
  estimateToolResultTokens,
  inlineResultTokenBudget,
} from '../../util/tool-result-cap';
import {
  openSkillReadRoots,
  SKILL_RUNTIME_REQUIREMENTS_READ_PRELUDE,
  type SkillRuntimeBinding,
} from './skill-registry';
import {
  fallbackDirectoryExcluded,
  fallbackFileExcluded,
  grepRepository,
  collectRepositoryGlobPaths,
  visitRepositoryFiles,
  createRepositorySearchBudget,
  createRepositoryRegexMatcher,
  readIgnoreScope,
  createDirectoryIgnoreMatcher,
  type IgnoreScope,
} from './repository-search';

const log = createLogger('file-tools');

// ── Tunables ──────────────────────────────────────────────────────────────

/** Expensive document extraction has a separate bound from repository text searches. */
const MAX_EXTRACT_FILES = 2000;

/** Max results returned by search_files per call. */
const MAX_SEARCH_RESULTS = 200;
// Filename search counts matches beyond its top-K display. Bound the extra
// identity memory required only by overlapping roots (approximate JS storage,
// not the native walk's independent time budget).
const MAX_SEARCH_PATH_TRACKING_BYTES = 24 * 1024 * 1024;

/** Max matches returned by grep_files per call. */
const MAX_GREP_MATCHES = 200;

/** grep_files yields to the event loop every N files scanned so a large text
 *  bucket can't stall the main process (reads are async; this also caps the
 *  CPU-burst between awaits). */
const GREP_YIELD_EVERY = 64;

/** Concurrent extract workers in grep_files. Rich-document cache miss path. */
const GREP_EXTRACT_CONCURRENCY = 4;

/** On-demand invocation facts; paths stay in the host's existing sandbox env. */
export function renderSkillExecutionReadPrelude(ref: string, platform: NodeJS.Platform = process.platform): string {
  const windows = platform === 'win32';
  const quotedRef = `'${ref.replace(/'/g, windows ? "''" : "'\"'\"'")}'`;
  const command = windows
    ? `& "$env:ORKAS_NODE" "$env:ORKAS_PC_DIR/bin/run-skill.cjs" ${quotedRef}`
    : `"$ORKAS_NODE" "$ORKAS_PC_DIR/bin/run-skill.cjs" ${quotedRef}`;
  const attributeRef = ref.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return `<skill-runtime execution_ref="${attributeRef}">The host has already bound it to this Skill for the current run. Invoke a packaged script with this command template:\n`
    + `\`\`\`${windows ? 'powershell' : 'sh'}\n${command} <script-basename> -- <args...>\n\`\`\`\n</skill-runtime>`;
}

// ── Opts + scope ─────────────────────────────────────────────────────────

export interface FileToolsOpts {
  userId: string;
  /** Maximum exact UTF-8 body size returned by one raw_text call. The normal
   * final-result boundary separately keeps direct calls out of model context
   * when the returned JSON exceeds the inline budget. */
  rawTextMaxBytes?: number;
  /** Current conversation id. Scopes file tools to this cid's attachment
   *  dir (in addition to the user's active workspace). Omitted = no
   *  attachment scope (workspace-only). */
  cid?: string;
  /** Acting agent identity — used to label sensitive-path approval prompts.
   *  Display falls back to agentId, then a generic label. Omitted for the
   *  commander / ad-hoc runs. */
  agentId?: string;
  agentName?: string;
  /** Extra absolute directory roots to allow on top of workspace + attachment.
   *  Read AND write are permitted under these roots — used by per-skill edit
   *  chats to expose the skill dir for the `<<<skill-file>>>` tooling. */
  extraRoots?: readonly string[];
  /** Read-only extra roots: path-taking file tools (read_files)
   *  can see these, but write-side tools (edit_file / write_file
   *  / bash / create_pdf / generate_image) cannot mutate
   *  paths inside. Used by the group-chat commander to inspect agent.json /
   *  built-in agents / skill specs without giving direct-write access — the
   *  `<agent>` / `<skill>` containers are the only sanctioned mutation
   *  channels for those resources, and a sandbox-level lock keeps the LLM
   *  honest even when its prompt strays. */
  readOnlyExtraRoots?: readonly string[];
  /** Resolved read-only roots skipped by search_files without a root.
   * This never grants access or removes a workspace, attachment or editable root. */
  explicitSearchRoots?: ReadonlySet<string>;
  /** Mutable read-only roots granted after runner construction by a trusted
   * rich-message resolver. Never populated from raw model/renderer paths. */
  runtimeReadOnlyRoots?: readonly string[];
  /** Run-scoped logical Skill paths collected from the exact prompt render.
   * Values are host-created only; the model can reference them as
   * `@skill/<ref>` or `@skill/<ref>/<relative-path>`. */
  skillRuntimeBindings?: ReadonlyMap<string, SkillRuntimeBinding>;
  /** Session-scoped persisted tool-result root. It is visible for path scope
   *  checks but generic read_files must never use it; retrieval is only through
   *  tool_result. */
  toolResultsRoot?: string;
  /** Project id of the current conversation, when it belongs to one.
   *  Threaded through from group_chat at runTurn so workspace resolution
   *  picks up the project-scoped selection (per CLAUDE.md projects feature).
   *  Empty / missing → default-scope workspace. */
  projectId?: string;
  /** Fires when `read_files` resolves to a SKILL.md path under one of the
   *  three skill roots (System A.custom / A.platform / B). Bus collects
   *  per turn for the `skill_invoked` signal. Pure callback — exceptions
   *  swallowed, never blocks the tool result. */
  onSkillInvoked?: (skill_id: string, system: 'A.custom' | 'A.platform' | 'B', trigger: 'read_file') => void;
}

/** Assemble the allowed-roots list for the current (uid, cid). File-tools
 *  read side: workspace + attachment + extraRoots + readOnlyExtraRoots. */
function allowedRoots(opts: FileToolsOpts): string[] {
  const roots: string[] = [];
  try {
    const ws = getWorkspacePath(opts.userId, opts.projectId, opts.cid);
    if (ws) roots.push(ws);
  } catch (err) { log.warn('resolve workspace failed', { user_id: maskId(opts.userId), project_id: maskId(opts.projectId), error: logErrorRef(err) }); }
  if (opts.cid) {
    try { roots.push(chatAttachmentDirForConversation(opts.userId, opts.cid)); }
    catch (err) { log.warn('resolve attachment dir failed', { user_id: maskId(opts.userId), cid: maskId(opts.cid), error: logErrorRef(err) }); }
  }
  if (opts.extraRoots?.length) {
    for (const r of opts.extraRoots) if (r) roots.push(r);
  }
  if (opts.readOnlyExtraRoots?.length) {
    for (const r of opts.readOnlyExtraRoots) if (r) roots.push(r);
  }
  if (opts.runtimeReadOnlyRoots?.length) {
    for (const r of opts.runtimeReadOnlyRoots) if (r) roots.push(r);
  }
  if (opts.skillRuntimeBindings?.size) {
    for (const binding of opts.skillRuntimeBindings.values()) {
      if (binding.root) roots.push(binding.root);
    }
  }
  // A binding is normally indexed by both display name and id, and Runner
  // also supplies its roots to the read-only lane. Collapse those aliases so
  // every path gate performs one containment check per physical root, not one
  // per logical alias.
  const seen = new Set<string>();
  return roots.filter((root) => {
    const key = path.resolve(root);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function resolveAbs(ctx: ToolContext, p: string): string {
  return path.resolve(ctx.workingDir ?? '.', p);
}

type RequestedPathResolution =
  | { abs: string; displayPath: string; skillRef?: string; error?: never; diagnostic?: never }
  | { abs?: never; displayPath?: never; skillRef?: never; error: string; diagnostic?: FileFailureDiagnostic };

/** Resolve the virtual Skill namespace before the ordinary cwd resolver. The
 * final containment check is the same symlink-safe guard used by all file
 * tools, so a reference file cannot escape its bound Skill root. */
function resolveRequestedPath(
  opts: FileToolsOpts,
  ctx: ToolContext,
  requestedPath: string,
  behavior: { bareSkillRefTarget?: 'entry' | 'root' } = {},
): RequestedPathResolution {
  if (!requestedPath.startsWith('@skill/')) {
    return { abs: resolveAbs(ctx, requestedPath), displayPath: requestedPath };
  }
  if (requestedPath.includes('\0') || requestedPath.includes('\\')) {
    return { error: errText('E_SKILL_REF_INVALID', 'Skill references must use forward slashes and cannot contain NUL bytes.') };
  }

  const tail = requestedPath.slice('@skill/'.length);
  const slash = tail.indexOf('/');
  const ref = (slash >= 0 ? tail.slice(0, slash) : tail).trim();
  const relative = slash >= 0 ? tail.slice(slash + 1) : '';
  const lookup = lookupSkillRuntimeRef(ref, opts.skillRuntimeBindings);
  if (lookup.error) return { error: lookup.error, diagnostic: lookup.diagnostic };
  const binding = lookup.binding!;

  const segments = relative ? relative.split('/') : [];
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) {
    return { error: errText('E_SKILL_REF_INVALID', 'Skill-relative paths cannot contain empty, ".", or ".." segments.') };
  }
  const bareTarget = behavior.bareSkillRefTarget === 'root' ? binding.root : binding.entry;
  const abs = relative ? path.resolve(binding.root, ...segments) : path.resolve(bareTarget);
  if (!isPathAllowed(abs, [binding.root])) {
    return {
      error: errText(
        'E_SKILL_PATH_OUT_OF_SCOPE',
        `the requested Skill file resolves outside @skill/${ref}; use only files inside that Skill.`,
      ),
    };
  }
  return { abs, displayPath: requestedPath, skillRef: ref };
}

/** Keep a run-scoped Skill address logical in every model-visible result.
 * Internal scope checks and extraction still use the canonical filesystem
 * path; only the returned address is rewritten. */
function displayDescendantPath(abs: string, rootAbs: string, rootDisplayPath: string): string {
  if (!rootDisplayPath.startsWith('@skill/')) return abs;
  const relative = path.relative(rootAbs, abs);
  if (!relative) return rootDisplayPath;
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return rootDisplayPath;
  return `${rootDisplayPath.replace(/\/$/, '')}/${relative.split(path.sep).join('/')}`;
}

function displayErrorMessage(err: unknown, abs: string, displayPath: string): string {
  const message = err instanceof Error ? err.message : String(err);
  return abs === displayPath ? message : message.split(abs).join(displayPath);
}

/** True when a successfully-read path is part of the portable skill
 * instruction surface: the skill body itself, or any document below its
 * `references/` tree. This is deliberately structural rather than tied to
 * Orkas source attribution — system, custom, marketplace, agent-owned,
 * package, and global skills all use the same on-disk protocol.
 *
 * Access control has already admitted the path before this classification is
 * used, so recognizing a document never widens the model's readable scope. */
export function isPortableSkillDocumentPath(absPath: string): boolean {
  if (!absPath) return false;
  const abs = path.resolve(absPath);
  if (path.basename(abs) === 'SKILL.md') return true;

  let cursor = path.dirname(abs);
  while (true) {
    if (path.basename(cursor) === 'references') {
      const skillBody = path.join(path.dirname(cursor), 'SKILL.md');
      try {
        if (fileSystemForPath(skillBody).statSync(skillBody).isFile()) return true;
      } catch { /* this references/ directory does not belong to a skill */ }
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) return false;
    cursor = parent;
  }
}

function pdfExtractionAttributes(meta: FileMeta | null, standalone = true): string[] {
  const attrs = meta?.extractionEmpty ? ['extraction="empty_pages"'] : [];
  const coverage = meta?.pdfPagesWithoutText;
  if (coverage) {
    attrs.push(`no_text_pages="${coverage.ranges}"`);
    if (standalone) attrs.push('visual_tool="pdf_render"');
    if (coverage.truncated) attrs.push('no_text_pages_truncated="true"');
  }
  return attrs;
}

/** Prefix each line with its 1-based absolute line number + tab (compact
 *  `cat -n` style; no padding, to keep it token-cheap). `startLine` is the
 *  number of the slice's first line, so a mid-file slice still shows true line
 *  numbers. The `<n>\t` prefix is a DISPLAY annotation — NOT part of the file —
 *  so `edit_file` old_string must omit it. Returns the numbered text plus the
 *  last line number shown (for the `lines="a-b"` header). */
function addLineNumbers(text: string, startLine: number, showNumbers = true): { text: string; lastLine: number } {
  if (text === '') return { text: '', lastLine: startLine };
  const endsWithNewline = text.endsWith('\n');
  const lines = text.split('\n');
  if (endsWithNewline) lines.pop(); // drop the '' that trails a final newline
  if (!showNumbers) return { text, lastLine: startLine + lines.length - 1 };
  const numbered = lines.map((line, i) => `${startLine + i}\t${line}`).join('\n');
  const lastLine = startLine + lines.length - 1;
  return { text: endsWithNewline ? `${numbered}\n` : numbered, lastLine };
}

function errText(code: string, msg: string): string {
  return `${code}: ${msg}`;
}

function fileReadBatchObservation(
  items: readonly { ok: boolean; error?: string }[],
): NonNullable<ToolObservations['fileReadBatch']> {
  const failures = items.flatMap((item, index) => {
    if (item.ok) return [];
    const code = /^([A-Z][A-Z0-9_]{1,63}):/.exec(String(item.error || '').trim())?.[1]
      || 'E_READ_FAILED';
    return [{ index, code }];
  });
  return {
    attempted: items.length,
    succeeded: items.length - failures.length,
    failed: failures.length,
    failures,
  };
}

function guardPath(opts: FileToolsOpts, abs: string): string | null {
  const roots = allowedRoots(opts);
  if (!(roots.length && isPathAllowed(abs, roots)) && !localAccessAllowsOutsideWorkspace()) {
    return errText(
      'E_PATH_OUT_OF_SCOPE',
      `path is outside the current workspace/attachment scope and the current access mode only allows workspace files: ${abs}.`,
    );
  }
  return workspaceAccessError(opts.userId, opts.projectId, opts.cid, abs);
}

async function gateSensitivePathAccess(
  opts: FileToolsOpts,
  abs: string,
  operation: string,
  ctx?: ToolContext,
): Promise<string | null> {
  if (!localAccessRequiresSensitiveApproval()) return null;
  const trustedRoots = allowedRoots(opts);
  const reasons = sensitivePathReasons(abs, 'read', { trustedRoots });
  if (!reasons.length) return null;
  const folderRead = locationOnlyRead(abs, { trustedRoots });
  const decision = await withApprovalProgress(ctx, `Waiting for user approval for ${operation}`, onWaiting => requestBashDecision({
    uid: opts.userId,
    cid: opts.cid ?? '',
    agentId: opts.agentId ?? '',
    agentName: opts.agentName ?? opts.agentId ?? '',
    command: '',
    operation,
    subject: abs,
    taskTarget: resolveSandboxRoot(abs),
    reasons,
    ...(folderRead ? { folderRead } : {}),
    onWaiting,
  }));
  if (decision !== 'deny') return null;
  return errText(
    'E_SENSITIVE_PATH_DENIED',
    `the user declined to allow ${operation} on a sensitive path: ${abs}. Do not retry or work around it.`,
  );
}

/** Scope check for path-taking read tools. Folder grants were removed:
 * workspace-vs-all-files access is controlled by the global three-mode
 * setting, and sensitive paths use the standard approval prompt. */
async function gatePathAccess(
  opts: FileToolsOpts,
  abs: string,
  operation: string,
  ctx?: ToolContext,
): Promise<string | null> {
  const denied = guardPath(opts, abs);
  if (denied) return denied;
  return gateSensitivePathAccess(opts, abs, operation, ctx);
}

function disabledSkillIdForPath(opts: FileToolsOpts, abs: string): string | null {
  const uid = opts.userId;
  if (!uid) return null;
  const roots = [userSkillsDir(uid), userMarketplaceSkillsDir(uid)];
  try { roots.push(...openSkillReadRoots(uid)); }
  catch { /* unavailable OPEN registry roots cannot be admitted for reading */ }
  for (const root of roots) {
    const rel = path.relative(path.resolve(root), path.resolve(abs));
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;
    const skillId = rel.split(path.sep)[0];
    if (skillId && !isSkillEnabled(uid, skillId)) return skillId;
  }
  return null;
}

function guardDisabledSkillAccess(opts: FileToolsOpts, abs: string): string | null {
  const skillId = disabledSkillIdForPath(opts, abs);
  if (!skillId) return null;
  return errText(
    'E_SKILL_DISABLED',
    `skill "${skillId}" is disabled for this user; re-enable it before reading or running its workflow.`,
  );
}

function isPersistedToolResultPath(opts: FileToolsOpts, abs: string): boolean {
  return !!opts.toolResultsRoot && isInsideRoot(opts.toolResultsRoot, abs);
}

/** Non-interactive eligibility for the existing generic read-tool hint.
 * Reuse the actual read scope and deterministic exclusions, without requesting
 * sensitive-path approval or promising that a later file access will succeed. */
export function canRecommendGenericFileRead(opts: FileToolsOpts, abs: string): boolean {
  try {
    return !guardPath(opts, abs) && !guardDisabledSkillAccess(opts, abs) && !isPersistedToolResultPath(opts, abs);
  } catch (err) {
    log.warn('generic file-read hint scope unavailable', { user_id: maskId(opts.userId), error: logErrorRef(err) });
    return false;
  }
}

/** Build the host-owned reader for run_program(path). It intentionally reuses
 * the exact file-tool scope, sensitive-path, disabled-Skill, and persisted
 * result guards instead of letting the isolated runtime read the filesystem. */
export function createProgramSourceLoader(opts: FileToolsOpts): ProgramSourceLoader {
  return async (requestedPath, ctx, maxSourceChars) => {
    const resolved = resolveRequestedPath(opts, ctx, requestedPath);
    if (resolved.error) {
      return { status: 'denied', code: 'E_PROGRAM_SOURCE_PATH', reason: resolved.error };
    }
    const { abs, displayPath } = resolved;
    const scopeError = await gatePathAccess(opts, abs, `execute JavaScript source ${displayPath}`, ctx);
    if (scopeError) {
      return { status: 'denied', code: 'E_PROGRAM_SOURCE_DENIED', reason: scopeError };
    }
    const disabledSkillError = guardDisabledSkillAccess(opts, abs);
    if (disabledSkillError) {
      return { status: 'denied', code: 'E_PROGRAM_SOURCE_DENIED', reason: disabledSkillError };
    }
    if (isPersistedToolResultPath(opts, abs)) {
      return {
        status: 'denied',
        code: 'E_PROGRAM_SOURCE_DENIED',
        reason: errText(
          'E_TOOL_RESULT_REF_REQUIRED',
          'Persisted tool results cannot be executed by path.',
        ),
      };
    }

    try {
      const stat = await fileSystemForPath(abs).promises.stat(abs);
      if (!stat.isFile()) {
        return {
          status: 'denied',
          code: 'E_PROGRAM_SOURCE_NOT_FILE',
          reason: `${displayPath} is not a regular file.`,
        };
      }
      // UTF-8 can occupy at most four bytes per code point. Reject before a
      // read when the file cannot possibly fit, then enforce the exact JS
      // character limit after decoding.
      if (stat.size > maxSourceChars * 4) {
        return {
          status: 'denied',
          code: 'E_PROGRAM_SOURCE_LIMIT',
          reason: `Program source exceeds the ${maxSourceChars}-character limit.`,
        };
      }
      const bytes = await fileSystemForPath(abs).promises.readFile(abs);
      let source: string;
      try {
        // Keep a UTF-8 BOM as U+FEFF so re-encoding the evaluated source has
        // the exact same bytes and the execution hash can match the artifact.
        source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
      } catch {
        return {
          status: 'denied',
          code: 'E_PROGRAM_SOURCE_ENCODING',
          reason: `${displayPath} must contain valid UTF-8 JavaScript source.`,
        };
      }
      if (source.length > maxSourceChars) {
        return {
          status: 'denied',
          code: 'E_PROGRAM_SOURCE_LIMIT',
          reason: `Program source exceeds the ${maxSourceChars}-character limit.`,
        };
      }
      const hash = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
      recordRead(ctx, abs, stat, hash);
      return { status: 'completed', source, resolvedPath: abs };
    } catch (error) {
      const osCode = (error as NodeJS.ErrnoException)?.code;
      return {
        status: 'denied',
        code: osCode === 'ENOENT' || osCode === 'ENOTDIR'
          ? 'E_PROGRAM_SOURCE_NOT_FOUND'
          : osCode === 'EACCES' || osCode === 'EPERM'
            ? 'E_PROGRAM_SOURCE_PERMISSION'
            : 'E_PROGRAM_SOURCE_READ',
        reason: `${displayPath}: ${displayErrorMessage(error, abs, displayPath)}`,
      };
    }
  };
}

type ReadAddress = {
  charStart?: number;
  charEnd?: number;
  lineStart?: number;
  lineEnd?: number;
};

type ReadAddressResult =
  | { address: ReadAddress; error?: never; diagnostic?: never }
  | { address?: never; error: string; diagnostic?: FileFailureDiagnostic };

const LEGACY_READ_RANGE_KEYS = ['charStart', 'charEnd', 'lineStart', 'lineEnd'] as const;

function taggedReadRangeSchema(): Record<string, unknown> {
  return {
    type: 'object',
    additionalProperties: false,
    properties: {
      unit: {
        type: 'string',
        enum: ['line', 'char'],
        description: 'Addressing unit: line is 1-based/inclusive; char is 0-based with an exclusive end.',
      },
      start: { type: 'integer', minimum: 0, description: 'Start position in the selected unit.' },
      end: { type: 'integer', minimum: 0, description: 'End position: inclusive for line, exclusive for char.' },
    },
    required: ['unit', 'start', 'end'],
  };
}

/** Parse the one provider-visible range shape before any file read. */
function parseReadAddress(input: Record<string, unknown>): ReadAddressResult {
  const invalid = (error: string, reason: FileFailureDiagnostic['reason'], facts: Omit<FileFailureDiagnostic, 'code' | 'reason'> = {}): ReadAddressResult => ({
    error, diagnostic: { code: 'E_BAD_INPUT', reason, stage: 'input', ...facts },
  });
  const rawRange = input.range;
  if (LEGACY_READ_RANGE_KEYS.some((key) => input[key] !== undefined)) {
    return invalid('flat range fields are unsupported; use range.unit/start/end', 'range_conflict');
  }
  if (rawRange !== undefined) {
    if (!rawRange || typeof rawRange !== 'object' || Array.isArray(rawRange)) {
      return invalid('`range` must be an object with unit, start, and end', 'range_shape');
    }
    const range = rawRange as Record<string, unknown>;
    const unit = range.unit;
    const start = range.start;
    const end = range.end;
    if (unit !== 'line' && unit !== 'char') {
      return invalid('`range.unit` must be "line" or "char"', 'range_unit');
    }
    const valueType = (value: unknown): FileFailureDiagnostic['start_type'] => value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
    const rangeFacts = {
      start_present: start !== undefined, end_present: end !== undefined,
      start_type: valueType(start), end_type: valueType(end),
      start_integer: Number.isInteger(start), end_integer: Number.isInteger(end),
    };
    if (!Number.isInteger(start) || !Number.isInteger(end)) {
      return invalid('`range.start` and `range.end` must be integers', 'range_integer', rangeFacts);
    }
    const numericStart = start as number;
    const numericEnd = end as number;
    const minimumStart = unit === 'line' ? 1 : 0;
    if (numericStart < minimumStart || numericEnd < numericStart) {
      return invalid((unit === 'line'
          ? '`range` line positions must satisfy 1 <= start <= end'
          : '`range` character positions must satisfy 0 <= start <= end')
          + ` (start=${numericStart}, end=${numericEnd})`,
        'range_order', { ...rangeFacts, start_in_bounds: numericStart >= minimumStart, ordered: numericEnd >= numericStart });
    }
    return unit === 'line'
      ? { address: { lineStart: numericStart, lineEnd: numericEnd } }
      : { address: { charStart: numericStart, charEnd: numericEnd } };
  }

  return { address: {} };
}

// ── read_files item executor ──────────────────────────────────────────────

const READ_NOT_UTF8_RECOVERY = '<text-encoding-recovery>\n'
  + 'This file is not valid UTF-8, so the text below may be garbled. Do not infer meaning from garbled text. '
  + 'Read it again with `encoding` set to a likely encoding such as gb18030, big5, shift_jis or utf-16le, and check that the result reads correctly. '
  + 'If none works and most of the text below reads correctly, work from it and tell the user which parts are unreadable. '
  + 'Otherwise tell the user the file could not be decoded.\n'
  + '</text-encoding-recovery>';
const RAW_NOT_UTF8_RECOVERY = '<text-encoding-recovery>\n'
  + 'This file is not valid UTF-8. '
  + 'Read it again with `encoding` set to a likely encoding such as gb18030, big5, shift_jis or utf-16le, and check that the result reads correctly. '
  + 'If none works, read it without raw_text to see whether most of it is readable; if not, tell the user the file could not be decoded.\n'
  + '</text-encoding-recovery>';

function textEncodingMismatch(displayPath: string, encoding: string): ToolResult {
  return {
    content: errText(
      'E_TEXT_ENCODING',
      `${displayPath}: the bytes are not valid ${encoding}. Try another likely encoding, or read it without encoding to see whether most of it is readable.`,
    ),
    isError: true,
  };
}

/** Internal preparation only; page callbacks never escape read_files. */
type PreparedFileRead = ToolResult & {
  textPage?: {
    minimumTokens: number;
    render: (maxTokens: number) => ToolResult;
  };
};

function createReadFileTool(
  opts: FileToolsOpts,
  behavior: { defaultCharLimit?: number } = {},
): Omit<AgentTool, 'execute'> & {
  execute: (input: Record<string, unknown>, ctx: ToolContext) => Promise<PreparedFileRead>;
} {
  return {
    // Internal-only executor. The host exposes the aggregate read_files tool,
    // not this compatibility-shaped single-item implementation.
    name: 'read_files',
    executionMode: 'parallel',
    description:
      'Read one visible file or exact tagged range as part of read_files.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        path: { type: 'string', minLength: 1, description: 'Relative to the working directory, visible absolute, or @skill/<read-ref>[/relative-path] for an advertised Skill.' },
        range: taggedReadRangeSchema(),
      },
      required: ['path'],
    },
    async execute(input, ctx) {
      const raw = String(input.path ?? '');
      if (!raw) return { content: errText('E_BAD_INPUT', '`path` is required'), isError: true };
      const resolvedPath = resolveRequestedPath(opts, ctx, raw);
      if (resolvedPath.error) return { content: resolvedPath.error, isError: true, observations: { fileFailure: resolvedPath.diagnostic } };
      const { abs, displayPath } = resolvedPath;
      const parsedAddress = parseReadAddress(input);
      if (parsedAddress.error) {
        return {
          content: errText('E_BAD_INPUT', parsedAddress.error),
          isError: true,
          observations: { fileFailure: parsedAddress.diagnostic },
        };
      }
      const { address } = parsedAddress;
      const hasLineRange = address.lineStart !== undefined || address.lineEnd !== undefined;

      const scopeErr = await gatePathAccess(opts, abs, 'read_files', ctx);
      if (scopeErr) {
        log.warn('read_files scope reject', { user_id: maskId(opts.userId), path: logPathRef(abs) });
        return { content: scopeErr, isError: true };
      }
      const disabledSkillErr = guardDisabledSkillAccess(opts, abs);
      if (disabledSkillErr) {
        log.warn('read_files disabled skill reject', { user_id: maskId(opts.userId), path: logPathRef(abs) });
        return { content: disabledSkillErr, isError: true };
      }
      if (isPersistedToolResultPath(opts, abs)) {
        return {
          content: errText(
            'E_TOOL_RESULT_REF_REQUIRED',
            'Persisted tool results cannot be read by path. Use the ref from <persisted-output> with tool_result action="search" or action="read".',
          ),
          isError: true,
        };
      }

      let sourceStat: fs.Stats;
      try { sourceStat = fileSystemForPath(abs).statSync(abs); }
      catch (err) {
        const osCode = typeof (err as NodeJS.ErrnoException)?.code === 'string'
          ? (err as NodeJS.ErrnoException).code!
          : '';
        const detail = `${displayPath}: ${displayErrorMessage(err, abs, displayPath)}`;
        if (osCode === 'ENOENT' || osCode === 'ENOTDIR') {
          log.warn('read_files not found', {
            user_id: maskId(opts.userId),
            path: logPathRef(abs),
            os_code: osCode,
            error: logErrorRef(err),
          });
          const recovery = resolvedPath.skillRef || path.isAbsolute(raw)
            ? 'If the user supplied this exact path, ask for the correct accessible path or an attachment. '
              + (resolvedPath.skillRef
                ? 'If you inferred the path, use search_files to locate the source before asking the user.'
                : 'If you inferred the directory, try the supplied relative path in the working directory first. '
                  + 'If still missing, use search_files to locate the source without the guessed root. Ask if absent or ambiguous.')
            : 'Use search_files within the authorized scope to locate only this missing file. '
              + 'Use the returned read_path for an unambiguous match. Ask if absent or ambiguous.';
          const content = errText('E_NOT_FOUND', detail)
            + '\n\n<missing-file-recovery>\n'
            + 'Do not infer this file\'s contents. For your own earlier write, use its confirmed saved path from the successful tool result. '
            + 'Only for required inputs: ' + recovery + '\n</missing-file-recovery>';
          return { content, isError: true };
        }
        if (osCode === 'EACCES' || osCode === 'EPERM') {
          log.warn('read_files permission denied', {
            user_id: maskId(opts.userId),
            path: logPathRef(abs),
            os_code: osCode,
            error: logErrorRef(err),
          });
          return {
            content: errText(
              'E_PERMISSION_DENIED',
              `${detail}\nos_code=${osCode}\nThe operating system denied access. Do not retry automatically or treat the file as missing; ask the user to grant access or choose an accessible file.`,
            ),
            isError: true,
          };
        }
        log.warn('read_files stat failed', {
          user_id: maskId(opts.userId),
          path: logPathRef(abs),
          ...(osCode ? { os_code: osCode } : {}),
          error: logErrorRef(err),
        });
        return {
          content: errText('E_READ_FAILED', `${detail}${osCode ? `\nos_code=${osCode}` : ''}`),
          isError: true,
        };
      }

      const outerKind = kindOf(abs);
      const archiveEntry = input.archive_entry as string | undefined;
      if (archiveEntry !== undefined && outerKind !== 'archive') {
        return { content: errText('E_BAD_INPUT', 'archive_entry requires a ZIP path.'), isError: true };
      }
      const isZip = outerKind === 'archive';
      const portableSkillDocument = !isZip && isPortableSkillDocumentPath(abs);
      try {
        if (isZip && input.rawText && !archiveEntry) {
          return { content: errText('E_RAW_TEXT_UNSUPPORTED', 'List the ZIP without raw_text, then select a text file with archive_entry.'), isError: true };
        }
        if (isZip && !input.rawText && !input.metadataOnly && readFilesInlineTokenBudget(ctx) === 0) {
          return readFilesBudgetError(input.multiFileBatch === true);
        }
        const archive = isZip && (archiveEntry !== undefined || !input.metadataOnly)
          ? await withReadFilesExtractionSlot(ctx.signal, () => readArchiveSource(opts.userId, abs, archiveEntry))
          : undefined;
        const kind = archive?.meta.kind ?? outerKind;
        const fileAttrs = [`path="${displayPath}"`, `kind="${kind}"`];
        if (archiveEntry) {
          const escaped = archiveEntry.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
          fileAttrs.push(`archive_entry="${escaped}"`);
        }
        if (input.rawText === true) {
          if (kind !== 'text') {
            return {
              content: errText(
                'E_RAW_TEXT_UNSUPPORTED',
                `${displayPath}: raw_text supports plain-text files only (kind=${kind}). For PDF and Office documents including ODT, omit raw_text.`,
              ),
              isError: true,
            };
          }
          const maxBytes = Math.max(1, Math.trunc(
            opts.rawTextMaxBytes ?? 8 * 1024 * 1024,
          ));
          const size = archive?.meta.bytes ?? sourceStat.size;
          if (size > maxBytes) {
            return {
              content: errText(
                'E_RAW_TEXT_LIMIT',
                `${displayPath}: ${size} bytes exceeds the ${maxBytes}-byte raw_text limit. Read bounded ranges instead.`,
              ),
              isError: true,
            };
          }
          const bytes = archive?.data ?? await fileSystemForPath(abs).promises.readFile(abs);
          let content: string;
          // Decoded text is not the file's bytes, so it carries no hash or edit evidence.
          if (input.encoding && input.encoding !== 'utf-8') {
            const encoding = String(input.encoding);
            try {
              content = new TextDecoder(encoding, { fatal: true }).decode(bytes);
            } catch {
              return textEncodingMismatch(displayPath, encoding);
            }
            return {
              content: JSON.stringify({ path: displayPath, encoding, content, total_chars: content.length }),
              observations: archive ? undefined : {
                fileReads: [{ path: abs, charRange: [0, content.length], lineRange: [1, content.split('\n').length] }],
              },
            };
          }
          try {
            content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
          } catch {
            return {
              content: errText(
                'E_RAW_TEXT_ENCODING',
                `${displayPath}: raw_text requires valid UTF-8.\n\n${RAW_NOT_UTF8_RECOVERY}`,
              ),
              isError: true,
            };
          }
          const sourceHash = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
          if (archive) {
            return { content: JSON.stringify({ path: displayPath, content, total_chars: content.length, file_hash: sourceHash }) };
          }
          const revision = input.includeRevision === true
            ? issueFileRevision(ctx, abs, bytes.length, sourceHash)
            : undefined;
          recordRead(ctx, abs, undefined, sourceHash);
          return {
            content: JSON.stringify({
              path: displayPath,
              ...(revision ? { revision } : {}),
              content,
              total_chars: content.length,
              file_hash: sourceHash,
            }),
            observations: {
              fileReads: [{
                path: abs,
                hash: sourceHash,
                charRange: [0, content.length],
                lineRange: [1, content.split('\n').length],
              }],
            },
          };
        }

        if (input.metadataOnly === true) {
          let meta: FileMeta | null;
          if (kind === 'image') {
            meta = archive?.meta ?? null;
          } else if (archive) {
            meta = (await withReadFilesExtractionSlot(ctx.signal, () => readArchiveRange(archive, { maxContentChars: 0 }))).meta;
          } else if (kind === 'text') {
            meta = await statFile(opts.userId, abs);
          } else {
            meta = await withReadFilesExtractionSlot(ctx.signal, () => statFile(opts.userId, abs, {
              includePdfTextCoverage: kind === 'pdf',
            }));
          }
          const sourceBytes = meta?.bytes ?? sourceStat.size;
          const attrs = [
            ...fileAttrs,
            `bytes="${sourceBytes}"`,
            ...(meta?.totalChars !== undefined ? [`total_chars="${meta.totalChars}"`] : []),
            ...pdfExtractionAttributes(meta, !isZip),
          ];
          log.info('read_files metadata loaded', {
            user_id: maskId(opts.userId),
            path: logPathRef(abs),
            kind,
            bytes: sourceBytes,
            total_chars: meta?.totalChars,
            extraction_empty: !!meta?.extractionEmpty,
          });
          return { content: `<file ${attrs.join(' ')}/>` };
        }

        if (kind === 'image') {
          const img = archive
            ? await withReadFilesExtractionSlot(ctx.signal, () => imagePreview(archive.data))
            : await readImageAsJpeg(opts.userId, abs);
          const previewDimensions = `${img.width}x${img.height}`;
          const header = `<file ${fileAttrs.join(' ')} bytes="${img.bytes}" `
            + `source_dimensions="${img.sourceWidth}x${img.sourceHeight}" preview_dimensions="${previewDimensions}" `
            + `compressed="${previewDimensions} color JPEG q=70"/>`;
          log.info('read_files image loaded', {
            user_id: maskId(opts.userId),
            path: logPathRef(abs),
            kind: 'image',
            bytes: img.bytes,
          });
          return {
            content: `${header}\nImage loaded — the compressed color JPEG follows as a user-turn image.`,
            images: [{ data: img.base64, mediaType: img.mediaType }],
            observations: archive ? undefined : { imageReads: [{ path: abs, hash: img.sourceHash }] },
          };
        }

        const supportsTextPage = kind !== 'audio' && kind !== 'video' && kind !== 'legacy_office';
        if (supportsTextPage && sourceStat.isFile()
            && readFilesInlineTokenBudget(ctx, portableSkillDocument) === 0) {
          return readFilesBudgetError(input.multiFileBatch === true);
        }
        const appliesDefaultCharLimit = !hasLineRange
          && address.charStart === undefined
          && address.charEnd === undefined
          && behavior.defaultCharLimit !== undefined
          && !portableSkillDocument;
        // A first rich-document read prepares the extraction cache in this
        // same tool call. This removes the model-visible stat/read handshake
        // while retaining file_indexer's cache and extraction implementation.
        if (!archive && kind !== 'text') {
          await withReadFilesExtractionSlot(ctx.signal, () => statFile(opts.userId, abs));
        }
        const rangeOptions = {
          // The shared estimator charges at least one token per four UTF-16
          // units. No larger body can fit, even before headers and preludes.
          maxContentChars: readFilesInlineTokenBudget(ctx, portableSkillDocument) * 4,
          ...(input.encoding ? { encoding: String(input.encoding) } : {}),
          ...(hasLineRange
            ? {
              ...(address.lineStart !== undefined ? { lineStart: address.lineStart } : {}),
              ...(address.lineEnd !== undefined ? { lineEnd: address.lineEnd } : {}),
            }
            : {
              ...(address.charStart !== undefined ? { charStart: address.charStart } : {}),
              ...(address.charEnd !== undefined
                ? { charEnd: address.charEnd }
                : appliesDefaultCharLimit
                  ? { charEnd: behavior.defaultCharLimit }
                  : {}),
            }),
        };
        const result = archive
          ? await withReadFilesExtractionSlot(ctx.signal, () => readArchiveRange(archive, rangeOptions))
          : await readRange(opts.userId, abs, rangeOptions);

        // Capture the requested/default page after EOF clamping but before
        // budget clipping. File pagination alone cannot describe completeness
        // of an explicitly selected range (including a single long line).
        const requestedPageEnd = result.requestedCharEnd ?? result.range.charEnd;
        const total = result.meta.totalChars ?? 0;
        const cs = result.range.charStart;
        const revision = kind === 'text' && result.sourceHash
          ? issueFileRevision(ctx, abs, result.meta.bytes, result.sourceHash)
          : '';
        const runtimeBinding = resolvedPath.skillRef
          ? opts.skillRuntimeBindings?.get(resolvedPath.skillRef)
          : undefined;
        const isRuntimeSkillEntry = !!runtimeBinding
          && path.resolve(abs) === path.resolve(runtimeBinding.entry);
        const entryReadPrelude = isRuntimeSkillEntry
          ? String(runtimeBinding.entryReadPrelude || '').trim()
          : '';
        const runtimeRequirementsPrelude = isRuntimeSkillEntry
          && runtimeBinding.source !== 'system'
          ? SKILL_RUNTIME_REQUIREMENTS_READ_PRELUDE
          : '';
        const executionReadPrelude = isRuntimeSkillEntry
          && resolvedPath.skillRef
          && (() => {
            try { return fileSystemForPath(runtimeBinding!.root).statSync(path.join(runtimeBinding!.root, 'scripts')).isDirectory(); }
            catch { return false; }
          })()
          ? renderSkillExecutionReadPrelude(resolvedPath.skillRef)
          : '';
        const entryPrelude = [
          entryReadPrelude,
          runtimeRequirementsPrelude,
          executionReadPrelude,
          result.notUtf8 ? READ_NOT_UTF8_RECOVERY : '',
        ].filter(Boolean).join('\n\n');
        const extractionAttrs = pdfExtractionAttributes(result.meta, !isZip);
        const renderPage = (body: string, includePrelude = true) => {
          const ce = cs + body.length;
          const requestComplete = ce === requestedPageEnd;
          const readStatus = requestComplete ? 'complete' : body.length === 0 ? 'unread' : 'partial';
          // Resume a clipped Skill request within the same requested range;
          // its next result will be bounded by the then-current allowance.
          const nextEnd = portableSkillDocument && ce < requestedPageEnd
            ? requestedPageEnd : Math.min(total, ce + READ_FILES_DEFAULT_SLICE_CHARS);
          // Number the lines for display (the model thinks in lines for code);
          // char offsets remain the addressing/paging unit.
          // Extracted line numbers can conflict with worksheet addresses.
          const { text: numberedContent, lastLine } = addLineNumbers(body, result.startLine, kind !== 'spreadsheet');
          const attrs = [
            ...fileAttrs,
            `total_chars="${total}"`,
            `covered="${cs}-${ce}"`,
            `lines="${result.startLine}-${lastLine}"`,
            `request_complete="${requestComplete}"`,
            `read_status="${readStatus}"`,
            ...(ce < requestedPageEnd
              ? [`remaining_request_range="char:${ce}-${requestedPageEnd}"`]
              : []),
            ...(ce < total ? [
              'has_more="true"',
              `next_range="char:${ce}-${nextEnd}"`,
            ] : ['has_more="false"']),
            ...(result.sourceHash ? [`file_hash="${result.sourceHash}"`] : []),
            ...(revision ? [`revision="${revision}"`] : []),
            ...(result.encoding ? [`encoding="${result.encoding}"`] : []),
            ...extractionAttrs,
          ];
          const header = `<file ${attrs.join(' ')}>`;
          const fileBlock = `${header}\n${numberedContent}\n</file>`;
          return {
            content: includePrelude && entryPrelude ? `${entryPrelude}\n\n${fileBlock}` : fileBlock,
            lastLine,
          };
        };
        const completePage = renderPage(result.content);
        const documentFlag = portableSkillDocument ? { verbatimDocument: true } : {};
        // An unread receipt carries a continuation but neither entry instructions
        // nor read/OCC evidence. Reserve it before allocating body space.
        const minimum: ToolResult = {
          content: renderPage('', false).content,
          ...documentFlag,
        };
        const completeTokens = estimateToolResultTokens(completePage.content);
        const receiptTokens = estimateToolResultTokens(minimum.content);
        const finishPage = (body: string, page: ReturnType<typeof renderPage>): ToolResult => {
          const ce = cs + body.length;
          const { lastLine } = page;
          log.info('read_files loaded', {
            user_id: maskId(opts.userId),
            path: logPathRef(abs),
            kind,
            covered_start: cs,
            covered_end: ce,
            total_chars: total,
            start_line: result.startLine,
            end_line: lastLine,
            ...(result.encoding ? { encoding: result.encoding } : {}),
            ...(result.notUtf8 ? { not_utf8: true } : {}),
          });
          // A ZIP listing or member is not the outer file's content. Do not
          // merge its cursor with other members or establish an edit baseline.
          if (isZip) return { content: page.content };
          // skill_invoked attribution: when the LLM reads a SKILL.md body through
          // read_files, the body is the progressive-disclosure "use this skill"
          // signal (per Claude Code conventions). Emit AFTER the successful
          // text read — image / rich-document SKILL.md is not a real shape.
          if (opts.onSkillInvoked) {
            const runtimeParsed = isRuntimeSkillEntry
              ? {
                skill_id: runtimeBinding!.id,
                system: runtimeBinding.source === 'custom'
                  ? 'A.custom' as const
                  : runtimeBinding.source === 'builtin' || runtimeBinding.source === 'platform'
                    ? 'A.platform' as const
                    : 'B' as const,
              }
              : null;
            const parsed = runtimeParsed || parseSkillPath(abs, opts.userId);
            if (parsed) {
              try { opts.onSkillInvoked(parsed.skill_id, parsed.system, 'read_file'); }
              catch (err) { log.warn('onSkillInvoked callback failed', { error: logErrorRef(err) }); }
            }
          }
          // Stamp the read-state baseline so a later edit_file accepts an edit
          // built on these bytes (read-before-edit) and rejects it if the file
          // changed since (OCC). See read-tracker.ts. A decoded page is not the
          // file's bytes: an edit built on it would rewrite the source as UTF-8.
          if (!result.encoding) recordRead(ctx, abs, undefined, result.sourceHash);
          return {
            content: page.content,
            // Skill pages retain the shared policy's wider inline ceiling.
            ...documentFlag,
            observations: {
              fileReads: [{
                path: abs,
                ...(result.sourceHash ? { hash: result.sourceHash } : {}),
                charRange: [cs, ce],
                lineRange: [result.startLine, lastLine],
                ...(!resolvedPath.skillRef && ce > cs ? {
                  pagination: {
                    sourceVersion: result.sourceVersion,
                    displayPath,
                    totalChars: total,
                    requestedEnd: requestedPageEnd,
                    pageChars: READ_FILES_DEFAULT_SLICE_CHARS,
                    ...(result.encoding ? { encoding: result.encoding } : {}),
                  },
                } : {}),
              }],
            },
          };
        };
        return {
          content: completePage.content,
          ...documentFlag,
          textPage: {
            minimumTokens: Math.min(completeTokens, receiptTokens),
            render: (maxTokens) => {
              if (completeTokens <= maxTokens) {
                return finishPage(result.content, completePage);
              }
              // Search only a budget-bounded prefix of the already-read text.
              let low = 0;
              let high = Math.min(result.content.length, Math.max(0, Math.floor(maxTokens * 4)));
              while (low < high) {
                const mid = Math.ceil((low + high) / 2);
                if (estimateToolResultTokens(renderPage(result.content.slice(0, mid)).content) <= maxTokens) low = mid;
                else high = mid - 1;
              }
              if (low > 0 && low < result.content.length
                && result.content.charCodeAt(low - 1) >= 0xD800 && result.content.charCodeAt(low - 1) <= 0xDBFF
                && result.content.charCodeAt(low) >= 0xDC00 && result.content.charCodeAt(low) <= 0xDFFF) low--;
              if (low === 0) {
                if (receiptTokens <= maxTokens) return minimum;
                return readFilesBudgetError(input.multiFileBatch === true);
              }
              const body = result.content.slice(0, low);
              return finishPage(body, renderPage(body));
            },
          },
        };
      } catch (err) {
        ctx.signal?.throwIfAborted();
        if (err instanceof ZipReadError) {
          return { content: errText(err.code, err.message), isError: true };
        }
        if (err instanceof TextEncodingMismatchError) {
          log.info('read_files encoding rejected', { user_id: maskId(opts.userId), path: logPathRef(abs), encoding: err.encoding });
          return textEncodingMismatch(displayPath, err.encoding);
        }
        if (err instanceof NoTextError) {
          log.warn('read_files no text', { user_id: maskId(opts.userId), path: logPathRef(abs) });
          const hint = err.kind === 'audio' || err.kind === 'video' ? ' Use metadata_only=true for file metadata.' : '';
          return { content: errText('E_NO_TEXT', `${displayPath}: ${err.kind} has no text representation${hint}`), isError: true };
        }
        if (err instanceof UnsupportedFileKindError) {
          log.warn('read_files unsupported kind', { user_id: maskId(opts.userId), path: logPathRef(abs), kind: err.kind });
          return {
            content: errText(
              'E_UNSUPPORTED_FILE',
              `${displayPath}: ${err.kind} cannot be read by the model. Convert it to .docx/.xlsx/.pptx and attach again.`,
            ),
            isError: true,
          };
        }
        const msg = displayErrorMessage(err, abs, displayPath);
        log.warn('read_files failed', { user_id: maskId(opts.userId), path: logPathRef(abs), error: logErrorRef(err) });
        return { content: errText('E_READ_FAILED', msg), isError: true };
      }
    },
  };
}

const READ_FILES_MAX_ITEMS = 12;
const READ_FILES_DEFAULT_SLICE_CHARS = 24_000;
const READ_FILES_EXTRACT_CONCURRENCY = 2;
let readFilesActiveExtractions = 0;
const readFilesExtractionWaiters = new Set<() => void>();

async function withReadFilesExtractionSlot<T>(signal: AbortSignal | undefined, work: () => Promise<T>): Promise<T> {
  signal?.throwIfAborted();
  if (readFilesActiveExtractions >= READ_FILES_EXTRACT_CONCURRENCY) {
    await new Promise<void>((resolve, reject) => {
      const admit = () => {
        signal?.removeEventListener('abort', cancel);
        resolve();
      };
      const cancel = () => {
        readFilesExtractionWaiters.delete(admit);
        reject(signal?.reason);
      };
      readFilesExtractionWaiters.add(admit);
      signal?.addEventListener('abort', cancel, { once: true });
    });
  } else {
    readFilesActiveExtractions++;
  }
  try {
    signal?.throwIfAborted();
    const result = await work();
    signal?.throwIfAborted();
    return result;
  } finally {
    const next = readFilesExtractionWaiters.values().next().value;
    if (next) {
      readFilesExtractionWaiters.delete(next);
      next();
    } else {
      readFilesActiveExtractions--;
    }
  }
}

function readFilesBudgetError(multiFileBatch: boolean): ToolResult {
  return {
    content: errText('E_READ_BUDGET', multiFileBatch
      ? 'Insufficient inline space for a file receipt. Retry in a later call or read fewer files.'
      : 'The file receipt does not fit in the remaining context. If it still does not fit after context preparation, use a model with a larger context window.'),
    isError: true,
  };
}

function readFilesInlineTokenBudget(ctx: ToolContext, verbatimDocument = false): number {
  return inlineResultTokenBudget(ctx.state, verbatimDocument);
}

/** Retain one bounded, structured failure through both read envelopes. */
function readBatchFailure(results: readonly ToolResult[], inputFailure?: FileFailureDiagnostic): Pick<ToolObservations, 'fileFailure'> {
  if (inputFailure) return { fileFailure: inputFailure };
  const index = results.findIndex(result => result.observations?.fileFailure);
  return index < 0 ? {} : {
    fileFailure: { ...results[index].observations!.fileFailure!, item_index: index },
  };
}

/** Unified one-or-many reader. It deliberately delegates every item to the
 * same internal reader so scope checks, rich-file handling,
 * line-number rendering, skill attribution, and OCC stamps stay identical. */
export function createReadFilesTool(opts: FileToolsOpts): AgentTool {
  // Ordinary batch reads default to a bounded slice. Portable skill documents
  // use their wider shared allowance. The delegated reader classifies them
  // after the access gate and reports explicit ranges when pagination is needed.
  const readFile = createReadFileTool(opts, { defaultCharLimit: READ_FILES_DEFAULT_SLICE_CHARS });
  return {
    name: 'read_files',
    executionMode: 'parallel',
    description:
      'Read one or more existing files. Use ranges for structure or samples. PDF and Office files, including ODT, extract when raw_text is omitted. Audio/video need metadata_only. read_status: unread, partial or complete (clamped to EOF). Finish pages with remaining_request_range, paginate with has_more/next_range.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        paths: {
          type: 'array',
          minItems: 1,
          maxItems: READ_FILES_MAX_ITEMS,
          description: `At most ${READ_FILES_MAX_ITEMS} files per call. Split larger batches.`,
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              path: { type: 'string', minLength: 1, description: 'Use the supplied filename relative to the working directory, visible absolute path, or advertised @skill/<read-ref>[/path].' },
              archive_entry: { type: 'string', minLength: 1, description: 'ZIP only. Omit to list files, or give an exact listed name to read one document/image.' },
              range: taggedReadRangeSchema(),
              encoding: { type: 'string', minLength: 1, description: 'Decode a non-UTF-8 text file with this encoding label, such as gb18030, big5, shift_jis or utf-16le. Fails if the bytes are invalid for it.' },
              include_revision: {
                type: 'boolean',
                description: 'With raw_text on a UTF-8 file, include its run-scoped revision for append_file.base_revision. Omit for read-only use.',
              },
            },
            required: ['path'],
          },
        },
        metadata_only: {
          type: 'boolean',
          description: 'Metadata without file bodies. For images omit for source_dimensions and preview_dimensions.',
        },
        raw_text: {
          type: 'boolean',
          description: 'Plain text only. Full text as JSON files[] with requested_path, ok. '
            + 'Success adds path, content, total_chars, file_hash (UTF-8, sha256:<64 lowercase hex>) or encoding (decoded). '
            + 'Failure adds error. Omit range/metadata_only. May save large results.',
        },
      },
      required: ['paths'],
    },
    async execute(input, ctx) {
      if (!Array.isArray(input.paths) || input.paths.length === 0) {
        return parameterError('`paths` must be a non-empty array of {path} objects.', ['paths']);
      }
      if (input.paths.length > READ_FILES_MAX_ITEMS) {
        return parameterError(`read_files accepts at most ${READ_FILES_MAX_ITEMS} files per call`, ['paths']);
      }
      const requests: unknown[] = input.paths;
      const rawText = input.raw_text === true;
      if (rawText && input.metadata_only === true) {
        return parameterError('read_files raw_text cannot be combined with metadata_only.', ['raw_text', 'metadata_only']);
      }
      // Validation failures use the same ordered per-item results as missing
      // or unreadable files. Invalid items never reach the scoped reader.
      const itemErrors: Array<ToolResult | undefined> = [];
      const normalized = requests.map((entry, index) => {
        const request = entry && typeof entry === 'object' && !Array.isArray(entry)
          ? entry as Record<string, unknown>
          : undefined;
        const invalid = (message: string, diagnostic?: FileFailureDiagnostic) => {
          itemErrors[index] = {
            content: errText('E_BAD_INPUT', `read_files item ${index + 1}: ${message}`),
            isError: true,
            ...(diagnostic ? { observations: { fileFailure: { ...diagnostic, item_index: index } } } : {}),
          };
          return { path: typeof request?.path === 'string' ? request.path : '' };
        };
        if (!request) {
          const receivedType = entry === null ? 'null' : Array.isArray(entry) ? 'array' : typeof entry;
          return invalid(`paths[${index}]: expected an object containing "path"; received ${receivedType}. Expected item shape: {"path":"<file-path>"}.`);
        }
        if (typeof request.path !== 'string' || !request.path) {
          return invalid('`path` must be a non-empty string');
        }
        if (request.archive_entry !== undefined && (typeof request.archive_entry !== 'string' || !request.archive_entry)) {
          return invalid('archive_entry must be a non-empty file name from the ZIP directory.');
        }
        if (rawText && request.range !== undefined) {
          return invalid('raw_text cannot be combined with ranges');
        }
        const parsed = parseReadAddress(request);
        if (parsed.error) return invalid(parsed.error, parsed.diagnostic);
        const address = parsed.address!;
        const encoding = request.encoding === undefined ? undefined : resolveTextEncoding(request.encoding);
        if (encoding === null) {
          return invalid(`unknown encoding ${JSON.stringify(request.encoding)?.slice(0, 80)}. Use a label such as gb18030, big5, shift_jis or utf-16le.`);
        }
        const item = {
          path: request.path,
          ...(request.archive_entry !== undefined ? { archive_entry: request.archive_entry } : {}),
          ...(encoding ? { encoding } : {}),
          ...(rawText && request.include_revision === true ? { includeRevision: true } : {}),
        };
        const hasLineRange = address.lineStart !== undefined || address.lineEnd !== undefined;
        if (hasLineRange) {
          const lineStart = address.lineStart !== undefined && Number.isFinite(address.lineStart)
            ? Math.max(1, Math.trunc(address.lineStart))
            : 1;
          const lineEnd = address.lineEnd !== undefined && Number.isFinite(address.lineEnd)
            ? Math.max(lineStart, Math.trunc(address.lineEnd))
            : lineStart + 399;
          return { ...item, range: { unit: 'line', start: lineStart, end: lineEnd } };
        }
        const hasCharacterRange = address.charStart !== undefined || address.charEnd !== undefined;
        if (!hasCharacterRange) return item;
        const start = address.charStart !== undefined && Number.isFinite(address.charStart)
          ? Math.max(0, Math.trunc(address.charStart))
          : 0;
        const explicitEnd = address.charEnd !== undefined && Number.isFinite(address.charEnd)
          ? Math.max(start, Math.trunc(address.charEnd))
          : undefined;
        return {
          ...item,
          range: { unit: 'char', start, end: explicitEnd ?? start + READ_FILES_DEFAULT_SLICE_CHARS },
        };
      });
      const inputFailure = itemErrors.find((result) => result?.observations?.fileFailure)?.observations?.fileFailure;
      if (rawText) {
        // Input-only refusals contain no source payload. Keep their actionable
        // diagnostics, as before, even when the raw source quota is tiny; the
        // ordinary result transformer still bounds their model-context size.
        const validationOnly = normalized.every((_, index) => !!itemErrors[index]);
        const results = [];
        let resultBytes = 0;
        const maxBytes = Math.max(1, Math.trunc(
          opts.rawTextMaxBytes ?? 8 * 1024 * 1024,
        ));
        for (const [index, request] of normalized.entries()) {
          const result = itemErrors[index] ?? await readFile.execute({
            ...request,
            rawText: true,
          }, ctx);
          resultBytes += Buffer.byteLength(result.content, 'utf8');
          if (!validationOnly && resultBytes > maxBytes) {
            return {
              content: errText(
                'E_RAW_TEXT_LIMIT',
                `read_files raw_text result exceeds the ${maxBytes}-byte limit. Split the paths across calls.`,
              ),
              isError: true,
            };
          }
          results.push(result);
        }
        const files = results.map((result, index) => {
          const request = normalized[index];
          const target = {
            requested_path: String(request.path),
            ...('archive_entry' in request ? { archive_entry: request.archive_entry } : {}),
          };
          if (result.isError) {
            return { ...target, ok: false, error: result.content };
          }
          try {
            return {
              ...target,
              ok: true as const,
              ...JSON.parse(result.content) as Record<string, unknown>,
            };
          } catch {
            return {
              ...target,
              ok: false,
              error: errText('E_READ_FAILED', 'raw_text produced an invalid internal response.'),
            };
          }
        });
        const errors = files.filter((file) => file.ok === false).length;
        const content = JSON.stringify({ files });
        if (!validationOnly && Buffer.byteLength(content, 'utf8') > maxBytes) {
          return {
            content: errText(
              'E_RAW_TEXT_LIMIT',
              `read_files raw_text result exceeds the ${maxBytes}-byte limit. Split the paths across calls.`,
            ),
            isError: true,
          };
        }
        return {
          content,
          ...(errors === files.length ? { isError: true } : {}),
          observations: {
            ...readBatchFailure(results, inputFailure),
            fileReads: results.flatMap((result) => result.observations?.fileReads ?? []),
            fileReadBatch: fileReadBatchObservation(files.map((file) => (
              file.ok === false
                ? { ok: false, error: String(file.error || '') }
                : { ok: true }
            ))),
          },
        };
      }
      // Prepare authorized reads concurrently; allocate their formatted bodies
      // in request order only after the actual sizes and document kinds are known.
      const prepared: PreparedFileRead[] = await Promise.all(normalized.map(async (request, index) => {
        const result = itemErrors[index] ?? await readFile.execute({
          ...request,
          metadataOnly: input.metadata_only === true,
          multiFileBatch: normalized.length > 1,
        }, ctx);
        if (result.isError && 'archive_entry' in request && typeof request.archive_entry === 'string') {
          const name = JSON.stringify(request.archive_entry.slice(0, 1024));
          return { ...result, content: result.content + `\nrequested_archive_entry=${name}` };
        }
        return result;
      }));
      const hasSkill = prepared.some(result => !result.isError && result.verbatimDocument);
      const inlineBudget = readFilesInlineTokenBudget(ctx, hasSkill);
      const emptyEnvelope =
        `<read-files count="${normalized.length}" errors="0" metadata_only="${input.metadata_only === true}">\n`
        + normalized.map((request, index) => (
          `<read-result index="${index}" ok="true">\nrequested_path=${String(request.path)}\n\n</read-result>`
        )).join('\n')
        + '\n</read-files>';
      const envelopeTokens = estimateToolResultTokens(emptyEnvelope) + 64;
      const minimumTokens = prepared.map(result => (
        result.textPage?.minimumTokens ?? estimateToolResultTokens(result.content)
      ));
      let reservedTokens = minimumTokens.reduce((sum, tokens) => sum + tokens, 0);
      let usedTokens = envelopeTokens;
      let requiredTokens = 0;
      const ordinaryBudget = readFilesInlineTokenBudget(ctx);
      const results = prepared.map((result, index): ToolResult => {
        reservedTokens -= minimumTokens[index];
        const available = Math.min(
          result.verbatimDocument ? inlineBudget : ordinaryBudget,
          Math.max(0, inlineBudget - usedTokens - reservedTokens),
        );
        const admitted = result.textPage ? result.textPage.render(available) : result;
        if (result.textPage && admitted.isError && minimumTokens[index] > available) {
          const minimum = usedTokens + reservedTokens + minimumTokens[index];
          if (minimum > inlineBudget && minimum <= inlineResultTokenBudget(ctx.state, hasSkill, false)
            && minimumTokens[index] <= inlineResultTokenBudget(ctx.state, !!result.verbatimDocument, false)) {
            requiredTokens = Math.max(requiredTokens, minimum);
          }
        }
        usedTokens += estimateToolResultTokens(admitted.content);
        return admitted;
      });
      const images = results.flatMap((result) => result.images || []);
      const includesVerbatimDocument = results.some((result) => !result.isError && result.verbatimDocument);
      const blocks = results.map((result, index) => {
        const prefix =
          `<read-result index="${index}" ok="${result.isError ? 'false' : 'true'}">\n`
          + `requested_path=${String(normalized[index].path)}\n`;
        const suffix = '\n</read-result>';
        return `${prefix}${result.content}${suffix}`;
      });
      const errors = results.filter((result) => result.isError).length;
      return {
        content:
          `<read-files count="${results.length}" errors="${errors}" metadata_only="${input.metadata_only === true}">\n`
          + `${blocks.join('\n')}\n</read-files>`,
        ...(images.length ? { images } : {}),
        ...(errors === results.length ? { isError: true } : {}),
        ...(includesVerbatimDocument ? { verbatimDocument: true } : {}),
        observations: {
          ...readBatchFailure(results, inputFailure),
          ...(images.length ? { imageReads: results.flatMap(result => result.observations?.imageReads ?? []) } : {}),
          ...(requiredTokens > 0 && {
            readResultCapacity: { minimumTokens: requiredTokens, availableTokens: inlineBudget },
          }),
          fileReads: results.flatMap((result) => result.observations?.fileReads ?? []),
          fileReadBatch: fileReadBatchObservation(results.map((result) => ({
            ok: !result.isError,
            ...(result.isError ? { error: result.content } : {}),
          }))),
        },
      };
    },
  };
}

// ── search_files ─────────────────────────────────────────────────────────

function compileMatcher(query: string): (target: { abs: string; root: string }) => boolean {
  const q = query.trim();
  if (!q) return () => true;
  if (/[/[*?{]/.test(q)) {
    const glob = compileFileGlob(q);
    if (glob.hasSlash || glob.hasMagic) return target => targetMatchesGrepGlob(target, glob);
  }
  // Plain names, including unclosed bracket and brace groups, are substrings.
  const lower = q.toLowerCase();
  return (target) => path.basename(target.abs).toLowerCase().includes(lower);
}

type SearchIncompleteReason = 'time_budget' | 'cancelled' | 'result_limit' | 'extraction_limit' | 'io_error' | 'protected_scope';

function searchCompletion(reasons: Set<SearchIncompleteReason>): string {
  if (!reasons.size) return 'complete=true';
  const status = `complete=false reasons=${[...reasons].join(',')}.`;
  return `${status} Results cover only the searched scope; narrow root or filters to continue.`;
}

/** Keep the first root's attribution for identical paths. Nested roots
 * cannot be collapsed: ignore rules and relative globs may select different
 * files under each root. */
function uniqueSearchRoots<T extends { root: string }>(roots: readonly T[]): T[] {
  const seen = new Set<string>();
  return roots.filter(({ root }) => {
    const key = path.resolve(root);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function overlappingSearchRoots(roots: readonly { root: string }[]): Map<string, string[]> {
  const overlaps = new Map<string, string[]>();
  const add = (root: string, intersection: string) => {
    const list = overlaps.get(root) || [];
    if (!list.includes(intersection)) list.push(intersection);
    overlaps.set(root, list);
  };
  for (let i = 0; i < roots.length; i++) {
    for (let j = i + 1; j < roots.length; j++) {
      const a = roots[i].root, b = roots[j].root;
      const intersection = isInsideRoot(a, b) ? b : isInsideRoot(b, a) ? a : undefined;
      if (intersection === undefined) continue;
      add(a, intersection);
      add(b, intersection);
    }
  }
  return overlaps;
}

/** Privacy is checked before either backend. No backend may reopen a skipped root. */
async function visitFiles(
  root: string,
  visit: (file: string) => boolean | Promise<boolean>,
  opts: { includeIgnored?: boolean; signal: AbortSignal; matchesName?: (name: string) => boolean },
): Promise<{ backend: 'rg' | 'walk'; capped: boolean; skippedReason?: string; error?: string; interrupted?: boolean }> {
  if (opts.signal.aborted) return { backend: 'walk', capped: false, interrupted: true };
  const protectedRoot = macosTccSensitivePath(path.resolve(root), { recursive: true });
  if (protectedRoot) return { backend: 'walk', capped: false, skippedReason: protectedRoot.reason };
  try {
    if (!(await fileSystemForPath(root).promises.stat(root)).isDirectory()) return { backend: 'walk', capped: false };
  } catch (error) {
    return { backend: 'walk', capped: false,
      ...((error as NodeJS.ErrnoException).code === 'ENOENT' ? {} : { error: 'directory could not be inspected' }) };
  }
  const native = await visitRepositoryFiles(root, visit, opts);
  if (native.backend === 'rg' || native.interrupted) return native;
  const honourIgnores = opts.includeIgnored !== true;
  let capped = false;
  let failed = false;
  let visited = 0;
  type WalkEntry = { file: string; directory: boolean; scopes: readonly IgnoreScope[] };
  const readDirectory = async function* (dir: string, inherited: readonly IgnoreScope[]): AsyncGenerator<WalkEntry, void> {
    if (opts.signal.aborted) return;
    let scopes = inherited;
    let isIgnored: ReturnType<typeof createDirectoryIgnoreMatcher> | undefined;
    try {
      const entries = await fileSystemForPath(dir).promises.opendir(dir);
      for await (const entry of entries) {
        if (opts.signal.aborted) break;
        if (++visited % GREP_YIELD_EVERY === 0) await new Promise<void>(resolve => setImmediate(resolve));
        if (opts.signal.aborted) break;
        const directory = entry.isDirectory();
        if (entry.name === '.git') continue;
        if (directory ? fallbackDirectoryExcluded(entry.name)
          : !entry.isFile() || fallbackFileExcluded(entry.name) || opts.matchesName?.(entry.name) === false) continue;
        if (honourIgnores) {
          if (!isIgnored) {
            const local = readIgnoreScope(dir);
            if (local) scopes = [...inherited, local];
            isIgnored = createDirectoryIgnoreMatcher(dir, scopes);
          }
          if (isIgnored(entry.name, directory)) continue;
        }
        yield { file: path.join(dir, entry.name), directory, scopes };
      }
    } catch { failed = true; }
  };
  const walk = async function* (dir: string, inherited: readonly IgnoreScope[]): AsyncGenerator<string, void> {
    for await (const { file, directory, scopes } of readDirectory(dir, inherited)) {
      if (directory) yield* walk(file, scopes);
      else yield file;
    }
  };
  const walkBatch = async function* (batch: WalkEntry[]): AsyncGenerator<string, void> {
    // Start one candidate per sibling in parallel. Drain in traversal order
    // so equal-time results and the visitor's stop behavior stay stable.
    const pending = batch.map(({ file, directory, scopes }) => {
      const files = directory ? walk(file, scopes) : undefined;
      return { file, files, first: files?.next() };
    });
    try {
      for (const { file, files, first } of pending) {
        if (opts.signal.aborted) break;
        if (!files) { yield file; continue; }
        const candidate = await first!;
        if (typeof candidate.value === 'string') yield candidate.value;
        yield* files;
      }
    } finally {
      await Promise.all(pending.map(({ files }) => files?.return(undefined)));
    }
  };
  const walkNameSearch = async function* (): AsyncGenerator<string, void> {
    let batch: WalkEntry[] = [];
    for await (const entry of readDirectory(root, [])) {
      batch.push(entry);
      if (batch.length < 8) continue;
      yield* walkBatch(batch);
      batch = [];
    }
    if (batch.length) yield* walkBatch(batch);
  };
  try {
    for await (const file of opts.matchesName ? walkNameSearch() : walk(root, [])) {
      if (opts.signal.aborted) break;
      if (await visit(file)) { capped = true; break; }
    }
  } catch { failed = true; }
  return { backend: 'walk', capped,
    ...(opts.signal.aborted ? { interrupted: true } : {}),
    ...(failed && !opts.signal.aborted ? { error: 'directory scan was incomplete' } : {}) };
}

function createSearchFilesTool(opts: FileToolsOpts): AgentTool {
  return {
    name: 'search_files',
    executionMode: 'parallel',
    description:
      'Find files by substring or glob when the path is unknown, missing or duplicated. Repository scans honor ignores and skip dependency/build trees. Returns path/name/size/mtime/source without reading contents.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Name substring or glob; patterns with / match root-relative paths. Omit to list everything.' },
        root: { type: 'string', description: 'Optional directory relative to the working directory, visible absolute or @skill/<read-ref>[/directory]. Omit for visible task roots. Never guess.' },
        include_glob: { type: 'array', items: { type: 'string' }, maxItems: 16, description: 'Optional include globs matched against root-relative paths or basenames.' },
        exclude_glob: { type: 'array', items: { type: 'string' }, maxItems: 16, description: 'Optional exclude globs.' },
        include_ignored: { type: 'boolean', description: 'Include ignored files when explicitly needed; dependency/build directories remain bounded.' },
        max_results: { type: 'number', description: `Maximum results to return, 1-${MAX_SEARCH_RESULTS}.` },
      },
    },
    async execute(input, ctx) {
      const query = String(input.query ?? '');
      const matcher = compileMatcher(query);
      const bareName = query.trim().toLowerCase();
      const matchesName = bareName && !/[/\\*?\[{]/.test(bareName)
        ? (name: string) => name.toLowerCase().includes(bareName) : undefined;
      const roots = allowedRoots(opts);
      if (!roots.length) {
        return { content: errText('E_NO_SCOPE', 'no visible roots for this conversation'), isError: true };
      }

      const rootKinds: Array<{ root: string; source: 'attachment' | 'workspace' | 'extra' }> = [];
      try {
        rootKinds.push({ root: getWorkspacePath(opts.userId, opts.projectId, opts.cid), source: 'workspace' });
      } catch { /* workspace unavailable → skip */ }
      if (opts.cid) {
        rootKinds.push({ root: chatAttachmentDirForConversation(opts.userId, opts.cid), source: 'attachment' });
      }
      for (const root of opts.extraRoots ?? []) {
        if (root) rootKinds.push({ root, source: 'extra' });
      }
      for (const root of opts.readOnlyExtraRoots ?? []) {
        if (root && !opts.explicitSearchRoots?.has(path.resolve(root))) rootKinds.push({ root, source: 'extra' });
      }
      const requestedRootInput = typeof input.root === 'string' ? input.root.trim() : '';
      const requestedRootResolution = requestedRootInput
        ? resolveRequestedPath(opts, ctx, requestedRootInput, { bareSkillRefTarget: 'root' })
        : null;
      if (requestedRootResolution?.error) {
        return { content: requestedRootResolution.error, isError: true, observations: { fileFailure: requestedRootResolution.diagnostic } };
      }
      const requestedRoot = requestedRootResolution?.abs || '';
      const requestedRootDisplay = requestedRootResolution?.displayPath || requestedRoot;
      if (requestedRoot) {
        const scopeErr = await gatePathAccess(opts, requestedRoot, 'search_files', ctx);
        if (scopeErr) return { content: scopeErr, isError: true };
        let st: fs.Stats;
        try { st = fileSystemForPath(requestedRoot).statSync(requestedRoot); }
        catch (err) {
          const missing = ['ENOENT', 'ENOTDIR'].includes((err as NodeJS.ErrnoException).code ?? '');
          const guidance = missing && !requestedRootResolution?.skillRef && path.isAbsolute(requestedRootInput)
            ? ' If you inferred this root, omit root to search visible locations by filename. Keep explicit user scope.'
            : '';
          return {
            content: errText(
              'E_NOT_FOUND',
              `${requestedRootDisplay}: ${displayErrorMessage(err, requestedRoot, requestedRootDisplay)}${guidance}`,
            ),
            isError: true,
          };
        }
        if (!st.isDirectory()) {
          // A parent-directory search needs its own scope check.
          return {
            content: errText(
              'E_NOT_DIRECTORY',
              `${requestedRootDisplay}: not a directory. `
              + `To find nearby file names, use the parent directory as root (${path.dirname(requestedRootDisplay)}). `
              + 'To search within this file, use grep_files with the same path as root. '
              + 'To read it, use read_files with the path in paths[].path.',
            ),
            isError: true,
          };
        }
        const source = rootKinds.find(({ root }) => isInsideRoot(root, requestedRoot))?.source ?? 'extra';
        rootKinds.splice(0, rootKinds.length, { root: requestedRoot, source });
      }
      const includeGlobs = compileGrepGlobs(input.include_glob);
      const excludeGlobs = compileGrepGlobs(input.exclude_glob);
      const includeIgnored = input.include_ignored === true;
      const maxResults = Math.max(
        1,
        Math.min(MAX_SEARCH_RESULTS, Math.trunc(Number(input.max_results) || MAX_SEARCH_RESULTS)),
      );

      const hits: SearchFileHit[] = [];
      const reasons = new Set<SearchIncompleteReason>();
      const backends = new Set<string>();
      const budget = createRepositorySearchBudget(ctx.signal);
      const scanRoots = uniqueSearchRoots(rootKinds);
      const overlapping = overlappingSearchRoots(scanRoots);
      const matchedPaths = new Set<string>();
      let trackedBytes = 0;
      let trackingLimit = false;
      let total = 0;
      try {
        for (const { root, source } of scanRoots) {
          const intersections = overlapping.get(root) || [];
          const trackWholeRoot = intersections.includes(root);
          const stopReason = budget.reason();
          if (stopReason) { reasons.add(stopReason); break; }
          const scan = await visitFiles(root, async (abs) => {
            const stopReason = budget.reason();
            if (stopReason) { reasons.add(stopReason); return true; }
            const name = path.basename(abs);
            const target = { abs, root };
            if (!matcher(target)) return false;
            if (includeGlobs.length && !includeGlobs.some(glob => targetMatchesGrepGlob(target, glob))) return false;
            if (excludeGlobs.some(glob => targetMatchesGrepGlob(target, glob))) return false;
            const trackPaths = trackWholeRoot || intersections.some(dir => isInsideRoot(dir, abs));
            const key = trackPaths ? path.resolve(abs) : '';
            if (trackPaths && matchedPaths.has(key)) return false;
            let st: fs.Stats;
            try { st = await fileSystemForPath(abs).promises.stat(abs); }
            catch { reasons.add('io_error'); return false; }
            if (trackPaths) {
              trackedBytes += key.length * 2 + 64;
              if (trackedBytes > MAX_SEARCH_PATH_TRACKING_BYTES) {
                trackingLimit = true;
                reasons.add('result_limit');
                return true;
              }
              matchedPaths.add(key);
            }
            const hit: SearchFileHit = {
              root: requestedRootResolution?.skillRef ? requestedRootDisplay : root,
              path: requestedRootResolution?.skillRef ? displayDescendantPath(abs, requestedRoot, requestedRootDisplay) : abs,
              name, size: st.size, mtime: Math.floor(st.mtimeMs), source,
            };
            total++;
            // Stable newest-first top K, without retaining all matching paths.
            let low = 0, high = hits.length;
            while (low < high) {
              const mid = (low + high) >>> 1;
              if (hits[mid].mtime >= hit.mtime) low = mid + 1;
              else high = mid;
            }
            if (low < maxResults) {
              const cached = getCachedMeta(opts.userId, abs);
              if (cached?.totalChars !== undefined) hit.totalChars = cached.totalChars;
              hits.splice(low, 0, hit);
              if (hits.length > maxResults) hits.pop();
            }
            return false;
          }, { includeIgnored, signal: budget.signal, matchesName });
          backends.add(scan.backend);
          if (scan.skippedReason) reasons.add('protected_scope');
          if (scan.error) reasons.add('io_error');
          if (trackingLimit) break;
          const reason = budget.reason();
          if (reason) { reasons.add(reason); break; }
        }
        if (total > hits.length) reasons.add('result_limit');
        const completion = searchCompletion(reasons);
        if (!hits.length) {
          if (reasons.has('protected_scope') && reasons.size === 1) {
            return { content: `No files were scanned in the privacy-protected workspace. Use an exact path with read_files, or ask the user to attach the file.\n${completion}` };
          }
          return { content: reasons.size
            ? `0 matches in searched scope.\n${completion}`
            : `${query ? `No matches for "${query}"` : 'No files found'} in the searched scope.\n${completion}` };
        }
        log.info('search_files completed', { user_id: maskId(opts.userId), query_chars: query.length, hits: total, shown: hits.length });
        const header = total > hits.length
          ? `${total} match(es), showing ${maxResults}; backend=${[...backends].join('+') || 'walk'}:`
          : `${total} match(es); backend=${[...backends].join('+') || 'walk'}:`;
        return { content: `${header}\n${completion}\n${formatSearchFileResults(hits, path, ctx.workingDir)}` };
      } finally { budget.dispose(); }
    },
  };
}

// ── grep_files ───────────────────────────────────────────────────────────

type CompiledGrepGlob = { raw: string; hasSlash: boolean; hasMagic: boolean; matcher: RegExp };

/** Compile a file filter once for name search or local content search. Patterns
 * containing `/` match root-relative paths, and other patterns match basenames. */
function compileFileGlob(glob: string): CompiledGrepGlob {
  const groups: Array<{ prefix: string; alternatives: string[] }> = [];
  let re = '';
  let hasMagic = false;
  for (let index = 0; index < glob.length; index++) {
    const char = glob[index];
    if (char === '[') {
      const negated = glob[index + 1] === '!' || glob[index + 1] === '^';
      const start = index + (negated ? 2 : 1);
      const end = glob.indexOf(']', start + (glob[start] === ']' ? 1 : 0));
      if (end > start) {
        const contents = glob.slice(start, end).replace(/[\\\[\]^]/g, '\\$&');
        const source = `[${negated ? '^' : ''}${contents}]`;
        try {
          // Reject malformed ranges such as [z-a] without losing neighboring
          // wildcards or treating the characters as regexp operators.
          new RegExp(source);
          re += `(?=[^/])${source}`;
          hasMagic = true;
          index = end;
          continue;
        } catch { /* keep a malformed class literal */ }
      }
    }
    if (char === '{') {
      groups.push({ prefix: re, alternatives: [] });
      re = '';
      continue;
    }
    const group = groups.at(-1);
    if (char === ',' && group) {
      group.alternatives.push(re);
      re = '';
      continue;
    }
    if (char === '}' && group) {
      groups.pop();
      const alternatives = [...group.alternatives, re].filter(Boolean);
      re = group.prefix + (alternatives.length ? `(?:${alternatives.join('|')})` : '');
      hasMagic = true;
      continue;
    }
    if (char === '*') {
      hasMagic = true;
      if (glob[index + 1] === '*') {
        index++;
        if (glob[index + 1] === '/') {
          index++;
          re += '(?:.*/)?';
        } else {
          re += '.*';
        }
      } else {
        re += '[^/]*';
      }
      continue;
    }
    if (char === '?') {
      hasMagic = true;
      re += '[^/]';
      continue;
    }
    re += /[.+^${}()|[\]\\]/.test(char) ? `\\${char}` : char;
  }
  while (groups.length) {
    const { prefix, alternatives } = groups.pop()!;
    re = `${prefix}\\{${[...alternatives, re].join(',')}`;
  }
  return { raw: glob, hasSlash: glob.includes('/'), hasMagic, matcher: new RegExp(`^${re}$`, 'i') };
}

function decodeGrepText(bytes: Buffer): string | null {
  // Match ripgrep's BOM handling before checking for binary NUL bytes.
  const bom = bytes.length >= 2 ? bytes.readUInt16BE(0) : 0;
  if (bom === 0xFFFE) return new TextDecoder('utf-16le').decode(bytes);
  if (bom === 0xFEFF) return new TextDecoder('utf-16be').decode(bytes);
  return bytes.includes(0) ? null : new TextDecoder().decode(bytes);
}

function compileGrepGlobs(values: unknown): CompiledGrepGlob[] {
  const raw = Array.isArray(values) ? values : typeof values === 'string' ? [values] : [];
  return raw
    .filter((value): value is string => typeof value === 'string' && !!value.trim())
    .slice(0, 16)
    .map(value => compileFileGlob(value.trim()));
}

function targetMatchesGrepGlob(
  target: { abs: string; root: string },
  glob: CompiledGrepGlob,
): boolean {
  const candidate = glob.hasSlash
    ? path.relative(target.root, target.abs).split(path.sep).join('/')
    : path.basename(target.abs);
  return glob.matcher.test(candidate);
}

function grepHitFromLines(
  target: { abs: string },
  lines: readonly string[],
  index: number,
  columnIndex: number,
  matchLength: number,
  contextLines: number,
  includeContent: boolean,
): GrepHit {
  const beforeStart = Math.max(0, index - contextLines);
  const afterEnd = Math.min(lines.length, index + contextLines + 1);
  return {
    path: target.abs,
    line: index + 1,
    column: columnIndex + 1,
    snippet: includeContent ? formatGrepSnippet(lines[index], columnIndex, matchLength) : '',
    before: lines.slice(beforeStart, index).map((text, offset) => ({
      line: beforeStart + offset + 1,
      text: text.slice(0, 240),
    })),
    after: lines.slice(index + 1, afterEnd).map((text, offset) => ({
      line: index + offset + 2,
      text: text.slice(0, 240),
    })),
  };
}

async function pMapLimit<T>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  let cursor = 0;
  const worker = async () => {
    while (true) {
      const i = cursor++;
      if (i >= items.length) return;
      await fn(items[i]);
    }
  };
  const n = Math.min(Math.max(1, limit), items.length);
  const workers = Array.from({ length: n }, () => worker());
  await Promise.all(workers);
}

function createGrepFilesTool(opts: FileToolsOpts): AgentTool {
  return {
    name: 'grep_files',
    executionMode: 'parallel',
    description:
      'Search visible text, PDF, ODT and modern Office content; skips images and other binaries. Prefer shell `rg`/`rg --files` for repository text/file searches when available.',
    inputSchema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Pattern to search for.' },
        root: { type: 'string', description: 'One file/directory relative to the working directory, visible absolute, or @skill/<read-ref>[/path]. No globs/path lists; omit for all visible roots.' },
        regex: { type: 'boolean', description: 'Default false: literal. True: JavaScript regex. Use case_sensitive, not (?i).' },
        glob: { type: 'string', description: 'Optional file glob. No "/" matches basenames; with "/" matches relative paths, e.g. "src/**/*.ts".' },
        include_glob: { type: 'array', items: { type: 'string' }, maxItems: 16, description: 'Optional additional include globs. A file may match any include glob.' },
        exclude_glob: { type: 'array', items: { type: 'string' }, maxItems: 16, description: 'Optional globs to exclude, e.g. ["node_modules/**","**/*.min.js"].' },
        case_sensitive: { type: 'boolean', description: 'Default false. Match case exactly when true.' },
        context_lines: { type: 'number', description: '0-3 surrounding lines per content match. Default 0.' },
        max_results: { type: 'number', description: `Maximum matches to return, 1-${MAX_GREP_MATCHES}.` },
        include_ignored: { type: 'boolean', description: 'Include ignored files when explicitly needed; dependency/build directories remain bounded.' },
        output_mode: { type: 'string', enum: ['content', 'files', 'count'], description: 'content (default): one line per match. files: just the file paths that contain a match — much cheaper when you only need which files. count: number of matches per file.' },
      },
      required: ['pattern'],
    },
    async execute(input, ctx) {
      const pattern = String(input.pattern ?? '');
      if (!pattern) {
        return { content: errText('E_BAD_INPUT', '`pattern` is required'), isError: true };
      }
      const useRegex = input.regex === true;
      const caseSensitive = input.case_sensitive === true;
      let matcher: RegExp;
      try {
        matcher = useRegex
          ? new RegExp(pattern, caseSensitive ? '' : 'i')
          : new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), caseSensitive ? '' : 'i');
      } catch (err) {
        if (useRegex && pattern.startsWith('(?i)')) {
          return { content: errText('E_BAD_INPUT',
            'Invalid JavaScript regex. Remove leading (?i) and use case_sensitive=false (default) for case-insensitive matching.'), isError: true };
        }
        return { content: errText('E_BAD_INPUT', `invalid regex: ${(err as Error).message}`), isError: true };
      }

      const globStr = typeof input.glob === 'string' ? input.glob.trim() : '';
      let includeGlobs: CompiledGrepGlob[];
      let excludeGlobs: CompiledGrepGlob[];
      try {
        includeGlobs = compileGrepGlobs([
          ...(globStr ? [globStr] : []),
          ...(Array.isArray(input.include_glob) ? input.include_glob : []),
        ]);
        excludeGlobs = compileGrepGlobs(input.exclude_glob);
      } catch (err) {
        return { content: errText('E_BAD_INPUT', `invalid glob: ${(err as Error).message}`), isError: true };
      }
      const mode: 'content' | 'files' | 'count' =
        input.output_mode === 'files' || input.output_mode === 'count' ? input.output_mode : 'content';
      const filesMode = mode === 'files';
      const includeContent = mode === 'content';
      const contextLines = includeContent
        ? Math.max(0, Math.min(3, Math.trunc(Number(input.context_lines) || 0)))
        : 0;
      const maxResults = Math.max(
        1,
        Math.min(MAX_GREP_MATCHES, Math.trunc(Number(input.max_results) || MAX_GREP_MATCHES)),
      );

      const roots: string[] = [];
      try { roots.push(getWorkspacePath(opts.userId, opts.projectId, opts.cid)); }
      catch { /* workspace unavailable */ }
      if (opts.cid) roots.push(chatAttachmentDirForConversation(opts.userId, opts.cid));
      for (const root of [...(opts.extraRoots || []), ...(opts.readOnlyExtraRoots || [])]) {
        if (root) roots.push(root);
      }
      const requestedRootInput = typeof input.root === 'string' ? input.root.trim() : '';
      const requestedRootResolution = requestedRootInput
        ? resolveRequestedPath(opts, ctx, requestedRootInput, { bareSkillRefTarget: 'root' })
        : null;
      if (requestedRootResolution?.error) {
        return { content: requestedRootResolution.error, isError: true, observations: { fileFailure: requestedRootResolution.diagnostic } };
      }
      const requestedRoot = requestedRootResolution?.abs || '';
      const requestedRootDisplay = requestedRootResolution?.displayPath || requestedRoot;
      /** Set when `root` named a file: the scan is that file, not a walk. */
      let singleFileTarget = '';
      if (requestedRoot) {
        const scopeErr = await gatePathAccess(opts, requestedRoot, 'grep_files', ctx);
        if (scopeErr) return { content: scopeErr, isError: true };
        let st: fs.Stats;
        try { st = fileSystemForPath(requestedRoot).statSync(requestedRoot); }
        catch (err) {
          return {
            content: errText(
              'E_NOT_FOUND',
              `${requestedRootDisplay}: ${displayErrorMessage(err, requestedRoot, requestedRootDisplay)}`,
            ),
            isError: true,
            observations: fileFailure('E_NOT_FOUND', ['ENOENT', 'ENOTDIR'].includes(String((err as NodeJS.ErrnoException).code)) ? 'target_missing' : 'target_stat', {
              stage: 'stat', target_type: ['ENOENT', 'ENOTDIR'].includes(String((err as NodeJS.ErrnoException).code)) ? 'missing' : 'unknown',
            }),
          };
        }
        if (!st.isDirectory() && !st.isFile()) {
          return { content: errText('E_NOT_DIRECTORY', `${requestedRootDisplay}: not a directory`), isError: true,
            observations: fileFailure('E_NOT_DIRECTORY', 'target_type', { stage: 'stat', target_type: 'other' }),
          };
        }
        // "Search inside this one file" is the same request at a narrower
        // scope, and the model asks for it often enough that refusing cost a
        // round trip every time. The path was gated just above, so answering
        // it reads nothing the caller could not already read; enumeration is
        // skipped rather than widened to the parent directory.
        if (st.isFile()) {
          singleFileTarget = requestedRoot;
          roots.splice(0, roots.length, path.dirname(requestedRoot));
        } else {
          roots.splice(0, roots.length, requestedRoot);
        }
      }
      if (!roots.length) {
        return { content: errText('E_NO_SCOPE', 'no visible roots for this conversation'), isError: true };
      }

      const includeIgnored = input.include_ignored === true;
      // Positive ripgrep glob overrides can supersede both repository ignores
      // and built-in exclusions. Intersect their paths with the search scope.
      const filterVisibleFilesFirst = !singleFileTarget && includeGlobs.length > 0;
      const useNativeGlobFilter = filterVisibleFilesFirst
        || (!singleFileTarget && useRegex && (includeGlobs.length > 0 || excludeGlobs.length > 0));
      const reasons = new Set<SearchIncompleteReason>();
      const budget = createRepositorySearchBudget(ctx.signal);
      const regexMatcher = useRegex ? createRepositoryRegexMatcher(matcher, budget.signal) : undefined;
      const backends = new Set<string>();
      const hits: GrepHit[] = [];
      // Both grep backends return the first match on each matching line.
      // File-only mode has the stronger identity of one result per path.
      const hitKeys = new Set<string>();
      const hitPaths = new Set<string>();
      // Extracted-document line numbers address a different text view from
      // native source lines. Preserve that pre-existing distinction.
      const hitKey = (file: string, line: number, view: 'source' | 'extracted' = 'source') =>
        filesMode ? file : `${file}\0${view}\0${line}`;
      const skipMatch = (file: string, line: number) => hitKeys.has(hitKey(file, line));
      const appendHit = (hit: GrepHit, view: 'source' | 'extracted' = 'source') => {
        const key = hitKey(hit.path, hit.line, view);
        if (hitKeys.has(key)) return;
        hitKeys.add(key);
        hitPaths.add(hit.path);
        hits.push(hit);
      };
      const extractTargets: Array<{ abs: string }> = [];
      const extractPaths = new Set<string>();
      let scanned = 0, skipped = 0, extracted = 0, candidates = 0;
      let searchError: string | undefined;
      const recordSearchError = (message: string) => {
        reasons.add('io_error');
        searchError ??= message;
      };
      const shouldStop = () => {
        const reason = budget.reason();
        if (reason) reasons.add(reason);
        if (hits.length >= maxResults) reasons.add('result_limit');
        return !!reason || hits.length >= maxResults;
      };
      const collectMatches = async (target: { abs: string }, body: string, view: 'source' | 'extracted' = 'source') => {
        if (shouldStop()) return;
        if (filesMode && hitPaths.has(target.abs)) return;
        const alreadyMatched = (line: number) => hitKeys.has(hitKey(target.abs, line, view));
        if (regexMatcher) {
          // A repeated file may have already contributed matches. Scan far
          // enough to reach any new lines within the unique-result budget.
          const matches = await regexMatcher.scan(body, filesMode ? 1
            : hitPaths.has(target.abs) ? maxResults : maxResults - hits.length);
          if (!matches.length || shouldStop()) return;
          const lines = body.split('\n');
          for (const match of matches) {
            if (shouldStop()) break;
            if (!alreadyMatched(match.lineIndex + 1)) {
              appendHit(grepHitFromLines(target, lines, match.lineIndex, match.index, match.length, contextLines, includeContent), view);
            }
          }
          return;
        }
        const lines = body.split('\n');
        for (let i = 0; i < lines.length && hits.length < maxResults; i++) {
          if (i % GREP_YIELD_EVERY === 0 && shouldStop()) break;
          const match = matcher.exec(lines[i]);
          if (match && !alreadyMatched(i + 1)) {
            appendHit(grepHitFromLines(target, lines, i, match.index, match[0].length, contextLines, includeContent), view);
            if (filesMode) break;
          }
        }
      };
      try {
        for (const { root } of uniqueSearchRoots(roots.map(root => ({ root })))) {
          if (shouldStop()) break;
          // A single file never opens its parent. Directory privacy applies before rg.
          if (!singleFileTarget && macosTccSensitivePath(path.resolve(root), { recursive: true })) {
            reasons.add('protected_scope');
            continue;
          }
          let matchedPaths: Set<string> | undefined;
          if (useNativeGlobFilter) {
            try {
              if (!(await fileSystemForPath(root).promises.stat(root)).isDirectory()) continue;
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== 'ENOENT') reasons.add('io_error');
              continue;
            }
            const selected = await collectRepositoryGlobPaths(
              root, includeGlobs.map(glob => glob.raw), excludeGlobs.map(glob => glob.raw), budget.signal, includeIgnored,
            );
            if (selected.error) recordSearchError(selected.error);
            if (selected.capped) reasons.add('result_limit');
            if (shouldStop()) break;
            if (selected.backend === 'rg') {
              matchedPaths = selected.paths;
              if (!matchedPaths.size) continue;
            }
          }
          let nativeHandled = false;
          // Keep ripgrep's literal fast path. RegExp syntax and character
          // classes must match the single-file and rich-document paths.
          if (!singleFileTarget && !regexMatcher && !filterVisibleFilesFirst) {
            try {
              if (!(await fileSystemForPath(root).promises.stat(root)).isDirectory()) continue;
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== 'ENOENT') reasons.add('io_error');
              continue;
            }
            const result = await grepRepository(root, {
              pattern, regex: false, caseSensitive, contextLines, filesOnly: filesMode, includeContent,
              maxResults: maxResults - hits.length,
              skipMatch,
              excludeExtensions: NON_TEXT_FILE_EXTENSIONS,
              includeGlobs: includeGlobs.map(glob => glob.raw),
              excludeGlobs: excludeGlobs.map(glob => glob.raw),
              includeIgnored, signal: budget.signal,
            });
            if (result.available) {
              if (result.error) recordSearchError(result.error);
              nativeHandled = true;
              backends.add('rg');
              if (result.capped) reasons.add('result_limit');
              for (const hit of result.hits) appendHit(hit);
              if (shouldStop()) break;
            }
          }
          const visit = async (abs: string): Promise<boolean> => {
            if (shouldStop()) return true;
            const target = { abs, root };
            if (matchedPaths) {
              if (!matchedPaths.has(abs)) return false;
            } else {
              if (includeGlobs.length && !includeGlobs.some(glob => targetMatchesGrepGlob(target, glob))) return false;
              if (excludeGlobs.some(glob => targetMatchesGrepGlob(target, glob))) return false;
            }
            candidates++;
            const kind = kindOf(abs);
            if (isRichDocument(kind)) {
              if (extractPaths.has(abs)) return false;
              if (extractTargets.length < MAX_EXTRACT_FILES) {
                extractPaths.add(abs);
                extractTargets.push(target);
              } else reasons.add('extraction_limit');
            } else if (kind === 'text') {
              if (!nativeHandled) {
                scanned++;
                try {
                  const bytes = await fileSystemForPath(abs).promises.readFile(abs, { signal: budget.signal });
                  const text = decodeGrepText(bytes);
                  if (text !== null) await collectMatches(target, text);
                  else skipped++;
                }
                catch { if (!budget.reason()) reasons.add('io_error'); }
              }
            } else skipped++;
            return shouldStop();
          };
          if (singleFileTarget) {
            backends.add('walk');
            await visit(singleFileTarget);
          } else {
            const scan = await visitFiles(root, visit, { includeIgnored, signal: budget.signal });
            backends.add(scan.backend);
            if (scan.error) recordSearchError(scan.error);
            if (scan.skippedReason) reasons.add('protected_scope');
          }
        }
        // The deadline prevents new extraction work. Already admitted extractors
        // retain their existing completion/cleanup contract (no detached replay).
        if (!shouldStop()) {
          await pMapLimit(extractTargets, GREP_EXTRACT_CONCURRENCY, async (target) => {
            if (shouldStop()) return;
            scanned++;
            try {
              const { text } = await getExtractedText(opts.userId, target.abs);
              extracted++;
              if (!shouldStop()) await collectMatches(target, text, 'extracted');
            } catch (error) {
              if (budget.reason()) return;
              reasons.add('io_error');
              log.warn('grep_files extract failed', { user_id: maskId(opts.userId), path: logPathRef(target.abs), error: logErrorRef(error) });
            }
          });
        }
        shouldStop();
        log.info('grep_files completed', {
          user_id: maskId(opts.userId), pattern_chars: pattern.length, use_regex: useRegex,
          hits: hits.length, scanned, extracted, skipped, backend: [...backends].join('+'),
        });
        const completion = searchCompletion(reasons);
        if (!hits.length) {
          if (reasons.has('io_error')) {
            const message = searchError ?? 'Some files in the selected scope could not be searched.';
            const detail = requestedRootResolution?.skillRef
              ? displayErrorMessage(message, requestedRoot, requestedRootDisplay) : message;
            return { content: `${errText('E_GREP_FAILED', detail)}\n${completion}`, isError: true };
          }
          if (reasons.has('protected_scope') && reasons.size === 1 && candidates === 0) {
            return { content: `No files were scanned in the privacy-protected workspace. Use an exact path with read_files, or ask the user to attach the file.\n${completion}` };
          }
          if (reasons.size) return { content: `0 matches in searched scope.\n${completion}` };
          if ((includeGlobs.length || excludeGlobs.length) && !candidates) {
            return { content: `No files matched glob filters in the searched scope. include=${includeGlobs.map(glob => glob.raw).join(', ') || '(all)'} exclude=${excludeGlobs.map(glob => glob.raw).join(', ') || '(none)'}\n${completion}` };
          }
          return { content: `No matches for ${useRegex ? `/${pattern}/${caseSensitive ? '' : 'i'}` : `"${pattern}"`} in the searched scope.\nscanned=${scanned} extracted=${extracted} skipped=${skipped} backend=${[...backends].join('+') || 'walk'} (extracted counts rich documents only; native text search is outside scanned)\n${completion}` };
        }
        const tail = `  scanned=${scanned} extracted=${extracted} skipped=${skipped} backend=${[...backends].join('+') || 'walk'}`;
        const visibleHits = requestedRootResolution?.skillRef
          ? hits.map(hit => ({ ...hit, path: displayDescendantPath(hit.path, requestedRoot, requestedRootDisplay) })) : hits;
        const capped = reasons.has('result_limit');
        if (mode === 'files') {
          const files = [...new Set(visibleHits.map(hit => hit.path))];
          return { content: `${files.length} file(s) with matches${capped ? ' (capped — narrow with glob)' : ''}${tail}\n${completion}\n${files.map(file => `  ${file}`).join('\n')}` };
        }
        if (mode === 'count') {
          const counts = new Map<string, number>();
          for (const hit of visibleHits) counts.set(hit.path, (counts.get(hit.path) || 0) + 1);
          return { content: `${counts.size} file(s), ${hits.length} match(es)${capped ? ` (capped at ${maxResults})` : ''}${tail}\n${completion}\n${[...counts.entries()].map(([file, count]) => `  ${file}: ${count}`).join('\n')}` };
        }
        return { content: `${hits.length} match(es)${capped ? ` (capped at ${maxResults})` : ''}${tail}\n${completion}\n${formatGrepFileResults(visibleHits)}` };
      } finally {
        budget.dispose();
        await regexMatcher?.dispose();
      }
    },
  };
}

// ── Factory ──────────────────────────────────────────────────────────────

// ── list_files ─────────────────────────────────────────────────────────────
//
// Overrides core-agent's builtin `list_files`, which does an unguarded
// `fs.readdir` and would let the model enumerate any directory on disk
// (e.g. ~/.ssh, other users' chat dirs) — bypassing the sandbox every other
// file tool enforces. This override applies the same scope gate as read_files.
function createListFilesTool(opts: FileToolsOpts): AgentTool {
  return {
    name: 'list_files',
    executionMode: 'parallel',
    description:
      'List direct children ("d <name>" directory, "f <name>" file). Use the JSON read_path when present, otherwise the name directly.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', minLength: 1, description: 'Directory relative to the working directory (use "." for that directory), a visible absolute directory, or @skill/<read-ref>[/relative-path] for a Skill advertised in this run.' },
      },
      required: ['path'],
    },
    async execute(input, ctx) {
      const raw = String(input.path ?? '');
      if (!raw) return { content: errText('E_BAD_INPUT', '`path` is required'), isError: true };
      const resolvedPath = resolveRequestedPath(opts, ctx, raw, { bareSkillRefTarget: 'root' });
      if (resolvedPath.error) return { content: resolvedPath.error, isError: true, observations: { fileFailure: resolvedPath.diagnostic } };
      const { abs, displayPath } = resolvedPath;

      const scopeErr = await gatePathAccess(opts, abs, 'list_files', ctx);
      if (scopeErr) {
        log.warn('list_files scope reject', { user_id: maskId(opts.userId), path: logPathRef(abs) });
        return { content: scopeErr, isError: true };
      }
      const disabledSkillErr = guardDisabledSkillAccess(opts, abs);
      if (disabledSkillErr) {
        log.warn('list_files disabled skill reject', { user_id: maskId(opts.userId), path: logPathRef(abs) });
        return { content: disabledSkillErr, isError: true };
      }

      try {
        const entries = await fileSystemForPath(abs).promises.readdir(abs, { withFileTypes: true });
        const here = !resolvedPath.skillRef && ctx.workingDir && abs === path.resolve(ctx.workingDir);
        const lines = entries.map((e) => {
          const kind = e.isDirectory() ? 'd' : 'f';
          const escaped = /[\x00-\x1f]/.test(e.name);
          if (here && !escaped) return `${kind} ${e.name}`;
          const visible = displayDescendantPath(path.join(abs, e.name), abs, displayPath);
          const address = fileToolReadPath(visible, ctx.workingDir);
          return `${kind} ${escaped ? JSON.stringify(e.name) : e.name}\tread_path=${JSON.stringify(address)}`;
        });
        return { content: lines.length ? lines.join('\n') : 'No direct children in the requested directory.' };
      } catch (err) {
        // Conversation workspaces are intentionally materialised only by the
        // first producing tool. Listing that not-yet-created cwd is therefore
        // semantically the same as listing an empty directory, not a failed
        // filesystem operation. Keep genuine typos/missing child paths as
        // errors so the model still gets useful path feedback.
        const code = (err as NodeJS.ErrnoException).code;
        const workingDir = ctx.workingDir ? path.resolve(ctx.workingDir) : '';
        if (code === 'ENOENT' && workingDir && abs === workingDir) {
          return { content: '(empty directory)' };
        }
        let resultCode = 'E_LIST_FAILED';
        if (code === 'ENOENT') resultCode = 'E_NOT_FOUND';
        else if (code === 'ENOTDIR') resultCode = 'E_NOT_DIRECTORY';
        log.warn('list_files failed', { user_id: maskId(opts.userId), path: logPathRef(abs), error: logErrorRef(err) });
        return {
          content: errText(resultCode, `${displayPath}: ${displayErrorMessage(err, abs, displayPath)}`),
          isError: true,
        };
      }
    },
  };
}

export function createFileTools(opts: FileToolsOpts): AgentTool[] {
  return [
    createReadFilesTool(opts),
    createSearchFilesTool(opts),
    createGrepFilesTool(opts),
    createListFilesTool(opts),
  ];
}

function isInsideRoot(root: string, candidate: string): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(candidate));
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}
