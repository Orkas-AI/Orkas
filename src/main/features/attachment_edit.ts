import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { userCloudRoot, userLocalRoot } from '../paths';
import { renameWithRetry } from '../storage';
import { createLogger } from '../logger';
import { logErrorSummary } from '../util/log-redact';
import { resolveSandboxRoot } from '../util/path-sandbox';

const log = createLogger('attachment-edit');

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
export async function commitAttachmentFiles<T>(
  uid: string, attachmentDir: string, scratch: string,
  edit: { draftId?: string; added: string[]; removed: string[] }, writeRecord: () => Promise<T>,
): Promise<T> {
  const draftDir = edit.draftId ? scratch : undefined;
  requireTaskAttachmentDirectory(scratch, userLocalRoot(uid));
  requireTaskAttachmentDirectory(attachmentDir, userCloudRoot(uid));
  await fs.mkdir(scratch, { recursive: true });
  // Cancelling an edit must never discard a backup if rollback itself fails.
  const workDir = await fs.mkdtemp(path.join(path.dirname(scratch), '.save-'));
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
        log.error('attachment rollback failed', { error: logErrorSummary(rollbackError) });
      }
    }
    throw error;
  } finally {
    if (!keepBackups) {
      await fs.rm(workDir, { recursive: true, force: true }).catch(error => {
        log.warn('attachment save cleanup failed', { error: logErrorSummary(error) });
      });
      if (!draftDir) await fs.rmdir(scratch).catch(() => {});
    }
  }
}
