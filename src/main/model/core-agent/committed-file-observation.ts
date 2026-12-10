import * as fs from 'node:fs';
import type { FileChangeObservation, ToolResult } from '#core-agent';

type FileBefore = { exists: boolean; bytes?: number };

/** Capture only the chosen output, under the producer's existing write lock.
 * Observation failures must not change the outcome of a file operation. */
export function observeFileBefore(abs: string): FileBefore | undefined {
  try {
    const stat = fs.statSync(abs);
    return stat.isFile() ? { exists: true, bytes: stat.size } : undefined;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? { exists: false } : undefined;
  }
}

/** Call only after the producer has successfully committed the final file.
 * No directory walk, content read, or publication side effect. */
export function observeCommittedFile(
  abs: string, before: FileBefore | undefined, options: { bytes?: number; binary?: boolean } = {},
): FileChangeObservation | undefined {
  if (!before) return undefined;
  const after = options.bytes === undefined ? observeFileBefore(abs) : undefined;
  if (after?.exists === false) return undefined;
  const bytes = options.bytes ?? after?.bytes;
  return {
    operation: before.exists ? 'update' : 'create',
    sourcePath: abs,
    beforeExists: before.exists,
    afterExists: true,
    ...(before.bytes === undefined ? {} : { beforeBytes: before.bytes }),
    ...(bytes === undefined ? {} : { afterBytes: bytes }),
    ...(options.binary === undefined ? {} : { binary: options.binary }),
    coverage: 'partial',
  };
}

/** Reuse an already-computed content hash rather than reading a second time. */
export function recordCommittedHash(change: FileChangeObservation | undefined, hash: string): void {
  if (!change) return;
  change.afterHash = hash;
  // An update without a prior content hash cannot establish byte equality.
  if (!change.beforeExists && change.afterBytes !== undefined) change.coverage = 'exact';
}

export function withCommittedFile(result: ToolResult, change: FileChangeObservation | undefined): ToolResult {
  if (!change) return result;
  // Post-commit errors retain existing deliverables, but not a file that is
  // already known to have disappeared. No extra probe on the success path.
  if (result.isError && observeFileBefore(change.sourcePath)?.exists === false) return result;
  return {
    ...result,
    observations: {
      ...result.observations,
      fileChanges: [...(result.observations?.fileChanges ?? []), change],
    },
  };
}
