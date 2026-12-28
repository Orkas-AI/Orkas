import * as crypto from 'node:crypto';
import * as fs from 'node:fs';

/** sha256 of a file's bytes, hex. Returns undefined on any IO error so callers
 *  fall through to whatever fallback they implement (typically: pretend the
 *  file has no recorded sha — preserves pre-feature behaviour). */
export function sha256OfFile(absPath: string): string | undefined {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(absPath)).digest('hex');
  } catch {
    return undefined;
  }
}

/** Hashes of files that are asked about often, kept while the file is the same one (the oldest go first). */
const REMEMBERED_HASHES = 2048;
const remembered = new Map<string, { stamp: string; sha256: string }>();

const fileStamp = (stat: fs.Stats) => `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;

/** sha256 of a file, hashed again only when the file changed; null when it cannot be read. */
export async function rememberedSha256(absPath: string): Promise<string | null> {
  const before = await fs.promises.stat(absPath).catch(() => null);
  const stamp = before?.isFile() ? fileStamp(before) : null;
  const known = remembered.get(absPath);
  remembered.delete(absPath);
  if (known && known.stamp === stamp) {
    remembered.set(absPath, known);
    return known.sha256;
  }
  const sha256 = await sha256OfFileStream(absPath).catch(() => null);
  const after = await fs.promises.stat(absPath).catch(() => null);
  // Kept only for bytes that did not change while they were read.
  if (sha256 && stamp && after && fileStamp(after) === stamp) {
    remembered.set(absPath, { stamp, sha256 });
    while (remembered.size > REMEMBERED_HASHES) remembered.delete(remembered.keys().next().value as string);
  }
  return sha256;
}

/** Test hook: forget the hashes kept so far. */
export function forgetHashesForTest(): void {
  remembered.clear();
}

/** Streaming sha256 of a file, hex. Large media (rendered videos) must not be
 *  buffered whole into the main process just to be hashed. */
export function sha256OfFileStream(absPath: string, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(absPath, { signal });
    stream.on('data', (chunk: Buffer) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}
