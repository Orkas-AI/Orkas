import * as fs from 'node:fs';
import { writeBytesAtomicSync } from '../storage';
import { readEditableText } from './text-preview';

export type LibraryArchiveConflict = {
  ok: false;
  error: 'target_exists';
  collision: { editRevision?: string };
};

/** The Library owner resolves the parent and supplies its valid numbered names. */
export function writeLibraryArchiveCopy(
  target: string,
  bytes: Uint8Array,
  numberedCandidates: Iterable<string> | null,
  replacementLimit: number,
): { ok: true; path: string } | LibraryArchiveConflict {
  for (const candidate of numberedCandidates ?? [target]) {
    if (fs.lstatSync(candidate, { throwIfNoEntry: false })) continue;
    try {
      writeBytesAtomicSync(candidate, bytes, { exclusive: true });
      return { ok: true, path: candidate };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }

  const collision: LibraryArchiveConflict['collision'] = {};
  if (replacementLimit > 0 && !numberedCandidates) {
    try {
      if (fs.lstatSync(target, { throwIfNoEntry: false })?.isFile()) {
        collision.editRevision = readEditableText(target, replacementLimit).editRevision;
      }
    } catch { /* The current file could not be pinned for replacement. */ }
  }
  return { ok: false, error: 'target_exists', collision };
}
