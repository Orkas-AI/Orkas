import * as fs from 'node:fs';
import * as path from 'node:path';
import { appConversationRoot, projectMetaFile, userRoot } from '../../paths';
import { readJsonlPage, readJsonSync } from '../../storage';
import { conversationMessageReadFile, findProjectIdForConversation } from '../../util/project-layout';
import { isDraftAttachmentCid, resolveAttachmentAbsPath } from '../chat_attachments';
import type { GroupMessage } from './visibility';

type Authorization = 'authorized' | 'missing' | 'ambiguous' | 'changed';

// Parse literal path syntax only. Do not infer an import request or resolve
// relative paths, parent directories, URLs, or model-authored references.
export function literalImportPaths(text: string): string[] {
  const paths = new Set<string>();
  const add = (value: string) => {
    if (/^(?:\/(?!\/)|[A-Za-z]:[\\/])/.test(value)
      && !/[\u0000-\u001f\u007f]/.test(value)) paths.add(value);
  };
  const rest = text.replace(/`([^`\r\n]+)`|"([^"\r\n]+)"|'([^'\r\n]+)'|<([^<>\r\n]+)>/g,
    (_match, code, double, single, angle) => {
      add(code ?? double ?? single ?? angle);
      return ' ';
    });
  for (const match of rest.matchAll(/(?:^|[\s(（【「『])((?:\/(?!\/)|[A-Za-z]:[\\/])[^\s<>"'`，。；：！？、）】」』)\]]+)/g)) {
    add(match[1].replace(/[.,;!?]+$/, ''));
  }
  return [...paths];
}

// Filesystem change times provide conservative freshness evidence without
// persisting cross-device file capabilities. Unreadable/oversized trees or
// changes after the user's message require a fresh explicit source selection.
export function importSourceUnchangedSince(source: string, providedAt: number): boolean {
  if (!Number.isFinite(providedAt)) return false;
  const unchanged = (st: fs.Stats) => Math.floor(Math.max(st.mtimeMs, st.ctimeMs, st.birthtimeMs)) <= providedAt;
  let remaining = 1024;
  try {
    // A replaced symlink in an ancestor can redirect an otherwise old file.
    for (let part = path.resolve(source);;) {
      const st = fs.lstatSync(part);
      if (st.isSymbolicLink() && !unchanged(st)) return false;
      const parent = path.dirname(part);
      if (parent === part) break;
      part = parent;
    }
    const visit = (entry: string): boolean => {
      if (--remaining < 0) return false;
      const st = fs.lstatSync(entry);
      if (!unchanged(st)) return false;
      if (st.isSymbolicLink()) return false;
      if (st.isFile()) return true;
      if (!st.isDirectory()) return false;
      return fs.readdirSync(entry).every((name) => visit(path.join(entry, name)));
    };
    return visit(fs.realpathSync(source));
  } catch { return false; }
}

export interface SkillAttachmentRef {
  uid: string;
  cid: string;
  messageId: string;
  name: string;
  projectId: string | null;
}

function checkAttachmentScope(uid: string, cid: string, projectId: string | null): void {
  if (isDraftAttachmentCid(cid) || appConversationRoot(uid, cid) || findProjectIdForConversation(uid, cid) !== projectId) {
    throw new Error('Conversation scope changed');
  }
  if (projectId && readJsonSync(projectMetaFile(uid, projectId), { strict: true }).project_id !== projectId) {
    throw new Error('Project unavailable');
  }
}

function isOwnMessage(uid: string, message: GroupMessage): boolean {
  // Older imported histories can identify a different message author.
  const author = (message as GroupMessage & { shared_author_uid?: unknown }).shared_author_uid;
  return message.from === 'user' && !message.deleted_at && (author == null || author === uid);
}

// An explicit attachment or preview needs only its original message. Earlier
// implicit references still require the complete bounded history for uniqueness.
async function sourceRecords(uid: string, cid: string, stopAt?: string): Promise<GroupMessage[]> {
  let records: GroupMessage[] = [];
  let before: number | null | undefined;
  let bytes = 0;
  const file = conversationMessageReadFile(uid, cid);
  for (;;) {
    const page = await readJsonlPage<GroupMessage>(file, 128, before, { strict: true });
    if (stopAt) {
      const match = page.records.find(row => row.id === stopAt);
      if (match) return [match];
    }
    records = page.records.concat(records);
    bytes += Buffer.byteLength(JSON.stringify(page.records), 'utf8');
    if (records.length > 1024 || bytes > 2 * 1024 * 1024) return [];
    if (page.nextCursor === null) return records;
    before = page.nextCursor;
  }
}

export async function bindSkillAttachment(
  uid: string, cid: string, projectId: string | null, messageId: string, source: string, previous?: SkillAttachmentRef,
): Promise<SkillAttachmentRef | undefined> {
  const name = path.basename(source);
  if (!messageId || path.extname(name).toLowerCase() !== '.zip') return;
  checkAttachmentScope(uid, cid, projectId);
  if (previous && (previous.uid !== uid || previous.cid !== cid || previous.projectId !== projectId
    || previous.name !== name || previous.messageId !== messageId)) return;
  const rows = await sourceRecords(uid, cid, messageId);
  const message = rows.find(row => row.id === messageId);
  if (!message || !isOwnMessage(uid, message) || !message.attachments?.includes(name)) return;
  const resolved = resolveAttachmentAbsPath(uid, cid, name);
  if (!resolved.ok || resolved.absPath !== source
    || !importSourceUnchangedSince(source, message.received_at_ms ?? Date.parse(message.ts))) return;
  return { uid, cid, messageId, name, projectId };
}

// Bind the real file, not a directory exception. Allow a canonicalized account
// root (e.g. /var on macOS), but no redirected path below it.
export function matchesSkillAttachment(uid: string, ref: SkillAttachmentRef, source: string, realSource: string): boolean {
  try {
    if (uid !== ref.uid) return false;
    checkAttachmentScope(uid, ref.cid, ref.projectId);
    const resolved = resolveAttachmentAbsPath(uid, ref.cid, ref.name);
    const root = userRoot(uid);
    return resolved.ok && resolved.absPath === source && path.extname(source).toLowerCase() === '.zip'
      && fs.lstatSync(root).isDirectory()
      && fs.lstatSync(source).isFile() && fs.realpathSync.native(source) === realSource
      && realSource === path.join(fs.realpathSync.native(root), path.relative(root, source));
  } catch { return false; }
}

export async function historicalSkillImportAuthorization(
  userId: string, cid: string, currentMessageId: string, sourcePath: string,
): Promise<Authorization | { attachmentMessageId: string }> {
  const records = await sourceRecords(userId, cid);
  const currentIndex = records.findIndex((message) => message.id === currentMessageId);
  if (currentIndex < 0) return 'missing';
  const sources = new Map<string, number>();
  const target = path.resolve(sourcePath);
  let attachment: GroupMessage | undefined;
  for (const message of records.slice(0, currentIndex)) {
    if (!isOwnMessage(userId, message)) continue;
    // Legacy seconds-only timestamps remain conservative: never round up
    // and accidentally authorize a change within that second.
    const providedAt = message.received_at_ms ?? Date.parse(message.ts);
    if (!Number.isFinite(providedAt)) return 'missing';
    const candidates = literalImportPaths(message.text || '');
    for (const name of message.attachments || []) {
      // Other attachment kinds cannot be native package sources.
      if (path.extname(name).toLowerCase() !== '.zip') continue;
      const resolved = resolveAttachmentAbsPath(userId, cid, name);
      if (!resolved.ok) return 'missing';
      if (resolved.absPath === target) attachment = message;
      candidates.push(resolved.absPath);
    }
    for (const candidate of candidates) {
      if (!path.isAbsolute(candidate)) continue;
      let st: fs.Stats;
      try { st = fs.statSync(candidate); } catch { return 'missing'; }
      if (!st.isDirectory() && !(st.isFile() && path.extname(candidate).toLowerCase() === '.zip')) continue;
      const key = path.resolve(candidate);
      sources.set(key, Math.max(sources.get(key) ?? 0, providedAt));
    }
  }
  if (!sources.has(target)) return 'missing';
  if (sources.size !== 1) return 'ambiguous';
  if (!importSourceUnchangedSince(target, sources.get(target)!)) return 'changed';
  return attachment ? { attachmentMessageId: attachment.id } : 'authorized';
}
