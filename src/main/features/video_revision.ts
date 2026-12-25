import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { changes, id, version, type BoardPatch } from './video_revision_schema';
import { isPathAllowed } from '../util/path-sandbox';
import { readConversationAuthoringDir } from './group_chat/conv_workspace';
import { uploadAttachment } from './chat_attachments';
import { readDirectionSnapshot } from './video_shot_plan';

const MiB = 1024 * 1024;

function parseRevision(raw: string) {
  requireSource(typeof raw === 'string' && Buffer.byteLength(raw) <= MiB);
  return changes.parse(JSON.parse(raw));
}

// Use the standalone editor's inert draft slot. Local playback may contain
// absolute project paths. A portable copy must leave those behind.
export async function portableCanvasRevision(file: string, revision: string, raw: string, format: 'html' | 'json') {
  const patch = parseRevision(raw);
  requireSource(patch.base === revision);
  if (format === 'json') return JSON.stringify(patch, null, 2);
  requireSource(!patch.restore);
  const stat = await fs.promises.lstat(file);
  requireSource(stat.isFile() && stat.size <= 64 * MiB);
  const page = await fs.promises.readFile(file, 'utf8');
  const slot = '<div id="draft" hidden></div>';
  requireSource(page.includes(slot) && page.includes(revision));
  const escaped = JSON.stringify(patch).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  return page.replace(/<div id="local-takes" hidden>[^<]*<\/div>/g, '')
    .replace(/<div id="playback" hidden>[^<]*<\/div>/g, '<div id="playback" hidden></div>')
    .replace(slot, () => '<div id="draft" hidden>' + escaped + '</div>');
}

function requireSource(value: unknown): asserts value {
  if (!value) throw new Error('Video revision unavailable.');
}

function readRecord(file: string, limit: number) {
  const stat = fs.lstatSync(file);
  requireSource(stat.isFile() && stat.size <= limit);
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/** Every row names a shot or subject of this board, and none touches a locked shot. */
export function checkPatchRows(board: Record<string, any>, patch: BoardPatch, canvas: boolean) {
  for (const rows of [patch.changes, patch.timings ?? [], patch.descriptions ?? []]) {
    requireSource(new Set(rows.map(row => row.id)).size === rows.length);
  }
  const shots = new Map<string, boolean>(board.shots.map((s: { id: string; locked?: boolean }) => [s.id, !!s.locked]));
  const local3d = new Set(board.shots.filter((s: { scene3d?: unknown }) => s.scene3d).map((s: { id: string }) => s.id));
  for (const row of [...patch.changes, ...(patch.timings ?? [])]) {
    requireSource(shots.has(row.id) && Object.keys(row).length > 1);
    if ('tuning' in row) requireSource(local3d.has(row.id));
    if (shots.get(row.id)) requireSource('locked' in row && row.locked === false && Object.keys(row).length === 2);
  }
  if (canvas) {
    const fixed = new Set(board.shots.filter((s: { locked?: boolean }) => s.locked)
      .flatMap((s: { subjects?: string[] }) => s.subjects ?? []));
    for (const row of patch.descriptions ?? []) {
      requireSource(!fixed.has(row.id) && board.subjects?.some((s: { id: string }) => s.id === row.id));
    }
    if (patch.look) requireSource(![...shots.values()].includes(true) && board.looks?.some((l: { id: string }) => l.id === patch.look));
    const last = board.shots.findLastIndex((s: { locked?: boolean }) => s.locked);
    for (const row of patch.timings ?? []) {
      const i = board.shots.findIndex((s: { id: string }) => s.id === row.id);
      if (row.frames !== undefined) requireSource(row.frames > 0 && i > last);
      if (row.transition_frames !== undefined) requireSource(i > 0 && !board.shots[i - 1].locked);
    }
  }
  return shots;
}

// The HTML frame supplies data only. Production, clip, task, version and attachment
// name come from the native window and the current on-disk project. The installed
// direction importer independently verifies the revision again when it is applied.
export async function stageVideoRevision(uid: string, cid: string, file: string, raw: string, active: () => boolean) {
  const { info, video, version } = await stage(uid, cid, file, raw, active, false);
  return { attachment: info.name, video, version };
}

// A native canvas draft has no authority to approve, render, or send a message.
// The independent preview window still requires the actual delivery receipt.
export async function stageCanvasRevision(uid: string, cid: string, file: string, raw: string, active: () => boolean) {
  return (await stage(uid, cid, file, raw, active, true)).info;
}

async function stage(uid: string, cid: string, file: string, raw: string, active: () => boolean, canvas: boolean) {
  const patch = parseRevision(raw);
  const root = await readConversationAuthoringDir(uid, cid);
  requireSource(active() && root && path.isAbsolute(file) && isPathAllowed(file, [root]));
  const relative = path.relative(root, file).split(path.sep);
  const [videos, clip, direction, number, page] = relative.slice(-5);
  requireSource(videos === 'videos' && id.safeParse(clip).success && direction === 'direction'
    && /^\d{6}$/.test(number) && page === 'storyboard.html' && !relative.includes('..'));
  let target = root;
  for (const segment of relative) {
    target = path.join(target, segment);
    requireSource(!fs.lstatSync(target).isSymbolicLink());
  }
  const dir = path.dirname(file);
  const production = path.resolve(dir, '../../../..');
  const snapshot = await readDirectionSnapshot(production, clip);
  requireSource(snapshot && !path.relative(snapshot.folder, dir) && (canvas || !('projected' in snapshot)));
  const { revision, data: board } = snapshot;
  const draft = canvas && board.handoff !== false && !board.delivery && !patch.restore &&
    ((board.output === 'video' && (board.next === 'review' || board.next === 'produce')) ||
      (['script', 'storyboard'].includes(board.output) && board.next === 'document'));
  requireSource(board.number === Number(number) && revision === patch.base && (draft ||
    (board.output === 'video' && board.next === 'produce' && version.safeParse(board.delivery?.id).success))
    && createHash('sha256').update(JSON.stringify(board)).digest('hex') === revision);
  const shots = checkPatchRows(board, patch, canvas);
  if (patch.style !== undefined) {
    const locking = new Set(patch.changes.filter(row => row.locked).map(row => row.id));
    requireSource([...shots].some(([id, locked]) => !locked && !locking.has(id)));
  }
  requireSource(patch.changes.length || patch.timings?.length || patch.title || patch.look || patch.style !== undefined || patch.descriptions?.length
    || Object.keys(patch.creative || {}).length || patch.restore);
  if (patch.restore) {
    requireSource(patch.restore !== board.delivery.id && !patch.changes.length
      && Object.keys(patch).length === 4 && ![...shots.values()].includes(true)
      && board.history?.some((item: { id: string; number: number }) => item.id === patch.restore && item.number < board.number));
  }
  if (canvas && patch.restore) {
    const { archivedCanvasCut } = await import('./video_canvas_board');
    requireSource(await archivedCanvasCut(production, clip, revision, patch.restore));
  }
  const assertCurrent = async () => {
    requireSource((await readDirectionSnapshot(production, clip))?.revision === revision);
    requireSource(active() && !fs.readdirSync(path.dirname(dir)).some(n => /^\d{6}$/.test(n) && n > number));
    if (draft && !board.history?.length) return;
    const ledger = readRecord(path.join(production, 'versions.json'), 8 * MiB);
    const latest = ledger.versions.findLast((row: { video_id?: string }) =>
      row && row.video_id === (board.history?.at(-1)?.video === null ? undefined : clip));
    const source = board.delivery ?? board.history.at(-1);
    requireSource(latest && latest.id === source.id && latest.sha256 === source.sha256);
    if (canvas && patch.restore) {
      const entry = board.history.find((item: { id: string }) => item.id === patch.restore);
      requireSource(ledger.versions.some((row: { video_id?: string; id: string; sha256: string }) =>
        row.id === entry.id && (row.video_id ?? null) === entry.video && row.sha256 === entry.sha256));
    }
  };
  await assertCurrent();
  const result = await uploadAttachment(uid, cid, 'changes-' + board.number + '.json', Buffer.from(raw));
  requireSource(result.ok);
  await assertCurrent();
  return { info: result.info, video: clip, version: String(board.delivery?.id ?? board.number) };
}
