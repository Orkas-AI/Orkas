import { defaultNumericRange } from '../../../../bin/tool-input-compat.cjs';
/**
 * Sandboxed PDF editing and rendering tools.
 *
 * `pdf-lib` supplies deterministic, cross-platform structural edits without
 * shelling out to an optional CLI. `pdfjs-dist` + its existing napi canvas
 * runtime render the changed page for model-visible QA. Arbitrary replacement
 * of existing PDF text is intentionally out of scope: PDFs do not carry a
 * stable editable text model, and a visual overlay is not legal redaction.
 *
 * The libraries run in the PDF engine process (`util/pdf-runtime.ts`), never here: this side
 * checks paths and access, reads the inputs, takes the output lock and writes the result.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

import type { AgentTool, ToolContext, ToolResult, FileChangeObservation } from '#core-agent';
import { getWorkspacePath } from '../../features/user_workspace';
import { chatAttachmentDirForConversation } from '../../util/project-layout';
import { isPathAllowed } from '../../util/path-sandbox';
import { gateOutsideRead } from './outside-read-gate';
import { reserveUniquePath, renderRenameSignal } from '../../util/uniquify-path';
import { MAX_STANDARD_FILE_BYTES } from '../../util/file-size-limits';
import { acquireWithAbort, fileEditLock } from '../../util/locks';
import { createLogger } from '../../logger';
import { logErrorRef, logPathRef, maskId } from '../../util/log-redact';
import { observeFileBefore, observeCommittedFile, withCommittedFile } from './committed-file-observation';
import { editPdfBytes, renderPdfPage } from '../../util/pdf-runtime';

const log = createLogger('pdf-tools');
const MAX_INPUT_MB = MAX_STANDARD_FILE_BYTES / 1024 ** 2;
const MAX_TEXT_CHARS = 2_000;

const PDF_COMMON_OVERLAY_FIELDS = [
  'action', 'input_path', 'output_path', 'pages', 'x', 'y', 'width', 'height',
  'opacity', 'rotation',
] as const;

const PDF_ACTION_FIELDS = {
  merge: new Set(['action', 'input_paths', 'output_path']),
  extract_pages: new Set(['action', 'input_path', 'output_path', 'pages']),
  delete_pages: new Set(['action', 'input_path', 'output_path', 'pages']),
  reorder_pages: new Set(['action', 'input_path', 'output_path', 'page_order']),
  rotate_pages: new Set(['action', 'input_path', 'output_path', 'pages', 'degrees']),
  watermark: new Set([
    ...PDF_COMMON_OVERLAY_FIELDS, 'text', 'font_size', 'color', 'background_color',
  ]),
  overlay_text: new Set([
    ...PDF_COMMON_OVERLAY_FIELDS, 'text', 'font_size', 'color', 'background_color',
  ]),
  overlay_image: new Set([...PDF_COMMON_OVERLAY_FIELDS, 'image_path']),
  fill_form: new Set(['action', 'input_path', 'output_path', 'pages', 'fields', 'flatten_form']),
  impose_pages: new Set(['action', 'input_path', 'output_path', 'page_order', 'columns', 'rows', 'width', 'height']),
};
type PdfAction = keyof typeof PDF_ACTION_FIELDS;
const PDF_ACTIONS = Object.keys(PDF_ACTION_FIELDS);

export interface PdfToolsOpts {
  userId?: string;
  cid?: string;
  /** Who is asking, for the approval prompt a read outside the workspace may need. */
  agentId?: string;
  agentName?: string;
  projectId?: string;
  extraRoots?: readonly string[];
  onFileWritten?: (absPath: string) => void | Promise<void>;
  hasProducedPath?: (absPath: string) => boolean;
}

function errResult(code: string, message: string): ToolResult {
  return { content: `${code}: ${message}`, isError: true };
}

function allowedRootsFor(opts: PdfToolsOpts): string[] {
  const roots: string[] = [];
  if (opts.userId) {
    try {
      const workspace = getWorkspacePath(opts.userId, opts.projectId, opts.cid);
      if (workspace) roots.push(workspace);
    } catch (err) {
      log.warn('resolve workspace failed', {
        user_id: maskId(opts.userId),
        project_id: maskId(opts.projectId),
        error: logErrorRef(err),
      });
    }
    if (opts.cid) {
      try { roots.push(chatAttachmentDirForConversation(opts.userId, opts.cid)); }
      catch (err) {
        log.warn('resolve attachment dir failed', {
          user_id: maskId(opts.userId),
          cid: maskId(opts.cid),
          error: logErrorRef(err),
        });
      }
    }
  }
  for (const root of opts.extraRoots || []) if (root) roots.push(root);
  return roots;
}

function guardPath(opts: PdfToolsOpts, abs: string, action: 'read' | 'write'): string | null {
  const roots = allowedRootsFor(opts);
  if (!roots.length) return `E_NO_SCOPE: no ${action} roots for this conversation`;
  if (!isPathAllowed(abs, roots)) {
    return `E_PATH_OUT_OF_SCOPE: path is outside the conversation workspace/attachment scope: ${abs}`;
  }
  return null;
}

/** A file read elsewhere on the computer follows the user's access setting, as the file
 *  tools do; outputs keep to the workspace (guardPath 'write'). */
async function guardRead(opts: PdfToolsOpts, abs: string, operation: string, ctx?: ToolContext): Promise<string | null> {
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

function isMineFor(opts: PdfToolsOpts): (abs: string) => boolean {
  return (abs) => !!opts.hasProducedPath?.(abs)
    || (!!opts.extraRoots?.length && isPathAllowed(abs, opts.extraRoots));
}

function resolvePath(ctx: ToolContext, raw: unknown): string {
  return path.resolve(ctx.workingDir ?? '.', String(raw ?? '').trim());
}

// A merge sends every input in a single request. Count repeated paths too, before reading any bytes.
async function checkPdfInputs(
  opts: PdfToolsOpts, paths: string[], operation: 'edit_pdf' | 'pdf_render', ctx: ToolContext,
): Promise<ToolResult | null> {
  let total = 0;
  for (const abs of paths) {
    if (path.extname(abs).toLowerCase() !== '.pdf') return errResult('E_BAD_INPUT', `PDF input must end in .pdf: ${abs}`);
    const scopeErr = await guardRead(opts, abs, operation, ctx);
    if (scopeErr) {
      const code = scopeErr.startsWith('E_') ? scopeErr.split(':')[0] : 'E_BAD_INPUT';
      return errResult(code, scopeErr.replace(/^E_[A-Z_]+:\s*/, ''));
    }
    let stat: fs.Stats;
    try { stat = fs.statSync(abs); }
    catch { return errResult('E_BAD_INPUT', `PDF input not found: ${abs}`); }
    if (!stat.isFile()) return errResult('E_BAD_INPUT', `PDF input is not a file: ${abs}`);
    total += stat.size;
    if (total > MAX_STANDARD_FILE_BYTES) {
      log.warn('PDF input limit exceeded', {
        operation, input_count: paths.length, checked_bytes: total, limit_bytes: MAX_STANDARD_FILE_BYTES,
      });
      return errResult('E_PDF_LIMIT', paths.length > 1
        ? `Combined PDFs exceed ${MAX_INPUT_MB} MB. Use fewer files or compress them before retrying.`
        : `PDF exceeds ${MAX_INPUT_MB} MB. Compress it before retrying.`);
    }
  }
  return null;
}

function finiteNumber(raw: unknown, fallback: number, min: number, max: number, label: string): number {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new Error(`${label} must be between ${min} and ${max}`);
  }
  return value;
}

async function writePdf(abs: string, bytes: Buffer, signal?: AbortSignal): Promise<FileChangeObservation | undefined> {
  const tmp = path.join(
    path.dirname(abs),
    `.${path.basename(abs)}.orkas-pdf-${process.pid}-${Date.now()}.tmp`,
  );
  try {
    await fs.promises.writeFile(tmp, bytes, { signal });
    signal?.throwIfAborted();
    const before = observeFileBefore(abs);
    fs.renameSync(tmp, abs);
    return observeCommittedFile(abs, before, { binary: true, bytes: bytes.length });
  } finally {
    try { fs.rmSync(tmp, { force: true }); } catch { /* best effort */ }
  }
}

/** The PDF engine's failure as this tool's error code (runtime failures count as the operation's). */
function engineError(err: unknown, fallback: 'E_PDF_EDIT_FAILED' | 'E_PDF_RENDER_FAILED'): ToolResult {
  const code = (err as { code?: unknown })?.code;
  const message = (err as Error)?.message || String(err);
  return errResult(code === 'E_BAD_INPUT' || code === 'E_PDF_LIMIT' ? code : fallback, message);
}

/** The action's parameters for the engine: everything but paths, which stay on this side. */
function engineInput(input: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(input).filter(([key]) => !/(^|_)paths?$/.test(key)));
}

function createEditPdfTool(opts: PdfToolsOpts): AgentTool {
  return {
    name: 'edit_pdf',
    description:
      'Edit an existing PDF into a separate file. For booklets or multiple pages per side, impose_pages embeds original pages without retyping or rasterizing them. It rejects annotations and unflattened form widgets. overlay_text is not secure redaction, and existing text cannot be replaced arbitrarily.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: {
          type: 'string',
          enum: PDF_ACTIONS,
          description: 'Omit unrelated fields. Overlay x/y/width/height are points from bottom-left; opacity is 0.01-1 and rotation is degrees.',
        },
        input_path: { type: 'string', description: 'All actions except merge.' },
        input_paths: { type: 'array', items: { type: 'string' }, description: 'Merge only; at least two ordered PDFs.' },
        output_path: { type: 'string', description: 'Output .pdf; must differ from every input.' },
        pages: { type: 'array', minItems: 1, items: { type: 'integer', minimum: 1 }, description: '1-based pages. Required for extract_pages and delete_pages. Omit on rotate, overlays, or forms to use all pages.' },
        page_order: { type: 'array', items: { type: 'number' }, description: 'Required for reorder_pages (separate pages) and impose_pages (grid). List every 1-based page once. For imposition, supply print order left to right, then top to bottom across sides. Use 0 for a blank, up to 2000 entries.' },
        columns: { type: 'integer', minimum: 1, maximum: 16, description: 'impose_pages only. Cells across each side, default 2.' },
        rows: { type: 'integer', minimum: 1, maximum: 16, description: 'impose_pages only. Rows per side, default 1. Unused cells stay blank.' },
        degrees: { type: 'number', description: 'rotate_pages: multiple of 90.' },
        text: { type: 'string', maxLength: MAX_TEXT_CHARS, description: 'Required for watermark and overlay_text. Drawn as a PNG over the page.' },
        image_path: { type: 'string', description: 'overlay_image PNG/JPEG path.' },
        x: { type: 'number' },
        y: { type: 'number' },
        width: { type: 'number', description: 'Overlay width or impose_pages sheet width in points. For imposition give both dimensions (1–14400 each) to fit pages proportionally, or omit both for original scale.' },
        height: { type: 'number', description: 'Overlay height or impose_pages sheet height in points. Pages are centered in equal cells sized to the widest and tallest source views by default.' },
        font_size: { type: 'number', description: 'Watermark or overlay size in points (6–240). Uses a fixed system font stack, without matching the source font.' },
        color: { type: 'string', description: 'Text overlay CSS color.' },
        background_color: { type: 'string', description: 'Optional text background CSS color.' },
        opacity: { type: 'number' },
        rotation: { type: 'number' },
        fields: { type: 'object', additionalProperties: true, description: 'fill_form only: values by exact field name.' },
        flatten_form: { type: 'boolean', description: 'fill_form: flatten filled fields.' },
      },
      required: ['action', 'output_path'],
    },
    async execute(rawInput, ctx) {
      const { signal } = ctx;
      const cancelled = () => errResult('E_TOOL_CALL_CANCELLED', 'PDF editing was cancelled.');
      if (signal?.aborted) return cancelled();
      const input = rawInput as Record<string, unknown>;
      const action = String(input.action || '') as PdfAction;
      if (!PDF_ACTIONS.includes(action)) return errResult('E_BAD_INPUT', `action must be one of: ${PDF_ACTIONS.join(', ')}`);
      const unexpected = Object.keys(input).filter((key) => !PDF_ACTION_FIELDS[action].has(key)).sort();
      if (unexpected.length) {
        return errResult(
          'E_BAD_INPUT',
          `edit_pdf(${action}) does not accept: ${unexpected.join(', ')}`,
        );
      }

      const outputPath = resolvePath(ctx, input.output_path);
      if (path.extname(outputPath).toLowerCase() !== '.pdf') {
        return errResult('E_BAD_INPUT', 'output_path must end in .pdf');
      }
      const outputScopeErr = guardPath(opts, outputPath, 'write');
      if (outputScopeErr) return errResult('E_PATH_OUT_OF_SCOPE', outputScopeErr.replace(/^E_[A-Z_]+:\s*/, ''));

      const inputPaths = action === 'merge'
        ? (Array.isArray(input.input_paths) ? input.input_paths : []).map((raw) => resolvePath(ctx, raw))
        : [resolvePath(ctx, input.input_path)];
      const inputErr = await checkPdfInputs(opts, inputPaths, 'edit_pdf', ctx);
      if (inputErr) return inputErr;
      if (inputPaths.some((inputPath) => path.resolve(inputPath) === path.resolve(outputPath))) {
        return errResult('E_SOURCE_OVERWRITE', 'output_path must differ from every input PDF; preserve the source');
      }

      let finalPath = outputPath;
      let renamed = false;
      let committedChange: FileChangeObservation | undefined;
      let releaseReservation: (() => void) | undefined;
      try {
        // Reserve the name for the whole engine call, in the registry other
        // writers and long-running producers share.
        ({ finalPath, renamed, release: releaseReservation } = await reserveUniquePath(outputPath, isMineFor(opts), signal));
        fs.mkdirSync(path.dirname(finalPath), { recursive: true });
        const lock = fileEditLock(finalPath);
        const release = signal ? await acquireWithAbort(() => lock.acquire(), signal) : await lock.acquire();
        try {
          let image: { bytes: Buffer; ext: string } | undefined;
          if (action === 'overlay_image') {
            const imagePath = resolvePath(ctx, input.image_path);
            const imageScopeErr = await guardRead(opts, imagePath, 'edit_pdf', ctx);
            if (imageScopeErr) throw new Error(imageScopeErr);
            if (!fs.existsSync(imagePath)) throw new Error(`image not found: ${imagePath}`);
            image = { bytes: await fs.promises.readFile(imagePath, { signal }), ext: path.extname(imagePath).toLowerCase() };
          }
          let result;
          try {
            const inputs = await Promise.all(inputPaths.map((inputPath) => fs.promises.readFile(inputPath, { signal })));
            signal?.throwIfAborted();
            result = await editPdfBytes({
              action, input: engineInput(input), inputs,
              ...(image ? { image } : {}),
            }, signal);
          } catch (err) {
            if (signal?.aborted) return cancelled();
            log.warn('PDF edit failed', {
              user_id: maskId(opts.userId), action, output: logPathRef(finalPath), error: logErrorRef(err),
            });
            return engineError(err, 'E_PDF_EDIT_FAILED');
          }
          // Stop after the engine answered still publishes nothing.
          if (signal?.aborted) return cancelled();
          committedChange = await writePdf(finalPath, result.pdf, signal);
          if (opts.onFileWritten) await opts.onFileWritten(finalPath);
          const payload = {
            path: finalPath,
            action,
            page_count: result.pageCount,
            changed_pages: result.changedPages,
            ...(result.notes?.length ? { notes: result.notes } : {}),
          };
          const renameSignal = renamed ? renderRenameSignal(outputPath, finalPath) : '';
          return withCommittedFile({ content: `${JSON.stringify(payload)}${renameSignal}` }, committedChange);
        } finally {
          release();
        }
      } catch (err) {
        if (signal?.aborted && !committedChange) return cancelled();
        log.warn('PDF edit failed', {
          user_id: maskId(opts.userId),
          action,
          output: logPathRef(finalPath),
          error: logErrorRef(err),
        });
        return withCommittedFile(errResult('E_PDF_EDIT_FAILED', (err as Error).message || String(err)), committedChange);
      } finally {
        releaseReservation?.();
      }
    },
  };
}

function createPdfRenderTool(opts: PdfToolsOpts): AgentTool {
  return {
    name: 'pdf_render',
    executionMode: 'parallel',
    description:
      'Render one PDF page to a PNG for reading scanned pages or checking layout, overlays, and clipping. Use read_files for extractable PDF text.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        path: { type: 'string' },
        page: { type: 'number', description: '1-based page number. Default 1.' },
        scale: { type: 'number', description: 'Render scale from 0.5 to 3. Default 1.5.' },
      },
      required: ['path'],
    },
    async execute(input, ctx) {
      const { signal } = ctx;
      const cancelled = () => errResult('E_TOOL_CALL_CANCELLED', 'PDF rendering was cancelled.');
      if (signal?.aborted) return cancelled();
      const abs = resolvePath(ctx, input.path);
      const inputErr = await checkPdfInputs(opts, [abs], 'pdf_render', ctx);
      if (signal?.aborted) return cancelled();
      if (inputErr) return inputErr;
      const pageNumber = finiteNumber(input.page, 1, 1, 100_000, 'page');
      if (!Number.isInteger(pageNumber)) return errResult('E_BAD_INPUT', 'page must be an integer');
      const scale = finiteNumber(defaultNumericRange(input.scale, 1.5, 0.5, 3, false), 1.5, 0.5, 3, 'scale');
      let result: ToolResult;
      try {
        const bytes = await fs.promises.readFile(abs, { signal });
        signal?.throwIfAborted();
        const rendered = await renderPdfPage({ pdf: bytes, page: pageNumber, scale }, signal);
        result = {
          content: JSON.stringify({
            path: abs,
            page: pageNumber,
            page_count: rendered.pageCount,
            width: rendered.width,
            height: rendered.height,
          }),
          images: [{ data: rendered.png.toString('base64'), mediaType: 'image/png' }],
        };
      } catch (err) {
        if (signal?.aborted) return cancelled();
        log.warn('PDF render failed', { path: logPathRef(abs), error: logErrorRef(err) });
        return engineError(err, 'E_PDF_RENDER_FAILED');
      }
      return signal?.aborted ? cancelled() : result;
    },
  };
}

export function createPdfTools(opts: PdfToolsOpts = {}): AgentTool[] {
  return [createEditPdfTool(opts), createPdfRenderTool(opts)];
}
