import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import path from 'node:path';
import { createLogger } from '../../logger';
import { safeId } from '../../storage';
import { assertLocalImportTarget, copyLocalFileAtomic } from '../../util/file-import';
import { logErrorSummary } from '../../util/log-redact';
import { isPathAllowed } from '../../util/path-sandbox';
import { chatAttachmentDirForConversation } from '../../util/project-layout';
import { layoutPath, MAX_LAYOUT_BYTES, validOutputPath } from '../../util/task-file-layout';
import { snapshotArtifactRevision } from '../chat_artifacts';
import { readConversationAuthoringDir, resolveConversationWorkspace } from './conv_workspace';
import type { ChatMessageReference } from './visibility';

const log = createLogger('quote-files');

/** Copy the source task's recorded files into the destination's attachment scope. */
export async function snapshotLocalQuoteFiles(uid: string, cid: string, reference: ChatMessageReference) {
  const snapshot = reference.forwarded;
  const files: Array<{ name: string; path: string }> = [];
  if (!snapshot || !(snapshot.local_outputs?.length || snapshot.local_attachments?.length
    || snapshot.artifacts?.length)) return files;
  const seed = randomUUID().replaceAll('-', '');
  const sourceAttachmentDir = chatAttachmentDirForConversation(uid, reference.source_cid);
  const destinationAttachmentDir = chatAttachmentDirForConversation(uid, cid);
  const root = path.join(destinationAttachmentDir, 'forwarded');
  const workspace = await resolveConversationWorkspace(uid, reference.source_cid);
  const authoringDir = await readConversationAuthoringDir(uid, reference.source_cid);
  const roots = [workspace.directory, workspace.root, ...(authoringDir ? [authoringDir] : []), sourceAttachmentDir];
  const groups = roots.map(directory => ({ directory, id: randomUUID().replaceAll('-', '') }));
  const attachments = (snapshot.local_attachments || []).filter(name => validOutputPath(name, name))
    .map(name => path.join(sourceAttachmentDir, name));
  const paths = [...new Set([...(snapshot.local_outputs || []), ...attachments])].slice(0, 40);
  let remaining = MAX_LAYOUT_BYTES;

  for (const source of paths) {
    const name = path.basename(source);
    const recorded = isPathAllowed(source, roots);
    if (!recorded) continue;
    let relative = '';
    for (const { directory, id } of groups) {
      const portable = layoutPath(directory, source);
      if (portable) {
        relative = id + '/' + portable;
        break;
      }
    }
    if (!relative) {
      const hash = createHash('sha256').update(source).digest('hex').slice(0, 16);
      relative = seed + '/' + hash + '/' + name;
    }
    if (!validOutputPath(relative, name)) continue;
    const target = path.join(root, relative);
    try {
      const stat = await lstat(source);
      if (!stat.isFile() || stat.size > remaining) continue;
      await assertLocalImportTarget(destinationAttachmentDir, target);
      await copyLocalFileAtomic(source, target, { bytes: stat.size, mtimeMs: stat.mtimeMs }, constants.COPYFILE_FICLONE);
      remaining -= stat.size;
      files.push({ name, path: relative });
    } catch (error) {
      log.debug('Quoted file snapshot unavailable', { error: logErrorSummary(error) });
    }
  }
  for (const artifact of (snapshot.artifacts || []).slice(0, 40 - files.length)) {
    if (!safeId(artifact.id) || remaining <= 0) continue;
    const relative = seed + '/app-' + artifact.id + '/index.html';
    const target = path.join(root, relative);
    try {
      await assertLocalImportTarget(destinationAttachmentDir, target);
      const directory = path.dirname(target);
      if (!await snapshotArtifactRevision(uid, reference.source_cid, artifact.id, artifact.revision, remaining, directory)) continue;
      files.push({ name: artifact.title, path: relative });
      for (const asset of await readdir(directory, { recursive: true, withFileTypes: true })) {
        if (!asset.isFile()) continue;
        const absolute = path.join(asset.parentPath, asset.name);
        remaining -= (await lstat(absolute)).size;
      }
    } catch (error) {
      log.debug('Quoted app snapshot unavailable', { error: logErrorSummary(error) });
    }
  }
  return files;
}

export async function resolveLocalQuoteFile(uid: string, cid: string, relative: string) {
  if (!safeId(cid) || typeof relative !== 'string' || !/^[a-f0-9]{32}\//.test(relative)
    || !validOutputPath(relative, relative.split('/').at(-1) || '')) return null;
  const root = chatAttachmentDirForConversation(uid, cid);
  const file = path.join(root, 'forwarded', relative);
  await assertLocalImportTarget(root, file);
  const stat = await lstat(file).catch(error => {
    if (error?.code === 'ENOENT') return null;
    throw error;
  });
  return stat?.isFile() ? file : null;
}
