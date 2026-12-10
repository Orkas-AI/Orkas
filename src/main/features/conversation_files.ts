/**
 * Conversation workspace file listing for the info side panel.
 *
 * The chat history only records files that passed through chip-producing
 * tools (`write_file`, `edit_file`, PDF/image generators). Real runs often
 * create batches through `bash` or CLI agents, so the panel needs a cheap
 * disk snapshot of the conversation workspace as the source of truth.
 */

import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';

import { macosTccSensitivePath } from '../util/macos-tcc';

export interface ConversationWorkspaceFile {
  path: string;
  relPath: string;
  name: string;
  bytes: number;
  mtime: number;
}

export interface ConversationWorkspaceFileList {
  root: string;
  items: ConversationWorkspaceFile[];
  count: number;
  truncated: boolean;
  /** Null when the root could not be checked. */
  rootExists: boolean | null;
  readIncomplete?: true;
  scanSkipped?: boolean;
  skipReason?: string;
}

const DEFAULT_MAX_FILES = 5000;
const DEFAULT_MAX_DEPTH = 12;

function toPosixRel(rel: string): string {
  return rel.split(path.sep).filter(Boolean).join('/');
}

function isMissingEntry(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

export async function listWorkspaceFiles(
  root: string,
  opts: { maxFiles?: number; maxDepth?: number; workspaceRoot?: string } = {},
): Promise<ConversationWorkspaceFileList> {
  const rootAbs = path.resolve(root || '');
  const maxFiles = Math.max(1, Math.floor(opts.maxFiles ?? DEFAULT_MAX_FILES));
  const maxDepth = Math.max(0, Math.floor(opts.maxDepth ?? DEFAULT_MAX_DEPTH));
  const items: ConversationWorkspaceFile[] = [];
  let truncated = false;
  let readIncomplete = false;

  const protectedRoot = macosTccSensitivePath(rootAbs, { recursive: true });
  if (protectedRoot) {
    return {
      root: rootAbs,
      items,
      count: 0,
      truncated: false,
      rootExists: true,
      scanSkipped: true,
      skipReason: protectedRoot.reason,
    };
  }

  let rootStat: fs.Stats;
  try { rootStat = await fsp.stat(rootAbs); }
  catch (error) {
    if (opts.workspaceRoot && isMissingEntry(error)) {
      const workspaceStat = await fsp.stat(opts.workspaceRoot).catch(() => null);
      if (!workspaceStat?.isDirectory()) {
        return { root: rootAbs, items, count: 0, truncated: false, rootExists: null, readIncomplete: true };
      }
    }
    return isMissingEntry(error)
      ? { root: rootAbs, items, count: 0, truncated: false, rootExists: false }
      : { root: rootAbs, items, count: 0, truncated: false, rootExists: null, readIncomplete: true };
  }
  if (!rootStat.isDirectory()) {
    return { root: rootAbs, items, count: 0, truncated: false, rootExists: false };
  }

  // Select shallower files before descending into large subtrees. A dependency
  // tree must not consume the whole file budget before the workspace's own
  // entry files and nearby results are considered. Keep one directory frontier
  // per level, read each directory once, and never stat more than the existing
  // file budget (except entries that disappear or fail their regular-file check).
  let level = [rootAbs];
  scan: for (let depth = 0; level.length > 0; depth += 1) {
    const nextLevel: string[] = [];
    for (let i = 0; i < level.length; i += 1) {
      const dir = level[i];
      level[i] = ''; // Release visited paths rather than retaining the whole walk.
      let entries: fs.Dirent[];
      try { entries = await fsp.readdir(dir, { withFileTypes: true }); }
      catch (error) {
        if (!isMissingEntry(error)) readIncomplete = true;
        continue;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));

      for (const e of entries) {
        if (e.name.startsWith('.') || e.isSymbolicLink()) continue;
        const abs = path.join(dir, e.name);
        if (e.isDirectory()) {
          if (depth < maxDepth) nextLevel.push(abs);
          else truncated = true;
        } else if (e.isFile()) {
          let st: fs.Stats;
          try { st = await fsp.stat(abs); }
          catch (error) {
            if (!isMissingEntry(error)) readIncomplete = true;
            continue;
          }
          if (!st.isFile()) continue;
          items.push({
            path: abs,
            relPath: toPosixRel(path.relative(rootAbs, abs)),
            name: e.name,
            bytes: st.size,
            mtime: Math.floor(st.mtimeMs),
          });
          if (items.length >= maxFiles) {
            truncated = true;
            break scan;
          }
        }
      }
    }
    level = nextLevel;
  }
  // Selection priority is independent of the displayed path ordering.
  items.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return { root: rootAbs, items, count: items.length, truncated, rootExists: true,
    ...(readIncomplete ? { readIncomplete: true } : {}) };
}
