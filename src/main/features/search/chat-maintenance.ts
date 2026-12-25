import type Database from 'better-sqlite3';
import { shrinkChatProjection } from './chat-projection';

// Bound candidates, not successful deletions. A fully live dictionary must
// yield just as often as a stale one. All seeks use existing primary keys.
const TERM_BATCH = 512;
const MAX_PAYLOAD = 512 * 1024;
const UNREFERENCED = 'NOT EXISTS (SELECT 1 FROM chat_postings WHERE term_id = chat_terms.id)';

function cursor(db: Database.Database, key: string): string | undefined {
  return db.prepare('SELECT value FROM chat_meta WHERE key = ?').pluck().get(key) as string | undefined;
}

function advance(db: Database.Database, key: string, value: string): void {
  db.prepare('INSERT OR REPLACE INTO chat_meta VALUES (?, ?)').run(key, value);
}

function shrinkBatch(db: Database.Database, position?: string): void {
  const [cid, index] = position ? JSON.parse(position) : ['', -1];
  const rows = db.prepare(`SELECT cid, msg_index, CASE WHEN length(payload) <= ? THEN payload END AS payload
    FROM chat_projections WHERE (cid, msg_index) > (?, ?) ORDER BY cid, msg_index LIMIT 32`);
  const changes: Array<{ cid: string; index: number; payload: Buffer }> = [];
  let next = 'done', bytes = 0;
  const deadline = performance.now() + 8;
  // Close the SELECT before modifying its table. The outer transaction makes
  // a concurrent replacement a busy snapshot, never a stale overwrite.
  for (const row of rows.iterate(MAX_PAYLOAD, cid, index) as Iterable<{ cid: string; msg_index: number; payload?: Buffer }>) {
    next = JSON.stringify([row.cid, row.msg_index]);
    if (row.payload) {
      bytes += row.payload.length;
      const payload = shrinkChatProjection(row.payload);
      if (payload) changes.push({ cid: row.cid, index: row.msg_index, payload });
    }
    if (bytes >= MAX_PAYLOAD || performance.now() >= deadline) break;
  }
  const update = db.prepare('UPDATE chat_projections SET payload = ? WHERE cid = ? AND msg_index = ?');
  for (const row of changes) update.run(row.payload, row.cid, row.index);
  advance(db, 'projection_cursor', next);
}

/** Only the serialized writer calls this. Return true to request another
 * independently admitted batch. Progress commits with its mutations. */
export function maintainBatch(db: Database.Database): boolean {
  return db.transaction(() => {
    const retired = db.prepare('SELECT max(id) FROM (SELECT id FROM chat_retired_terms ORDER BY id LIMIT ?)')
      .pluck().get(TERM_BATCH);
    if (retired != null) {
      db.prepare(`DELETE FROM chat_terms WHERE id IN (SELECT id FROM chat_retired_terms WHERE id <= ?)
        AND ${UNREFERENCED}`).run(retired);
      db.prepare('DELETE FROM chat_retired_terms WHERE id <= ?').run(retired);
      return true;
    }
    // Old v2 stores have neither cursor. New stores start at 'done'.
    const terms = cursor(db, 'term_cursor');
    if (terms !== 'done') {
      const last = Number(terms || 0);
      const end = db.prepare('SELECT max(id) FROM (SELECT id FROM chat_terms WHERE id > ? ORDER BY id LIMIT ?)')
        .pluck().get(last, TERM_BATCH);
      if (end != null) {
        db.prepare(`DELETE FROM chat_terms WHERE id > ? AND id <= ? AND ${UNREFERENCED}`).run(last, end);
      }
      advance(db, 'term_cursor', end == null ? 'done' : String(end));
      return true;
    }
    const projections = cursor(db, 'projection_cursor');
    if (projections === 'done') return false;
    shrinkBatch(db, projections);
    return true;
  })();
}
