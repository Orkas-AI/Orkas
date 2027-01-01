/**
 * Office document tools backed by the bundled OfficeCLI engine
 * (`features/office/office_engine.ts`). Tier-1 built-in capability: a
 * non-technical user asks for a Word/Excel/PPT file in the main chat and gets
 * one, zero-config, cross-platform (incl. Windows), no MS Office installed.
 *
 * Tools: `create_docx`, `create_xlsx`, `create_pptx` (create → batch-fill →
 * first-page PNG preview) and `office_review` (validate/render an existing doc). They
 * follow the same conventions as `local-tools.ts`: re-read the local-execution
 * permission on every call, path-sandbox to the conversation's scope,
 * uniquify-on-collision, and fire `onFileWritten` so the produced-file chip
 * shows. The OfficeCLI resident daemon is always reaped in a `finally`.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { parameterError } from '../../../../bin/tool-parameter-errors.cjs';
import type { AgentTool, ToolContext, ToolResult, ToolResultImage, FileChangeObservation } from '#core-agent';
import { isPathAllowed } from '../../util/path-sandbox';
import { gateOutsideRead } from './outside-read-gate';
import { getWorkspacePath } from '../../features/user_workspace';
import { chatAttachmentDirForConversation } from '../../util/project-layout';
import { reserveUniquePath, renderRenameSignal } from '../../util/uniquify-path';
import { fileEditLock } from '../../util/locks';
import {
  officeCliAvailable, runOfficeCli, closeOfficeFile, OfficeCliError,
  OFFICECLI_DEFAULT_MAX_OUTPUT_BYTES, OFFICECLI_DEFAULT_TIMEOUT_MS,
} from '../../features/office/office_engine';
import { countWordPreviewPages, renderOfficePageToPng } from '../../features/office/office_page_renderer';
import { unassessedTextCollision, type TextCollisionAudit } from '../../features/office/pptx_text_collision';
import {
  buildDocxBatch, buildXlsxWorkbookBatch, buildPptxBatch, buildEditBatch, serializeOfficeBatch, normalizePptxLabelledSeries,
  type DocxParagraphSpec, type DocxTableSpec, type DocxImageSpec,
  buildXlsxCellProps, type XlsxCell, type XlsxCellProperties, type XlsxSheetSpec,
  type PptxSlideSpec, type PptxImageSpec, type PptxCreationOptions, PPTX_THEME_KEYS,
  type EditOp, type OfficeBatchOp, OfficeEditInputError,
} from './office-batch';
import { createLogger } from '../../logger';
import { logErrorRef, logPathRef, maskId, sanitizeLogText } from '../../util/log-redact';
import { appendOfficeIssues, auditPptxContrast } from './pptx-contrast';
import { auditPptxPictureAspect, readPptxPackage } from './pptx-picture-aspect';
import { auditXlsxChartRanges, xlsxColumnIndex } from './xlsx-chart-ranges';
import { parseXlsxAppendProbe, verifyXlsxAppend, xlsxAppendProbeSchema } from './xlsx-append-verification';
import { readDocxText } from './docx-read';
import { renderOfficeReadPayload } from './office-read-render';
import { OfficeCreationJournal, OfficeCreationStateError, officeCreationReceipt, type OfficeCreation } from '../../features/office/office_creation';
import { observeFileBefore, observeCommittedFile, recordCommittedHash, withCommittedFile } from './committed-file-observation';

const log = createLogger('office-tools');

function sha256Bytes(bytes: Buffer): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

function sha256File(file: string): string {
  return sha256Bytes(fs.readFileSync(file));
}

function shortRevision(sha256: string): string {
  return sha256.replace(/^sha256:/, '').slice(0, 16);
}

/** Stable model-visible identity for the artifact that now exists on disk.
 * Keep the surrounding prose for older clients while giving every model one
 * unambiguous path/revision pair to reuse for review, edit, and publication. */
function renderOfficeArtifactReceipt(file: string, change: FileChangeObservation | undefined): string {
  const hash = sha256File(file);
  recordCommittedHash(change, hash);
  return `\n<office-artifact>${JSON.stringify({
    artifact_path: path.resolve(file),
    artifact_revision: shortRevision(hash),
  })}</office-artifact>`;
}

function officeIssueCount(value: unknown): number | null {
  if (Array.isArray(value)) return value.length;
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  if (Number.isFinite(record.count) && Number(record.count) >= 0) {
    return Math.trunc(Number(record.count));
  }
  if (Array.isArray(record.issues)) return record.issues.length;
  return officeIssueCount(record.data);
}

type OfficeIssueSeverity = 'blocker' | 'warning' | 'info' | 'unknown';

const BLOCKING_OFFICE_ISSUE_SUBTYPES = new Set([
  'formula_ref_missing_sheet',
  'formula_eval_error',
  'chart_series_ref_missing_sheet',
  'definedname_broken',
  'definedname_target_missing',
  'broken_part_ref',
]);

const WARNING_OFFICE_ISSUE_SUBTYPES = new Set([
  'formula_not_evaluated',
  'formula_cache_stale',
  'field_not_evaluated',
  'field_cache_stale',
  'slide_field_not_evaluated',
  'notes_unresolved_rid',
  'chart_cache_stale',
]);

function parseOfficeCliOutput(stdout: string, stderr: string): unknown {
  const raw = (stdout || stderr || '').trim();
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return raw; }
}

function unwrapOfficeCliResult(value: unknown): { ok: true; data: unknown } | { ok: false; error: unknown } {
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    if (record.success === false) {
      return { ok: false, error: record.error ?? 'OfficeCLI returned success=false' };
    }
    if (record.success === true && Object.prototype.hasOwnProperty.call(record, 'data')) {
      return { ok: true, data: record.data };
    }
  }
  return { ok: true, data: value };
}

function officeIssueEntries(value: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(value)) {
    return value.filter((item): item is Record<string, unknown> => !!item && typeof item === 'object');
  }
  if (!value || typeof value !== 'object') return [];
  const record = value as Record<string, unknown>;
  if (Array.isArray(record.issues)) return officeIssueEntries(record.issues);
  return officeIssueEntries(record.data);
}

function officeIssueSeverity(issue: Record<string, unknown>): OfficeIssueSeverity {
  // Bundled OfficeCLI's IssueSeverity enum serializes as numbers:
  // Error=0, Warning=1, Info=2. Preserve string/subtype compatibility below.
  if (issue.severity === 0) return 'blocker';
  if (issue.severity === 1) return 'warning';
  if (issue.severity === 2) return 'info';
  const upstream = typeof issue.severity === 'string' ? issue.severity.trim().toLowerCase() : '';
  if (['blocker', 'error', 'fatal', 'critical'].includes(upstream)) return 'blocker';
  if (['warning', 'warn', 'advisory'].includes(upstream)) return 'warning';
  if (['info', 'information'].includes(upstream)) return 'info';

  const subtype = [issue.subtype, issue.type, issue.code]
    .find((value): value is string => typeof value === 'string' && !!value.trim())
    ?.trim().toLowerCase();
  if (subtype && BLOCKING_OFFICE_ISSUE_SUBTYPES.has(subtype)) return 'blocker';
  if (subtype && WARNING_OFFICE_ISSUE_SUBTYPES.has(subtype)) return 'warning';
  return 'unknown';
}

function summarizeOfficeIssueSeverities(value: unknown, count: number | null): Record<OfficeIssueSeverity, number> {
  const entries = officeIssueEntries(value);
  const summary: Record<OfficeIssueSeverity, number> = {
    blocker: 0,
    warning: 0,
    info: 0,
    unknown: 0,
  };
  for (const entry of entries) summary[officeIssueSeverity(entry)] += 1;
  if (count !== null && count > entries.length) summary.unknown += count - entries.length;
  return summary;
}

function compactXlsxStats(value: unknown): {
  sheet_count: number;
  total_cells: number;
  formula_cells: number;
  error_cells: number;
} | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  const data = record.data && typeof record.data === 'object'
    ? record.data as Record<string, unknown>
    : record;
  const fields = [data.sheets, data.totalCells, data.formulaCells, data.errorCells];
  if (!fields.every((field) => Number.isFinite(field) && Number(field) >= 0)) return null;
  return {
    sheet_count: Math.trunc(Number(data.sheets)),
    total_cells: Math.trunc(Number(data.totalCells)),
    formula_cells: Math.trunc(Number(data.formulaCells)),
    error_cells: Math.trunc(Number(data.errorCells)),
  };
}

export interface OfficeToolsOpts {
  /** Host-bound retained state; never an artifact-directory or model input. */
  creationStateDir?: string;
  /** Active uid — used to resolve the workspace + attachment sandbox roots. */
  userId?: string;
  /** Current conversation id — adds its attachment dir to the writable scope. */
  cid?: string;
  /** Who is asking, for the approval prompt a read outside the workspace may need. */
  agentId?: string;
  agentName?: string;
  /** Project scope for workspace resolution. */
  projectId?: string;
  /** Extra writable/readable roots (skill-edit / agent-edit dirs). */
  extraRoots?: readonly string[];
  /** Fires with the absolute path after a successful create. */
  onFileWritten?: (absPath: string) => void | Promise<void>;
  /** True when the path was already produced by this caller this turn →
   *  overwrite in place instead of uniquifying. */
  hasProducedPath?: (absPath: string) => boolean;
}

const creationJournals = new WeakMap<OfficeToolsOpts, OfficeCreationJournal>();

function withCreation(result: ToolResult, operation?: OfficeCreation): ToolResult {
  return operation ? { ...result, content: result.content + officeCreationReceipt(operation) } : result;
}

function errResult(code: string, msg: string): ToolResult {
  return { content: `${code}: ${msg}`, isError: true };
}

function isResidentDeliveryFailure(result: { stdout: string; stderr: string }): boolean {
  const message = `${result.stderr || ''}\n${result.stdout || ''}`;
  return /batch could not be delivered|main pipe (?:busy|unresponsive)|resident.+(?:busy|unresponsive)/i
    .test(message);
}

/** Native row codes that reject the authored input itself: a bad value or
 * type, a missing sheet/slide/parent or source file, or a missing or unknown
 * property/argument. Engine, I/O, permission and document-state codes stay out. */
const AUTHORING_REJECTION_CODES: ReadonlySet<string> = new Set([
  'invalid_value', 'unsupported_type',
  'not_found', 'path_not_found', 'invalid_path', 'file_not_found',
  'missing_property', 'missing_argument', 'invalid_argument',
  'unsupported_property', 'unsupported_properties',
]);

/** Only the native batch protocol can certify an authoring rejection. Error
 * prose and a nonzero exit alone are not correction authority. */
function atomicInputRejections(stdout: string, operationCount: number): Array<{ index: number; code: string; error?: unknown }> | null {
  try {
    const result = JSON.parse(stdout);
    const summary = result?.data?.summary;
    const rows = result?.data?.results;
    if (result?.success !== false || !summary || summary.atomicRolledBack !== true
      || summary.total !== operationCount || summary.executed !== operationCount || summary.skipped !== 0
      || !Number.isInteger(summary.failed) || summary.failed < 1
      || !Number.isInteger(summary.succeeded) || summary.succeeded < 0
      || summary.failed + summary.succeeded !== operationCount
      || !Array.isArray(rows) || rows.length !== operationCount) return null;
    const failed = rows.filter(row => row?.success === false);
    return failed.length === summary.failed
      && rows.every((row, index) => row?.index === index && typeof row.success === 'boolean')
      && failed.every(row => typeof row.code === 'string' && AUTHORING_REJECTION_CODES.has(row.code))
      ? failed : null;
  } catch { return null; }
}

/** The pinned native parser returns invalid_value with this message for an
 * empty flowchart. Use the submitted operation for attribution, never echoed
 * properties, and only suggest a change when the header confirms the escape. */
function pptxMermaidLineBreakHint(
  failures: NonNullable<ReturnType<typeof atomicInputRejections>>,
  ops: readonly OfficeBatchOp[],
  slides: readonly PptxSlideSpec[],
): string {
  const candidates = new Set(failures.filter(row => row.code === 'invalid_value'
    && typeof row.error === 'string' && row.error.startsWith('diagram has no nodes')).map(row => row.index));
  if (!candidates.size) return '';
  // The builder skips non-object slide entries and emits diagrams in array order.
  const slideIndices = slides.flatMap((slide, index) => slide && typeof slide === 'object' ? [index] : []);
  const diagramCounts = new Map<string, number>();
  const paths: string[] = [];
  for (const [index, op] of ops.entries()) {
    if (op.command !== 'add' || op.type !== 'diagram') continue;
    const diagramIndex = diagramCounts.get(op.parent) ?? 0;
    diagramCounts.set(op.parent, diagramIndex + 1);
    if (!candidates.has(index) || !/^[ \t]*(?:flowchart|graph)[ \t]+(?:TD|TB|BT|RL|LR)[ \t]*\\n/i.test(op.props.mermaid)) continue;
    const slide = /^\/slide\[(\d+)\]$/.exec(op.parent);
    const slideIndex = slide ? slideIndices[Number(slide[1]) - 1] : undefined;
    if (slideIndex === undefined) continue;
    paths.push(`slides[${slideIndex}].diagrams[${diagramIndex}].mermaid`);
    if (paths.length === 8) break;
  }
  return paths.length
    ? `${paths.join(', ')}: Found literal \\n after the flowchart header. Use actual line breaks between Mermaid statements. Preserve text inside node labels.\n`
    : '';
}

/** Workspace + attachment + extra roots for the current (uid, cid). Mirrors
 *  `local-tools.ts::allowedRootsFor`. */
function allowedRootsFor(opts: OfficeToolsOpts): string[] {
  const roots: string[] = [];
  if (opts.userId) {
    try {
      const ws = getWorkspacePath(opts.userId, opts.projectId, opts.cid);
      if (ws) roots.push(ws);
    } catch (err) { log.warn('resolve workspace failed', { user_id: maskId(opts.userId), project_id: maskId(opts.projectId), error: logErrorRef(err) }); }
    if (opts.cid) {
      try { roots.push(chatAttachmentDirForConversation(opts.userId, opts.cid)); }
      catch (err) { log.warn('resolve attachment dir failed', { user_id: maskId(opts.userId), cid: maskId(opts.cid), error: logErrorRef(err) }); }
    }
  }
  if (opts.extraRoots?.length) {
    for (const r of opts.extraRoots) if (r) roots.push(r);
  }
  return roots;
}

function isMineFor(opts: OfficeToolsOpts): (p: string) => boolean {
  const fn = opts.hasProducedPath;
  return (p) => {
    if (fn?.(p)) return true;
    return !!opts.extraRoots?.length && isPathAllowed(path.resolve(p), opts.extraRoots);
  };
}

function guardPath(opts: OfficeToolsOpts, abs: string, action: string): string | null {
  const roots = allowedRootsFor(opts);
  if (!roots.length) return `E_NO_SCOPE: no ${action} roots for this conversation`;
  if (!isPathAllowed(abs, roots)) {
    return `E_PATH_OUT_OF_SCOPE: path is outside the conversation's ${action} scope (workspace + attachments): ${abs}`;
  }
  return null;
}

/** A file read elsewhere on the computer follows the user's access setting, as the file
 *  tools do; outputs keep to the workspace (guardPath 'writable'). */
async function guardRead(opts: OfficeToolsOpts, abs: string, operation: string, ctx?: ToolContext): Promise<string | null> {
  const gate = await gateOutsideRead({
    userId: opts.userId ?? '',
    ...(opts.cid ? { cid: opts.cid } : {}),
    ...(opts.agentId ? { agentId: opts.agentId } : {}),
    ...(opts.agentName ? { agentName: opts.agentName } : {}),
    roots: allowedRootsFor(opts),
    abs,
    operation,
    ...(ctx ? { ctx } : {}),
  });
  return gate.ok === false ? `${gate.code}: ${gate.message}` : null;
}

/** Resolve an embedded image `src` against the conversation's readable scope:
 *  returns the absolute path, or an error message. An image must live in the
 *  workspace / attachment scope (same sandbox as reads) and exist on disk —
 *  OfficeCLI embeds it by copying the bytes at create time. */
async function resolveImagePath(opts: OfficeToolsOpts, ctx: ToolContext, rawSrc: unknown, operation: string): Promise<{ abs: string } | { error: string }> {
  const raw = typeof rawSrc === 'string' ? rawSrc.trim() : '';
  if (!raw) return { error: 'an image requires a `src` path' };
  const abs = path.resolve(ctx.workingDir ?? '.', raw);
  const scopeErr = await guardRead(opts, abs, operation, ctx);
  if (scopeErr) return { error: scopeErr.replace(/^E_[A-Z_]+:\s*/, '') };
  if (!fs.existsSync(abs)) return { error: `image not found: ${abs}` };
  return { abs };
}

/** The extension OfficeCLI needs for a PNG or JPEG whose name says otherwise
 *  (a JPEG saved as `.png`, or the reverse); undefined when they agree or the
 *  format is not confirmed from its signature. */
async function pptxImageMislabeledExtension(file: string): Promise<'.png' | '.jpg' | undefined> {
  const extension = path.extname(file).toLowerCase();
  const expected = extension === '.png' ? 'PNG' : ['.jpeg', '.jpg'].includes(extension) ? 'JPEG' : undefined;
  if (!expected) return;
  try {
    const handle = await fs.promises.open(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    try {
      if (!(await handle.stat()).isFile()) return;
      const head = Buffer.alloc(8);
      const { bytesRead } = await handle.read(head, 0, head.length, 0);
      const actual = bytesRead === 8 && head.equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
        ? 'PNG' : bytesRead >= 3 && head[0] === 255 && head[1] === 216 && head[2] === 255 ? 'JPEG' : undefined;
      if (actual && actual !== expected) return actual === 'PNG' ? '.png' : '.jpg';
    } finally { await handle.close(); }
  } catch { /* Let OfficeCLI report files whose format cannot be confirmed. */ }
}

const LOCAL_FILE_PROP = /^(?:src|source|file|filename|filepath|path|template|templatepath|image(?:src|path|file)|media(?:src|path|file)|ole(?:src|path|file)|embeddedobject(?:src|path|file))$/i;
const LINK_PROP = /^(?:url|uri|href|link|hyperlink)$/i;
const UNSAFE_LINK_SCHEME = /^(?:data|file|javascript|vbscript):/i;

function uriScheme(value: string): string {
  if (/^[A-Za-z]:[\\/]/.test(value)) return '';
  return value.match(/^([A-Za-z][A-Za-z0-9+.-]*):/)?.[1]?.toLowerCase() || '';
}

/**
 * Validate and normalize model-controlled edit properties before they reach
 * OfficeCLI. Properties that make the engine read a local file are resolved
 * against the conversation sandbox. Link-like properties may embed ordinary
 * web links, but active/local schemes are rejected. Walk nested values too so
 * a future richer operation schema cannot accidentally bypass this boundary.
 */
async function normalizeEditProps(
  opts: OfficeToolsOpts,
  ctx: ToolContext,
  raw: unknown,
  key = '',
): Promise<{ value: unknown } | { error: string }> {
  if (Array.isArray(raw)) {
    const out: unknown[] = [];
    for (const item of raw) {
      const normalized = await normalizeEditProps(opts, ctx, item, key);
      if ('error' in normalized) return normalized;
      out.push(normalized.value);
    }
    return { value: out };
  }
  if (raw && typeof raw === 'object') {
    const out: Record<string, unknown> = {};
    for (const [childKey, childValue] of Object.entries(raw as Record<string, unknown>)) {
      const normalized = await normalizeEditProps(opts, ctx, childValue, childKey.replace(/[^A-Za-z]/g, ''));
      if ('error' in normalized) return normalized;
      out[childKey] = normalized.value;
    }
    return { value: out };
  }
  if (typeof raw !== 'string') return { value: raw };

  const value = raw.trim();
  if (LOCAL_FILE_PROP.test(key)) {
    if (!value) return { error: `file-bearing property \`${key}\` requires a path` };
    if (uriScheme(value)) {
      return { error: `file-bearing property \`${key}\` does not accept URI references` };
    }
    const abs = path.resolve(ctx.workingDir ?? '.', value);
    const scopeErr = await guardRead(opts, abs, 'edit_office', ctx);
    if (scopeErr) return { error: scopeErr.replace(/^E_[A-Z_]+:\s*/, '') };
    let stat: fs.Stats;
    try { stat = fs.statSync(abs); }
    catch { return { error: `referenced file not found: ${abs}` }; }
    if (!stat.isFile()) return { error: `referenced path is not a file: ${abs}` };
    return { value: abs };
  }
  if (LINK_PROP.test(key) && UNSAFE_LINK_SCHEME.test(value)) {
    return { error: `link property \`${key}\` uses an unsafe URI scheme` };
  }
  return { value: raw };
}

async function normalizeEditOperations(
  opts: OfficeToolsOpts,
  ctx: ToolContext,
  raw: unknown,
): Promise<{ operations: EditOp[] } | { error: string; field: string }> {
  if (!Array.isArray(raw) || !raw.length) return {
    error: 'Supply a non-empty operations array with set, add or remove actions. For inspection use office_read.',
    field: 'operations',
  };
  const operations: EditOp[] = [];
  const fieldsByAction: Readonly<Record<string, ReadonlySet<string>>> = {
    set: new Set(['action', 'path', 'props']),
    add: new Set(['action', 'parent', 'type', 'props']),
    remove: new Set(['action', 'path']),
  };
  for (const [index, item] of raw.entries()) {
    const field = `operations[${index}]`;
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { field, error: `${field} must be an object` };
    }
    const operation = item as Record<string, unknown>;
    const action = String(operation.action ?? '');
    const allowed = Object.hasOwn(fieldsByAction, action) && fieldsByAction[action];
    if (!allowed) {
      return { field: `${field}.action`, error: `${field}.action must be set, add, or remove` };
    }
    const unexpected = Object.keys(operation).filter((key) => !allowed.has(key)).sort();
    if (unexpected.length) {
      const declared = unexpected.filter(key => ['path', 'parent', 'type', 'props'].includes(key));
      return { field, error: `edit_office ${action} at ${field} does not accept: ${declared.join(', ') || 'unknown fields'}. Allowed: ${[...allowed].join(', ')}.` };
    }
    const normalizedProps = await normalizeEditProps(opts, ctx, operation.props);
    if ('error' in normalizedProps) return { field: `${field}.props`, error: normalizedProps.error };
    operations.push({
      ...operation,
      ...(operation.props !== undefined ? { props: normalizedProps.value } : {}),
    } as EditOp);
  }
  return { operations };
}

function xlsxTablePlacementError(operations: readonly EditOp[]): ToolResult | null {
  for (const [index, operation] of operations.entries()) {
    if (operation.action !== 'add' || operation.type !== 'table') continue;
    const ref = operation.props?.ref;
    const range = operation.props?.range;
    const hasPlacement = (typeof ref === 'string' && ref.trim())
      || (typeof range === 'string' && range.trim());
    if (!hasPlacement) {
      return parameterError(`Excel add-table operation at operations[${index}] requires props.ref or props.range (e.g. "A1:G6")`,
        [`operations[${index}].props`]);
    }
  }
  return null;
}

const XLSX_CELL_WRAPPER_PATH = /\/cell\[[^\]]+\](?:\/|$)/i;
const XLSX_A1_LIKE_TAIL = /^[A-Za-z]+[0-9]+(?::[A-Za-z]+[0-9]+)?$/;
const XLSX_A1_TAIL = /^([A-Za-z]{1,3})([1-9][0-9]*)(?::([A-Za-z]{1,3})([1-9][0-9]*))?$/;
const XLSX_MAX_ROW = 1_048_576;
const XLSX_MAX_COLUMN = 16_384; // XFD

// The first segment names a worksheet, even when it looks like an A1 reference (e.g. Q1).
function xlsxCellTail(target: string): string {
  const parts = target.split('/').filter(Boolean);
  return parts.length > 1 ? parts[parts.length - 1] : '';
}

function xlsxA1TailError(tail: string): string | null {
  if (!XLSX_A1_LIKE_TAIL.test(tail)) return null;
  const match = tail.match(XLSX_A1_TAIL);
  if (!match) return `invalid XLSX cell path segment \`${tail}\``;
  const [, startColumn, startRow, endColumn, endRow] = match;
  const invalid = xlsxColumnIndex(startColumn) > XLSX_MAX_COLUMN
    || Number(startRow) > XLSX_MAX_ROW
    || (!!endColumn && xlsxColumnIndex(endColumn) > XLSX_MAX_COLUMN)
    || (!!endRow && Number(endRow) > XLSX_MAX_ROW);
  return invalid ? `XLSX cell path segment \`${tail}\` is outside A1:XFD1048576` : null;
}

/** Validate only XLSX-specific cell addressing while leaving sheet, table,
 * chart, picture, row, and column paths to OfficeCLI. Ordinary cell targets
 * use `/Sheet/A1` (or an A1 range); the XML-like `/cell[A1]` form is never a
 * valid stable XLSX path. */
function xlsxTargetPathError(target: unknown): string | null {
  if (typeof target !== 'string' || !target) return null;
  if (XLSX_CELL_WRAPPER_PATH.test(target)) {
    return `XLSX cells use an A1 path such as \`/Sheet1/A2\`; do not use \`/Sheet1/cell[A2]\``;
  }
  return xlsxA1TailError(xlsxCellTail(target));
}

function xlsxEditContractError(operations: readonly EditOp[]): ToolResult | null {
  for (const [index, operation] of operations.entries()) {
    const target = operation.action === 'add' ? operation.parent : operation.path;
    const pathError = xlsxTargetPathError(target);
    if (pathError) return parameterError(`operations[${index}]: ${pathError}`,
      [`operations[${index}].${operation.action === 'add' ? 'parent' : 'path'}`]);
    if (
      operation.action === 'add'
      && operation.type === 'cell'
      && operation.props
      && Object.prototype.hasOwnProperty.call(operation.props, 'cell')
    ) {
      return parameterError(`operations[${index}]: XLSX cell placement belongs in the parent A1 path, e.g. \`parent:"/Sheet1/A2"\`; do not use \`props.cell\`. For an ordinary write, prefer \`action:"set"\` with \`path:"/Sheet1/A2"\`.`,
        [`operations[${index}].props.cell`]);
    }
  }
  return null;
}

// Match the position and native-ID selectors returned for slide shapes.
// Other PPTX objects and selector forms still use the native engine's validation.
const PPTX_SHAPE_EDIT_TARGET = /^\/slide\[[1-9][0-9]*\]\/shape\[(?:@id=)?[1-9][0-9]*\]$/;

function pptxShapeValueError(operations: readonly EditOp[]): ToolResult | undefined {
  for (const [index, operation] of operations.entries()) {
    if (operation.action !== 'set' || typeof operation.path !== 'string'
      || !PPTX_SHAPE_EDIT_TARGET.test(operation.path) || !operation.props
      || !Object.prototype.hasOwnProperty.call(operation.props, 'value')) continue;
    const field = `operations[${index}].props.value`;
    return parameterError(
      `Remove ${field}. Use props.text to set PPTX shape text. No files were modified.`,
      [field],
      'invalid_value',
    );
  }
}

function normalizeXlsxCellSetOperations(operations: readonly EditOp[]): EditOp[] {
  return operations.map((operation) => {
    if (operation.action !== 'set' || !operation.props) return operation;
    if (!XLSX_A1_TAIL.test(xlsxCellTail(operation.path))) return operation;
    return {
      ...operation,
      props: buildXlsxCellProps(operation.props as XlsxCellProperties, { allowEmptyValue: true }),
    };
  });
}

const EDIT_OBSERVATION_LIMIT = 32;
const EDIT_RECEIPT_LIST_LIMIT = 16;
const XLSX_CELL_EDIT_PATH = /^\/[^/]+\/[A-Za-z]{1,3}[1-9]\d*$/;

type EditObservationPlan = {
  /** Distinct `set` targets read completely before and after the batch. */
  paths: string[];
  /** Distinct `set` targets whose effect is not observed. */
  unobserved: number;
  /** Operation counts when the batch adds or removes nodes. */
  structural: { set: number; add: number; remove: number } | null;
};

// A complete read of these targets is bounded. Workbook/sheet/range, document
// body and slide roots can be large, and a depth-limited read could miss a
// child change and falsely report "unchanged".
function observableEditPath(target: string, ext: string): boolean {
  if (ext === '.xlsx') return XLSX_CELL_EDIT_PATH.test(target);
  if (target === '/' || !target.startsWith('/')) return false;
  if (ext === '.docx') return !/^\/body\/?$/.test(target);
  return !/^\/slide\[[^\]]+\]\/?$/.test(target);
}

// Structural edits can move or create targets, so a batch that adds or
// removes nodes reports operation counts instead of per-path effects.
function editObservationPlan(ops: readonly OfficeBatchOp[], ext: string): EditObservationPlan {
  const counts = { set: 0, add: 0, remove: 0 };
  for (const op of ops) counts[op.command]++;
  if (counts.add || counts.remove) return { paths: [], unobserved: 0, structural: counts };
  const targets = [...new Set(ops.flatMap(op => op.command === 'set' ? [op.path] : []))];
  const observable = targets.filter(target => observableEditPath(target, ext)).slice(0, EDIT_OBSERVATION_LIMIT);
  return { paths: observable, unobserved: targets.length - observable.length, structural: null };
}

type BatchRow = { index: number; success: boolean; error?: string; output?: unknown };

function observedNodes(row: BatchRow | undefined, index: number): Array<Record<string, unknown>> | undefined {
  if (!row?.success || row.index !== index) return;
  const nodes = (row.output as { results?: unknown } | undefined)?.results;
  return Array.isArray(nodes) && nodes.length && nodes.every(node => !!node && typeof node === 'object')
    ? nodes as Array<Record<string, unknown>>
    : undefined;
}

function receiptValue(text: string): string {
  return JSON.stringify(text.length > 120 ? text.slice(0, 120) + '…' : text).replace(/</g, '\\u003c');
}

function nodeValue(node: Record<string, unknown>): string | undefined {
  const format = node.format as { formula?: unknown; type?: unknown } | undefined;
  if (typeof format?.formula === 'string' && format.formula) return '=' + format.formula;
  // OfficeCLI reads a blank cell as "(empty)" with no value type; a literal
  // "(empty)" string carries type String.
  if (node.type === 'cell' && node.text === '(empty)' && format?.type === undefined) return '';
  return typeof node.text === 'string' ? node.text : undefined;
}

function changedNodeDetail(before: Array<Record<string, unknown>>, after: Array<Record<string, unknown>>): string {
  const [first, last] = [before[0], after[0]];
  const [from, to] = [nodeValue(first), nodeValue(last)];
  if (from !== undefined && to !== undefined && from !== to) return `${receiptValue(from)} → ${receiptValue(to)}`;
  const keys = new Set<string>();
  const formatOf = (node: Record<string, unknown>) => (node.format && typeof node.format === 'object' ? node.format : {}) as Record<string, unknown>;
  for (const key of new Set([...Object.keys(formatOf(first)), ...Object.keys(formatOf(last))])) {
    if (JSON.stringify(formatOf(first)[key]) !== JSON.stringify(formatOf(last)[key])) keys.add(key);
  }
  if (keys.size === 0 || before.length !== after.length
    || JSON.stringify(first.children) !== JSON.stringify(last.children)) keys.add('content');
  const list = [...keys].slice(0, 6).map(key => key.replace(/[<>\n\r]/g, ''));
  return `changed ${list.join(', ')}${keys.size > list.length ? ', …' : ''}`;
}

/** Report each observed target's effective result: changed, unchanged, or not observed. */
function editEffectSummary(plan: EditObservationPlan, results: BatchRow[], opCount: number, observationSkipped: boolean): string {
  if (plan.structural) {
    const { set, add, remove } = plan.structural;
    const applied = [set && `${set} set`, add && `${add} add`, remove && `${remove} remove`].filter(Boolean).join(', ');
    return `\nApplied ${applied}; per-path effects are not itemized because the batch adds or removes nodes.`;
  }
  const changed: string[] = [];
  const unchanged: string[] = [];
  let unobserved = plan.unobserved;
  plan.paths.forEach((target, i) => {
    const before = observationSkipped ? undefined : observedNodes(results[i], i);
    const afterIndex = plan.paths.length + opCount + i;
    const after = observationSkipped ? undefined : observedNodes(results[afterIndex], afterIndex);
    const label = target.replace(/</g, '\\u003c');
    if (!before || !after) unobserved++;
    else if (JSON.stringify(before) === JSON.stringify(after)) unchanged.push(label);
    else changed.push(`${label}: ${changedNodeDetail(before, after)}`);
  });
  const counts = [`${changed.length} changed`, `${unchanged.length} unchanged`];
  if (unobserved) counts.push(`${unobserved} not observed`);
  const lines = [`Effective changes: ${counts.join(', ')}.`, ...changed.slice(0, EDIT_RECEIPT_LIST_LIMIT)];
  if (changed.length > EDIT_RECEIPT_LIST_LIMIT) lines.push(`${changed.length - EDIT_RECEIPT_LIST_LIMIT} more changed target(s) not listed`);
  if (unchanged.length) {
    const shown = unchanged.slice(0, EDIT_RECEIPT_LIST_LIMIT).join(', ');
    lines.push(`Unchanged (already had the requested result): ${shown}${unchanged.length > EDIT_RECEIPT_LIST_LIMIT ? `, and ${unchanged.length - EDIT_RECEIPT_LIST_LIMIT} more` : ''}`);
  }
  return '\n' + lines.join('\n');
}

function editedCopyPath(source: string): string {
  const ext = path.extname(source);
  return path.join(path.dirname(source), `${path.basename(source, ext)}-edited${ext}`);
}

async function acquireFileLocks(absPaths: readonly string[]): Promise<() => void> {
  const releases: Array<() => void> = [];
  try {
    for (const abs of [...new Set(absPaths.map((item) => path.resolve(item)))].sort()) {
      releases.push(await fileEditLock(abs).acquire());
    }
  } catch (err) {
    for (const release of releases.reverse()) release();
    throw err;
  }
  return () => {
    for (const release of releases.reverse()) release();
  };
}

/** Keep the original failure for explicit review; optional create/edit previews
 * remain best-effort. No retry or recovery decision belongs to this boundary. */
async function renderToImage(file: string, cwd: string, page: string, signal?: AbortSignal, onTextCollisionAudit?: (audit: TextCollisionAudit) => void): Promise<
  { image: ToolResultImage; error?: never } | { image?: never; error: ReturnType<typeof officeRenderFailure> }
> {
  try {
    const png = onTextCollisionAudit
      ? await renderOfficePageToPng(file, cwd, page, signal, { onTextCollisionAudit })
      : await renderOfficePageToPng(file, cwd, page, signal);
    return { image: { data: png.toString('base64'), mediaType: 'image/png' } };
  } catch (err) {
    const error = logErrorRef(err);
    log.warn('render error', { error });
    return { error: officeRenderFailure(err, error.message) };
  }
}

function officeRenderFailure(error: unknown, message: unknown): { message: string; source_code?: string; exit_code?: number } {
  const details = error instanceof Error ? error as Error & { code?: unknown; exitCode?: unknown } : undefined;
  // Reuse the existing bounded, redacted log message without scanning it again.
  // Cutting raw text before redaction can expose an incomplete quoted secret.
  // Codes come from structured fields only, never from error-looking prose.
  return {
    message: typeof message === 'string' && message ? message : 'No error details were provided.',
    ...(typeof details?.code === 'string' && details.code ? { source_code: sanitizeLogText(details.code).slice(0, 64) } : {}),
    ...(typeof details?.exitCode === 'number' && Number.isSafeInteger(details.exitCode) ? { exit_code: details.exitCode } : {}),
  };
}

/** A private, complete file is linked exclusively into a fresh destination.
 * External writers do not participate in our mutex; EEXIST must select another
 * name rather than replacing their bytes. Cap continuous collision storms. */
async function publishNewOfficeFile(
  workPath: string, requestedPath: string, reservedPath: string, signal?: AbortSignal,
  beforePublish?: (selected: string) => Promise<void>,
  onPromotion?: () => void,
  exactDestination = false,
): Promise<string> {
  for (let attempt = 0; attempt < 32; attempt++) {
    signal?.throwIfAborted();
    const retry = attempt === 0 ? undefined : await reserveUniquePath(requestedPath, () => false, signal);
    const finalPath = retry?.finalPath ?? reservedPath;
    try {
      await beforePublish?.(finalPath);
      signal?.throwIfAborted();
      try {
        onPromotion?.();
        fs.linkSync(workPath, finalPath);
        return finalPath;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        if (exactDestination) throw new OfficeCliError('E_OFFICE_OUTPUT_CONFLICT',
          'The selected output name became occupied while creating. The existing file was preserved.');
      }
    } finally {
      retry?.release();
    }
  }
  throw new Error('Office output could not be saved because destination names kept changing.');
}

function officeFileIdentity(file: string): string | undefined {
  try {
    const stat = fs.lstatSync(file, { bigint: true });
    return stat.isFile() ? [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':') : undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return undefined;
  }
}

// A callback or preview can yield to another editor after the bytes are published.
function assertPublishedVersion(file: string, version: string | undefined): void {
  if (!version || officeFileIdentity(file) !== version) {
    throw new OfficeCliError('E_OFFICE_OUTPUT_CONFLICT', 'The published file changed or disappeared before delivery.');
  }
}

/** Shared create pipeline: uniquify → create → batch-fill → preview → emit.
 *  The OfficeCLI resident is reaped in a `finally`. Caller has already checked
 *  the permission gate, engine availability, extension, and output sandbox. */
/**
 * Requester decision 2026-12-05: input refused before anything is dispatched
 * (an image that cannot be used, a production-input, locale or legacy-field
 * error) leaves no artifact, but without a receipt the creation Skills must not
 * call again, so a mistyped image path ended the deck. Attach the receipt of a
 * correctable record that spends no attempt: the corrected call, named by
 * `retry_of` or sent again, is still the first dispatch. An existing operation
 * at the path keeps its own receipt. Structural DOCX content errors keep their
 * non-reserving preflight (c1349a7ed6).
 */
async function rejectBeforeCreation(
  opts: OfficeToolsOpts, inputAbs: string, input: Record<string, unknown>, rejection: ToolResult,
): Promise<ToolResult> {
  const submitted: Record<string, unknown> = { ...input };
  delete submitted.retry_of;
  const fingerprint = createHash('sha256').update(JSON.stringify(['before-dispatch', submitted])).digest('hex');
  try {
    const operation = await creationJournals.get(opts)!
      .refuse(inputAbs, fingerprint, input.retry_of, path.extname(inputAbs).toLowerCase() === '.docx');
    return withCreation(rejection, operation);
  } catch {
    return rejection;
  }
}

async function runCreate(
  opts: OfficeToolsOpts,
  ctx: ToolContext,
  args: {
    inputAbs: string;
    createFlags: string[];
    ops: OfficeBatchOp[];
    /** Batch actually sent when it differs from `ops` only in private input copies. */
    dispatchOps?: OfficeBatchOp[];
    pptxSlides?: readonly PptxSlideSpec[];
    wantPreview: boolean;
    noun: string;
    unit: string;
    unitCount: number;
    retryOf?: unknown;
  },
): Promise<ToolResult> {
  // Resolve inside the try so a uniquify failure (collision exhaustion) returns
  // a ToolResult like every other error path instead of throwing past the
  // contract; finalPath/cwd default to the requested path for the finally.
  let finalPath = args.inputAbs;
  let cwd = path.dirname(finalPath);
  let renamed = false;
  let tempDir = '';
  let workPath = '';
  let releaseLocks: (() => void) | null = null;
  let releaseReservation: (() => void) | undefined;
  let operation: OfficeCreation | undefined;
  let published = false;
  let replacementIdentity: string | undefined;
  let promotionStarted = false;
  let committedChange: FileChangeObservation | undefined;
  const journal = creationJournals.get(opts)!;
  try {
    const fingerprint = createHash('sha256').update(JSON.stringify([args.createFlags, args.ops])).digest('hex');
    const admission = await journal.begin(args.inputAbs, fingerprint, args.retryOf, path.extname(args.inputAbs).toLowerCase() === '.docx');
    if (admission.error) return withCreation(errResult('E_OFFICE_RETRY_NOT_ALLOWED', admission.error), admission.operation);
    operation = admission.operation!;
    // A corrected attempt has never published a file. Even conversation-owned
    // bytes that appeared meanwhile belong to other work and must survive.
    // Creation and copy-edit publication share the host's output reservation
    // registry, including other long-running producers and ordinary writes.
    const canRefine = args.retryOf === undefined && operation.attempt === 1 ? isMineFor(opts) : () => false;
    const claim = await reserveUniquePath(args.inputAbs, canRefine, ctx.signal);
    ({ finalPath, renamed, release: releaseReservation } = claim);
    cwd = path.dirname(finalPath);
    fs.mkdirSync(cwd, { recursive: true });
    // Capture ownership before waiting: an outside replacement during lock
    // admission is independent work, just like a replacement during creation.
    if (canRefine(finalPath)) replacementIdentity = officeFileIdentity(finalPath);
    releaseLocks = await acquireFileLocks([finalPath]);
    tempDir = fs.mkdtempSync(path.join(cwd, '.orkas-office-create-'));
    workPath = path.join(tempDir, path.basename(finalPath));

    const created = await runOfficeCli(['create', workPath, ...args.createFlags], {
      cwd: tempDir, ...(ctx.signal ? { signal: ctx.signal } : {}),
    });
    if (created.code !== 0) {
      await journal.finish(operation, 'failed');
      return withCreation(errResult('E_OFFICE_CREATE_FAILED', created.stderr || created.stdout || `exit ${created.code}`), operation);
    }

    if (args.ops.length) {
      let batched = await runOfficeCli(['batch', workPath, '--json'], {
        cwd: tempDir, stdin: serializeOfficeBatch(args.dispatchOps ?? args.ops), ...(ctx.signal ? { signal: ctx.signal } : {}),
      });
      // A lost resident reply does not prove the batch was unapplied. Restart
      // this private creation once at a new path; never replay non-idempotent
      // operations against the possibly mutated file. Existing user files and
      // ordinary authoring/validation failures are not retry targets.
      if (batched.code !== 0 && isResidentDeliveryFailure(batched)) {
        await closeOfficeFile(workPath, tempDir);
        ctx.signal?.throwIfAborted();
        const retryDir = fs.mkdtempSync(path.join(tempDir, 'retry-'));
        workPath = path.join(retryDir, path.basename(finalPath));
        const recreated = await runOfficeCli(['create', workPath, ...args.createFlags], {
          cwd: tempDir, ...(ctx.signal ? { signal: ctx.signal } : {}),
        });
        if (recreated.code !== 0) {
          await journal.finish(operation, 'unknown');
          return withCreation(errResult('E_OFFICE_CREATE_FAILED', recreated.stderr || recreated.stdout || `exit ${recreated.code}`), operation);
        }
        batched = await runOfficeCli(['batch', workPath, '--json'], {
          cwd: tempDir, stdin: serializeOfficeBatch(args.dispatchOps ?? args.ops), ...(ctx.signal ? { signal: ctx.signal } : {}),
        });
      }
      if (batched.code !== 0) {
        const rejectedInput = atomicInputRejections(batched.stdout, args.ops.length);
        await journal.finish(operation, rejectedInput ? operation.attempt === 1 ? 'retryable' : 'failed' : 'unknown');
        const hint = rejectedInput && args.pptxSlides ? pptxMermaidLineBreakHint(rejectedInput, args.ops, args.pptxSlides) : '';
        return withCreation(errResult('E_OFFICE_BATCH_FAILED', hint + (batched.stderr || batched.stdout || `exit ${batched.code}`)), operation);
      }
    }

    const preview = args.wantPreview ? (await renderToImage(workPath, tempDir, '1', ctx.signal)).image : undefined;
    await closeOfficeFile(workPath, tempDir);
    ctx.signal?.throwIfAborted();
    let backupPath = '';
    // Only the same prior owned revision may be replaced. A path registered
    // earlier in the turn does not establish ownership of later outside bytes.
    let replaceOwned = replacementIdentity !== undefined && officeFileIdentity(finalPath) === replacementIdentity;
    if (replaceOwned) {
      await closeOfficeFile(finalPath, cwd);
      replaceOwned = officeFileIdentity(finalPath) === replacementIdentity;
    }
    if (replaceOwned) {
      await journal.bindFinal(operation, finalPath);
      ctx.signal?.throwIfAborted();
      replaceOwned = officeFileIdentity(finalPath) === replacementIdentity;
    }
    if (replaceOwned) {
      backupPath = path.join(tempDir, `.previous-${path.basename(finalPath)}`);
      const before = observeFileBefore(finalPath);
      promotionStarted = true;
      fs.renameSync(finalPath, backupPath);
      try {
        fs.renameSync(workPath, finalPath);
        published = true;
        committedChange = observeCommittedFile(finalPath, before, { binary: true });
      }
      catch (error) {
        if (fs.existsSync(backupPath) && !fs.existsSync(finalPath)) fs.renameSync(backupPath, finalPath);
        throw error;
      }
    } else {
      finalPath = await publishNewOfficeFile(workPath, args.inputAbs, finalPath, ctx.signal,
        selected => journal.bindFinal(operation!, selected), () => { promotionStarted = true; },
        operation.attempt === 2 || args.retryOf !== undefined);
      renamed = finalPath !== args.inputAbs;
      cwd = path.dirname(finalPath);
      published = true;
      committedChange = observeCommittedFile(finalPath, { exists: false }, { binary: true });
    }
    const publishedVersion = officeFileIdentity(finalPath);
    // Publication is already durable. Register the saved artifact before
    // fallible bookkeeping/backup cleanup so a later error cannot hide it
    // from the turn's produced-file delivery. Keep that error and no-replay
    // state; registration does not claim the whole task or QA completed.
    if (opts.onFileWritten) {
      try { await opts.onFileWritten(finalPath); }
      catch (err) { log.warn('onFileWritten callback failed', { path: logPathRef(finalPath), error: logErrorRef(err) }); }
    }
    await journal.finish(operation, 'published');
    if (backupPath) fs.rmSync(backupPath, { force: true });
    assertPublishedVersion(finalPath, publishedVersion);

    const n = args.unitCount;
    const base = `${args.noun} created: ${finalPath} (${n} ${args.unit}${n === 1 ? '' : 's'})`;
    const renameSignal = renamed ? renderRenameSignal(args.inputAbs, finalPath) : '';
    const content = `${base}${renameSignal}${renderOfficeArtifactReceipt(finalPath, committedChange)}`;
    return withCreation(withCommittedFile({ content, ...(preview ? { images: [preview] } : {}) }, committedChange), operation);
  } catch (err) {
    if (operation?.status === 'started') {
      // Only the host knows promotion has not started. A native timeout or
      // cancellation can leave uncertain private bytes, but no delivered file.
      const interrupted = !promotionStarted && ((err instanceof OfficeCliError
        && ['E_OFFICE_TIMEOUT', 'E_OFFICE_ABORTED'].includes(err.code))
        || (ctx.signal?.aborted && err === ctx.signal.reason));
      const status = published ? 'published' : interrupted ? operation.attempt === 1 ? 'retryable' : 'failed' : 'unknown';
      try { await journal.finish(operation, status, interrupted); }
      catch { operation.status = published ? 'published' : 'unknown'; }
    }
    if (!operation) return errResult('E_OFFICE_CREATION_STATE_UNAVAILABLE', 'Creation state could not be verified; no Office creation was dispatched.');
    const code = err instanceof OfficeCreationStateError ? 'E_OFFICE_CREATION_STATE_UNAVAILABLE'
      : err instanceof OfficeCliError ? err.code : 'E_OFFICE_CREATE_FAILED';
    return withCreation(withCommittedFile(errResult(code, (err as Error).message), committedChange), operation);
  } finally {
    try {
      if (workPath && tempDir) await closeOfficeFile(workPath, tempDir);
      if (published && fs.existsSync(finalPath)) await closeOfficeFile(finalPath, cwd);
    } finally {
      if (releaseLocks) releaseLocks();
      releaseReservation?.();
      if (tempDir) {
        try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* ignore */ }
      }
    }
  }
}

/** Validate gate + engine + extension + output sandbox, returning the resolved
 *  absolute path or a ToolResult error. */
function prepareOutput(
  opts: OfficeToolsOpts, ctx: ToolContext, input: Record<string, unknown>, ext: string,
): { abs: string } | { error: ToolResult } {
  if (!officeCliAvailable()) {
    return { error: errResult('E_OFFICE_ENGINE_MISSING',
      'the built-in Office engine is not available on this build; nothing was created. Do not claim a file was created.') };
  }
  const rawPath = String(input.path ?? '');
  if (!rawPath) return { error: errResult('E_BAD_INPUT', '`path` is required') };
  const abs = path.resolve(ctx.workingDir ?? '.', rawPath);
  if (path.extname(abs).toLowerCase() !== ext) {
    return { error: errResult('E_BAD_INPUT', `this tool requires a \`${ext}\` path`) };
  }
  const scopeErr = guardPath(opts, abs, 'writable');
  if (scopeErr) {
    log.warn('office create scope reject', { user_id: maskId(opts.userId), path: logPathRef(abs), ext });
    return { error: errResult('E_PATH_OUT_OF_SCOPE', scopeErr.replace(/^E_PATH_OUT_OF_SCOPE:\s*/, '')) };
  }
  return { abs };
}

function checkDocxContent(input: Record<string, unknown>): ToolResult | undefined {
  for (const section of ['paragraphs', 'tables', 'images'] as const) {
    const items = input[section];
    if (items === undefined) continue;
    if (!Array.isArray(items)) {
      const item = { paragraphs: 'a text string', tables: 'a rows array of arrays', images: 'a local src path' }[section];
      return parameterError(`${section} must be an array of objects with ${item}.`, [section], 'invalid_type');
    }
    for (const [index, item] of items.entries()) {
      const field = `${section}[${index}]`;
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        return parameterError('Expected an object.', [field], 'invalid_type');
      }
      if (section === 'paragraphs' && typeof item.text !== 'string') {
        return parameterError('Provide paragraph text as a string. An empty string creates a blank paragraph.', [`${field}.text`]);
      }
      if (section === 'images' && (typeof item.src !== 'string' || !item.src.trim())) {
        return parameterError('Provide a non-empty local image path.', [`${field}.src`]);
      }
      if (section === 'tables') {
        if (!Array.isArray(item.rows)) {
          return parameterError('Provide table rows as an array of arrays.', [`${field}.rows`], 'invalid_type');
        }
        for (const [rowIndex, row] of item.rows.entries()) {
          const rowField = `${field}.rows[${rowIndex}]`;
          if (!Array.isArray(row)) {
            return parameterError('Provide this table row as an array of cells.', [rowField], 'invalid_type');
          }
          const badCell = row.findIndex(cell => cell != null && typeof cell !== 'string' && typeof cell !== 'number');
          if (badCell >= 0) {
            return parameterError('Provide text, a number, or a blank cell.', [`${rowField}[${badCell}]`], 'invalid_type');
          }
        }
      }
    }
  }
}

function createDocxTool(opts: OfficeToolsOpts): AgentTool {
  return {
    name: 'create_docx',
    description:
      'Create editable DOCX from paragraphs, tables and local images. Returns safe path and optional preview; edit with edit_office.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        path: { type: 'string', description: 'Output .docx path; absolute or workspace-relative.' },
        retry_of: { type: 'string', description: 'Retryable operation_id; same path.' },
        title: { type: 'string', description: 'Optional Heading 1 inserted before paragraphs; do not repeat it as a paragraph.' },
        paragraphs: {
          type: 'array',
          description: 'Body order.',
          items: {
            type: 'object',
            properties: {
              text: { type: 'string' },
              style: { type: 'string', description: 'Style id, e.g. Heading1, Normal, or Quote.' },
              align: { type: 'string', enum: ['left', 'center', 'right', 'justify'] },
              list: { type: 'string', enum: ['bullet', 'ordered'] },
              bold: { type: 'boolean' },
              italic: { type: 'boolean' },
              font: { type: 'string' },
              size: { type: 'string', description: 'Font size, e.g. "14pt".' },
              color: { type: 'string', description: 'Text color, e.g. "#1F4E79".' },
              underline: { type: 'string' },
              highlight: { type: 'string', description: 'Highlight color name.' },
            },
            required: ['text'],
          },
        },
        tables: {
          type: 'array',
          description: 'After paragraphs.',
          items: {
            type: 'object',
            properties: {
              rows: {
                type: 'array',
                description: 'Rectangular cell grid.',
                items: { type: 'array', items: { type: ['string', 'number'] } },
              },
              colWidths: { type: 'string', description: 'Widths with units, e.g. 2in,3in.' },
            },
            required: ['rows'],
          },
        },
        images: {
          type: 'array',
          description: 'After tables. Outside-workspace src follows user access settings and may prompt.',
          items: {
            type: 'object',
            properties: {
              src: { type: 'string', description: 'Absolute or workspace-relative image path.' },
              width: { type: 'string', description: 'Display width with unit, e.g. "3in".' },
              height: { type: 'string', description: 'Display height with unit.' },
              align: { type: 'string', description: 'Host paragraph: left, center, or right.' },
            },
            required: ['src'],
          },
        },
        locale: { type: 'string', description: 'Default-font locale, e.g. "zh-CN".' },
        preview: { type: 'boolean', description: 'Return a first-page PNG; default true.' },
      },
      required: ['path'],
    },
    async execute(input, ctx) {
      const prep = prepareOutput(opts, ctx, input, '.docx');
      if ('error' in prep) return prep.error;
      const contentError = checkDocxContent(input);
      if (contentError) return contentError;
      const locale = typeof input.locale === 'string' && input.locale ? input.locale : undefined;
      if (locale) {
        const localeErr = officeArgError(locale, 'locale');
        if (localeErr) return rejectBeforeCreation(opts, prep.abs, input, errResult('E_BAD_INPUT', localeErr));
      }
      const paragraphs: DocxParagraphSpec[] = [];
      if (typeof input.title === 'string' && input.title) paragraphs.push({ text: input.title, style: 'Heading1' });
      if (Array.isArray(input.paragraphs)) for (const p of input.paragraphs as DocxParagraphSpec[]) paragraphs.push(p);
      const tables = Array.isArray(input.tables) ? (input.tables as DocxTableSpec[]) : [];
      const images: DocxImageSpec[] = [];
      if (Array.isArray(input.images)) {
        for (const img of input.images as DocxImageSpec[]) {
          const r = await resolveImagePath(opts, ctx, img.src, 'create_docx');
          if ('error' in r) return rejectBeforeCreation(opts, prep.abs, input, errResult('E_OFFICE_IMAGE', r.error));
          images.push({ ...img, src: r.abs });
        }
      }
      return runCreate(opts, ctx, {
        inputAbs: prep.abs,
        createFlags: ['--force', ...(locale ? ['--locale', locale] : [])],
        ops: buildDocxBatch(paragraphs, tables, images),
        wantPreview: input.preview !== false,
        noun: 'Word document', unit: 'paragraph',
        unitCount: paragraphs.length,
        retryOf: input.retry_of,
      });
    },
  };
}

/** One model-visible source for XLSX cell properties. The generic
 * `edit_office` tool also edits DOCX/PPTX, so these are advertised as the
 * XLSX-only subset of its otherwise open scalar `props` object. */
function xlsxCellPropertySchema(): Record<string, unknown> {
  return {
    value: { type: ['string', 'number', 'boolean'], description: 'Literal XLSX cell value.' },
    formula: { type: 'string', description: 'No leading "=". Overrides value.' },
    format: { type: 'string', description: 'Excel number format: "#,##0.00", "yyyy-mm-dd", "@".' },
    type: {
      type: 'string',
      enum: ['string', 'number', 'boolean', 'date', 'error', 'richtext'],
      description: 'Defaults to type inferred from value or formula.',
    },
    bold: { type: 'boolean' },
    italic: { type: 'boolean' },
    fill: { type: 'string', description: 'Background color.' },
    'font.name': { type: 'string' },
    'font.color': { type: 'string', description: 'Text color. Omit bare color.' },
    'font.size': { type: 'string' },
    underline: { type: 'string' },
    halign: { type: 'string', enum: ['left', 'center', 'right', 'justify'] },
    valign: { type: 'string', enum: ['top', 'center', 'bottom'] },
    wrap: { type: 'boolean' },
    border: { type: 'string', description: 'Border style on all sides.' },
    merge: { type: 'string', description: 'A1:C1 merges. Set "false" at anchor to unmerge.' },
  };
}

function createXlsxTool(opts: OfficeToolsOpts): AgentTool {
  const chartSchema = {
    type: 'object',
    description: 'Prefer cell ranges over inline data.',
    properties: {
      type: {
        type: 'string',
        enum: [
          'bar', 'column', 'line', 'pie', 'doughnut', 'area', 'scatter', 'bubble', 'radar',
          'stock', 'combo', 'waterfall', 'funnel', 'treemap', 'sunburst', 'boxWhisker',
          'histogram', 'pareto',
        ],
      },
      dataRange: {
        type: 'string',
        description: 'Value columns with their header row, e.g. "Trend!B1:C32"; headers name series. Keep the category column out; pass it as categories.',
      },
      categories: {
        type: 'string',
        description: 'Category-label cells excluding the header, one per data row in dataRange (e.g. "Trend!A2:A32" for "Trend!B1:C32").',
      },
      data: {
        type: 'string',
        description: 'Inline fallback, e.g. "Sales:10,20,30".',
      },
      title: { type: 'string' },
      anchor: { type: 'string', description: 'Cell anchor rectangle, e.g. "D2:L18".' },
      legend: {
        type: 'string',
        enum: ['true', 'false', 'none', 'top', 'bottom', 'left', 'right', 'topRight'],
      },
      dataLabels: {
        type: 'string',
        description: 'value, percent, outsideEnd, or none.',
      },
      catTitle: { type: 'string' },
      axistitle: { type: 'string', description: 'Value-axis title.' },
      axismin: { type: 'number' },
      axismax: { type: 'number' },
      axisnumfmt: { type: 'string', description: 'Value-axis format: "#,##0", "0.0%".' },
      gridlines: { type: ['boolean', 'string'], description: 'Major gridlines or line style.' },
      colors: { type: 'string', description: 'Series colors, e.g. 4472C4,ED7D31.' },
      preset: {
        type: 'string',
        enum: ['minimal', 'dark', 'corporate', 'magazine', 'dashboard', 'colorful', 'monochrome'],
      },
      style: { type: 'number', description: 'Excel style ID 1–48.' },
      labelrotation: { type: 'number', description: 'Degrees −90 to 90.' },
      width: { type: 'string', description: 'Width with unit; anchor takes precedence.' },
      height: { type: 'string', description: 'Height with unit; anchor takes precedence.' },
      smooth: { type: 'boolean', description: 'Smooth line/scatter series.' },
      marker: { type: 'string', description: 'Line/scatter: circle:6 or none.' },
      linewidth: { type: 'number', description: 'Points.' },
      gapwidth: { type: 'number', description: 'Bar/column gap width from 0 to 500.' },
      overlap: { type: 'number', description: 'Bar/column overlap from -100 to 100.' },
      varyColors: { type: 'boolean', description: 'Vary colors by point for a single-series chart.' },
      secondaryaxis: {
        type: 'string',
        description: '1-based series indices, e.g. 2.',
      },
      combotypes: {
        type: 'string',
        description: 'Combo series types, e.g. column,line.',
      },
      combosplit: { type: 'number', description: 'First N series use primary type.' },
      referenceline: {
        type: 'string',
        description: 'value:color:label:dash',
      },
    },
    required: ['type'],
  };
  const cellSchema = {
    type: ['string', 'number', 'boolean', 'object'],
    properties: xlsxCellPropertySchema(),
  };
  const columnSchema = {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'Column letter, e.g. "A".' },
      width: { type: 'string', description: 'Width in character units.' },
      hidden: { type: 'boolean' },
    },
    required: ['name'],
  };
  return {
    name: 'create_xlsx',
    compatibilityInputFields: ['sheet', 'rows', 'columns', 'charts'],
    description:
      'Editable XLSX: styled cells, formulas, native charts. Collision-safe path, optional preview. Edit with edit_office.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        path: { type: 'string', description: 'Output .xlsx path; absolute or workspace-relative.' },
        retry_of: { type: 'string', description: 'Retryable operation_id; same path.' },
        sheets: {
          type: 'array',
          minItems: 1,
          description: 'Worksheets in tab order.',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              rows: {
                type: 'array',
                description: 'One cell array per row, top to bottom. Column widths do not wrap rows.',
                items: { type: 'array', items: cellSchema },
              },
              columns: {
                type: 'array',
                items: columnSchema,
              },
              charts: {
                type: 'array',
                description: 'Native editable charts on this sheet.',
                items: chartSchema,
              },
            },
            required: ['name'],
          },
        },
        preview: { type: 'boolean', description: 'Return a PNG preview; default true.' },
      },
      required: ['path', 'sheets'],
    },
    async execute(input, ctx) {
      const prep = prepareOutput(opts, ctx, input, '.xlsx');
      if ('error' in prep) return prep.error;
      const hasRetiredFields = ['sheet', 'rows', 'columns', 'charts']
        .some((key) => Object.prototype.hasOwnProperty.call(input, key));
      if (hasRetiredFields || !Array.isArray(input.sheets) || input.sheets.length === 0) {
        return rejectBeforeCreation(opts, prep.abs, input,
          errResult('E_BAD_INPUT', 'provide sheets; flat sheet/rows/columns/charts fields are unsupported'));
      }
      const sheets = input.sheets as XlsxSheetSpec[];
      return runCreate(opts, ctx, {
        inputAbs: prep.abs,
        createFlags: ['--force'],
        ops: buildXlsxWorkbookBatch(sheets),
        wantPreview: input.preview !== false,
        noun: 'Excel workbook', unit: 'cell',
        retryOf: input.retry_of,
        unitCount: sheets.reduce(
          (total, sheet) => total + (Array.isArray(sheet.rows)
            ? sheet.rows.reduce((sheetTotal, row) => sheetTotal + (Array.isArray(row) ? row.length : 0), 0)
            : 0),
          0,
        ),
      });
    },
  };
}

/** Validate the optional production features before reserving a creation identity.
 * Existing supported object units retain their native meaning and validation path. */
const PPTX_GEOMETRY_FIELDS = ['x', 'y', 'width', 'height'] as const;
const PPTX_GEOMETRY_PROPERTIES = Object.fromEntries(PPTX_GEOMETRY_FIELDS.map(key => [key, {
  type: 'string',
}]));

// Keep each independent error class visible even for a large malformed deck.
// Report only a bounded sample, while preserving the total number of issues.
class PptxPreflightIssues {
  count = 0;
  private readonly messages: string[] = [];

  add(message: string): void {
    this.count++;
    if (this.messages.length < 8) this.messages.push(message.slice(0, 320));
  }

  describe(): string {
    const remaining = this.count - this.messages.length;
    return [...this.messages, ...(remaining ? [`${remaining} additional input issues; correct every affected field.`] : [])].join('\n');
  }
}

function* pptxProductionInputErrors(
  input: Record<string, unknown>,
  { rejectMisplacedChartText = false } = {},
): Generator<string, void> {
  const record = (value: unknown): value is Record<string, unknown> =>
    !!value && typeof value === 'object' && !Array.isArray(value);
  const length = (value: unknown, positive: boolean): boolean => {
    if (typeof value !== 'string' || !/^-?(?:\d+(?:\.\d+)?|\.\d+)(?:in|cm|pt)$/i.test(value)) return false;
    const number = Number.parseFloat(value);
    return Number.isFinite(number) && (!positive || number > 0);
  };
  if (input.canvas !== undefined) {
    const canvas = input.canvas;
    if (!record(canvas) || Object.keys(canvas).some(key => !['size', 'width', 'height'].includes(key))) {
      yield 'canvas accepts size or explicit width and height only.';
    } else {
      const preset = typeof canvas.size === 'string' && ['widescreen', 'standard', '16:10'].includes(canvas.size);
      if (!(preset && canvas.width === undefined && canvas.height === undefined)
        && !(canvas.size === undefined && length(canvas.width, true) && length(canvas.height, true))) {
        yield 'canvas needs either a supported size or both positive width and height in in, cm, or pt.';
      }
    }
  }
  if (input.theme !== undefined) {
    if (!record(input.theme) || Object.entries(input.theme).some(([key, value]) =>
      !(PPTX_THEME_KEYS as readonly string[]).includes(key) || typeof value !== 'string' || !value.trim())) {
      yield 'theme accepts the declared font and color properties with non-empty string values only.';
    }
  }
  if (Array.isArray(input.slides)) {
    for (const [index, slide] of input.slides.entries()) {
      if (!record(slide)) continue;
      // Match the pinned engine's syntax, not a guessed inches default. Preserve
      // raw integer/scientific EMU and unit-qualified lengths byte-for-byte.
      for (const group of ['shapes', 'images', 'charts', 'tables']) {
        const objects = slide[group];
        if (!Array.isArray(objects)) continue;
        for (const [objectIndex, object] of objects.entries()) {
          if (!record(object)) continue;
          for (const field of PPTX_GEOMETRY_FIELDS) {
            const value = object[field];
            if ((typeof value === 'string' || typeof value === 'number')
              && /^[+-]?(?:\d+\.\d*|\.\d+)$/.test(String(value).trim())) {
              yield `slides[${index}].${group}[${objectIndex}].${field} is a unitless decimal. Give geometry an explicit unit, e.g. "0.8in" or "24pt"; bare integers/scientific notation mean EMU. No changes were applied; correct the slide array and submit it again.`;
            }
          }
          if (group === 'charts') {
            if (rejectMisplacedChartText && typeof object.text === 'string' && object.text.trim()
              && !(typeof object.type === 'string' && object.type)
              && !(typeof object.chartType === 'string' && object.chartType)) {
              yield `slides[${index}].charts[${objectIndex}] contains slide text without a chart type. Move the text box to slides[${index}].shapes.`;
            }
            const labelled = normalizePptxLabelledSeries(object.data, object.categories);
            if (labelled && 'error' in labelled) {
              yield `slides[${index}].charts[${objectIndex}].data: ${labelled.error} No changes were applied.`;
            }
          }
        }
      }
      for (const key of ['titleStyle', 'bodyStyle']) {
        const style = slide[key];
        if (style === undefined) continue;
        if (!record(style) || Object.values(style).some(value => value !== null && typeof value === 'object')) {
          yield `slides[${index}].${key} accepts scalar geometry and style properties, like shapes.`;
          continue;
        }
        for (const field of PPTX_GEOMETRY_FIELDS) {
          const value = style[field];
          if ((typeof value === 'string' || typeof value === 'number')
            && /^[+-]?(?:\d+\.\d*|\.\d+)$/.test(String(value).trim())) {
            yield `slides[${index}].${key}.${field} is a unitless decimal. Use an explicit unit such as "0.8in" or "24pt".`;
          }
        }
      }
      if (slide.diagrams === undefined) continue;
      const diagramPath = `slides[${index}].diagrams`;
      if (!Array.isArray(slide.diagrams) || slide.diagrams.length > 16) {
        yield `${diagramPath} must be an array of at most 16 native graphs.`;
        continue;
      }
      for (const [diagramIndex, diagram] of slide.diagrams.entries()) {
        const itemPath = `${diagramPath}[${diagramIndex}]`;
        if (!record(diagram)) {
          yield `${itemPath} must be an object with mermaid, x, y, width and height.`;
          continue;
        }
        const missing: string[] = [];
        const invalid: string[] = [];
        if (diagram.mermaid === undefined) missing.push('mermaid');
        else if (typeof diagram.mermaid !== 'string' || !diagram.mermaid.trim() || diagram.mermaid.length > 16_000) {
          invalid.push('mermaid (non-empty string, max 16000 characters)');
        }
        for (const field of PPTX_GEOMETRY_FIELDS) {
          const positive = field === 'width' || field === 'height';
          if (diagram[field] === undefined) missing.push(field);
          else if (!length(diagram[field], positive)) invalid.push(`${field} (${positive ? 'positive ' : ''}in/cm/pt length)`);
        }
        const unsupported = Object.keys(diagram).filter(key => !['mermaid', ...PPTX_GEOMETRY_FIELDS].includes(key));
        const details = [];
        if (missing.length) details.push(`missing required fields: ${missing.join(', ')}`);
        if (invalid.length) details.push(`invalid fields: ${invalid.join(', ')}`);
        if (unsupported.length) {
          // Report bounded field identifiers only, never the supplied values.
          const names = unsupported.slice(0, 6).map(key => /^[A-Za-z_][A-Za-z0-9_.-]{0,23}$/.test(key) ? key : '<other>');
          details.push(`unsupported properties: ${names.join(', ')}${unsupported.length > names.length ? ` (+${unsupported.length - names.length} more)` : ''}`);
        }
        if (details.length) yield `${itemPath}: ${details.join('; ')}.`;
      }
    }
  }
}

/** Check only named, already scoped, non-sensitive local inputs before
 * dispatch. External or permission-dependent reads stay on the existing
 * interactive path once the other input errors are fixed. */
async function pptxLocalImagePreflight(opts: OfficeToolsOpts, ctx: ToolContext, slides: PptxSlideSpec[]) {
  const issues = new PptxPreflightIssues();
  const roots = allowedRootsFor(opts);
  const checked = new Map<string, 'missing' | 'present' | 'deferred'>();
  let deferred = 0;
  const deferredFields: string[] = [];
  let limited = false;
  for (const [index, slide] of slides.entries()) {
    if (!slide || !Array.isArray(slide.images)) continue;
    for (const [imageIndex, image] of slide.images.entries()) {
      if (!image || typeof image !== 'object') continue;
      const field = `slides[${index}].images[${imageIndex}].src`;
      const raw = typeof image.src === 'string' ? image.src.trim() : '';
      if (!raw) { issues.add(`${field}: an image requires a src path`); continue; }
      const abs = path.resolve(ctx.workingDir ?? '.', raw);
      let outcome = checked.get(abs);
      if (!outcome) {
        if (ctx.signal?.aborted || checked.size >= 128) { limited = true; continue; }
        // Lexical gate first: do not inspect an external target's existence
        // merely because another input is malformed. Resolve symlinks through
        // the normal sandbox and require the same read policy without prompting.
        const local = roots.some(root => {
          const rel = path.relative(root, abs);
          return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
        }) && isPathAllowed(abs, roots);
        const allowed = local && await gateOutsideRead({
          userId: opts.userId ?? '', roots, abs, operation: 'create_pptx', ctx, allowPrompt: false,
        });
        outcome = allowed && allowed.ok ? (fs.existsSync(abs) ? 'present' : 'missing') : 'deferred';
        checked.set(abs, outcome);
      }
      if (outcome === 'missing') issues.add(`${field}: image not found: ${raw}`);
      if (outcome === 'deferred') {
        deferred++;
        if (deferredFields.length < 8) deferredFields.push(field);
      }
    }
  }
  return { issues, deferred, deferredFields, limited };
}

function createPptxTool(opts: OfficeToolsOpts): AgentTool {
  return {
    name: 'create_pptx',
    description:
      'Create editable PPTX; charts/diagrams are native.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        path: { type: 'string', description: 'Output .pptx path (absolute or workspace-relative).' },
        retry_of: { type: 'string', description: 'Retryable operation_id; same path.' },
        canvas: {
          type: 'object', additionalProperties: false,
          description: 'Preset OR positive width+height in in/cm/pt; default engine size.',
          properties: {
            size: { type: 'string', enum: ['widescreen', 'standard', '16:10'] },
            width: { type: 'string' },
            height: { type: 'string' },
          },
        },
        theme: {
          type: 'object', additionalProperties: false,
          description: 'Fonts (.ea:CJK, .cs:complex), hex colors; object styles override.',
          properties: Object.fromEntries(PPTX_THEME_KEYS.map(key => [key, { type: 'string' }])),
        },
        slides: {
          type: 'array',
          description: 'Lengths: units (0.8in/24pt) or integer/scientific EMU; bare decimals invalid. size/lineWidth: pt. Colors: hex/theme. Gradient C1-C2[-angle]. Opacity/lineOpacity: 0-100; rotation: clockwise degrees. Names are edit targets.',
          items: {
            type: 'object',
            properties: {
              title: { type: 'string', description: 'Visible auto title before shapes. Omit for custom title shapes.' },
              body: { type: 'string', description: 'Visible auto body before shapes. Use newlines. Omit for manual placement.' },
              titleStyle: { type: 'object', description: 'x, y, width, height, size (pt), color, font, font.ea. Use readable contrast.' },
              bodyStyle: { type: 'object', description: 'x, y, width, height, size (pt), color, font, font.ea. Allow wrapped lines.' },
              layout: { type: 'string', description: 'Office layout, e.g. Title and Content.' },
              background: { type: 'string', description: 'Behind all objects. Prefer to a covering shape.' },
              transition: { type: 'string' },
              diagrams: {
                type: 'array', maxItems: 16,
                description: 'Mermaid flowchart/sequence; bounds in in/cm/pt with positive width/height.',
                items: {
                  type: 'object', additionalProperties: false,
                  properties: {
                    mermaid: { type: 'string', minLength: 1, maxLength: 16000 },
                    x: { type: 'string' },
                    y: { type: 'string' },
                    width: { type: 'string' },
                    height: { type: 'string' },
                  },
                  required: ['mermaid', 'x', 'y', 'width', 'height'],
                },
              },
              shapes: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    text: { type: 'string' },
                    ...PPTX_GEOMETRY_PROPERTIES,
                    fill: { type: 'string' },
                    color: { type: 'string' },
                    size: { type: 'string' },
                    bold: { type: 'boolean' },
                    align: { type: 'string', enum: ['left', 'center', 'right', 'justify'] },
                    valign: { type: 'string', enum: ['top', 'center', 'bottom'] },
                    font: { type: 'string' },
                    'font.ea': { type: 'string' },
                    geometry: { type: 'string', description: 'Preset; default rect.' },
                    opacity: { type: 'number' },
                    margin: { type: 'string', description: 'One or four length insets.' },
                    line: { type: 'string' },
                    lineWidth: { type: 'string' },
                    lineDash: { type: 'string' },
                    lineOpacity: { type: 'number' },
                    gradient: { type: 'string' },
                    rotation: { type: 'number' },
                    autoFit: { type: 'boolean' },
                    lineSpacing: { type: 'string' },
                    spaceBefore: { type: 'string' },
                    spaceAfter: { type: 'string' },
                    shadow: {
                      type: ['string', 'boolean'],
                      description: 'true, none, or color; preset names are unsupported.',
                    },
                    name: { type: 'string' },
                  },
                },
              },
              images: {
                type: 'array',
                description: 'src outside workspace may prompt per user access setting. cropLeft/cropTop/cropRight/cropBottom: percent of the image, 0-100 (12 = 12%). crop: "N", "V,H" or "L,T,R,B".',
                items: {
                  type: 'object',
                  properties: {
                    src: { type: 'string' },
                    ...PPTX_GEOMETRY_PROPERTIES,
                    crop: { type: 'string' },
                    cropLeft: { type: 'number' },
                    cropRight: { type: 'number' },
                    cropTop: { type: 'number' },
                    cropBottom: { type: 'number' },
                    opacity: { type: 'number' },
                    rotation: { type: 'number' },
                    alt: { type: 'string' },
                    name: { type: 'string' },
                  },
                  required: ['src'],
                },
              },
              charts: {
                type: 'array',
                description: 'data: Name:1,2;Other:3,4. categories/colors: comma-separated. anchor: x,y,width,height lengths. gridlines: hex color. Put annotations in shapes[].text and cite external data there.',
                items: {
                  type: 'object',
                  properties: {
                    type: {
                      type: 'string',
                      enum: ['bar', 'column', 'line', 'pie', 'doughnut', 'area', 'scatter', 'bubble', 'radar', 'stock', 'combo', 'waterfall', 'funnel', 'treemap', 'sunburst', 'boxWhisker', 'histogram', 'pareto'],
                    },
                    data: { type: 'string' },
                    categories: { type: 'string' },
                    title: { type: 'string' },
                    ...PPTX_GEOMETRY_PROPERTIES,
                    anchor: { type: 'string' },
                    legend: { type: 'string' },
                    colors: { type: 'string' },
                    dataLabels: { type: 'string' },
                    labelfont: { type: 'string', description: 'Data-label font as a point size or size:hex:font. Show values with dataLabels=value.' },
                    preset: { type: 'string' },
                    axismin: { type: 'number' },
                    axismax: { type: 'number' },
                    axisfont: { type: 'string', description: 'Axis tick-label font as a point size or size:hex:font.' },
                    catTitle: { type: 'string' },
                    axistitle: { type: 'string' },
                    gridlines: { type: 'string' },
                    plotFill: { type: 'string' },
                    chartFill: { type: 'string' },
                    name: { type: 'string' },
                  },
                  required: ['type', 'data'],
                },
              },
              tables: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    rows: {
                      type: 'array',
                      items: { type: 'array', items: { type: ['string', 'number'] } },
                    },
                    ...PPTX_GEOMETRY_PROPERTIES,
                    rowHeight: { type: 'string' },
                    colWidths: { type: 'string', description: 'Comma-separated widths.' },
                    headerFill: { type: 'string' },
                    bodyFill: { type: 'string' },
                    style: { type: 'string', description: 'Table style: medium1..4, light1..3, dark1..2, none, compound names (e.g. medium3-accent4), or a style GUID in braces.' },
                    'border.all': { type: 'string' },
                    'border.horizontal': { type: 'string' },
                    'border.vertical': { type: 'string' },
                    firstRow: { type: 'boolean' },
                    bandedRows: { type: 'boolean' },
                    name: { type: 'string' },
                  },
                  required: ['rows'],
                },
              },
            },
          },
        },
        preview: { type: 'boolean', description: 'First-slide PNG; default true.' },
      },
      required: ['path'],
    },
    async execute(input, ctx) {
      const productionErrors = new PptxPreflightIssues();
      for (const error of pptxProductionInputErrors(input, { rejectMisplacedChartText: true })) {
        productionErrors.add(error.replace(/ No changes were applied(?:; correct the slide array and submit it again)?\.$/, ''));
      }
      const prep = prepareOutput(opts, ctx, input, '.pptx');
      if ('error' in prep) return productionErrors.count
        ? errResult('E_BAD_INPUT', productionErrors.describe()) : prep.error;
      const rawSlides = Array.isArray(input.slides) ? (input.slides as PptxSlideSpec[]) : [];
      const imagePreflight = await pptxLocalImagePreflight(opts, ctx, rawSlides);
      if (productionErrors.count || imagePreflight.issues.count) {
        const message = [
          productionErrors.describe(), imagePreflight.issues.describe(),
          ...(imagePreflight.deferred ? [`Image paths not checked (${imagePreflight.deferred}): ${imagePreflight.deferredFields.join(', ')}. Outside scoped files or approval-dependent; use verified relative paths for workspace images.`] : []),
          ...(imagePreflight.limited ? ['Additional image paths were not checked during this bounded preflight.'] : []),
          'No changes were applied; correct all reported inputs and submit again.',
        ].filter(Boolean).join('\n');
        return rejectBeforeCreation(opts, prep.abs, input, errResult(productionErrors.count ? 'E_BAD_INPUT' : 'E_OFFICE_IMAGE', message));
      }
      const slides: PptxSlideSpec[] = [];
      const relabel = new Map<string, '.png' | '.jpg'>();
      const checkedImages = new Set<string>();
      for (const s of rawSlides) {
        if (!s || typeof s !== 'object') { slides.push(s); continue; }
        if (!Array.isArray(s.images)) { slides.push(s); continue; }
        const images: PptxImageSpec[] = [];
        for (const img of s.images as PptxImageSpec[]) {
          if (!img || typeof img !== 'object') continue;
          const r = await resolveImagePath(opts, ctx, img.src, 'create_pptx');
          if ('error' in r) return rejectBeforeCreation(opts, prep.abs, input, errResult('E_OFFICE_IMAGE', r.error));
          if (!checkedImages.has(r.abs)) {
            checkedImages.add(r.abs);
            const extension = await pptxImageMislabeledExtension(r.abs);
            if (extension) relabel.set(r.abs, extension);
          }
          images.push({ ...img, src: r.abs });
        }
        slides.push({ ...s, images });
      }
      const options = { canvas: input.canvas, theme: input.theme } as PptxCreationOptions;
      // A PNG or JPEG named with the other extension is embedded from a private
      // correctly named copy; the user's file is never renamed or changed. The
      // creation fingerprint keeps the original paths, so retry rules are unchanged.
      let staging = '';
      try {
        let dispatchSlides = slides;
        if (relabel.size) {
          staging = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'orkas-office-image-'));
          const staged = new Map<string, string>();
          for (const [source, extension] of relabel) {
            const copy = path.join(staging, `image-${staged.size + 1}${extension}`);
            await fs.promises.copyFile(source, copy);
            staged.set(source, copy);
          }
          dispatchSlides = slides.map((slide) => (slide && typeof slide === 'object' && Array.isArray(slide.images)
            ? { ...slide, images: slide.images.map((img) => ({ ...img, src: staged.get(img.src) ?? img.src })) }
            : slide));
        }
        return await runCreate(opts, ctx, {
          inputAbs: prep.abs,
          createFlags: ['--force'],
          ops: buildPptxBatch(slides, options),
          pptxSlides: slides,
          ...(relabel.size ? { dispatchOps: buildPptxBatch(dispatchSlides, options) } : {}),
          wantPreview: input.preview !== false,
          noun: 'PowerPoint deck', unit: 'slide',
          unitCount: slides.length,
          retryOf: input.retry_of,
        });
      } finally {
        if (staging) await fs.promises.rm(staging, { recursive: true, force: true }).catch(() => undefined);
      }
    },
  };
}

function createOfficeRenderTool(opts: OfficeToolsOpts): AgentTool {
  return {
    name: 'office_render',
    description:
      'Render one numbered page of an existing Word/Excel/PowerPoint file to a PNG image so you can see how it looks ' +
      '(layout, fonts, CJK glyphs). Uses the built-in Office engine (no Microsoft Office required). ' +
      'Provide `path` (a .docx/.xlsx/.pptx in this conversation), an optional one-based positive-integer string ' +
      '`page` (default "1"), and ' +
      '`analysis_mode:"quality_review"` only when the returned image must be checked for visual defects. ' +
      'For XLSX, `page` is the worksheet position in workbook order; use office_read mode "outline" to map names ' +
      'to positions, and never pass a worksheet name or cell range as `page`. ' +
      'The image is available to the next inference only: preserve concrete findings in assistant text before follow-up tools. ' +
      'Returns the image plus artifact/image revision ids so later turns can distinguish current from stale evidence.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path to an existing .docx/.xlsx/.pptx (absolute or workspace-relative).' },
        page: {
          type: 'string',
          description: 'One-based page/slide number, or XLSX worksheet position in workbook order, e.g. "1". Never pass an XLSX worksheet name or cell range. Default "1".',
        },
        analysis_mode: {
          type: 'string',
          enum: ['understand', 'quality_review'],
          description:
            'How the model should analyze the returned PNG. Default "understand"; use "quality_review" only for explicit visual-defect review.',
        },
      },
      required: ['path'],
    },
    async execute(input, ctx) {
      if (!officeCliAvailable()) {
        return errResult('E_OFFICE_ENGINE_MISSING', 'the built-in Office engine is not available on this build.');
      }
      const rawPath = String(input.path ?? '');
      if (!rawPath) return errResult('E_BAD_INPUT', '`path` is required');
      const abs = path.resolve(ctx.workingDir ?? '.', rawPath);
      const ext = path.extname(abs).toLowerCase();
      if (!['.docx', '.xlsx', '.pptx'].includes(ext)) {
        return errResult('E_BAD_INPUT', 'office_render supports .docx/.xlsx/.pptx only');
      }
      const scopeErr = await guardRead(opts, abs, 'office_render', ctx);
      if (scopeErr) return { content: scopeErr, isError: true };
      if (!fs.existsSync(abs)) return errResult('E_NOT_FOUND', `${abs}: file not found`);

      const page = typeof input.page === 'string' && input.page ? input.page : '1';
      const pageErr = officeArgError(page, 'page');
      if (pageErr) return errResult('E_BAD_INPUT', pageErr);
      const cwd = path.dirname(abs);
      const analysisMode = input.analysis_mode === 'quality_review' ? 'quality_review' : 'understand';
      try {
        return (await renderOfficePage(abs, cwd, page, analysisMode, ctx.signal, {
          artifactSha256: sha256File(abs),
          echoArtifactSha256: true,
        })).result;
      } finally {
        await closeOfficeFile(abs, cwd);
      }
    },
  };
}

/** The renderer's structured code for a page, slide or worksheet position the file lacks. */
const OFFICE_PAGE_UNAVAILABLE_CODE = 'E_OFFICE_RENDER_PAGE_UNAVAILABLE';

/** Render one page on whatever resident currently holds `abs`. The caller owns
 *  the resident lifetime and the artifact hash, so a multi-page review can keep
 *  one resident and hash the file once instead of once per page. `pageUnavailable`
 *  comes from the renderer's structured code only, never from message text. */
async function renderOfficePage(
  abs: string,
  cwd: string,
  page: string,
  analysisMode: 'understand' | 'quality_review',
  signal: AbortSignal | undefined,
  artifact: { artifactSha256: string; echoArtifactSha256: boolean },
): Promise<{ result: ToolResult; pageUnavailable: boolean }> {
  let collisionAudit = analysisMode === 'quality_review' && path.extname(abs).toLowerCase() === '.pptx'
    ? unassessedTextCollision('collection_unavailable') : undefined;
  const rendered = await renderToImage(abs, cwd, page, signal, collisionAudit
    ? audit => { collisionAudit = audit; } : undefined);
  if (!rendered.image) {
    const diagnostic = { page, artifact_revision: shortRevision(artifact.artifactSha256), ...rendered.error };
    return {
      result: errResult('E_OFFICE_RENDER_FAILED', `could not render ${abs} page ${page}\n`
        + `<office-render-error>${JSON.stringify(diagnostic).replace(/</g, '\\u003c')}</office-render-error>`),
      pageUnavailable: rendered.error.source_code === OFFICE_PAGE_UNAVAILABLE_CODE,
    };
  }
  const { table_visibility: tableVisibility, ...textCollision } = collisionAudit ?? {};
  const img = rendered.image;
  const imageSha256 = sha256Bytes(Buffer.from(img.data, 'base64'));
  return { pageUnavailable: false, result: {
    content:
      `Rendered page=${page} mode=${analysisMode} ` +
      `artifact_revision=${shortRevision(artifact.artifactSha256)} ` +
      `image_revision=${shortRevision(imageSha256)} path=${abs}` +
      (artifact.echoArtifactSha256 ? ` artifact_sha256=${artifact.artifactSha256}` : '') +
      ` image_sha256=${imageSha256}` +
      (collisionAudit ? `\n<office-text-collision>${JSON.stringify(textCollision).replace(/</g, '\\u003c')}</office-text-collision>` : '')
      + (tableVisibility ? `\n<office-table-visibility>${JSON.stringify(tableVisibility).replace(/</g, '\\u003c')}</office-table-visibility>` : ''),
    images: [{ ...img, analysisMode }],
    observations: { fileReads: [{ path: abs, hash: artifact.artifactSha256 }] },
  } };
}

async function officeFileSnapshot(abs: string, signal?: AbortSignal): Promise<string | null> {
  try {
    const st = fs.statSync(abs);
    if (!st.isFile()) return null;
    // On coarse filesystems a same-size rewrite can retain both timestamps.
    // Bind these snapshots to bytes too, keeping the metadata fast path on APFS.
    let digest: string | null = null;
    if (Number.isInteger(st.ctimeMs) && Number.isInteger(st.mtimeMs)) {
      const hash = createHash('sha256');
      for await (const chunk of fs.createReadStream(abs, { signal })) hash.update(chunk);
      digest = hash.digest('hex');
    }
    return JSON.stringify([st.dev, st.ino, st.size, st.mtimeMs, st.ctimeMs, digest]);
  } catch {
    return null;
  }
}

function createOfficeCheckTool(opts: OfficeToolsOpts): AgentTool {
  return {
    name: 'office_check',
    description:
      'Check an existing Word/Excel/PowerPoint file before delivery with the built-in Office engine. Runs OpenXML ' +
      'validation plus the engine issue scan and returns structured results. Use after create_docx/create_xlsx/' +
      'create_pptx or edit_office. Invalid OpenXML is a fatal tool error; non-fatal issue findings remain structured QA output.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path to an existing .docx/.xlsx/.pptx (absolute or workspace-relative).' },
      },
      required: ['path'],
    },
    async execute(input, ctx) {
      if (!officeCliAvailable()) {
        return errResult('E_OFFICE_ENGINE_MISSING', 'the built-in Office engine is not available on this build.');
      }
      const rawPath = String(input.path ?? '');
      if (!rawPath) return errResult('E_BAD_INPUT', '`path` is required');
      const abs = path.resolve(ctx.workingDir ?? '.', rawPath);
      if (!['.docx', '.xlsx', '.pptx'].includes(path.extname(abs).toLowerCase())) {
        return errResult('E_BAD_INPUT', 'office_check supports .docx/.xlsx/.pptx only');
      }
      const scopeErr = await guardRead(opts, abs, 'office_check', ctx);
      if (scopeErr) return { content: scopeErr, isError: true };
      if (!fs.existsSync(abs)) return errResult('E_NOT_FOUND', `${abs}: file not found`);

      const cwd = path.dirname(abs);
      try {
        return (await checkOfficeFile(abs, cwd, ctx.signal)).result;
      } catch (err) {
        const code = err instanceof OfficeCliError ? err.code : 'E_OFFICE_CHECK_FAILED';
        return errResult(code, (err as Error).message);
      } finally {
        await closeOfficeFile(abs, cwd);
      }
    },
  };
}

async function validateOfficeFile(file: string, cwd: string, signal?: AbortSignal) {
  const args = ['validate', file, '--json'];
  const options = { cwd, ...(signal ? { signal } : {}) };
  const result = await runOfficeCli(args, options);
  if (result.code !== 3 || !isResidentDeliveryFailure(result)) return result;
  // A busy pipe can leave delivery uncertain. Validation is read-only, so
  // retry it once on the same file without repeating an edit or publication.
  return runOfficeCli(args, options);
}

/** Structural check on whatever resident currently holds `abs`. The caller
 *  owns the resident lifetime; the artifact hash is returned so a review that
 *  continues on the same resident does not hash the file again. */
async function checkOfficeFile(
  abs: string,
  cwd: string,
  signal: AbortSignal | undefined,
): Promise<{ result: ToolResult; artifactSha256: string }> {
  const validate = await validateOfficeFile(abs, cwd, signal);
  const issues = await runOfficeCli(['view', abs, 'issues', '--json'], {
    cwd, ...(signal ? { signal } : {}),
  });
  let normalizedIssues = parseOfficeCliOutput(issues.stdout, issues.stderr);
  let contrastScanOk: boolean | undefined;
  let contrastFindings: number | undefined;
  let contrastTextRuns: number | undefined;
  let pictureScanOk: boolean | undefined;
  if (path.extname(abs).toLowerCase() === '.pptx') {
    const tree = await runOfficeCli(['get', abs, '/', '--depth', '6', '--json'], {
      cwd, ...(signal ? { signal } : {}),
    });
    contrastScanOk = tree.code === 0;
    pictureScanOk = false;
    if (contrastScanOk) {
      const parsedTree = parseOfficeCliOutput(tree.stdout, tree.stderr);
      const audit = auditPptxContrast(normalizedIssues, parsedTree);
      normalizedIssues = audit.issues;
      contrastFindings = audit.findingCount;
      contrastTextRuns = audit.scannedTextCount;
      // Stretched pictures (requester decision 2026-12-06): advisory, so an
      // incomplete scan is reported but leaves the review status alone.
      const pictures = auditPptxPictureAspect(parsedTree, await readPptxPackage(abs));
      pictureScanOk = pictures.complete;
      normalizedIssues = appendOfficeIssues(normalizedIssues, pictures.issues);
    }
  }
  const isXlsx = path.extname(abs).toLowerCase() === '.xlsx';
  let xlsxStats: ReturnType<typeof compactXlsxStats> = null;
  let xlsxStatsScanOk: boolean | undefined;
  if (isXlsx) {
    const stats = await runOfficeCli(['view', abs, 'stats', '--json'], {
      cwd, ...(signal ? { signal } : {}),
    });
    xlsxStats = compactXlsxStats(parseOfficeCliOutput(stats.stdout, stats.stderr));
    xlsxStatsScanOk = stats.code === 0 && xlsxStats !== null;
  }
  // Hash and inspect the same persisted XLSX revision. No additional engine
  // invocation, worksheet scan or file write is needed for this advisory.
  const xlsxBytes = isXlsx ? await fs.promises.readFile(abs) : undefined;
  const chartRanges = xlsxBytes ? auditXlsxChartRanges(xlsxBytes) : undefined;
  const mergeChartIssues = chartRanges && issues.code === 0
    && officeIssueCount(normalizedIssues) === officeIssueEntries(normalizedIssues).length;
  if (mergeChartIssues) normalizedIssues = appendOfficeIssues(normalizedIssues, chartRanges.issues);
  const artifactSha256 = xlsxBytes ? sha256Bytes(xlsxBytes) : sha256File(abs);
  const issueCount = officeIssueCount(normalizedIssues);
  const issueSeverities = summarizeOfficeIssueSeverities(normalizedIssues, issueCount);
  const reviewStatus = validate.code !== 0
    ? 'invalid'
    : issueSeverities.blocker > 0 || (xlsxStats?.error_cells ?? 0) > 0
      ? 'blockers_found'
      : issues.code !== 0 || issueCount === null || contrastScanOk === false || xlsxStatsScanOk === false || issueSeverities.unknown > 0
        ? 'indeterminate'
        : 'reviewed';
  const payload = {
    valid: validate.code === 0,
    issue_count: issueCount,
    issue_severity_counts: issueSeverities,
    structural_review_status: reviewStatus,
    artifact_revision: shortRevision(artifactSha256),
    issue_scan_ok: issues.code === 0,
    validation_exit_code: validate.code,
    issue_scan_exit_code: issues.code,
    ...(contrastScanOk === undefined ? {} : {
      contrast_scan_ok: contrastScanOk,
      contrast_findings: contrastFindings ?? 0,
      contrast_text_runs: contrastTextRuns ?? 0,
      picture_scan_ok: pictureScanOk ?? false,
    }),
    ...(xlsxStatsScanOk === undefined ? {} : {
      xlsx_stats_scan_ok: xlsxStatsScanOk,
      ...(xlsxStats ? { xlsx_stats: xlsxStats } : {}),
    }),
    ...(chartRanges ? {
      xlsx_chart_range_scan_ok: chartRanges.complete,
      xlsx_chart_range_findings: chartRanges.issues.length,
      // Preserve a failed or truncated native issue scan rather than replacing
      // its diagnostics/count with an apparently complete host issue list.
      ...(!mergeChartIssues && chartRanges.issues.length ? { xlsx_chart_range_warnings: chartRanges.issues } : {}),
    } : {}),
    path: abs,
    artifact_sha256: artifactSha256,
    validation: parseOfficeCliOutput(validate.stdout, validate.stderr),
    issues: normalizedIssues,
  };
  return {
    result: {
      content: JSON.stringify(payload),
      observations: { fileReads: [{ path: abs, hash: artifactSha256 }] },
      ...(payload.valid ? {} : { isError: true }),
    },
    artifactSha256,
  };
}

async function countOfficeReviewPages(abs: string, signal?: AbortSignal): Promise<ToolResult> {
  try {
    const snapshot = await officeFileSnapshot(abs, signal);
    if (!snapshot) return errResult('E_OFFICE_PAGINATION_UNAVAILABLE', 'Could not read the DOCX to verify its page count.');
    const bytes = await fs.promises.readFile(abs, { signal });
    const hash = sha256Bytes(bytes);
    const count = await countWordPreviewPages(bytes, signal);
    if (await officeFileSnapshot(abs, signal) !== snapshot) {
      return errResult('E_OFFICE_FILE_CHANGED', 'The DOCX changed during pagination. Verify the current file again.');
    }
    return {
      content: JSON.stringify({ page_count: count, pagination: 'orkas_word_preview',
        artifact_revision: shortRevision(hash), artifact_sha256: hash }),
      observations: { fileReads: [{ path: abs, hash }] },
    };
  } catch (err) {
    const error = logErrorRef(err);
    log.warn('page count error', { error });
    const failure = officeRenderFailure(err, error.message);
    return errResult(failure.source_code ?? 'E_OFFICE_PAGINATION_UNAVAILABLE', `Could not verify the Word preview page count. ${failure.message}`);
  }
}

function createOfficeReviewTool(opts: OfficeToolsOpts): AgentTool {
  const check = createOfficeCheckTool(opts);
  return {
    name: 'office_review',
    description:
      'Validate/render Office files or verify XLSX append recalculation.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: {
          type: 'string',
          enum: ['check', 'render', 'check_and_render', 'verify_append', 'count_pages'],
          description: 'check scans OpenXML (path only). check_and_render stops if invalid. verify_append: XLSX copy, append_probe. count_pages: Word preview count; no images. Omit unrelated fields.',
        },
        path: { type: 'string', description: '.docx/.xlsx/.pptx, absolute or relative to workspace.' },
        pages: {
          type: 'array',
          minItems: 1,
          maxItems: 32,
          items: { type: 'string' },
          description: 'Render only: 1-based pages/slides/worksheet positions; default ["1"].',
        },
        analysis_mode: {
          type: 'string',
          enum: ['understand', 'quality_review'],
          description: 'Render only; default understand.',
        },
        append_probe: xlsxAppendProbeSchema,
      },
      required: ['action', 'path'],
    },
    async execute(input, ctx) {
      if (!officeCliAvailable()) {
        return errResult('E_OFFICE_ENGINE_MISSING', 'the built-in Office engine is not available on this build.');
      }
      const action = String(input.action ?? '');
      const allowedFields = action === 'check' || action === 'count_pages'
        ? new Set(['action', 'path'])
        : action === 'render' || action === 'check_and_render'
          ? new Set(['action', 'path', 'pages', 'analysis_mode'])
          : action === 'verify_append' ? new Set(['action', 'path', 'append_probe']) : undefined;
      if (allowedFields) {
        const unrelated = Object.keys(input).filter((key) => !allowedFields.has(key)).sort();
        const unexpected = unrelated.filter((key) => action !== 'check' || !['pages', 'analysis_mode'].includes(key));
        if (unexpected.length) {
          return errResult('E_BAD_INPUT', `fields not allowed for ${action}: ${unexpected.join(', ')}`);
        }
      }
      if (action === 'check') {
        const ignoredFields = Object.keys(input).filter((key) => key === 'pages' || key === 'analysis_mode').sort();
        const result = await check.execute({ path: input.path }, ctx);
        if (!ignoredFields.length) return result;
        try {
          const payload: unknown = JSON.parse(result.content);
          if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
            return { ...result, content: JSON.stringify({ ...payload, ignored_fields: ignoredFields }) };
          }
        } catch { /* Preserve non-JSON errors with a text receipt. */ }
        return { ...result, content: `ignored_fields: ${JSON.stringify(ignoredFields)}\n${result.content}` };
      }
      if (!allowedFields) {
        return errResult('E_BAD_INPUT', '`action` must be check, render, check_and_render, verify_append, or count_pages');
      }

      const rawPath = String(input.path ?? '');
      if (!rawPath) return errResult('E_BAD_INPUT', '`path` is required');
      const abs = path.resolve(ctx.workingDir ?? '.', rawPath);
      const ext = path.extname(abs).toLowerCase();
      if (action === 'verify_append' && ext !== '.xlsx') {
        return parameterError('verify_append requires an .xlsx workbook.', ['path']);
      }
      if (action === 'count_pages' && ext !== '.docx') {
        return parameterError('count_pages requires a .docx document.', ['path']);
      }
      if (!['.docx', '.xlsx', '.pptx'].includes(ext)) {
        return errResult('E_BAD_INPUT', 'office_review supports .docx/.xlsx/.pptx only');
      }
      const scopeErr = await guardRead(opts, abs, 'office_review', ctx);
      if (scopeErr) return { content: scopeErr, isError: true };
      if (!fs.existsSync(abs)) return errResult('E_NOT_FOUND', `${abs}: file not found`);
      if (action === 'verify_append') {
        const parsed = parseXlsxAppendProbe(input.append_probe);
        if ('error' in parsed) return parameterError(parsed.error, ['append_probe']);
        return { content: JSON.stringify(await verifyXlsxAppend(abs, parsed.probe, ctx.signal)) };
      }
      if (action === 'count_pages') return countOfficeReviewPages(abs, ctx.signal);
      const rawPages = Array.isArray(input.pages) && input.pages.length ? input.pages : ['1'];
      const pages = rawPages.map((page) => String(page));
      const analysisMode = input.analysis_mode === 'quality_review' ? 'quality_review' : 'understand';
      const cwd = path.dirname(abs);

      // One OfficeCLI resident serves the check and every page: each command
      // otherwise re-parses the document and pays a close spawn per page. The
      // resident holds an in-memory copy, so if the file on disk changes while
      // the review runs (an external editor or another conversation), reopen
      // it and rehash before the next page rather than render the old bytes.
      let checkResult: ToolResult | undefined;
      let artifactSha256: string;
      const rendered: Array<{ page: string; result: ToolResult; pageUnavailable: boolean }> = [];
      const changedBeforePage: string[] = [];
      try {
        if (action === 'check_and_render') {
          let checked: Awaited<ReturnType<typeof checkOfficeFile>>;
          try {
            checked = await checkOfficeFile(abs, cwd, ctx.signal);
          } catch (err) {
            const code = err instanceof OfficeCliError ? err.code : 'E_OFFICE_CHECK_FAILED';
            return errResult(code, (err as Error).message);
          }
          if (checked.result.isError) return checked.result;
          checkResult = checked.result;
          artifactSha256 = checked.artifactSha256;
        } else {
          artifactSha256 = sha256File(abs);
        }
        let snapshot = await officeFileSnapshot(abs, ctx.signal);
        for (const page of pages) {
          const pageErr = officeArgError(page, 'page');
          if (pageErr) {
            rendered.push({ page, result: errResult('E_BAD_INPUT', pageErr), pageUnavailable: false });
            continue;
          }
          const current = await officeFileSnapshot(abs, ctx.signal);
          if (!current) {
            rendered.push({ page, pageUnavailable: false,
              result: errResult('E_OFFICE_RENDER_FAILED', `could not read ${abs} before rendering page ${page}`) });
            continue;
          }
          if (current !== snapshot) {
            await closeOfficeFile(abs, cwd);
            artifactSha256 = sha256File(abs);
            snapshot = current;
            changedBeforePage.push(page);
          }
          rendered.push({ page, ...await renderOfficePage(abs, cwd, page, analysisMode, ctx.signal, {
            artifactSha256,
            echoArtifactSha256: false,
          }) });
        }
      } finally {
        await closeOfficeFile(abs, cwd);
      }
      // A requested page the file lacks is a warning once another requested
      // page rendered; when none rendered, every failure stays as before.
      const absent = rendered.some((entry) => !entry.result.isError)
        ? rendered.filter((entry) => entry.pageUnavailable)
        : [];
      const reviewed = rendered.filter((entry) => !absent.includes(entry));
      const absentPages = [...new Set(absent.map((entry) => entry.page))];
      const blocks = [
        ...(checkResult
          ? [`<office-check>\n${checkResult.content}\n</office-check>`]
          // Distinct from the create/edit `<office-artifact>{json}` receipt:
          // this only names the file the page images below were rendered from.
          : [`<office-render-source path="${abs}" artifact_revision="${shortRevision(artifactSha256)}" artifact_sha256="${artifactSha256}" />`]),
        ...reviewed.map(({ page, result }) => {
          const changed = changedBeforePage.includes(page) ? ' artifact_changed_during_review="true"' : '';
          return `<office-render page="${page}"${changed}>\n${result.content}\n</office-render>`;
        }),
        ...(absentPages.length
          ? [`<office-review-note>Not rendered: page(s) ${absentPages.join(', ')} (${OFFICE_PAGE_UNAVAILABLE_CODE}: `
            + 'this file has no visible page, slide or worksheet at that position).</office-review-note>']
          : []),
        ...(changedBeforePage.length
          ? [`<office-review-note>The file changed on disk before page(s) ${changedBeforePage.join(', ')} rendered; `
            + 'earlier blocks describe the previous revision. Rerun check_and_render to review the current file.'
            + '</office-review-note>']
          : []),
      ];
      const reads = [checkResult, ...reviewed.map((entry) => entry.result)]
        .flatMap((result) => result?.observations?.fileReads ?? []);
      const seenReads = new Set<string>();
      const fileReads = reads.filter((read) => {
        const key = `${read.path}:${read.hash ?? ''}`;
        if (seenReads.has(key)) return false;
        seenReads.add(key);
        return true;
      });
      return {
        content: blocks.join('\n'),
        images: reviewed.flatMap(({ result }) => result.images ?? []),
        ...(reviewed.some(({ result }) => result.isError) ? { isError: true } : {}),
        ...(fileReads.length ? { observations: { fileReads } } : {}),
      };
    },
  };
}

/**
 * Validate a model-controlled value before it becomes an OfficeCLI argv token.
 *
 * OfficeCLI is spawned with an arg ARRAY (no shell — so no shell injection), but
 * its parser (.NET System.CommandLine) treats any token starting with `-` as an
 * OPTION rather than a positional value/option-argument. A value like
 * `--save=<path>` injected via `target` would bind `get`'s `--save` option, which
 * extracts a binary payload to an ARBITRARY path — escaping the workspace sandbox,
 * which only guards the input file, not these values. (The `--` end-of-options
 * separator is not a reliable fix here: OfficeCLI strands the trailing `--json`
 * flag and doesn't bind post-`--` tokens to the positional.) So validate each
 * model-controlled value: `page` is a positive integer, `locale` a BCP-47-style
 * tag, and `target` (free-form DOM path / CSS selector) must not look like an
 * option. Returns an error string, or null if ok.
 */
export function officeArgError(value: string, kind: 'target' | 'page' | 'locale'): string | null {
  if (typeof value !== 'string') return `\`${kind}\` must be a string.`;
  if (kind === 'page') {
    return /^(?!0+$)[0-9]+$/.test(value)
      ? null
      : '`page` must be a one-based positive integer string (e.g. "1"); for XLSX use worksheet order, not a name or range.';
  }
  if (kind === 'locale') {
    return /^[A-Za-z][A-Za-z0-9-]*$/.test(value) ? null : '`locale` must be a BCP-47-style tag (e.g. "zh-CN").';
  }
  // target: free-form DOM path (`/body/p[1]`) / CSS selector (`paragraph[...]`) /
  // `selected` — none start with `-`, so reject only option-like values.
  return value.startsWith('-')
    ? '`target` must not start with "-" (it would be parsed as an OfficeCLI option, not a selector/path).'
    : null;
}

// Compact only the freshly parsed XLSX result tree, before the shared output
// cap. Preserve non-leaf cells and never descend into format or error data.
function compactXlsxRead(value: unknown): void {
  if (!value || typeof value !== 'object') return;
  const node = value as Record<string, unknown>;
  if (node.type !== 'cell') {
    const children = node.results ?? node.children;
    if (Array.isArray(children)) children.forEach(compactXlsxRead);
    return;
  }
  if (typeof node.path !== 'string' || node.childCount !== 0
    || !Array.isArray(node.children) || node.children.length !== 0) return;
  delete node.childCount;
  delete node.children;
  if (node.preview === xlsxCellTail(node.path)) delete node.preview;

  // Query can repeat a plain string in format.value. Keep distinct raw
  // values, formulas, styles, numeric types and any unknown metadata.
  const format = node.format as Record<string, unknown> | undefined;
  if (format?.type === 'String' && typeof node.text === 'string'
    && Object.keys(format).every(key => key === 'type' || (key === 'value' && format.value === node.text))) {
    delete node.format;
  }
}

function createOfficeReadTool(opts: OfficeToolsOpts): AgentTool {
  return {
    name: 'office_read',
    description:
      'Inspect edit_office paths. Full text: read_files.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        path: { type: 'string', description: 'DOCX/XLSX/PPTX, absolute or workspace-relative.' },
        mode: { type: 'string', enum: ['text', 'outline', 'get', 'query'], description: 'text (default): targets or all; DOCX body/notes. outline: no targets. get: formulas/values. query applies selectors.' },
        metadata_only: { type: 'boolean', description: 'XLSX get: shallow sheets; keep cells/ranges.' },
        targets: {
          type: 'array',
          minItems: 1,
          maxItems: 32,
          items: { type: 'string' },
          description: 'get default /. query needs selectors. XLSX /Sheet1, cell /Sheet1/B6, range /Sheet1/A1:B20. PPTX speaker notes /slide[3]/notes.',
        },
      },
      required: ['path'],
    },
    async execute(input, ctx) {
      if (!officeCliAvailable()) return errResult('E_OFFICE_ENGINE_MISSING', 'the built-in Office engine is not available on this build.');
      const rawPath = String(input.path ?? '');
      if (!rawPath) return errResult('E_BAD_INPUT', '`path` is required');
      const abs = path.resolve(ctx.workingDir ?? '.', rawPath);
      const extension = path.extname(abs).toLowerCase();
      if (!['.docx', '.xlsx', '.pptx'].includes(extension)) {
        return errResult('E_BAD_INPUT', 'office_read supports .docx/.xlsx/.pptx only');
      }
      const scopeErr = await guardRead(opts, abs, 'office_read', ctx);
      if (scopeErr) return { content: scopeErr, isError: true };
      if (!fs.existsSync(abs)) return errResult('E_NOT_FOUND', `${abs}: file not found`);

      const mode = input.mode === undefined ? 'text' : input.mode;
      if (mode !== 'text' && mode !== 'outline' && mode !== 'get' && mode !== 'query') {
        return errResult('E_BAD_INPUT', '`mode` must be text, outline, get or query');
      }
      if (input.metadata_only !== undefined && typeof input.metadata_only !== 'boolean') {
        return errResult('E_BAD_INPUT', '`metadata_only` must be a boolean');
      }
      if (input.metadata_only && (extension !== '.xlsx' || mode !== 'get')) {
        return errResult('E_BAD_INPUT', '`metadata_only: true` requires XLSX and mode "get"');
      }
      if (Object.prototype.hasOwnProperty.call(input, 'target')) {
        return errResult('E_BAD_INPUT', '`target` is not supported; use `targets` with one or more entries');
      }
      const targets = input.targets === undefined
        ? (mode === 'get' ? ['/'] : [])
        : Array.isArray(input.targets)
          ? input.targets
          : null;
      if (targets === null || (input.targets !== undefined && !targets.length)
        || targets.length > 32 || targets.some((target) => typeof target !== 'string' || !target.trim())) {
        return errResult('E_BAD_INPUT', '`targets` must contain 1 to 32 non-empty strings');
      }
      if (mode === 'outline' && targets.length) {
        return errResult('E_BAD_INPUT', 'outline takes no targets. Omit them or use text for selected paths.');
      }
      if (mode === 'query' && !targets.length) {
        return errResult('E_BAD_INPUT', `mode "${mode}" requires at least one entry in \`targets\``);
      }
      for (const target of targets) {
        const targetErr = officeArgError(target, 'target');
        if (targetErr) return errResult('E_BAD_INPUT', targetErr);
        if (extension === '.xlsx' && mode !== 'query') {
          const xlsxPathError = xlsxTargetPathError(target);
          if (xlsxPathError) return errResult('E_BAD_INPUT', xlsxPathError);
        }
      }
      const cwd = path.dirname(abs);
      try {
        if (targets.length) {
          const results: Array<Record<string, unknown>> = [];
          // Selecting multiple regions must not multiply the full text read budget.
          const deadline = performance.now() + OFFICECLI_DEFAULT_TIMEOUT_MS;
          let bytesLeft = OFFICECLI_DEFAULT_MAX_OUTPUT_BYTES;
          for (const target of targets) {
            if (mode === 'text') {
              const timeoutMs = Math.floor(deadline - performance.now());
              if (timeoutMs <= 0 || bytesLeft <= 0) {
                results.push({ target, ok: false, error: bytesLeft <= 0 ? 'E_OFFICE_OUTPUT_LIMIT' : 'E_OFFICE_TIMEOUT' });
                continue;
              }
              // Only XLSX cells/ranges support view --range. Other paths use
              // the engine's text rendering of the selected node.
              const args = extension === '.xlsx' && XLSX_A1_TAIL.test(xlsxCellTail(target))
                ? ['view', abs, 'text', '--range', target]
                : ['get', abs, target];
              const result = await runOfficeCli(args, { cwd, signal: ctx.signal, timeoutMs, maxOutputBytes: bytesLeft });
              bytesLeft -= Buffer.byteLength(result.stdout) + Buffer.byteLength(result.stderr);
              results.push(result.code === 0
                ? { target, ok: true, data: result.stdout || '(empty)' }
                : { target, ok: false, error: result.stderr || result.stdout || `exit ${result.code}` });
              continue;
            }
            // Limit workbook and sheet expansion only. A range needs its children.
            const depth = input.metadata_only && !xlsxCellTail(target) ? ['--depth', '0'] : [];
            const result = await runOfficeCli([mode, abs, target, ...depth, '--json'], { cwd, signal: ctx.signal });
            const unwrapped = unwrapOfficeCliResult(parseOfficeCliOutput(result.stdout, result.stderr));
            if (result.code !== 0) {
              results.push({ target, ok: false, error: result.stderr || result.stdout || `exit ${result.code}` });
            } else if ('error' in unwrapped) {
              results.push({ target, ok: false, error: unwrapped.error });
            } else {
              if (extension === '.xlsx') compactXlsxRead(unwrapped.data);
              results.push({ target, ok: true, data: unwrapped.data });
            }
          }
          const succeeded = results.filter((result) => result.ok === true).length;
          if (mode === 'text' && succeeded === results.length) {
            return { content: results.map(result => result.data).join('\n') };
          }
          const payload = {
            status: succeeded === results.length ? 'complete' : succeeded > 0 ? 'partial' : 'failed',
            results,
          };
          // Programs parse the JSON tree; a direct model call gets the same
          // facts as one compact line per node.
          const { isProgrammaticToolCallContext } = await import('#core-agent');
          const content = isProgrammaticToolCallContext(ctx) ? JSON.stringify(payload) : renderOfficeReadPayload(payload);
          return { content, ...(succeeded === 0 ? { isError: true } : {}) };
        }
        if (mode === 'text' && extension === '.docx') return await readDocxText(abs, cwd, ctx.signal);
        const r = await runOfficeCli(['view', abs, mode], { cwd, ...(ctx.signal ? { signal: ctx.signal } : {}) });
        if (r.code !== 0) return errResult('E_OFFICE_READ_FAILED', r.stderr || r.stdout || `exit ${r.code}`);
        return { content: r.stdout || '(empty)' };
      } finally {
        await closeOfficeFile(abs, cwd);
      }
    },
  };
}

function createEditOfficeTool(opts: OfficeToolsOpts): AgentTool {
  return {
    name: 'edit_office',
    description:
      'Atomic Office edit at office_read paths. Existing files: validated copy. Current-turn outputs may update in place. QA: office_review.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        path: { type: 'string', description: '.docx/.xlsx/.pptx; absolute or workspace-relative.' },
        output_path: {
          type: 'string',
          description: 'Same-extension copy path.',
        },
        operations: {
          type: 'array',
          description: 'Ordered edits: set(path, props). Read via office_read.',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              action: {
                type: 'string',
                enum: ['set', 'add', 'remove'],
                description: 'set: path/optional props; add: parent/type/optional props; remove: path; omit unrelated fields.',
              },
              path: {
                type: 'string',
                description: 'set/remove: office_read path. XLSX /Sheet1 or /Sheet1/A2, never use /Sheet1/cell[A2].',
              },
              parent: {
                type: 'string',
                description: 'DOCX header/footer: "/"; footnote: cited paragraph (e.g. /body/tbl[1]/tr[2]/tc[3]/p[1]). PPTX notes: /slide[3]. XLSX insert cell: /Sheet1/A2; ordinary writes use set.',
              },
              type: {
                type: 'string',
                description: 'DOCX p/table/picture/header/footer/footnote. XLSX cell/table/chart/picture. PPTX shape/textbox/picture/chart/table/slide/notes.',
              },
              props: {
                type: 'object',
                additionalProperties: true,
                properties: xlsxCellPropertySchema(),
                description: 'DOCX header/footer: text/align; footnote: text. PPTX shape/notes text: props.text; slide at /: create_pptx fields. XLSX cell values: props.value; tables require ref or range (A1:G6). Scalars, local paths; rows: primitive grid.',
              },
            },
            required: ['action'],
          },
        },
        preview: { type: 'boolean', description: 'Return a first-page PNG; default false.' },
      },
      required: ['path', 'operations'],
    },
    async execute(input, ctx) {
      if (!officeCliAvailable()) {
        return errResult('E_OFFICE_ENGINE_MISSING', 'the built-in Office engine is not available on this build; nothing was changed.');
      }
      const rawPath = String(input.path ?? '');
      if (!rawPath) return parameterError('`path` is required', ['path']);
      const sourceAbs = path.resolve(ctx.workingDir ?? '.', rawPath);
      const sourceExt = path.extname(sourceAbs).toLowerCase();
      if (!['.docx', '.xlsx', '.pptx'].includes(sourceExt)) {
        return parameterError('edit_office supports .docx/.xlsx/.pptx only', ['path']);
      }
      const sourceScopeErr = await guardRead(opts, sourceAbs, 'edit_office', ctx);
      if (sourceScopeErr) return { content: sourceScopeErr, isError: true };
      if (!fs.existsSync(sourceAbs)) return errResult('E_NOT_FOUND', `${sourceAbs}: file not found`);

      const normalized = await normalizeEditOperations(opts, ctx, input.operations);
      if ('error' in normalized) return parameterError(normalized.error, [normalized.field]);
      let normalizedOperations = normalized.operations;
      if (sourceExt === '.pptx') {
        const shapeError = pptxShapeValueError(normalizedOperations);
        if (shapeError) return shapeError;
        const slides = normalizedOperations.flatMap(operation => operation.action === 'add'
          && operation.type === 'slide' && operation.parent === '/' ? [operation.props] : []);
        const productionError = pptxProductionInputErrors({ slides }).next().value;
        if (productionError) return errResult('E_BAD_INPUT', productionError);
      }
      if (sourceExt === '.xlsx') {
        const contractError = xlsxEditContractError(normalizedOperations);
        if (contractError) return contractError;
        const placementError = xlsxTablePlacementError(normalizedOperations);
        if (placementError) return placementError;
        normalizedOperations = normalizeXlsxCellSetOperations(normalizedOperations);
      }
      let ops: OfficeBatchOp[];
      try {
        ops = buildEditBatch(normalizedOperations, { pptx: sourceExt === '.pptx' });
      } catch (err) {
        if (err instanceof OfficeEditInputError) return parameterError(err.message, ['operations']);
        throw err;
      }
      if (!ops.length) return parameterError('`operations` must contain at least one valid {action,…} entry', ['operations']);

      const sourceWasProduced = !!opts.hasProducedPath?.(sourceAbs);
      const rawOutputPath = typeof input.output_path === 'string' ? input.output_path.trim() : '';
      // A source elsewhere on the computer is not edited beside itself: its working copy goes
      // to the workspace, where outputs belong.
      const writableRoots = allowedRootsFor(opts);
      const copyBeside = isPathAllowed(sourceAbs, writableRoots)
        ? sourceAbs
        : path.join(ctx.workingDir && isPathAllowed(ctx.workingDir, writableRoots) ? ctx.workingDir : writableRoots[0] ?? path.dirname(sourceAbs), path.basename(sourceAbs));
      let requestedOutput = rawOutputPath
        ? path.resolve(ctx.workingDir ?? '.', rawOutputPath)
        : (sourceWasProduced ? sourceAbs : editedCopyPath(copyBeside));
      if (path.extname(requestedOutput).toLowerCase() !== sourceExt) {
        return parameterError('`output_path` must use the same Office extension as `path`', ['output_path']);
      }
      const outputScopeErr = guardPath(opts, requestedOutput, 'writable');
      if (outputScopeErr) return { content: outputScopeErr, isError: true };
      if (path.resolve(requestedOutput) === path.resolve(sourceAbs) && !sourceWasProduced) {
        return errResult('E_SOURCE_OVERWRITE', 'output_path must differ from a pre-existing source; omit it for an automatic working copy');
      }

      let finalPath = requestedOutput;
      let renamed = false;
      let tempDir = '';
      let workPath = '';
      let workCwd = '';
      let finalCwd = path.dirname(finalPath);
      let releaseLocks: (() => void) | null = null;
      let releaseReservation: (() => void) | undefined;
      let outputPublished = false;
      let committedChange: FileChangeObservation | undefined;
      try {
        if (path.resolve(requestedOutput) !== path.resolve(sourceAbs)) {
          const claim = await reserveUniquePath(requestedOutput, () => false, ctx.signal);
          ({ finalPath, renamed, release: releaseReservation } = claim);
        }
        finalCwd = path.dirname(finalPath);
        fs.mkdirSync(finalCwd, { recursive: true });
        tempDir = fs.mkdtempSync(path.join(finalCwd, '.orkas-office-edit-'));
        workPath = path.join(tempDir, path.basename(finalPath));
        workCwd = path.dirname(workPath);
        releaseLocks = await acquireFileLocks([sourceAbs, finalPath]);
        // The workspace lock cannot prevent another editor from saving.
        const inPlace = finalPath === sourceAbs;
        // Another editor may have changed the owned version while we waited for the lock.
        if (inPlace && !opts.hasProducedPath?.(sourceAbs)) {
          return errResult('E_OFFICE_OUTPUT_CONFLICT', 'The original file changed, disappeared or could not be verified during editing. The edit was not applied.');
        }
        const original = inPlace ? await officeFileSnapshot(sourceAbs, ctx.signal) : null;
        fs.copyFileSync(sourceAbs, workPath);
        const plan = editObservationPlan(ops, sourceExt);
        const reads = plan.paths.map(path => ({ command: 'get', path }));
        const runBatch = (observe: boolean) => runOfficeCli(['batch', workPath, '--stop-on-error', ...(observe ? ['--json'] : [])], {
          cwd: workCwd, stdin: serializeOfficeBatch(observe ? [...reads, ...ops, ...reads] : ops), ...(ctx.signal ? { signal: ctx.signal } : {}),
        });
        let observationSkipped = false;
        let r = await runBatch(reads.length > 0);
        let report = reads.length ? parseOfficeCliOutput(r.stdout, '') as
          { success?: boolean; data?: { results?: BatchRow[] } } | null : null;
        let results = Array.isArray(report?.data?.results) ? report.data.results : [];
        if (reads.length && (r.code !== 0 || report?.success === false)) {
          // A failed observation read must never reject a valid edit: the
          // atomic batch rolled back, so rerun the edit alone on a fresh copy.
          const failed = results.find(row => row?.success === false)?.index;
          if (typeof failed === 'number' && (failed < reads.length || failed >= reads.length + ops.length)) {
            await closeOfficeFile(workPath, workCwd);
            fs.copyFileSync(sourceAbs, workPath);
            observationSkipped = true;
            r = await runBatch(false);
            report = null;
            results = [];
          }
        }
        if (r.code !== 0 || report?.success === false) {
          // A failed atomic batch may include original cell contents in stdout.
          const detail = report ? results.find(row => row?.success === false)?.error : r.stdout;
          const hint = sourceExt === '.xlsx' && ops.some(op => op.command !== 'remove' && op.props.merge !== undefined)
            ? '\nTo unmerge, set props.merge to "false" at the merged range anchor. A single-cell range does not clear a merge.'
            : '';
          return errResult('E_OFFICE_EDIT_FAILED', (r.stderr || detail || `exit ${r.code}`) + hint);
        }
        const validation = await validateOfficeFile(workPath, workCwd, ctx.signal);
        if (validation.code !== 0) {
          return errResult(
            'E_OFFICE_VALIDATION_FAILED',
            'The edited copy failed validation. The source file was preserved.\n'
              + (validation.stderr || validation.stdout || `exit ${validation.code}`),
          );
        }
        await closeOfficeFile(workPath, workCwd);
        // A prior inspection can leave the destination's resident holding the
        // original file open. Release it before the atomic in-place replace.
        ctx.signal?.throwIfAborted();
        if (finalPath === sourceAbs) {
          if (fs.existsSync(finalPath)) await closeOfficeFile(finalPath, finalCwd);
          const conflict = !original || await officeFileSnapshot(finalPath, ctx.signal) !== original;
          ctx.signal?.throwIfAborted();
          if (conflict) {
            return errResult('E_OFFICE_OUTPUT_CONFLICT', 'The original file changed, disappeared or could not be verified during editing. The edit was not applied.');
          }
          const before = observeFileBefore(finalPath);
          fs.renameSync(workPath, finalPath);
          committedChange = observeCommittedFile(finalPath, before, { binary: true });
        } else {
          if (rawOutputPath) {
            // Explicit copy destinations keep the established public rename signal.
            finalPath = await publishNewOfficeFile(workPath, requestedOutput, finalPath, ctx.signal);
            renamed = finalPath !== requestedOutput;
          } else {
            try {
              fs.linkSync(workPath, finalPath);
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
              return errResult('E_OFFICE_OUTPUT_CONFLICT', 'The selected output name became occupied while editing. The existing output and source were preserved.');
            }
          }
          committedChange = observeCommittedFile(finalPath, { exists: false }, { binary: true });
        }
        outputPublished = true;

        // Use the Office identity check because automatic copies temporarily have two links.
        const publishedVersion = officeFileIdentity(finalPath);
        if (opts.onFileWritten) {
          try { await opts.onFileWritten(finalPath); }
          catch (err) { log.warn('onFileWritten callback failed', { path: logPathRef(finalPath), error: logErrorRef(err) }); }
        }
        assertPublishedVersion(finalPath, publishedVersion);
        const preview = input.preview === true ? (await renderToImage(finalPath, finalCwd, '1', ctx.signal)).image : undefined;
        if (input.preview === true) assertPublishedVersion(finalPath, publishedVersion);
        const sourceNote = sourceWasProduced && finalPath === sourceAbs
          ? ''
          : `; source preserved: ${sourceAbs}`;
        const renameSignal = renamed ? renderRenameSignal(requestedOutput, finalPath) : '';
        return withCommittedFile({
          content: `Edited ${finalPath} (${ops.length} operation${ops.length === 1 ? '' : 's'})${sourceNote}${renameSignal}${renderOfficeArtifactReceipt(finalPath, committedChange)}`
            + editEffectSummary(plan, results, ops.length, observationSkipped),
          ...(preview ? { images: [preview] } : {}),
        }, committedChange);
      } catch (err) {
        const code = err instanceof OfficeCliError ? err.code : 'E_OFFICE_EDIT_FAILED';
        return withCommittedFile(errResult(code, (err as Error).message || String(err)), committedChange);
      } finally {
        if (workPath && workCwd) {
          try { await closeOfficeFile(workPath, workCwd); }
          catch (err) { log.warn('close edited working copy failed', { error: logErrorRef(err) }); }
        }
        if (finalPath && finalCwd && finalPath !== workPath && (!releaseReservation || outputPublished)) {
          try { await closeOfficeFile(finalPath, finalCwd); }
          catch (err) { log.warn('close edited output failed', { error: logErrorRef(err) }); }
        }
        if (releaseLocks) releaseLocks();
        releaseReservation?.();
        if (tempDir) {
          try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* best effort */ }
        }
      }
    },
  };
}

/** Build the Office document tools for the current actor. Returns [] without a
 *  uid (no workspace/attachment scope to sandbox to), mirroring image/video gen. */
export function createOfficeTools(opts: OfficeToolsOpts = {}): AgentTool[] {
  if (!opts.userId) return [];
  creationJournals.set(opts, new OfficeCreationJournal(opts.creationStateDir));
  return [
    createDocxTool(opts),
    createXlsxTool(opts),
    createPptxTool(opts),
    createOfficeReadTool(opts),
    createEditOfficeTool(opts),
    createOfficeReviewTool(opts),
  ];
}
