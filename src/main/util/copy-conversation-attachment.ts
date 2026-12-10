import * as fs from 'node:fs/promises';
import type { Stats } from 'node:fs';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import { createLogger } from '../logger';
import { copyLocalFileAtomic, withLocalImportLock } from './file-import';
import { logErrorSummary } from './log-redact';
import { isPathAllowed } from './path-sandbox';
import { sha256OfFileStream } from './sha256';

const log = createLogger('conversation-attachment-copy');

/** Copy a validated attachment name from a task folder into a conversation.
 * Historical messages keep their original file names and bytes. */
export async function copyConversationAttachment(
  sourceDir: string, destinationDir: string, cloudRoot: string, name: string,
): Promise<string | null> {
  return withLocalImportLock(destinationDir, async () =>
    (await copyAttachment(sourceDir, destinationDir, cloudRoot, name))?.name ?? null);
}

/** Prepare one dispatch's complete attachment set. Serializing copies into
 * the same pool keeps another task from reusing a copy being rolled back. */
export async function copyConversationAttachments(
  sourceDir: string, destinationDir: string, cloudRoot: string, names: string[],
): Promise<string[]> {
  if (!isPathAllowed(sourceDir, [cloudRoot])) throw new Error('attachment source out of scope');
  return withLocalImportLock(destinationDir, async () => {
    const namesForSend: string[] = [];
    const owned = new Map<string, Stats>();
    try {
      for (const name of names) {
        const result = await copyAttachment(sourceDir, destinationDir, cloudRoot, name);
        if (!result) throw new Error('attachment source unavailable');
        namesForSend.push(result.name);
        if (result.publishedStat) owned.set(path.join(destinationDir, result.name), result.publishedStat);
      }
      return namesForSend;
    } catch (error) {
      for (const [target, published] of owned) {
        try {
          if (!isPathAllowed(destinationDir, [cloudRoot])) break;
          const current = await attachmentStat(target);
          if (current?.isFile() && current.dev === published.dev && current.ino === published.ino
              && current.size === published.size && current.mtimeMs === published.mtimeMs
              && current.birthtimeMs === published.birthtimeMs) {
            await fs.unlink(target);
          }
        } catch (rollbackError) {
          log.warn('dispatch attachment rollback failed', logErrorSummary(rollbackError));
        }
      }
      throw error;
    }
  });
}

async function copyAttachment(
  sourceDir: string, destinationDir: string, cloudRoot: string, name: string,
): Promise<{ name: string; publishedStat?: Stats } | null> {
  if (!isPathAllowed(destinationDir, [cloudRoot])) throw new Error('attachment destination out of scope');
  const source = path.join(sourceDir, name);
  const sourceStat = await attachmentStat(source);
  if (!sourceStat?.isFile()) return null;
  const ext = path.extname(name);
  const stem = path.basename(name, ext);
  let hash: Promise<string> | undefined;
  const sourceHash = () => hash ??= sha256OfFileStream(source);
  const alternatives = [
    () => name,
    async () => `${stem}-${(await sourceHash()).slice(0, 12)}${ext}`,
    () => `${stem}-${randomBytes(6).toString('hex')}${ext}`,
  ];
  for (const candidate of alternatives) {
    const targetName = await candidate();
    const target = path.join(destinationDir, targetName);
    const existing = await attachmentStat(target);
    if (existing) {
      if (existing.isFile() && existing.size === sourceStat.size && await sha256OfFileStream(target) === await sourceHash()) {
        return { name: targetName };
      }
      continue;
    }
    if (!isPathAllowed(destinationDir, [cloudRoot])) throw new Error('attachment destination out of scope');
    try {
      const publishedStat = await copyLocalFileAtomic(source, target, { bytes: sourceStat.size, mtimeMs: sourceStat.mtimeMs });
      return { name: targetName, publishedStat };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'E_IMPORT_TARGET_EXISTS') throw error;
    }
  }
  throw new Error('attachment copy destination unavailable');
}

async function attachmentStat(file: string): Promise<Stats | null> {
  try { return await fs.lstat(file); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}
