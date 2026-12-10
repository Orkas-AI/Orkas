import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import Database from 'better-sqlite3';
import { userActivityScanStoreFile } from '../../paths';

const CHECKPOINT_BYTE_LIMIT = 2 * 1024 * 1024;
const STORE_BYTE_LIMIT = 16 * 1024 * 1024;

/** The checkpoint and its current window's receipts commit together. */
export class ActivityScanStore {
  private readonly readRow;
  private readonly findReceipt;
  private readonly commit;

  constructor(db: Database.Database) {
    const pageSize = db.pragma('page_size', { simple: true }) as number;
    db.pragma(`max_page_count = ${Math.floor(STORE_BYTE_LIMIT / pageSize)}`);
    db.exec(`
      CREATE TABLE IF NOT EXISTS checkpoint (
        id INTEGER PRIMARY KEY CHECK (id = 1), revision INTEGER NOT NULL, snapshot TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS receipt (digest BLOB PRIMARY KEY) WITHOUT ROWID;
    `);
    this.readRow = db.prepare<[], { revision: number; snapshot: string }>('SELECT revision, snapshot FROM checkpoint WHERE id = 1');
    this.findReceipt = db.prepare<[Buffer]>('SELECT 1 FROM receipt WHERE digest = ?');
    const create = db.prepare('INSERT OR IGNORE INTO checkpoint VALUES (1, 1, ?)');
    const update = db.prepare('UPDATE checkpoint SET revision = revision + 1, snapshot = ? WHERE id = 1 AND revision = ?');
    const clear = db.prepare('DELETE FROM receipt');
    const record = db.prepare('INSERT OR IGNORE INTO receipt (digest) VALUES (?)');
    this.commit = db.transaction((revision: number | undefined, snapshot: string, receipts: readonly string[], reset: boolean) => {
      const saved = revision === undefined ? create.run(snapshot) : update.run(snapshot, revision);
      if (saved.changes !== 1) throw new Error('activity_scan_changed');
      if (reset) clear.run();
      for (const receipt of receipts) record.run(Buffer.from(receipt, 'base64url'));
      return (revision ?? 0) + 1;
    });
  }

  readCheckpoint(): { revision: number; snapshot: unknown } | undefined {
    const row = this.readRow.get();
    return row && { revision: row.revision, snapshot: JSON.parse(row.snapshot) };
  }

  hasReceipt(digest: string): boolean {
    return this.findReceipt.get(Buffer.from(digest, 'base64url')) !== undefined;
  }

  save(revision: number | undefined, value: object, receipts: readonly string[], reset: boolean, canCommit: () => boolean): number {
    const snapshot = JSON.stringify(value);
    if (Buffer.byteLength(snapshot) > CHECKPOINT_BYTE_LIMIT) throw new Error('activity_scan_limit');
    if (!canCommit()) throw new Error('activity_cancelled');
    return this.commit(revision, snapshot, receipts, reset);
  }
}

export async function withActivityScanStore<T>(uid: string, sourceId: string,
  use: (store: ActivityScanStore) => T | Promise<T>): Promise<T> {
  const file = userActivityScanStoreFile(uid, sourceId);
  await mkdir(dirname(file), { recursive: true });
  // A busy writer defers the scan to its next attempt instead of blocking Main.
  const db = new Database(file, { timeout: 0 });
  try { return await use(new ActivityScanStore(db)); }
  finally { db.close(); }
}
