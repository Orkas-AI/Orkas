import { createHash } from 'node:crypto';
import { localIsoAt } from '../../storage';
import { connectorActionRisk } from '../connectors/action_policy';
import type { ConnectorInstance } from '../connectors/types';
import { readUnreadGmail } from './gmail';
import { ActivityReadFailure, activityFailureReason } from './failures';
import { githubActivityUrl, sharePointActivityUrl } from './links';
import { ACTIVITY_PAGE_LIMIT, ACTIVITY_SCAN_STREAM_LIMIT, boundedActivityPager, type ActivityPager } from './paging';
import { sharePointActivityResource, validActivityResourceScope } from './resource-scope';
import { ACTIVITY_REFERENCE_ID_PATTERN, activityTimestampInWindow, approvalActivitySourceId, WOO_FULFILLMENT_DEFAULT_HOURS,
  type ActivityItem, type ActivityWindow } from './state';

type Args = Record<string, unknown>;
export type ReadTool = (name: string, args: Args) => Promise<unknown>;
export type ActivityPoller = (window: ActivityWindow, read: ReadTool, pager?: ActivityPager) => Promise<ActivityItem[]>;
const PAGE_SIZE = 20;
// These official MCP servers sometimes omit readOnlyHint. Keep this allowance
// restricted to the host poller and the exact reviewed operations.
const DOCUMENTED_READS: Record<string, readonly string[]> = {
  github: ['search_pull_requests', 'search_issues', 'list_notifications'],
  gitlab: ['list_todos'],
  intercom: ['INTERCOM_IDENTIFY_AN_ADMIN', 'INTERCOM_SEARCH_CONVERSATIONS'],
  zendesk: ['ZENDESK_GET_ABOUT_ME', 'ZENDESK_SEARCH_ZENDESK', 'ZENDESK_GET_TICKET_COMMENTS'],
  asana: ['ASANA_GET_MULTIPLE_WORKSPACES', 'ASANA_GET_MULTIPLE_TASKS'],
  clickup: ['CLICKUP_GET_AUTHORIZED_USER', 'CLICKUP_GET_AUTHORIZED_TEAMS_WORKSPACES', 'CLICKUP_GET_FILTERED_TEAM_TASKS'],
  boldsign: ['BOLDSIGN_DOCUMENT_LIST'],
  salesforce: ['SALESFORCE_GET_USER_INFO', 'SALESFORCE_RUN_SOQL_QUERY'],
  'google-tasks': ['GOOGLETASKS_LIST_TASK_LISTS', 'GOOGLETASKS_LIST_TASKS'],
  linear: ['list_issues'],
  atlassian: ['getAccessibleAtlassianResources', 'searchJiraIssuesUsingJql'],
  stripe: ['stripe_api_read', 'list_disputes'],
  paypal: ['list_disputes'],
};
const iso = (time: number) => new Date(time).toISOString();
const text = (value: unknown, max = 600) => typeof value === 'string' ? value.trim().slice(0, max) : '';

function record(value: unknown): Args {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('activity_invalid_payload');
  return value as Args;
}

function decode(reply: unknown): unknown {
  const result = record(reply);
  if (result.isError) throw new ActivityReadFailure('activity_read_failed', activityFailureReason(result));
  let payload = result.structuredContent;
  if (payload == null) {
    const parts = result.content;
    if (!Array.isArray(parts) || parts.length !== 1) throw new Error('activity_invalid_payload');
    const raw = record(parts[0]).text;
    if (typeof raw !== 'string' || Buffer.byteLength(raw) > 512_000) throw new Error('activity_invalid_payload');
    payload = JSON.parse(raw);
  }
  for (let depth = 0; depth < 4 && !Array.isArray(payload); depth++) {
    const row = record(payload);
    if (row.error || row.successful === false || row.success === false || row.ok === false
      || ('errcode' in row && row.errcode !== 0 && row.errcode !== '0')) {
      throw new ActivityReadFailure('activity_read_failed', activityFailureReason(row));
    }
    // A Stripe list owns both its data and continuation metadata.
    if (row.object === 'list' || (Array.isArray(row.data) && (Object.hasOwn(row, 'next_page') || Object.hasOwn(row, 'pagination')))
      || (Array.isArray(row.result) && Object.hasOwn(row, 'pageDetails'))) break;
    const nested = row.response_data ?? row.data ?? row.result;
    if (nested == null || typeof nested !== 'object') break;
    payload = nested;
  }
  return payload;
}

function rows(value: unknown, limit = PAGE_SIZE, sample = false): Args[] {
  if (!Array.isArray(value)) throw new Error('activity_invalid_page');
  if (!sample && value.length > limit) throw new Error('activity_page_limit');
  return value.slice(0, limit).map(record);
}

function item(idValue: unknown, atValue: unknown, subject: unknown, sender: unknown, preview: unknown, threadId?: unknown): ActivityItem {
  const id = stableId(idValue);
  const at = timestamp(atValue);
  if (!Number.isSafeInteger(at)) throw new Error('activity_invalid_timestamp');
  return { id, at, threadId: threadId ? stableId(threadId) : id, subject: text(subject, 240),
    sender: text(sender, 180), preview: text(preview) };
}

function timestamp(value: unknown): number {
  if (typeof value === 'number') return value >= 1e9 && value < 1e10 ? value * 1000 : value;
  if (typeof value !== 'string') return NaN;
  if (/^\d{13}$/.test(value)) return Number(value);
  if (/^\d{10}$/.test(value)) return Number(value) * 1000;
  return Date.parse(value);
}

function larkTimestamp(value: unknown, since: number): number {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(value)) return timestamp(value);
  // The CLI formats results in device time and discards seconds. Its search
  // already filters by start time, so retain the minute containing that bound.
  const minute = Date.parse(value.replace(' ', 'T'));
  return minute < since && minute + 60_000 > since ? since : minute;
}

function messageText(value: unknown): string {
  if (value && typeof value === 'object' && !Array.isArray(value)) return text(record(value).text);
  if (typeof value === 'string' && value.length <= 8_000 && value.startsWith('{')) {
    try { return messageText(JSON.parse(value)); } catch { return ''; }
  }
  return text(value);
}

function stableId(value: unknown): string {
  const raw = typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : text(value, 4096);
  if (!raw) throw new Error('activity_invalid_id');
  return /^[A-Za-z0-9._:-]{1,180}$/.test(raw) ? raw : createHash('sha256').update(raw).digest('hex');
}

function token(value: unknown): string | null {
  if (value == null || value === '') return null;
  if (typeof value !== 'string' || value.length > 2048) throw new Error('activity_invalid_page');
  return value;
}

function flaggedContinuation(hasMore: unknown, value: unknown): string | null {
  if (typeof hasMore !== 'boolean') throw new Error('activity_invalid_page');
  if (!hasMore) return null;
  const next = token(value);
  if (!next) throw new Error('activity_invalid_page');
  return next;
}

const github: ActivityPoller = (window, read, pager = boundedActivityPager) => pager.collect('notifications', async (_cursor, index) => {
  const reply = decode(await read('list_notifications', { since: iso(Math.max(0, window.from - 1000)),
    before: iso(window.until), perPage: PAGE_SIZE, page: index + 1 }));
  const page = rows(Array.isArray(reply) ? reply : record(reply).notifications, PAGE_SIZE, pager === boundedActivityPager);
  const items = page.filter(row => row.unread === true).flatMap(row => {
    const subject = record(row.subject);
    if (subject.type !== 'Issue' && subject.type !== 'PullRequest') return [];
    const repo = record(row.repository);
    const url = githubActivityUrl(subject.url);
    return [{ ...item(row.id, row.updated_at, subject.title, repo.full_name, row.reason), ...(url ? { urls: [url] } : {}) }];
  });
  return { items, next: page.length === PAGE_SIZE ? String(index + 2) : null };
});

const githubWork: ActivityPoller = async (window, read, pager = boundedActivityPager) => {
  const result: ActivityItem[] = [];
  const updated = `updated:${iso(window.from).slice(0, 10)}..${iso(window.until).slice(0, 10)}`;
  for (const [tool, kind, filter, label] of [
    ['search_pull_requests', 'pr', 'is:open user-review-requested:@me', 'Review requested'],
    ['search_issues', 'issue', 'is:issue is:open assignee:@me', 'Assigned to you'],
  ]) {
    result.push(...await pager.collect(kind, async (_cursor, index) => {
      const response = record(decode(await read(tool, { query: `${filter} ${updated} sort:updated-desc`, page: index + 1, perPage: PAGE_SIZE })));
      if (response.incomplete_results === true) throw new Error('activity_incomplete_results');
      const rawTotal = response.total_count;
      const total = typeof rawTotal === 'number' && Number.isSafeInteger(rawTotal) && rawTotal >= 0 ? rawTotal : null;
      const confirmedEmpty = response.items === undefined && response.incomplete_results === false
        && total !== null && total <= index * PAGE_SIZE;
      const page = confirmedEmpty ? [] : rows(response.items);
      const items = page.map(row => {
        const url = githubActivityUrl((row.pull_request as Args | undefined)?.html_url) ?? githubActivityUrl(row.html_url);
        return { ...item(`${kind}:${stableId(row.node_id ?? row.id)}`, row.updated_at, row.title,
          row.repository_url, `${label}. ${text(row.body)}`), ...(url ? { urls: [url] } : {}) };
      });
      const hasMore = page.length === PAGE_SIZE && (total === null || total > (index + 1) * PAGE_SIZE);
      const unverified = page.length < PAGE_SIZE && total !== null && total > index * PAGE_SIZE + page.length;
      return { items, next: hasMore ? String(index + 2) : null, ...(unverified ? { unverified: true } : {}) };
    }));
  }
  return result;
};

function larkMessages(window: ActivityWindow, read: ReadTool, pager: ActivityPager, direct: boolean): Promise<ActivityItem[]> {
  // The search API rejects fractional seconds. The local filter still enforces the exact window.
  const start = iso(Math.floor(window.from / 1000) * 1000).replace('.000Z', '+00:00');
  const end = iso(Math.ceil(window.until / 1000) * 1000).replace('.000Z', '+00:00');
  return pager.collect(direct ? 'direct' : 'mentions', async cursor => {
    const response = record(decode(await read('execute_read', { action: 'im.+messages-search', parameters: {
      as: 'user', ...(direct ? { chat_type: 'p2p', sender_type: 'user' } : { is_at_me: true }),
      no_reactions: true, start, end, page_size: PAGE_SIZE, ...(cursor ? { page_token: cursor } : {}),
    } })));
    const items = rows(response.messages).flatMap(row => {
      const at = larkTimestamp(row.create_time, window.from);
      if (row.deleted === true || row.msg_type === 'system' || !activityTimestampInWindow(at, window)) return [];
      const sender = row.sender ? record(row.sender) : {};
      if (direct) {
        const partner = row.chat_partner ? text(record(row.chat_partner).open_id) : '';
        // The P2P partner is the other participant. This excludes our own outgoing messages.
        if (row.chat_type !== 'p2p' || !partner || sender.id !== partner) return [];
      }
      const subject = direct ? 'Direct message' : `Mention in ${text(row.chat_name, 180) || 'chat'}`;
      return [item(row.message_id, at, subject, sender.name, messageText(row.content), row.thread_id ?? row.reply_to)];
    });
    return { items, next: flaggedContinuation(response.has_more, response.page_token) };
  });
}

const lark: ActivityPoller = async (window, read, pager = boundedActivityPager) => {
  const mentions = await larkMessages(window, read, pager, false);
  const direct = await larkMessages(window, read, pager, true);
  return [...new Map([...direct, ...mentions].map(row => [row.id, row])).values()];
};

export async function verifyLarkActivitySource(messageIds: readonly string[], read: ReadTool): Promise<void> {
  const ids = [...new Set(messageIds)].slice(0, 50);
  if (!ids.length || ids.some(id => !/^om_[A-Za-z0-9_-]+$/.test(id))) throw new Error('activity_invalid_reference');
  const result = record(decode(await read('execute_read', { action: 'im.+messages-mget',
    parameters: { as: 'user', message_ids: ids.join(','), no_reactions: true } })));
  const allowed = new Set(rows(result.messages, 50).filter(row => row.deleted !== true).map(row => row.message_id));
  if (ids.some(id => !allowed.has(id))) throw new Error('activity_read_failed');
}

export async function findLarkMessageReadStates(items: readonly ActivityItem[], read: ReadTool): Promise<Map<string, boolean | null>> {
  const batchSize = 50;
  const ids = [...new Set(items.map(item => item.id).filter(id => /^om_[A-Za-z0-9_-]+$/.test(id)))];
  const states = new Map<string, boolean | null>();
  for (let offset = 0; offset < ids.length; offset += batchSize) {
    const batch = ids.slice(offset, offset + batchSize);
    try {
      const payload = record(decode(await read('execute_read', {
        action: 'im.+messages-read-status', parameters: { as: 'user', message_ids: batch.join(',') },
      })));
      const unknown = new Set(Array.isArray(payload.invalid_message_ids) ? payload.invalid_message_ids : []);
      const requested = new Set(batch);
      for (const row of rows(payload.items ?? [], batchSize)) {
        const id = row.message_id;
        if (typeof id !== 'string' || !requested.has(id) || unknown.has(id) || typeof row.is_read !== 'boolean') continue;
        const prior = states.get(id);
        states.set(id, prior === undefined || prior === row.is_read ? row.is_read : null);
      }
    } catch (error) {
      if (error instanceof Error && error.message === 'activity_cancelled') throw error;
      // Missing scope, unsupported messages and provider errors leave read state unknown.
      break;
    }
  }
  return states;
}

async function dingTalkRead(read: ReadTool, action: string, parameters: Args): Promise<Args> {
  return record(decode(await read('execute_read', { action, parameters })));
}

const larkApprovals: ActivityPoller = (window, read, pager = boundedActivityPager) => {
  const start = Math.ceil(window.from / 1000);
  const end = Math.ceil(window.until / 1000) - 1;
  if (end < start) return Promise.resolve([]);
  return pager.collect('approvals', async cursor => {
    const payload = record(decode(await read('execute_read', { action: 'approval.tasks.query', parameters: {
      as: 'user', params: { topic: '1', start_timestamp: String(start), end_timestamp: String(end),
        page_size: PAGE_SIZE, ...(cursor ? { page_token: cursor } : {}) },
    } })));
    const items = rows(payload.tasks).flatMap(row => {
      const status = String(row.status).toLowerCase();
      const instance = String(row.instance_status ?? row.process_status).toLowerCase();
      if (!['1', 'pending'].includes(status) || !['1', 'running', 'pending'].includes(instance)) return [];
      // The provider applies the exact query window but this list omits each task's timestamp.
      return [item(row.task_id, window.until - 1, row.title || row.definition_name,
        row.initiator_name, 'This approval is waiting for your decision.')];
    });
    return { items, next: flaggedContinuation(payload.has_more, payload.page_token) };
  });
};

const dingTalkApprovals: ActivityPoller = (window, read, pager = boundedActivityPager) => pager.collect('approvals', async (_cursor, page) => {
  const payload = await dingTalkRead(read, 'oa.approval.list-pending', {
    start: iso(window.from), end: iso(window.until - 1), page: String(page + 1), limit: String(PAGE_SIZE),
  });
  if (typeof payload.hasMore !== 'boolean') throw new Error('activity_invalid_page');
  const items = rows(payload.values).flatMap(row => {
    if (row.status !== 'RUNNING' && row.status != null) return [];
    const reportedTime = row.processCreateTime ?? row.createTime;
    const at = reportedTime == null ? window.until - 1 : timestamp(reportedTime);
    if (!activityTimestampInWindow(at, window)) return [];
    return [item(row.processInstanceId, at,
      row.title ?? row.processInstanceTitle, row.originatorName ?? row.originatorUserName, 'This approval is waiting for your decision.')];
  });
  return { items, next: payload.hasMore ? String(page + 2) : null };
});

function dingTalkMessages(window: ActivityWindow, read: ReadTool, pager: ActivityPager, direct?: { chats: Set<string>; userId: string }): Promise<ActivityItem[]> {
  return pager.collect(direct ? 'direct' : 'mentions', async cursor => {
    const response = await dingTalkRead(read, direct ? 'chat.message.search-advanced' : 'chat.message.list-mentions', {
      start: iso(window.from), end: iso(window.until), limit: PAGE_SIZE, cursor: cursor ?? '0',
    });
    const groups = Array.isArray(response.messages) ? [{ messages: response.messages }] : rows(response.conversationMessagesList);
    const items = groups.flatMap(conversation => rows(conversation.messages).flatMap(row => {
      const at = timestamp(row.createTime ?? row.createdAt ?? row.sendTime);
      if (!activityTimestampInWindow(at, window) || row.recalled === true) return [];
      const chatId = text(row.openConversationId ?? conversation.openConversationId);
      const senderId = text(row.senderUserId);
      if (direct && (!direct.chats.has(chatId) || !senderId || senderId === direct.userId)) return [];
      const title = text(conversation.title ?? conversation.conversationTitle, 180);
      return [item(row.openMessageId ?? row.messageId, at, direct ? 'Direct message' : `Mention in ${title || 'chat'}`,
        row.senderName ?? row.sender, messageText(row.content ?? row.text))];
    }));
    const next = response.hasMore === true ? token(typeof response.nextCursor === 'number' ? String(response.nextCursor) : response.nextCursor) : null;
    if (response.hasMore === true && !next) throw new Error('activity_invalid_page');
    return { items, next, ...(response.hasMore === undefined && items.length >= PAGE_SIZE ? { unverified: true } : {}) };
  });
}

const DING_UNREAD_LIMIT = 50;
const DING_CONVERSATION_PAGE_SIZE = 100;

async function dingTalkUnreadDirectChats(read: ReadTool, pager: ActivityPager): Promise<Set<string>> {
  const unread = await dingTalkRead(read, 'chat.+messages-list-unread-conversations', { count: DING_UNREAD_LIMIT });
  const unreadRows = rows(unread.conversations, DING_UNREAD_LIMIT);
  // The unread shortcut accepts a count but does not expose a page cursor.
  if (unread.hasMore === true || unreadRows.length === DING_UNREAD_LIMIT) pager.markUnverified();
  const unresolved = new Set(unreadRows.map(row => text(row.conversationId)).filter(Boolean));
  const chats = new Set<string>();
  const visited = new Set(['0']);
  let cursor: string | number | undefined;
  for (let page = 0; page < ACTIVITY_PAGE_LIMIT && unresolved.size; page++) {
    const list = decode(await read('execute_read', { action: 'chat.list-all-conversations', parameters: {
      limit: DING_CONVERSATION_PAGE_SIZE, ...(cursor !== undefined ? { cursor } : {}),
    } }));
    const tuple = Array.isArray(list) && Array.isArray(list[0]);
    const envelope = Array.isArray(list) ? null : record(list);
    const conversations = rows(tuple ? list[0] : envelope
      ? envelope.conversationList ?? envelope.conversations ?? envelope.list ?? envelope.items : list, DING_CONVERSATION_PAGE_SIZE);
    for (const row of conversations) {
      const id = text(row.openConversationId ?? row.conversationId ?? row.id);
      if (!unresolved.has(id)) continue;
      const type = text(row.conversationType ?? row.type).toLowerCase();
      if (row.singleChat === true || (row.singleChat == null && ['direct', 'p2p'].includes(type))) chats.add(id);
      else if (row.singleChat !== false && type !== 'group') continue;
      unresolved.delete(id);
    }
    if (!unresolved.size) break;
    const more = tuple ? list[2] : envelope?.hasMore;
    if (more !== true) break;
    const next = tuple ? list[1] : envelope?.nextCursor;
    if (!(typeof next === 'number' && Number.isSafeInteger(next) && next > 0)
      && !(typeof next === 'string' && /^[1-9]\d{0,18}$/.test(next))) throw new Error('activity_invalid_page');
    if (visited.has(String(next))) throw new Error('activity_repeated_page');
    visited.add(String(next));
    cursor = next;
  }
  if (unresolved.size) pager.markUnverified();
  return chats;
}

const dingTalk: ActivityPoller = async (window, read, pager = boundedActivityPager) => {
  const mentions = await dingTalkMessages(window, read, pager);
  const chats = await dingTalkUnreadDirectChats(read, pager);
  if (!chats.size) return mentions;
  const userId = text((await dingTalkRead(read, 'contact.+me', {})).userId);
  if (!userId) throw new Error('activity_invalid_payload');
  const direct = await dingTalkMessages(window, read, pager, { chats, userId });
  return [...new Map([...direct, ...mentions].map(row => [row.id, row])).values()];
};

function slackMessages(tool: string, props: Args): ActivityPoller {
  const canPage = Object.hasOwn(props, 'cursor');
  return (window, read, pager = boundedActivityPager) => pager.collect('messages', async cursor => {
    const payload = record(decode(await read(tool, { filters: 'to:me', channel_types: 'im', content_types: 'messages',
      after: String(Math.floor(window.from / 1000)), before: String(Math.ceil(window.until / 1000)), limit: PAGE_SIZE,
      ...(Object.hasOwn(props, 'sort') ? { sort: 'timestamp' } : {}),
      ...(Object.hasOwn(props, 'sort_dir') ? { sort_dir: 'desc' } : {}),
      ...(Object.hasOwn(props, 'include_context') ? { include_context: false } : {}),
      ...(cursor ? { cursor } : {}) })));
    // Slack's filter-only MCP search returns this exact terminal envelope for an empty page.
    if (payload.results === '# Search Results for: \n\nNo results found.\n' && typeof payload.pagination_info === 'string'
      && !Object.hasOwn(payload, 'next_cursor') && !Object.hasOwn(payload, 'response_metadata')) {
      return { items: [], next: null };
    }
    const result = payload.results && !Array.isArray(payload.results) ? record(payload.results) : payload;
    const messages = result.messages ?? payload.results;
    const matches = Array.isArray(messages) ? messages : record(messages).matches;
    const page = rows(matches);
    const items = page.flatMap(row => {
      const ts = text(row.message_ts ?? row.ts);
      if (!/^\d{10}\.\d{1,6}$/.test(ts)) return [];
      const [seconds, fraction] = ts.split('.');
      const at = Number(seconds) * 1000 + Number(fraction.slice(0, 3).padEnd(3, '0'));
      if (!activityTimestampInWindow(at, window)) return [];
      const channel = row.channel ? record(row.channel) : {};
      const channelId = text(channel.id ?? row.channel_id);
      const marker = text(channel.last_read);
      const seen = /^\d{1,10}\.\d{1,6}$/.test(marker) ? Number(marker) : null;
      if (!/^D[A-Z0-9]+$/.test(channelId) || (seen === null ? channel.unread_count === 0 : seen >= Number(ts))) return [];
      const candidate = item(`${channelId}:${ts}`, at, `Direct message in ${text(row.channel_name ?? channel.name, 180) || 'Slack'}`,
        row.author_name ?? row.author_user_id ?? row.user, row.content ?? row.text);
      return seen === null ? [candidate] : [{ ...candidate, unread: true as const }];
    });
    const meta = payload.response_metadata;
    const continuation = token(payload.next_cursor ?? (meta && record(meta).next_cursor));
    const next = canPage ? continuation : null;
    return { items, next, ...(!next && (continuation || page.length === PAGE_SIZE) ? { unverified: true } : {}) };
  });
}

function driveChanges(tool: string, query: string, pageSize: string, pageToken?: string): ActivityPoller {
  return (window, read, pager = boundedActivityPager) => pager.collect('files', async cursor => {
    const payload = record(decode(await read(tool, { [query]: `trashed = false and sharedWithMe and modifiedTime >= '${iso(window.from)}' and modifiedTime < '${iso(window.until)}'`,
      [pageSize]: PAGE_SIZE, fields: 'nextPageToken,incompleteSearch,files(id,name,modifiedTime,description)',
      ...(cursor && pageToken ? { [pageToken]: cursor } : {}) })));
    if (payload.incompleteSearch === true) throw new Error('activity_incomplete_results');
    const items = rows(payload.files).filter(row => activityTimestampInWindow(timestamp(row.modifiedTime), window))
      .map(row => item(row.id, row.modifiedTime, row.name, '', `Shared file updated. ${text(row.description)}`));
    const continuation = token(payload.nextPageToken);
    return { items, next: pageToken ? continuation : null, ...(!pageToken && continuation ? { unverified: true } : {}) };
  });
}

function stripeDisputes(tool: string, props: Args): ActivityPoller {
  const generic = tool === 'stripe_api_read';
  const canPage = generic || Object.hasOwn(props, 'starting_after');
  return (window, read, pager = boundedActivityPager) => pager.collect('disputes', async cursor => {
    const limit = { limit: PAGE_SIZE, ...(cursor ? { starting_after: cursor } : {}) };
    const response = decode(await read(tool, generic ? { stripe_api_operation_id: 'GetDisputes',
      parameters: { ...limit, 'created.gte': Math.floor(window.from / 1000), 'created.lt': Math.ceil(window.until / 1000) } } : limit));
    const payload = Array.isArray(response) ? null : record(response);
    const isList = payload?.object === 'list';
    const page = rows(isList ? payload.data : payload?.disputes ?? response);
    const items = page.flatMap(row => {
      const at = Number.isSafeInteger(row.created) ? Number(row.created) * 1000 : NaN;
      if (!activityTimestampInWindow(at, window) || !['needs_response', 'warning_needs_response'].includes(String(row.status))) return [];
      return [item(row.id, at, 'Stripe dispute needs a response', '', text(row.reason))];
    });
    const last = page.at(-1);
    const next = payload && (isList || Object.hasOwn(payload, 'has_more'))
      ? flaggedContinuation(payload.has_more, last?.id) : page.length === PAGE_SIZE ? token(last?.id) : null;
    const moreInWindow = next && last && Number(last.created) * 1000 >= window.from;
    return { items, next: canPage && moreInWindow ? next : null, ...(!canPage && moreInWindow ? { unverified: true } : {}) };
  });
}

const PAYPAL_DAY_LIMIT_MS = 179 * 24 * 3_600_000;

function paypalDisputes(timeFilter: boolean): ActivityPoller {
  return (window, read, pager = boundedActivityPager) => pager.collect('disputes', async cursor => {
    const [pageNumber, previous] = cursor?.split(':') ?? ['1'];
    const page = Number(pageNumber);
    if (!Number.isInteger(page) || page < 1 || page > 50) throw new Error('activity_invalid_page');
    const payload = record(decode(await read('list_disputes', { dispute_state: 'REQUIRED_ACTION', page_size: PAGE_SIZE, page,
      ...(timeFilter && window.from >= Date.now() - PAYPAL_DAY_LIMIT_MS
        ? { update_time_after: iso(window.from), update_time_before: iso(window.until) } : {}) })));
    const links = payload.links == null ? null : rows(payload.links, 20);
    const disputes = rows(payload.items ?? (links ? [] : undefined));
    const ids = disputes.map(row => stableId(row.dispute_id));
    if (new Set(ids).size !== ids.length) throw new Error('activity_repeated_page');
    const fingerprint = createHash('sha256').update(JSON.stringify(ids.sort())).digest('hex');
    if (ids.length && fingerprint === previous) throw new Error('activity_repeated_page');
    const items = disputes.flatMap(dispute => {
      if (dispute.status !== 'WAITING_FOR_SELLER_RESPONSE') return [];
      const at = timestamp(dispute.update_time);
      if (!Number.isSafeInteger(at)) throw new Error('activity_invalid_timestamp');
      if (!activityTimestampInWindow(at, window)) return [];
      const due = timestamp(dispute.seller_response_due_date);
      const date = Number.isSafeInteger(due) && due > 0 && due <= 8_640_000_000_000_000 ? iso(due) : '';
      return [item(dispute.dispute_id, at, 'PayPal dispute needs a response', '', taskPreview(dispute.reason, date))];
    });
    // Only the relation is used. Request the next page via the same authorized tool.
    const hasNext = links ? links.some(link => link.rel === 'next') : disputes.length === PAGE_SIZE;
    return { items, next: hasNext && page < 50 ? `${page + 1}:${fingerprint}` : null,
      ...(hasNext && page >= 50 ? { unverified: true } : {}) };
  });
}

const AMAZON_ORDERS = 'GET /orders/2026-01-01/orders';
const AMAZON_OPEN_ORDERS = ['UNSHIPPED', 'PARTIALLY_SHIPPED'];
const AMAZON_ORDER_PAGE_SIZE = 40;
const AMAZON_CREATION_LAG_MS = 120_000;
const AMAZON_SHIP_WARNING_MS = 24 * 3_600_000;

function amazonFulfillment(marketplace: string): ActivityPoller {
  return (window, read, pager = boundedActivityPager) => pager.collect('shipping-deadlines', async cursor => {
    // An order can cross its ship-by deadline without being modified.
    const payload = record(decode(await read('execute_read', { action: AMAZON_ORDERS, parameters: { query: {
      marketplaceIds: [marketplace], includedData: ['FULFILLMENT'], fulfilledBy: ['MERCHANT'], fulfillmentStatuses: AMAZON_OPEN_ORDERS,
      createdAfter: iso(0), createdBefore: iso(window.until - AMAZON_CREATION_LAG_MS), maxResultsPerPage: AMAZON_ORDER_PAGE_SIZE,
      ...(cursor ? { paginationToken: cursor } : {}),
    } } })));
    if (Array.isArray(payload.errors) && payload.errors.length) throw new Error('activity_read_failed');
    const pagination = payload.pagination == null ? null : record(payload.pagination);
    const items = rows(payload.orders, AMAZON_ORDER_PAGE_SIZE).flatMap(order => {
      const market = order.salesChannel == null ? null : record(order.salesChannel).marketplaceId;
      if (market != null && market !== marketplace) return [];
      if (order.fulfillment == null) return [];
      const fulfillment = record(order.fulfillment);
      if (fulfillment.fulfilledBy !== 'MERCHANT' || !AMAZON_OPEN_ORDERS.includes(String(fulfillment.fulfillmentStatus))) return [];
      const latest = fulfillment.shipByWindow == null ? null : record(fulfillment.shipByWindow).latestDateTime;
      if (latest == null) return [];
      const due = timestamp(latest);
      const created = timestamp(order.createdTime);
      if (!Number.isSafeInteger(due) || !Number.isSafeInteger(created) || due < created) throw new Error('activity_invalid_timestamp');
      const overdue = due < window.until;
      const at = Math.max(created + AMAZON_CREATION_LAG_MS, overdue ? due : due - AMAZON_SHIP_WARNING_MS);
      if (!activityTimestampInWindow(at, window)) return [];
      const orderId = stableId(order.orderId);
      const reason = overdue ? 'Seller shipment is overdue' : 'Seller shipment is due within 24 hours';
      return [{ ...item(`${orderId}:${overdue ? 'overdue' : 'upcoming'}`, at, `Amazon order #${orderId}`, '',
        taskPreview(reason, iso(due)), orderId), referenceId: orderId }];
    });
    return { items, next: token(pagination?.nextToken) };
  });
}

function shopEventTime(value: unknown): number {
  const seconds = typeof value === 'string' && /^\d{1,12}$/.test(value) ? Number(value) : value;
  return typeof seconds === 'number' && Number.isInteger(seconds) && seconds > 0 && seconds <= 8_640_000_000_000
    ? seconds * 1000 : NaN;
}

const TIKTOK_DECISION_ELIGIBILITY = 'tiktok_shop.get_return_refund_202601_decision_eligibility';
const TIKTOK_ELIGIBILITY_LIMIT = 5;
const TIKTOK_AFTERSALES_PAGE_SIZE = 10;
const TIKTOK_RETURN_PENDING = 'RETURN_OR_REFUND_REQUEST_PENDING';
const TIKTOK_CANCEL_PENDING = 'CANCELLATION_REQUEST_PENDING';

const tiktokAftersales: ActivityPoller = async (window, read, pager = boundedActivityPager) => {
  const items: ActivityItem[] = [];
  for (const kind of ['return', 'cancel'] as const) {
    const returns = kind === 'return';
    let remaining = TIKTOK_ELIGIBILITY_LIMIT;
    const decisionKeys = returns ? ['APPROVE_REFUND', 'REJECT_REFUND', 'APPROVE_RETURN', 'REJECT_RETURN']
      : ['APPROVE_REQUEST_CANCEL', 'REJECT_REQUEST_CANCEL'];
    const status = returns ? { return_status: [TIKTOK_RETURN_PENDING], return_types: ['REFUND', 'RETURN_AND_REFUND'] }
      : { cancel_status: [TIKTOK_CANCEL_PENDING], cancel_types: ['BUYER_CANCEL'] };
    await pager.collect(kind, async cursor => {
      const data = record(decode(await read('execute_read', {
        action: `tiktok_shop.post_return_refund_202602_${returns ? 'returns' : 'cancellations'}_search`,
        parameters: { query: { sort_field: 'update_time', sort_order: 'ASC', page_size: String(TIKTOK_AFTERSALES_PAGE_SIZE),
          ...(cursor && { page_token: cursor }) }, body: { ...status,
          update_time_ge: Math.floor(window.from / 1000), update_time_lt: Math.ceil(window.until / 1000) } },
      })));
      const next = token(data.next_page_token);
      const empty = !next && (data.total_count === 0 || data.total_count === '0') ? [] : undefined;
      const requests = rows((returns ? data.return_orders : data.cancellations) ?? empty, TIKTOK_AFTERSALES_PAGE_SIZE);
      for (const request of requests) {
        const pending = returns ? request.return_status === TIKTOK_RETURN_PENDING && ['REFUND', 'RETURN_AND_REFUND'].includes(String(request.return_type))
          : request.cancel_status === TIKTOK_CANCEL_PENDING && request.cancel_type === 'BUYER_CANCEL';
        if (!pending) continue;
        const at = shopEventTime(request.update_time);
        if (!Number.isSafeInteger(at)) throw new Error('activity_invalid_timestamp');
        if (!activityTimestampInWindow(at, window)) continue;
        const referenceId = returns ? request.return_id : request.cancel_id;
        if (typeof referenceId !== 'string' || !/^[0-9]{1,20}$/.test(referenceId)) throw new Error('activity_invalid_id');
        const id = `${kind}:${referenceId}`;
        const stream = `decision:${id}:${at}`;
        if (pager !== boundedActivityPager && pager.isDone(stream)) continue;
        if (remaining === 0) return { items: [], next, unverified: true };
        remaining--;
        items.push(...await pager.collect(stream, async () => {
          const eligibility = record(decode(await read('execute_read', { action: TIKTOK_DECISION_ELIGIBILITY, parameters: {
            query: { return_or_cancel_id: referenceId, check_decisions: decisionKeys },
          } })));
          const decisions = rows(eligibility.decisions, 20);
          const canReview = decisions.some(row => decisionKeys.includes(String(row.decision)) && row.eligible === true);
          if (!canReview && !decisionKeys.every(key => decisions.some(row => row.decision === key && row.eligible === false))) {
            throw new Error('activity_invalid_page');
          }
          const subject = returns ? 'Return or refund request needs review' : 'Buyer cancellation request needs review';
          return { items: canReview ? [{ ...item(id, at, subject, '', 'Seller decision is available'), referenceId }] : [], next: null };
        }));
        if (pager !== boundedActivityPager && !pager.isDone(stream)) return { items: [], next, unverified: true };
      }
      return { items: [], next };
    });
  }
  return items;
};

const douyinAftersales: ActivityPoller = (window, read, pager = boundedActivityPager) => pager.collect('aftersales', async (cursor, page) => {
  const data = record(decode(await read('execute_read', { action: 'afterSale.List', parameters: {
    page, size: PAGE_SIZE, order_by: ['update_time asc'], standard_aftersale_status: [6, 11],
    update_start_time: Math.floor(window.from / 1000), update_end_time: Math.ceil(window.until / 1000),
  } })));
  if (data.page != null && data.page !== page && data.page !== String(page)) throw new Error('activity_invalid_page');
  const empty = data.has_more === false && (data.total === 0 || data.total === '0') ? [] : undefined;
  const requests = rows(data.items ?? empty).map(request => record(request.aftersale_info));
  if (data.has_more === true && !requests.length) throw new Error('activity_invalid_page');
  const ids = requests.map(request => stableId(request.aftersale_id));
  const key = createHash('sha256').update(JSON.stringify(ids.sort())).digest('hex');
  if (new Set(ids).size !== ids.length || (ids.length && cursor === key)) throw new Error('activity_repeated_page');
  const items = requests.flatMap(request => {
    const status = String(request.aftersale_status);
    const kind = String(request.aftersale_type);
    const finished = request.aftersale_status_to_final_time;
    if ((status !== '6' && status !== '11') || !['0', '1', '2', '5'].includes(kind)
      || (finished != null && finished !== 0 && finished !== '0')) return [];
    const at = shopEventTime(request.update_time);
    if (!Number.isSafeInteger(at)) throw new Error('activity_invalid_timestamp');
    if (!activityTimestampInWindow(at, window)) return [];
    const due = shopEventTime(request.status_deadline);
    const title = kind === '5' ? 'Buyer cancellation request needs review' : status === '11'
      ? 'Returned package needs review' : 'Return or refund request needs review';
    const reason = status === '11' ? 'Returned package awaiting merchant review' : 'Waiting for merchant review';
    const referenceId = stableId(request.aftersale_id);
    return [{ ...item(referenceId, at, title, '', taskPreview(reason, Number.isFinite(due) ? iso(due) : '')), referenceId }];
  });
  return { items, next: flaggedContinuation(data.has_more, key) };
});

const shopify: ActivityPoller = (window, read, pager = boundedActivityPager) => pager.collect('orders', async cursor => {
  const reply = record(decode(await read('execute_read', { action: 'orders.list', parameters: {
    first: PAGE_SIZE, query: `updated_at:>='${iso(window.from)}' updated_at:<'${iso(window.until)}'`, ...(cursor ? { after: cursor } : {}),
  } })));
  const orders = record(reply.orders);
  const info = record(orders.pageInfo);
  const items = rows(orders.nodes).filter(row => ['EXPIRED', 'VOIDED', 'REFUNDED', 'PARTIALLY_REFUNDED'].includes(String(row.displayFinancialStatus))
    || row.displayFulfillmentStatus === 'ON_HOLD')
    .map(row => item(row.id, row.updatedAt, row.name, '', [row.displayFinancialStatus, row.displayFulfillmentStatus].join(' · ')));
  return { items, next: flaggedContinuation(info.hasNextPage, info.endCursor) };
});

const TEAMS_CHATS = 'MICROSOFT_TEAMS_CHATS_GET_ALL_CHATS';
const TEAMS_MESSAGES = 'MICROSOFT_TEAMS_LIST_USER_CHAT_MESSAGES';
const TEAMS_PROFILE = 'MICROSOFT_TEAMS_GET_MY_PROFILE';

function teamsChats(props: Args, messages: Args | null, messageLimit: string | undefined): ActivityPoller {
  const canPageMessages = supports(messages, ['page_token']);
  const canOrderMessages = supports(messages, ['orderby']);
  const orderBy = (messages?.orderby as Args | undefined)?.type === 'array' ? ['createdDateTime desc'] : 'createdDateTime desc';
  return (window, read, pager = boundedActivityPager) => {
    let ownId: string | undefined;
    let messageReads = 0;
    return pager.collect('chats', async cursor => {
      const payload = record(decode(await read(TEAMS_CHATS, {
        user_id: 'me', top: PAGE_SIZE,
        ...(Object.hasOwn(props, 'expand') ? { expand: (props.expand as Args | undefined)?.type === 'array' ? ['lastMessagePreview'] : 'lastMessagePreview' } : {}),
        ...(cursor ? { page_token: cursor } : {}),
      })));
      const items: ActivityItem[] = [];
      let unverified = false;
      for (const chat of rows(payload.value ?? payload.chats)) {
        if (chat.is_self_chat || chat.chatType === 'unknownFutureValue' || !chat.viewpoint) continue;
        const view = record(chat.viewpoint);
        const seen = timestamp(view.lastMessageReadDateTime);
        if (!Number.isSafeInteger(seen) || view.isHidden === true || seen >= window.until) continue;
        const last = chat.lastMessagePreview ? record(chat.lastMessagePreview) : null;
        const lastAt = timestamp(last?.createdDateTime);
        if (lastAt < window.from || lastAt <= seen) continue;
        const chatId = text(chat.id);
        if (!chatId) continue;
        const chatStream = `chat:${stableId(chatId)}`;
        const toItem = (message: Args): ActivityItem[] => {
          const at = timestamp(message.createdDateTime);
          if (at <= seen || !activityTimestampInWindow(at, window) || !message.id || !message.body
            || message.deletedDateTime || message.isDeleted || (message.messageType && message.messageType !== 'message')) return [];
          const from = message.from ? record(message.from) : {};
          const sender = from.user ? record(from.user) : {};
          if (!sender.id || sender.id === ownId) return [];
          return [item(`${stableId(chatId)}:${stableId(message.id)}`, at, text(chat.topic, 180) || 'Unread Teams chat',
            sender.displayName, record(message.body).content, chatId)];
        };
        const resolveIdentity = async () => {
          if (ownId) return;
          ownId = text(record(decode(await read(TEAMS_PROFILE, {}))).id);
          if (!ownId) throw new Error('activity_invalid_payload');
        };
        if (last) {
          await resolveIdentity();
          const preview = toItem(last);
          items.push(...preview);
          if (!messageLimit || (preview.length && !canPageMessages)) continue;
        }
        if (!messageLimit || messageReads >= ACTIVITY_PAGE_LIMIT) {
          if (!messageLimit || !pager.isDone(chatStream) || pager === boundedActivityPager) unverified = true;
          continue;
        }
        items.push(...await pager.collect(chatStream, async pageToken => {
          if (messageReads >= ACTIVITY_PAGE_LIMIT) return { items: [], next: null, unverified: true };
          await resolveIdentity();
          messageReads++;
          const data = record(decode(await read(TEAMS_MESSAGES, { user_id: ownId, chat_id: chatId, [messageLimit]: PAGE_SIZE,
            ...(canOrderMessages ? { orderby: orderBy } : {}),
            ...(pageToken ? { page_token: pageToken } : {}) })));
          const page = rows(data.value ?? data.messages);
          const messageItems = page.flatMap(toItem);
          const oldest = timestamp(page.at(-1)?.createdDateTime);
          const reachedReadBoundary = canOrderMessages && (oldest <= seen || oldest < window.from);
          if (reachedReadBoundary) return { items: messageItems, next: null };
          const continuation = token(data.next_page_token);
          const next = canPageMessages ? continuation : null;
          return { items: messageItems, next,
            ...(!next && (data['@odata.nextLink'] || continuation || (!canPageMessages && page.length === PAGE_SIZE))
              ? { unverified: true } : {}) };
        }));
        if (!pager.isDone(chatStream)) unverified = true;
      }
      const continuation = token(payload.next_page_token);
      const next = Object.hasOwn(props, 'page_token') ? continuation : null;
      return { items: [...new Map(items.map(row => [row.id, row])).values()], next,
        ...(unverified || (!next && (continuation || payload['@odata.nextLink'])) ? { unverified: true } : {}) };
    });
  };
}

const jira: ActivityPoller = async (window, read, pager = boundedActivityPager) => {
  const sites = decode(await read('getAccessibleAtlassianResources', {}));
  if (!Array.isArray(sites)) throw new Error('activity_invalid_payload');
  const ids = [...new Set(sites.map(value => stableId(record(value).id)))].sort();
  const startDate = iso(Math.max(0, window.from - 86_400_000)).slice(0, 10);
  const items: ActivityItem[] = [];
  const collectSite = async (cloudId: string) => {
    const tool = 'searchJiraIssuesUsingJql';
    items.push(...await pager.collect(`jira:${cloudId}`, async cursor => {
      const payload = record(decode(await read(tool, { cloudId,
        jql: `assignee = currentUser() AND statusCategory != Done AND updated >= "${startDate}" ORDER BY updated DESC`,
        fields: ['summary', 'updated', 'status', 'project'], maxResults: PAGE_SIZE, ...(cursor ? { nextPageToken: cursor } : {}),
      })));
      const page = rows(payload.issues).map(issue => {
        const fields = record(issue.fields);
        return item(`${cloudId}:${stableId(issue.key)}`, fields.updated, fields.summary,
          fields.project ? record(fields.project).name : '', fields.status ? record(fields.status).name : '');
      });
      const next = token(payload.nextPageToken);
      if (payload.isLast === false && !next) throw new Error('activity_invalid_page');
      return { items: page, next };
    }));
  };
  if (pager === boundedActivityPager) {
    for (const id of ids.slice(0, ACTIVITY_PAGE_LIMIT)) await collectSite(id);
    return items;
  }
  let failure: unknown;
  await pager.collect('jira-sites', async (_cursor, round) => {
    const offset = ids.length ? (round * ACTIVITY_PAGE_LIMIT) % ids.length : 0;
    const remaining = [...ids.slice(offset), ...ids.slice(0, offset)].filter(id => !pager.isDone(`jira:${id}`));
    for (const id of remaining.slice(0, ACTIVITY_PAGE_LIMIT)) {
      try { await collectSite(id); }
      catch (error) {
        if (error instanceof Error && error.message === 'activity_cancelled') throw error;
        failure ??= error;
      }
    }
    return { items: [], next: ids.every(id => pager.isDone(`jira:${id}`)) ? null : String(round + 1) };
  }, 1);
  if (failure) throw failure;
  return items;
};

const linear: ActivityPoller = (window, read, pager = boundedActivityPager) => pager.collect('issues', async cursor => {
  const payload = record(decode(await read('list_issues', { assignee: 'me', updatedAt: iso(window.from),
    includeArchived: false, limit: PAGE_SIZE, ...(cursor ? { cursor } : {}),
  })));
  const page = rows(payload.issues);
  const items = page.filter(row => row.completedAt == null && row.canceledAt == null)
    .map(row => item(row.id, row.updatedAt, row.title, row.team, row.description));
  const next = token(payload.cursor ?? payload.nextCursor);
  if (payload.hasNextPage === true && !next) throw new Error('activity_invalid_page');
  return { items, next: payload.hasNextPage === false ? null : next,
    ...(payload.hasNextPage === undefined && !next && page.length === PAGE_SIZE ? { unverified: true } : {}) };
});

const gitlab: ActivityPoller = (window, read, pager = boundedActivityPager) => pager.collect('reviews', async cursor => {
  const payload = record(decode(await read('list_todos', {
    state: 'pending', action: 'review_requested', type: 'MERGEREQUEST', first: PAGE_SIZE, ...(cursor ? { after: cursor } : {}),
  })));
  const connection = payload.todos && !Array.isArray(payload.todos) ? record(payload.todos) : payload;
  const pageInfo = record(connection.pageInfo);
  const items = rows(connection.nodes ?? payload.todos).flatMap(row => {
    if (String(row.state).toLowerCase() !== 'pending' || String(row.action).toLowerCase() !== 'review_requested'
      || !['MERGEREQUEST', 'MergeRequest'].includes(String(row.targetType))
      || !activityTimestampInWindow(timestamp(row.createdAt), window)) return [];
    const target = record(row.targetEntity);
    return [item(row.id, row.createdAt, target.name, '', 'Merge request still waiting for your review.')];
  });
  return { items, next: flaggedContinuation(pageInfo.hasNextPage, pageInfo.endCursor) };
});

const INTERCOM_IDENTITY = 'INTERCOM_IDENTIFY_AN_ADMIN';
const INTERCOM_SEARCH = 'INTERCOM_SEARCH_CONVERSATIONS';
const ZENDESK_IDENTITY = 'ZENDESK_GET_ABOUT_ME';
const ZENDESK_SEARCH = 'ZENDESK_SEARCH_ZENDESK';
const ZENDESK_COMMENTS = 'ZENDESK_GET_TICKET_COMMENTS';

function supportUserId(value: unknown): number {
  const id = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) throw new Error('activity_invalid_identity');
  return id;
}

const intercom: ActivityPoller = async (window, read, pager = boundedActivityPager) => {
  const identity = record(decode(await read(INTERCOM_IDENTITY, {})));
  if (identity.type !== 'admin') throw new Error('activity_invalid_identity');
  const userId = supportUserId(identity.id);
  return pager.collect('support', async cursor => {
    const payload = record(decode(await read(INTERCOM_SEARCH, {
      query: { operator: 'AND', value: [
        { field: 'admin_assignee_id', operator: '=', value: userId }, { field: 'state', operator: '=', value: 'open' },
        { field: 'waiting_since', operator: '>', value: Math.floor(window.from / 1000) - 1 },
        { field: 'waiting_since', operator: '<', value: Math.ceil(window.until / 1000) },
      ] },
      pagination: { per_page: PAGE_SIZE, ...(cursor ? { starting_after: cursor } : {}) },
    })));
    const pages = record(payload.pages);
    const items = rows(payload.conversations).filter(row => row.admin_assignee_id === userId && row.state === 'open'
      && row.open === true && activityTimestampInWindow(timestamp(row.waiting_since), window))
      .map(row => item(row.id, row.waiting_since, row.title || 'Customer conversation', '', 'The customer is waiting for your reply.'));
    const continuation = pages.next == null ? null : record(pages.next);
    const next = flaggedContinuation(continuation !== null, continuation?.starting_after);
    return { items, next };
  });
};

function zendesk(ticketIdKey: string, commentPageSize: string, props: Args): ActivityPoller {
  const cursorPaging = supports(props, ['page_after', 'sort']) && commentPageSize === 'page_size';
  const offsetPaging = Object.hasOwn(props, 'page') && commentPageSize === 'per_page';
  return async (window, read, pager = boundedActivityPager) => {
    const identity = record(decode(await read(ZENDESK_IDENTITY, {})));
    const userId = supportUserId(record(identity.user).id);
    const from = `${iso(window.from).slice(0, 19)}Z`;
    const until = `${iso(Math.ceil(window.until / 1000) * 1000).slice(0, 19)}Z`;
    let commentsRead = 0;
    return pager.collect('tickets', async (_cursor, page) => {
      const payload = record(decode(await read(ZENDESK_SEARCH, {
        query: `type:ticket assignee:${userId} status<pending updated>=${from} updated<${until} order_by:updated_at sort:desc`,
        page: page + 1, per_page: PAGE_SIZE,
      })));
      const items = rows(payload.results).flatMap(row => {
        const at = timestamp(row.updated_at);
        if (row.assignee_id !== userId || (row.status !== 'new' && row.status !== 'open') || !activityTimestampInWindow(at, window)) return [];
        return [{ id: String(supportUserId(row.id)), requesterId: supportUserId(row.requester_id), at, subject: row.subject }];
      });
      const results: ActivityItem[] = [];
      let incomplete = false;
      for (const ticket of items.sort((a, b) => b.at - a.at)) {
        const stream = `ticket:${ticket.id}:${ticket.at}`;
        if (commentsRead >= 8) {
          if (!pager.isDone(stream) || pager === boundedActivityPager) return { items: results, next: null, unverified: true };
          continue;
        }
        results.push(...await pager.collect(stream, async (cursor, index) => {
          if (commentsRead >= 8) return { items: [], next: null, unverified: true };
          commentsRead++;
          const response = record(decode(await read(ZENDESK_COMMENTS, {
            [ticketIdKey]: Number(ticket.id), [commentPageSize]: PAGE_SIZE,
            ...(cursorPaging ? { sort: '-created_at', ...(cursor ? { page_after: cursor } : {}) }
              : { sort_order: 'desc', ...(cursor && offsetPaging ? { page: index + 1 } : {}) }),
          })));
          const page = rows(response.comments);
          const latest = page.find(row => row.public === true);
          if (!latest) {
            const oldest = timestamp(page.at(-1)?.created_at);
            if (oldest < window.from) return { items: [], next: null };
            const meta = response.meta == null ? null : record(response.meta);
            const offsetNext = token(response.next_page);
            const more = meta?.has_more === true || !!offsetNext;
            const next = cursorPaging && meta?.has_more === true ? flaggedContinuation(true, meta.after_cursor)
              : offsetPaging && offsetNext ? String(index + 2) : null;
            return { items: [], next, ...(more && !next ? { unverified: true } : {}) };
          }
          if (latest.author_id !== ticket.requesterId || !activityTimestampInWindow(timestamp(latest.created_at), window)) {
            return { items: [], next: null };
          }
          return { items: [item(`${ticket.id}:${stableId(latest.id)}`, latest.created_at, ticket.subject, '',
            `The customer is waiting for your reply. ${text(latest.plain_body, 350)}`, ticket.id)], next: null };
        }));
        if (!pager.isDone(stream)) incomplete = true;
      }
      return { items: results, next: payload.next_page ? String(page + 2) : null, ...(incomplete ? { unverified: true } : {}) };
    });
  };
}

function graph(tool: string, dateKey: string, fields: string[], map: (row: Args) => ActivityItem | null,
  filterPrefix = '', extra: Args = {}, options: { canSkip: boolean; selectArray: boolean }): ActivityPoller {
  return (window, read, pager = boundedActivityPager) => pager.collect('graph', async cursor => {
    const payload = record(decode(await read(tool, { ...extra, top: PAGE_SIZE, select: options.selectArray ? fields : fields.join(','),
      filter: `${filterPrefix}${dateKey} ge ${iso(window.from)} and ${dateKey} lt ${iso(window.until)}`,
      ...(cursor ? { skip: Number(cursor) } : {}),
    })));
    const link = token(payload['@odata.nextLink']);
    let next: string | null = null;
    if (link) {
      const url = new URL(link);
      const skip = url.searchParams.get('$skip');
      const offset = skip && /^\d{1,7}$/.test(skip) ? skip : null;
      if (url.origin !== 'https://graph.microsoft.com' || (!offset && !url.searchParams.get('$skiptoken'))) {
        throw new Error('activity_page_limit');
      }
      // A valid continuation outside this tool's capabilities is a collection limit.
      next = options.canSkip ? offset : null;
    }
    const items = rows(payload.value).flatMap(row => {
      const mapped = map(row);
      return mapped ? [mapped] : [];
    });
    return { items, next, ...(link && !next ? { splitWindow: true } : {}) };
  });
}

function properties(instance: ConnectorInstance, name: string): Args | null {
  if (instance.origin === 'custom') return null;
  if (instance.enabled_subtools && !instance.enabled_subtools.includes(name)) return null;
  const tool = instance.tools_cache.find(row => row.name === name);
  if (!tool) return null;
  const policy = connectorActionRisk(instance, tool);
  const reviewed = policy.sensitive_operation === 'unclassified' && tool.annotations?.readOnlyHint !== false
    && Object.hasOwn(DOCUMENTED_READS, instance.id) && DOCUMENTED_READS[instance.id].includes(name);
  if (policy.risk !== 'R' && !reviewed) return null;
  const props = tool.input_schema.properties;
  return props && typeof props === 'object' && !Array.isArray(props) ? props as Args : {};
}

function supports(props: Args | null, keys: string[]): props is Args {
  return !!props && keys.every(key => Object.hasOwn(props, key));
}

function graphOptions(props: Args) {
  return { canSkip: Object.hasOwn(props, 'skip'), selectArray: (props.select as Args | undefined)?.type === 'array' };
}

function googleCalendarChanges(events: unknown, detail: 'location' | 'description'): ActivityItem[] {
  // The provider may retain only the identity of a deleted event.
  return rows(events).filter(row => row.status !== 'cancelled' || row.updated != null)
    .map(row => item(row.id, row.updated, row.summary || 'Calendar change', '', row.status === 'cancelled' ? 'Cancelled' : row[detail]));
}

const WECOM_INBOX = ['Inbox', '收件箱'];

function wecomActivity(mail: boolean): ActivityPoller {
  return (window, read, pager = boundedActivityPager) => {
    const start = Math.ceil(window.from / 1000) * 1000;
    const end = (Math.ceil(window.until / 1000) - 1) * 1000;
    if (end < start) return Promise.resolve([]);
    const begin = localIsoAt(start).replace('T', ' ');
    const finish = localIsoAt(end).replace('T', ' ');
    return pager.collect('wecom', async cursor => {
      const result = record(decode(await read('execute_read', { action: mail ? 'mail.search' : 'todo.list', parameters: {
        ...(mail ? { begin_time: begin, end_time: finish, only_unread: true, folder_names: WECOM_INBOX }
          : { create_begin_time: begin, create_end_time: finish, status_filter: ['proceed'] }),
        limit: PAGE_SIZE, ...(cursor ? { cursor } : {}),
      } })));
      const next = flaggedContinuation(result.has_more, result.next_cursor);
      const page = mail ? result.mails : result.items;
      const records = rows(!next && page === undefined ? [] : page);
      const items = mail ? records.flatMap(row => {
        if (row.is_read !== false || !WECOM_INBOX.includes(text(row.folder_name))) return [];
        const sender = row.sender ? record(row.sender) : {};
        const message = item(row.mail_id, row.send_time, row.subject, sender.name || sender.email, '');
        const rawId = typeof row.mail_id === 'string' && ACTIVITY_REFERENCE_ID_PATTERN.test(row.mail_id) ? row.mail_id : null;
        if (!rawId) throw new Error('activity_invalid_id');
        return [rawId === message.id ? message : { ...message, referenceId: rawId }];
      }) : records.flatMap(row => {
        if (row.status !== 'proceed' || row.user_status !== 'accept') return [];
        const creator = row.creator ? record(row.creator) : {};
        const deadline = row.deadline ? record(row.deadline).value : '';
        return [item(row.todo_id, row.create_time, row.title, creator.user_name, taskPreview(row.description, deadline))];
      });
      return { items: items.filter(row => activityTimestampInWindow(row.at, window)), next };
    });
  };
}

const ASANA_WORKSPACES = 'ASANA_GET_MULTIPLE_WORKSPACES';
const ASANA_TASKS = 'ASANA_GET_MULTIPLE_TASKS';
const ASANA_FIELDS = ['gid', 'name', 'completed', 'modified_at', 'due_on', 'due_at', 'notes', 'projects.name'];
const CLICKUP_USER = 'CLICKUP_GET_AUTHORIZED_USER';
const CLICKUP_WORKSPACES = 'CLICKUP_GET_AUTHORIZED_TEAMS_WORKSPACES';
const CLICKUP_TASKS = 'CLICKUP_GET_FILTERED_TEAM_TASKS';
const CLICKUP_PAGE_SIZE = 100;
const WORKSPACE_LIMIT = 3;

function taskPreview(description: unknown, due: unknown): string {
  const at = typeof due === 'string' ? text(due, 40) : '';
  return [at ? `Due: ${at}` : '', text(description, 480)].filter(Boolean).join('\n');
}

async function readWorkspaceTasks(workspaces: string[], read: (id: string) => Promise<ActivityItem[]>) {
  const items: ActivityItem[] = [];
  let failure: unknown;
  for (const workspace of workspaces) {
    try { items.push(...await read(workspace)); }
    catch (error) {
      if (error instanceof Error && error.message === 'activity_cancelled') throw error;
      failure ??= error;
    }
  }
  return { items, failure };
}

function asanaTasks(arrayFields: boolean, canPageWorkspaces: boolean): ActivityPoller {
  return async (window, read, pager = boundedActivityPager) => {
    const items: ActivityItem[] = [];
    let failure: unknown;
    let remaining = WORKSPACE_LIMIT;
    await pager.collect('asana-workspaces', async cursor => {
      if (!remaining) return { items: [], next: cursor, unverified: true };
      if (cursor && !canPageWorkspaces) throw new Error('activity_workspace_pagination_unavailable');
      const response = decode(await read(ASANA_WORKSPACES, { limit: WORKSPACE_LIMIT, ...(cursor ? { offset: cursor } : {}) }));
      const listing = Array.isArray(response) ? null : record(response);
      const scopes = rows(listing ? listing.data : response, WORKSPACE_LIMIT);
      const workspaces = [...new Set(scopes.map(row => stableId(row.gid)))];
      const nextPage = listing?.next_page;
      const next = nextPage == null ? null : flaggedContinuation(true, record(nextPage).offset);
      // Replaying a listing after an expired offset leaves finished workspace tasks out of the budget.
      const pending = workspaces.filter(workspace => pager === boundedActivityPager || !pager.isDone(`asana:${workspace}`))
        .slice(0, remaining);
      remaining -= pending.length;
      const result = await readWorkspaceTasks(pending, workspace => pager.collect(`asana:${workspace}`, async cursor => {
        const result = record(decode(await read(ASANA_TASKS, { workspace, assignee: 'me', completed_since: 'now',
          modified_since: iso(window.from), opt_fields: arrayFields ? ASANA_FIELDS : ASANA_FIELDS.join(','),
          limit: PAGE_SIZE, ...(cursor ? { offset: cursor } : {}),
        })));
        const next = flaggedContinuation(result.next_page !== null, result.next_page === null ? null : record(result.next_page).offset);
        const page = rows(result.data).flatMap(row => {
          if (row.completed !== false || !activityTimestampInWindow(timestamp(row.modified_at), window)) return [];
          const projects = Array.isArray(row.projects) ? rows(row.projects, PAGE_SIZE, true).map(project => text(project.name, 60)).join(', ') : '';
          return [item(row.gid, row.modified_at, row.name, projects, taskPreview(row.notes, row.due_at || row.due_on))];
        });
        return { items: page, next };
      }));
      items.push(...result.items);
      failure = result.failure;
      if ((next && !canPageWorkspaces) || (nextPage === undefined && scopes.length === WORKSPACE_LIMIT)) {
        failure ??= new Error('activity_workspace_pagination_unavailable');
      }
      // Consume the next workspace offset only after all tasks on this page are covered.
      const incomplete = failure || workspaces.some(workspace => !pager.isDone(`asana:${workspace}`));
      return { items: [], next, ...(incomplete ? { unverified: true } : {}) };
    });
    if (failure) throw failure;
    return items;
  };
}

function clickUpTasks(numericAssignees: boolean): ActivityPoller {
  return async (window, read, pager = boundedActivityPager) => {
    const items: ActivityItem[] = [];
    let failure: unknown;
    await pager.collect('clickup-workspaces', async (_cursor, round) => {
      const user = supportUserId(record(record(decode(await read(CLICKUP_USER, {}))).user).id);
      // Leave one stream for this round cursor. The inventory is not a task page.
      const scopes = rows(record(decode(await read(CLICKUP_WORKSPACES, {}))).teams, ACTIVITY_SCAN_STREAM_LIMIT - 1);
      const ids = [...new Set(scopes.map(row => stableId(row.id)))].sort();
      const offset = ids.length ? (round * WORKSPACE_LIMIT) % ids.length : 0;
      const pending = [...ids.slice(offset), ...ids.slice(0, offset)]
        .filter(team => pager === boundedActivityPager || !pager.isDone(`clickup:${team}`));
      const result = await readWorkspaceTasks(pending.slice(0, WORKSPACE_LIMIT), team => pager.collect(`clickup:${team}`, async (_cursor, page) => {
        const result = record(decode(await read(CLICKUP_TASKS, { team_id: team, assignees: [numericAssignees ? user : String(user)],
          date_updated_gt: window.from - 1, date_updated_lt: window.until, include_closed: false, order_by: 'updated', reverse: true, page,
        })));
        const tasks = rows(result.tasks, CLICKUP_PAGE_SIZE);
        if (result.last_page !== undefined && typeof result.last_page !== 'boolean') throw new Error('activity_invalid_page');
        const pageItems = tasks.flatMap(row => {
          const status = row.status ? record(row.status).type : null;
          if (status === 'closed' || status === 'done' || typeof status !== 'string') return [];
          const assignees = rows(row.assignees, CLICKUP_PAGE_SIZE);
          if (!assignees.some(assignee => String(assignee.id) === String(user))
            || !activityTimestampInWindow(timestamp(row.date_updated), window)) return [];
          const due = timestamp(row.due_date);
          const list = row.list ? record(row.list).name : '';
          return [item(row.id, row.date_updated, row.name, list,
            taskPreview(row.description, due > 0 && due <= 8_640_000_000_000_000 ? iso(due) : ''))];
        });
        const lastPage = result.last_page ?? tasks.length < CLICKUP_PAGE_SIZE;
        return { items: pageItems, next: lastPage ? null : String(page + 1) };
      }));
      items.push(...result.items);
      failure = result.failure;
      // Rotate past unfinished or failing workspaces and revisit them next round.
      return { items: [], next: ids.every(team => pager.isDone(`clickup:${team}`)) ? null : String(round + 1) };
    }, 1);
    if (failure) throw failure;
    return items;
  };
}

const BOLDSIGN_LIST = 'BOLDSIGN_DOCUMENT_LIST';
const SALESFORCE_IDENTITY = 'SALESFORCE_GET_USER_INFO';
const SALESFORCE_QUERY = 'SALESFORCE_RUN_SOQL_QUERY';
const GOOGLE_TASK_LISTS = 'GOOGLETASKS_LIST_TASK_LISTS';
const GOOGLE_LIST_TASKS = 'GOOGLETASKS_LIST_TASKS';
const GOOGLE_TASK_LIST_PAGE_SIZE = 2;

function googleTasksFields(props: Args | null, candidates: string[][]): string[] | null {
  if (!props) return null;
  const keys = candidates.map(aliases => aliases.find(key => Object.hasOwn(props, key)));
  return keys.every(key => key !== undefined) ? keys as string[] : null;
}

function googleTaskId(id: unknown): string {
  if (typeof id !== 'string' || !/^[A-Za-z0-9._/+=-]{1,180}$/.test(id)) throw new Error('activity_invalid_id');
  return id;
}

function googleTasks(listFields: string[], taskFields: string[]): ActivityPoller {
  const [listLimit, listCursor] = listFields;
  const [taskLimit, taskCursor, tasklist, changedSince, completed, assigned] = taskFields;
  return async (window, read, pager = boundedActivityPager) => {
    const items: ActivityItem[] = [];
    await pager.collect('tasklists', async cursor => {
      const listing = record(decode(await read(GOOGLE_TASK_LISTS, { [listLimit]: GOOGLE_TASK_LIST_PAGE_SIZE,
        ...(cursor && { [listCursor]: cursor }) })));
      const lists = rows(listing.items ?? (listing.kind === 'tasks#taskLists' ? [] : undefined), GOOGLE_TASK_LIST_PAGE_SIZE);
      const next = token(listing.nextPageToken ?? listing.next_page_token);
      for (const list of lists) {
        const listId = googleTaskId(list.id);
        const stream = `tasks:${listId}`;
        items.push(...await pager.collect(stream, async page => {
          const reply = record(decode(await read(GOOGLE_LIST_TASKS, { [tasklist]: listId, [taskLimit]: PAGE_SIZE,
            [changedSince]: iso(window.from), [completed]: false, [assigned]: true, ...(page && { [taskCursor]: page }) })));
          const tasks = rows(reply.tasks ?? reply.items ?? (reply.kind === 'tasks#tasks' ? [] : undefined));
          const pageItems = tasks.flatMap(task => {
            const assignment = task.assignmentInfo ?? task.assignment_info;
            if (task.status !== 'needsAction' || task.completed || task.deleted === true || task.hidden === true || assignment == null) return [];
            const info = record(assignment);
            const surface = info.surfaceType ?? info.surface_type;
            if (surface !== 'DOCUMENT' && surface !== 'SPACE') return [];
            const at = timestamp(task.updated);
            if (!Number.isSafeInteger(at)) throw new Error('activity_invalid_timestamp');
            if (!activityTimestampInWindow(at, window)) return [];
            const referenceId = `${listId}:${googleTaskId(task.id)}`;
            const due = typeof task.due === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(task.due) ? task.due.slice(0, 10) : '';
            const origin = surface === 'DOCUMENT' ? 'Assigned in Google Docs' : 'Assigned in Google Chat';
            return [{ ...item(referenceId, at, task.title || 'Assigned task', '', due ? `${origin}\nScheduled for ${due}` : origin), referenceId }];
          });
          return { items: pageItems, next: token(reply.nextPageToken ?? reply.next_page_token) };
        }));
      }
      // Keep this list-page cursor until all its task-list streams have finished.
      return { items: [], next, ...(lists.some(list => !pager.isDone(`tasks:${list.id}`)) ? { unverified: true } : {}) };
    });
    return items;
  };
}

function boldSign(pageSize: string, transmitType: string): ActivityPoller {
  return async (window, read, pager = boundedActivityPager) => {
    const items: ActivityItem[] = [];
    for (const direction of ['Received', 'Sent'] as const) {
      items.push(...await pager.collect(direction, async (_cursor, index) => {
        const page = index + 1;
        const received = direction === 'Received';
        // Date filters refer to transmission, not activity on an older document.
        const decoded = decode(await read(BOLDSIGN_LIST, { page, [pageSize]: PAGE_SIZE, [transmitType]: direction,
          status: received ? ['WaitingForMe'] : ['Declined', 'NeedAttention'],
        }));
        if (Array.isArray(decoded)) throw new Error('activity_invalid_page');
        const result = record(decoded);
        const pagination = record(result.pageDetails);
        const total = pagination.totalPages;
        const documents = rows(result.result);
        if (pagination.page !== page || typeof total !== 'number' || !Number.isSafeInteger(total) || total < 0
          || (page > total && (page !== 1 || total !== 0 || documents.length > 0))) throw new Error('activity_invalid_page');
        // The documented default order is newest activity first. Stop early only when the reply confirms it.
        const oldest = timestamp(documents.at(-1)?.activityDate);
        const beforeWindow = pagination.sortedColumn === 'activityDate' && pagination.sortDirection === 'DESC' && oldest < window.from;
        if (!beforeWindow && page >= total && typeof pagination.totalRecordsCount === 'number'
          && pagination.totalRecordsCount > index * PAGE_SIZE + documents.length) throw new Error('activity_invalid_page');
        const pageItems = documents.flatMap(doc => {
          const at = timestamp(doc.activityDate);
          if (!Number.isSafeInteger(at)) throw new Error('activity_invalid_timestamp');
          if (doc.isDeleted === true || !activityTimestampInWindow(at, window)) return [];
          const declined = doc.status === 'Declined';
          // Needs Attention also covers signer authentication failures.
          const deliveryFailed = Array.isArray(doc.signerDetails)
            && doc.signerDetails.some(signer => record(signer).isDeliveryFailed === true);
          if (received ? !['InProgress', 'WaitingForMe'].includes(String(doc.status))
            : !(declined || (doc.status === 'InProgress' || doc.status === 'NeedAttention') && deliveryFailed)) return [];
          const expires = timestamp(doc.expiryDate);
          const fact = received ? 'Waiting for the connected user to sign' : declined ? 'A recipient declined signing' : 'Delivery failed';
          const due = received && Number.isSafeInteger(expires) && expires > 0 && expires < 8_640_000_000_000_000 ? iso(expires) : '';
          return [item(doc.documentId, at, doc.messageTitle || 'Signature request', '', taskPreview(fact, due))];
        });
        return { items: pageItems, next: page < total && !beforeWindow ? String(page + 1) : null };
      }));
    }
    return items;
  };
}

const salesforceTaskId = /^00T[A-Za-z0-9]{12}(?:[A-Za-z0-9]{3})?$/;
const soqlTime = (time: number) => iso(time).replace('.000Z', 'Z'); // SOQL literals use whole seconds.

function salesforceTasks(queryKey: string): ActivityPoller {
  return async (window, read, pager = boundedActivityPager) => {
    if (pager.isDone('tasks') && pager !== boundedActivityPager) return [];
    const identity = record(decode(await read(SALESFORCE_IDENTITY, {})));
    const user = identity.user_id ?? identity.userId;
    const org = identity.organization_id ?? identity.organizationId;
    if (typeof user !== 'string' || !/^005[A-Za-z0-9]{12}(?:[A-Za-z0-9]{3})?$/.test(user)
      || typeof org !== 'string' || !/^00D[A-Za-z0-9]{12}(?:[A-Za-z0-9]{3})?$/.test(org)) throw new Error('activity_invalid_identity');
    return pager.collect('tasks', async cursor => {
      if (cursor && !salesforceTaskId.test(cursor)) throw new Error('activity_invalid_page');
      const from = soqlTime(Math.floor(window.from / 1000) * 1000);
      const until = soqlTime(Math.ceil(window.until / 1000) * 1000);
      const query = 'SELECT Id, OwnerId, Subject, IsClosed, IsDeleted, LastModifiedDate, ActivityDate, Status, Priority FROM Task'
        + ` WHERE OwnerId = '${user}' AND IsClosed = FALSE AND IsDeleted = FALSE AND LastModifiedDate >= ${from} AND LastModifiedDate < ${until}`
        + (cursor ? ` AND Id > '${cursor}'` : '') + ` ORDER BY Id ASC LIMIT ${PAGE_SIZE}`;
      const result = record(decode(await read(SALESFORCE_QUERY, { [queryKey]: query })));
      if (result.done !== true) throw new Error('activity_invalid_page');
      const tasks = rows(result.records);
      const pageItems = tasks.flatMap(row => {
        if (typeof row.Id !== 'string' || !salesforceTaskId.test(row.Id)) throw new Error('activity_invalid_id');
        const at = timestamp(row.LastModifiedDate);
        if (!Number.isSafeInteger(at)) throw new Error('activity_invalid_timestamp');
        if (typeof row.OwnerId !== 'string' || row.OwnerId.slice(0, 15) !== user.slice(0, 15)
          || row.IsClosed !== false || row.IsDeleted !== false || !activityTimestampInWindow(at, window)) return [];
        const facts = [text(row.Status, 60), text(row.Priority, 60)].filter(Boolean).join(' · ');
        return [item(row.Id, at, row.Subject || 'Follow-up task', '', taskPreview(facts, row.ActivityDate))];
      });
      return { items: pageItems, next: tasks.length === PAGE_SIZE ? String(tasks.at(-1)?.Id) : null };
    });
  };
}

function wooGmt(value: unknown): number {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:Z|\+00:00)?$/.test(value)) return NaN;
  const parsed = Date.parse(`${value.slice(0, 19)}Z`);
  return Number.isFinite(parsed) && iso(parsed).slice(0, 19) === value.slice(0, 19) ? parsed : NaN;
}

function wooOrders(fulfillmentHours: number): ActivityPoller {
  return async (window, read, pager = boundedActivityPager) => {
    const items: ActivityItem[] = [];
    const delay = fulfillmentHours * 3_600_000;
    for (const status of ['processing', 'on-hold'] as const) {
      const paid = status === 'processing';
      items.push(...await pager.collect(status, async (cursor, index) => {
        const [lastTotal, lastSize, lastId, lastCount] = cursor?.split(':').map(Number) ?? [];
        const size = lastSize ?? PAGE_SIZE;
        const page = index + 1;
        if (!Number.isInteger(size) || size < 1 || size > PAGE_SIZE) throw new Error('activity_invalid_page');
        const result = record(decode(await read('execute_read', { action: 'GET /orders', parameters: { query: {
          page, per_page: size, status: [status], dates_are_gmt: true, orderby: 'id', order: 'asc',
          before: iso(paid ? Math.max(0, window.until - delay) : window.until),
          ...(!paid ? { after: iso(Math.max(0, window.from - 1000)) } : {}),
        } } })));
        const pagination = record(result.pagination);
        const total = pagination.total_pages;
        const perPage = pagination.per_page ?? size;
        const count = pagination.total ?? -1;
        if (typeof total !== 'number' || !Number.isSafeInteger(total) || total < 0 || (cursor && total !== lastTotal)
          || typeof count !== 'number' || !Number.isSafeInteger(count) || count < -1 || (cursor && count !== lastCount)
          || typeof perPage !== 'number'
          || !Number.isInteger(perPage) || perPage < 1 || perPage > size || (index > 0 && perPage !== size)
          || (total > 0 && page > total)) throw new Error('activity_invalid_page');
        const orders = rows(result.data, perPage);
        if ((total === 0 && orders.length > 0) || (page < total && orders.length !== perPage)) throw new Error('activity_invalid_page');
        let largestId = lastId ?? 0;
        const pageItems = orders.flatMap(row => {
          if (typeof row.id !== 'number' || !Number.isSafeInteger(row.id) || row.id <= largestId) throw new Error('activity_invalid_page');
          largestId = row.id;
          if (row.status !== status || (!paid && (row.date_paid_gmt !== null || !['bacs', 'cheque'].includes(String(row.payment_method))))) return [];
          const at = paid ? wooGmt(row.date_paid_gmt) + delay : wooGmt(row.date_created_gmt);
          if (!activityTimestampInWindow(at, window)) return [];
          const referenceId = String(row.id);
          const reason = paid ? `Paid order still processing after ${fulfillmentHours} hours` : 'Manual payment awaiting verification';
          return [{ ...item(`${status}:${referenceId}`, at, `Order #${text(row.number, 60) || referenceId}`, '', reason), referenceId }];
        });
        return { items: pageItems, next: page < total ? `${total}:${perPage}:${largestId}:${count}` : null };
      }));
    }
    return items;
  };
}

function squareDisputes(location: string | undefined): ActivityPoller {
  return (window, read, pager = boundedActivityPager) => pager.collect('disputes', async cursor => {
    if (!location || !validActivityResourceScope('square', location)) throw new Error('activity_invalid_scope');
    const result = record(decode(await read('execute_read', { action: 'disputes.list', parameters: { query: {
      states: 'EVIDENCE_REQUIRED', location_id: location, ...(cursor ? { cursor } : {}),
    } } })));
    if (result.errors !== undefined && (!Array.isArray(result.errors) || result.errors.length)) throw new Error('activity_read_failed');
    if (result.disputes === undefined && Object.keys(result).some(key => key !== 'errors' && key !== 'cursor')) {
      throw new Error('activity_invalid_page');
    }
    const items = rows(result.disputes ?? [], 100).flatMap(dispute => {
      if (dispute.state !== 'EVIDENCE_REQUIRED') return [];
      if (dispute.location_id != null && dispute.location_id !== location) throw new Error('activity_invalid_scope');
      const due = timestamp(dispute.due_at);
      const updated = timestamp(dispute.updated_at ?? dispute.created_at);
      if (!Number.isSafeInteger(updated)) throw new Error('activity_invalid_timestamp');
      if (Number.isFinite(due) && due <= window.until) return [];
      const at = pager.initial ? Math.max(updated, window.from) : updated;
      if (!activityTimestampInWindow(at, window)) return [];
      const referenceId = text(dispute.id, 40);
      if (!ACTIVITY_REFERENCE_ID_PATTERN.test(referenceId)) throw new Error('activity_invalid_id');
      const preview = Number.isFinite(due) ? `Evidence required. Response deadline: ${iso(due)}.` : 'Evidence required.';
      const revision = Number.isSafeInteger(dispute.version) ? `${referenceId}:${dispute.version}` : referenceId;
      return [{ ...item(revision, at, 'Square payment dispute', '', preview, referenceId), referenceId }];
    });
    return { items, next: token(result.cursor) };
  });
}

function graphDeltaCursor(value: unknown): string | null {
  if (value === undefined) return null;
  if (typeof value !== 'string' || !value || value.length > 16_384) throw new Error('activity_invalid_page');
  return value;
}

function sharePointCursorExpired(reply: unknown): boolean {
  const result = record(reply);
  return result.isError === true && Array.isArray(result.content) && result.content.length === 1
    && record(result.content[0]).text === 'sharepoint_delta_cursor_expired';
}

function sharePointChanges(resource: NonNullable<ReturnType<typeof sharePointActivityResource>> | null): ActivityPoller {
  return (window, read, pager = boundedActivityPager) => pager.collect('delta', async (cursor, index) => {
    if (!resource) throw new Error('activity_invalid_scope');
    const { tool, args } = resource;
    const previous = pager.deltaCursor;
    const baseline = pager.initial && !cursor && index === 0;
    const input = cursor ?? previous;
    let reply = await read(tool, { ...args, ...(input ? { cursor: input } : baseline ? { latest: true } : {}) });
    const expired = !!previous && !cursor && sharePointCursorExpired(reply);
    if (expired) reply = await read(tool, args);
    const payload = record(decode(reply));
    const next = graphDeltaCursor(payload['@odata.nextLink']);
    const delta = graphDeltaCursor(payload['@odata.deltaLink']);
    if (!!next === !!delta || (baseline && next)) throw new Error('activity_invalid_page');
    const items = rows(payload.value, 100).flatMap(row => {
      if (baseline || row.deleted || row['@removed'] || (tool === 'read_library_changes' && !row.file)) return [];
      const at = timestamp(row.lastModifiedDateTime);
      if (!Number.isSafeInteger(at)) throw new Error('activity_invalid_timestamp');
      if ((!previous || expired) && at < window.from) return [];
      const id = stableId(row.id);
      const thread = JSON.stringify([tool, args, id]);
      const revision = text(row.eTag, 250) || String(at);
      const url = sharePointActivityUrl(row.webUrl);
      const fields = row.fields && typeof row.fields === 'object' && !Array.isArray(row.fields) ? record(row.fields) : undefined;
      const subject = text(row.name, 240) || text(fields?.Title, 240) || `SharePoint list item #${id}`;
      return [{ ...item(JSON.stringify([thread, revision]), at, subject, '', 'Created or updated in the selected SharePoint resource.', thread),
        ...(typeof row.id === 'string' && ACTIVITY_REFERENCE_ID_PATTERN.test(row.id) ? { referenceId: row.id } : {}),
        ...(url ? { urls: [url] } : {}) }];
    });
    return { items, next, ...(delta ? { deltaCursor: delta } : {}), ...(expired ? { resetDeltaCursor: true as const } : {}) };
  });
}

export function activityPoller(instance: ConnectorInstance, sourceId = instance.id,
  fulfillmentHours = WOO_FULFILLMENT_DEFAULT_HOURS, resourceScope?: string): ActivityPoller | null {
  if ((instance.id === 'square' || instance.id === 'square-oauth') && sourceId === 'square') {
    return supports(properties(instance, 'execute_read'), ['action', 'parameters']) ? squareDisputes(resourceScope) : null;
  }
  if (instance.id === 'sharepoint' && sourceId === 'sharepoint') {
    const library = supports(properties(instance, 'read_library_changes'), ['driveId', 'cursor', 'latest']);
    const list = supports(properties(instance, 'read_list_changes'), ['siteId', 'listId', 'cursor', 'latest']);
    const resource = resourceScope ? sharePointActivityResource(resourceScope) : null;
    const supported = resourceScope ? resource?.tool === 'read_library_changes' ? library
      : resource?.tool === 'read_list_changes' && list : library || list;
    return supported ? sharePointChanges(resource) : null;
  }
  if (instance.id === 'wecom' && (sourceId === 'wecom' || sourceId === 'wecom:mail')) {
    return supports(properties(instance, 'execute_read'), ['action', 'parameters']) ? wecomActivity(sourceId === 'wecom:mail') : null;
  }
  if (sourceId !== instance.id) {
    if (sourceId !== approvalActivitySourceId(instance.id) || !supports(properties(instance, 'execute_read'), ['action', 'parameters'])) return null;
    return instance.id === 'dingtalk' ? dingTalkApprovals : larkApprovals;
  }
  switch (instance.id) {
    case 'gmail':
      if (!instance.composio_grant || (instance.enabled_subtools && !instance.enabled_subtools.includes('GMAIL_FETCH_EMAILS'))) return null;
      return (window, read, pager = boundedActivityPager) => readUnreadGmail(window.from, window.until, args => read('GMAIL_FETCH_EMAILS', args), pager);
    case 'github':
      if (['search_pull_requests', 'search_issues'].every(tool => supports(properties(instance, tool), ['query', 'page', 'perPage']))) {
        return githubWork;
      }
      return supports(properties(instance, 'list_notifications'), ['since', 'before', 'page', 'perPage']) ? github : null;
    case 'feishu':
    case 'lark':
    case 'dingtalk':
      return supports(properties(instance, 'execute_read'), ['action', 'parameters'])
        ? instance.id === 'dingtalk' ? dingTalk : lark : null;
    case 'slack': {
      const tool = 'slack_search_public_and_private';
      const props = properties(instance, tool);
      return supports(props, ['filters', 'channel_types', 'content_types', 'after', 'before', 'limit'])
        ? slackMessages(tool, props) : null;
    }
    case 'gdrive': {
      const tool = 'GOOGLEDRIVE_FIND_FILE';
      const props = properties(instance, tool);
      if (!supports(props, ['fields'])) return null;
      const query = ['q', 'query'].find(key => Object.hasOwn(props, key));
      const size = ['page_size', 'pageSize'].find(key => Object.hasOwn(props, key));
      const cursor = ['page_token', 'pageToken'].find(key => Object.hasOwn(props, key));
      return query && size ? driveChanges(tool, query, size, cursor) : null;
    }
    case 'stripe': {
      const generic = properties(instance, 'stripe_api_read');
      if (supports(generic, ['stripe_api_operation_id', 'parameters'])) return stripeDisputes('stripe_api_read', generic);
      const tool = 'list_disputes';
      const props = properties(instance, tool);
      return supports(props, ['limit']) ? stripeDisputes(tool, props) : null;
    }
    case 'microsoft-teams': {
      const props = properties(instance, TEAMS_CHATS);
      if (!supports(props, ['user_id', 'top']) || !properties(instance, TEAMS_PROFILE)) return null;
      const messages = properties(instance, TEAMS_MESSAGES);
      const messageLimit = supports(messages, ['user_id', 'chat_id']) ? ['top', 'limit'].find(key => Object.hasOwn(messages, key)) : undefined;
      return Object.hasOwn(props, 'expand') || messageLimit ? teamsChats(props, messages, messageLimit) : null;
    }
    case 'shopify-admin':
      return supports(properties(instance, 'execute_read'), ['action', 'parameters']) ? shopify : null;
    case 'paypal': {
      const props = properties(instance, 'list_disputes');
      return supports(props, ['dispute_state', 'page_size', 'page'])
        ? paypalDisputes(supports(props, ['update_time_after', 'update_time_before'])) : null;
    }
    case 'amazon-seller-central': {
      const market = instance.connection_parameters?.marketplace_id;
      return market && /^[A-Z0-9]{6,30}$/.test(market) && instance.connection_parameters?.environment === 'live'
        && supports(properties(instance, 'execute_read'), ['action', 'parameters']) ? amazonFulfillment(market) : null;
    }
    case 'tiktok-shop':
      return instance.connection_parameters?.shop_id && ['us', 'row'].includes(instance.connection_parameters.region)
        && supports(properties(instance, 'execute_read'), ['action', 'parameters']) ? tiktokAftersales : null;
    case 'douyin-shop-seller':
      return instance.connection_parameters?.shop_id && supports(properties(instance, 'execute_read'), ['action', 'parameters']) ? douyinAftersales : null;
    case 'atlassian':
      return properties(instance, 'getAccessibleAtlassianResources')
        && supports(properties(instance, 'searchJiraIssuesUsingJql'), ['cloudId', 'jql', 'fields', 'maxResults', 'nextPageToken']) ? jira : null;
    case 'linear':
      return supports(properties(instance, 'list_issues'), ['assignee', 'updatedAt', 'includeArchived', 'limit', 'cursor']) ? linear : null;
    case 'gitlab':
      return supports(properties(instance, 'list_todos'), ['state', 'action', 'type', 'first', 'after']) ? gitlab : null;
    case 'intercom':
      return properties(instance, INTERCOM_IDENTITY) && supports(properties(instance, INTERCOM_SEARCH), ['query', 'pagination']) ? intercom : null;
    case 'google-tasks': {
      const pagination = [['max_results', 'maxResults'], ['page_token', 'pageToken']];
      const lists = googleTasksFields(properties(instance, GOOGLE_TASK_LISTS), pagination);
      const tasks = googleTasksFields(properties(instance, GOOGLE_LIST_TASKS), [...pagination, ['tasklist_id', 'tasklist'],
        ['updated_min', 'updatedMin'], ['show_completed', 'showCompleted'], ['show_assigned', 'showAssigned']]);
      return lists && tasks ? googleTasks(lists, tasks) : null;
    }
    case 'boldsign': {
      const props = properties(instance, BOLDSIGN_LIST);
      if (!supports(props, ['page', 'status'])) return null;
      const size = ['page_size', 'pageSize'].find(key => Object.hasOwn(props, key));
      const direction = ['transmit_type', 'transmitType'].find(key => Object.hasOwn(props, key));
      return size && direction ? boldSign(size, direction) : null;
    }
    case 'salesforce': {
      const props = properties(instance, SALESFORCE_QUERY);
      const query = props && ['query', 'q', 'soql_query'].find(key => Object.hasOwn(props, key));
      return query && properties(instance, SALESFORCE_IDENTITY) ? salesforceTasks(query) : null;
    }
    case 'woocommerce':
      return supports(properties(instance, 'execute_read'), ['action', 'parameters']) ? wooOrders(fulfillmentHours) : null;
    case 'asana': {
      const props = properties(instance, ASANA_TASKS);
      const workspaces = properties(instance, ASANA_WORKSPACES);
      return supports(workspaces, ['limit'])
        && supports(props, ['workspace', 'assignee', 'completed_since', 'modified_since', 'opt_fields', 'limit', 'offset'])
        ? asanaTasks((props.opt_fields as Args | undefined)?.type === 'array', Object.hasOwn(workspaces, 'offset')) : null;
    }
    case 'clickup': {
      const props = properties(instance, CLICKUP_TASKS);
      if (!properties(instance, CLICKUP_USER) || !properties(instance, CLICKUP_WORKSPACES)
        || !supports(props, ['team_id', 'assignees', 'date_updated_gt', 'date_updated_lt', 'include_closed', 'order_by', 'reverse', 'page'])) return null;
      const assignees = props.assignees as { items?: { type?: string } } | undefined;
      return clickUpTasks(assignees?.items?.type === 'integer' || assignees?.items?.type === 'number');
    }
    case 'zendesk': {
      if (!properties(instance, ZENDESK_IDENTITY) || !supports(properties(instance, ZENDESK_SEARCH), ['query', 'page', 'per_page'])) return null;
      const comments = properties(instance, ZENDESK_COMMENTS);
      if (!comments || (!supports(comments, ['sort_order']) && !supports(comments, ['page_size', 'page_after', 'sort']))) return null;
      const id = ['ticket_id', 'id'].find(key => Object.hasOwn(comments, key));
      const size = supports(comments, ['page_size', 'page_after', 'sort']) ? 'page_size'
        : ['per_page', 'page_size'].find(key => Object.hasOwn(comments, key));
      return id && size ? zendesk(id, size, comments) : null;
    }
    case 'm365-mail': {
      const tool = 'OUTLOOK_LIST_MESSAGES';
      const props = properties(instance, tool);
      if (!supports(props, ['top', 'select', 'filter'])) return null;
      const folder = ['folder_id', 'mail_folder_id', 'folder'].find(key => Object.hasOwn(props, key));
      if (!folder) return null;
      return graph(tool, 'receivedDateTime', ['id', 'conversationId', 'receivedDateTime', 'isRead', 'subject', 'from', 'bodyPreview'],
        row => row.isRead === false ? item(row.id, row.receivedDateTime, row.subject,
          row.from ? record(record(row.from).emailAddress).name : '', row.bodyPreview, row.conversationId) : null,
        'isRead eq false and ', { [folder]: 'inbox' }, graphOptions(props));
    }
    case 'm365-calendar': {
      const tool = 'OUTLOOK_LIST_EVENTS';
      const props = properties(instance, tool);
      if (!supports(props, ['top', 'select', 'filter'])) return null;
      return graph(tool, 'lastModifiedDateTime', ['id', 'lastModifiedDateTime', 'subject', 'isCancelled', 'start', 'location'],
        row => item(row.id, row.lastModifiedDateTime, row.subject, '',
          [row.isCancelled === true ? 'Cancelled' : 'Calendar change', row.start ? record(row.start).dateTime : '',
            row.location ? record(row.location).displayName : ''].join(' · ')), '', {}, graphOptions(props));
    }
    case 'gcal': {
      if (supports(properties(instance, 'list_events'), ['calendarId', 'updatedMin', 'pageToken', 'maxResults'])) {
        return (window, read, pager = boundedActivityPager) => pager.collect('calendar', async cursor => {
          const data = record(decode(await read('list_events', { calendarId: 'primary', updatedMin: iso(Math.max(0, window.from - 1000)),
            maxResults: PAGE_SIZE, ...(cursor ? { pageToken: cursor } : {}) })));
          return { items: googleCalendarChanges(data.events, 'location'), next: token(data.nextPageToken) };
        });
      }
      const tool = 'GOOGLECALENDAR_EVENTS_LIST';
      const props = properties(instance, tool);
      if (!supports(props, ['calendar_id', 'updated_min', 'page_token', 'max_results', 'show_deleted'])) return null;
      return (window, read, pager = boundedActivityPager) => pager.collect('calendar', async cursor => {
        const data = record(decode(await read(tool, { calendar_id: 'primary', updated_min: iso(Math.max(0, window.from - 1000)),
          show_deleted: true, max_results: PAGE_SIZE, ...(cursor ? { page_token: cursor } : {}) })));
        return { items: googleCalendarChanges(data.items, 'description'), next: token(data.nextPageToken) };
      });
    }
    default: return null;
  }
}
