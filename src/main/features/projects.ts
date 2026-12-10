/**
 * Projects — logical groups of conversations + a strict scope of agents the
 * conversations inside the project can use.
 *
 * Storage: each project is a self-contained directory under
 * `<uid>/cloud/projects/<pid>/` (cloud-synced):
 *   - `project.json`   {project_id, name, owner_uid, timestamps}
 *   - `bindings.json`  {agents: string[]} — id refs only, no spec body
 *                      copy. Missing file = empty bindings.
 *
 * **No aggregate `_index.json`**. Listing scans `projects/<pid>/project.json`.
 * **Why:** future server-mediated collaboration adds/removes a project from
 * a user's view by writing/removing the per-pid directory; an aggregate
 * index would force every membership change to be a multi-file
 * transactional update and would conflict on multi-device sync. The
 * directory's existence on disk is the single source of truth — see
 * CLAUDE.md §4 / §9.
 *
 * **Membership of a conversation** is still recorded as a `project_id`
 * field on the conv index entry (`features/chats.ts::Conversation`), NOT
 * as a path component — `<cid>.jsonl` / `groupChatDir` / `session_id`
 * paths stay verbatim, so cid uniqueness + §5 isolation are unaffected.
 *
 * **Scope semantics** (CLAUDE.md §6, outer intersection BEFORE the 4
 * enable-filter sites):
 *   conversation in project P → every built-in Agent, plus the added Agents, is visible to the LLM. Orphan
 *   conversation (no project_id) → unchanged global visibility.
 *   `resolveProjectScope` is the single resolver threaded through the runTurn
 *   pipeline (alongside the workspace resolver) — do not re-read bindings per
 *   tool call. Other access checks use `availableProjectAgentIds` /
 *   `isAgentAvailableInProject`.
 *
 * **Built-in Agents** (product decision 2026-11-23) are available in every
 * project without being added: a project created without adding Agents left
 * Commander with no specialist, so video work never reached VideoStudio.
 * Bindings remain the project's added membership — listing, sharing and
 * publishing read `getBindings`, which never gains the implicit built-ins.
 *
 * **Per-user enable/disable** still applies AFTER project bindings, via
 * the existing 4 filter sites; do not add a 5th.
 */

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';

import {
  userProjectsDir,
  projectDir,
  projectMetaFile,
  projectBindingsFile,
  projectInstructionsFile,
} from '../paths';
import { nowIso, readJson, safeId, writeJson, writeTextAtomicSync } from '../storage';
import { createLogger } from '../logger';
import { getCurrentLang, getLocaleMeta } from '../i18n';
import { prompts } from '../prompts/loader';
import { logErrorRef, logErrorSummary, maskId } from '../util/log-redact';
import * as chats from './chats';
import * as autoTasks from './auto_tasks';
import { readState } from './group_chat/state';
import { purgeProjectWorkspace } from './user_workspace';
import { limitNameDisplayText } from '../util/name-limit';
import { PROJECT_INSTRUCTIONS_CHAR_LIMIT, applyProjectInstructionsEdit } from '../../../bin/project-instructions-contract.cjs';
import { FileSnapshotCache } from '../util/file-snapshot';
import { fileEditLock } from '../util/locks';

const log = createLogger('projects');

// Project names are unique per user. Keep the duplicate check and the
// following metadata write in one in-process critical section so two renderer
// requests cannot both observe the same pre-write directory snapshot.
const projectNameMutationTails = new Map<string, Promise<void>>();
const projectInstructionsMutationTails = new Map<string, Promise<void>>();
type ProjectRootRemover = (dir: string) => Promise<void>;
let projectRootRemover: ProjectRootRemover = async (dir) => {
  await fsp.rm(dir, { recursive: true, force: true });
};

export function _setProjectRootRemoverForTest(remover: ProjectRootRemover | null): void {
  projectRootRemover = remover || (async (dir) => {
    await fsp.rm(dir, { recursive: true, force: true });
  });
}

async function withProjectNameMutationLock<T>(uid: string, work: () => Promise<T>): Promise<T> {
  const previous = projectNameMutationTails.get(uid) || Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => { release = resolve; });
  const tail = previous.then(() => current);
  projectNameMutationTails.set(uid, tail);
  await previous;
  try {
    return await work();
  } finally {
    release();
    if (projectNameMutationTails.get(uid) === tail) projectNameMutationTails.delete(uid);
  }
}

async function withProjectInstructionsMutationLock<T>(
  uid: string,
  projectId: string,
  work: () => Promise<T>,
): Promise<T> {
  const key = `${uid}\0${projectId}`;
  const previous = projectInstructionsMutationTails.get(key) || Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => { release = resolve; });
  const tail = previous.then(() => current);
  projectInstructionsMutationTails.set(key, tail);
  await previous;
  try {
    return await work();
  } finally {
    release();
    if (projectInstructionsMutationTails.get(key) === tail) {
      projectInstructionsMutationTails.delete(key);
    }
  }
}

export interface Project {
  project_id: string;
  name: string;
  /** Local user id that owns this project. */
  owner_uid: string;
  created_at: string;
  updated_at: string;
}

/** UI-extended project record: metadata + derived counts. */
export interface ProjectWithStats extends Project {
  conv_count: number;
}

/** Strict scope — only these ids are visible to the LLM inside the project.
 *  Empty array = "zero agents" (intentional opt-out). */
export interface ProjectBindings {
  agents: string[];
}

// ── id helper ─────────────────────────────────────────────────────────────

function genProjectId(): string {
  return 'p_' + crypto.randomBytes(6).toString('hex');
}

// ── filesystem helpers ────────────────────────────────────────────────────

function ensureProjectsDir(uid: string): string {
  const d = userProjectsDir(uid);
  fs.mkdirSync(d, { recursive: true });
  return d;
}

/** One-shot promotion of legacy `<uid>/cloud/projects/_index.json` to per-pid
 *  `project.json` files. Idempotent: bindings.json is NOT created (empty
 *  bindings on first read of any newly-promoted project — see plan: "no
 *  migration"). */
async function _ensurePromoted(uid: string): Promise<void> {
  const legacy = path.join(ensureProjectsDir(uid), '_index.json');
  if (!fs.existsSync(legacy)) return;
  let source: string;
  let items: any[];
  try {
    source = await fsp.readFile(legacy, 'utf8');
    const data: unknown = JSON.parse(source);
    if (Array.isArray(data)) items = data;
    else if (data && typeof data === 'object' && Array.isArray((data as { items?: unknown }).items)) {
      items = (data as { items: any[] }).items;
    } else {
      log.warn('legacy project index has an unrecognized format', { uid: maskId(uid) });
      return;
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      log.warn('legacy project index read failed', { uid: maskId(uid), error: logErrorSummary(err) });
    }
    return;
  }
  let promoted = 0;
  let incomplete = 0;
  for (const raw of items) {
    const pid = raw && typeof raw === 'object' && !Array.isArray(raw)
      && typeof raw.project_id === 'string' ? raw.project_id : '';
    if (!safeId(pid)) {
      incomplete += 1;
      continue;
    }
    const meta = projectMetaFile(uid, pid);
    if (fs.existsSync(meta)) continue;
    try {
      fs.mkdirSync(projectDir(uid, pid), { recursive: true });
      await writeJson(meta, _normaliseProject(raw, uid, pid));
      promoted += 1;
    } catch (err) {
      incomplete += 1;
      log.warn('legacy project promotion failed', { uid: maskId(uid), pid, error: logErrorSummary(err) });
    }
  }
  if (incomplete) {
    log.warn('legacy project index retained for recovery', { uid: maskId(uid), promoted, incomplete });
    return;
  }
  try {
    // Copying yields to other writers. Remove only the source we actually
    // promoted, with no event-loop gap between the comparison and unlink.
    if (fs.readFileSync(legacy, 'utf8') !== source) {
      log.warn('legacy project index changed during promotion', { uid: maskId(uid), promoted });
      return;
    }
    fs.unlinkSync(legacy);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      log.warn('legacy project index removal failed', { uid: maskId(uid), error: logErrorSummary(err) });
    }
    return;
  }
  log.info('legacy project index promoted', { uid: maskId(uid), promoted });
}

/** Readdir-only id list. Pollers that only need to know which projects
 *  exist (the driver tick) must not pay `listProjects`' conversation-count
 *  sweep every minute. */
export async function listProjectIds(uid: string): Promise<string[]> {
  return _listProjectIds(uid);
}

async function _listProjectIds(uid: string): Promise<string[]> {
  const dir = ensureProjectsDir(uid);
  await _ensurePromoted(uid);
  const out: string[] = [];
  let entries: fs.Dirent[];
  try { entries = await fsp.readdir(dir, { withFileTypes: true }); }
  catch { return out; }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    // Skip dotfiles / underscore-prefixed (reserved). Matches the
    // contexts.ts `.kb` hidden-dir convention.
    if (entry.name.startsWith('.') || entry.name.startsWith('_')) continue;
    if (safeId(entry.name)) out.push(entry.name);
  }
  return out;
}

async function _mapBounded<T, R>(
  items: T[], concurrency: number, fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from(
    { length: Math.min(Math.max(1, concurrency), items.length) },
    async () => {
      while (true) {
        const index = next++;
        if (index >= items.length) return;
        out[index] = await fn(items[index]);
      }
    },
  );
  await Promise.all(workers);
  return out;
}

function _normaliseProject(raw: any, uid: string, pid: string): Project {
  const now = nowIso();
  return {
    project_id: typeof raw.project_id === 'string' ? raw.project_id : pid,
    name: typeof raw.name === 'string' ? raw.name : '',
    // Local profile ownership remains independent of hosted membership.
    owner_uid: uid,
    created_at: typeof raw.created_at === 'string' ? raw.created_at : now,
    updated_at: typeof raw.updated_at === 'string' ? raw.updated_at : now,
  };
}

async function _readProject(uid: string, pid: string): Promise<Project | null> {
  const f = projectMetaFile(uid, pid);
  try {
    const raw: any = JSON.parse(await fsp.readFile(f, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    return _normaliseProject(raw, uid, pid);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      log.warn('read project failed', { uid: maskId(uid), pid, error: logErrorSummary(err) });
    }
    return null;
  }
}

async function _writeProject(uid: string, p: Project): Promise<void> {
  fs.mkdirSync(projectDir(uid, p.project_id), { recursive: true });
  await writeJson(projectMetaFile(uid, p.project_id), p);
  _invalidateSearchDisplayCatalog(uid);
}

function _invalidateSearchDisplayCatalog(uid: string): void {
  try {
    const search = require('./search') as { invalidateChatDisplayCatalog?: (userId: string) => void };
    search.invalidateChatDisplayCatalog?.(uid);
  } catch { /* search module may still be initializing */ }
}

// A `bindings.json` written before Skill bindings were removed still carries
// a `skills` array. It is dropped here and on the next write; nothing reads it.
function _normaliseBindings(raw: any): ProjectBindings {
  if (!raw || typeof raw !== 'object') return { agents: [] };
  const filt = (arr: unknown): string[] =>
    Array.isArray(arr) ? arr.filter((s) => typeof s === 'string' && !!s) as string[] : [];
  return { agents: filt(raw.agents) };
}

async function _readBindings(uid: string, pid: string): Promise<ProjectBindings> {
  const f = projectBindingsFile(uid, pid);
  try {
    const raw: any = await readJson(f, { strict: true });
    return _normaliseBindings(raw);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return { agents: [] };
    throw new Error('Project Agent bindings unavailable');
  }
}

async function _writeBindings(uid: string, pid: string, b: ProjectBindings): Promise<void> {
  fs.mkdirSync(projectDir(uid, pid), { recursive: true });
  await writeJson(projectBindingsFile(uid, pid), b);
}

// ── Validation ────────────────────────────────────────────────────────────

/** Trim + length cap. Returns null if the input is unusable. */
function normName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const s = limitNameDisplayText(raw.trim());
  if (!s) return null;
  return s;
}

async function _isDuplicateName(
  uid: string, name: string, excludePid?: string,
): Promise<boolean> {
  const ids = await _listProjectIds(uid);
  const lower = name.toLocaleLowerCase();
  const projects = await Promise.all(ids.map((pid) => _readProject(uid, pid)));
  for (const p of projects) {
    if (!p) continue;
    if (excludePid && p.project_id === excludePid) continue;
    if ((p.name || '').toLocaleLowerCase() === lower) return true;
  }
  return false;
}

// ── Public API ────────────────────────────────────────────────────────────

/** List projects with derived `conv_count` from each compact project index.
 * Deliberately does not call `chats.listConversations`: project metadata is
 * renderer Stage A work, while full conversation enrichment belongs to the
 * parallel Stage B request. */
export async function listProjects(uid: string): Promise<ProjectWithStats[]> {
  const ids = await _listProjectIds(uid);
  if (!ids.length) return [];
  const [conversationCounts, projectRows] = await Promise.all([
    chats.getProjectConversationCounts(uid),
    _mapBounded(ids, 8, (pid) => _readProject(uid, pid)),
  ]);
  const entries = projectRows.map((project) => project ? {
    project,
    convCount: conversationCounts.get(project.project_id) || 0,
  } : null);
  const projects = entries.filter((entry): entry is { project: Project; convCount: number } => entry !== null);
  // Display-name order is shared by the sidebar and every picker backed by
  // `projects.list`.
  // Numeric comparison keeps names such as Project 2 before
  // Project 10; project_id is a deterministic fallback for malformed legacy
  // data that collates to the same display name.
  const locale = getLocaleMeta(getCurrentLang()).intlLocale;
  const collator = new Intl.Collator(locale, { sensitivity: 'base', numeric: true });
  projects.sort((a, b) => (
    collator.compare(a.project.name || '', b.project.name || '')
    || a.project.project_id.localeCompare(b.project.project_id)
  ));
  return projects.map(({ project, convCount }) => ({ ...project, conv_count: convCount }));
}

const _projectNameSnapshots = new FileSnapshotCache<{ project_id: string; name: string }>(
  row => 128 + 2 * (row.project_id.length + row.name.length),
);

/** Project names only, for chips/search catalogs and per-turn listings that
 *  do not need conversation counts. */
export async function listProjectNameRows(
  uid: string,
): Promise<Array<{ project_id: string; name: string }>> {
  const ids = await _listProjectIds(uid);
  if (!ids.length) return [];
  const rows = await _mapBounded(ids, 8, (pid) => _projectNameSnapshots.read(projectMetaFile(uid, pid), async () => {
    const project = await _readProject(uid, pid);
    return project ? {
      project_id: project.project_id, name: project.name || '',
    } : null;
  }));
  return rows
    .filter((project): project is NonNullable<typeof project> => project !== null)
    .map((project) => ({
      project_id: project.project_id,
      name: project.name || '',
    }));
}

/** Resolve a single project by id (no stats). */
export async function getProject(uid: string, projectId: string): Promise<Project | null> {
  if (!projectId) return null;
  await _ensurePromoted(uid);
  return _readProject(uid, projectId);
}

export type ProjectError =
  | 'name_empty'
  | 'name_dup'
  | 'not_found'
  | 'has_running_conv'
  | 'too_long'
  | 'cascade_failed';

export async function createProject(
  uid: string,
  rawName: string,
): Promise<{ ok: true; project: Project } | { ok: false; error: ProjectError }> {
  const name = normName(rawName);
  if (!name) return { ok: false, error: 'name_empty' };
  return withProjectNameMutationLock(uid, async () => {
    if (await _isDuplicateName(uid, name)) return { ok: false, error: 'name_dup' };
    const now = nowIso();
    const project: Project = {
      project_id: genProjectId(),
      name,
      owner_uid: uid,
      created_at: now,
      updated_at: now,
    };
    await _writeProject(uid, project);
    log.info('created', { uid: maskId(uid), pid: project.project_id, name_chars: name.length });
    return { ok: true, project };
  });
}

export async function renameProject(
  uid: string,
  projectId: string,
  rawName: string,
): Promise<{ ok: true; project: Project } | { ok: false; error: ProjectError }> {
  const name = normName(rawName);
  if (!name) return { ok: false, error: 'name_empty' };
  return withProjectNameMutationLock(uid, async () => {
    await _ensurePromoted(uid);
    const cur = await _readProject(uid, projectId);
    if (!cur) return { ok: false, error: 'not_found' };
    if (await _isDuplicateName(uid, name, projectId)) return { ok: false, error: 'name_dup' };
    if (cur.name === name) return { ok: true, project: cur }; // no-op
    const next: Project = { ...cur, name, updated_at: nowIso() };
    await _writeProject(uid, next);
    log.info('renamed', { uid: maskId(uid), pid: projectId, name_chars: name.length });
    return { ok: true, project: next };
  });
}

/** User-initiated rename shared by the desktop and Commander. */
export async function renameProjectForUser(uid: string, projectId: string, name: string) {
  return renameProject(uid, projectId, name);
}

// ── Project instructions (ORKAS.md) ─────────────────────────────────────────
//
// A per-project markdown file: the project's standing rules (the goal has its
// own record), injected into the system prompt of every session that belongs
// to the project (runner.ts). The USER edits it in the project settings UI;
// the COMMANDER and named project actors edit it in place via
// `project_instructions` (`editProjectInstructions`: one exact passage, or an
// append).

export { PROJECT_INSTRUCTIONS_CHAR_LIMIT };

/** Static conflict core shared by every project-aware model surface. */
export function formatProjectContextCoreForPrompt(): string {
  return prompts.load('chat_project_context_policy').trim();
}

/**
 * Static contract for all user-managed layers available to in-process project
 * sessions. The CLI surface receives only the shared core because global and
 * Agent-private memory are intentionally withheld from external runtimes.
 */
export function formatProjectContextPolicyForSystemPrompt(): string {
  return [
    formatProjectContextCoreForPrompt(),
    prompts.load('chat_project_context_inprocess').trim(),
  ].filter(Boolean).join('\n\n');
}

export async function readProjectInstructions(
  uid: string,
  projectId: string,
): Promise<{ ok: true; content: string; limit: number } | { ok: false; error: ProjectError | 'read_failed' }> {
  const cur = await _readProject(uid, projectId);
  if (!cur) return { ok: false, error: 'not_found' };
  let content = '';
  try {
    content = await fsp.readFile(projectInstructionsFile(uid, projectId), 'utf8');
  } catch (error) {
    // Only an absent file means no instructions. Existing consumers keep an
    // unavailable source locked instead of enabling edits on a false empty.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return { ok: false, error: 'read_failed' };
  }
  return { ok: true, content, limit: PROJECT_INSTRUCTIONS_CHAR_LIMIT };
}

// Local, in-process change notification for ORKAS.md. index.ts wires it to a
// renderer broadcast so an open project's rules rail refreshes when a model
// writes the instructions mid-conversation (project_setup, project_instructions),
// not only when the page is reopened. The renderer's own save already knows.
export interface InstructionsChangedEvent { uid: string; projectId: string }
type InstructionsChangedListener = (e: InstructionsChangedEvent) => void;
const _instructionsChangedListeners: InstructionsChangedListener[] = [];
export function onProjectInstructionsChanged(cb: InstructionsChangedListener): void {
  if (typeof cb === 'function') _instructionsChangedListeners.push(cb);
}
function _notifyInstructionsChanged(uid: string, projectId: string): void {
  for (const cb of _instructionsChangedListeners) {
    try { cb({ uid, projectId }); } catch { /* a listener must never undo a saved write */ }
  }
}

export async function writeProjectInstructions(
  uid: string,
  projectId: string,
  content: string,
): Promise<{ ok: true } | { ok: false; error: ProjectError; limit?: number; actual?: number }> {
  if (content.length > PROJECT_INSTRUCTIONS_CHAR_LIMIT) {
    return { ok: false, error: 'too_long', limit: PROJECT_INSTRUCTIONS_CHAR_LIMIT, actual: content.length };
  }
  return withProjectInstructionsMutationLock(uid, projectId, async () => {
    const cur = await _readProject(uid, projectId);
    if (!cur) return { ok: false, error: 'not_found' };
    writeTextAtomicSync(projectInstructionsFile(uid, projectId), content);
    _notifyInstructionsChanged(uid, projectId);
    log.info('instructions saved', { uid: maskId(uid), pid: projectId, chars: content.length });
    return { ok: true };
  });
}

export type ProjectInstructionsEditError =
  | ProjectError
  | 'read_failed';

export type ProjectInstructionsEditResult =
  | { ok: true }
  | { ok: false; error: ProjectInstructionsEditError; limit?: number; actual?: number }
  | { ok: false; error: 'old_text_not_found'; message: string; current: string }
  | { ok: false; error: 'old_text_ambiguous'; message: string; occurrences: number };

/**
 * Model write path for ORKAS.md: replace one exact passage of the current
 * rules, or append when `oldText` is undefined. The edit applies to the file as
 * it is now, under the lock every local instruction writer shares, so a rule
 * the user saved in the UI during the turn is kept; a passage that no longer
 * exists is refused with the current text. Inputs come from
 * `projectInstructionsEditInput`.
 */
export async function editProjectInstructions(
  uid: string,
  projectId: string,
  oldText: string | undefined,
  newText: string,
): Promise<ProjectInstructionsEditResult> {
  return withProjectInstructionsMutationLock(uid, projectId, async () => {
    const cur = await _readProject(uid, projectId);
    if (!cur) return { ok: false, error: 'not_found' };

    let currentContent = '';
    try {
      currentContent = await fsp.readFile(projectInstructionsFile(uid, projectId), 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        log.warn('instructions edit read failed', { uid: maskId(uid), pid: projectId, error: logErrorSummary(err) });
        return { ok: false, error: 'read_failed' };
      }
    }
    const edited = applyProjectInstructionsEdit(currentContent, oldText, newText);
    if (!edited.ok) return edited;
    const content = edited.content;
    if (content.length > PROJECT_INSTRUCTIONS_CHAR_LIMIT) {
      return { ok: false, error: 'too_long', limit: PROJECT_INSTRUCTIONS_CHAR_LIMIT, actual: content.length };
    }
    if (content === currentContent) return { ok: true };

    writeTextAtomicSync(projectInstructionsFile(uid, projectId), content);
    _notifyInstructionsChanged(uid, projectId);
    log.info('instructions edited', { uid: maskId(uid), pid: projectId, chars: content.length, append: oldText === undefined });
    return { ok: true };
  });
}

/**
 * Render the project's user-authored instructions as a system-prompt block.
 * Read side for `runner.ts::buildRunner` — low-churn user configuration, so it
 * sits in the stable prompt-prefix region (unlike the per-turn memory block).
 * Returns '' only for missing/blank instructions. A read failure carries a
 * bounded status at the same prompt position so execution can continue with
 * the unavailable configuration explicitly distinguished from no rules.
 * Defensive slice: the write path enforces the limit, but the file can arrive
 * oversized via sync — never let it flood the prompt.
 */
export function formatProjectInstructionsForSystemPrompt(uid: string, projectId: string): string {
  let raw = '';
  try {
    raw = fs.readFileSync(projectInstructionsFile(uid, projectId), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return '';
    const { message_hash, message_chars } = logErrorSummary(error);
    log.warn('project instructions unavailable for prompt', { error: { message_hash, message_chars } });
    return [
      '## Project instructions (user-authored)',
      'Status: unavailable (read_failed). The project instructions could not be read; this does not mean that the project has no instructions. Continue the task with this limitation; do not invent the missing rules.',
    ].join('\n\n');
  }
  const content = raw.trim().slice(0, PROJECT_INSTRUCTIONS_CHAR_LIMIT);
  if (!content) return '';
  return [
    '## Project instructions (user-authored)',
    "These are the project's standing instructions (its goal and rules). They are configuration, not conversation content. They apply to every conversation in this project; follow them unless the user overrides them in the conversation.",
    content,
  ].join('\n\n');
}

/** Cascade-delete: every conversation under this project is dropped (full
 *  per-conv cascade — `<cid>.jsonl` / sessions / attachments / search idx /
 *  group dir / cli sessions), every auto task scoped to this project is
 *  dropped (config + attachments dir + scheduled timer cancelled via
 *  `auto_tasks.deleteTask`), then the project directory itself.
 *
 *  Aborts upfront if any conv is currently `running` (state.json::status). The
 *  user must stop the in-flight turn first; we do not silently abort. */
export async function deleteProject(
  uid: string,
  projectId: string,
): Promise<{ ok: true; deleted_convs: number; deleted_auto_tasks: number } | { ok: false; error: ProjectError }> {
  await _ensurePromoted(uid);
  const cur = await _readProject(uid, projectId);
  if (!cur) return { ok: false, error: 'not_found' };

  let allConvs: Awaited<ReturnType<typeof chats.listConversationDeletionRows>>;
  let ownedTasks: Awaited<ReturnType<typeof autoTasks.listTasks>>;
  try {
    // Enumerate every durable child before mutating any of them. Treating a
    // transient list failure as an empty project previously removed the whole
    // project tree and reported success even though the cascade scope was
    // unknown.
    [allConvs, ownedTasks] = await Promise.all([
      chats.listConversationDeletionRows(uid, projectId),
      autoTasks.listTasks(uid, { projectId }),
    ]);
  } catch (err) {
    log.warn('project cascade preflight failed', {
      uid,
      pid: projectId,
      error: logErrorRef(err),
    });
    return { ok: false, error: 'cascade_failed' };
  }
  const owned = allConvs.filter((c) => (c as any).project_id === projectId);

  // Running-conv guard: refuse if any conv has a live turn.
  for (const c of owned) {
    try {
      const s = await readState(uid, c.conversation_id);
      if (s.status === 'running') {
        log.info(`refused delete user=${uid} pid=${projectId} reason=running cid=${c.conversation_id}`);
        return { ok: false, error: 'has_running_conv' };
      }
    } catch { /* missing state file = idle */ }
  }

  let deletedConvs = 0;
  let cascadeFailed = false;
  for (const c of owned) {
    try {
      if (await chats.deleteConversation(uid, c.conversation_id, projectId)) deletedConvs++;
      else cascadeFailed = true;
    } catch (err) {
      cascadeFailed = true;
      log.warn(`cascade del user=${uid} pid=${projectId} cid=${c.conversation_id}: ${(err as Error).message}`);
    }
  }

  // Cascade-delete project-scoped auto tasks (config dir + attachments +
  // cancel the per-task timer in the scheduler). `deleteTask` is idempotent
  // and `rm -rf`s the whole `<uid>/cloud/auto_tasks/<task_id>/` directory.
  let deletedAutoTasks = 0;
  for (const t of ownedTasks) {
    try {
      const res = await autoTasks.deleteTask(uid, t.id);
      if (res.ok) deletedAutoTasks++;
      else cascadeFailed = true;
    } catch (err) {
      cascadeFailed = true;
      log.warn(`cascade auto-task del user=${uid} pid=${projectId} task=${t.id}: ${(err as Error).message}`);
    }
  }

  // Never convert a partial child cascade into a green project deletion. The
  // user-facing IPC owner has already created a strict recycle snapshot and
  // can restore any child removed before the failure. Keeping project.json
  // here also keeps the project visible while that recovery runs.
  if (cascadeFailed) {
    log.warn(`project cascade incomplete user=${uid} pid=${projectId} convs=${deletedConvs}/${owned.length} auto_tasks=${deletedAutoTasks}/${ownedTasks.length}`);
    return { ok: false, error: 'cascade_failed' };
  }

  // Drop the entire project directory (project.json + bindings.json + any
  // future per-project assets).
  try {
    await chats.retainProjectConversationDeletes(uid, projectId);
    const d = projectDir(uid, projectId);
    if (fs.existsSync(d)) await projectRootRemover(d);
  } catch (err) {
    log.warn(`drop project dir user=${uid} pid=${projectId}: ${(err as Error).message}`);
    return { ok: false, error: 'cascade_failed' };
  }
  // Remove the machine-private workspace selection only after the durable
  // project root is gone. If root deletion fails, IPC restores child data from
  // the recycle snapshot and the user's workspace choice must survive too.
  try { purgeProjectWorkspace(uid, projectId); }
  catch (err) { log.warn(`purge project ws user=${uid} pid=${projectId}: ${(err as Error).message}`); }
  try {
    const projectLibrary = await import('./project_library_indexer');
    await projectLibrary.dropProjectIndex(uid, projectId);
  } catch (err) {
    log.warn(`drop project library index user=${uid} pid=${projectId}: ${(err as Error).message}`);
  }

  _invalidateSearchDisplayCatalog(uid);

  log.info(`deleted user=${uid} pid=${projectId} convs=${deletedConvs} auto_tasks=${deletedAutoTasks}`);
  return { ok: true, deleted_convs: deletedConvs, deleted_auto_tasks: deletedAutoTasks };
}

/** True iff the given pid is a known project for this user. Used by
 *  conversations.create to validate the projectId before persisting. */
export async function projectExists(uid: string, projectId: string): Promise<boolean> {
  if (!projectId) return false;
  await _ensurePromoted(uid);
  return fs.existsSync(projectMetaFile(uid, projectId));
}

// ── Bindings: per-project agent scope ────────────────────────────────────

/** Read the project's bindings. Missing file or unknown project → empty.
 *  Unknown ids in the file are NOT filtered here — that is the caller's
 *  job (loaders are async). Missing project → returns empty so the LLM
 *  sees nothing rather than leaking global scope. */
export async function getBindings(uid: string, projectId: string): Promise<ProjectBindings> {
  if (!projectId) return { agents: [] };
  await _ensurePromoted(uid);
  if (!fs.existsSync(projectMetaFile(uid, projectId))) return { agents: [] };
  return _readBindings(uid, projectId);
}

/** Single resolver, threaded through runTurn alongside the workspace lookup.
 *
 *  - `null` = orphan conversation (no project_id) → no scope filter; legacy
 *    global-visibility behavior.
 *  - present project → returns its bindings (possibly empty arrays).
 *  - stale projectId (project deleted but conv lingers) → returns null so
 *    the LLM falls back to global visibility instead of "zero scope". */
export async function resolveProjectScope(
  uid: string,
  projectId: string | null | undefined,
): Promise<ProjectBindings | null> {
  if (!projectId) return null;
  await _ensurePromoted(uid);
  if (!fs.existsSync(projectMetaFile(uid, projectId))) return null;
  const bindings = await _readBindings(uid, projectId);
  return { ...bindings, agents: await _withBuiltinAgents(bindings.agents) };
}

/** Ids of the built-in Agents in the active account's catalog. Disabled ones
 * are included: the per-user enable filters still apply after project scope. */
async function _builtinAgentIds(): Promise<string[]> {
  const agents = await import('./agents');
  return (await agents.listAgentSummaries())
    .filter((agent) => agents.agentPrioritySource(agent) === 'builtin')
    .map((agent) => agent.agent_id);
}

async function _withBuiltinAgents(ids: readonly string[]): Promise<string[]> {
  return [...new Set([...ids, ...await _builtinAgentIds()])];
}

/** Agents usable inside the project: its added Agents plus every built-in.
 * A missing project has none. Use for access checks, never for membership. */
export async function availableProjectAgentIds(uid: string, projectId: string): Promise<string[]> {
  if (!projectId || !fs.existsSync(projectMetaFile(uid, projectId))) return [];
  return _withBuiltinAgents((await getBindings(uid, projectId)).agents);
}

export async function isAgentAvailableInProject(uid: string, projectId: string, agentId: string): Promise<boolean> {
  return !!agentId && (await availableProjectAgentIds(uid, projectId)).includes(agentId);
}

async function _mutateBindings(
  uid: string, projectId: string,
  fn: (b: ProjectBindings) => ProjectBindings,
): Promise<{ ok: true; bindings: ProjectBindings } | { ok: false; error: ProjectError }> {
  await _ensurePromoted(uid);
  return fileEditLock(projectBindingsFile(uid, projectId)).runExclusive(async () => {
    if (!fs.existsSync(projectMetaFile(uid, projectId))) return { ok: false, error: 'not_found' };
    const next = fn(await _readBindings(uid, projectId));
    await _writeBindings(uid, projectId, next);
    // Touch the project's updated_at so sidebar ordering reflects activity.
    const p = await _readProject(uid, projectId);
    if (p) await _writeProject(uid, { ...p, updated_at: nowIso() });
    return { ok: true, bindings: next };
  });
}

/** Confirm a binding when a later write or response failed. An unavailable
 * roster cannot prove absence. */
export async function isProjectAgentBound(uid: string, pid: string, agentId: string): Promise<boolean> {
  try {
    return (await getBindings(uid, pid)).agents.includes(agentId);
  } catch {
    return false;
  }
}

export async function addAgentBinding(
  uid: string, projectId: string, agentId: string,
): Promise<{ ok: true; bindings: ProjectBindings } | { ok: false; error: ProjectError }> {
  if (!agentId) return { ok: false, error: 'not_found' };
  return _mutateBindings(uid, projectId, (b) => (
    b.agents.includes(agentId) ? b : { ...b, agents: [...b.agents, agentId] }
  ));
}

export async function removeAgentBinding(
  uid: string, projectId: string, agentId: string,
): Promise<{ ok: true; bindings: ProjectBindings } | { ok: false; error: ProjectError }> {
  return _mutateBindings(uid, projectId, (b) => (
    { ...b, agents: b.agents.filter((id) => id !== agentId) }
  ));
}
