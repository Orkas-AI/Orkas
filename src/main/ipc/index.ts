import { invokeHandlers as regionQuestionHandlers } from './region_questions';
import { captureAppTaskEvent } from '../util/app-task-events';
import { isRetiredVideoModel } from '../features/video_models';
import * as builtinApps from '../features/builtin_apps';
/**
 * IPC wiring — replaces `bridge/routes.py` for the Electron era.
 *
 * Two channel families:
 *   - `orkas.invoke` (request/response): renderer → main with a logical
 *     channel name + payload; main returns `{ ok, ...result }` or
 *     `{ ok: false, error }`.
 *   - `orkas.streamStart` (server-push events): renderer registers a
 *     unique `requestId`, main pushes each event via `webContents.send`
 *     on channel `stream:<requestId>`, terminated by `{ type: 'done' }`.
 *     `orkas.streamCancel` aborts an in-flight stream.
 *
 * Handler tables below are the full router — add a new logical channel by
 * dropping it into `invokeHandlers` or `streamHandlers`.
 */

import { FILE_EDIT_CONFLICT, readEditableText, readTextPreview } from '../util/text-preview';
import { fileSnapshotSignature } from '../util/file-snapshot';
import { app, ipcMain, dialog, BrowserWindow, type WebContents } from 'electron';

import * as users from '../features/users';
import * as chats from '../features/chats';
import { ConversationHistoryClosedError } from '../features/conversation-history-client';
import * as taskCleanup from '../features/task_cleanup';
import * as projects from '../features/projects';
import * as projectFiles from '../features/project_files';
import * as projectTasks from '../features/project_tasks';
import { parseTaskEditorBase, TaskEditorConflict } from '../features/project_task_record';
import { parseTodoAttachmentEdit, validateTodoAttachmentDraftId } from '../features/todo_attachment_edit';
import * as projectDriver from '../features/project_driver';
import * as projectDriverRunner from '../features/project_driver_runner';
import * as projectLibraryIndexer from '../features/project_library_indexer';
import { LibraryIndexClosingError } from '../features/library_corpus';
import * as groupChat from '../features/group_chat';
import { readState } from '../features/group_chat/state';
import type { GroupEvent } from '../features/group_chat/bus';
import { projectProviderErrorDetail } from '../features/group_chat/provider_error_display';
import * as agents from '../features/agents';
import * as autoTasks from '../features/auto_tasks';
import { isAgentEnabled } from '../features/component_enabled';
import * as skills from '../features/skills';
import * as marketplace from '../features/marketplace';
import * as marketplaceBiz from '../features/marketplace_biz';
import * as marketplaceCache from '../features/marketplace_cache';
import * as marketplaceReconcile from '../features/marketplace_reconcile';
import * as cacheClearable from '../features/cache_clearable';
import * as contexts from '../features/contexts';
import * as libraryTransfer from '../features/library_transfer';
import * as kbVector from '../features/kb_vector';
import * as kbIndexer from '../features/kb_indexer';
import * as chatAttachments from '../features/chat_attachments';
import * as chatArtifacts from '../features/chat_artifacts';
import * as conversationOutputs from '../features/conversation_outputs';
import * as savedApps from '../features/saved_apps';
import * as previewWindows from '../features/preview_windows';
import { webAppInvokeHandlers, webAppCall } from './web_apps';
import * as recycleBin from '../features/recycle_bin';
import * as search from '../features/search';
import * as auth from '../features/auth';
import * as imageAuth from '../features/image_auth';
import * as searchAuth from '../features/search_auth';
import * as videoAuth from '../features/video_auth';
import * as videoCanvas from '../features/video_canvas';
import { createVideoCanvasChannels } from '../features/video_canvas_channels';
import * as ttsAuth from '../features/tts_auth';
import * as voiceInput from '../features/voice_input';
import * as permissions from '../features/permissions';
import { getDesktopWindowController } from '../features/desktop_windows';
import { getLoginStartup } from '../features/login_startup';
import * as notificationPermissions from '../features/notification_permissions';
import * as appConfig from '../features/config';
import * as taskUnreadTray from '../features/task_unread_tray';
import * as avatars from '../features/avatars';
import * as commanderProfile from '../features/commander_profile';
import * as commanderRuntimeStats from '../features/commander_runtime_stats';
import { getQuickStartConfigState } from '../features/client_config';
import { getRendererTables, isLang, t } from '../i18n';
import { isPathAllowed } from '../util/path-sandbox';
import {
  officePreviewKindForExt as sharedOfficePreviewKindForExt,
} from '../util/office-preview';
import { officeFileToPreviewHtml } from '../features/office/office_preview_layout';
import * as userWorkspace from '../features/user_workspace';
import { invokeHandlers as localAgentsHandlers } from './local_agents';
import { invokeHandlers as qualityHandlers } from './quality';
import {
  invokeHandlers as connectorsHandlers,
  removeApiKeyConnectorsForCredentialChange,
} from './connectors';
import { invokeHandlers as webAssistHandlers } from './web_assist';
import { bindWebAssistConversation } from '../features/web_assist';
import { invokeHandlers as memoryHandlers } from './memory';
import { safeId, writeExistingTextSync, writeJson } from '../storage';
import { publishApp } from '../features/web_apps/commercial-entry';
import { createLogger, logFromRenderer } from '../logger';
import {
  cancelConfirmation as cancelDeleteConfirmation,
  markConfirmationVisible as markDeleteConfirmationVisible,
  resolveConfirmation as resolveDeleteConfirmation,
} from '../model/core-agent/delete-file-confirm';
import * as path from 'node:path';
import * as fs from 'node:fs';
import { shell } from 'electron';
import { DEFAULT_USER_WORKSPACE, WS_ROOT, chatAttachmentDraftDir, projectFilesDir } from '../paths';
import {
  chatAttachmentDirForConversation,
  chatAttachmentRelPath,
  findAutoTaskLocation,
  globalAutoTaskLocation,
} from '../util/project-layout';
import { logErrorRef, logErrorSummary, logPathRef, maskId } from '../util/log-redact';
import { chatMediaLocalPathFromUrl } from '../util/chat-media-url';
import { captureDeliveredTaskIntervention } from '../util/task-intervention-events';
import { macosTccSensitivePath } from '../util/macos-tcc';
import { normalizeAppError, fileFailureKind } from '../util/app-error';
import {
  isTrustedIpcSender,
  parseInvokeEnvelope,
  parseStreamEnvelope,
  parseStreamRequestId,
} from './security';

const log = createLogger('ipc');

const IPC_RESULT_FAILURE_DEDUPE_MS = 60_000;
const IPC_RESULT_FAILURE_MAX_KEYS = 512;
const ipcResultFailureState = new Map<string, { at: number; suppressed: number }>();

const attachmentAddChannels = new Set([
  'conversations.attachments.upload', 'conversations.attachments.import',
  'conversations.attachments.pickAndUpload', 'orkas.importLocalFiles',
]);
const attachmentFailureCodes = new Set([
  'invalid_attachment', 'file_too_large', 'too_many_attachments',
  'source_unavailable', 'not_file', 'read_failed', 'write_failed', 'copy_failed',
  'E_NOT_LOGGED_IN', 'E_IPC_SENDER', 'E_IPC_REQUEST', 'E_STORAGE_FULL', 'mixed',
]);

function attachmentFailureDiagnostic(result: Record<string, unknown>): { code: string; failure_kind: string } {
  const rawCode = result.error_code ?? result.code;
  return {
    code: typeof rawCode === 'string' && attachmentFailureCodes.has(rawCode) ? rawCode : 'attachment_failed',
    failure_kind: result.failure_kind === 'mixed' ? 'mixed' : fileFailureKind(result),
  };
}

/** Batch envelopes are successful even when individual selected files fail.
 * Keep one content-free summary, using the existing bounded failure logger. */
function logAttachmentBatchFailures(channel: string, failures: Record<string, unknown>[]): void {
  if (!failures.length) return;
  const codes = new Set<string>();
  const kinds = new Set<string>();
  for (const failure of failures.slice(0, 200)) {
    const diagnostic = attachmentFailureDiagnostic(failure);
    codes.add(diagnostic.code);
    kinds.add(diagnostic.failure_kind);
  }
  logInvokeResultFailure(channel, {
    code: failures.length > 200 || codes.size !== 1 ? 'mixed' : codes.values().next().value,
    failure_kind: failures.length > 200 || kinds.size !== 1 ? 'mixed' : kinds.values().next().value,
    failed_count: failures.length,
  });
}

/**
 * Handler-level business failures resolve as `{ ok:false }`, so they never
 * reach the invoke catch below. Persist one bounded diagnostic per
 * channel/code window without turning expected validation retries into a log
 * storm. Renderer owners still decide whether the operation also merits a
 * product result/error event.
 */
function logInvokeResultFailure(channel: string, result: Record<string, unknown>): void {
  const attachment = attachmentAddChannels.has(channel) ? attachmentFailureDiagnostic(result) : null;
  const rawCode = result.code;
  const code = attachment ? attachment.code : typeof rawCode === 'string' || typeof rawCode === 'number'
    ? String(rawCode).slice(0, 80)
    : 'operation_rejected';
  const key = `${channel}|${code}${attachment ? `|${attachment.failure_kind}` : ''}`;
  const now = Date.now();
  const previous = ipcResultFailureState.get(key);
  if (previous && now - previous.at < IPC_RESULT_FAILURE_DEDUPE_MS) {
    previous.suppressed += 1;
    return;
  }
  const suppressed = previous?.suppressed || 0;
  ipcResultFailureState.set(key, { at: now, suppressed: 0 });
  if (ipcResultFailureState.size > IPC_RESULT_FAILURE_MAX_KEYS) {
    ipcResultFailureState.delete(ipcResultFailureState.keys().next().value!);
  }
  log.warn('invoke returned failure', {
    channel,
    code,
    ...(attachment ? {
      failure_kind: attachment.failure_kind,
      ...(Number.isInteger(result.failed_count) ? { failed_count: result.failed_count } : {}),
    } : channel === 'contexts.attachToDraft' || channel === 'projects.files.attachToDraft'
      ? { failure_stage: result.failure_stage, failure_kind: result.failure_kind }
      : { error: logErrorSummary(typeof result.error === 'string' ? result.error : 'operation rejected') }),
    ...(suppressed > 0 ? { suppressed_count: suppressed } : {}),
  });
}

async function canvasReview(uid: string, cid: string, dir: unknown, video: string, revision: string, patch?: string, version?: string) {
  if (!safeId(cid) || typeof video !== 'string' || typeof revision !== 'string') return { ok: false, code: 'invalid' };
  const { accessCanvasBoard } = await import('../features/video_canvas_review');
  return accessCanvasBoard(uid, cid, dir, video, revision, () => users.getActiveUserId() === uid
    && (patch === undefined || groupChat.busIsQuiescent(uid, cid)), patch, version);
}

const videoCanvasChannels = createVideoCanvasChannels({
  isBusy: (uid, cid) => !groupChat.busIsQuiescent(uid, cid),
});

async function conversationNavigationRows(uid: string, rows: chats.Conversation[]): Promise<chats.Conversation[]> {
  try {
    const { conversationTaskLinks } = await import('../features/chat_task_references');
    const links = await conversationTaskLinks(uid, rows);
    return rows.map(row => ({ ...row, task_links: links.get(row.conversation_id) || [] }));
  } catch {
    // Secondary navigation must never hide conversations or mutate their metadata.
    log.warn('conversation task links unavailable');
    return rows;
  }
}

async function conversationNavigationPage<T extends { conversations: chats.Conversation[] }>(uid: string, page: T): Promise<T> {
  return { ...page, conversations: await conversationNavigationRows(uid, page.conversations) };
}

function conversationProjectHint(args: Record<string, any>): string | null | undefined {
  if (!Object.prototype.hasOwnProperty.call(args, 'project_id')) return undefined;
  const raw = args.project_id;
  if (raw === '') return null;
  if (!safeId(raw)) throw new Error('invalid project id');
  return raw;
}

// To-dos may be account-global. An omitted/null/empty project id selects that
// scope; a non-empty value must still pass the normal project-id boundary.
function todoProjectScope(projectId: unknown): string {
  if (projectId === undefined || projectId === null || projectId === '') return '';
  if (!safeId(projectId)) throw new Error('invalid projectId');
  return projectId as string;
}

function requireMarketplaceId(id: unknown): string {
  if (!safeId(id)) throw new Error('invalid marketplace id');
  return id as string;
}

interface IpcContext {
  userId: string;
  user: { user_id: string; created_at: string };
  sender: WebContents;
}

type InvokeHandler = (payload: any, ctx: IpcContext) => Promise<any>;
type StreamHandler = (
  payload: any,
  ctx: IpcContext,
  signal: AbortSignal,
) => AsyncGenerator<any, void, unknown>;

function _activeUserIdForPicker(): string {
  try { return users.getActiveUserId(); } catch { return ''; }
}

function _usableDialogDefaultPath(candidate: string | undefined): string | undefined {
  if (!candidate || !path.isAbsolute(candidate)) return undefined;
  const abs = path.resolve(candidate);
  if (macosTccSensitivePath(abs, { recursive: true })) return undefined;
  try { return fs.statSync(abs).isDirectory() ? abs : undefined; }
  catch { return undefined; }
}

function _safeDialogDefaultPath(preferred?: string): string | undefined {
  const uid = _activeUserIdForPicker();
  const candidates: Array<string | undefined> = [preferred];
  if (uid) {
    try { candidates.push(userWorkspace.getWorkspacePath(uid)); } catch { /* ignore */ }
  }
  candidates.push(DEFAULT_USER_WORKSPACE, WS_ROOT);
  for (const candidate of candidates) {
    const usable = _usableDialogDefaultPath(candidate);
    if (usable) return usable;
  }
  return undefined;
}

const CHAT_PICK_EXTENSIONS = [...chatAttachments.ALLOWED_EXTENSIONS]
  .map((ext) => ext.replace(/^\./, ''))
  .sort();
const CONTEXT_PICK_EXTENSIONS = [
  'md', 'markdown', 'txt', 'csv', 'tsv', 'jsonl', 'ndjson', 'rst', 'tex', 'srt', 'vtt', 'json', 'yaml', 'yml', 'log',
  'html', 'htm', 'xml', 'toml', 'ini', 'conf',
  'py', 'pyi', 'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs',
  'sh', 'bash', 'zsh', 'ps1', 'cmd', 'bat', 'rb', 'go', 'rs', 'java', 'kt',
  'c', 'cpp', 'cc', 'h', 'hpp', 'css', 'scss', 'less',
  'sql', 'graphql', 'gql',
  'pdf', 'docx', 'docm', 'xlsx', 'xlsm', 'xls', 'pptx', 'pptm',
  'png', 'jpg', 'jpeg', 'webp', 'gif',
];
const PROJECT_PICK_EXTENSIONS = [
  ...CONTEXT_PICK_EXTENSIONS,
  'mp4', 'webm', 'mov', 'm4v', 'ogv',
];

async function _pickLocalFiles(
  title: string,
  extensions: string[],
  multiSelections = true,
  seedWorkspaceOnFirstOpen = false,
): Promise<string[]> {
  const parent = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
  const ext = Array.from(new Set(extensions.map((x) => String(x || '').replace(/^\./, '').toLowerCase()).filter(Boolean)));
  const opts: Electron.OpenDialogOptions = {
    title,
    properties: multiSelections ? ['openFile', 'multiSelections'] : ['openFile'],
    filters: ext.length ? [{ name: 'Supported files', extensions: ext }] : undefined,
  };
  let preferred: string | undefined;
  if (seedWorkspaceOnFirstOpen) {
    const uid = _activeUserIdForPicker();
    preferred = uid ? userWorkspace.consumePickerFirstOpenDefault(uid) : undefined;
  }
  opts.defaultPath = _safeDialogDefaultPath(preferred);
  const res = parent
    ? await dialog.showOpenDialog(parent, opts)
    : await dialog.showOpenDialog(opts);
  if (res.canceled || !res.filePaths?.length) return [];
  return res.filePaths;
}

function _targetInDir(targetDir: unknown, baseName: string): string {
  const dir = typeof targetDir === 'string' ? targetDir.trim().replace(/^\/+|\/+$/g, '') : '';
  return dir ? `${dir}/${baseName}` : baseName;
}

interface LocalFileImportEntry {
  path: string;
  name: string;
  size?: number;
  /** Position in the renderer's File list. Echoed back for the conversation
   * scope so the composer can match a result to the chip it painted without
   * ever seeing the path. */
  index?: number;
}

async function _importLocalFileEntries(payload: any, ctx: IpcContext): Promise<{ files: any[] }> {
  const scope = payload?.scope;
  const entries = Array.isArray(payload?.entries)
    ? payload.entries.slice(0, 200).filter((entry: unknown): entry is LocalFileImportEntry => {
      if (!entry || typeof entry !== 'object') return false;
      const item = entry as Partial<LocalFileImportEntry>;
      return typeof item.path === 'string'
        && path.isAbsolute(item.path)
        && typeof item.name === 'string'
        && !!item.name.trim();
    })
    : [];
  if (!entries.length) return { files: [] };

  const results = [];
  if (scope === 'conversation') {
    // Composer drop / paste of genuine OS files. Preload resolved the paths
    // from user-selected File objects, so this mirrors the native picker:
    // main copies from the path and enforces the same per-kind caps, UTF-8
    // check, pending-count cap and hash dedupe as the byte upload.
    const cid = payload?.cid;
    if (!safeId(cid)) throw new Error('invalid cid');
    for (const entry of entries) {
      const name = path.basename(entry.name);
      const index = Number.isInteger(entry.index) && (entry.index as number) >= 0
        ? { index: entry.index }
        : {};
      try {
        const result = await chatAttachments.importAttachmentFromPath(ctx.userId, cid, entry.path, name, payload.displacedNames);
        results.push({ ...index, name, ...result });
      } catch (err) {
        results.push({ ...index, name, ok: false, error: (err as Error)?.message || String(err), failure_kind: fileFailureKind(err) });
      }
    }
    logAttachmentBatchFailures('orkas.importLocalFiles', results.filter(result => result.ok === false));
    return { files: results };
  }
  if (scope === 'video_canvas') {
    const cid = payload?.cid;
    if (!safeId(cid)) throw new Error('invalid cid');
    const imported = await videoCanvas.importVideoCanvasFiles({
      uid: ctx.userId,
      cid,
      dir: payload?.targetDir,
      busy: !groupChat.busIsQuiescent(ctx.userId, cid),
      entries,
    });
    if (imported.ok === false) {
      return { files: entries.map((entry: LocalFileImportEntry) => ({ name: path.basename(entry.name), ok: false, reason: imported.code })) };
    }
    return { files: imported.files };
  }
  if (scope === 'contexts') {
    for (const entry of entries) {
      const name = path.basename(entry.name);
      const target = _targetInDir(payload?.targetDir, name);
      const ext = path.extname(name).toLowerCase();
      if (contexts.hasHiddenContextPathSegment(target)) {
        results.push({ ok: false, name, target, bytes: entry.size || 0, ext, reason: 'hidden' });
        continue;
      }
      if (!contexts.isSupportedContextFileName(target)) {
        results.push({ ok: false, name, target, bytes: entry.size || 0, ext, reason: 'ext' });
        continue;
      }
      const result = await contexts.importContextFileFromPath(target, entry.path);
      results.push({ name, target, bytes: entry.size || 0, ext, ...result });
    }
    return { files: results };
  }

  if (scope === 'project') {
    const projectId = payload?.projectId;
    if (!safeId(projectId) || !await projects.projectExists(ctx.userId, projectId)) {
      throw new Error('invalid projectId');
    }
    for (const entry of entries) {
      const name = path.basename(entry.name);
      const targetName = _targetInDir(payload?.targetDir, name);
      const result = await projectFiles.importProjectFileFromPath(
        ctx.userId,
        projectId,
        targetName,
        entry.path,
      );
      results.push({ name, targetName, ...result });
    }
    return { files: results };
  }
  throw new Error('invalid import scope');
}

// Resolve the workspace scope hint a renderer payload carries. cid is
// authoritative (conv.project_id is the truth, so a cid uniquely picks a
// project); projectId is the fallback for commander-tab clicks where no cid
// exists yet. Returns `undefined` for default scope.
async function _resolveWorkspaceScope(
  userId: string,
  payload: any,
): Promise<string | undefined> {
  if (payload && typeof payload.cid === 'string' && payload.cid && safeId(payload.cid)) {
    return await userWorkspace.resolveProjectIdForCid(userId, payload.cid);
  }
  if (payload && typeof payload.projectId === 'string' && payload.projectId && safeId(payload.projectId)) {
    return payload.projectId;
  }
  return undefined;
}

// Resolve the cid-scoped attachment dir from a renderer payload, when present.
// The file-tools' allowed-paths scope is "active workspace ∪ this cid's
// attachment dir" (CLAUDE.md §5); file reads and previews honour the same
// union so a user can preview an attachment they uploaded, not just files
// the LLM wrote into the workspace.
function _attachmentScopeForPayload(userId: string, payload: any): string | null {
  if (!payload || typeof payload.cid !== 'string' || !payload.cid) return null;
  if (!safeId(payload.cid)) return null;
  if (chatAttachments.isDraftAttachmentCid(payload.cid)) {
    return path.resolve(chatAttachmentDraftDir(userId, payload.cid));
  }
  return path.resolve(chatAttachmentDirForConversation(userId, payload.cid));
}

// Project-file scope for sandbox checks. Takes the already-resolved projectId
// (computed by `_resolveWorkspaceScope`, which is cid-authoritative) rather
// than reading payload.projectId directly — this enforces that a caller
// passing `{cid, projectId}` where conv-cid.project_id !== projectId cannot
// reach a foreign project's files (the cid wins, the claimed projectId
// silently drops). When no cid is in payload, `_resolveWorkspaceScope`
// already falls back to payload.projectId, so the commander-tab path
// (project chip click before any conversation exists) continues to work.
function _projectFileScopeForUser(userId: string, projectId: string | undefined): string | null {
  if (!projectId || !safeId(projectId)) return null;
  return path.resolve(projectFilesDir(userId, projectId));
}

/** Build the allowed-roots list for the file-class IPC sandbox: workspace ∪
 *  current cid's attachment dir ∪ payload's project-file dir. The actual
 *  containment check happens via `util/path-sandbox.isPathAllowed`, which
 *  realpath-resolves both candidate and roots so a symlink planted inside
 *  any allowed root cannot exfiltrate to a path outside.
 *
 *  Centralised for `workspace.statPath`
 *  / `produced.readText` / `produced.writeText` so the scope union stays in
 *  sync. Previously each handler did its own `path.resolve(target).startsWith(
 *  scope + path.sep)` triplet — lexical only, which let a symlink target
 *  outside the scope quietly slip through under a `<uid>` workspace path
 *  that itself contained one (the realistic attack: LLM-assisted skill
 *  drops a symlink into an attachment dir; user later writes to the
 *  apparent path through `produced.writeText` and the bytes land at
 *  attacker-chosen target). */
async function _ipcFileSandboxAllowedRoots(userId: string, payload: any): Promise<string[]> {
  const projectId = await _resolveWorkspaceScope(userId, payload);
  const cid = payload?.cid;
  const roots: string[] = [userWorkspace.getWorkspacePath(userId, projectId, safeId(cid) ? cid : undefined, true)];
  // The task's device-confirmed CLI directory is its active workspace too.
  // Use the same owner as reference resolution; a link, payload cwd, or an
  // unconfirmed directory synced from another device cannot authorize a root.
  if (typeof cid === 'string' && safeId(cid) && !chatAttachments.isDraftAttachmentCid(cid)) {
    const state = await readState(userId, cid, projectId).catch(() => null);
    const codingDir = state?.coding_project_dir;
    if (codingDir && path.isAbsolute(codingDir) && !roots.includes(codingDir)) roots.push(codingDir);
  }
  const att = _attachmentScopeForPayload(userId, payload);
  if (att) roots.push(att);
  const pf = _projectFileScopeForUser(userId, projectId);
  if (pf) roots.push(pf);
  return roots;
}

/** Test-only export — see `test/main/ipc/{produced-readText,workspace-reveal}.test.ts`. */
export const _ipcFileSandboxAllowedRootsForTest = _ipcFileSandboxAllowedRoots;

async function _conversationRecordedFilePaths(userId: string, cid: unknown): Promise<Set<string>> {
  if (typeof cid !== 'string' || !safeId(cid)) return new Set();
  try {
    const produced = await chats.listProducedPaths(userId, cid, 2000);
    return new Set(produced.filter(Boolean).map(file => path.resolve(file)));
  } catch { /* best-effort allow-list */ }
  return new Set();
}

async function _isAllowedFileActionPath(userId: string, payload: any, absPath: string): Promise<boolean> {
  if (isPathAllowed(absPath, await _ipcFileSandboxAllowedRoots(userId, payload))) return true;
  const cid = payload?.cid;
  return (await _conversationRecordedFilePaths(userId, cid)).has(path.resolve(absPath));
}

function _workspaceDeleteSnapshot(absPath: string) {
  try {
    const entry = fs.lstatSync(absPath);
    const stat = entry.isSymbolicLink() ? fs.statSync(absPath) : entry;
    if (!stat.isFile() && !stat.isDirectory()) return { ok: false, error: 'not_supported' } as const;
    const kind = stat.isDirectory() ? 'dir' : 'file';
    return { ok: true, kind, deleteRevision: `${kind}:${fileSnapshotSignature(entry)}` } as const;
  } catch {
    return { ok: false, error: 'not_found' } as const;
  }
}

async function _savedAppRecoverySource(userId:string,payload:any):Promise<{rootDir:string}> {
  if(typeof payload?.path!=='string'||!payload.path)throw new Error('missing path');
  const target=path.resolve(payload.path);
  if(!await _isAllowedFileActionPath(userId,payload,target))throw new Error('path is outside the user workspace');
  const inspected=await savedApps.inspectBundleFromPath(target,{fenceRoots:await _ipcFileSandboxAllowedRoots(userId,payload)});
  if(!inspected.ok||!inspected.canSave)throw Object.assign(new Error('app_edit_target_missing'),{code:'app_edit_target_missing'});
  return {rootDir:inspected.rootDir};
}

function _savedAppManifestFailure(result: Extract<savedApps.Result, { ok: false }>) {
  // Desktop copy uses known schema fields and does not need raw diagnostics.
  const field = result.manifestIssues?.[0]?.path[0];
  return {
    ok: false as const,
    code: result.error,
    ...(field === 'sdkVersion' || field === 'minimumClient' || field === 'capabilities' || field === 'data'
      ? { manifestField: field } : {}),
  };
}

// Trusted host previews may read local user files outside the workspace, as
// chat-media already does. App-managed account data retains its owning scope;
// preview permission never enters the mutation/share authorization boundary.
function _previewFileAccess(userId: string, payload: any): (absPath: string) => Promise<boolean> {
  let roots: Promise<string[]> | undefined;
  let recorded: Promise<Set<string>> | undefined;
  let project: Promise<string | undefined> | undefined;
  return async absPath => {
    if (!isPathAllowed(absPath, [WS_ROOT])) return true;
    if (isPathAllowed(absPath, await (roots ??= _ipcFileSandboxAllowedRoots(userId, payload)))) return true;
    if ((await (recorded ??= _conversationRecordedFilePaths(userId, payload?.cid))).has(absPath)) return true;
    const regionSources = require('../features/group_chat/region-question-source') as typeof import('../features/group_chat/region-question-source');
    if (await regionSources.isRegionSnapshotPreviewPath(userId, payload?.cid, absPath)) return true;
    const projectId = await (project ??= _resolveWorkspaceScope(userId, payload));
    const directory = path.dirname(absPath);
    const id = path.basename(directory);
    const name = path.basename(absPath);
    const resolved = await projectTasks.resolveTaskAttachmentPath(userId, projectId || '', id, name);
    if (resolved === absPath) return true;
    if (!/^t_[a-f0-9]{12}$/.test(id)) return false;
    const draft = await projectTasks.resolveTaskAttachmentPath(
      userId, projectId || '', path.basename(path.dirname(directory)), name, id,
    );
    return draft === absPath;
  };
}

function _isAllowedPreviewFilePath(userId: string, payload: any, absPath: string): Promise<boolean> {
  return _previewFileAccess(userId, payload)(absPath);
}

async function _canFollowMarkdownPreviewLink(
  userId: string, source: Extract<previewWindows.PreviewSource, { kind: 'file' }>, target: string,
): Promise<boolean> {
  const sourceDir = path.dirname(source.path);
  const targetDir = path.dirname(target);
  const roots = await _ipcFileSandboxAllowedRoots(userId, source.options);
  // Standalone files may link to a sibling. Links between directories need a
  // shared workspace or attachment scope, verified with symlink resolution.
  const inSharedRoot = roots.some(root => {
    const relative = path.relative(root, target);
    return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
      && isPathAllowed(source.path, [root]) && isPathAllowed(target, [root]);
  });
  if (!inSharedRoot && (sourceDir !== targetDir || !isPathAllowed(target, [sourceDir])
      || !await _isAllowedPreviewFilePath(userId, source.options, target))) return false;
  const stat = await fs.promises.stat(target).catch(() => null);
  return !!stat?.isFile();
}

function _localPreviewPath(payload: any): string {
  const target = payload?.path;
  if (typeof target !== 'string' || !target) throw new Error('missing path');
  if (!path.isAbsolute(target) || target.includes('\0')) throw new Error('invalid file path');
  return path.resolve(target);
}

type HtmlPreviewLayout = {
  kind: 'fixed-canvas';
  width: number;
  height: number;
};

const HTML_PREVIEW_LAYOUT_MANIFEST_MAX_BYTES = 256 * 1024;
const HTML_PREVIEW_LAYOUT_MAX_AREA = 16_777_216;
const HTML_PREVIEW_LAYOUT_CSS_PROBE_MAX_BYTES = 512 * 1024;

function _validHtmlPreviewLayout(width: unknown, height: unknown): HtmlPreviewLayout | null {
  const parsedWidth = Number(width);
  const parsedHeight = Number(height);
  if (!Number.isInteger(parsedWidth) || !Number.isInteger(parsedHeight)
      || parsedWidth < 16 || parsedWidth > 7680
      || parsedHeight < 16 || parsedHeight > 7680
      || parsedWidth * parsedHeight > HTML_PREVIEW_LAYOUT_MAX_AREA) return null;
  return { kind: 'fixed-canvas', width: parsedWidth, height: parsedHeight };
}

// Some generated visual HTML predates the explicit data-preview-* contract
// but still describes one unambiguous canvas in CSS, for example:
//   .poster { max-width:1080px; max-height:1350px; aspect-ratio:4/5 }
// Accept only that high-confidence shape: width, height, and a matching ratio
// must live in the same declaration block. This avoids treating ordinary
// responsive page breakpoints as a fixed canvas.
function _inferHtmlPreviewLayoutFromCss(html: string): HtmlPreviewLayout | null {
  const source = String(html || '').replace(/\/\*[\s\S]*?\*\//g, '');
  // Inspect CSS only, then find leaf declaration blocks with a linear brace
  // walk. The former `/([^{}]+)\{([^{}]*)\}/g` ran over the entire HTML;
  // on a long brace-free body its failed match retried from every character,
  // turning a ~120 KB page into 20+ seconds of main-process CPU time.
  const styleTags = source.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi);
  for (const styleTag of styleTags) {
    const css = String(styleTag[1] || '');
    const stack: Array<{ start: number; nested: boolean }> = [];
    const declarationBlocks: string[] = [];
    for (let index = 0; index < css.length; index += 1) {
      if (css[index] === '{') {
        if (stack.length) stack[stack.length - 1].nested = true;
        stack.push({ start: index + 1, nested: false });
      } else if (css[index] === '}' && stack.length) {
        const block = stack.pop()!;
        if (!block.nested) declarationBlocks.push(css.slice(block.start, index));
      }
    }
    for (const declarations of declarationBlocks) {
      const px = (property: string): number => {
        const found = declarations.match(new RegExp(`(?:^|;)\\s*${property}\\s*:\\s*(\\d+(?:\\.\\d+)?)px\\b`, 'i'));
        return found ? Number(found[1]) : 0;
      };
      const aspect = declarations.match(/(?:^|;)\s*aspect-ratio\s*:\s*(\d+(?:\.\d+)?)(?:\s*\/\s*(\d+(?:\.\d+)?))?\s*(?:;|$)/i);
      if (!aspect) continue;
      const width = px('max-width') || px('width');
      const height = px('max-height') || px('height');
      const layout = _validHtmlPreviewLayout(width, height);
      if (!layout) continue;
      const declaredRatio = Number(aspect[1]) / Number(aspect[2] || 1);
      const canvasRatio = layout.width / layout.height;
      if (!Number.isFinite(declaredRatio) || declaredRatio <= 0) continue;
      if (Math.abs(declaredRatio - canvasRatio) > Math.max(0.01, canvasRatio * 0.02)) continue;
      return layout;
    }
  }
  return null;
}

export const _inferHtmlPreviewLayoutFromCssForTest = _inferHtmlPreviewLayoutFromCss;

// Compatibility adapter for ImageStudio projects authored before the shared
// HTML preview contract was added. The renderer does not know about
// ImageStudio: this function translates the existing project manifest into
// the same fixed-canvas layout object used by any authored HTML metadata.
async function _readAdjacentHtmlPreviewLayout(absPath: string): Promise<HtmlPreviewLayout | null> {
  const projectDir = path.dirname(absPath);
  const manifestPath = path.join(projectDir, 'image-manifest.json');
  try {
    const st = await fs.promises.lstat(manifestPath);
    if (!st.isFile() || st.isSymbolicLink() || st.size > HTML_PREVIEW_LAYOUT_MANIFEST_MAX_BYTES) return null;
    const manifest = JSON.parse(await fs.promises.readFile(manifestPath, 'utf8')) as Record<string, any>;
    const entry = typeof manifest.entry === 'string' && manifest.entry.trim()
      ? manifest.entry.trim()
      : 'index.html';
    const entryAbs = path.resolve(projectDir, entry);
    if (!isPathAllowed(entryAbs, [projectDir]) || entryAbs !== path.resolve(absPath)) return null;
    return _validHtmlPreviewLayout(manifest.canvas?.width, manifest.canvas?.height);
  } catch {
    return null;
  }
}

// Scan an HTML file with constant memory for an authored fixed-canvas
// contract. The renderer receives only normalized dimensions, never product-
// specific metadata or a synthetic HTML tag. A bounded prefix also supports
// the older high-confidence CSS canvas shape handled above; genuinely fluid
// documents still return no layout.
async function _readHtmlPreviewLayout(absPath: string): Promise<HtmlPreviewLayout | null> {
  const stream = fs.createReadStream(absPath, { encoding: 'utf8', highWaterMark: 64 * 1024 });
  const rootPattern = /<[^>]*\b(?:data-preview-layout\s*=\s*["']fixed-canvas["']|data-composition-id\s*=\s*["'][^"']+["'])[^>]*>/i;
  const MAX_TAG_CARRY_CHARS = 64 * 1024;
  let carry = '';
  let cssProbe = '';
  let layout: HtmlPreviewLayout | null = null;
  try {
    for await (const chunk of stream) {
      const text = String(chunk);
      if (cssProbe.length < HTML_PREVIEW_LAYOUT_CSS_PROBE_MAX_BYTES) {
        cssProbe += text.slice(0, HTML_PREVIEW_LAYOUT_CSS_PROBE_MAX_BYTES - cssProbe.length);
      }
      const combined = carry + text;
      const match = combined.match(rootPattern);
      if (match) {
        const attrNumber = (name: string): number => {
          const attr = match[0].match(new RegExp(`\\b${name}\\s*=\\s*["'](\\d+(?:\\.\\d+)?)["']`, 'i'));
          return attr ? Number(attr[1]) : 0;
        };
        layout = _validHtmlPreviewLayout(
          attrNumber('data-preview-width') || attrNumber('data-width'),
          attrNumber('data-preview-height') || attrNumber('data-height'),
        );
        break;
      }
      const lastOpen = combined.lastIndexOf('<');
      carry = lastOpen >= 0 ? combined.slice(lastOpen) : '';
      // A normal HTML opening tag is tiny. Drop pathological unterminated
      // markup instead of letting a malformed file grow the scan buffer.
      if (carry.length > MAX_TAG_CARRY_CHARS) carry = '';
    }
  } finally {
    // `destroy()` schedules the underlying file-handle close. Await the close
    // edge before returning so callers can immediately move/delete the file
    // or its workspace on Windows.
    if (!stream.closed) {
      await new Promise<void>((resolve) => {
        stream.once('close', resolve);
        stream.destroy();
      });
    }
  }
  return layout || _inferHtmlPreviewLayoutFromCss(cssProbe) || _readAdjacentHtmlPreviewLayout(absPath);
}

function _contextTreeHasPath(nodes: contexts.ContextNode[], relPath: string): boolean {
  for (const node of nodes || []) {
    if (node.path === relPath) return true;
    if (node.type === 'dir' && node.children?.length && _contextTreeHasPath(node.children, relPath)) return true;
  }
  return false;
}

async function _uniqueContextImportPath(rawName: string): Promise<string> {
  const name = path.basename(String(rawName || '').trim() || 'artifact');
  const ext = path.extname(name);
  const stem = ext ? name.slice(0, -ext.length) : name;
  const tree = await contexts.listContextsTree();
  if (!_contextTreeHasPath(tree, name)) return name;
  for (let i = 2; i < 1000; i += 1) {
    const candidate = `${stem}-${i}${ext}`;
    if (!_contextTreeHasPath(tree, candidate)) return candidate;
  }
  return `${stem}-${Date.now()}${ext}`;
}

function _libraryImportTargetName(payload: any, sourcePath: string): string {
  const raw = typeof payload?.targetPath === 'string' && payload.targetPath.trim()
    ? payload.targetPath.trim()
    : (typeof payload?.name === 'string' && payload.name.trim() ? payload.name.trim() : path.basename(sourcePath));
  return raw || path.basename(sourcePath) || 'artifact';
}

function _libraryTextTargetName(payload: any): string {
  const raw = typeof payload?.targetPath === 'string' && payload.targetPath.trim()
    ? payload.targetPath.trim()
    : (typeof payload?.path === 'string' && payload.path.trim() ? payload.path.trim() : '');
  return raw || 'archive.md';
}

async function _resolveLibraryTargetProjectId(userId: string, payload: any): Promise<string | undefined> {
  const requestedScope = payload?.targetScope && typeof payload.targetScope === 'object'
    ? payload.targetScope
    : null;
  const cidProjectId = await _resolveWorkspaceScope(userId, payload);
  let projectId: string | undefined = cidProjectId;
  if (requestedScope?.type === 'global') projectId = undefined;
  if (requestedScope?.type === 'project' && typeof requestedScope.projectId === 'string' && safeId(requestedScope.projectId)) {
    projectId = requestedScope.projectId;
  }
  return projectId;
}

async function _importProducedToLibrary(payload: any, ctx: IpcContext): Promise<any> {
  const target = payload?.path;
  if (typeof target !== 'string' || !target) throw new Error('missing path');
  const norm = path.resolve(target);
  if (!await _isAllowedFileActionPath(ctx.userId, payload, norm)) {
    throw new Error('path is outside the user workspace');
  }
  let st: fs.Stats;
  try { st = fs.statSync(norm); }
  catch { return { ok: false, error: 'not_found' }; }
  if (!st.isFile()) return { ok: false, error: 'not_supported' };

  const projectId = await _resolveLibraryTargetProjectId(ctx.userId, payload);
  const buf = fs.readFileSync(norm);
  const targetName = _libraryImportTargetName(payload, norm);
  if (projectId) {
    const result = await projectFiles.uploadProjectFile(ctx.userId, projectId, targetName, buf);
    if (!result.ok) return result;
    return { ok: true, scope: 'project', projectId, info: result.info };
  }

  if (!contexts.isSupportedContextFileName(targetName)) {
    const ext = path.extname(targetName).toLowerCase();
    return {
      ok: false,
      error: t('errors.unsupported_file_ext', { ext: ext || t('errors.unsupported_file_no_ext') }),
    };
  }
  const relPath = typeof payload?.targetPath === 'string' && payload.targetPath.trim()
    ? payload.targetPath.trim()
    : await _uniqueContextImportPath(targetName);
  const result = contexts.uploadContextFile(relPath, buf);
  if (!result.ok) return result;
  return { ok: true, scope: 'global', path: result.path, bytes: result.bytes };
}

async function _writeTextToLibrary(payload: any, ctx: IpcContext): Promise<any> {
  const content = typeof payload?.content === 'string' ? payload.content : '';
  const targetName = _libraryTextTargetName(payload);
  const { archiveAction, editRevision, expectedUserId } = payload ?? {};
  if (archiveAction !== undefined && archiveAction !== 'keep_both' && archiveAction !== 'replace') {
    return { ok: false, error: 'invalid_archive_action' };
  }
  const projectId = await _resolveLibraryTargetProjectId(ctx.userId, payload);
  if ((expectedUserId !== undefined && expectedUserId !== ctx.userId) || users.getActiveUserId() !== ctx.userId) {
    return { ok: false, error: 'account_changed' };
  }
  if (archiveAction === 'replace') {
    if (typeof editRevision !== 'string' || !editRevision) return { ok: false, error: FILE_EDIT_CONFLICT };
    const result = projectId
      ? await projectFiles.updateProjectTextFile(ctx.userId, projectId, targetName, content, editRevision)
      : contexts.updateContextFile(targetName, content, editRevision);
    if (!result.ok) return result;
    return { ok: true, scope: projectId ? 'project' : 'global', projectId, path: targetName };
  }

  const archive = { keepBoth: archiveAction === 'keep_both' };
  if (projectId) {
    const result = await projectFiles.uploadProjectFile(ctx.userId, projectId, targetName, Buffer.from(content, 'utf8'), archive);
    if (!result.ok) return result;
    return { ok: true, scope: 'project', projectId, path: result.info.relPath, info: result.info };
  }

  const result = contexts.writeContextFile(targetName, content, archive);
  if (!result.ok) return result;
  return { ok: true, scope: 'global', path: result.path };
}

export const _libraryWriteTextForTest = _writeTextToLibrary;
export const _libraryImportProducedForTest = _importProducedToLibrary;

function _recycleDataChangeForPaths(paths: string[]): { domains: string[]; cids: string[]; recycle: true } {
  const domains = new Set<string>();
  const cids = new Set<string>();
  for (const raw of paths || []) {
    const rel = String(raw || '').replace(/\\/g, '/');
    if (!rel.startsWith('cloud/')) continue;
    const first = rel.slice('cloud/'.length).split('/', 1)[0];
    if (first === 'chats' || first === 'chat_attachments' || first === 'chat_artifacts' || first === 'sessions') {
      domains.add('chats');
    } else if (first === 'contexts') domains.add('contexts');
    else if (first === 'tasks' || first === 'task_attachments') domains.add('projects');
    else if (first === 'projects') {
      const parts = rel.split('/');
      const projectChild = parts[3] || '';
      if (projectChild === 'chats' || projectChild === 'chat_attachments' || projectChild === 'chat_artifacts' || projectChild === 'sessions') {
        domains.add('chats');
      } else if (projectChild === 'auto_tasks') {
        domains.add('auto_tasks');
      } else {
        domains.add('projects');
      }
    }
    else if (first === 'auto_tasks') domains.add('auto_tasks');
    else if (first === 'saved_apps') domains.add('saved_apps');
    else if (first === 'agents') domains.add('agents');
    else if (first === 'skills') domains.add('skills');
    else if (first === 'marketplace') domains.add('marketplace');
    else if (first === 'config') domains.add('component_enabled');

    const chatFile = /^cloud\/chats\/([^/]+)\.jsonl$/.exec(rel);
    const chatDir = /^cloud\/chats\/([^/]+)\//.exec(rel);
    const chatPool = /^cloud\/chat_(?:attachments|artifacts)\/([^/]+)\//.exec(rel);
    const projectChatFile = /^cloud\/projects\/[^/]+\/chats\/([^/]+)\.jsonl$/.exec(rel);
    const projectChatDir = /^cloud\/projects\/[^/]+\/chats\/([^/]+)\//.exec(rel);
    const projectChatPool = /^cloud\/projects\/[^/]+\/chat_(?:attachments|artifacts)\/([^/]+)\//.exec(rel);
    const cid = chatFile?.[1] || chatDir?.[1] || chatPool?.[1]
      || projectChatFile?.[1] || projectChatDir?.[1] || projectChatPool?.[1] || '';
    if (cid && safeId(cid) && cid !== 'agent' && cid !== 'skill') cids.add(cid);
  }
  return { domains: Array.from(domains), cids: Array.from(cids), recycle: true };
}

function _codedError(code: string): Error & { code: string } {
  const err = new Error(code) as Error & { code: string };
  err.code = code;
  return err;
}

async function _afterRecycleRestore(ctx: IpcContext, paths: string[]): Promise<void> {
  const change = _recycleDataChangeForPaths(paths);
  if (change.domains.includes('chats')) {
    chats.invalidateConversationCaches(ctx.userId);
  }
  for (const raw of paths || []) {
    const rel = String(raw || '').replace(/\\/g, '/');
    if (rel.startsWith('cloud/contexts/')) {
      const ctxRel = rel.slice('cloud/contexts/'.length);
      if (ctxRel) {
        try {
          search.upsertContext(ctx.userId, ctxRel);
        } catch (err) {
          log.warn('context search index after recycle restore failed', {
            path: logPathRef(rel),
            error: logErrorRef(err),
          });
        }
        try {
          kbIndexer.enqueue(ctx.userId, ctxRel, 'upsert');
        } catch (err) {
          log.warn('context vector index after recycle restore failed', {
            path: logPathRef(rel),
            error: logErrorRef(err),
          });
        }
      }
    }
    const projectFile = /^cloud\/projects\/([^/]+)\/(?:contexts|files)\/(.+)$/.exec(rel);
    if (projectFile && safeId(projectFile[1]) && projectFile[2]) {
      try {
        projectLibraryIndexer.enqueue(ctx.userId, projectFile[1], projectFile[2], 'upsert');
      } catch (err) {
        log.warn('project indexing after recycle restore failed', {
          path: logPathRef(rel),
          error: logErrorRef(err),
        });
      }
    }
  }
  if (change.domains.includes('agents')) {
    try { agents.invalidateAgentListCache(); } catch { /* best-effort cache bust */ }
  }
  if (change.domains.includes('skills')) {
    try { skills.clearSkillListCache(); } catch { /* best-effort cache bust */ }
  }
  if (change.domains.includes('auto_tasks')) {
    autoTasks.rescheduleAllForActiveUser().catch((err) => {
      log.warn('auto task reschedule after recycle restore failed', { error: logErrorRef(err) });
    });
  }
  void change;
}

// ── Invoke handlers ──────────────────────────────────────────────────────
// Contract: `(payload, { userId, sender }) => result` where result is
// merged into a `{ ok: true, ...result }` response. Throw to signal error.

// A queue admission may precede the persisted user message. Keep the recent
// outcome available independently of delivery on the original send stream.
type ConversationSendStatus = 'accepted' | 'rejected' | 'unconfirmed';
const CONVERSATION_SEND_RECEIPT_TTL_MS = 60_000;
const conversationSendReceipts = new Map<string, {
  status: ConversationSendStatus; expiresAt: number; rejection_code?: groupChat.SendRejectionCode;
}>();
const directConversationSends = new Map<string, ReturnType<typeof groupChat.send>>();
let conversationSendReceiptCoverageStart = Date.now();

function conversationSendReceiptKey(userId: string, cid: string, clientMsgId: unknown): string {
  return typeof clientMsgId === 'string' && clientMsgId.length <= 64 && safeId(clientMsgId)
    ? JSON.stringify([userId, cid, clientMsgId])
    : '';
}

function getConversationSendReceipt(key: string) {
  const receipt = conversationSendReceipts.get(key);
  return receipt && receipt.expiresAt > Date.now() ? receipt : undefined;
}

function rememberConversationSendStatus(key: string, status: ConversationSendStatus, rejection_code?: groupChat.SendRejectionCode): void {
  if (!key) return;
  conversationSendReceipts.set(key, {
    status, expiresAt: Date.now() + CONVERSATION_SEND_RECEIPT_TTL_MS,
    ...(status === 'rejected' && rejection_code ? { rejection_code } : {}),
  });
  if (conversationSendReceipts.size > 256) {
    const oldest = conversationSendReceipts.keys().next();
    if (!oldest.done) {
      conversationSendReceipts.delete(oldest.value);
      conversationSendReceiptCoverageStart = Date.now();
    }
  }
}

async function startupOperation(run: () => unknown | Promise<unknown>) {
  try { return await run(); }
  catch (error) {
    const raw = (error as { code?: string }).code;
    const code = raw && ['E_STARTUP_READ', 'E_STARTUP_SAVE', 'E_STARTUP_UNAVAILABLE', 'E_STARTUP_INPUT'].includes(raw) ? raw : 'E_STARTUP_READ';
    log.warn('startup operation rejected', { code });
    return { ok: false, code };
  }
}

function autoTaskSaveResponse(result: Awaited<ReturnType<typeof autoTasks.createTask>>) {
  if (result.ok === true) return { task: result.task };
  if (result.error === 'edit_conflict') return { ...result, code: result.error };
  if (result.error === 'content_too_long') {
    return { ...result, code: result.error, limit: autoTasks.MAX_CONTENT_LEN };
  }
  throw new Error(result.error);
}

const invokeHandlers: Record<string, InvokeHandler> = {
  'voiceInput.createSession': () => voiceInput.createVoiceSession(),
  'voiceInput.ensureMicrophoneAccess': () => voiceInput.ensureMicrophoneAccess(),
  'appPublishing.prepare': async () => publishApp(),
  'appPublishing.publish': async () => publishApp(),
  'appPublishing.recover': async () => publishApp(),
  'appPublishing.unpublish': async () => publishApp(),
  ...regionQuestionHandlers,
  ...webAppInvokeHandlers,
  'clientConfig.getQuickStart': async () => getQuickStartConfigState(),
  'user.init': async () => {
    const user = await users.getOrCreateSelfUser();
    return user;
  },

  'conversations.list': async ({ mode, active_cid, expanded_projects, active_since, project_id, task_id, offset }, ctx) => {
    if (mode === 'startup') {
      const expandedProjectIds = String(expanded_projects || '')
        .split(',')
        .filter((id) => safeId(id));
      const activeSinceMs = Date.parse(String(active_since || ''));
      const result = await chats.listStartupConversations(ctx.userId, {
        activeConversationId: safeId(active_cid) ? active_cid : undefined,
        expandedProjectIds,
        ...(Number.isFinite(activeSinceMs) ? { activeSinceMs } : {}),
      });
      return conversationNavigationPage(ctx.userId, result);
    }
    if (mode === 'project') {
      if (!safeId(project_id)) throw new Error('invalid project id');
      return conversationNavigationPage(ctx.userId, await chats.listProjectConversationPage(ctx.userId, project_id, offset));
    }
    if (mode === 'unprojected') {
      return conversationNavigationPage(ctx.userId, await chats.listUnprojectedConversationPage(ctx.userId, offset));
    }
    if (mode === 'auto_task') {
      if (!safeId(task_id)) throw new Error('invalid auto task id');
      const task = await autoTasks.getTask(ctx.userId, task_id);
      return conversationNavigationPage(ctx.userId, await chats.listAutoTaskConversationPage(ctx.userId, task_id, offset, task?.conversation_id || ''));
    }
    return conversationNavigationPage(ctx.userId, { conversations: await chats.listConversations(ctx.userId) });
  },

  'conversations.autoTaskCounts': async ({ task_ids } = {}, ctx) => {
    const ids = Array.isArray(task_ids) ? task_ids : [];
    const runConversationIds = ids.length
      ? Object.fromEntries((await autoTasks.listTasks(ctx.userId))
        .filter((task) => task.conversation_id)
        .map((task) => [task.id, task.conversation_id as string]))
      : {};
    return { counts: await chats.countAutoTaskConversations(ctx.userId, ids, runConversationIds) };
  },

  'conversations.get': async (args, ctx) => {
    const { cid } = args;
    if (!safeId(cid)) throw new Error('invalid cid');
    const conv = await chats.getConversation(ctx.userId, cid, conversationProjectHint(args));
    if (!conv) throw new Error('conversation not found');
    return { conversation: (await conversationNavigationRows(ctx.userId, [conv]))[0] };
  },

  // Home page: titles and ownership for a handful of unread finished runs that
  // may sit outside the renderer's startup slice. Index rows only, never
  // messages; deleted or unknown ids come back as `missing`.
  'conversations.getMany': async ({ cids } = {}, ctx) => {
    const ids = Array.isArray(cids)
      ? [...new Set(cids.filter((cid) => typeof cid === 'string' && safeId(cid)))].slice(0, 25) as string[]
      : [];
    const conversations: Array<{ conversation_id: string; title: string; project_id: string; origin_auto_task_id: string }> = [];
    const missing: string[] = [];
    for (const cid of ids) {
      const row = await chats.getConversationMetadata(ctx.userId, cid);
      if (!row) { missing.push(cid); continue; }
      conversations.push({
        conversation_id: cid,
        title: row.title || '',
        project_id: row.project_id || '',
        origin_auto_task_id: row.origin_auto_task_id || '',
      });
    }
    return { conversations, missing };
  },

  'conversations.processPage': async (args, ctx) => {
    const { cid, ref, message_id } = args;
    const cursor = Number(args.cursor ?? 0);
    if (!safeId(cid) || !safeId(message_id) || typeof ref !== 'string' || !/^[a-f0-9]{64}$/.test(ref)
        || !Number.isSafeInteger(cursor) || cursor < 0) throw new Error('Invalid process page');
    const conv = await chats.getConversationMetadata(ctx.userId, cid, conversationProjectHint(args));
    if (!conv) throw new Error('conversation not found');
    const page = await chats.getConversationProcessPage(ctx.userId, cid, ref, cursor, message_id, conv.project_id ?? null);
    return { items: page.items, next_cursor: page.nextCursor };
  },

  'conversations.history': async (args, ctx) => {
    const startedAt = performance.now();
    const { cid, limit = 10, before, after, around_index, around_message_id } = args;
    if (!safeId(cid)) throw new Error('invalid cid');
    const projectIdHint = conversationProjectHint(args);
    const conv = await chats.getConversationMetadata(ctx.userId, cid, projectIdHint);
    const metadataMs = Math.round(performance.now() - startedAt);
    if (!conv) throw new Error('conversation not found');
    const resolvedProjectId = conv.project_id ?? null;
    // Stamp the conv-bound agent's current enabled state so the renderer can
    // grey out the input + show a banner without making a second IPC round trip.
    // True for unbound (no agent_id) — input always allowed there.
    const agent_enabled = conv.agent_id ? isAgentEnabled(ctx.userId, conv.agent_id) : true;
    const requestedLimit = Math.max(1, Math.min(500, Math.floor(Number(limit) || 10)));
    const requestedBefore = Number(before);
    const requestedAfter = Number(after);
    const requestedAroundIndex = Number(around_index);
    const hasAroundIndex = Number.isSafeInteger(requestedAroundIndex) && requestedAroundIndex >= 0;
    const requestedAroundMessageId = typeof around_message_id === 'string' && safeId(around_message_id) ? around_message_id : '';
    const readStartedAt = performance.now();
    let historyMs = 0;
    let runtimeMs = 0;
    // Search and turn navigation anchor on a known source index. A quoted
    // message reference knows only the stable message id: the history worker
    // finds it and reads its page in one pass. An id that no longer exists
    // reads the latest page and the renderer reports the missing original.
    let anchorIndex = hasAroundIndex ? requestedAroundIndex : null;
    const pagePromise = (async () => {
      if (anchorIndex === null && requestedAroundMessageId) {
        const quoted = await chats.getMessagesPageAtMessageId(
          ctx.userId, cid, requestedAroundMessageId, requestedLimit, resolvedProjectId,
        );
        if (quoted) {
          anchorIndex = quoted.messageIndex;
          return quoted;
        }
      }
      if (anchorIndex !== null) {
        return chats.getMessagesPageAtIndex(
          ctx.userId, cid, anchorIndex, requestedLimit, resolvedProjectId);
      }
      if (Number.isSafeInteger(requestedAfter) && requestedAfter >= 0) {
        return chats.getMessagesPageAfter(ctx.userId, cid, requestedAfter, requestedLimit, resolvedProjectId);
      }
      return chats.getMessagesPage(
        ctx.userId,
        cid,
        requestedLimit,
        Number.isSafeInteger(requestedBefore) && requestedBefore >= 0 ? requestedBefore : undefined,
        resolvedProjectId,
      );
    })();
    const [runtime, initialPage] = await Promise.all([
      groupChat.runtimeStatus(ctx.userId, cid, resolvedProjectId).then((result) => {
        runtimeMs = Math.round(performance.now() - readStartedAt);
        return result;
      }),
      pagePromise.then((result) => {
        historyMs = Math.round(performance.now() - readStartedAt);
        return result;
      }),
    ]);
    let page = initialPage;
    if (hasAroundIndex && requestedAroundMessageId
        && !page.history.some((message) => message.id === requestedAroundMessageId)) {
      // Sync rewrote or reordered the source since the index was taken.
      const repaired = await chats.getMessagesPageAtMessageId(
        ctx.userId, cid, requestedAroundMessageId, requestedLimit, resolvedProjectId,
      );
      if (repaired) page = repaired;
    }
    const history = (await groupChat.projectFormDelivery(ctx.userId, cid, page.history))
      .map(message => projectProviderErrorDetail(ctx.userId, cid, message));
    const totalMs = Math.round(performance.now() - startedAt);
    if (totalMs >= 1000) {
      log.info('slow conversation history read', {
        metadata_ms: metadataMs, history_ms: historyMs, runtime_ms: runtimeMs,
        total_ms: totalMs, rows: page.history.length, anchored: anchorIndex !== null,
      });
    }
    const receiptKey = args.receipt_client_msg_id
      ? conversationSendReceiptKey(ctx.userId, cid, args.receipt_client_msg_id)
      : '';
    const sendReceipt = getConversationSendReceipt(receiptKey);
    return {
      conversation: { ...conv, ...runtime, agent_enabled },
      history,
      ...(sendReceipt ? { send_receipt: sendReceipt.status } : {}),
      ...(sendReceipt?.rejection_code ? { rejection_code: sendReceipt.rejection_code } : {}),
      ...(args.live === '1' ? { live_display: await groupChat.displaySnapshot(ctx.userId, cid, resolvedProjectId) } : {}),
      next_cursor: page.nextCursor,
      following_cursor: 'followingCursor' in page ? page.followingCursor : null,
      ...(anchorIndex !== null && 'pageStart' in page && 'historyIndexes' in page ? {
        page_start: page.pageStart,
        history_indexes: page.historyIndexes,
      } : {}),
    };
  },

  'conversations.turns': async (args, ctx) => {
    const { cid, before } = args;
    if (!safeId(cid)) throw new Error('invalid cid');
    const projectIdHint = conversationProjectHint(args);
    const conv = await chats.getConversationMetadata(ctx.userId, cid, projectIdHint);
    if (!conv) throw new Error('conversation not found');
    const requestedBefore = Number(before);
    const page = await chats.getConversationTurnPage(
      ctx.userId,
      cid,
      Number.isSafeInteger(requestedBefore) && requestedBefore >= 0
        ? requestedBefore
        : undefined,
      conv.project_id ?? null,
    );
    return {
      turns: page.turns.map((turn) => ({
        turn_no: turn.turnNo,
        message_id: turn.messageId,
        client_message_id: turn.clientMessageId,
        message_index: turn.messageIndex,
        user_preview: turn.userPreview,
        assistant_preview: turn.assistantPreview,
      })),
      total: page.total,
      next_cursor: page.nextCursor,
      page_size: page.pageSize,
    };
  },

  'conversations.files.list': async ({ cid }, ctx) => {
    if (!safeId(cid)) throw new Error('invalid cid');
    return conversationOutputs.listConversationOutputs(ctx.userId, cid, _previewFileAccess(ctx.userId, { cid }));
  },

  'conversations.create': async ({ title = '', projectId = '', assistance } = {}, ctx) => {
    const normalizedAssistance = chats.normalizeConversationAssistance(assistance);
    const validatedAssistance = assistance === undefined ? undefined
      : normalizedAssistance?.kind === 'app_creation' ? normalizedAssistance
      : (await import('../features/connector_setup_context')).validateConnectorSetupAssistance(assistance);
    // Validate the projectId belongs to this user before persisting it on
    // the conv record. Unknown / invalid projectIds are dropped silently
    // (the conv lands without project membership) — the renderer should
    // not be able to put a conv into a project the backend doesn't know
    // about, but a stale / since-deleted pid coming from the commander chip
    // shouldn't fail the create either.
    let validProjectId = '';
    if (projectId && typeof projectId === 'string' && safeId(projectId)) {
      if (await projects.projectExists(ctx.userId, projectId)) validProjectId = projectId;
    }
    const conv = await chats.createConversation(ctx.userId, {
      kind: 'normal',
      title,
      ...(validProjectId ? { projectId: validProjectId } : {}),
      ...(validatedAssistance ? { assistance: validatedAssistance } : {}),
    });
    return { conversation: conv };
  },

  'conversations.delete': async (args, ctx) => {
    const { cid } = args;
    if (!safeId(cid)) throw new Error('invalid cid');
    const batch = await recycleBin.createAppRecycleBatchForConversation(ctx.userId, cid);
    if (!batch?.items?.length) throw _codedError('recycle_archive_failed');
    const ok = await chats.deleteConversation(ctx.userId, cid, conversationProjectHint(args));
    if (!ok) await recycleBin.deleteRecycleBatch(ctx.userId, batch.id).catch(() => {});
    return { deleted: ok };
  },

  'conversations.cleanup.preview': async (args, ctx) => {
    if (args.expectedUserId !== ctx.userId) throw new Error('cleanup_account_changed');
    return taskCleanup.preview(ctx.userId, args);
  },
  'conversations.cleanup.page': async (args, ctx) => {
    if (args.expectedUserId !== ctx.userId) throw new Error('cleanup_account_changed');
    return taskCleanup.page(ctx.userId, args.token, args.offset, { tree: args.tree, projectId: args.projectId });
  },
  'conversations.cleanup.remove': async (args, ctx) => {
    if (args.expectedUserId !== ctx.userId) throw new Error('cleanup_account_changed');
    return taskCleanup.remove(ctx.userId, args.token, args.cid);
  },

  // Roll back a conversation that was created for a first message but
  // never received that message (for example because draft attachment adoption
  // failed). Unlike an explicit user delete this does not create a recycle-bin
  // entry. The empty-history guard keeps the cleanup endpoint from deleting a
  // conversation that has already started.
  'conversations.discardEmpty': async (args, ctx) => {
    const { cid } = args;
    if (!safeId(cid)) throw new Error('invalid cid');
    const projectIdHint = conversationProjectHint(args);
    const page = await chats.getMessagesPage(ctx.userId, cid, 1, null, projectIdHint);
    if (page.history.length) return { discarded: false, error: 'conversation_not_empty' };
    const discarded = await chats.deleteConversation(ctx.userId, cid, projectIdHint);
    return { discarded };
  },

  'conversations.pin': async (args, ctx) => {
    const { cid, pinned } = args;
    if (!safeId(cid)) throw new Error('invalid cid');
    const conv = await chats.setConversationPinned(
      ctx.userId, cid, !!pinned, conversationProjectHint(args));
    if (!conv) throw new Error('conversation not found');
    return { conversation: conv };
  },

  'conversations.rename': async (args, ctx) => {
    const { cid, title } = args;
    if (!safeId(cid)) throw new Error('invalid cid');
    const conv = await chats.renameConversation(
      ctx.userId, cid, title, conversationProjectHint(args));
    if (!conv) throw new Error('conversation not found');
    if (users.getActiveUserId() === ctx.userId) broadcastToRenderer('projects:updates-changed', { projectId: conv.project_id || '' });
    return { conversation: conv };
  },

  'conversations.move': async (args, ctx) => {
    const { cid, projectId } = args;
    if (!safeId(cid)) throw new Error('invalid cid');
    // Unlike `conversations.create`, an unknown project is rejected rather
    // than dropped: the user asked for this conversation to end up somewhere,
    // and silently leaving it where it was would look like the move worked.
    if (!projectId || typeof projectId !== 'string' || !safeId(projectId)) {
      throw new Error('invalid projectId');
    }
    if (!await projects.projectExists(ctx.userId, projectId)) throw new Error('project_not_found');
    const result = await chats.moveConversationToProject(ctx.userId, cid, projectId);
    // The repo builds without strictNullChecks, so a discriminated union does
    // not narrow here; `projects.delete` reads its own result the same way.
    if (!result.ok) throw new Error((result as { error: string }).error);
    return { conversation: (result as { conversation: chats.Conversation }).conversation };
  },

  // Filing a conversation under a project can happen without a click, so the
  // way back cannot be click-only either. The relocation itself owns the
  // running-turn refusal.
  'conversations.moveOut': async (args, ctx) => {
    const { cid } = args;
    if (!safeId(cid)) throw new Error('invalid cid');
    const result = await chats.moveConversationOutOfProject(ctx.userId, cid);
    if (!result.ok) throw new Error((result as { error: string }).error);
    return { conversation: (result as { conversation: chats.Conversation }).conversation };
  },

  'conversations.deleteAll': async (_args, ctx) => {
    const convs = await chats.listConversations(ctx.userId);
    if (!convs.length) return { deleted: 0 };
    const batch = await recycleBin.createAppRecycleBatchForConversations(
      ctx.userId,
      convs.map((c) => c.conversation_id),
    );
    if (!batch?.items?.length) throw _codedError('recycle_archive_failed');
    const backedUp = new Set(convs.map(conv => conv.conversation_id));
    const deleted = await chats.deleteAllConversations(ctx.userId, async current => backedUp.has(current.conversation_id));
    if (deleted !== convs.length) {
      const recovery = await recycleBin.restoreRecycleBatch(ctx.userId, batch.id);
      let recoveryComplete = recovery.batch !== null && recovery.failed_paths.length === 0;
      try {
        const restored = await chats.listConversations(ctx.userId);
        const restoredIds = new Set(restored.map((row) => row.conversation_id));
        recoveryComplete = recoveryComplete
          && convs.every((row) => restoredIds.has(row.conversation_id));
      } catch {
        recoveryComplete = false;
      }
      if (recoveryComplete) {
        await recycleBin.deleteRecycleBatch(ctx.userId, batch.id).catch(() => {});
        throw _codedError('cascade_failed');
      }
      throw _codedError('cascade_recovery_incomplete');
    }
    return { deleted };
  },

  // ── Projects (logical groups of conversations + scoped workspace) ──
  'projects.list': async (_payload, ctx) => {
    return { projects: await projects.listProjects(ctx.userId) };
  },

  'projects.create': async ({ name }, ctx) => {
    const result = await projects.createProject(ctx.userId, name);
    if (!result.ok) throw new Error((result as { error: string }).error);
    return { project: result.project };
  },

  'projects.rename': async ({ projectId, name }, ctx) => {
    if (!safeId(projectId)) throw new Error('invalid projectId');
    const result = await projects.renameProjectForUser(ctx.userId, projectId, name);
    if (!result.ok) throw new Error((result as { error: string }).error);
    return { project: result.project };
  },

  'projects.delete': async ({ projectId }, ctx) => {
    if (!safeId(projectId)) throw new Error('invalid projectId');
    const batch = await recycleBin.createAppRecycleBatchForProject(ctx.userId, projectId);
    if (!batch?.items?.length) throw _codedError('recycle_archive_failed');
    const result = await projects.deleteProject(ctx.userId, projectId);
    if (!result.ok) {
      const error = (result as { error: string }).error;
      if (error !== 'cascade_failed') {
        await recycleBin.deleteRecycleBatch(ctx.userId, batch.id).catch(() => {});
        throw new Error(error);
      }

      // A child may have been removed before the cascade faulted. Recover from
      // the strict pre-delete snapshot, then verify the project relationships
      // users can observe before discarding that snapshot. If verification is
      // incomplete, retain the recycle entry for an explicit retry.
      const recovery = await recycleBin.restoreRecycleBatch(ctx.userId, batch.id);
      const expectedConversationIds = new Set(
        (batch.metadata?.chat_index_rows || [])
          .filter((row: any) => row?.project_id === projectId && safeId(row?.conversation_id))
          .map((row: any) => row.conversation_id),
      );
      const expectedAutoTaskIds = new Set(
        batch.items.map((item) => (
          /^(?:cloud\/projects\/[^/]+\/auto_tasks|cloud\/auto_tasks)\/([^/]+)\/config\.json$/.exec(item.path)?.[1] || ''
        )).filter((id) => safeId(id)),
      );
      let recoveryComplete = recovery.batch !== null && recovery.failed_paths.length === 0;
      try {
        const [project, conversations, tasks] = await Promise.all([
          projects.getProject(ctx.userId, projectId),
          chats.listConversations(ctx.userId),
          autoTasks.listTasks(ctx.userId, { projectId }),
        ]);
        const actualConversationIds = new Set(
          conversations
            .filter((row) => row.project_id === projectId)
            .map((row) => row.conversation_id),
        );
        const actualAutoTaskIds = new Set(tasks.map((task) => task.id));
        recoveryComplete = recoveryComplete
          && project !== null
          && Array.from(expectedConversationIds).every((id) => actualConversationIds.has(id))
          && Array.from(expectedAutoTaskIds).every((id) => actualAutoTaskIds.has(id));
      } catch {
        recoveryComplete = false;
      }
      if (recoveryComplete) {
        await recycleBin.deleteRecycleBatch(ctx.userId, batch.id).catch(() => {});
        throw _codedError('cascade_failed');
      }
      throw _codedError('cascade_recovery_incomplete');
    }
    return { deleted_convs: result.deleted_convs, deleted_auto_tasks: result.deleted_auto_tasks };
  },

  'projects.get': async ({ projectId }, ctx) => {
    if (!safeId(projectId)) throw new Error('invalid projectId');
    const project = await projects.getProject(ctx.userId, projectId);
    if (!project) throw new Error('not_found');
    return { project };
  },

  // User-managed per-project instructions (ORKAS.md). The settings UI writes
  // through this unconditional path; Commander uses a separate conditional
  // replacement path so a stale model turn cannot overwrite a newer UI edit.
  'projects.instructions.get': async ({ projectId }, ctx) => {
    if (!safeId(projectId)) throw new Error('invalid projectId');
    const result = await projects.readProjectInstructions(ctx.userId, projectId);
    if (!result.ok) throw new Error((result as { error: string }).error);
    return { content: result.content, limit: result.limit };
  },

  'projects.instructions.set': async ({ projectId, content }, ctx) => {
    if (!safeId(projectId)) throw new Error('invalid projectId');
    if (typeof content !== 'string') throw new Error('invalid content');
    const result = await projects.writeProjectInstructions(ctx.userId, projectId, content);
    if (!result.ok) throw new Error((result as { error: string }).error);
    return { ok: true };
  },

  // The project goal (goal.json) and "since you were last here". The goal tab
  // reads and edits the goal; the digest is the same one the project
  // Commander is told, computed from to-dos and automations.
  'projects.goal.get': async ({ projectId } = {}, ctx) => {
    if (!safeId(projectId)) throw new Error('invalid projectId');
    const project = await projects.getProject(ctx.userId, projectId);
    if (!project) throw new Error('not_found');
    const goals = await import('../features/project_goal');
    try {
      return { shared: false, goal: await goals.readProjectGoal(ctx.userId, projectId, { strict: true }) };
    } catch (error) {
      if (error instanceof Error && error.message === 'goal_read_failed') return { ok: false, error: 'goal_read_failed' };
      throw error;
    }
  },

  'projects.goal.set': async ({ projectId, goal, success_criteria, status } = {}, ctx) => {
    if (!safeId(projectId)) throw new Error('invalid projectId');
    if (goal !== undefined && typeof goal !== 'string') throw new Error('invalid goal');
    if (success_criteria !== undefined && (!Array.isArray(success_criteria)
      || success_criteria.some((item: unknown) => typeof item !== 'string'))) throw new Error('invalid success_criteria');
    if (status !== undefined && typeof status !== 'string') throw new Error('invalid status');
    const goals = await import('../features/project_goal');
    const result = await goals.saveProjectGoal(ctx.userId, projectId, {
      ...(goal !== undefined ? { goal } : {}),
      ...(success_criteria !== undefined ? { success_criteria } : {}),
      ...(status !== undefined ? { status } : {}),
    }, 'ui');
    if (result.ok === false && result.error === 'goal_read_failed') return result;
    if (!result.ok) throw new Error((result as { error: string }).error);
    return { goal: (result as { goal: unknown }).goal, action: (result as { action: unknown }).action };
  },

  'projects.recap.get': async ({ projectId, since } = {}, ctx) => {
    if (!safeId(projectId)) throw new Error('invalid projectId');
    if (since !== undefined && (typeof since !== 'string' || !Number.isFinite(Date.parse(since)))) throw new Error('invalid since');
    const project = await projects.getProject(ctx.userId, projectId);
    if (!project) throw new Error('not_found');
    const recap = await import('../features/project_recap');
    const tasks = await projectTasks.listTasks(ctx.userId, projectId);
    const digest = await recap.computeProjectRecap(ctx.userId, projectId, { tasks, ...(since !== undefined ? { since } : {}) });
    const statusById = new Map(tasks.map((task) => [task.id, task.status]));
    const row = (item: import('../features/project_recap').RecapItem) => ({
      kind: item.kind, id: item.id, text: item.text, at: item.at,
      ...(item.note ? { note: item.note } : {}), ...(item.cid ? { cid: item.cid } : {}),
      ...(item.kind === 'task' && statusById.has(item.id) ? { status: statusById.get(item.id) } : {}),
    });
    return {
      shared: false,
      since: digest.since,
      computed_at: digest.computed_at,
      settling: digest.settling,
      total: digest.total,
      counts: recap.recapCounts(digest),
      lines: digest.listed.map(({ line, items }) => ({ line, count: digest.lines[line].length, items: items.map(row) })),
    };
  },

  'connectorActivity.settings': async (_payload, ctx) => {
    const activity = await import('../features/connector_activity');
    return activity.getActivitySettings(ctx.userId);
  },
  'connectorActivity.checkNow': async (_payload, ctx) => {
    const activity = await import('../features/connector_activity');
    return activity.checkActivityNow(ctx.userId);
  },
  'connectorActivity.clear': async (_payload, ctx) => {
    const activity = await import('../features/connector_activity');
    return { cleared: await activity.clearActivityRecords(ctx.userId).catch(() => false) };
  },
  'connectorActivity.save': async (payload, ctx) => {
    const activity = await import('../features/connector_activity');
    try { return await activity.saveActivitySettings(ctx.userId, payload); }
    catch (error) {
      const reason = (error as Error)?.message;
      return { ok: false, reason: ['activity_busy', 'activity_connection_required'].includes(reason)
        ? reason : 'activity_save_failed' };
    }
  },
  'connectorActivity.detail': async ({ id } = {}, ctx) => {
    const activity = await import('../features/connector_activity');
    return { card: await activity.getActivityCard(ctx.userId, id) };
  },
  'connectorActivity.handle': async (payload, ctx) => {
    const activity = await import('../features/connector_activity');
    return activity.startActivityTask(ctx.userId, payload, async (input) => {
      bindWebAssistConversation(ctx.userId, input.cid, ctx.sender);
      return groupChat.send(input);
    });
  },
  'connectorActivity.ignore': async (payload, ctx) => {
    const activity = await import('../features/connector_activity');
    return { ignored: await activity.ignoreActivityCard(ctx.userId, payload) };
  },

  'projects.updates.list': async ({ projectId, limits, unreadRuns, page } = {}, ctx) => {
    if (projectId !== undefined && (!safeId(projectId) || !await projects.getProject(ctx.userId, projectId))) {
      throw new Error('project_not_found');
    }
    const unreadAtByCid = new Map<string, number>();
    if (Array.isArray(unreadRuns)) {
      // The existing desktop red-dot store retains at most 500 entries.
      for (const entry of unreadRuns.slice(0, 500)) {
        if (!Array.isArray(entry)) continue;
        const [cid, at] = entry;
        if (safeId(cid) && Number.isSafeInteger(at) && at > 0) unreadAtByCid.set(cid, at);
      }
    }
    const { listProjectUpdates, UPDATE_PREVIEW_SIZE } = await import('../features/project_updates');
    if (page !== undefined && (!page || (page.group !== 'attention' && page.group !== 'recent')
        || !Number.isSafeInteger(page.after?.at) || typeof page.after?.key !== 'string' || page.after.key.length > 640
        || (page.after.priority !== undefined && ![-2, -1, 0, 1].includes(page.after.priority)))) {
      throw new Error('invalid update page');
    }
    const limit = (count: unknown) => {
      if (count === undefined) return UPDATE_PREVIEW_SIZE;
      if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < UPDATE_PREVIEW_SIZE) {
        throw new Error('invalid update list limit');
      }
      return count;
    };
    return listProjectUpdates(ctx.userId, projectId, {
      attention: limit(limits?.attention),
      recent: limit(limits?.recent),
    }, unreadAtByCid, page);
  },

  // ── Project tasks (structured work backlog — user + agent shared) ─────────
  'chatTaskReferences.resolve': async ({ references } = {}, ctx) => {
    const { resolveChatTaskReferences } = await import('../features/chat_task_references');
    return { references: await resolveChatTaskReferences(ctx.userId, references) };
  },

  'projects.tasks.list': async ({ projectId } = {}, ctx) => {
    const scopeProjectId = todoProjectScope(projectId);
    const { tasks, unavailable } = await projectTasks.listTaskSnapshot(ctx.userId, scopeProjectId);
    const { backlogExecutionSnapshot } = await import('../features/group_chat/task_board');
    const executions = backlogExecutionSnapshot(ctx.userId, scopeProjectId);
    return {
      tasks: tasks.map((task) => ({ ...task, is_running: executions.get(task.id)?.is_running ?? null })),
      progress: projectTasks.computeProgress(tasks),
      ...(unavailable.size ? { stale: true } : {}),
    };
  },

  // Home page: all unfinished to-dos for expansion, or a bounded preview.
  'projects.tasks.listOpen': async ({ limit, all, dueSummary } = {}, ctx) => {
    const count = Math.min(20, Math.max(1, Math.round(Number(limit) || 3)));
    const result = await projectTasks.listOpenTasks(ctx.userId, all === true || dueSummary === true ? undefined : count);
    if (dueSummary === true) {
      // Attention needs one earliest day per local scope, not task
      // bodies or a renderer copy of the complete backlog. Include future days
      // so midnight can update locally without polling the filesystem.
      const days = new Map<string, string>();
      for (const task of result.tasks) {
        if (!task.due_at) continue;
        const previous = days.get(task.project_id);
        if (!previous || task.due_at < previous) days.set(task.project_id, task.due_at);
      }
      return { tasks: [...days].map(([project_id, due_at]) => ({ project_id, due_at })) };
    }
    return result;
  },

  'projects.tasks.create': async ({ projectId, taskId, content, title, detail, status, owner_agent, owner_agent_id, depends_on, attachment_order, due_at } = {}, ctx) => {
    const scopeProjectId = todoProjectScope(projectId);
    if (content !== undefined && typeof content !== 'string') throw new Error('invalid content');
    if (attachment_order !== undefined && (!Array.isArray(attachment_order) || attachment_order.length > 200
      || attachment_order.some((name: unknown) => typeof name !== 'string'))) throw new Error('invalid attachment order');
    const r = await projectTasks.createTask(ctx.userId, scopeProjectId, {
      attachment_order, content, title, detail, status, owner_agent, owner_agent_id, depends_on, created_by: 'user',
      // Optional pre-allocated id so the editor can stage attachments before the
      // task exists; create adopts whatever landed in that draft dir.
      ...(typeof taskId === 'string' && taskId ? { id: taskId } : {}),
      ...(typeof due_at === 'string' && due_at ? { due_at } : {}),
    }, { editorCreate: true });
    if (!r.ok) throw new Error((r as { error: string }).error);
    return { task: r.task, alreadyExists: r.alreadyExists };
  },

  'projects.tasks.update': async ({ projectId, taskId, content, title, detail, status, owner_agent, owner_agent_id, attachment_order, due_at, editorBase, attachmentEdit } = {}, ctx) => {
    const scopeProjectId = todoProjectScope(projectId);
    if (typeof taskId !== 'string' || !taskId) throw new Error('invalid taskId');
    if (attachment_order !== undefined && (!Array.isArray(attachment_order) || attachment_order.length > 200
      || attachment_order.some((name: unknown) => typeof name !== 'string'))) throw new Error('invalid attachment order');
    const patch = {
      content, title, detail, status, owner_agent, owner_agent_id, attachment_order,
      ...(due_at !== undefined ? { due_at: typeof due_at === 'string' && due_at ? due_at : null } : {}),
      status_actor: 'user' as const,
    };
    const options = { editorBase: parseTaskEditorBase(editorBase), attachmentEdit: parseTodoAttachmentEdit(attachmentEdit) };
    try {
      const r = await projectTasks.updateTask(ctx.userId, scopeProjectId, taskId, patch, options);
      if (!r.ok) throw new Error((r as { error: string }).error);
      return { task: r.task };
    } catch (error) {
      if (error instanceof TaskEditorConflict) {
        return { ok: false, error: error.message, latest: error.latest, ownerName: error.ownerName };
      }
      throw error;
    }
  },

  'projects.tasks.complete': async ({ projectId, taskId } = {}, ctx) => {
    const scopeProjectId = todoProjectScope(projectId);
    if (typeof taskId !== 'string' || !taskId) throw new Error('invalid taskId');
    const r = await projectTasks.completeTask(ctx.userId, scopeProjectId, taskId, 'user');
    if (!r.ok) throw new Error((r as { error: string }).error);
    return { task: r.task };
  },

  'projects.tasks.delete': async ({ projectId, taskId, expectedTask, expectedUserId } = {}, ctx) => {
    const scopeProjectId = todoProjectScope(projectId);
    if (typeof taskId !== 'string' || !taskId) throw new Error('invalid taskId');
    if (expectedTask !== undefined) {
      if (expectedUserId !== ctx.userId) throw new Error('cleanup_account_changed');
      const r = await projectTasks.deleteTask(ctx.userId, scopeProjectId, taskId, { expectedTask });
      if (!r.ok) {
        if ('error' in r && ['task_changed', 'task_not_found'].includes(r.error)) return { ok: true, skipped: true };
        throw new Error('delete_failed');
      }
      return { ok: true };
    }
    const r = await projectTasks.deleteTask(ctx.userId, scopeProjectId, taskId);
    if (!r.ok) throw new Error((r as { error: string }).error);
    return { ok: true };
  },

  // Human review decision on an review task (user action; never a model tool).
  'projects.tasks.decideReview': async ({ projectId, taskId, decision } = {}, ctx) => {
    const scopeProjectId = todoProjectScope(projectId);
    if (typeof taskId !== 'string' || !taskId) throw new Error('invalid taskId');
    if (decision !== 'approved' && decision !== 'changes_requested') throw new Error('invalid decision');
    const r = await projectTasks.decideReview(ctx.userId, scopeProjectId, taskId, decision);
    if (!r.ok) throw new Error((r as { error: string }).error);
    return { task: r.task };
  },

  // User-triggered "run this task now": dispatch through the project Commander
  // or global assistant in a fresh conversation. The runner owns admission;
  // review and completion updates belong to the executor, not IPC delivery.
  'projects.tasks.run': async ({ projectId, taskId } = {}, ctx) => {
    const scopeProjectId = todoProjectScope(projectId);
    if (typeof taskId !== 'string' || !taskId) throw new Error('invalid taskId');
    const r = await projectDriverRunner.runTaskNow(ctx.userId, scopeProjectId, taskId);
    // The to-do's own conversation is still working: report it so the renderer
    // can take the user there instead of starting a second run.
    if (!r.ok && r.error === 'conversation_busy' && r.cid) {
      return { ok: false, error: 'conversation_busy', cid: r.cid };
    }
    // The to-dos it depends on are still open: the renderer explains the wait.
    if (!r.ok && r.error === 'dependencies_open') return { ok: false, error: 'dependencies_open' };
    if (!r.ok && r.error === 'origin_unavailable') return { ok: false, error: 'origin_unavailable' };
    if (!r.ok) throw new Error(r.error || 'run_failed');
    return { ok: true, cid: r.cid, conversation: r.conversation, reused: !!r.reused };
  },

  // Task attachments — files the task carries into the conversation it starts.
  // The editor pre-allocates a taskId so it can stage files before create (draft).
  'projects.tasks.attachments.list': async ({ projectId, taskId } = {}, ctx) => {
    const scopeProjectId = todoProjectScope(projectId);
    if (typeof taskId !== 'string' || !taskId) throw new Error('invalid taskId');
    return { items: await projectTasks.listTaskAttachments(ctx.userId, scopeProjectId, taskId) };
  },

  'projects.tasks.attachments.absPath': async ({ projectId, taskId, name, draftId } = {}, ctx) => {
    const pid = todoProjectScope(projectId);
    if (typeof taskId !== 'string' || typeof name !== 'string') return { ok: false, error: 'not_found' };
    const file = await projectTasks.resolveTaskAttachmentPath(ctx.userId, pid, taskId, name, draftId);
    if (file) return { ok: true, path: file };
    return { ok: false, error: 'not_found' };
  },

  'projects.tasks.attachments.upload': async ({ projectId, taskId, name, dataBase64, draftId } = {}, ctx) => {
    const scopeProjectId = todoProjectScope(projectId);
    if (typeof taskId !== 'string' || !taskId) throw new Error('invalid taskId');
    if (typeof name !== 'string' || !name) throw new Error('invalid name');
    if (typeof dataBase64 !== 'string') throw new Error('invalid data');
    // Decoding a 200 MB payload only to have the size gate reject it peaks
    // at ~470 MB of main-process memory; the encoded length already bounds
    // the decoded size (2026-08-28 review E1-11).
    if (dataBase64.length > Math.ceil(projectTasks.TASK_ATTACHMENT_MAX_BYTES / 3) * 4) throw new Error('too_large');
    if (draftId !== undefined) return projectTasks.stageTaskAttachment(ctx.userId, scopeProjectId, taskId,
      validateTodoAttachmentDraftId(draftId), name, Buffer.from(dataBase64, 'base64'));
    const res = await projectTasks.uploadTaskAttachment(ctx.userId, scopeProjectId, taskId, name, Buffer.from(dataBase64, 'base64'));
    if (!res.ok) throw new Error((res as { error: string }).error);
    return { name: res.name };
  },

  'projects.tasks.attachments.delete': async ({ projectId, taskId, name } = {}, ctx) => {
    const scopeProjectId = todoProjectScope(projectId);
    if (typeof taskId !== 'string' || !taskId) throw new Error('invalid taskId');
    if (typeof name !== 'string' || !name) throw new Error('invalid name');
    return projectTasks.deleteTaskAttachment(ctx.userId, scopeProjectId, taskId, name);
  },

  // Delete staged editor files. The task's committed attachments are separate.
  'projects.tasks.attachments.discardDraft': async ({ projectId, taskId, draftId } = {}, ctx) => {
    const scopeProjectId = todoProjectScope(projectId);
    if (typeof taskId !== 'string' || !taskId) throw new Error('invalid taskId');
    return projectTasks.discardTaskAttachmentDraft(ctx.userId, scopeProjectId, taskId, draftId);
  },

  // ── Project driver loop (goal-driven autonomous advancement; opt-in) ───────
  'projects.driver.get': async ({ projectId } = {}, ctx) => {
    const scopeProjectId = todoProjectScope(projectId);
    if (scopeProjectId && !safeId(scopeProjectId)) throw new Error('invalid projectId');
    return { config: await projectDriver.readConfig(ctx.userId, scopeProjectId), device: projectDriver.getCurrentDevice() };
  },

  'projects.driver.set': async ({ projectId, enabled, maxAdvancesPerDay } = {}, ctx) => {
    const scopeProjectId = todoProjectScope(projectId);
    if (scopeProjectId && !safeId(scopeProjectId)) throw new Error('invalid projectId');
    const patch: { enabled?: boolean; max_advances_per_day?: number } = {};
    if (typeof enabled === 'boolean') patch.enabled = enabled;
    if (maxAdvancesPerDay !== undefined) patch.max_advances_per_day = Number(maxAdvancesPerDay);
    const config = await projectDriver.writeConfig(ctx.userId, scopeProjectId, patch);
    // Turning it on: try one advance right away (the same guardrails still
    // apply) so a task starts now instead of waiting for the next ~60s poll.
    if (enabled === true && config.enabled) {
      void projectDriverRunner.advanceProjectIfDue(ctx.userId, scopeProjectId)
        .catch(() => { /* the periodic tick will retry */ });
    }
    return { config, device: projectDriver.getCurrentDevice() };
  },

  'projects.files.list': async ({ projectId }, ctx) => {
    if (!safeId(projectId)) throw new Error('invalid projectId');
    if (!await projects.projectExists(ctx.userId, projectId)) throw new Error('not_found');
    return { files: await projectFiles.listProjectFiles(ctx.userId, projectId) };
  },

  'projects.files.tree': async ({ projectId }, ctx) => {
    if (!safeId(projectId)) throw new Error('invalid projectId');
    if (!await projects.projectExists(ctx.userId, projectId)) throw new Error('not_found');
    return { tree: await projectFiles.listProjectFileTreeForDisplay(ctx.userId, projectId) };
  },

  'projects.files.mkdir': async ({ projectId, path: relPath }, ctx) => {
    if (!safeId(projectId)) throw new Error('invalid projectId');
    if (typeof relPath !== 'string' || !relPath) throw new Error('invalid path');
    return projectFiles.createProjectDir(ctx.userId, projectId, relPath);
  },

  'projects.files.upload': async ({ projectId, name, data }, ctx) => {
    if (!safeId(projectId)) throw new Error('invalid projectId');
    if (typeof data !== 'string') throw new Error('missing data');
    if (data.length > 12 * 1024 * 1024) {
      return { ok: false, error: 'large uploads require path-based import', code: 'E_IMPORT_PATH_REQUIRED' };
    }
    const buf = Buffer.from(data, 'base64');
    return projectFiles.uploadProjectFile(ctx.userId, projectId, name || '', buf);
  },

  'projects.files.attachToDraft': async ({ cid, projectId, name, displacedNames } = {}, ctx) => {
    let stage = 'input_validation';
    try {
      if (typeof cid !== 'string' || !cid) throw new Error('missing cid');
      if (!safeId(projectId)) throw new Error('invalid projectId');
      if (typeof name !== 'string' || !name.trim()) throw new Error('missing name');
      stage = 'source_resolve';
      const resolved = await projectFiles.resolveProjectFileAbsPath(ctx.userId, projectId, name);
      if (!resolved.ok) throw Object.assign(new Error((resolved as { error?: string }).error || 'not_found'), { failure_kind: fileFailureKind(resolved) });
      stage = 'attachment_import';
      const imported = await chatAttachments.importAttachmentFromPath(ctx.userId, cid, resolved.absPath, undefined, displacedNames);
      if (!imported.ok) throw Object.assign(new Error((imported as { error?: string }).error || 'attach_failed'), { failure_kind: fileFailureKind(imported) });
      return { info: imported.info };
    } catch (error) {
      const normalized = normalizeAppError(error);
      const rawCode = (error as { code?: unknown })?.code;
      const failureKind = fileFailureKind(error);
      const code = typeof rawCode === 'number' ? rawCode
        : typeof rawCode === 'string' && rawCode ? (/^\d+$/.test(rawCode.trim()) ? Number(rawCode.trim()) : rawCode) : normalized.code;
      return { ok: false, ...normalized, code, failure_stage: stage, failure_kind: failureKind };
    }
  },

  'projects.files.pickAndUpload': async ({ projectId, targetDir } = {}, ctx) => {
    if (!safeId(projectId)) throw new Error('invalid projectId');
    if (!await projects.projectExists(ctx.userId, projectId)) throw new Error('not_found');
    const picked = await _pickLocalFiles('Choose files', PROJECT_PICK_EXTENSIONS, true, /* seedWorkspaceOnFirstOpen */ true);
    if (!picked.length) return { ok: true, cancelled: true, files: [] };
    const results = [];
    for (const filePath of picked) {
      const name = path.basename(filePath);
      try {
        const targetName = _targetInDir(targetDir, name);
        const res = await projectFiles.importProjectFileFromPath(ctx.userId, projectId, targetName, filePath);
        results.push({ name, targetName, ...res });
      } catch (err) {
        results.push({ ok: false, name, error: (err as Error)?.message || String(err) });
      }
    }
    return { ok: true, files: results };
  },

  'projects.files.createText': async ({ projectId, name }, ctx) => {
    if (!safeId(projectId)) throw new Error('invalid projectId');
    if (typeof name !== 'string' || !name) throw new Error('invalid name');
    return projectFiles.createProjectTextFile(ctx.userId, projectId, name);
  },

  'projects.files.readText': async ({ projectId, name, preview }, ctx) => {
    if (!safeId(projectId)) throw new Error('invalid projectId');
    if (typeof name !== 'string' || !name) throw new Error('invalid name');
    return projectFiles.readProjectTextFile(ctx.userId, projectId, name, preview === true || preview === 'true');
  },

  'projects.files.updateText': async ({ projectId, name, content, editRevision }, ctx) => {
    if (!safeId(projectId)) throw new Error('invalid projectId');
    if (typeof name !== 'string' || !name) throw new Error('invalid name');
    if (typeof content !== 'string') throw new Error('missing content');
    if (typeof editRevision !== 'string' || !editRevision) return { ok: false, error: FILE_EDIT_CONFLICT };
    return projectFiles.updateProjectTextFile(ctx.userId, projectId, name, content, editRevision);
  },

  'projects.files.rename': async ({ projectId, oldName, name }, ctx) => {
    if (!safeId(projectId)) throw new Error('invalid projectId');
    if (typeof oldName !== 'string' || !oldName) throw new Error('invalid oldName');
    if (typeof name !== 'string' || !name) throw new Error('invalid name');
    return projectFiles.renameProjectFile(ctx.userId, projectId, oldName, name);
  },

  'projects.files.delete': async ({ projectId, name }, ctx) => {
    if (!safeId(projectId)) throw new Error('invalid projectId');
    if (typeof name !== 'string' || !name) throw new Error('invalid name');
    await recycleBin.createAppRecycleBatchForCloudEntry(
      ctx.userId,
      `cloud/projects/${projectId}/contexts/${name}`,
      'project_file',
    );
    return projectFiles.deleteProjectEntry(ctx.userId, projectId, name);
  },

  'library.transfer': async (payload, ctx) => {
    return libraryTransfer.transferLibraryEntries(ctx.userId, payload);
  },

  'projects.files.absPath': async ({ projectId, name }, ctx) => {
    if (!safeId(projectId)) throw new Error('invalid projectId');
    if (typeof name !== 'string' || !name) throw new Error('invalid name');
    const r = await projectFiles.resolveProjectFileAbsPath(ctx.userId, projectId, name);
    if (r.ok === false) return r;
    return { ok: true, path: r.absPath, kind: r.kind };
  },

  'projects.files.image': async ({ projectId, name }, ctx) => {
    if (!safeId(projectId)) throw new Error('invalid projectId');
    if (typeof name !== 'string' || !name) throw new Error('invalid name');
    return projectFiles.readProjectImage(ctx.userId, projectId, name);
  },

  'projects.files.docxHtml': async ({ projectId, name }, ctx) => {
    if (!safeId(projectId)) throw new Error('invalid projectId');
    if (typeof name !== 'string' || !name) throw new Error('invalid name');
    return projectFiles.readProjectDocxHtml(ctx.userId, projectId, name);
  },

  'projects.files.officeHtml': async ({ projectId, name }, ctx) => {
    if (!safeId(projectId)) throw new Error('invalid projectId');
    if (typeof name !== 'string' || !name) throw new Error('invalid name');
    return projectFiles.readProjectOfficeHtml(ctx.userId, projectId, name);
  },

  'projects.files.status': async ({ projectId, skipReconcile }, ctx) => {
    if (!safeId(projectId)) throw new Error('invalid projectId');
    if (!await projects.projectExists(ctx.userId, projectId)) throw new Error('not_found');
    const reconcile = skipReconcile ? null : await projectLibraryIndexer.reconcile(ctx.userId, projectId);
    const summary = projectLibraryIndexer.statusSummary(ctx.userId, projectId);
    const files = projectLibraryIndexer.listFiles(ctx.userId, projectId).map((r) => ({
      name: r.rel_path,
      path: r.rel_path,
      kind: r.kind,
      status: r.status,
      chunks: r.chunks,
      bytes: r.bytes,
      mtime: r.mtime,
      error: r.error || undefined,
      errorCode: r.errorCode,
    }));
    return { summary, files, reconcile };
  },

  'projects.files.reconcile': async ({ projectId }, ctx) => {
    if (!safeId(projectId)) throw new Error('invalid projectId');
    if (!await projects.projectExists(ctx.userId, projectId)) throw new Error('not_found');
    const result = await projectLibraryIndexer.reconcile(ctx.userId, projectId);
    return { result };
  },

  'projects.files.reprocess': async ({ projectId, name }, ctx) => {
    if (!safeId(projectId)) throw new Error('invalid projectId');
    if (typeof name !== 'string' || !name) throw new Error('invalid name');
    if (!await projects.projectExists(ctx.userId, projectId)) throw new Error('not_found');
    projectLibraryIndexer.enqueue(ctx.userId, projectId, name, 'upsert', { force: true });
    return { ok: true, name };
  },

  // ── Project bindings (the Agents a project adds; with every built-in
  // Agent they form the scope visible inside a project conversation; see
  // CLAUDE.md §6 outer-intersection rule and features/projects.ts) ──
  // `bindings.list` returns the bound ids JOINED with name/description so
  // the renderer can paint the detail page in one round-trip. A catalog scan
  // may miss an updating package or a concurrent addition; reads must not
  // remove persisted bindings based on that snapshot. An unresolved binding
  // is returned as an unavailable placeholder so the user can remove it.
  'projects.bindings.list': async ({ projectId }, ctx) => {
    if (!safeId(projectId)) throw new Error('invalid projectId');
    if (!await projects.projectExists(ctx.userId, projectId)) throw new Error('not_found');
    const agentList = await agents.listAgentSummaries();
    const agentById = new Map(agentList.map((a: any) => [a.agent_id, a]));
    const bindings = await projects.getBindings(ctx.userId, projectId);
    const isBuiltin = (agent: any) => agents.agentPrioritySource(agent) === 'builtin';
    const markBuiltin = (agent: any) => isBuiltin(agent) ? { ...agent, builtin: true } : agent;
    const agentDetails = bindings.agents.map(id => {
      const agent = agentById.get(id);
      return agent ? markBuiltin(agent) : { agent_id: id, name: '', enabled: false, unavailable: true };
    });
    const bound = new Set(bindings.agents);
    const builtinAgents = agentList.filter((agent: any) => isBuiltin(agent) && agent.enabled !== false
      && agent.runtime?.kind !== 'cli' && !bound.has(agent.agent_id)).map(markBuiltin);
    return {
      bindings,
      agentDetails,
      availableAgents: [...agentDetails.filter((detail: any) => !detail.unavailable), ...builtinAgents],
    };
  },

  'projects.bindings.add': async ({ projectId, kind, id }, ctx) => {
    if (!safeId(projectId)) throw new Error('invalid projectId');
    if (typeof id !== 'string' || !id) throw new Error('invalid id');
    if (kind !== 'agent') throw new Error('invalid kind');
    if (!agents.isValidAgentId(id)) throw new Error('invalid id');
    const agent = await agents.getAgent(id);
    if (!agent || agent.enabled === false) throw new Error('agent_disabled');
    if (agents.agentPrioritySource(agent) === 'builtin') {
      if (!await projects.projectExists(ctx.userId, projectId)) throw new Error('not_found');
      return { bindings: await projects.getBindings(ctx.userId, projectId) };
    }
    const result = await projects.addAgentBinding(ctx.userId, projectId, id);
    if (!result.ok) throw new Error((result as { error: string }).error);
    return { bindings: result.bindings };
  },

  'projects.bindings.remove': async ({ projectId, kind, id }, ctx) => {
    if (!safeId(projectId)) throw new Error('invalid projectId');
    if (typeof id !== 'string' || !id) throw new Error('invalid id');
    if (kind !== 'agent') throw new Error('invalid kind');
    const result = await projects.removeAgentBinding(ctx.userId, projectId, id);
    if (!result.ok) throw new Error((result as { error: string }).error);
    return { bindings: result.bindings };
  },

  // Candidates = enabled Agents minus already-bound. Powers the
  // "Add" picker on the project detail page so disabled agents never appear
  // as addable project members. Built-in Agents stay listed, marked
  // `builtin`, so the picker can show them as already available.
  'projects.bindings.candidates': async ({ projectId }, ctx) => {
    if (!safeId(projectId)) throw new Error('invalid projectId');
    if (!await projects.projectExists(ctx.userId, projectId)) throw new Error('not_found');
    const bindings = await projects.getBindings(ctx.userId, projectId);
    const boundAgents = new Set(bindings.agents);
    const agentList = await agents.listAgentSearchListings();
    return {
      agents: agentList.filter((a: any) => a.enabled !== false
        && (agents.agentPrioritySource(a) === 'builtin' || !boundAgents.has(a.agent_id)))
        .map((a: any) => (agents.agentPrioritySource(a) === 'builtin' ? { ...a, builtin: true } : a)),
    };
  },

  // ── Auto tasks (per-task dir at cloud/auto_tasks/<id>/; see features/auto_tasks.ts) ──
  'autoTasks.list': async ({ projectId } = {}, ctx) => {
    const opts: { projectId?: string | null } = {};
    if (projectId === null) opts.projectId = null;
    else if (typeof projectId === 'string' && projectId) opts.projectId = projectId;
    return autoTasks.listTasksForDisplay(ctx.userId, opts);
  },

  'autoTasks.create': async ({ id, content, message_parts, schedule, end_condition, title, enabled, recipient, skill, connector, project_id, attachments, attachmentEdit }, ctx) => {
    const result = await autoTasks.createTask(ctx.userId, {
      ...(typeof id === 'string' && id ? { id } : {}),
      content: typeof content === 'string' ? content : '',
      message_parts: Array.isArray(message_parts) ? message_parts : undefined,
      schedule,
      end_condition: end_condition && typeof end_condition === 'object' ? end_condition : undefined,
      title: typeof title === 'string' ? title : undefined,
      enabled: enabled !== false,
      recipient: recipient && typeof recipient === 'object' ? recipient : undefined,
      skill: skill && typeof skill === 'object' ? skill : undefined,
      connector: connector && typeof connector === 'object' ? connector : undefined,
      project_id: typeof project_id === 'string' ? project_id : undefined,
      attachmentEdit,
      attachments: Array.isArray(attachments) ? attachments.filter((n: any) => typeof n === 'string' && n) : undefined,
    });
    return autoTaskSaveResponse(result);
  },

  'autoTasks.allocateDraftId': async () => {
    return { id: autoTasks.allocateDraftTaskId() };
  },

  // Current device identity — { id: <persistent installation id>,
  // name: <hostname> }. Renderer uses it to distinguish this installation
  // from tasks assigned to another device.
  'autoTasks.currentDevice': async () => {
    const d = autoTasks.getCurrentDevice();
    return { device: { id: d.id, name: d.name } };
  },

  'autoTasks.attachments.list': async ({ taskId } = {}, ctx) => {
    if (typeof taskId !== 'string' || !taskId) throw new Error('invalid taskId');
    return { items: await autoTasks.listAttachments(ctx.userId, taskId) };
  },

  'autoTasks.attachments.upload': async ({ taskId, draftId, name, dataBase64 }, ctx) => {
    if (typeof taskId !== 'string' || !taskId) throw new Error('invalid taskId');
    if (typeof name !== 'string' || !name) throw new Error('invalid name');
    if (typeof dataBase64 !== 'string') throw new Error('invalid data');
    const buf = Buffer.from(dataBase64, 'base64');
    const res = await autoTasks.uploadAttachment(ctx.userId, taskId, name, buf, draftId);
    if (!res.ok) throw new Error((res as { error: string }).error);
    return { name: res.name };
  },

  'autoTasks.attachments.attachContext': async ({ taskId, draftId, relPath } = {}, ctx) => {
    if (typeof taskId !== 'string' || !taskId) throw new Error('invalid taskId');
    if (typeof relPath !== 'string' || !relPath.trim()) throw new Error('missing relPath');
    const absPath = contexts.resolveContextFileAbsPath(relPath);
    const st = fs.statSync(absPath);
    if (!st.isFile()) throw new Error('not_a_file');
    const res = await autoTasks.uploadAttachment(
      ctx.userId,
      taskId,
      path.basename(absPath),
      fs.readFileSync(absPath),
      draftId,
    );
    if (!res.ok) throw new Error((res as { error: string }).error);
    return { name: res.name };
  },

  'autoTasks.attachments.attachProjectFile': async ({ taskId, draftId, projectId, name } = {}, ctx) => {
    if (typeof taskId !== 'string' || !taskId) throw new Error('invalid taskId');
    if (!safeId(projectId)) throw new Error('invalid projectId');
    if (typeof name !== 'string' || !name.trim()) throw new Error('missing name');
    const resolved = await projectFiles.resolveProjectFileAbsPath(ctx.userId, projectId, name);
    if (!resolved.ok) throw new Error((resolved as { error?: string }).error || 'not_found');
    const st = fs.statSync(resolved.absPath);
    if (!st.isFile()) throw new Error('not_a_file');
    const res = await autoTasks.uploadAttachment(
      ctx.userId,
      taskId,
      path.basename(resolved.absPath),
      fs.readFileSync(resolved.absPath),
      draftId,
    );
    if (!res.ok) throw new Error((res as { error: string }).error);
    return { name: res.name };
  },

  'autoTasks.attachments.import': async (payload = {}, ctx) => {
    const taskId = (payload as any)?.taskId;
    const draftId = (payload as any)?.draftId;
    const sourcePath = (payload as any)?.path;
    if (typeof taskId !== 'string' || !taskId) throw new Error('invalid taskId');
    if (typeof sourcePath !== 'string' || !sourcePath) throw new Error('missing path');

    if (!path.isAbsolute(sourcePath) || sourcePath.includes('\0')) throw new Error('invalid path');
    // As with the native picker, user-selected attachments may come from any directory.
    const norm = path.resolve(sourcePath);

    let st: fs.Stats;
    try { st = fs.statSync(norm); }
    catch { throw new Error('file not found'); }
    if (!st.isFile()) throw new Error('file not found');

    const displayName = typeof (payload as any)?.name === 'string' && (payload as any).name.trim()
      ? (payload as any).name.trim()
      : path.basename(norm);
    const ext = path.extname(displayName).replace(/^\./, '').toLowerCase();
    if (!CHAT_PICK_EXTENSIONS.includes(ext)) throw new Error('unsupported_format');

    const res = await autoTasks.uploadAttachment(
      ctx.userId,
      taskId,
      path.basename(displayName),
      fs.readFileSync(norm),
      draftId,
    );
    if (!res.ok) throw new Error((res as { error: string }).error);
    return { name: res.name };
  },

  'autoTasks.attachments.pickAndUpload': async ({ taskId, draftId, reservedNames } = {}, ctx) => {
    if (typeof taskId !== 'string' || !taskId) throw new Error('invalid taskId');
    const picked = await _pickLocalFiles('Choose files', CHAT_PICK_EXTENSIONS, true);
    if (!picked.length) return { cancelled: true, items: [], failed: [] };
    const items: string[] = [];
    const failed: Array<{ name: string; error: string }> = [];
    const names = autoTasks.planAttachmentNames(picked.map(file => path.basename(file)), Array.isArray(reservedNames) ? reservedNames : []);
    for (const [index, filePath] of picked.entries()) {
      const name = path.basename(filePath);
      try {
        const buf = fs.readFileSync(filePath);
        const res = await autoTasks.uploadAttachment(ctx.userId, taskId, names[index], buf, draftId);
        if (res.ok) items.push(res.name);
        else failed.push({ name, error: (res as any).error });
      } catch (err) {
        failed.push({ name, error: (err as Error)?.message || String(err) });
      }
    }
    return { cancelled: false, items, failed };
  },

  'autoTasks.attachments.discardDraft': async ({ taskId, draftId } = {}, ctx) => {
    await autoTasks.discardAttachmentDraft(ctx.userId, taskId, draftId);
    return { ok: true };
  },

  'autoTasks.attachments.delete': async ({ taskId, name }, ctx) => {
    if (typeof taskId !== 'string' || !taskId) throw new Error('invalid taskId');
    if (typeof name !== 'string' || !name) throw new Error('invalid name');
    await recycleBin.createAppRecycleBatchForCloudEntry(
      ctx.userId,
      `${(findAutoTaskLocation(ctx.userId, taskId) || globalAutoTaskLocation(ctx.userId, taskId)).attachmentsRelBase}/${name}`,
      'attachment',
    );
    const res = await autoTasks.deleteAttachment(ctx.userId, taskId, name);
    return { deleted: res.ok };
  },

  'autoTasks.update': async ({ taskId, updates }, ctx) => {
    if (typeof taskId !== 'string' || !taskId) throw new Error('invalid taskId');
    if (!updates || typeof updates !== 'object') throw new Error('invalid updates');
    const result = await autoTasks.updateTask(ctx.userId, taskId, updates as any);
    return autoTaskSaveResponse(result);
  },

  'autoTasks.delete': async ({ taskId }, ctx) => {
    if (typeof taskId !== 'string' || !taskId) throw new Error('invalid taskId');
    const batch = await recycleBin.createAppRecycleBatchForAutoTask(ctx.userId, taskId);
    if (!batch?.items?.length) throw _codedError('recycle_archive_failed');
    const res = await autoTasks.deleteTask(ctx.userId, taskId);
    if (res.ok) return { deleted: true };

    // A recursive directory removal can fail after deleting only part of an
    // automation (for example its config before an attachment fault). Restore
    // the strict snapshot and verify the task is visible again before consuming
    // the recovery batch; otherwise retain it for an explicit retry.
    const recovery = await recycleBin.restoreRecycleBatch(ctx.userId, batch.id);
    let recoveryComplete = recovery.batch !== null && recovery.failed_paths.length === 0;
    try {
      recoveryComplete = recoveryComplete
        && (await autoTasks.getTask(ctx.userId, taskId)) !== null;
    } catch {
      recoveryComplete = false;
    }
    if (recoveryComplete) {
      await recycleBin.deleteRecycleBatch(ctx.userId, batch.id).catch(() => {});
      throw _codedError('cascade_failed');
    }
    throw _codedError('cascade_recovery_incomplete');
  },

  'autoTasks.setEnabled': async ({ taskId, enabled }, ctx) => {
    if (typeof taskId !== 'string' || !taskId) throw new Error('invalid taskId');
    const result = await autoTasks.setTaskEnabled(ctx.userId, taskId, !!enabled);
    if (!result.ok) throw new Error((result as { error: string }).error);
    return { task: result.task };
  },

  'autoTasks.runNow': async ({ taskId }, ctx) => {
    if (typeof taskId !== 'string' || !taskId) throw new Error('invalid taskId');
    const result = await autoTasks.runTaskNow(ctx.userId, taskId);
    if (result.ok === false) return { ...result, code: result.error };
    return { cid: result.cid };
  },

  // ── Group chat (replaces legacy conversations.send / .stream / .markFormSubmitted) ──
  'groupChat.send': async ({
    cid,
    content,
    model_text,
    commander_mention_display,
    title_text,
    attachments,
    use_selections,
    queue_parts,
    references,
    todo_cards,
    region_reply_to,
    steer_active_turn,
    client_msg_id,
    form_submission,
    retry_submission_started_at,
    retry_message_id,
  }, ctx) => {
    if (!safeId(cid)) throw new Error('invalid cid');
    bindWebAssistConversation(ctx.userId, cid, ctx.sender);
    const text = (content || '').trim();
    if (!text) throw new Error('empty message');
    const modelText = typeof model_text === 'string' ? model_text.trim() : '';
    const hasTitleText = typeof title_text === 'string';
    const titleText = hasTitleText ? title_text.trim() : '';
    const atts = Array.isArray(attachments) ? attachments.filter((n: any) => typeof n === 'string') : [];
    const useSelections = Array.isArray(use_selections) ? use_selections : [];
    const refs = Array.isArray(references) ? references : [];
    const retryMessageId = typeof retry_message_id === 'string' ? retry_message_id.trim() : '';
    if (retryMessageId) {
      return groupChat.retryFailedTurn({
        userId: ctx.userId,
        cid,
        failedMessageId: retryMessageId,
        visibleText: text,
      });
    }
    const receiptKey = conversationSendReceiptKey(ctx.userId, cid, client_msg_id);
    const send = () => groupChat.send({
      ...(form_submission === true ? { formSubmission: true as const } : {}),
      userId: ctx.userId, cid, text,
      ...(receiptKey ? { client_msg_id } : {}),
      ...(modelText ? { model_text: modelText } : {}),
      ...(commander_mention_display === 'preserve' || commander_mention_display === 'hide_generated_prefix'
        ? { commander_mention_display } : {}),
      ...(steer_active_turn === true ? { steerActiveTurn: true } : {}),
      ...(hasTitleText ? { title_text: titleText } : {}),
      ...(atts.length ? { attachments: atts } : {}),
      ...(useSelections.length ? { use_selections: useSelections } : {}),
      ...(useSelections.length && Array.isArray(queue_parts) ? { queue_parts } : {}),
      ...(refs.length ? { references: refs } : {}),
      ...(Array.isArray(todo_cards) && todo_cards.length ? { todo_cards: todo_cards.slice(0, 10) } : {}),
      ...(region_reply_to !== undefined ? { region_reply_to } : {}),
    });
    if (!receiptKey) return retry_submission_started_at === undefined
      ? send() : { ok: false, send_receipt: 'unconfirmed' };
    const inFlight = directConversationSends.get(receiptKey);
    if (inFlight) return inFlight;
    const previous = getConversationSendReceipt(receiptKey)?.status;
    if (previous === 'accepted') return { send_receipt: 'accepted' };
    if (previous === 'unconfirmed') return { ok: false, send_receipt: 'unconfirmed' };
    // Absence of a receipt is safe to replay only while the original attempt
    // is covered by this process's complete receipt window.
    if (retry_submission_started_at !== undefined && !previous) {
      const now = Date.now();
      if (!Number.isSafeInteger(retry_submission_started_at) || retry_submission_started_at > now
        || retry_submission_started_at <= Math.max(conversationSendReceiptCoverageStart, now - CONVERSATION_SEND_RECEIPT_TTL_MS)) {
        return { ok: false, send_receipt: 'unconfirmed' };
      }
    }
    const pending = send();
    directConversationSends.set(receiptKey, pending);
    try {
      const result = await pending;
      rememberConversationSendStatus(receiptKey, result.ok ? 'accepted'
        : 'admission_rejected' in result && result.admission_rejected === true ? 'rejected' : 'unconfirmed', result.rejection_code);
      return result;
    } catch (error) {
      rememberConversationSendStatus(receiptKey, 'unconfirmed');
      throw error;
    } finally {
      directConversationSends.delete(receiptKey);
    }
  },

  'groupChat.abort': async ({ cid, keep_queue }, ctx) => {
    if (!safeId(cid)) throw new Error('invalid cid');
    return keep_queue === true
      ? groupChat.abort(ctx.userId, cid, { keepQueue: true })
      : groupChat.abort(ctx.userId, cid);
  },

  'groupChat.tasks.list': async ({ cid }, ctx) => {
    if (!safeId(cid)) throw new Error('invalid cid');
    return groupChat.listTasks(ctx.userId, cid);
  },

  'groupChat.tasks.cancel': async ({ cid, task_id, discarded_attachments }, ctx) => {
    if (!safeId(cid)) throw new Error('invalid cid');
    if (Array.isArray(discarded_attachments)) {
      await chatAttachments.releaseAttachmentSelections(ctx.userId, cid, discarded_attachments);
    }
    return groupChat.cancelTask(ctx.userId, cid, String(task_id || ''));
  },

  'groupChat.tasks.sendNow': async ({ cid, task_id, restore_plan }, ctx) => {
    if (!safeId(cid)) throw new Error('invalid cid');
    return groupChat.sendTaskNow(ctx.userId, cid, String(task_id || ''), restore_plan === true);
  },

  'groupChat.tasks.beginEdit': async ({ cid, task_id }, ctx) => {
    if (!safeId(cid)) throw new Error('invalid cid');
    return groupChat.beginTaskEdit(ctx.userId, cid, task_id);
  },

  'groupChat.tasks.cancelEdit': async ({ cid, task_id, discarded_attachments }, ctx) => {
    if (!safeId(cid)) throw new Error('invalid cid');
    if (Array.isArray(discarded_attachments)) {
      await chatAttachments.releaseAttachmentSelections(ctx.userId, cid, discarded_attachments);
    }
    return groupChat.cancelTaskEdit(ctx.userId, cid, task_id);
  },

  'groupChat.tasks.edit': async ({ cid, task_id, instruction, expected_instruction, resources }, ctx) => {
    if (!safeId(cid)) throw new Error('invalid cid');
    return groupChat.editTask(ctx.userId, cid, task_id, instruction, expected_instruction, resources);
  },

  'groupChat.tasks.setAfter': async ({ cid, task_id, after_task_id }, ctx) => {
    if (!safeId(cid)) throw new Error('invalid cid');
    const after = typeof after_task_id === 'string' && after_task_id ? after_task_id : null;
    return groupChat.setTaskAfter(ctx.userId, cid, String(task_id || ''), after);
  },

  'groupChat.tasks.resumeBlocked': async ({ cid, task_id }, ctx) => {
    if (!safeId(cid)) throw new Error('invalid cid');
    return groupChat.resumeBlockedTask(ctx.userId, cid, String(task_id || ''));
  },

  'groupChat.tasks.reorder': async ({ cid, task_id, before_task_id }, ctx) => {
    if (!safeId(cid)) throw new Error('invalid cid');
    const before = typeof before_task_id === 'string' && before_task_id ? before_task_id : null;
    return groupChat.reorderTask(ctx.userId, cid, String(task_id || ''), before);
  },

  'groupChat.tasks.reassign': async ({ cid, task_id, assignee_id }, ctx) => {
    if (!safeId(cid)) throw new Error('invalid cid');
    return groupChat.reassignTask(ctx.userId, cid, String(task_id || ''), String(assignee_id || ''));
  },

  'groupChat.setFloor': async ({ cid, actor_id, actor_ids }, ctx) => {
    if (!safeId(cid)) throw new Error('invalid cid');
    return groupChat.setFloor(ctx.userId, cid, Array.isArray(actor_ids) ? actor_ids : String(actor_id || ''));
  },

  'groupChat.deleteMessages': async ({ cid, message_ids }, ctx) => {
    if (!safeId(cid)) throw new Error('invalid cid');
    const ids = Array.isArray(message_ids) ? message_ids.filter((id: unknown) => typeof id === 'string') : [];
    return groupChat.deleteMessages(ctx.userId, cid, ids);
  },

  'groupChat.listMembers': async (args, ctx) => {
    const { cid } = args;
    if (!safeId(cid)) throw new Error('invalid cid');
    const projectIdHint = conversationProjectHint(args);
    const conv = await chats.getConversationMetadata(ctx.userId, cid, projectIdHint);
    if (!conv) {
      return { ok: false, error: 'conversation not found', actors: [] };
    }
    return groupChat.listMembers(ctx.userId, cid, conv.project_id ?? null);
  },

  'groupChat.runtimeStatus': async (args, ctx) => {
    const { cid } = args;
    if (!safeId(cid)) throw new Error('invalid cid');
    const projectIdHint = conversationProjectHint(args);
    const conv = await chats.getConversationMetadata(ctx.userId, cid, projectIdHint);
    return groupChat.runtimeStatus(ctx.userId, cid, conv?.project_id ?? projectIdHint);
  },

  'groupChat.markFormSubmitted': async ({ cid, msgId, formId, values }, ctx) => {
    if (!safeId(cid)) throw new Error('invalid cid');
    if (typeof msgId !== 'string' || !msgId) throw new Error('invalid msgId');
    if (typeof formId !== 'string' || !/^[a-f0-9]{8,64}$/.test(formId)) {
      throw new Error('invalid formId');
    }
    if (!values || typeof values !== 'object' || Array.isArray(values)) {
      throw new Error('invalid values');
    }
    return groupChat.markFormSubmittedAndDispatch({
      userId: ctx.userId, cid, msgId, formId, values: values as Record<string, unknown>, prepareDelivery: true,
    });
  },

  'groupChat.resolveMarketplaceInstallRequest': async ({ cid, msgId, requestId, decision }, ctx) => {
    if (!safeId(cid)) throw new Error('invalid cid');
    if (typeof msgId !== 'string' || !safeId(msgId)) throw new Error('invalid msgId');
    if (typeof requestId !== 'string' || !safeId(requestId)) throw new Error('invalid requestId');
    if (decision !== 'install' && decision !== 'skip') throw new Error('invalid decision');
    return groupChat.resolveMarketplaceInstallRequest({
      userId: ctx.userId,
      cid,
      msgId,
      requestId,
      decision,
    });
  },

  // Generic native directory picker. Used by the agent-input-form
  // `directory` type so coding agents collect their
  // project directory through the standard input-form pipeline.
  'common.pickDirectory': async ({ title } = {}) => {
    const parent = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
    const opts: Electron.OpenDialogOptions = {
      properties: ['openDirectory'],
      defaultPath: _safeDialogDefaultPath(),
      title: typeof title === 'string' && title ? title : t('dialog.choose_directory'),
    };
    const res = parent
      ? await dialog.showOpenDialog(parent, opts)
      : await dialog.showOpenDialog(opts);
    if (res.canceled || !res.filePaths?.length) return { cancelled: true };
    return { cancelled: false, path: res.filePaths[0] };
  },

  'common.pickFiles': async ({ title, extensions, multiple } = {}) => {
    const rawExts = Array.isArray(extensions) ? extensions : CHAT_PICK_EXTENSIONS;
    const picked = await _pickLocalFiles(
      typeof title === 'string' && title ? title : 'Choose files',
      rawExts,
      multiple !== false,
    );
    const files = picked.map((filePath) => {
      const buf = fs.readFileSync(filePath);
      return {
        name: path.basename(filePath),
        dataBase64: buf.toString('base64'),
        size: buf.length,
      };
    });
    return { files };
  },

  // ── Chat attachments (per-cid file pool for main chat) ──
  'conversations.attachments.list': async ({ cid, scope }, ctx) => {
    if (!safeId(cid)) throw new Error('invalid cid');
    return scope === 'all'
      ? chatAttachments.readAttachmentInventory(ctx.userId, cid)
      : await chatAttachments.readComposerAttachmentInventory(ctx.userId, cid);
  },

  'conversations.attachments.upload': async ({ cid, name, data, displacedNames }, ctx) => {
    if (!safeId(cid)) throw new Error('invalid cid');
    // `data` arrives as base64 (contextBridge can't ferry Buffers cleanly —
    // same convention as contexts.tmp.upload).
    const buf = typeof data === 'string' ? Buffer.from(data, 'base64') : Buffer.from(data || []);
    return chatAttachments.uploadAttachment(ctx.userId, cid, name || '', buf, displacedNames);
  },

  'conversations.attachments.pickAndUpload': async ({ cid, displacedNames } = {}, ctx) => {
    if (!safeId(cid)) throw new Error('invalid cid');
    const picked = await _pickLocalFiles('Choose files', CHAT_PICK_EXTENSIONS, true);
    if (!picked.length) return { cancelled: true, items: [], failed: [] };
    const items = [];
    const failed: Array<{ name: string; error: string; error_code?: string; failure_kind?: string }> = [];
    for (const filePath of picked) {
      const name = path.basename(filePath);
      try {
        const res = await chatAttachments.importAttachmentFromPath(ctx.userId, cid, filePath, name, displacedNames);
        if (res.ok === true) items.push({ displayName: name, info: res.info, reused: !!res.reused });
        else failed.push({ name, error: res.error, error_code: res.error_code, failure_kind: res.failure_kind });
      } catch (err) {
        failed.push({ name, error: (err as Error)?.message || String(err), failure_kind: fileFailureKind(err) });
      }
    }
    logAttachmentBatchFailures('conversations.attachments.pickAndUpload', failed);
    return { cancelled: false, items, failed };
  },

  'conversations.attachments.import': async (payload, ctx) => {
    const cid = payload?.cid;
    const sourcePath = payload?.path;
    if (!safeId(cid)) throw new Error('invalid cid');
    if (typeof sourcePath !== 'string' || !sourcePath) throw new Error('missing path');

    if (!path.isAbsolute(sourcePath) || sourcePath.includes('\0')) throw new Error('invalid path');
    // Explicit attachment selection follows the same import rules as the native
    // picker and file drops; the source does not need to be in the workspace.
    return chatAttachments.importAttachmentFromPath(ctx.userId, cid, sourcePath, undefined, payload.displacedNames);
  },

  'conversations.attachments.delete': async ({ cid, name }, ctx) => {
    if (!safeId(cid)) throw new Error('invalid cid');
    if (!chatAttachments.isDraftAttachmentCid(cid)) {
      await recycleBin.createAppRecycleBatchForCloudEntry(
        ctx.userId,
        chatAttachmentRelPath(ctx.userId, cid, name || ''),
        'attachment',
      );
    }
    return chatAttachments.deleteAttachment(ctx.userId, cid, name || '');
  },

  'conversations.attachments.adopt': async ({ from_cid, to_cid }, ctx) => {
    if (!safeId(from_cid)) throw new Error('invalid from_cid');
    if (!safeId(to_cid)) throw new Error('invalid to_cid');
    return chatAttachments.adoptDraftAttachments(ctx.userId, from_cid, to_cid);
  },

  // ── Chat artifacts (interactive web-app bundles, served via chat-app://) ──
  // Open the artifact's index.html in the OS default browser (a `file://`
  // URL via `shell.openPath`). Path is resolved through
  // `chatArtifacts.resolveArtifactFilePath` so caller-supplied cid /
  // artifactId can only ever reach a file inside that artifact's pool.
  'conversations.artifacts.openExternal': async ({ cid, artifactId }, ctx) => {
    if (!safeId(cid)) throw new Error('invalid cid');
    const r = chatArtifacts.resolveArtifactFilePath(ctx.userId, String(cid), String(artifactId || ''), 'index.html');
    if (!r.ok) throw new Error((r as { error?: string }).error || 'artifact not found');
    const absPath = (r as { absPath: string }).absPath;
    const err = await shell.openPath(absPath);
    if (err) throw new Error(err);
    return { ok: true, path: absPath };
  },
  // Read-only health check used by the renderer to avoid displaying a stale
  // compacted-history preview as if it were a real interactive app.
  'conversations.artifacts.inspect': async ({ cid, artifactId }, ctx) => {
    if (!safeId(cid)) throw new Error('invalid cid');
    return chatArtifacts.inspectArtifactIndex(ctx.userId, String(cid), String(artifactId || ''));
  },
  // Copy a chat artifact into the persistent "My Apps" pool
  // (`<uid>/cloud/saved_apps/<appId>/`). Surfaced as the artifact card's
  // `⋯` → "保存".
  'conversations.artifacts.editTarget': async ({ cid, artifactId }, ctx) => {
    if (!safeId(cid)) throw new Error('invalid cid');
    return { target: await savedApps.getSaveTargetForDisplay(ctx.userId, String(cid), artifactId ? { artifactId: String(artifactId) } : {}) };
  },
  'conversations.artifacts.save': async ({ cid, artifactId, mode, recovery }, ctx) => {
    if (!safeId(cid)) throw new Error('invalid cid');
    if (mode !== undefined && !['new','update','auto'].includes(mode)) throw new Error('invalid save mode');
    const r = await savedApps.saveFromArtifact(ctx.userId, String(cid), String(artifactId || ''), mode || 'auto',recovery);
    if (r.ok === false && r.error === 'app_invalid_manifest') return _savedAppManifestFailure(r);
    if (!r.ok) return { ok: false, code: (r as { error: string }).error };
    return { ok: true, id: (r as { id: string }).id, title: (r as { title: string }).title };
  },

  'conversations.artifacts.dataImpact': async ({cid,artifactId},ctx)=>savedApps.appDataImpact(ctx.userId,String(cid),String(artifactId)),
  'conversations.artifacts.exportData': async ({cid,artifactId,appId},ctx)=>{
    const impact=await savedApps.appDataImpact(ctx.userId,String(cid),String(artifactId));if(!impact.ok)return impact;
    if(appId!==undefined&&impact.appId!==appId)return {ok:false,code:'app_edit_conflict'};
    const result=await dialog.showSaveDialog({defaultPath:'app-data.sqlite',filters:[{name:'SQLite',extensions:['sqlite']}]});
    if(result.canceled||!result.filePath)return {ok:true,canceled:true};if(users.getActiveUserId()!==ctx.userId)return {ok:false,code:'E_CLOSED'};
    return savedApps.exportAppData(ctx.userId,String(cid),String(artifactId),result.filePath,impact.appId);
  },

  'savedApps.dataImpactFromPath': async (payload,ctx)=>{
    const source=await _savedAppRecoverySource(ctx.userId,payload);
    return savedApps.appDataImpact(ctx.userId,String(payload?.cid||''),source);
  },
  'savedApps.exportDataFromPath': async (payload,ctx)=>{
    const source=await _savedAppRecoverySource(ctx.userId,payload);
    const cid=String(payload?.cid||'');
    const impact=await savedApps.appDataImpact(ctx.userId,cid,source);
    if(!impact.ok)return impact;
    if(payload?.appId!==impact.appId)return {ok:false,code:'app_edit_conflict'};
    const result=await dialog.showSaveDialog({defaultPath:'app-data.sqlite',filters:[{name:'SQLite',extensions:['sqlite']}]});
    if(result.canceled||!result.filePath)return {ok:true,canceled:true};
    if(users.getActiveUserId()!==ctx.userId)return {ok:false,code:'E_CLOSED'};
    const current=await _savedAppRecoverySource(ctx.userId,payload);
    return savedApps.exportAppData(ctx.userId,cid,current,result.filePath,impact.appId);
  },

  'savedApps.inspectBundleFromPath': async (payload, ctx) => {
    const target = payload?.path;
    if (typeof target !== 'string' || !target) throw new Error('missing path');
    const norm = path.resolve(target);
    if (!await _isAllowedFileActionPath(ctx.userId, payload, norm)) {
      if (await _isAllowedPreviewFilePath(ctx.userId, payload, norm)) return { canSave: false };
      throw new Error('path is outside the user workspace');
    }
    const inspected = await savedApps.inspectBundleFromPath(norm, {
      fenceRoots: await _ipcFileSandboxAllowedRoots(ctx.userId, payload),
    });
    return inspected.ok && inspected.canSave ? {...inspected,target:await savedApps.getSaveTargetForDisplay(ctx.userId,String(payload?.cid || ''),{rootDir:inspected.rootDir})} : inspected;
  },

  'savedApps.saveFromPath': async (payload, ctx) => {
    if (payload?.mode !== undefined && !['new','update','auto'].includes(payload.mode)) throw new Error('invalid save mode');
    const target = payload?.path;
    if (typeof target !== 'string' || !target) throw new Error('missing path');
    const norm = path.resolve(target);
    if (!await _isAllowedFileActionPath(ctx.userId, payload, norm)) {
      throw new Error('path is outside the user workspace');
    }
    const r = await savedApps.saveFromPath(ctx.userId, norm, {
      title: payload?.title,
      sourceCid: payload?.cid,
      mode: payload?.mode || 'auto',
      recovery: payload?.recovery,
      fenceRoots: await _ipcFileSandboxAllowedRoots(ctx.userId, payload),
    });
    if (!r.ok && (r as { error?: string }).error === 'app_bundle_root') return r;
    if (r.ok === false && ['app_edit_data_migration', 'app_edit_entry_missing', 'app_edit_entry_mismatch'].includes(r.error)) {
      return { ok: false, code: r.error };
    }
    if (r.ok === false && r.error === 'app_invalid_manifest') return _savedAppManifestFailure(r);
    if (!r.ok) { const code = (r as { error?: string }).error || 'app_save_failed'; throw Object.assign(new Error(code), { code }); }
    return r;
  },

  // ── Saved apps ("My Apps" — user-kept copies of create_artifact bundles) ──
  // First paint reads disk only. Presentation is not authority: opening, editing,
  // sharing and deletion still resolve the app type at their owning boundaries.
  'savedApps.list': async (payload, ctx) => {
    // A failed upgrade must not hide the last working local applications.
    try { await builtinApps.syncBuiltinApps(ctx.userId, () => users.getActiveUserId() === ctx.userId); }
    catch (error) { log.warn('built-in app refresh deferred', {error:logErrorSummary(error)}); }
    if (users.getActiveUserId() !== ctx.userId) throw Object.assign(new Error('account_changed'), {code:'E_CLOSED'});
    const unavailableAppIds: string[] = [];
    const onUnavailable = (appId: string) => { unavailableAppIds.push(appId); };
    const apps = payload?.localOnly === true ? savedApps.listSavedApps(ctx.userId, onUnavailable)
      : await savedApps.listResolvedSavedApps(ctx.userId, onUnavailable);
    const platformApps = builtinApps.listBuiltinApps(ctx.userId, onUnavailable);
    if (unavailableAppIds.length) log.warn('application listing partially unavailable', { count: unavailableAppIds.length });
    return { apps, builtinApps: platformApps, ...(unavailableAppIds.length ? { unavailableAppIds } : {}) };
  },
  'savedApps.openExternal': async ({ appId }, ctx) => {
    const r = savedApps.resolveSavedAppIndex(ctx.userId, String(appId || ''));
    if (!r.ok) throw new Error((r as { error?: string }).error || 'app not found');
    const absPath = (r as { absPath: string }).absPath;
    const err = await shell.openPath(absPath);
    if (err) throw new Error(err);
    return { ok: true, path: absPath };
  },
  'savedApps.openInApp': async ({ appId }, ctx) => {
    return webAppInvokeHandlers['webApps.open']({ source: { appId } }, ctx);
  },
  'previewWindows.open': async (payload, ctx) => previewWindows.openPreview(
    ctx.userId, ctx.sender, payload, (source, target) => _canFollowMarkdownPreviewLink(ctx.userId, source, target),
  ),
  'previewWindows.initialize': async (_payload, ctx) => previewWindows.initializePreview(ctx.userId, ctx.sender),
  'previewWindows.ready': async (_payload, ctx) => { previewWindows.readyPreview(ctx.userId, ctx.sender); return {}; },
  'previewWindows.replace': async (payload, ctx) => (await previewWindows.replacePreview(ctx.userId, ctx.sender, payload.accepted)) || {},
  'previewWindows.setDirty': async (payload, ctx) => { previewWindows.setPreviewDirty(ctx.userId, ctx.sender, payload.dirty); return {}; },
  'previewWindows.filesChanged': async (_payload, ctx) => { previewWindows.notifyPreviewFilesChanged(ctx.userId, ctx.sender); return {}; },
  'previewWindows.close': async (_payload, ctx) => { previewWindows.closePreview(ctx.userId, ctx.sender); return {}; },
  'previewWindows.requestOwner': async (payload, ctx) => previewWindows.requestPreviewOwner(ctx.userId, ctx.sender, payload),
  'previewWindows.resolveOwner': async (payload, ctx) => { previewWindows.resolvePreviewOwner(ctx.sender, payload); return {}; },
  // Open a saved app for editing — creates a fresh conversation with the
  // app's source bundled in as an `app-source.md` attachment. The renderer
  // navigates to it + pre-fills a draft.
  'savedApps.openForEditing': async ({ appId }, ctx) => {
    const r = await savedApps.openForEditing(ctx.userId, String(appId || ''));
    if ((r as { code?: string }).code === 'E_COMMERCIAL_REQUIRED') return r;
    if (!r.ok) throw new Error((r as { error?: string }).error || 'failed to open the app for editing');
    return {
      ok: true,
      conversation: (r as { conversation: unknown }).conversation,
      title: (r as { title: string }).title,
      sourceFileName: (r as { sourceFileName: string }).sourceFileName,
    };
  },
  'savedApps.rename': async ({ appId, title }, ctx) => {
    const r = savedApps.renameSavedApp(ctx.userId, String(appId || ''), title);
    if (!r.ok) { const code = (r as { error?: string }).error || 'app_rename_failed'; throw Object.assign(new Error(code), { code }); }
    return { ok: true, title: (r as { title: string }).title };
  },
  'savedApps.delete': async ({ appId }, ctx) => {
    if (builtinApps.isBuiltinAppId(String(appId || ''))) throw Object.assign(new Error('app_builtin_readonly'), {code:'app_builtin_readonly'});
    const batch = await recycleBin.createAppRecycleBatchForCloudEntry(
      ctx.userId,
      `cloud/saved_apps/${String(appId || '')}`,
      'saved_app',
    );
    let r: Awaited<ReturnType<typeof savedApps.deleteSavedApp>>;
    try { r = await savedApps.deleteSavedApp(ctx.userId, String(appId || '')); }
    catch { r = { ok: false, error: 'app_delete_failed' }; }
    if (!r.ok) {
      // Drop the duplicate only after complete rollback. A filesystem refusal
      // during rollback must retain the user's recovery copy.
      if (batch && !r.recoveryPending) {
        try { await recycleBin.deleteRecycleBatch(ctx.userId, batch.id); }
        catch (error) { log.warn('saved app recycle batch rollback failed', { error: logErrorRef(error) }); }
      }
      const code = (r as { error?: string }).error || 'app_delete_failed';
      throw Object.assign(new Error(code), { code });
    }
    return { ok: true };
  },

  // ── Agents ──
  'agents.list': async ({ summary } = {}) => {
    // `force` is a renderer-cache concern: callers may need a fresh payload,
    // but ordinary navigation must not delete the validated on-disk Agent
    // catalog and reopen every agent.json. Actual definition mutations,
    // marketplace reconcile and sync already invalidate the main cache at
    // their write boundary.
    return {
      agents: summary === true || summary === '1'
        ? await agents.listAgentSummaries()
        : await agents.listAgents(),
    };
  },

  'agents.get': async ({ agent_id }) => {
    if (!agents.isValidAgentId(agent_id)) throw new Error('invalid agent_id');
    const agent = await agents.getAgent(agent_id);
    if (!agent) throw new Error('agent not found');
    return { agent };
  },

  'agents.create': async ({ name = '', description = '', description_zh, description_en, workflow = '', icon, color, profile, runtime, category, output_format } = {}) => {
    return { agent: await agents.createCustomAgent({ name, description, description_zh, description_en, workflow, icon, color, profile, runtime, category, output_format }) };
  },


  'agents.update': async ({ agent_id, updates }) => {
    if (!agents.isValidAgentId(agent_id)) throw new Error('invalid agent_id');
    const data = await agents.updateCustomAgent(agent_id, updates || {});
    if (!data) throw new Error('agent not found or read-only');
    return { agent: data };
  },

  'agents.memory.add': async ({ agent_id, content }) => {
    if (!agents.isValidAgentId(agent_id)) throw new Error('invalid agent_id');
    return agents.addCustomAgentMemory(agent_id, String(content || ''));
  },

  'agents.memory.remove': async ({ agent_id, old_text }) => {
    if (!agents.isValidAgentId(agent_id)) throw new Error('invalid agent_id');
    return agents.removeCustomAgentMemory(agent_id, String(old_text || ''));
  },

  'agents.memory.update': async ({ agent_id, old_text, content }) => {
    if (!agents.isValidAgentId(agent_id)) throw new Error('invalid agent_id');
    return agents.updateCustomAgentMemory(agent_id, String(old_text || ''), String(content || ''));
  },

  'agents.delete': async ({ agent_id }, ctx) => {
    if (!agents.isValidAgentId(agent_id)) throw new Error('invalid agent_id');
    await recycleBin.createAppRecycleBatchForAgent(ctx.userId, agent_id);
    return { deleted: await agents.deleteCustomAgent(agent_id) };
  },

  // Per-user enable/disable toggle. enabled=true clears the override; both
  // builtin and custom agents are toggleable (it's a personal preference,
  // not a spec mutation). Returns the resolved state for the renderer to
  // confirm the new value.
  'agents.setEnabled': async ({ agent_id, enabled }) => {
    if (!agents.isValidAgentId(agent_id)) throw new Error('invalid agent_id');
    if (typeof enabled !== 'boolean') throw new Error('enabled must be boolean');
    agents.setAgentEnabledForActiveUser(agent_id, enabled);
    return { ok: true, enabled };
  },

  'agents.cliProjectDir.get': async ({ agent_id }, ctx) => {
    if (!agents.isValidAgentId(agent_id)) throw new Error('invalid agent_id');
    const info = await agents.getAgentCliProjectDirInfo(ctx.userId, agent_id);
    if (!info) throw new Error('agent not found');
    return { info };
  },

  'agents.cliProjectDir.set': async ({ agent_id, path: dirPath = '' }, ctx) => {
    if (!agents.isValidAgentId(agent_id)) throw new Error('invalid agent_id');
    if (typeof dirPath !== 'string') throw new Error('path must be string');
    const info = await agents.setAgentCliProjectDir(ctx.userId, agent_id, dirPath);
    if (!info) throw new Error('agent not found');
    return { info };
  },

  'agents.chat.history': async ({ agent_id, limit = 500 }, ctx) => {
    if (!agents.isValidAgentId(agent_id)) throw new Error('invalid agent_id');
    if (!(await agents.getAgent(agent_id))) throw new Error('agent not found');
    return { messages: await agents.getAgentChatMessages(ctx.userId, agent_id, limit) };
  },

  'agents.chat.clear': async ({ agent_id }, ctx) => {
    if (!agents.isValidAgentId(agent_id)) throw new Error('invalid agent_id');
    return { cleared: await agents.clearAgentChat(ctx.userId, agent_id) };
  },

  'agents.chat.send': async ({ agent_id, content, model_text, attachments }, ctx) => {
    if (!agents.isValidAgentId(agent_id)) throw new Error('invalid agent_id');
    const text = (content || '').trim();
    if (!text) throw new Error('empty message');
    const modelText = typeof model_text === 'string' ? model_text.trim() : '';
    const atts = Array.isArray(attachments) ? attachments.filter((n: any) => typeof n === 'string' && n) : [];
    return agents.sendToAgentEditChat(ctx.userId, agent_id, text, {
      ...(atts.length ? { attachments: atts } : {}),
      ...(modelText ? { modelText } : {}),
    });
  },

  // ── Skills ──
  'skills.list': async ({ force } = {}) => {
    if (force === true || force === '1') skills.clearSkillListCache();
    return { skills: await skills.listSkills() };
  },

  'skills.read': async ({ source, id, file = 'SKILL.md' }) => {
    if (source !== 'marketplace' && source !== 'builtin' && source !== 'custom') throw new Error('invalid source');
    if (!skills.isValidSkillId(id)) throw new Error('invalid skill id');
    return skills.readSkillFile(source, id, file);
  },

  'skills.writeFile': async ({ id, file, content }) => {
    if (!skills.isValidSkillId(id)) throw new Error('invalid skill id');
    if (!file) throw new Error('missing file');
    // Routes to custom in normal mode; in dev, built-in writes are accepted
    // and dual-write (src + data) via the dev module.
    const ok = await skills.writeSkillFileForEdit(id, file, content || '');
    if (!ok) throw new Error(t('errors.skill_write_failed'));
    return { written: true };
  },

  'skills.tree': async ({ source, id }) => {
    if (source !== 'marketplace' && source !== 'builtin' && source !== 'custom') throw new Error('invalid source');
    if (!skills.isValidSkillId(id)) throw new Error('invalid skill id');
    return skills.listSkillTree(source, id);
  },

  'skills.create': async ({ name, description, category }) => {
    return { skill: await skills.createCustomSkill(name, description || '', category || '') };
  },

  'skills.pickImportDir': async () => {
    // Runs in main; show a native directory picker attached to the focused
    // BrowserWindow so the dialog is modal to Orkas.
    const parent = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
    const opts: Electron.OpenDialogOptions = {
      properties: ['openDirectory'],
      defaultPath: _safeDialogDefaultPath(),
      title: t('dialog.choose_skill_source_directory'),
    };
    const res = parent
      ? await dialog.showOpenDialog(parent, opts)
      : await dialog.showOpenDialog(opts);
    if (res.canceled || !res.filePaths?.length) return { cancelled: true };
    return { cancelled: false, path: res.filePaths[0] };
  },

  'skills.createFromUrl': async ({ name, description, url }) => {
    const r = await skills.createFromUrl(name ?? null, description ?? null, String(url || ''));
    if (!r.ok) return r;
    return { skill: r.skill, skills: r.skills, seedModelText: r.seedModelText, seedMessage: r.seedMessage,
      importMetadataId: r.importMetadataId };
  },

  'skills.createFromDir': async ({ name, description, srcDir, force }) => {
    const r = await skills.createFromDir(name ?? null, description ?? null, String(srcDir || ''), { force: force === true });
    if (!r.ok) return r;
    return { skill: r.skill, skills: r.skills, seedModelText: r.seedModelText, seedMessage: r.seedMessage,
      importMetadataId: r.importMetadataId };
  },

  'skills.discardImportDraft': async ({ id, ownerId }, ctx) => {
    if (!skills.isValidSkillId(id)) throw new Error('invalid skill id');
    if (ownerId !== ctx.userId) return { discarded: false };
    return { discarded: await skills.discardImportDraftIfPristine(id, ctx.userId) };
  },

  'skills.update': async ({ id, updates, skipRename }) => {
    if (!skills.isValidSkillId(id)) throw Object.assign(new Error('invalid skill id'), { code: 'invalid_skill_id' });
    const data = await skills.updateCustomSkill(id, updates || {}, { skipRename: !!skipRename });
    if (!data) throw Object.assign(new Error('skill not found'), { code: 'missing_dir' });
    return { skill: data };
  },

  'skills.updateForEdit': async ({ id, updates }) => {
    if (!skills.isValidSkillId(id)) throw Object.assign(new Error('invalid skill id'), { code: 'invalid_skill_id' });
    const data = await skills.applySkillMetadataForEdit(id, updates || {});
    if (!data.ok) {
      return {
        ok: false,
        error: data.reason || 'skill not found or read-only',
        code: data.reason || (data.report?.ok === false ? 'quality_validation' : 'update_failed'),
        report: data.report,
      };
    }
    return {
      skill: { id: data.skillId, name: data.name },
      written: data.written,
      report: data.report,
    };
  },

  'skills.delete': async ({ id }, ctx) => {
    if (!skills.isValidSkillId(id)) throw new Error('invalid skill id');
    await recycleBin.createAppRecycleBatchForSkill(ctx.userId, id);
    return { deleted: await skills.deleteCustomSkill(id) };
  },

  // Per-user enable/disable toggle. Builtin and custom both toggleable (it's
  // a personal preference, not a spec mutation). Wrapper handles the
  // _invalidateSkillListCache + invalidateCoreAgentSkills chain so the next
  // runner build re-renders the skills system-prompt block.
  'skills.setEnabled': async ({ id, enabled }) => {
    if (!skills.isValidSkillId(id)) throw new Error('invalid skill id');
    if (typeof enabled !== 'boolean') throw new Error('enabled must be boolean');
    skills.setSkillEnabledForActiveUser(id, enabled);
    return { ok: true, enabled };
  },

  'skills.get': async ({ id }) => {
    if (!skills.isValidSkillId(id)) throw new Error('invalid skill id');
    const skill = await skills.getCustomSkill(id);
    if (!skill) throw new Error('skill not found');
    return { skill };
  },

  'skills.chat.history': async ({ id, limit = 500 }, ctx) => {
    if (!skills.isValidSkillId(id)) throw new Error('invalid skill id');
    if (!(await skills.getSkillForEdit(id))) throw new Error('skill not found');
    return { messages: await skills.getSkillChatMessages(ctx.userId, id, limit) };
  },

  'skills.chat.clear': async ({ id }, ctx) => {
    if (!skills.isValidSkillId(id)) throw new Error('invalid skill id');
    return { cleared: await skills.clearSkillChat(ctx.userId, id) };
  },

  'skills.chat.send': async ({ id, content, model_text, attachments, import_metadata_id }, ctx) => {
    if (!skills.isValidSkillId(id)) throw new Error('invalid skill id');
    if (import_metadata_id !== undefined) throw new Error(t('process.skill.final_no_changes'));
    const text = (content || '').trim();
    if (!text) throw new Error('empty message');
    const modelText = typeof model_text === 'string' ? model_text.trim() : '';
    const atts = Array.isArray(attachments) ? attachments.filter((n: any) => typeof n === 'string' && n) : [];
    return skills.sendToSkillChat(ctx.userId, id, text, {
      ...(atts.length ? { attachments: atts } : {}),
      ...(modelText ? { modelText } : {}),
    });
  },

  // ── Marketplace ──
  // Listing + detail + install endpoints hit the public Server catalog; categories are served
  // from the local biz cache when callers pass `local_only`, otherwise refreshed on stale cache.
  'marketplace.categories': async (opts = {}) => ({
    list: await marketplaceBiz.getMarketplaceCategories({
      localOnly: !!opts.local_only,
      forceRefresh: !!opts.force_refresh,
    }),
  }),

  'marketplace.listAgents': async (opts = {}) => marketplace.listMarketplaceAgents(opts),

  'marketplace.listSkills': async (opts = {}) => marketplace.listMarketplaceSkills(opts),

  // Curated open-source projects catalog (read-only). Returns { list, total, categories }.
  'marketplace.listProjects': async (opts = {}) => marketplace.listMarketplaceProjects(opts),

  // Detail endpoints (cache-first) — used by the marketplace panel's detail view to render
  // full content. Caller passes the list-row's (version, freshness timestamp) so we can short-circuit
  // on a hot cache. Sweep is invoked once per openMarketplace at the entry point.
  'marketplace.detailAgent': async ({ id, version, published_at, updated_at, min_app_version, minAppVersion, min_version, minVersion, min_pc_version, minPcVersion }) => {
    id = requireMarketplaceId(id);
    if (typeof version !== 'string' || typeof published_at !== 'number') {
      throw new Error('version + published_at required');
    }
    return marketplace.getAgentDetail(id, {
      version, published_at,
      ...(typeof updated_at === 'number' ? { updated_at } : {}),
      ...(typeof min_app_version === 'string' ? { min_app_version } : {}),
      ...(typeof minAppVersion === 'string' ? { minAppVersion } : {}),
      ...(typeof min_version === 'string' ? { min_version } : {}),
      ...(typeof minVersion === 'string' ? { minVersion } : {}),
      ...(typeof min_pc_version === 'string' ? { min_pc_version } : {}),
      ...(typeof minPcVersion === 'string' ? { minPcVersion } : {}),
    });
  },

  'marketplace.detailSkill': async ({ id, version, published_at, updated_at, min_app_version, minAppVersion, min_version, minVersion, min_pc_version, minPcVersion }) => {
    id = requireMarketplaceId(id);
    if (typeof version !== 'string' || typeof published_at !== 'number') {
      throw new Error('version + published_at required');
    }
    return marketplace.getSkillDetail(id, {
      version, published_at,
      ...(typeof updated_at === 'number' ? { updated_at } : {}),
      ...(typeof min_app_version === 'string' ? { min_app_version } : {}),
      ...(typeof minAppVersion === 'string' ? { minAppVersion } : {}),
      ...(typeof min_version === 'string' ? { min_version } : {}),
      ...(typeof minVersion === 'string' ? { minVersion } : {}),
      ...(typeof min_pc_version === 'string' ? { min_pc_version } : {}),
      ...(typeof minPcVersion === 'string' ? { minPcVersion } : {}),
    });
  },

  'marketplace.installAgent': async ({ id, name, version, published_at, updated_at, min_app_version, minAppVersion, min_version, minVersion, min_pc_version, minPcVersion, force }) => {
    id = requireMarketplaceId(id);
    if (typeof version !== 'string' || typeof published_at !== 'number') {
      throw new Error('version + published_at required');
    }
    return marketplace.installMarketplaceAgent(id, {
      version, published_at,
      ...(typeof updated_at === 'number' ? { updated_at } : {}),
      ...(typeof min_app_version === 'string' ? { min_app_version } : {}),
      ...(typeof minAppVersion === 'string' ? { minAppVersion } : {}),
      ...(typeof min_version === 'string' ? { min_version } : {}),
      ...(typeof minVersion === 'string' ? { minVersion } : {}),
      ...(typeof min_pc_version === 'string' ? { min_pc_version } : {}),
      ...(typeof minPcVersion === 'string' ? { minPcVersion } : {}),
    }, { force: force === true, name: typeof name === 'string' ? name : undefined });
  },

  'marketplace.installSkill': async ({ id, name, version, published_at, updated_at, min_app_version, minAppVersion, min_version, minVersion, min_pc_version, minPcVersion, force }) => {
    id = requireMarketplaceId(id);
    if (typeof version !== 'string' || typeof published_at !== 'number') {
      throw new Error('version + published_at required');
    }
    return marketplace.installMarketplaceSkill(id, {
      version, published_at,
      ...(typeof updated_at === 'number' ? { updated_at } : {}),
      ...(typeof min_app_version === 'string' ? { min_app_version } : {}),
      ...(typeof minAppVersion === 'string' ? { minAppVersion } : {}),
      ...(typeof min_version === 'string' ? { min_version } : {}),
      ...(typeof minVersion === 'string' ? { minVersion } : {}),
      ...(typeof min_pc_version === 'string' ? { min_pc_version } : {}),
      ...(typeof minPcVersion === 'string' ? { minPcVersion } : {}),
    }, { force: force === true, name: typeof name === 'string' ? name : undefined });
  },

  // Uninstall is non-dev: wipes the local install copy + manifest entry. Does NOT touch the
  // server row (`marketplace_dev.deleteMarketplace*` does that, dev-only).
  'marketplace.uninstallAgent': async ({ id }) => {
    id = requireMarketplaceId(id);
    return marketplace.uninstallMarketplaceAgent(id);
  },

  'marketplace.uninstallSkill': async ({ id }) => {
    id = requireMarketplaceId(id);
    return marketplace.uninstallMarketplaceSkill(id);
  },

  // Entry-point housekeeping for the marketplace panel: sweep stale + over-sized cache entries.
  // Cheap (O(N entries) stat), so it's safe to call once per openMarketplace from the renderer.
  'marketplace.sweepCache': async () => ({ bytes_freed: await marketplaceCache.sweepIfNeeded() }),

  // Renderer queries this once at startup to learn the current reconcile state, then subscribes
  // to push-events `marketplace:reconcile-status` for in-flight progress. See main/index.ts
  // boot wiring + features/marketplace_reconcile.ts::subscribeReconcileStatus.
  'marketplace.reconcileStatus': async () => marketplaceReconcile.getReconcileStatus(),

  // Persistent listing-grid cache so cold starts don't show a blank panel. Renderer hydrates
  // from this on `openMarketplace` and writes back after every fresh /list response. See
  // `marketplace_cache.ts::{getListingsCache,setListingsCache}`.
  'marketplace.getListingsCache': async () => marketplaceCache.getListingsCache(),

  'marketplace.setListingsCache': async ({ entries }) => {
    if (!entries || typeof entries !== 'object') throw new Error('entries required');
    await marketplaceCache.setListingsCache(entries);
    return { ok: true as const };
  },

  'marketplace.mergeListingsCache': async ({ entries }) => {
    if (!entries || typeof entries !== 'object') throw new Error('entries required');
    await marketplaceCache.mergeListingsCache(entries);
    return { ok: true as const };
  },

  // Detail-page file viewer (skill kind only — agent payload is fully in the detail response).
  'marketplace.cacheSkillFiles': async ({ id }) => {
    id = requireMarketplaceId(id);
    return { list: await marketplaceCache.listSkillCacheFiles(id) };
  },

  'marketplace.cacheSkillRead': async ({ id, file }) => {
    id = requireMarketplaceId(id);
    if (!file || typeof file !== 'string') throw new Error('file required');
    const content = await marketplaceCache.readSkillCacheFile(id, file);
    return { content: content || '' };
  },

  // ── Global recycle bin (sync tombstones + in-app deletes) ──
  'recycle.list': async (_payload, ctx) => ({
    batches: await recycleBin.listRecycleBatches(ctx.userId),
  }),

  'recycle.restore': async ({ id }, ctx) => {
    const res = await recycleBin.restoreRecycleBatch(ctx.userId, String(id || ''));
    if (!res.batch) throw _codedError('recycle_batch_not_found');
    const changedPaths = new Set([...res.restored_paths, ...res.reactivated_paths]);
    // Refresh existing files too, so a retry can repair stale local indexes.
    const refreshPaths = new Set([...changedPaths, ...res.skipped_paths]);
    await _afterRecycleRestore(ctx, [...refreshPaths]);
    return {
      ok: true,
      changed: changedPaths.size,
      restored: res.restored_paths.length,
      skipped: res.skipped_paths.length,
      reactivated: res.reactivated_paths.length,
      failed: res.failed_paths.length,
      restored_paths: res.restored_paths,
      skipped_paths: res.skipped_paths,
      failed_paths: res.failed_paths,
      reactivated_paths: res.reactivated_paths,
    };
  },

  'recycle.delete': async ({ id }, ctx) => {
    const { deleted } = await recycleBin.deleteRecycleBatch(ctx.userId, String(id || ''));
    return { deleted };
  },

  // ── Cache (clearable umbrella under `<uid>/local/cache/<bucket>/`) ──
  'cache.listClearable': async (_payload, ctx) => ({
    list: await cacheClearable.listClearableBuckets(ctx.userId),
  }),

  'cache.clearBucket': async ({ name }, ctx) => {
    if (!name || typeof name !== 'string') throw new Error('name required');
    return { bytes_freed: await cacheClearable.clearBucket(ctx.userId, name) };
  },

  'cache.clearAll': async (_payload, ctx) => ({
    bytes_freed: await cacheClearable.clearAllClearable(ctx.userId),
  }),

  // ── Contexts (user-owned directory tree; vectorized via kb_indexer) ──
  'contexts.tree': async () => ({ tree: await contexts.listContextsTree() }),

  'contexts.read': async ({ path, preview }) => {
    return contexts.readContextFile(path || '', preview === true || preview === 'true');
  },

  'contexts.index': async () => ({
    markdown: await contexts.getContextIndexMarkdown(),
    entries: await contexts.getContextIndexEntries(),
  }),

  // Create / overwrite a text file (md/txt/json/...).
  'contexts.write': async ({ path, content }) => {
    return contexts.writeContextFile(path || '', content || '');
  },

  'contexts.attachToDraft': async ({ cid, relPath, displacedNames } = {}, ctx) => {
    let stage = 'input_validation';
    try {
      if (typeof cid !== 'string' || !cid) throw new Error('missing cid');
      if (typeof relPath !== 'string' || !relPath.trim()) throw new Error('missing relPath');
      stage = 'source_resolve';
      const absPath = contexts.resolveContextFileAbsPath(relPath);
      stage = 'attachment_import';
      const imported = await chatAttachments.importAttachmentFromPath(ctx.userId, cid, absPath, undefined, displacedNames);
      if (!imported.ok) throw Object.assign(new Error((imported as { error?: string }).error || 'attach_failed'), { failure_kind: fileFailureKind(imported) });
      return { info: imported.info };
    } catch (error) {
      const normalized = normalizeAppError(error);
      const rawCode = (error as { code?: unknown })?.code;
      const failureKind = fileFailureKind(error);
      const code = typeof rawCode === 'number' ? rawCode
        : typeof rawCode === 'string' && rawCode ? (/^\d+$/.test(rawCode.trim()) ? Number(rawCode.trim()) : rawCode) : normalized.code;
      return { ok: false, ...normalized, code, failure_stage: stage, failure_kind: failureKind };
    }
  },

  // Edit an existing text file (refuses to create).
  'contexts.update': async ({ path, content, editRevision }) => {
    if (typeof editRevision !== 'string' || !editRevision) return { ok: false, error: FILE_EDIT_CONFLICT };
    return contexts.updateContextFile(path || '', content || '', editRevision);
  },

  // Save an uploaded file (binary-safe: pdf / docx / image / text). The shim
  // encodes the target path in the `X-Filename` header and turns it into
  // `name` on this side; payload may also arrive with an explicit `path`
  // (direct programmatic callers). `data` is base64 (renderer can't cross
  // contextBridge with Buffer).
  'contexts.upload': async (payload) => {
    const target = payload?.path || payload?.name || '';
    const data = payload?.data;
    if (typeof data === 'string' && data.length > 12 * 1024 * 1024) {
      return { ok: false, error: 'large uploads require path-based import', code: 'E_IMPORT_PATH_REQUIRED' };
    }
    const buf = typeof data === 'string' ? Buffer.from(data, 'base64') : Buffer.from(data || []);
    return contexts.uploadContextFile(target, buf);
  },

  'contexts.pickAndUpload': async ({ targetDir } = {}) => {
    const picked = await _pickLocalFiles('Choose files', CONTEXT_PICK_EXTENSIONS, true, /* seedWorkspaceOnFirstOpen */ true);
    if (!picked.length) return { cancelled: true, files: [] };
    const results = [];
    for (const filePath of picked) {
      const name = path.basename(filePath);
      const ext = path.extname(name).toLowerCase();
      let bytes = 0;
      try { bytes = fs.statSync(filePath).size; } catch { bytes = 0; }
      try {
        const target = _targetInDir(targetDir, name);
        if (contexts.hasHiddenContextPathSegment(target)) {
          results.push({ ok: false, name, target, bytes, ext, reason: 'hidden' });
          continue;
        }
        if (!contexts.isSupportedContextFileName(target)) {
          results.push({ ok: false, name, target, bytes, ext, reason: 'ext' });
          continue;
        }
        const res = await contexts.importContextFileFromPath(target, filePath);
        results.push({ name, target, bytes, ext, ...res });
      } catch (err) {
        results.push({ ok: false, name, bytes, ext, error: (err as Error)?.message || String(err) });
      }
    }
    return { cancelled: false, files: results };
  },

  'contexts.mkdir': async ({ path }) => {
    return contexts.createContextDir(path || '');
  },

  'contexts.rename': async ({ src, dst }) => {
    return contexts.renameContextEntry(src || '', dst || '');
  },

  'contexts.delete': async ({ path }, ctx) => {
    await recycleBin.createAppRecycleBatchForCloudEntry(
      ctx.userId,
      `cloud/contexts/${path || ''}`,
      'context',
    );
    return contexts.deleteContextTarget(path || '');
  },

  // Read an image file's bytes for inline viewer display.
  'contexts.officeHtml': async ({ path }) => {
    return contexts.readContextOfficeHtml(path || '');
  },

  'contexts.image': async ({ path }) => {
    return contexts.readContextImage(path || '');
  },

  // Render a .docx as HTML (via mammoth) for the inline preview pane.
  'contexts.docxHtml': async ({ path }) => {
    return contexts.readContextDocxHtml(path || '');
  },

  // Reveal a Library file in the OS file manager.
  'contexts.reveal': async ({ path }) => {
    return contexts.showContextFileInSystem(path || '');
  },

  // ── Library import compatibility layer ──
  // First migration step for the unified "Library" product surface. Produced
  // files import into the current project's file pool when the cid belongs to
  // a project; otherwise they import into the global contexts tree. Future
  // work will replace both backends with a single scope-aware library module.
  'library.importProduced': async (payload, ctx) => {
    return _importProducedToLibrary(payload, ctx);
  },

  'library.writeText': async (payload, ctx) => {
    return _writeTextToLibrary(payload, ctx);
  },

  // ── Knowledge base (vector store) ──
  // Snapshot of what's in `kb_files`: status summary + per-file rows.
  // Renderer subscribes to the `kb.events` stream (below) for incremental
  // updates; this endpoint is the initial-load / full-refresh fetch.
  'kb.status': async (_payload, ctx) => {
    const summary = kbVector.statusSummary(ctx.userId);
    const files = kbVector.listFiles(ctx.userId).map((r) => ({
      path: r.rel_path,
      kind: r.kind,
      status: r.status,
      chunks: r.chunks,
      bytes: r.bytes,
      mtime: r.mtime,
      error: r.error || undefined,
    }));
    return { summary, files };
  },

  // Force a disk-vs-db reconcile pass. Useful after users drop files into
  // contexts/ via Finder, or when vector.db is swapped out by sync and the
  // UI wants to catch up without restarting the app.
  'kb.reconcile': async (_payload, ctx) => {
    const r = await kbIndexer.reconcile(ctx.userId);
    return { result: r };
  },

  // Re-enqueue a single file (typically the UI's "reprocess" button after
  // a failed extraction).
  'kb.reprocess': async ({ path }, ctx) => {
    if (typeof path !== 'string' || !path) throw new Error('path required');
    kbIndexer.enqueue(ctx.userId, path, 'upsert');
    return { ok: true, path };
  },

  // ── Global search (knowledge base + chat history) ──
  'search.status': async (_payload, ctx) => search.searchIndexStatus(ctx.userId),
  'search.global': async ({ query, limit, scope, projectId, includeLibraryContent, includeChatSnippets }, ctx) => {
    return search.searchAll(ctx.userId, query || '', {
      limit: typeof limit === 'number' ? limit : 30,
      scope: scope || 'all',
      includeLibraryContent: includeLibraryContent !== false,
      includeChatSnippets: includeChatSnippets !== false,
      ...(typeof projectId === 'string' && safeId(projectId) ? { projectId } : {}),
    });
  },

  // ── UI language & locale tables (renderer i18n) ──
  'config.getLanguage': async () => ({ language: appConfig.getLanguage() }),
  'config.setLanguage': async ({ language }) => {
    if (!isLang(language)) throw new Error(`unsupported language: ${String(language)}`);
    const next = appConfig.setLanguage(language);
    return { language: next };
  },
  'config.getLocales': async () => ({ tables: getRendererTables() }),

  'openSourceSupport.record': async (payload, ctx) => {
    const { recordOpenSourceSupport } = await import('../features/open_source_support');
    await recordOpenSourceSupport(payload, ctx.userId);
  },

  'prefs.getChatLinkBrowser': async (_args, ctx) => ({ browser: appConfig.getChatLinkBrowser(ctx.userId) }),
  'prefs.setChatLinkBrowser': async ({ browser }, ctx) => ({ browser: appConfig.setChatLinkBrowser(ctx.userId, browser) }),
  'prefs.getTodoGrouping': async (_args, ctx) => ({ grouping: appConfig.getTodoGrouping(ctx.userId) }),
  'prefs.setTodoGrouping': async ({ grouping }, ctx) => ({ grouping: appConfig.setTodoGrouping(ctx.userId, grouping) }),

  // Avatar catalog (icons + colors + commander default) — single source of
  // truth lives in src/main/data/avatars.json. The renderer fetches once at
  // startup, then uses its local cache.
  'avatars.getCatalog': async () => ({ catalog: avatars.getCatalog() }),

  // Commander display/profile catalog. Static localized content lives in
  // src/main/data/commander.json; mutable state (avatar, memory, stats) is
  // stored separately.
  'commander.getProfile': async () => ({ profile: commanderProfile.getProfile() }),
  'commander.runtimeStats.get': async (_payload, ctx) => ({
    runtime_stats: await commanderRuntimeStats.readCommanderRuntimeStats(ctx.userId),
  }),

  // Device-local lifecycle settings are restricted to owned main renderers.
  'desktop.getStartup': async (_payload, ctx) => {
    if (!getDesktopWindowController()?.owns(ctx.sender)) return { ok: false, code: 'E_IPC_SENDER' };
    return startupOperation(() => ({ startup: getLoginStartup().read() }));
  },
  'desktop.setStartup': async ({ enabled }, ctx) => {
    if (!getDesktopWindowController()?.owns(ctx.sender)) return { ok: false, code: 'E_IPC_SENDER' };
    if (typeof enabled !== 'boolean') return { ok: false, code: 'E_STARTUP_INPUT' };
    return startupOperation(() => ({ startup: getLoginStartup().setEnabled(enabled) }));
  },
  'desktop.claimStartupPrompt': async (_payload, ctx) => {
    if (!getDesktopWindowController()?.owns(ctx.sender)) return { ok: false, code: 'E_IPC_SENDER' };
    return startupOperation(async () => ({ id: await getLoginStartup().claimPrompt(ctx.sender.id, ctx.userId) }));
  },
  'desktop.markStartupPromptShown': async ({ id }, ctx) => {
    if (!getDesktopWindowController()?.owns(ctx.sender)) return { ok: false, code: 'E_IPC_SENDER' };
    return startupOperation(() => ({ shown: getLoginStartup().markPromptShown(ctx.sender.id, ctx.userId, id) }));
  },
  'desktop.releaseStartupPrompt': async (_payload, ctx) => {
    if (!getDesktopWindowController()?.owns(ctx.sender)) return { ok: false, code: 'E_IPC_SENDER' };
    return startupOperation(() => { getLoginStartup().releasePrompt(ctx.sender.id); return {}; });
  },
  'desktop.openStartupSettings': async (_payload, ctx) => {
    if (!getDesktopWindowController()?.owns(ctx.sender)) return { ok: false, code: 'E_IPC_SENDER' };
    if (!getLoginStartup().read().available) return { ok: false, code: 'E_STARTUP_UNAVAILABLE' };
    return startupOperation(async () => {
      await shell.openExternal(process.platform === 'darwin' ? 'x-apple.systempreferences:com.apple.LoginItems-Settings.extension' : 'ms-settings:startupapps');
      return {};
    });
  },
  // Commander avatar preference uses the catalog token allow-list.
  'prefs.getCommanderAvatar': async () => ({ avatar: appConfig.getCommanderAvatar() }),
  'prefs.setCommanderAvatar': async ({ icon, color }) => {
    const avatar = appConfig.setCommanderAvatar({ icon, color });
    return { avatar };
  },

  // Metacognition-level agent self-evolution toggle. Stored at
  // preferences.json::metacognition_enabled; the actual gate's single
  // source of truth is features/metacognition.isFeatureEnabled (with the
  // env kill switch on top). The env var `ORKAS_METACOGNITION='0'` always
  // overrides the UI setting.
  'prefs.getMetacognition': async () => ({
    enabled: appConfig.getMetacognitionEnabled(),
    envForcedOff: process.env.ORKAS_METACOGNITION === '0',
  }),
  'prefs.setMetacognition': async ({ enabled }) => {
    const next = appConfig.setMetacognitionEnabled(!!enabled);
    return { enabled: next };
  },

  // Native task-terminal notifications. Missing preference means enabled;
  // only an explicit false suppresses the main-process notification outlet.
  'prefs.getTaskNotifications': async () => ({
    enabled: appConfig.getTaskNotificationsEnabled(),
    permission: await notificationPermissions.getSystemNotificationPermission(),
  }),
  'prefs.setTaskNotifications': async ({ enabled }) => {
    const previous = appConfig.getTaskNotificationsEnabled();
    const next = appConfig.setTaskNotificationsEnabled(!!enabled);
    taskUnreadTray.refreshTaskUnreadTray();
    // Preference persistence must not wait for the platform permission probe.
    // On Windows that probe launches PowerShell and can take several seconds
    // under load. Settings already refreshes OS permission independently on
    // load and focus, so keep this mutation responsive and return the saved
    // preference immediately.
    log.info('task notification preference changed', {
      previous_enabled: previous,
      enabled: next,
      platform: process.platform,
    });
    return { enabled: next };
  },
  'prefs.openTaskNotificationSettings': async () => ({
    opened: await notificationPermissions.openSystemNotificationSettings(),
  }),

  // ── Auth / model config (settings page) ──
  'auth.listProviders': async () => auth.listProviders(),
  'auth.listModels': async ({ provider }) => auth.listModels(provider),
  'auth.addApiKey': async ({ provider, apiKey, label }) => auth.addApiKey(provider, apiKey, label),
  'auth.addApiKeyEntry': async ({ provider, model, apiKey, label }) => (
    auth.addApiKeyEntry(provider, model, apiKey, label)
  ),
  'auth.addCustomModelEntry': async (
    { label, protocol, baseUrl, model, apiKey, contextWindow, maxTokens, supportsVision },
  ) => auth.addCustomModelEntry({
    label,
    protocol,
    baseUrl,
    model,
    apiKey,
    contextWindow,
    maxTokens,
    supportsVision,
  }),
  // Legacy alias; renderer migrated to auth.addApiKey.
  'auth.saveApiKey': async ({ provider, apiKey, label }) => auth.saveApiKey(provider, apiKey, label),
  'auth.renameProfile': async ({ profileId, label }) => auth.renameProfile(profileId, label),
  'auth.removeCredential': async ({ profileId }) => auth.removeCredential(profileId),
  'auth.testConnection': async ({ provider, model, profileId }) => auth.testConnection(provider, model, profileId),
  'auth.getConfig': async () => auth.getConfig(),
  'auth.hasConfiguredModel': async () => auth.hasConfiguredModelAsync(),
  // OAuth flow — startOAuth kicks off a background login; renderer polls
  // via pollOAuthFlow, feeds prompt answers via submitOAuthInput.
  'auth.startOAuth':       async ({ provider, label }) => auth.startOAuth(provider, label),
  'auth.pollOAuthFlow':    async ({ flowId }) => auth.pollOAuthFlow(flowId),
  'auth.submitOAuthInput': async ({ flowId, value }) => auth.submitOAuthInput(flowId, value),
  'auth.cancelOAuthFlow':  async ({ flowId }) => auth.cancelOAuthFlow(flowId),
  // Open a URL in the user's default browser (OAuth flow uses this so the
  // consent page renders where the user is already logged in).
  'auth.openExternal':     async ({ url }) => auth.openExternalUrl(url),
  // Priority list (entries) — ordered (provider, model, profile) tuples.
  'auth.getAgentModel': async ({ agentId }, ctx) => ({
    selection: await auth.getAgentModel(ctx.userId, agentId),
  }),
  'auth.setAgentModel': async ({ agentId, selection }, ctx) => {
    if (typeof agentId !== 'string' || !agentId.trim()) throw new Error('agent required');
    if (agentId !== 'commander') {
      const agent = await agents.getAgent(agentId);
      if (!agent || agent.runtime?.kind === 'cli') throw new Error('agent not available');
    }
    return { selection: await auth.setAgentModel(ctx.userId, agentId, selection) };
  },
  'auth.getEntryThinking': async ({ entryId, agentModel }, ctx) => auth.getEntryThinking(ctx.userId, entryId, agentModel),
  'auth.setEntryThinking': async ({ entryId, model, level }, ctx) => auth.setEntryThinking(ctx.userId, entryId, model, level),
  'auth.listEntries':     async ({ includeUnavailable } = {}) => (
    auth.listEntries({ includeUnavailable: !!includeUnavailable })
  ),
  'auth.listComposerEntries': async () => auth.listComposerEntries(),
  'auth.addEntry':        async ({ provider, model, profileId }) => auth.addEntry({ provider, model, profileId }),
  'auth.removeEntry':     async ({ entryId }) => auth.removeEntry(entryId),
  'auth.reorderEntries':  async ({ orderedIds }) => auth.reorderEntries(orderedIds || []),
  'auth.selectEntry':     async ({ entryId, model }) => auth.selectEntry(entryId, model),
  'auth.updateEntryModel':async ({ entryId, model }) => auth.updateEntryModel(entryId, model),

  // ── Orkas public API key quick setup (open-source build only) ──
  'orkasApi.configureAll': async ({ apiKey }) => auth.configureAllOrkasApiServices(apiKey),
  'orkasApi.getStatus': async () => auth.getOrkasApiCredentialStatus(),
  'voiceInput.status': async () => voiceInput.getVoiceStatus(),
  'voice.status': async () => voiceInput.getVoiceStatus(),
  'voice.createSession': async () => voiceInput.createVoiceSession(),
  'voice.ensureMicrophoneAccess': async () => voiceInput.ensureMicrophoneAccess(),
  'orkasApi.save': async ({ apiKey }, ctx) => {
    const credential = auth.prepareOrkasApiCredential(apiKey);
    const previousKey = auth.getOrkasApiKey();
    if (previousKey && previousKey !== credential.key) {
      await removeApiKeyConnectorsForCredentialChange(ctx.userId);
    }
    return auth.saveOrkasApiCredential(credential);
  },
  'orkasApi.remove': async (_payload, ctx) => {
    await removeApiKeyConnectorsForCredentialChange(ctx.userId);
    return auth.removeOrkasApiCredential();
  },

  // ── Image-generation API key (independent from chat entries) ──
  // `list` strips raw apiKey and replaces it with `apiKeyMasked` so
  // renderer never sees the full key (parity with chat entries' `profileMasked`).
  'imageAuth.list':     async () => ({
    ok: true,
    providers: imageAuth.flattenImageProviderOptions(imageAuth.listImageProviderOptions()),
    profiles: imageAuth.listImageProfiles().map((p) => ({
      id: p.id,
      provider: p.provider,
      model: p.model || imageAuth.listImageModelOptions(p.provider)[0]?.id || '',
      label: p.label,
      createdAt: p.createdAt,
      apiKeyMasked: auth.maskKey(p.apiKey),
    })),
  }),
  'imageAuth.add':      async ({ provider, model, apiKey, label }) => imageAuth.addImageProfile({ provider, model, apiKey, label }),
  'imageAuth.remove':   async ({ id }) => imageAuth.removeImageProfile(id),
  'imageAuth.reorder':  async ({ orderedIds }) => imageAuth.reorderImageProfiles(orderedIds || []),
  'imageAuth.test':     async ({ id }) => imageAuth.testImageProfile(id),

  // ── Video canvas: a conversation's productions as cards, changed without a model ──
  ...videoCanvasChannels,
  'videoCanvas.read': async (args, ctx) => {
    const read = await videoCanvasChannels['videoCanvas.read'](args, ctx) as { productions: videoCanvas.VideoCanvasProduction[] };
    if (read.productions.length) {
      const { noteCurrentVideos } = await import('../features/video_canvas_jobs');
      const projectId = (await chats.getConversation(ctx.userId, args.cid))?.project_id;
      for (const { dir, videos } of read.productions) {
        await noteCurrentVideos({ uid: ctx.userId, cid: args.cid, dir, ...(projectId ? { projectId } : {}) }, videos);
      }
    }
    return read;
  },
  'videoCanvas.board': async ({ cid, dir, video, revision, version }, ctx) =>
    canvasReview(ctx.userId, cid, dir, video, revision, undefined, version),
  'videoCanvas.packageBoard': async ({ cid, dir, video, revision, version }, ctx) => {
    if (!safeId(cid) || typeof dir !== 'string' || typeof video !== 'string' ||
        typeof revision !== 'string' || !/^[a-f0-9]{64}$/.test(revision) ||
        typeof version !== 'string' || !/^v[1-9]\d{0,15}$/.test(version)) return { ok: false, code: 'invalid' };
    const { conversationUsesVideoStudio, packageVideoCanvasBoard } = await import('../features/video_canvas_jobs');
    const conversation = await chats.getConversation(ctx.userId, cid);
    if (!conversationUsesVideoStudio(conversation)) return { ok: false, code: 'changed' };
    const projectId = conversation?.project_id;
    return packageVideoCanvasBoard({ uid: ctx.userId, cid, dir, projectId }, video, revision, version, {
      isBusy: () => !groupChat.busIsQuiescent(ctx.userId, cid),
      current: async () => {
        const latest = await chats.getConversation(ctx.userId, cid);
        return conversationUsesVideoStudio(latest) && latest?.project_id === projectId;
      },
    });
  },
  'videoCanvas.stageBoard': async ({ cid, dir, video, revision, patch }, ctx) => {
    if (typeof patch !== 'string') return { ok: false, code: 'invalid' };
    return canvasReview(ctx.userId, cid, dir, video, revision, patch);
  },
  'videoCanvas.saveBoard': async ({cid, dir, video, revision, patch, format}, ctx) => {
    if (typeof patch !== 'string' || (format !== 'html' && format !== 'json')) return { ok: false, code: 'invalid' };
    const source = await canvasReview(ctx.userId, cid, dir, video, revision);
    const file = 'details' in source && source.details?.documents['storyboard.html'];
    if (!file) return { ok: false, code: 'changed' };
    const { portableCanvasRevision } = await import('../features/video_revision');
    const bytes = await portableCanvasRevision(file, revision, patch, format);
    const name = format === 'html' ? 'storyboard' : 'changes';
    const result = await dialog.showSaveDialog({ defaultPath: name + '-' + video + '.' + format,
      filters: [{ name: format.toUpperCase(), extensions: [format] }] });
    if (result.canceled || !result.filePath) return { ok: false, cancelled: true };
    if (users.getActiveUserId() !== ctx.userId || path.extname(result.filePath).toLowerCase() !== '.' + format
        || isPathAllowed(result.filePath, [path.dirname(file)])) return { ok: false, code: 'invalid' };
    await fs.promises.writeFile(result.filePath, bytes, 'utf8');
    return { ok: true };
  },
  // The canvas is locked while an update renders, so stopping one is a press of its own.
  'videoCanvas.stopRender': async ({ cid, dir, video }, ctx) => {
    if (!safeId(cid)) throw new Error('invalid cid');
    const { stopVideoCanvasRender } = await import('../features/video_canvas_jobs');
    stopVideoCanvasRender({ uid: ctx.userId, cid, dir: String(dir ?? '') }, String(video ?? ''));
    return { ok: true };
  },
  'videoCanvas.saveCopy': async ({ cid, dir, file, name }, ctx) => {
    if (!safeId(cid)) throw new Error('invalid cid');
    const located = await videoCanvas.locateProduction(ctx.userId, cid, dir);
    if (!located || typeof file !== 'string' || !isPathAllowed(file, [located.productionAbs])) return { ok: false, code: 'not_found' };
    const stem = String(name ?? '').replace(/[\\/:*?"<>|]+/g, '-').trim() || path.parse(file).name;
    const result = await dialog.showSaveDialog({ defaultPath: `${stem}${path.extname(file)}` });
    if (result.canceled || !result.filePath) return { ok: false, cancelled: true };
    await fs.promises.copyFile(file, result.filePath);
    return { ok: true };
  },

  // ── Video-generation API key (independent from chat/image entries) ──
  'videoAuth.list':     async () => ({
    ok: true,
    providers: videoAuth.flattenVideoProviderOptions(videoAuth.listVideoProviderOptions()),
    profiles: videoAuth.listVideoProfiles().map((p) => ({
      id: p.id, provider: p.provider, model: p.model, label: p.label, createdAt: p.createdAt,
      available: videoAuth.isVideoProviderModelAllowed(p.provider, p.model) && !isRetiredVideoModel(p.provider,p.model),
      ...(isRetiredVideoModel(p.provider,p.model) ? {selectable:false,availability:'model_unavailable'} : {}),
      apiKeyMasked: p.provider === 'google-cloud' ? '********' : auth.maskKey(p.apiKey),
    })),
  }),
  'videoAuth.add':      async ({ provider, model, apiKey, label, workspaceId, region }) => videoAuth.addVideoProfile({ provider, model, apiKey, label, workspaceId, region }),
  'videoAuth.remove':   async ({ id }) => videoAuth.removeVideoProfile(id),
  'videoAuth.reorder':  async ({ orderedIds }) => videoAuth.reorderVideoProfiles(orderedIds || []),

  // ── Text-to-speech API key (user-owned speech providers) ──
  'ttsAuth.list':       async () => ({
    ok: true,
    presets: ttsAuth.listTtsProviderPresets(),
    profiles: ttsAuth.listTtsProfiles().map((p) => ({
      id: p.id, provider: p.provider, baseUrl: p.baseUrl, model: p.model,
      resourceId: p.resourceId, workspaceId: p.workspaceId,
      voice: p.voice, format: p.format, label: p.label, createdAt: p.createdAt,
      apiKeyMasked: auth.maskKey(p.apiKey),
    })),
  }),
  'ttsAuth.add':        async ({ provider, baseUrl, model, apiKey, resourceId, workspaceId, voice, format, label }) =>
    ttsAuth.addTtsProfile({ provider, baseUrl, model, apiKey, resourceId, workspaceId, voice, format, label }),
  'ttsAuth.remove':     async ({ id }) => ttsAuth.removeTtsProfile(id),
  'ttsAuth.reorder':    async ({ orderedIds }) => ttsAuth.reorderTtsProfiles(orderedIds || []),

  // ── Search-tool API key (overrides built-in keyless web_search) ──
  'searchAuth.list':    async () => {
    return {
      ok: true,
      providers: searchAuth.listSearchProviderOptions(),
      profiles: searchAuth.listSearchProfiles().map((p) => ({
        id: p.id, provider: p.provider, label: p.label, createdAt: p.createdAt,
        extras: p.extras, apiKeyMasked: auth.maskKey(p.apiKey),
      })),
    };
  },
  'searchAuth.add':     async ({ provider, apiKey, label, extras }) => searchAuth.addSearchProfile({ provider, apiKey, label, extras }),
  'searchAuth.remove':  async ({ id }) => searchAuth.removeSearchProfile(id),
  'searchAuth.reorder': async ({ orderedIds }) => searchAuth.reorderSearchProfiles(orderedIds || []),
  'searchAuth.test':    async ({ id }) => searchAuth.testSearchProfile(id),

  // ── Local-exec permission (gates bash / write_file / *_to_pdf tools) ──
  // Flat state object returned as handler result so the renderer receives
  // `{ ok: true, granted, grantedAt?, revokedAt? }` — settings.js reads
  // those fields directly off the response.
  'permissions.getLocalExec':    async () => permissions.getLocalExecState(),
  // Three-mode setter (off / risk_prompt / allow_all). Returns the new state
  // in the same shape as getLocalExec so settings.js can read it back.
  'permissions.setLocalExecMode': async ({ mode }: { mode?: unknown }) => {
    let normalized: 'workspace_approval' | 'all_files_approval' | 'all_files_auto';
    if (mode === 'workspace_approval' || mode === 'all_files_approval' || mode === 'all_files_auto') {
      normalized = mode;
    } else if (mode === 'off') {
      normalized = 'workspace_approval';
    } else if (mode === 'risk_prompt') {
      normalized = 'all_files_approval';
    } else if (mode === 'allow_all') {
      normalized = 'all_files_auto';
    } else {
      throw new Error('invalid mode');
    }
    return permissions.setLocalExecMode(normalized);
  },

  // ── User-granted folder access (plan §B2) ──────────────────────────────
  // Extra directories the file/bash tools may touch beyond workspace +
  // attachments. Grant goes through a native folder picker; the feature
  // enforces the deny-list (credential/system dirs) + realpath.
  'grantedRoots.list': async (_payload: unknown, ctx: { userId: string }) => {
    const granted = await import('../features/granted_roots');
    return { roots: granted.listGrantedRoots(ctx.userId) };
  },
  'grantedRoots.add': async (_payload: unknown, ctx: { userId: string }) => {
    const selected = await userWorkspace.selectDirectory();
    if (!selected) return { ok: false as const, cancelled: true };
    const granted = await import('../features/granted_roots');
    try {
      const row = granted.grantRoot(ctx.userId, selected);
      return { ok: true as const, root: row };
    } catch (err) {
      const code = err instanceof granted.GrantedRootError ? err.code : 'E_UNKNOWN';
      return { ok: false as const, error: code };
    }
  },
  'grantedRoots.remove': async (payload: { path?: unknown }, ctx: { userId: string }) => {
    if (typeof payload?.path !== 'string') throw new Error('invalid path');
    const granted = await import('../features/granted_roots');
    return { ok: true as const, removed: granted.revokeRoot(ctx.userId, payload.path) };
  },

  // ── External packages management (plan §A; UI is read + manage only) ────
  // Install stays on the commander/CLI path (it needs the clone + dependency
  // consent flow). The registry's single-writer is bin/orkas-pkg.cjs.
  'packages.list': async (_payload: unknown, ctx: { userId: string }) => {
    const pkgs = await import('../features/packages');
    return { ok: true as const, packages: pkgs.listPackagesForUi(ctx.userId) };
  },
  'packages.action': async (payload: { command?: unknown; name?: unknown }, ctx: { userId: string }) => {
    if (typeof payload?.command !== 'string' || typeof payload?.name !== 'string') {
      throw new Error('invalid command/name');
    }
    const pkgs = await import('../features/packages');
    const result = await pkgs.runPackageCommand(ctx.userId, payload.command, payload.name);
    // Skill listing reflects enable/disable + remove immediately.
    try { (await import('../model/core-agent/skill-registry')).invalidateSkills(); } catch { /* runner not loaded */ }
    return result;
  },
  // Open-tier skills (external packages + global folders) for the read-only
  // "From packages & global folders" group in the skills panel. External and
  // global are listed independently (no cross-tier display-name dedupe) so a
  // skill present in BOTH an installed package and a global folder shows under
  // each provenance. Disabled ids are NOT filtered here — the panel renders the
  // toggle state itself. (enable/disable is keyed by id, so a same-id skill in
  // both tiers shares one toggle state.)
  'skills.listOpen': async (_payload: unknown, ctx: { userId: string }) => {
    const reg = await import('../model/core-agent/skill-registry');
    const componentEnabled = await import('../features/component_enabled');
    const disabled = componentEnabled.readDisabledSets(ctx.userId).skills;
    const { external, global } = await reg.listOpenSkillsByTier(ctx.userId);
    const rows = [...external, ...global].map((r) => ({
      id: r.id,
      name: r.name,
      description: r.description,
      source: r.source,
      enabled: !disabled.has(r.id) && r.package_enabled !== false,
      ...(r.package_name ? { package_name: r.package_name } : {}),
      ...(r.package_kind ? { package_kind: r.package_kind } : {}),
      ...(typeof r.package_enabled === 'boolean' ? { package_enabled: r.package_enabled } : {}),
    }));
    return { ok: true as const, skills: rows };
  },

  // Renderer reply for the inline `delete_file` confirmation card. The
  // main-side tool is NOT blocking on this — it returned a token-bearing
  // `requires_user_confirmation` already (see core-agent/delete-file-confirm.ts).
  // This handler just flips the token state to granted / denied so the
  // LLM's NEXT delete_file call (Step 2, with the same token) can resolve
  // it. Idempotent: a second call with the same id is a no-op.
  'delete_file.respond': async ({ confirm_id, granted }: { confirm_id: string; granted: boolean }) => {
    // Static import (not dynamic) — dynamic `await import()` of a path that
    // is also reached via static `import` elsewhere can resolve to a
    // distinct module instance under tsx/ESM, yielding two independent
    // `_entries` Maps. The IPC handler then flips state on one Map while
    // the tool reads from the other → LLM Step 2 sees `pending` forever.
    const ok = resolveDeleteConfirmation(String(confirm_id || ''), !!granted);
    return { ok };
  },

  // `visible` distinguishes "the card is on screen now" from "the card is
  // mounted but the user is on another view". Omitted → true, so an older
  // renderer keeps its previous meaning.
  'delete_file.visible': async ({ confirm_id, visible }: { confirm_id: string; visible?: boolean }) => {
    const ok = markDeleteConfirmationVisible(String(confirm_id || ''), visible !== false);
    return { ok };
  },

  // The card was destroyed before the user answered (conversation switch /
  // history reload). Retract the token so the LLM's next call is told to mint
  // a fresh card instead of waiting on one nobody can see.
  'delete_file.dismiss': async ({ confirm_id }: { confirm_id: string }) => {
    const ok = cancelDeleteConfirmation(String(confirm_id || ''));
    return { ok };
  },

  // Renderer-side logs — forwarded here so all logging ends up in the
  // same daily file (with a `renderer/<module>` scope). Payload matches
  // `logFromRenderer` in main/logger.ts: { level, module, message, data }.
  'log.record': async (payload) => {
    logFromRenderer(payload || {});
    return {};
  },

  // ── User workspace (working directory) ──
  // Workspace handlers accept an optional scope hint:
  //   `{ cid }`        → task binding, otherwise the task's project or default
  //   `{ projectId }`  → renderer-supplied scope (commander tab project chip,
  //                      where there's no cid yet)
  //   neither          → default scope
  // When both are passed, the task's actual membership takes precedence.
  'workspace.get': async (payload, ctx) => {
    const projectId = await _resolveWorkspaceScope(ctx.userId, payload);
    return { path: userWorkspace.getWorkspacePath(ctx.userId, projectId, payload?.cid, true) };
  },
  'workspace.getInfo': async (payload, ctx) => {
    const projectId = await _resolveWorkspaceScope(ctx.userId, payload);
    return userWorkspace.getWorkspaceInfo(ctx.userId, projectId, payload?.cid);
  },
  'workspace.set': async (payload, ctx) => {
    const target = payload?.path;
    if (!target || typeof target !== 'string') throw new Error('missing path');
    const projectId = await _resolveWorkspaceScope(ctx.userId, payload);
    const result = userWorkspace.setWorkspacePath(ctx.userId, target, projectId, payload?.cid);
    if (!result.ok) return { ok: false, error: (result as any).error };
    return { path: result.path };
  },
  'workspace.reset': async (payload, ctx) => {
    const projectId = await _resolveWorkspaceScope(ctx.userId, payload);
    const result = userWorkspace.resetWorkspacePath(ctx.userId, projectId, payload?.cid);
    if (!result.ok) return { ok: false, error: (result as { ok: false; error: string }).error };
    return { path: result.path };
  },
  'workspace.selectDirectory': async () => {
    const selected = await userWorkspace.selectDirectory();
    return { path: selected };
  },
  'workspace.openPath': async (payload, ctx) => {
    const projectId = await _resolveWorkspaceScope(ctx.userId, payload);
    const result = await userWorkspace.openWorkspaceInFileManager(ctx.userId, projectId, payload?.cid);
    if (!result.ok) throw new Error((result as { ok: false; error: string }).error);
    return {
      path: result.path,
      ...(result.fallbackUsed
        ? {
          fallback_used: true,
          fallback_reason: result.fallbackReason,
        }
        : {}),
    };
  },

  // Open the OS file manager focused on a single file (Finder on macOS,
  // Explorer on Windows, default file manager on Linux). This explicit UI
  // action accepts existing absolute paths outside the workspace as well.
  // It grants no file-content access; reads and mutations remain scoped.
  'workspace.revealPath': async (payload) => {
    const target = payload?.path;
    if (typeof target !== 'string' || !path.isAbsolute(target) || target.includes('\0')) {
      throw new Error(t('errors.reveal_invalid_path'));
    }
    const norm = path.resolve(target);
    let st: fs.Stats;
    try { st = fs.statSync(norm); }
    catch { throw new Error(t('errors.reveal_unavailable')); }
    try {
      if (st.isDirectory()) {
        const openErr = await shell.openPath(norm);
        if (openErr) throw new Error(t('errors.reveal_failed'));
      } else {
        shell.showItemInFolder(norm);
      }
    } catch {
      throw new Error(t('errors.reveal_failed'));
    }
    return { path: norm };
  },

  // Preview reads do not grant writes. Return the existing write scope so
  // external files reuse the viewer's read-only controls.
  'workspace.statPath': async (payload, ctx) => {
    const norm = _localPreviewPath(payload);
    if (!await _isAllowedPreviewFilePath(ctx.userId, payload, norm)) {
      throw new Error('path is outside the user workspace');
    }
    let st: fs.Stats;
    try { st = fs.statSync(norm); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return { exists: false, path: norm };
      return { ok: false, error: 'stat_failed' };
    }
    return {
      exists: true,
      path: norm,
      isFile: st.isFile(),
      isDirectory: st.isDirectory(),
      size: st.size,
      mtimeMs: st.mtimeMs,
      fileRevision: fileSnapshotSignature(st),
      readOnly: !isPathAllowed(norm, await _ipcFileSandboxAllowedRoots(ctx.userId, payload)),
    };
  },

  'workspace.prepareDeletePath': async (payload, ctx) => {
    const norm = _localPreviewPath(payload);
    if (!await _isAllowedFileActionPath(ctx.userId, payload, norm)) {
      throw new Error('path is outside the user workspace');
    }
    return _workspaceDeleteSnapshot(norm);
  },

  'workspace.deletePath': async (payload, ctx) => {
    const norm = _localPreviewPath(payload);
    if (!await _isAllowedFileActionPath(ctx.userId, payload, norm)) {
      throw new Error('path is outside the user workspace');
    }

    const current = _workspaceDeleteSnapshot(norm);
    const conflict = { ok: false, error: 'file_delete_conflict', code: 'file_delete_conflict' };
    if (!current.ok || current.deleteRevision !== payload?.deleteRevision) return conflict;
    const remove = () => {
      if (current.kind === 'dir') fs.rmSync(norm, { recursive: true });
      else fs.unlinkSync(norm);
    };

    try {
      if (typeof shell.trashItem === 'function') await shell.trashItem(norm);
      else remove();
    } catch {
      // The OS call may have yielded while the selected path was replaced.
      const after = _workspaceDeleteSnapshot(norm);
      if (!after.ok || after.deleteRevision !== current.deleteRevision) {
        return conflict;
      }
      try { remove(); }
      catch {
        return { ok: false, error: 'delete_failed' };
      }
    }

    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
      const fileIndexer = require('../features/file_indexer') as { invalidateFileCache?: (userId: string, absPath: string) => void };
      fileIndexer.invalidateFileCache?.(ctx.userId, norm);
    } catch { /* cache invalidation is best-effort */ }

    return { ok: true, path: norm };
  },

  // Resolve a per-conversation attachment's absolute path. The renderer's
  // chip carries (cid, name) but the in-app file viewer's contract is
  // "abs path in"; we go through `resolveAttachmentAbsPath` so the same
  // safe-name / traversal / not-a-file gates the chat-media:// handler
  // already enforces apply here.
  'attachments.absPath': async (payload, ctx) => {
    const cid = payload?.cid;
    const name = payload?.name;
    if (typeof cid !== 'string' || !cid) throw new Error('missing cid');
    if (typeof payload?.quotePath === 'string') {
      const { resolveLocalQuoteFile } = await import('../features/group_chat/quote_files');
      const file = await resolveLocalQuoteFile(ctx.userId, cid, payload.quotePath);
      return file ? { ok: true, path: file } : { ok: false, error: 'not_found' };
    }
    if (typeof name !== 'string' || !name) throw new Error('missing name');
    const r = chatAttachments.resolveAttachmentAbsPath(ctx.userId, cid, name);
    if (!r.ok) {
      const err = r as { code?: string; error?: string };
      return { ok: false, error: err.error || err.code || 'failed' };
    }
    return { ok: true, path: r.absPath, kind: r.kind };
  },

  // Diagnose a failed <img>/<video> request without returning or reporting a
  // local path. The stable reason distinguishes missing/moved
  // files from unsupported/oversized media and browser decode/stream errors.
  'media.diagnose': async ({ url, diagnosticOnly }, ctx) => {
    let parsed: URL;
    try { parsed = new URL(String(url || '')); }
    catch { return { diagnosis: 'invalid_url' }; }
    if (parsed.protocol !== 'chat-media:') return { diagnosis: 'unsupported_scheme' };
    const host = parsed.hostname.toLowerCase();
    if (host === 'local') {
      const absPath = chatMediaLocalPathFromUrl(parsed.toString());
      if (!absPath) return { diagnosis: 'invalid_url' };
      if (diagnosticOnly === true) return chatAttachments.diagnoseMediaFile(ctx.userId, { localPath: absPath });
      const resolved = chatAttachments.resolveLocalMediaPath(absPath);
      if (!resolved.ok) {
        return { diagnosis: (resolved as { code?: string }).code || 'unavailable' };
      }
      if (path.extname(resolved.absPath).toLowerCase() === '.svg') {
        const svg = chatAttachments.materializeLocalDisplaySvg(resolved.absPath);
        if (!svg.ok) return { diagnosis: (svg as { code?: string }).code || 'unavailable', media_kind: resolved.kind };
      }
      return { diagnosis: 'available', media_kind: resolved.kind };
    }
    if (host === 'cid') {
      let decoded = '';
      try { decoded = decodeURIComponent(parsed.pathname || '').replace(/^\/+/, ''); }
      catch { return { diagnosis: 'invalid_url' }; }
      const segments = decoded.split('/');
      const cid = segments.shift() || '';
      const name = segments.join('/');
      if (!cid || !name) return { diagnosis: 'invalid_url' };
      if (diagnosticOnly === true) return chatAttachments.diagnoseMediaFile(ctx.userId, { cid, name });
      const resolved = chatAttachments.resolveAttachmentAbsPath(ctx.userId, cid, name);
      if (!resolved.ok) {
        return { diagnosis: (resolved as { code?: string }).code || 'unavailable' };
      }
      return { diagnosis: 'available', media_kind: resolved.kind };
    }
    return { diagnosis: 'unknown_route' };
  },

  // Read a file's text content for the in-app preview overlay
  // (markdown / plain text — pdf and html are streamed via `chat-media://`
  // instead). Local user files outside the workspace are also previewable;
  // app-managed account data keeps its owning scope. Full
  // reads keep the 2 MB cap because their contents cross IPC. The HTML viewer
  // uses `htmlPreviewLayoutOnly` to scan files of any size while returning
  // only a normalized fixed-canvas layout; the HTML body never crosses IPC.
  'produced.readText': async (payload, ctx) => {
    const norm = _localPreviewPath(payload);
    if (!await _isAllowedPreviewFilePath(ctx.userId, payload, norm)) {
      throw new Error('path is outside the user workspace');
    }
    let st: fs.Stats;
    try { st = fs.statSync(norm); }
    catch { return { ok: false, error: 'not_found' }; }
    if (!st.isFile()) return { ok: false, error: 'not_found' };
    const MAX_TEXT_BYTES = 2 * 1024 * 1024;
    const htmlPreviewLayoutOnly = payload?.htmlPreviewLayoutOnly === true;
    if (payload?.preview === true && /\.(csv|tsv)$/i.test(norm)) {
      try { return { ok: true, ...readTextPreview(norm, true), size: st.size }; }
      catch (err) { return { ok: false, error: (err as Error).message }; }
    }
    if (!htmlPreviewLayoutOnly && st.size > MAX_TEXT_BYTES) {
      return { ok: false, error: 'too_large', size: st.size, cap: MAX_TEXT_BYTES };
    }
    if (htmlPreviewLayoutOnly) {
      try {
        const layout = await _readHtmlPreviewLayout(norm);
        return { ok: true, layout, size: st.size };
      } catch (err) {
        return { ok: false, error: String((err as Error).message || 'read failed') };
      }
    }
    try { return { ok: true, ...readEditableText(norm, MAX_TEXT_BYTES) }; }
    catch (err) { return { ok: false, error: String((err as Error).message || 'read failed') }; }
  },

  // The file viewer calls this before it loads an HTML page, so the page can
  // use the stylesheets, scripts, data and fonts in its own folder. The page
  // must pass the same read-only scope as produced.readText; the grant itself is kept
  // in main (see chatAttachments.grantLocalHtmlPreviewAssets).
  'produced.grantHtmlPreviewAssets': async (payload, ctx) => {
    const norm = _localPreviewPath(payload);
    if (!await _isAllowedPreviewFilePath(ctx.userId, payload, norm)) {
      throw new Error('path is outside the user workspace');
    }
    const granted = chatAttachments.grantLocalHtmlPreviewAssets(norm);
    if (!granted.ok) {
      const code = (granted as { code?: string }).code || 'rejected';
      log.info('html preview assets not granted', { error_code: code });
      return { ok: false, error: code };
    }
    return { ok: true };
  },

  // Convert modern Office files into a local, sandboxed HTML preview.
  // Word, spreadsheet, and presentation files use the bundled Office layout
  // renderer, with the lightweight content path retained as a failure fallback.
  // It shares the same path scope as produced.readText.
  'produced.officePreviewHtml': async (payload, ctx) => {
    const norm = _localPreviewPath(payload);
    if (!await _isAllowedPreviewFilePath(ctx.userId, payload, norm)) {
      throw new Error('path is outside the user workspace');
    }
    const kind = sharedOfficePreviewKindForExt(path.extname(norm).toLowerCase());
    if (!kind) return { ok: false, error: 'unsupported' };
    let st: fs.Stats;
    try { st = fs.statSync(norm); }
    catch { return { ok: false, error: 'not_found' }; }
    if (!st.isFile()) return { ok: false, error: 'not_found' };
    const MAX_OFFICE_PREVIEW_BYTES = 50 * 1024 * 1024;
    if (st.size > MAX_OFFICE_PREVIEW_BYTES) {
      return { ok: false, error: 'too_large', size: st.size, cap: MAX_OFFICE_PREVIEW_BYTES };
    }

    try {
      const buf = fs.readFileSync(norm);
      const preview = await officeFileToPreviewHtml(kind, path.basename(norm), norm, buf);
      return { ok: true, ...preview, size: st.size };
    } catch (err) {
      return { ok: false, error: String((err as Error).message || 'preview failed') };
    }
  },

  // Save an existing preview's UTF-8 text in its original write scope.
  'produced.writeText': async (payload, ctx) => {
    const target = payload?.path;
    const content = payload?.content;
    const editRevision = payload?.editRevision;
    if (typeof target !== 'string' || !target) {
      throw new Error('missing path');
    }
    if (typeof content !== 'string') {
      throw new Error('missing content');
    }
    const MAX_TEXT_BYTES = 2 * 1024 * 1024;
    const bytes = Buffer.byteLength(content, 'utf8');
    if (bytes > MAX_TEXT_BYTES) {
      return { ok: false, error: 'too_large', size: bytes, cap: MAX_TEXT_BYTES };
    }
    const norm = path.resolve(target);
    if (!isPathAllowed(norm, await _ipcFileSandboxAllowedRoots(ctx.userId, payload))) {
      throw new Error('path is outside the user workspace');
    }
    if (typeof editRevision !== 'string' || !editRevision) return { ok: false, error: FILE_EDIT_CONFLICT };
    let saved: { size: number; editRevision: string; text?: string };
    try {
      const written = writeExistingTextSync(norm, content, editRevision, MAX_TEXT_BYTES);
      saved = { size: written.size, editRevision: written.editRevision };
    } catch (err) {
      return { ok: false, error: String((err as Error).message || 'write failed') };
    }
    return { ok: true, ...saved };
  },

  // Read the install data root (`<container>/data`) — read-only display
  // for the settings page "Data root" row. WS_ROOT is process-stable so
  // no async work is needed.
  'app.dataRootPath': async () => ({ ok: true, path: WS_ROOT }),

  // Open the install data root in the OS file manager. WS_ROOT is the
  // only path this opens — no caller-supplied path, so no sandbox check.
  'app.openDataRoot': async () => {
    const target = WS_ROOT;
    if (!fs.existsSync(target)) throw new Error('data root not found');
    try {
      const openError = await shell.openPath(target);
      if (!openError) return { ok: true, path: target };
    } catch { /* Native exceptions and error strings both mean opening failed. */ }
    // Native failure text may contain private paths; return a bounded result.
    return { ok: false, code: 'E_DATA_ROOT_OPEN', error: 'Could not open the data folder. Try again.' };
  },

  // Local Skill metrics remain available independently of internal debug archives.
  'devtools.skillMetricsReport': async ({ sinceDays } = {}, ctx) => {
    const { aggregateSkillMetrics } = await import('../features/skill_metrics');
    return aggregateSkillMetrics(ctx.userId, { sinceDays: Number(sinceDays) });
  },

  // User-account login (Google OAuth). Stripped from the open-source build.

  // User feedback from Settings. Depends on the account session for Server auth.

  // Multi-device sync. Stripped from the open-source build (depends on account).

  // Local coding CLI agents (Claude Code, Codex, etc.). Kept in the open-source
  // build; the renderer's External Agent picker depends on localAgents.list.
  ...localAgentsHandlers,

  // Quality validator — renderer reads persisted ValidationReports to display
  // why a spec write / marketplace install was rejected.
  ...qualityHandlers,
  // Connectors (MCP-based). User-installed MCP servers expose tools to commander + selected
  // agents. No Server dependency, so kept in the open-source build.
  ...connectorsHandlers,

  // Shared in-app browser chrome. Remote pages stay in an isolated
  // WebContentsView and never receive the renderer preload.
  ...webAssistHandlers,

  // Cross-session memory UI — view/edit/import/export over features/memory.ts.
  ...memoryHandlers,
};

// ── Stream handlers ──────────────────────────────────────────────────────
// Contract: `async function*(payload, ctx) yielding SSE-shape events`.
// The runtime ensures a terminal `{ type: 'done' }` is always sent, even on
// unexpected throws.

function projectDesktopGroupEvent(uid: string, event: GroupEvent): GroupEvent {
  return event.type === 'message'
    ? { ...event, msg: projectProviderErrorDetail(uid, event.cid, event.msg) }
    : event;
}

const streamHandlers: Record<string, StreamHandler> = {
  'search.global': async function* ({ query, limit, scope, projectId, chatSnippetRefs }, ctx, signal) {
    for await (const page of search.streamSearch(ctx.userId, typeof query === 'string' ? query : '', {
      limit: typeof limit === 'number' ? limit : 30, scope: scope || 'all',
      ...(Array.isArray(chatSnippetRefs) ? { chatSnippetRefs: chatSnippetRefs.slice(0, 32)
        .filter(ref => ref && typeof ref.cid === 'string' && safeId(ref.cid)
          && Number.isSafeInteger(ref.msg_index) && ref.msg_index >= 0)
        .map(ref => ({ cid: ref.cid, msg_index: ref.msg_index })) } : {}),
      ...(typeof projectId === 'string' && safeId(projectId) ? { projectId } : {}),
    }, signal)) yield { type: 'event', event: page };
  },
  'webApps.call': webAppCall,
  'conversations.sendStream': async function* ({
    cid,
    content,
    model_text,
    commander_mention_display,
    title_text,
    attachments,
    use_selections,
    references,
    todo_cards,
    region_reply_to,
    retry_message_id,
    client_msg_id,
    form_submission,
  }, ctx, signal) {
    if (!safeId(cid)) {
      yield { type: 'error', text: 'invalid cid', admission_rejected: true, rejection_code: 'invalid_cid' };
      return;
    }
    bindWebAssistConversation(ctx.userId, cid, ctx.sender);
    const text = (content || '').trim();
    if (!text) {
      yield { type: 'error', text: 'empty message', admission_rejected: true, rejection_code: 'empty_message' };
      return;
    }
    const modelText = typeof model_text === 'string' ? model_text.trim() : '';
    const hasTitleText = typeof title_text === 'string';
    const titleText = hasTitleText ? title_text.trim() : '';
    const atts = Array.isArray(attachments) ? attachments.filter((n: any) => typeof n === 'string') : [];
    const useSelections = Array.isArray(use_selections) ? use_selections : [];
    const refs = Array.isArray(references) ? references : [];
    // Subscribe to the bus BEFORE calling `groupChat.send`: `send` wakes the
    // recipient worker synchronously, and that worker's first events can fire
    // on the same microtask cycle as `send` returns. Establishing the
    // subscription here — synchronously, in the same call that starts the turn —
    // is why this stream cannot miss a turn's opening events.
    //
    // This is the renderer's PRIMARY event source. `groupChat.events` stays
    // attached as a redundant one: it is built asynchronously and can be torn
    // down by several paths, so relying on it alone let a whole turn's events be
    // dropped when its abort raced a new send (the reply was persisted but never
    // rendered). Duplicate delivery across the two is safe now that the renderer
    // addresses rows by render key — a `message` re-delivered simply updates the
    // row it already owns. Append-semantics `process` events are NOT idempotent,
    // so the observer skips those while this stream is alive.
    //
    // We relay until the bus is fully quiescent (no worker running AND every
    // actor's queue empty), checked via the in-memory bus state since on-disk
    // state.json briefly shows 'idle' between an actor finishing and the next
    // one's wake.
    const buf: GroupEvent[] = [];
    let wake: (() => void) | null = null;
    let cancelled = signal.aborted;
    const notify = () => {
      const w = wake; wake = null; w?.();
    };
    const onAbort = () => {
      cancelled = true;
      notify();
    };
    if (!cancelled) signal.addEventListener('abort', onAbort, { once: true });
    const unsub = groupChat.subscribeBus(ctx.userId, cid, (ev) => {
      buf.push(ev);
      notify();
    });
    let relayCount = 0;
    let processCount = 0;
    let firstProcessLogged = false;
    let sendDone = false;
    let acceptanceEmitted = false;
    let acceptedRunId = '';
    const beforeDispatch = async ({ runId }: { runId: string }) => { acceptedRunId = runId; };
    let sendRes: Awaited<ReturnType<typeof groupChat.send>>
      | Awaited<ReturnType<typeof groupChat.retryFailedTurn>>
      | null = null;
    let admissionRejected = false;
    let sendErr: unknown = null;
    const sendPromise = (async () => {
      try {
        const retryMessageId = typeof retry_message_id === 'string' ? retry_message_id.trim() : '';
        sendRes = retryMessageId
          ? await groupChat.retryFailedTurn({
              userId: ctx.userId,
              cid,
              failedMessageId: retryMessageId,
              visibleText: text,
              beforeDispatch,
              ...(typeof client_msg_id === 'string' && client_msg_id.trim()
                ? { client_msg_id: client_msg_id.trim().slice(0, 64) }
                : {}),
            })
          : await groupChat.send({
              userId: ctx.userId, cid, text, beforeDispatch, dispatchSignal: signal,
              ...(form_submission === true ? { formSubmission: true as const } : {}),
              ...(modelText ? { model_text: modelText } : {}),
              ...(commander_mention_display === 'preserve' || commander_mention_display === 'hide_generated_prefix'
                ? { commander_mention_display } : {}),
              ...(typeof client_msg_id === 'string' && client_msg_id.trim()
                ? { client_msg_id: client_msg_id.trim().slice(0, 64) }
                : {}),
              ...(hasTitleText ? { title_text: titleText } : {}),
              ...(atts.length ? { attachments: atts } : {}),
              ...(useSelections.length ? { use_selections: useSelections } : {}),
              ...(refs.length ? { references: refs } : {}),
              ...(Array.isArray(todo_cards) && todo_cards.length ? { todo_cards: todo_cards.slice(0, 10) } : {}),
              ...(region_reply_to !== undefined ? { region_reply_to } : {}),
            });
        admissionRejected = !!sendRes && 'admission_rejected' in sendRes && sendRes.admission_rejected === true;
        const receiptKey = conversationSendReceiptKey(ctx.userId, cid, client_msg_id);
        if (sendRes?.ok || admissionRejected) {
          const rejectionCode = sendRes && 'rejection_code' in sendRes ? sendRes.rejection_code : undefined;
          rememberConversationSendStatus(receiptKey, sendRes?.ok ? 'accepted' : 'rejected', rejectionCode);
        }
      } catch (err) {
        sendErr = err;
      } finally {
        sendDone = true;
        notify();
      }
    })();
    void sendPromise;
    try {
      drainLoop: while (!cancelled) {
        while (buf.length) {
          const ev = buf.shift()!;
          relayCount += 1;
          if (ev.type === 'process') {
            processCount += 1;
            if (!firstProcessLogged) {
              firstProcessLogged = true;
              log.info(`sendStream first process cid=${cid} actor=${(ev as any).actor || ''} kind=${(ev as any).data?.type || ''}`);
            }
          }
          yield { type: 'event', event: { stream: 'group', data: projectDesktopGroupEvent(ctx.userId, ev) } };
        }
        if (sendDone) {
          if (sendErr) {
            const errText = sendErr instanceof Error ? sendErr.message : String(sendErr || 'send failed');
            yield { type: 'error', text: errText };
            return;
          }
          if (!sendRes?.ok) {
            const rejectionCode = sendRes && 'rejection_code' in sendRes ? sendRes.rejection_code : undefined;
            yield {
              type: 'error',
              text: sendRes?.error || 'send failed',
              ...(admissionRejected ? { admission_rejected: true } : {}),
              ...(rejectionCode ? { rejection_code: rejectionCode } : {}),
              ...(sendRes && 'retry_unavailable' in sendRes && sendRes.retry_unavailable === true
                ? { retry_unavailable: true } : {}),
              ...(sendRes && 'retry_unconfirmed' in sendRes && sendRes.retry_unconfirmed === true
                ? { retry_unconfirmed: true } : {}),
            };
            return;
          }
          if (!acceptanceEmitted) {
            acceptanceEmitted = true;
            yield { type: 'send_accepted', ...(acceptedRunId ? { run_id: acceptedRunId } : {}) };
            // More bus events can arrive while the consumer receives acceptance.
            // Flush them before going idle or closing the stream.
            if (buf.length) continue drainLoop;
          }
          if (groupChat.busIsQuiescent(ctx.userId, cid)) break drainLoop;
        }
        if (cancelled) break;
        await new Promise<void>((resolve) => { wake = resolve; });
      }
    } finally {
      log.info(`sendStream closed cid=${cid} relayed=${relayCount} process=${processCount} sendDone=${sendDone} cancelled=${cancelled}`);
      try { unsub(); } catch { /* ignore */ }
      try { signal.removeEventListener?.('abort', onAbort); } catch { /* ignore */ }
    }
  },

  'groupChat.events': async function* ({ cid, untilIdle }, ctx, signal) {
    if (!safeId(cid)) {
      yield { type: 'error', text: 'invalid cid' };
      return;
    }
    if (untilIdle) {
      const buf: GroupEvent[] = [];
      let wake: (() => void) | null = null;
      let cancelled = signal.aborted;
      let sawWorkActivity = !groupChat.busIsQuiescent(ctx.userId, cid);
      let relayCount = 0;
      let processCount = 0;
      let firstProcessLogged = false;
      const onAbort = () => { cancelled = true; const w = wake; wake = null; w?.(); };
      if (!cancelled) signal.addEventListener('abort', onAbort, { once: true });
      const unsub = groupChat.subscribeBus(ctx.userId, cid, (ev) => {
        buf.push(ev);
        const w = wake; wake = null; w?.();
      });
      try {
        while (!cancelled) {
          while (buf.length) {
            const ev = buf.shift()!;
            if (ev.type === 'process') sawWorkActivity = true;
            if (ev.type === 'artifact_created') sawWorkActivity = true;
            if (ev.type === 'message') {
              const msg = (ev as any).msg;
              if (msg && msg.from !== 'user') sawWorkActivity = true;
            }
            if (ev.type === 'state_changed') {
              const st = ev.state;
              const inFlight = Array.isArray(st?.in_flight) ? st.in_flight : [];
              if (st?.status === 'running' || inFlight.length > 0 || !groupChat.busIsQuiescent(ctx.userId, cid)) {
                sawWorkActivity = true;
              }
            }
            relayCount += 1;
            if (ev.type === 'process') {
              processCount += 1;
              if (!firstProcessLogged) {
                firstProcessLogged = true;
                log.info(`groupEvents first process cid=${cid} actor=${(ev as any).actor || ''} kind=${(ev as any).data?.type || ''}`);
              }
            }
            yield projectDesktopGroupEvent(ctx.userId, ev);
            if (sawWorkActivity && groupChat.busIsQuiescent(ctx.userId, cid)) return;
          }
          if (sawWorkActivity && groupChat.busIsQuiescent(ctx.userId, cid)) return;
          if (cancelled) break;
          await new Promise<void>((resolve) => { wake = resolve; });
        }
      } finally {
        log.info(`groupEvents closed cid=${cid} relayed=${relayCount} process=${processCount} cancelled=${cancelled}`);
        try { unsub(); } catch { /* ignore */ }
        try { signal.removeEventListener?.('abort', onAbort); } catch { /* ignore */ }
      }
      return;
    }
    for await (const ev of groupChat.streamEvents(ctx.userId, cid, { abortSignal: signal })) {
      yield ev.type === 'done' ? ev : projectDesktopGroupEvent(ctx.userId, ev);
    }
  },

  // Long-lived global stream the renderer opens once on boot. Each
  // auto-task fire produces a `conv_created` event so the sidebar can
  // reload its conv list (manual runs mutate the list locally, but auto
  // fires create the conv from main with no other notification path).
  'autoTasks.events': async function* (_payload, ctx, signal) {
    const buf: autoTasks.AutoTaskEvent[] = [];
    let wake: (() => void) | null = null;
    let cancelled = signal.aborted;
    const onAbort = () => { cancelled = true; const w = wake; wake = null; w?.(); };
    if (!cancelled) signal.addEventListener('abort', onAbort, { once: true });
    const unsub = autoTasks.subscribeAutoTaskEventsForUser(ctx.userId, (ev) => {
      buf.push(ev);
      const w = wake; wake = null; w?.();
    });
    try {
      // Boot defers this subscription. Reconcile views opened before it
      // was installed, including on reconnect, without replaying fires.
      if (!cancelled) yield { type: 'event', event: { type: 'subscription_ready', user_id: ctx.userId } };
      while (!cancelled) {
        while (buf.length) {
          const ev = buf.shift()!;
          yield { type: 'event', event: ev };
        }
        if (cancelled) break;
        await new Promise<void>((resolve) => { wake = resolve; });
      }
    } finally {
      try { unsub(); } catch { /* ignore */ }
      try { signal.removeEventListener?.('abort', onAbort); } catch { /* ignore */ }
    }
  },

  'skills.chat.sendStream': async function* ({ id, content, model_text, attachments, import_metadata_id }, ctx, signal) {
    if (!skills.isValidSkillId(id)) {
      yield { type: 'error', text: 'invalid skill id' };
      return;
    }
    const text = (content || '').trim();
    if (!text) {
      yield { type: 'error', text: 'empty message' };
      return;
    }
    const modelText = typeof model_text === 'string' ? model_text.trim() : '';
    const atts = Array.isArray(attachments) ? attachments.filter((n: any) => typeof n === 'string' && n) : [];
    yield* skills.streamSendToSkillChat(ctx.userId, id, text, {
      abortSignal: signal,
      importMetadataId: import_metadata_id,
      ...(atts.length ? { attachments: atts } : {}),
      ...(modelText ? { modelText } : {}),
    });
  },

  'agents.chat.sendStream': async function* ({ id, content, model_text, attachments }, ctx, signal) {
    if (!safeId(id)) {
      yield { type: 'error', text: 'invalid agent id' };
      return;
    }
    const text = (content || '').trim();
    if (!text) {
      yield { type: 'error', text: 'empty message' };
      return;
    }
    const modelText = typeof model_text === 'string' ? model_text.trim() : '';
    const atts = Array.isArray(attachments) ? attachments.filter((n: any) => typeof n === 'string' && n) : [];
    yield* agents.streamSendToAgentEditChat(ctx.userId, id, text, {
      abortSignal: signal,
      ...(atts.length ? { attachments: atts } : {}),
      ...(modelText ? { modelText } : {}),
    });
  },

  'project.kb.events': async function* ({ projectId }, ctx, signal) {
    if (!safeId(projectId)) {
      yield { type: 'error', text: 'invalid projectId' };
      return;
    }
    const queue: import('../features/project_library_indexer').ProjectLibraryStatusEvent[] = [];
    let notify: (() => void) | null = null;
    const listener = (ev: import('../features/project_library_indexer').ProjectLibraryStatusEvent) => {
      if (ev.userId !== ctx.userId || ev.projectId !== projectId) return;
      queue.push(ev);
      notify?.();
    };
    projectLibraryIndexer.projectLibraryEvents.on('status', listener);
    const abortPromise = new Promise<void>((r) => {
      if (signal.aborted) r();
      else signal.addEventListener('abort', () => r(), { once: true });
    });
    try {
      while (!signal.aborted) {
        if (queue.length) {
          yield { type: 'event', event: queue.shift()! };
          continue;
        }
        await Promise.race([
          new Promise<void>((r) => { notify = () => { notify = null; r(); }; }),
          abortPromise,
        ]);
      }
    } finally {
      projectLibraryIndexer.projectLibraryEvents.off('status', listener);
    }
  },

  // Long-lived subscription: each kb_indexer status transition (pending →
  // processing → ready / failed, plus deletes) is pushed to the renderer so
  // UI chips update live without polling. Filter to the caller's uid — in the
  // current single-active-user world that's the only uid anyway, but the
  // guard keeps us honest when multi-uid lands.
  'kb.events': async function* (_payload, ctx, signal) {
    const queue: import('../features/kb_indexer').KbStatusEvent[] = [];
    let notify: (() => void) | null = null;
    const listener = (ev: import('../features/kb_indexer').KbStatusEvent) => {
      if (ev.userId !== ctx.userId) return;
      queue.push(ev);
      notify?.();
    };
    kbIndexer.kbEvents.on('status', listener);
    const abortPromise = new Promise<void>((r) => {
      if (signal.aborted) r();
      else signal.addEventListener('abort', () => r(), { once: true });
    });
    try {
      while (!signal.aborted) {
        if (queue.length) {
          yield { type: 'event', event: queue.shift()! };
          continue;
        }
        await Promise.race([
          new Promise<void>((r) => { notify = () => { notify = null; r(); }; }),
          abortPromise,
        ]);
      }
    } finally {
      kbIndexer.kbEvents.off('status', listener);
    }
  },
};

// ── Runtime ──────────────────────────────────────────────────────────────

interface StreamState { cancelled: boolean; controller: AbortController; sender: WebContents; channel: string }
const activeStreams = new Map<string, StreamState>();
interface SettledStreamState { sender: WebContents; settledAt: number }
const recentlySettledStreams = new Map<string, SettledStreamState>();
const SETTLED_STREAM_TTL_MS = 60_000;
const SETTLED_STREAM_MAX = 512;

function pruneSettledStreams(now = Date.now()): void {
  for (const [requestId, state] of recentlySettledStreams) {
    if (now - state.settledAt <= SETTLED_STREAM_TTL_MS) break;
    recentlySettledStreams.delete(requestId);
  }
  while (recentlySettledStreams.size > SETTLED_STREAM_MAX) {
    const oldest = recentlySettledStreams.keys().next().value;
    if (typeof oldest !== 'string') break;
    recentlySettledStreams.delete(oldest);
  }
}

function rememberSettledStream(requestId: string, sender: WebContents): void {
  const settledAt = Date.now();
  recentlySettledStreams.delete(requestId);
  recentlySettledStreams.set(requestId, { sender, settledAt });
  pruneSettledStreams(settledAt);
}

/**
 * Resolve the current user context for an IPC request. `user.init` must be
 * callable without context (bootstrap); every other handler gets a resolved
 * `userId` injected.
 */
async function resolveContext(sender: WebContents): Promise<IpcContext> {
  const user = await users.getOrCreateSelfUser();
  return { userId: user.user_id, user, sender };
}

/** Send a push-event to every open renderer. Channel name must match preload's
 *  `PUSH_EVENT_PREFIXES` allow-list. Used by main-initiated status broadcasts
 *  (boot-time reconcile / sync / updater state). */
async function isPrivateAppConversationPayload(uid: string, payload: any): Promise<boolean> {
  const ids = [payload?.cid, payload?.conversation_id, payload?.id, ...(Array.isArray(payload?.cids) ? payload.cids.slice(0, 100) : [])]
    .filter((id): id is string => typeof id === 'string');
  if (ids.some(id => id.startsWith('app_'))) return true;
  // Legacy app_task records are still in the old index until safely finalized.
  const legacy = [payload?.cid, payload?.conversation_id, ...(Array.isArray(payload?.cids) ? payload.cids.slice(0, 100) : [])];
  // The project the caller named only chooses which index is read first; a row kept
  // elsewhere is still found. A malformed id is the handler's to reject.
  let projectIdHint: string | null | undefined;
  try {
    projectIdHint = payload && typeof payload === 'object' ? conversationProjectHint(payload) : undefined;
  } catch {
    projectIdHint = undefined;
  }
  for (const cid of legacy) {
    if (typeof cid === 'string' && (await chats.getConversationMetadata(uid, cid, projectIdHint))?.kind === 'app_task') return true;
  }
  return false;
}


export function broadcastToRenderer(channel: string, payload: unknown): boolean {
  if (captureAppTaskEvent(users.hasActiveUser() ? users.getActiveUserId() : '', channel, payload)) return true;
  let delivered = false;
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    try {
      win.webContents.send(channel, payload);
      delivered = true;
    } catch (err) {
      log.warn('renderer broadcast failed', {
        channel,
        error: logErrorRef(err),
      });
    }
  }
  if (delivered) {
    captureDeliveredTaskIntervention(channel, payload, _activeUserIdForPicker());
  }
  return delivered;
}

export function register(): void {
  ipcMain.handle('orkas.invoke', async (event, request: unknown) => {
    if (!isTrustedIpcSender(event.sender)) {
      log.warn('rejected invoke from untrusted renderer');
      return { ok: false, error: 'untrusted ipc sender', code: 'E_IPC_SENDER' };
    }
    const envelope = parseInvokeEnvelope(request);
    if (!envelope) return { ok: false, error: 'invalid ipc request', code: 'E_IPC_REQUEST' };
    const { channel, payload } = envelope;
    if (channel === 'interactiveCli.reportPanelState'
      && (event.senderFrame !== event.sender.mainFrame || previewWindows.isPreviewContents(event.sender))) {
      return { ok: false, code: 'E_IPC_SENDER' };
    }
    if ((channel === 'openSourceSupport.record' || channel.startsWith('voice.') || channel.startsWith('voiceInput.')) && (event.senderFrame !== event.sender.mainFrame || previewWindows.isPreviewContents(event.sender))) {
      return { ok: false, code: 'E_IPC_SENDER' };
    }
    if ((channel.startsWith('regionQuestions.') || channel.startsWith('desktop.') || channel.startsWith('webApps.') || channel.startsWith('previewWindows.') || channel === 'savedApps.openInApp' || ['workspace.statPath', 'produced.readText', 'produced.officePreviewHtml', 'produced.grantHtmlPreviewAssets'].includes(channel) || previewWindows.isPreviewContents(event.sender)) && event.senderFrame !== event.sender.mainFrame) return { ok: false, code: 'E_IPC_SENDER' };
    const handler = invokeHandlers[channel];
    if (!handler) return { ok: false, error: `unknown channel: ${channel}` };
    try {
      const ctx = await resolveContext(event.sender);
      if (await isPrivateAppConversationPayload(ctx.userId, payload)) return { ok: false, code: 'E_NOT_FOUND' };
      const result = await handler(payload || {}, ctx);
      if (result && typeof result === 'object' && result.ok === false) {
        logInvokeResultFailure(channel, result);
      }
      return { ok: true, ...(result || {}) };
    } catch (err) {
      // The renderer can still poll after shutdown has stopped admitting index work.
      if (channel === 'projects.files.status' && err instanceof LibraryIndexClosingError) {
        return { ok: false, code: 'E_LIBRARY_CLOSING', error: err.message };
      }
      const normalized = normalizeAppError(err);
      const rawCode = (err as { code?: unknown }).code;
      const code = typeof rawCode === 'number'
        ? rawCode
        : (typeof rawCode === 'string' && /^\d+$/.test(rawCode.trim())
          ? Number(rawCode.trim())
          : (typeof rawCode === 'string' && rawCode ? rawCode : normalized.code));
      const attachment = attachmentAddChannels.has(channel) ? attachmentFailureDiagnostic({ code, failure_kind: fileFailureKind(err) }) : null;
      if (err instanceof ConversationHistoryClosedError) {
        log.warn('conversation history request cancelled on close', { channel, code });
      } else {
      log.error(`invoke ${channel} failed`, attachment || { error: logErrorSummary(err), code });
      }
      const out: {
        ok: false;
        error: string;
        code: string | number;
        marketplaceKind?: string;
        marketplaceId?: string;
        marketplaceName?: string;
        marketplaceReason?: string;
        marketplaceAppUpdateRequired?: boolean;
        marketplaceMinAppVersion?: string;
        marketplaceCurrentAppVersion?: string;
        qualityReport?: unknown;
        failure_kind?: string;
      } = {
        ok: false,
        error: normalized.error,
        code,
        ...(attachment ? { failure_kind: attachment.failure_kind } : {}),
      };
      const qualityReport = (err as { qualityReport?: unknown }).qualityReport;
      if (qualityReport) out.qualityReport = qualityReport;
      const installInfo = marketplace.getMarketplaceInstallErrorInfo(err);
      if (installInfo.kind) {
        out.marketplaceKind = installInfo.kind;
        if (installInfo.id) out.marketplaceId = installInfo.id;
        if (installInfo.name) out.marketplaceName = installInfo.name;
        if (installInfo.reason) out.marketplaceReason = installInfo.reason;
      }
      if (installInfo.appUpdateRequired) {
        out.marketplaceAppUpdateRequired = true;
        out.marketplaceMinAppVersion = installInfo.minAppVersion || '';
        out.marketplaceCurrentAppVersion = installInfo.currentAppVersion || '';
      }
      return out;
    }
  });

  // File objects cannot cross the regular JSON invoke envelope without being
  // copied into base64. Preload resolves only genuine user-selected DOM File
  // objects through Electron `webUtils.getPathForFile` and sends their paths
  // on this private channel; the renderer never receives a raw local path.
  ipcMain.handle('orkas.importLocalFiles', async (event, request: unknown) => {
    if (!isTrustedIpcSender(event.sender)) {
      log.warn('rejected local file import from untrusted renderer');
      return { ok: false, error: 'untrusted ipc sender', code: 'E_IPC_SENDER' };
    }
    if (!request || typeof request !== 'object') {
      return { ok: false, error: 'invalid import request', code: 'E_IPC_REQUEST' };
    }
    try {
      const ctx = await resolveContext(event.sender);
      const result = await _importLocalFileEntries(request, ctx);
      return { ok: true, ...result };
    } catch (err) {
      const normalized = normalizeAppError(err);
      log.warn('local file import request failed', {
        code: normalized.code,
        error: logErrorSummary(err),
      });
      return { ok: false, error: normalized.error, code: normalized.code };
    }
  });

  ipcMain.on('orkas.streamStart', async (event, request: unknown) => {
    if (!isTrustedIpcSender(event.sender)) return;
    const envelope = parseStreamEnvelope(request);
    if (!envelope) return;
    const { requestId, channel, payload } = envelope;
    if ((channel.startsWith('webApps.') || previewWindows.isPreviewContents(event.sender)) && event.senderFrame !== event.sender.mainFrame) return;
    const out = (ev: unknown) => {
      if (event.sender.isDestroyed()) return;
      event.sender.send(`stream:${requestId}`, ev);
    };

    const handler = streamHandlers[channel];
    if (!handler) {
      out({ type: 'error', text: `unknown stream channel: ${channel}` });
      out({ type: 'done' });
      return;
    }

    if (activeStreams.has(requestId)) {
      out({ type: 'error', text: 'duplicate stream request id' });
      out({ type: 'done' });
      return;
    }
    const controller = new AbortController();
    const state: StreamState = { cancelled: false, controller, sender: event.sender, channel };
    activeStreams.set(requestId, state);
    // Search is a per-input stream; retain slow-query/failure diagnostics without
    // adding routine start/done records for every keystroke.
    const logLifecycle = channel !== 'webApps.call' && channel !== 'search.global';
    if(logLifecycle)log.info(`streamStart channel=${channel} requestId=${requestId} cid=${payload?.cid || payload?.id || payload?.agent_id || ''}`);
    try {
      const ctx = await resolveContext(event.sender);
      if (await isPrivateAppConversationPayload(ctx.userId, payload)) { out({ type: 'error', code: 'E_NOT_FOUND' }); return; }
      for await (const ev of handler(payload || {}, ctx, controller.signal)) {
        if (state.cancelled) break;
        if (ev && ev.type === 'done') continue; // normalize below
        out(ev);
      }
    } catch (err) {
      log.error(`stream ${channel} failed`, { error: logErrorSummary(err) });
      out({ type: 'error', text: (err as Error).message || String(err) });
    } finally {
      activeStreams.delete(requestId);
      rememberSettledStream(requestId, event.sender);
      if(logLifecycle)log.info(`streamDone channel=${channel} requestId=${requestId} cancelled=${state.cancelled}`);
      out({ type: 'done' });
    }
  });

  ipcMain.on('orkas.streamCancel', (event, rawRequestId: unknown) => {
    if (!isTrustedIpcSender(event.sender)) return;
    const requestId = parseStreamRequestId(rawRequestId);
    if (!requestId) return;
    const state = activeStreams.get(requestId);
    if (!state) {
      pruneSettledStreams();
      const settled = recentlySettledStreams.get(requestId);
      if (settled?.sender === event.sender) {
        // Renderer cleanup may race the terminal `done` delivery by a few
        // milliseconds. Cancellation is idempotent: a request that this same
        // renderer already completed has nothing left to abort.
        log.debug('streamCancel: already settled', { request_id: maskId(requestId) });
        return;
      }
      if (settled) {
        log.warn('streamCancel: sender mismatch', { request_id: maskId(requestId) });
        return;
      }
      log.warn('streamCancel: unknown request', { request_id: maskId(requestId) });
      return;
    }
    if (state.sender !== event.sender) {
      log.warn('streamCancel: sender mismatch', { request_id: maskId(requestId) });
      return;
    }
    if (state.channel !== 'search.global') log.info('streamCancel', { request_id: maskId(requestId) });
    state.cancelled = true;
    // Propagate the cancel into the generator's async work — in particular
    // the in-flight LLM HTTP call inside `streamChatWithModel`. Without this
    // the `for await` loop above only breaks on the *next* yield, which can
    // be minutes away while the provider is blocked on network I/O, and the
    // `processing` flag stays pinned until the generator's finally runs.
    try { state.controller.abort(); } catch (_) { /* already aborted */ }
  });
}
