import type { AgentTool } from '#core-agent';
import { promises as fs, constants } from 'node:fs';
import * as path from 'node:path';
import { isPathAllowed } from '../../util/path-sandbox';

export interface TaskHandoff {
  summary: string;
  files: string[];
}

const SUMMARY_LIMIT = 12000;
const FILE_LIMIT = 64;
const PATH_LIMIT = 4096;

export function parseHandoff(value: unknown): TaskHandoff | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const row = value as Record<string, unknown>;
  if (Object.keys(row).some(k => k !== 'summary' && k !== 'files')) return;
  if (typeof row.summary !== 'string' || !row.summary.trim() || row.summary.length > SUMMARY_LIMIT) return;
  const files = row.files === undefined ? [] : row.files;
  if (!Array.isArray(files) || files.length > FILE_LIMIT || files.some(f =>
    typeof f !== 'string' || !f.trim() || f.includes('\0') || f.length > PATH_LIMIT)) return;
  return { summary: row.summary.trim(), files: [...new Set<string>(files)] };
}

/** A receipt belongs to one execution. Only task settlement can commit it. */
export function createSubmitHandoffTool(opts: {
  cwd: string;
  roots: string[];
  eligible: (files: string[]) => Promise<boolean>;
  stage: (receipt: TaskHandoff) => boolean;
}): AgentTool {
  return {
    name: 'submit_handoff',
    description: 'Submit only when your result lets planned successors proceed. Call once as your last action. If required input is missing or work has failed or is pending, report the blocker without submitting.',
    inputSchema: {
      type: 'object',
      properties: {
        summary: { type: 'string', minLength: 1, maxLength: SUMMARY_LIMIT,
          description: 'Self-contained result and essential constraints. Also shown as your final reply if no final text accompanies this call.' },
        files: { type: 'array', maxItems: FILE_LIMIT, items: { type: 'string', minLength: 1, maxLength: PATH_LIMIT },
          description: 'Only files needed by successors, produced for this task. Use absolute or workspace-relative paths.' },
      },
      required: ['summary'],
      additionalProperties: false,
    },
    async execute(input, ctx) {
      const error = (content: string) => ({ content, isError: true });
      const result = parseHandoff(input);
      if (!result) return error('Provide a non-empty summary and optionally a list of file paths within the schema limits. Omit routing and status fields.');
      result.files = [...new Set(result.files.map(f => path.resolve(opts.cwd, f)))];
      for (const [index, file] of result.files.entries()) {
        try {
          if (!isPathAllowed(file, opts.roots) || !isPathAllowed(await fs.realpath(file), opts.roots)
            || !(await fs.stat(file)).isFile()) throw new Error();
          await fs.access(file, constants.R_OK);
        } catch {
          return error('files[' + index + '] must be a readable file inside the active workspace or attachment directory.');
        }
      }
      if (result.files.length && !await opts.eligible(result.files)) {
        return error('Use only outputs created in this task or explicitly delivered by its delegates.');
      }
      if (ctx?.signal?.aborted || !opts.stage(result)) return error('This turn no longer owns an open submission. Do not resubmit.');
      return { content: 'Handoff staged for successful turn completion.', endTurn: true, endTurnReason: 'handed_off' };
    },
  };
}
