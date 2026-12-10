import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { projectTaskAttachmentsDir, taskAttachmentEditDir, userCloudRoot, userLocalRoot, userTaskAttachmentsDir } from '../paths';
import { renameWithRetry } from '../storage';
import { createLogger } from '../logger';
import { logErrorSummary } from '../util/log-redact';
import { resolveSandboxRoot } from '../util/path-sandbox';
import { orderTaskAttachments, sanitiseTaskAttachmentName } from './project_task_record';

const log = createLogger('todo-attachment-edit');
const DRAFT_ID = /^t_[a-f0-9]{12}$/;

export interface TodoAttachmentEdit {
  draftId?: string;
  added: string[];
  removed: string[];
}

export function validateTodoAttachmentDraftId(id: unknown): string {
  if (typeof id !== 'string' || !DRAFT_ID.test(id)) throw new Error('invalid attachment draft');
  return id;
}

export function parseTodoAttachmentEdit(input: unknown): TodoAttachmentEdit | undefined {
  if (input === undefined) return undefined;
  if (!input || typeof input !== 'object') throw new Error('invalid attachment edit');
  const { draftId, added, removed } = input as Partial<TodoAttachmentEdit>;
  const validNames = (names: unknown): names is string[] => Array.isArray(names) && names.length <= 200
    && names.every(name => typeof name === 'string' && !!name && !name.includes('\0')
      && sanitiseTaskAttachmentName(name) === name);
  if (!validNames(added) || !validNames(removed) || added.some(name => removed.includes(name))) {
    throw new Error('invalid attachment edit');
  }
  const id = draftId === undefined && !added.length ? undefined : validateTodoAttachmentDraftId(draftId);
  return added.length || removed.length ? { draftId: id, added: [...new Set(added)], removed: [...new Set(removed)] } : undefined;
}

export function editedAttachmentNames(available: string[], order: string[] | undefined, edit: TodoAttachmentEdit): string[] {
  return orderTaskAttachments([...available.filter(name => !edit.removed.includes(name)), ...edit.added], order);
}

async function existsAsFile(file: string): Promise<boolean> {
  try {
    if (!(await fs.lstat(file)).isFile()) throw new Error('invalid task attachment');
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

export function requireTaskAttachmentDirectory(dir: string, root: string): void {
  if (resolveSandboxRoot(dir) !== path.join(resolveSandboxRoot(root), path.relative(root, dir))) {
    throw new Error('unsafe attachment directory');
  }
}

/** The task owner's lock covers the file updates, record write and rollback.
 * Prepare all new bytes before replacing anything. Leave the draft available
 * after a failed write so an editor can retry the same save. */
export async function commitTodoAttachmentEdit<T>(uid: string, pid: string, tid: string, edit: TodoAttachmentEdit,
  writeRecord: () => Promise<T>): Promise<T> {
  const attachmentDir = pid ? projectTaskAttachmentsDir(uid, pid, tid) : userTaskAttachmentsDir(uid, tid);
  const draftDir = edit.draftId ? taskAttachmentEditDir(uid, pid, tid, edit.draftId) : undefined;
  const scratch = taskAttachmentEditDir(uid, pid, tid, edit.draftId || tid);
  requireTaskAttachmentDirectory(scratch, userLocalRoot(uid));
  requireTaskAttachmentDirectory(attachmentDir, userCloudRoot(uid));
  await fs.mkdir(scratch, { recursive: true });
  const workDir = await fs.mkdtemp(path.join(scratch, '.save-'));
  const files = [...edit.added, ...edit.removed].map((name, index) => ({
    target: path.join(attachmentDir, name), backup: path.join(workDir, `old-${index}`),
    incoming: index < edit.added.length ? path.join(workDir, `new-${index}`) : undefined,
    source: draftDir ? path.join(draftDir, name) : '',
    backedUp: false, installed: false,
  }));
  let keepBackups = false;
  try {
    for (const file of files) {
      if (!file.incoming) continue;
      if (!await existsAsFile(file.source)) throw new Error('attachment_draft_missing');
      try { await fs.link(file.source, file.incoming); }
      catch (error) {
        if (!['ENOTSUP', 'ENOSYS', 'EPERM', 'EXDEV'].includes((error as NodeJS.ErrnoException).code || '')) throw error;
        await fs.copyFile(file.source, file.incoming);
      }
    }
    await fs.mkdir(attachmentDir, { recursive: true });
    for (const file of files) {
      if (await existsAsFile(file.target)) {
        await renameWithRetry(file.target, file.backup);
        file.backedUp = true;
      }
      if (file.incoming) {
        await renameWithRetry(file.incoming, file.target);
        file.installed = true;
      }
    }
    return await writeRecord();
  } catch (error) {
    for (const file of files.reverse()) {
      try {
        if (file.backedUp) await renameWithRetry(file.backup, file.target);
        else if (file.installed) await fs.rm(file.target, { force: true });
      } catch (rollbackError) {
        keepBackups = true;
        log.error('todo attachment rollback failed', { error: logErrorSummary(rollbackError) });
      }
    }
    throw error;
  } finally {
    if (!keepBackups) {
      await fs.rm(workDir, { recursive: true, force: true }).catch(error => {
        log.warn('todo attachment save cleanup failed', { error: logErrorSummary(error) });
      });
      if (!draftDir) await fs.rmdir(scratch).catch(() => {});
    }
  }
}
