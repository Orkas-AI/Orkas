import type { GroupMessage } from './visibility';
import { sanitizeLogTextForUpload } from '../../util/log-sanitize';

// Desktop-only details are deliberately absent from the canonical message.
// The worker and IPC can load separate module instances on the same host.
const key = Symbol.for('orkas.group_chat.provider_error_display');
const details: Map<string, string> = ((globalThis as any)[key] ??= new Map<string, string>());
const MAX_RECENT_ERRORS = 64;

function messageKey(uid: string, cid: string, id: string): string {
  return `${uid}\u0000${cid}\u0000${id}`;
}

export function rememberProviderErrorDetail(uid: string, cid: string, id: string, detail: string): void {
  if (details.size >= MAX_RECENT_ERRORS) {
    const oldest = details.keys().next().value;
    if (oldest !== undefined) details.delete(oldest);
  }
  // Encode punctuation so the bubble's Markdown renderer receives plain text
  // even when a provider returns markup, links, or media syntax.
  const plain = sanitizeLogTextForUpload(detail).slice(0, 400).replace(/[^\p{L}\p{N} \t]/gu, char => `&#${char.codePointAt(0)};`);
  details.set(messageKey(uid, cid, id), plain);
}

export function projectProviderErrorDetail(uid: string, cid: string, message: GroupMessage): GroupMessage {
  const detail = details.get(messageKey(uid, cid, message.id));
  return detail
    ? { ...message, text: `${message.text} <span>${detail}</span>` }
    : message;
}
