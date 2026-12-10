import { activityTimestampInWindow, type ActivityItem } from './state';
import { boundedActivityPager, type ActivityPager } from './paging';
import { ActivityReadFailure, activityFailureReason } from './failures';

const PAGE_SIZE = 20;
const ID = /^[A-Za-z0-9_-]{1,128}$/;
const EXCLUDED_LABELS = ['SPAM', 'TRASH', 'CATEGORY_PROMOTIONS'];

function object(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function valueText(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function pageFromTool(tool: unknown): { messages: unknown[]; next: string } {
  const call = object(tool);
  if (call?.isError) throw new ActivityReadFailure('activity_mail_read_failed', activityFailureReason(call));
  if (!call || !Array.isArray(call.content) || call.content.length !== 1) throw new Error('activity_mail_read_failed');
  const text = object(call.content[0])?.text;
  if (typeof text !== 'string' || text.length > 512_000) throw new Error('activity_mail_invalid');
  const envelope = object(JSON.parse(text));
  if (!envelope) throw new Error('activity_mail_read_failed');
  const data = object(envelope.data) ?? envelope;
  const payload = object(data.response_data) ?? data;
  const failure = [envelope, data, payload].find(layer => layer.successful === false || layer.success === false
    || layer.ok === false || layer.error);
  if (failure) throw new ActivityReadFailure('activity_mail_read_failed', activityFailureReason(failure));
  const next = payload.nextPageToken;
  if (payload.messages === undefined && payload.resultSizeEstimate === 0 && next == null) return { messages: [], next: '' };
  if (!Array.isArray(payload.messages) || payload.messages.length > PAGE_SIZE) throw new Error('activity_mail_invalid');
  if (next != null && (typeof next !== 'string' || next.length > 2_048)) throw new Error('activity_mail_invalid');
  return { messages: payload.messages, next: typeof next === 'string' ? next : '' };
}

export async function readUnreadGmail(from: number, until: number,
  call: (args: Record<string, unknown>) => Promise<unknown>,
  pager: ActivityPager = boundedActivityPager,
): Promise<ActivityItem[]> {
  if (from >= until) return [];
  // The search query has second resolution. Recheck the exact half-open window
  // against Gmail metadata so messages on a boundary are never double-counted.
  const query = `in:inbox is:unread -in:spam -in:trash -category:promotions after:${Math.floor(from / 1000) - 1} before:${Math.ceil(until / 1000)}`;
  const window = { from, until };
  return pager.collect('mail', async token => {
    const { messages, next } = pageFromTool(await call({ query, label_ids: ['INBOX', 'UNREAD'], max_results: PAGE_SIZE,
      verbose: false, include_payload: false, ...(token ? { page_token: token } : {}) }));
    const items: ActivityItem[] = [];
    for (const raw of messages) {
      const row = object(raw);
      if (!row) throw new Error('activity_mail_invalid');
      const labels = row.labelIds;
      if (Array.isArray(labels) && (!labels.includes('UNREAD') || !labels.includes('INBOX')
        || EXCLUDED_LABELS.some(label => labels.includes(label)))) continue;
      const id = valueText(row.messageId ?? row.id, 129);
      const threadId = valueText(row.threadId, 129);
      const at = /^\d{13}$/.test(String(row.internalDate)) ? Number(row.internalDate) : Date.parse(String(row.messageTimestamp ?? ''));
      if (!ID.test(id) || !ID.test(threadId) || !Number.isFinite(at)) throw new Error('activity_mail_invalid');
      if (!activityTimestampInWindow(at, window)) continue;
      items.push({ id, threadId, at, subject: valueText(row.subject, 240), sender: valueText(row.sender, 180),
        preview: valueText(row.preview ?? row.snippet, 600) });
    }
    return { items, next: next || null };
  });
}

/** Verify the current grant can still read a referenced message without retaining the mailbox response. */
export async function verifyGmailActivitySource(threadId: string, messageIds: readonly string[],
  call: (args: Record<string, unknown>) => Promise<unknown>): Promise<void> {
  const messageId = messageIds[0];
  if (!messageId || !ID.test(messageId) || !ID.test(threadId)) throw new Error('activity_mail_invalid');
  const result = object(await call({ message_id: messageId, format: 'metadata' }));
  const part = Array.isArray(result?.content) && result.content.length === 1 ? object(result.content[0]) : null;
  if (result?.isError) throw new ActivityReadFailure('activity_mail_read_failed', activityFailureReason(result));
  if (typeof part?.text !== 'string' || part.text.length > 512_000) throw new Error('activity_mail_invalid');
  const envelope = object(JSON.parse(part.text));
  if (!envelope) throw new Error('activity_mail_invalid');
  const data = object(envelope.data) ?? envelope;
  const payload = object(data.response_data) ?? data;
  const failure = [envelope, data, payload].find(layer => layer.successful === false || layer.success === false
    || layer.ok === false || layer.error);
  if (failure) throw new ActivityReadFailure('activity_mail_read_failed', activityFailureReason(failure));
  if ((payload.messageId ?? payload.id) !== messageId || payload.threadId !== threadId) throw new Error('activity_mail_read_failed');
}
