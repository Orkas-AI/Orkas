import { describe, expect, it, vi } from 'vitest';
import * as activityState from '../../../src/main/features/connector_activity/state';
import { readUnreadGmail } from '../../../src/main/features/connector_activity/gmail';
import { activityCardSchema, digestCards } from '../../../src/main/features/connector_activity/digest';
import { activityPoller } from '../../../src/main/features/connector_activity/pollers';
import { activityProjectCandidates, planActivityBatches } from '../../../src/main/features/connector_activity/batch';
import { runActivityDigest } from '../../../src/main/features/connector_activity/model-digest';
import type { ConnectorInstance } from '../../../src/main/features/connectors/types';

const { beginActivityRun, emptyActivityState, finishActivityRun, updateActivitySettings } = activityState;
const owner = { id: 'pc-owner', name: 'Office' };
const laptop = { id: 'pc-laptop', name: 'Laptop' };
const hour = 3_600_000;
const at = (day: number, h: number, min = 0) => new Date(2026, 10, day, h, min).getTime();
const source = { id: 'gmail', connection: 'same-grant' };

it.each([['2026-99-99', null], ['2026-02-29', null], ['not-a-date', null], ['2028-02-29', '2028-02-29']])(
  'keeps the card and validates the calendar date %s on ingestion and readback', (dueDate, expected) => {
    const item = { id: 'mail', threadId: 'thread', at: 100, subject: 'Review needed', sender: 'Fixture', preview: 'Check the document' };
    const action = { kind: 'review', text: 'Review the document', dueDate };
    const [card] = digestCards(JSON.stringify({ cards: [{
      sourceIds: [item.id], projectId: null, group: 'attention', title: item.subject,
      summary: item.preview, reason: 'Review requested', action,
    }] }), { ...source, connection: 'a'.repeat(64) }, [item], new Set());
    expect(card.action).toEqual({ ...action, dueDate: expected });
    expect(activityCardSchema.parse({ ...card, action }).action).toEqual({ ...action, dueDate: expected });
  },
);

it.each([['feishu', 'feishu.cn', 'larksuite.com'], ['lark', 'larksuite.com', 'feishu.cn']])(
  'keeps direct %s document links from the selected messages without forwarding credential-bearing or incomplete URLs',
  (sourceId, domain, otherDomain) => {
    const root = `https://workspace.${domain}`;
    const document = `${root}/docx/Review123`;
    const wiki = `${root}/wiki/Decision42`;
    const input = { id: 'om_latest', threadId: 'thread', at: 200, subject: 'Review', sender: 'Fixture',
      preview: `Check [the change](${document}). ${root}/docx/Private?token=fixture https://workspace.${otherDomain}/docx/OtherGrant` };
    const older = { ...input, id: 'om_previous', at: 100, preview: `See ${wiki}，then compare the changes.` };
    const partialUrl = `${root}/docx/Incomplete`;
    const clipped = { ...input, id: 'om_clipped', at: 50, preview: 'x'.repeat(599 - partialUrl.length) + ' ' + partialUrl };
    const unrelated = { ...input, id: 'om_unrelated', preview: `${root}/docx/Unrelated` };
    const [card] = digestCards(JSON.stringify({ cards: [{ sourceIds: [older.id, input.id, clipped.id], projectId: null,
      group: 'attention', title: 'Review', summary: 'Check the change', reason: 'Review requested',
      action: { kind: 'review', text: 'Review the change', dueDate: null },
    }] }), { id: sourceId, connection: 'a'.repeat(64) }, [older, clipped, input, unrelated], new Set());
    const readback = activityCardSchema.parse(JSON.parse(JSON.stringify(card)));
    expect(readback.urls).toEqual([document, wiki]);
    expect(readback.sourceExcerpt).toContain('Check [the change]');
    expect(readback.sourceExcerpt).not.toContain('token=fixture');
    expect(activityCardSchema.parse({ ...card, sourceExcerpt: 'x'.repeat(601) }).sourceExcerpt).toBeUndefined();
  },
);

function configured(now = at(24, 9)) {
  return updateActivitySettings({ ...emptyActivityState(), enabled: true, device: owner }, owner, { sources: [source] }, now);
}

describe('Connector activity execution ownership and history', () => {
  it.each([false, true])('identifies sources without a result in a partial check (deadline reached: %s)', timedOut => {
    const github = { id: 'github', connection: 'repo-grant' };
    const slack = { id: 'slack', connection: 'chat-grant' };
    const initial = updateActivitySettings({ ...emptyActivityState(), enabled: true, device: owner }, owner, { sources: [source, github, slack] }, at(24, 9));
    const startedAt = at(24, 9, 30);
    const check = beginActivityRun(initial, owner.id, startedAt, 'partial');
    const finished = finishActivityRun(check.state, owner.id, 'partial', startedAt + 100, [
      { ...source, count: 0, complete: false }, // Bounded scan with more pages saved for the next check.
      { ...github, count: 1 },
    ], timedOut);

    expect(finished.history[0]).toMatchObject({ status: 'partial', failures: [{ id: 'slack', reason: timedOut ? 'timeout' : 'unknown' }] });
    expect(finished.sources.map(({ id, coveredUntil }) => [id, coveredUntil]))
      .toEqual([['gmail', null], ['github', startedAt], ['slack', null]]);
  });

  it('starts disabled and fetches only after the user enables and selects a source', () => {
    const initial = emptyActivityState();
    expect(initial).toMatchObject({ enabled: false, device: null, sources: [] });
    const manual = { sources: new Set([source.id]), deviceName: owner.name };
    const selected = updateActivitySettings(initial, owner, { sources: [source] }, at(23, 8));
    expect(beginActivityRun(selected, owner.id, at(24, 9), 'disabled', at(24, 9), manual).run).toBeNull();
    const switchedOn = updateActivitySettings(initial, owner, { enabled: true }, at(23, 8));
    expect(switchedOn.device).toEqual(owner);
    expect(beginActivityRun(switchedOn, owner.id, at(24, 9), 'no-source', at(24, 9), manual).run).toBeNull();
    const active = updateActivitySettings(selected, owner, { enabled: true }, at(23, 8));
    expect(active.device).toEqual(owner);
    expect(beginActivityRun(active, owner.id, at(24, 9), 'selected').run?.sources).toMatchObject([source]);
  });

  it('does not fetch a legacy automatically selected source until the user opts in', () => {
    const now = at(24, 9);
    const legacy = { ...emptyActivityState(), enabled: true, device: owner, sources: [
      { ...source, automatic: true as const, enabledAt: at(23, 8), coveredUntil: null },
    ] };
    const manual = { sources: new Set([source.id]), deviceName: owner.name };
    expect(beginActivityRun(legacy, owner.id, now, 'automatic').run).toBeNull();
    expect(beginActivityRun(legacy, owner.id, now, 'manual', now, manual).run).toBeNull();
    const selected = updateActivitySettings(legacy, owner, { sources: [source] }, now);
    expect(selected.sources[0].automatic).toBeUndefined();
    expect(beginActivityRun(selected, owner.id, now, 'opted-in', now, manual).run?.sources).toMatchObject([source]);
  });

  it('preserves an unfinished first window and limits only newly checked sources to 48 hours', () => {
    const github = { id: 'github', connection: 'repo-grant' };
    const enabled = updateActivitySettings(configured(), owner, { sources: [source, github] }, at(24, 9));
    const firstEnd = at(24, 9, 30);
    const first = beginActivityRun(enabled, owner.id, firstEnd, 'first');
    expect(first.run?.sources).toMatchObject([
      { id: 'gmail', from: firstEnd - 48 * hour, until: firstEnd },
      { id: 'github', from: firstEnd - 48 * hour, until: firstEnd },
    ]);
    const finished = finishActivityRun(first.state, owner.id, 'first', at(24, 9, 32), [{ ...source, count: 0 }]);
    expect(finished.history[0].status).toBe('partial');
    const nextEnd = at(27, 12);
    const withSlack = updateActivitySettings(finished, owner,
      { sources: [source, github, { id: 'slack', connection: 'chat-grant' }] }, at(27, 9));
    const next = beginActivityRun(withSlack, owner.id, nextEnd, 'catch-up');
    expect(next.run).toMatchObject({ slot: at(27, 9), sources: [
      { id: 'gmail', from: firstEnd, until: nextEnd },
      { id: 'github', from: firstEnd - 48 * hour, until: nextEnd },
      { id: 'slack', from: nextEnd - 48 * hour, until: nextEnd },
    ] });
    expect(beginActivityRun(next.state, owner.id, at(27, 13), 'same-slot').run).toBeNull();
    expect(activityState.activityTimestampInWindow(at(24, 10), next.run!.sources[0])).toBe(true);
  });

  it('keeps the last successful end after pausing or deselecting and reselecting the same grant', () => {
    const firstEnd = at(24, 9, 30);
    const first = beginActivityRun(configured(), owner.id, firstEnd, 'first');
    const done = finishActivityRun(first.state, owner.id, 'first', at(24, 9, 32), [{ ...source, count: 0 }]);
    const paused = updateActivitySettings(done, owner, { enabled: false }, at(24, 9, 33));
    const resumed = updateActivitySettings(paused, owner, { enabled: true }, at(27, 8, 59));
    expect(beginActivityRun(resumed, owner.id, at(27, 9, 30), 'after-pause').run?.sources[0].from).toBe(firstEnd);
    const unselected = updateActivitySettings(done, owner, { sources: [] }, at(24, 9, 33));
    expect(beginActivityRun(unselected, owner.id, at(27, 9, 30), 'unselected').run).toBeNull();
    const selected = updateActivitySettings(unselected, owner, { sources: [source] }, at(27, 9));
    expect(beginActivityRun(selected, owner.id, at(27, 9, 30), 'selected-again').run?.sources[0].from).toBe(firstEnd);
    const changed = updateActivitySettings(unselected, owner, { sources: [{ ...source, connection: 'different-grant' }] }, at(27, 9));
    expect(beginActivityRun(changed, owner.id, at(27, 9, 30), 'different-grant').run?.sources[0].from).toBe(at(27, 9, 30) - 48 * hour);
  });

  it('fetches at 9 local time and skips the day if a manual fetch was less than two hours earlier', () => {
    const state = configured(at(23, 8));
    const manualAt = at(24, 8);
    expect(beginActivityRun(state, owner.id, at(24, 9) - 1, 'before-nine').run).toBeNull();
    expect(beginActivityRun(state, owner.id, at(24, 9), 'at-nine').run).toMatchObject({ slot: at(24, 9) });
    const first = beginActivityRun(state, owner.id, manualAt, 'manual', manualAt,
      { sources: new Set(['gmail']), deviceName: owner.name });
    const done = finishActivityRun(first.state, owner.id, 'manual', manualAt + 1000, [{ ...source, count: 2 }]);
    const skipped = beginActivityRun(done, owner.id, at(24, 9), 'skip');
    expect(skipped.run).toBeNull();
    expect(beginActivityRun(skipped.state, owner.id, at(24, 16), 'no-replay').run).toBeNull();
    expect(beginActivityRun(skipped.state, owner.id, at(25, 9), 'next').run?.sources[0].from).toBe(manualAt);
    expect(beginActivityRun(done, owner.id, manualAt + 2 * hour, 'boundary').run?.id).toBe('boundary');
    const legacy = { ...state, lastSlot: at(24, 16), lastStartedAt: at(24, 16) };
    expect(beginActivityRun(legacy, owner.id, at(24, 21), 'after-upgrade').run).toBeNull();
    expect(beginActivityRun(legacy, owner.id, at(25, 9), 'first-daily').run).toMatchObject({ slot: at(25, 9) });
  });

  it('catches up only within twelve hours of the scheduled slot and leaves manual checks available', () => {
    const state = configured(at(23, 8));
    const slot = at(24, 9);
    const deadline = at(24, 21);
    for (const now of [deadline - 1, deadline]) {
      expect(beginActivityRun(state, owner.id, now, 'late').run?.slot).toBe(slot);
    }
    const missed = beginActivityRun(state, owner.id, deadline + 1, 'expired');
    expect(missed.run).toBeNull();
    expect(missed.state.history).toEqual([]);
    const manualAt = at(24, 22);
    expect(beginActivityRun(state, owner.id, manualAt, 'manual', manualAt,
      { deviceName: owner.name, sources: new Set([source.id]) }).run?.sources).toMatchObject([source]);
    expect(beginActivityRun(missed.state, owner.id, at(25, 9), 'next').run?.slot).toBe(at(25, 9));
  });

  it.each([
    { month: 2, day: 8, transition: 'spring clock change' },
    { month: 10, day: 1, transition: 'autumn clock change' },
  ])('keeps the daily window at 09:00 local time across the $transition', ({ month, day }) => {
    const previousCheck = new Date(2026, month, day - 2, 9).getTime();
    const slot = new Date(2026, month, day, 9).getTime();
    const nextSlot = new Date(2026, month, day + 1, 9).getTime();
    const first = beginActivityRun(configured(previousCheck - 1000), owner.id, previousCheck, 'first');
    const saved = finishActivityRun(first.state, owner.id, 'first', previousCheck + 1000, [{ ...source, count: 0 }]);

    // The device missed all of yesterday and woke before today's scheduled time.
    expect(beginActivityRun(saved, owner.id, slot - 1, 'before-nine').run).toBeNull();
    const catchUpAt = new Date(2026, month, day, 12).getTime();
    const catchUp = beginActivityRun(saved, owner.id, catchUpAt, 'catch-up');
    expect(catchUp.run).toMatchObject({ slot, sources: [{ from: previousCheck, until: catchUpAt }] });
    const settled = finishActivityRun(catchUp.state, owner.id, 'catch-up', catchUpAt + 1000, [{ ...source, count: 0 }]);
    expect(beginActivityRun(settled, owner.id, nextSlot - 1, 'duplicate').run).toBeNull();
    expect(beginActivityRun(settled, owner.id, nextSlot, 'next-day').run)
      .toMatchObject({ slot: nextSlot, sources: [{ from: catchUpAt, until: nextSlot }] });
  });

  it('allows a manual fetch immediately for a source selected just after 09:00 and schedules it tomorrow', () => {
    const slot = at(24, 9);
    const added = { id: 'github', connection: 'repo-grant' };
    const selected = updateActivitySettings(configured(slot), owner, { sources: [source, added] }, slot + 1);
    const manualAt = at(24, 9, 1);
    const manual = beginActivityRun(selected, owner.id, manualAt, 'manual', manualAt,
      { sources: new Set([added.id]), deviceName: owner.name });
    expect(manual.run?.sources.map(row => row.id)).toEqual([added.id]);
    const settled = finishActivityRun(manual.state, owner.id, 'manual', manualAt + 1000, [{ ...added, count: 0 }]);
    const today = beginActivityRun(settled, owner.id, at(24, 12), 'today');
    expect(today.run?.sources.map(row => row.id)).toEqual([source.id]);
    const finished = finishActivityRun(today.state, owner.id, 'today', at(24, 12) + 1000, [{ ...source, count: 0 }]);
    const tomorrow = beginActivityRun(finished, owner.id, at(25, 9), 'tomorrow');
    expect(tomorrow.run?.sources).toMatchObject([{ id: source.id, from: at(24, 12) }, { id: added.id, from: manualAt }]);
  });

  it('discards late results from a disabled or reconnected source', () => {
    const running = beginActivityRun(configured(), owner.id, at(24, 9, 30), 'running').state;
    const changed = updateActivitySettings(running, laptop, { sources: [{ id: 'gmail', connection: 'new-grant' }] }, at(24, 9, 31));
    const finished = finishActivityRun(changed, owner.id, 'running', at(24, 9, 32), [{ id: 'gmail', connection: source.connection, count: 5 }]);
    expect(finished.sources[0]).toMatchObject({ ...source, connection: 'new-grant', enabledAt: at(24, 9, 31), coveredUntil: null });
    expect(finished.history[0]).toMatchObject({ status: 'cancelled', received: 0 });
  });

  it('records which sources could not finish before a run times out and leaves their windows open', () => {
    const start = at(24, 9, 30);
    const slack = { id: 'slack', connection: 'chat-grant' };
    const before = updateActivitySettings(configured(), owner, { sources: [source, slack] }, at(24, 8, 59));
    const running = beginActivityRun(before, owner.id, start, 'timed-out').state;
    const finished = finishActivityRun(running, owner.id, 'timed-out', at(24, 10) - 1000,
      [{ ...source, count: 0, complete: false, failed: true, failureReason: 'auth' }], true);
    expect(finished.history[0]).toMatchObject({ status: 'interrupted', coverageIncomplete: true,
      failures: [{ id: 'gmail', reason: 'auth' }, { id: 'slack', reason: 'timeout' }] });
    expect(finished.sources.map(row => row.coveredUntil)).toEqual([null, null]);
    expect(finished.active).toBeNull();
  });
});

it('applies the same activity window to mail, chat, PR updates, and calendar changes', () => {
  const until = at(27, 16);
  const cutoff = until - 48 * hour;
  const events = [
    { id: 'recent-email', at: cutoff },
    { id: 'recent-chat', at: cutoff + hour },
    { id: 'recent-pr-update', at: until - 1 },
    { id: 'older-calendar-change', at: cutoff - 1 },
    { id: 'next-round', at: until },
    { id: 'undated-chat', at: NaN },
  ];
  const withinWindow = (from: number) => events
    .filter(event => activityState.activityTimestampInWindow(event.at, { from, until }))
    .map(event => event.id);
  expect(withinWindow(cutoff - hour)).toEqual(['recent-email', 'recent-chat', 'recent-pr-update', 'older-calendar-change']);
  expect(withinWindow(cutoff)).toEqual(['recent-email', 'recent-chat', 'recent-pr-update']);
  expect(withinWindow(cutoff + 2 * hour)).toEqual(['recent-pr-update']);
});

it('reads only unread inbox items since the last check even beyond 48 hours and deduplicates pages', async () => {
  const from = at(24, 9, 30), until = at(27, 16);
  const unread = { messageId: 'one', threadId: 'thread', messageTimestamp: new Date(from).toISOString(), labelIds: ['INBOX', 'UNREAD'], subject: 'Review' };
  const calls: Record<string, unknown>[] = [];
  const found = await readUnreadGmail(from, until, async args => {
    calls.push(args);
    const page = args.page_token ? { messages: [unread] } : { nextPageToken: 'page2', messages: [
      { ...unread, messageId: 'read', labelIds: ['INBOX'] },
      { ...unread, messageId: 'old', internalDate: String(from - 1) },
      { ...unread, messageId: 'next-round', internalDate: String(until) }, unread,
    ] };
    return { content: [{ type: 'text', text: JSON.stringify({ data: page, successful: true }) }] };
  });
  expect(calls).toHaveLength(2);
  expect(calls[0].query).toContain('is:unread');
  expect(calls[0].label_ids).toEqual(['INBOX', 'UNREAD']);
  expect(found.map(item => item.id)).toEqual(['one']);
});

it('does not report a broken or incomplete Gmail payload as an empty success', async () => {
  const run = (reply: unknown) => readUnreadGmail(at(24, 9, 30), at(24, 16), async () => reply);
  await expect(run({ isError: true })).rejects.toThrow();
  await expect(run({ content: [{ type: 'text', text: '{"data":{"resultSizeEstimate":0}}' }] })).resolves.toEqual([]);
  await expect(run({ content: [{ type: 'text', text: '{"data":{"preview":[]}}' }] })).rejects.toThrow();
  await expect(run({ content: [{ type: 'text', text: '{"data":{"messages":[],"nextPageToken":"same-page"}}' }] })).rejects.toThrow();
  await expect(run(reply({ successful: true, data: { response_data: { resultSizeEstimate: 0, error: { code: 429 } } } })))
    .rejects.toThrow('activity_mail_read_failed');
});

it('keeps actionable mail and excludes unrelated mail from the bounded provider sample', async () => {
  const now = at(27, 16);
  const { run } = beginActivityRun(configured(), owner.id, now, 'bounded-mail');
  const current = run!.sources[0];
  let pages = 0;
  const mail = await readUnreadGmail(current.from, current.until, async args => {
    expect(args.query).toContain('-category:promotions');
    const page = ++pages;
    const record = { threadId: `thread-${page}`, internalDate: String(now - page), labelIds: ['INBOX', 'UNREAD'] };
    return reply({ data: { nextPageToken: `page-${page + 1}`, messages: [
      { ...record, messageId: `action-${page}`, subject: 'Request for review' },
      { ...record, messageId: `spam-${page}`, labelIds: [...record.labelIds, 'SPAM'] },
      { ...record, messageId: `promo-${page}`, labelIds: [...record.labelIds, 'CATEGORY_PROMOTIONS'] },
      { ...record, messageId: `trash-${page}`, labelIds: [...record.labelIds, 'TRASH'] },
      { ...record, messageId: `receipt-${page}`, labelIds: [...record.labelIds, 'CATEGORY_UPDATES'] },
    ] } });
  });
  expect(pages).toBe(3);
  expect(mail.map(row => row.id)).toEqual(['action-1', 'receipt-1', 'action-2', 'receipt-2', 'action-3', 'receipt-3']);
});

it('keeps provider references and project associations within the authorized batch', () => {
  const mail = [{ id: 'known-message', threadId: 'provider-thread', subject: 'Approve pricing', sender: '', preview: '', at: at(24, 9) }];
  const card = { sourceIds: ['known-message'], projectId: 'other-account', group: 'attention',
    title: 'Confirm pricing', summary: 'Partner needs our confirmation', reason: 'The partner asked directly',
    action: { kind: 'reply', text: 'Send the agreed price', dueDate: null } };
  const projects = new Set(['authorized-project']);
  const parse = (row: typeof card) => digestCards(JSON.stringify({ cards: [row] }), source, mail, projects);
  expect(parse(card)[0]).toMatchObject({ messageIds: ['known-message'], threadId: 'provider-thread', projectId: null });
  expect(parse({ ...card, projectId: 'authorized-project' })[0].projectId).toBe('authorized-project');
  expect(() => parse({ ...card, sourceIds: ['injected-id'] })).toThrow('activity_model_invalid');
});

it('uses the most recent provider message and a stable card ID across polls of the same thread', () => {
  const older = { id: 'older', threadId: 'provider-thread', subject: 'Pricing', sender: '', preview: '', at: at(24, 9) };
  const newer = { ...older, id: 'newer', at: at(24, 10) };
  const card = { projectId: null, group: 'recent', title: 'Pricing confirmed', summary: 'The pricing was confirmed.',
    reason: 'The agreement can proceed.', action: null };
  const first = digestCards(JSON.stringify({ cards: [{ ...card, sourceIds: [older.id] }] }), source, [older], new Set());
  const second = digestCards(JSON.stringify({ cards: [{ ...card, sourceIds: [older.id, newer.id, newer.id] }] }),
    source, [older, newer], new Set());
  expect(second).toMatchObject([{ id: first[0].id, messageIds: ['newer', 'older'], threadId: older.threadId, at: newer.at }]);
  const otherGrant = digestCards(JSON.stringify({ cards: [{ ...card, sourceIds: [newer.id] }] }),
    { ...source, connection: 'another-grant' }, [newer], new Set());
  expect(otherGrant[0].id).not.toBe(first[0].id);
});

it('rejects duplicate thread cards, unsupported links, and inconsistent attention actions', () => {
  const first = { id: 'first', threadId: 'same-thread', subject: '', sender: '', preview: '', at: at(24, 9) };
  const second = { ...first, id: 'second' };
  const card = { sourceIds: [first.id], projectId: null, group: 'recent', title: 'Launch was unblocked',
    summary: 'The launch owner resolved the blocker.', reason: 'The team can resume.', action: null };
  const parse = (cards: object[]) => digestCards(JSON.stringify({ cards }), source, [first, second], new Set());
  expect(() => parse([card, { ...card, sourceIds: [second.id] }])).toThrow('activity_model_duplicate');
  expect(() => parse([{ ...card, url: 'https://example.invalid' }])).toThrow();
  expect(() => parse([{ ...card, group: 'attention' }])).toThrow('activity_model_invalid');
  expect(() => parse([{ ...card, action: { kind: 'reply', text: 'Reply to the author.', dueDate: null } }])).toThrow('activity_model_invalid');
});

it('retains only normal SharePoint browser links through card ingestion and readback', () => {
  const url = 'https://contoso.sharepoint.com/sites/Finance/Lists/Budget/DispForm.aspx?ID=42';
  const input = { id: 'item-42', threadId: 'item-42', at: at(24, 9), subject: 'Budget review', sender: '', preview: '',
    urls: [url, url, `${url}&token=fixture`, 'https://contoso.sharepoint.com/:x:/r/share-link',
      'https://contoso.sharepoint.com.example.test/Finance'] };
  const result = digestCards(JSON.stringify({ cards: [{ sourceIds: [input.id], group: 'recent', projectId: null,
    title: 'Budget review changed', summary: 'A budget item changed.', reason: 'The budget is tracked here.', action: null }] }),
    { id: 'sharepoint', connection: 'a'.repeat(64) }, [input], new Set())[0];
  expect(result.urls).toEqual([url]);
  expect(activityCardSchema.parse({ ...result, urls: input.urls }).urls).toEqual([url]);
});

it('bounds the project catalog while preserving the order of visible local projects', () => {
  const visible = Array.from({ length: 60 }, (_, index) => ({ project_id: `project-${index}` }));
  expect(activityProjectCandidates(visible)).toEqual(visible.slice(0, 50));
});

it('loads project evidence only when requested and keeps lookup scope to this batch across two rounds', async () => {
  const prefill = { projects: [{ id: 'first', name: 'Onboarding', goal: 'Experiment rollout', rules: 'Use the launch checklist' },
    { id: 'second', name: 'Design', goal: '', rules: '' }], items: [] };
  const lookups: string[] = [];
  const requests: Array<Record<string, any>> = [];
  const final = '{"cards":[]}';
  const outputs = ['{"projectIds":["first","outside"]}', '{"projectIds":["second","first"]}', final];
  const result = await runActivityDigest(JSON.stringify(prefill), new Set(['first', 'second']), 2, 24_000, async input => {
    requests.push(JSON.parse(input));
    return outputs[requests.length - 1];
  }, async projectId => {
    lookups.push(projectId);
    return projectId === 'first' ? { projectId, todos: [{ title: 'Verify cohort 42', status: 'todo' }], automations: [] } : null;
  });
  expect(result).toBe(final);
  expect(lookups).toEqual(['first', 'second']);
  expect(requests.map(row => row.projectContextReadsRemaining)).toEqual([2, 1, 0]);
  expect(requests[0].projectWork).toEqual([]);
  expect(requests[1].projectWork).toEqual([{ projectId: 'first', todos: [{ title: 'Verify cohort 42', status: 'todo' }], automations: [] }]);
  expect(requests[2].projectWork).toEqual(requests[1].projectWork);
});

it('does no project detail I/O when the evidence suffices or the source has exhausted its model budget', async () => {
  let calls = 0;
  const read = async () => { throw new Error('unexpected project read'); };
  const input = '{"projects":[{"id":"first"}],"items":[]}';
  await expect(runActivityDigest(input, new Set(['first']), 2, 24_000, async () => {
    calls++;
    return '{"cards":[]}';
  }, read)).resolves.toBe('{"cards":[]}');
  expect(calls).toBe(1);
  await expect(runActivityDigest(input, new Set(['first']), 0, 24_000, async () => '{"projectIds":["first"]}', read))
    .rejects.toThrow('activity_project_context_exhausted');
});

it('rejects a malformed lookup response before reading project work', async () => {
  const input = '{"projects":[{"id":"first"}],"items":[]}';
  const read = vi.fn();
  for (const output of ['{"projectIds":["first"],"cards":[]}', '{"projectIds":["first","second","third"]}']) {
    await expect(runActivityDigest(input, new Set(['first', 'second', 'third']), 2, 24_000,
      async () => output, read)).rejects.toThrow();
  }
  expect(read).not.toHaveBeenCalled();
});

it('drops mismatched and oversized project detail while retaining authorized evidence within the budget', async () => {
  const ids = ['matching', 'mismatched', 'oversized'];
  const requests: unknown[][] = [];
  const outputs = ['{"projectIds":["mismatched","oversized"]}', '{"projectIds":["matching"]}', '{"cards":[]}'];
  const useful = { projectId: 'matching', todos: [{ title: 'Confirm the latest allocation', status: 'review' }], automations: [] };
  await expect(runActivityDigest(JSON.stringify({ projects: ids.map(id => ({ id })), items: [] }), new Set(ids), 2, 24_000,
    async input => {
      requests.push(JSON.parse(input).projectWork);
      return outputs[requests.length - 1];
    }, async id => id === 'oversized' ? { ...useful, projectId: id, todos: [{ title: 'x'.repeat(2_700), status: 'todo' }] }
      : useful)).resolves.toBe('{"cards":[]}');
  expect(requests).toEqual([[], [], [useful]]);
});

it('packs all eligible mail into valid model requests when the original thread batch would overflow', () => {
  const projects = Array.from({ length: 25 }, (_, index) => ({ id: `p-${index}`, name: '项'.repeat(100), goal: '目'.repeat(180),
    rules: Array.from({ length: 3 }, () => '规'.repeat(90)).join('\n') }));
  const mail = Array.from({ length: 24 }, (_, index) => ({ id: `mail-${index}`, threadId: `thread-${Math.floor(index / 2)}`,
    at: at(27, 9) + index, subject: '邮件'.repeat(75), sender: 'test@example.com', preview: '摘'.repeat(600) }));
  const result = planActivityBatches('zh', projects, source.id, mail, 24_000);
  expect(result.batches.length).toBeGreaterThan(1);
  expect(result.batches.flatMap(batch => batch.items.map(row => row.id)).sort()).toEqual(mail.map(row => row.id).sort());
  for (const batch of result.batches) {
    expect(batch.input.length).toBeLessThanOrEqual(24_000);
    expect(JSON.parse(batch.input).projects).toEqual(projects);
    expect(batch.items).toHaveLength(new Set(batch.items.map(row => row.threadId)).size * 2);
  }
});

it('bounds an oversized backfill and models the newest available records first', () => {
  const projects = Array.from({ length: 25 }, (_, index) => ({ id: `p-${index}`, name: '\t'.repeat(120), goal: '\t'.repeat(180),
    rules: '\t'.repeat(270) }));
  const mail = Array.from({ length: 180 }, (_, index) => ({ id: `mail-${index}`, threadId: `thread-${index}`,
    at: at(27, 9) + index, subject: '\t'.repeat(240), sender: '\t'.repeat(180), preview: '\t'.repeat(600) }));
  const result = planActivityBatches('zh', projects, source.id, mail, 24_000);
  const ids = result.batches.flatMap(batch => batch.items.map(row => row.id));
  expect(ids.length).toBeGreaterThan(0);
  expect(ids.length).toBeLessThanOrEqual(60);
  expect(result.batches.length).toBeLessThanOrEqual(5);
  expect(result.batches.every(batch => batch.input.length <= 24_000)).toBe(true);
  expect(ids).toEqual(mail.slice(-ids.length).reverse().map(row => row.id));
});

function provider(id: string, actions: Record<string, string[]>): ConnectorInstance {
  return { id, enabled_subtools: null, tools_cache: Object.entries(actions).map(([name, fields]) => ({
    name, description: '', annotations: { readOnlyHint: true },
    input_schema: { type: 'object', properties: Object.fromEntries(fields.map(field => [field, { type: 'string' }])) },
  })) } as ConnectorInstance;
}

const window = { from: Date.parse('2026-11-26T08:00:00Z'), until: Date.parse('2026-11-28T08:00:00Z') };
const changed = '2026-11-27T07:00:00Z';
const reply = (data: unknown) => ({ content: [{ type: 'text', text: JSON.stringify(data) }] });

it.each(['square', 'square-oauth'])('reads scoped Square disputes and evidence deadlines through %s', async id => {
  const connector = provider(id, { execute_read: ['action', 'parameters'] });
  const poll = activityPoller(connector, 'square', undefined, 'LOCATION_A')!;
  const due = '2026-11-30T09:00:00Z';
  const sample = { id: 'dispute-1', state: 'EVIDENCE_REQUIRED', location_id: 'LOCATION_A', due_at: due,
    updated_at: changed, version: 2, disputed_payment: { payment_id: 'private-payment' } };
  const read = vi.fn()
    .mockResolvedValueOnce(reply({ result: { ok: true, data: { disputes: [sample], cursor: 'square-next' } } }))
    .mockResolvedValueOnce(reply({ disputes: [
      { ...sample, id: 'already-answered', state: 'PROCESSING' },
      { ...sample, id: 'overdue', due_at: changed },
      { ...sample, id: 'dispute-2', version: 4 },
    ] }));
  const found = await poll(window, read);
  expect(found.map(item => [item.id, item.referenceId])).toEqual([['dispute-1:2', 'dispute-1'], ['dispute-2:4', 'dispute-2']]);
  expect(found[0].preview).toContain('2026-11-30T09:00:00.000Z');
  expect(JSON.stringify(found)).not.toContain('private-payment');
  const scope = { states: 'EVIDENCE_REQUIRED', location_id: 'LOCATION_A' };
  expect(read.mock.calls).toEqual([['execute_read', { action: 'disputes.list', parameters: { query: scope } }],
    ['execute_read', { action: 'disputes.list', parameters: { query: { ...scope, cursor: 'square-next' } } }]]);
  await expect(poll(window, async () => reply({ disputes: [{ ...sample, location_id: 'LOCATION_B' }] }))).rejects.toThrow('activity_invalid_scope');
  await expect(poll(window, async () => reply({ errors: [{ code: 'FORBIDDEN' }] }))).rejects.toThrow('activity_read_failed');
  const unscoped = activityPoller(connector, 'square')!;
  const notRead = vi.fn();
  await expect(unscoped(window, notRead)).rejects.toThrow('activity_invalid_scope');
  expect(notRead).not.toHaveBeenCalled();
});

it('reads TikTok Shop returns and buyer cancellations only when the merchant can act', async () => {
  const instance = provider('tiktok-shop', { execute_read: ['action', 'parameters'] });
  instance.connection_parameters = { shop_id: 'fixture-shop', region: 'us' };
  const poll = activityPoller(instance);
  expect(poll).toBeTypeOf('function');
  const returns = 'tiktok_shop.post_return_refund_202602_returns_search';
  const cancellations = 'tiktok_shop.post_return_refund_202602_cancellations_search';
  const eligibility = 'tiktok_shop.get_return_refund_202601_decision_eligibility';
  const at = Date.parse(changed) / 1000;
  const request = { return_type: 'RETURN_AND_REFUND', return_status: 'RETURN_OR_REFUND_REQUEST_PENDING', update_time: at, buyer_id: 'buyer-private' };
  const calls: [string, unknown][] = [];
  const items = await poll!(window, async (tool, args) => {
    expect(tool).toBe('execute_read');
    const action = String(args.action);
    const { query, body } = args.parameters as { query: Record<string, unknown>; body?: Record<string, unknown> };
    calls.push([action, query.page_token ?? query.return_or_cancel_id]);
    if (action === eligibility) {
      const decisions = query.check_decisions as string[];
      expect(decisions).not.toContain('DIRECT_REFUND');
      return reply({ result: { data: { code: 0, data: { decisions: decisions.map((decision, index) => ({ decision,
        eligible: query.return_or_cancel_id !== '9007199254740994' && index === 0 })) } } } });
    }
    expect(query).toMatchObject({ sort_field: 'update_time', sort_order: 'ASC', page_size: '10' });
    expect(body).toMatchObject({ update_time_ge: window.from / 1000, update_time_lt: window.until / 1000 });
    if (action === returns) return reply({ code: 0, data: query.page_token ? { return_orders: [{ ...request,
      return_id: '9007199254740994' }] } : { return_orders: [{ ...request, return_id: '9007199254740993' },
      { ...request, return_id: '9007199254740995', return_status: 'AWAITING_BUYER_SHIP' },
      { ...request, return_id: '9007199254740996', update_time: window.until / 1000 }], next_page_token: 'returns-2' } });
    expect(action).toBe(cancellations);
    expect(body).toMatchObject({ cancel_types: ['BUYER_CANCEL'], cancel_status: ['CANCELLATION_REQUEST_PENDING'] });
    return reply({ code: 0, data: { cancellations: [{ cancel_id: '9007199254740993', cancel_type: 'BUYER_CANCEL',
      cancel_status: 'CANCELLATION_REQUEST_PENDING', update_time: at }, { cancel_id: '9007199254740997', cancel_type: 'CANCEL',
      cancel_status: 'CANCELLATION_REQUEST_PENDING', update_time: at }] } });
  });
  expect(calls).toEqual([[returns, undefined], [eligibility, '9007199254740993'], [returns, 'returns-2'],
    [eligibility, '9007199254740994'], [cancellations, undefined], [eligibility, '9007199254740993']]);
  expect(items.map(row => row.id)).toEqual(['return:9007199254740993', 'cancel:9007199254740993']);
  expect(JSON.stringify(items)).not.toContain('buyer-private');
});

it('reads only active Douyin aftersales approvals and resumes the zero-based update scan', async () => {
  const instance = provider('douyin-shop-seller', { execute_read: ['action', 'parameters'] });
  instance.connection_parameters = { shop_id: '12345' };
  const poll = activityPoller(instance);
  expect(poll).toBeTypeOf('function');
  const at = Date.parse(changed) / 1000;
  const record = (id: string, status: number, values = {}) => ({ aftersale_info: { aftersale_id: id, aftersale_status: status,
    aftersale_type: 0, update_time: String(at), status_deadline: '1795935600', aftersale_status_to_final_time: 0, ...values },
    seller_logs: [{ content: 'merchant-private' }] });
  const calls: unknown[] = [];
  const items = await poll!(window, async (tool, args) => {
    expect(tool).toBe('execute_read');
    expect(args.action).toBe('afterSale.List');
    const page = (args.parameters as { page: number }).page;
    expect(args.parameters).toMatchObject({ order_by: ['update_time asc'], standard_aftersale_status: [6, 11],
      update_start_time: window.from / 1000, update_end_time: window.until / 1000, size: 20 });
    calls.push(page);
    return reply({ result: { data: { code: 10000, data: { page, has_more: page === 0, items: page === 0 ? [
      record('9007199254740993', 6), record('closed', 6, { aftersale_status_to_final_time: at }),
      record('waiting-for-buyer', 7), record('next-window', 11, { update_time: window.until / 1000 }),
    ] : [record('9007199254740994', 11)] } } } });
  });
  expect(calls).toEqual([0, 1]);
  expect(items.map(row => row.referenceId)).toEqual(['9007199254740993', '9007199254740994']);
  expect(items[0].preview).toContain(new Date(1795935600000).toISOString());
  expect(items[1].preview).toMatch(/returned package/i);
  expect(JSON.stringify(items)).not.toContain('merchant-private');
  await expect(poll!(window, async () => reply({ has_more: true, items: [] }))).rejects.toThrow('activity_invalid_page');
});

it('pages PayPal disputes that still need a seller response using update time and the seller deadline', async () => {
  const tool = 'list_disputes';
  const fields = ['dispute_state', 'page_size', 'page'];
  expect(activityPoller(provider('paypal', { [tool]: fields.slice(0, 2) }))).toBeNull();
  expect(activityPoller(provider('paypal-sandbox', { [tool]: fields }))).toBeNull();
  const pull = activityPoller(provider('paypal', { [tool]: fields }));
  expect(pull).toBeTypeOf('function');
  const created = '2026-10-01T00:00:00Z';
  const dispute = { dispute_id: 'PP-D-123456', status: 'WAITING_FOR_SELLER_RESPONSE', update_time: changed,
    create_time: created, seller_response_due_date: '2026-11-29T07:00:00Z', buyer_response_due_date: '2026-12-01T07:00:00Z',
    reason: 'MERCHANDISE_OR_SERVICE_NOT_RECEIVED', seller_email: 'fixture@example.invalid' };
  const queried: unknown[] = [];
  const items = await pull!(window, async (name, args) => {
    expect(name).toBe(tool);
    expect(args).toMatchObject({ dispute_state: 'REQUIRED_ACTION', page_size: 20 });
    queried.push(args.page);
    return reply(args.page === 1 ? { items: [{ ...dispute, dispute_id: 'PP-D-111111', status: 'WAITING_FOR_BUYER_RESPONSE' },
      { ...dispute, dispute_id: 'PP-D-222222', update_time: '2026-11-26T07:59:59Z' },
      { ...dispute, dispute_id: 'PP-D-333333', update_time: '2026-11-28T08:00:00Z' }],
      links: [{ rel: 'next', href: 'https://fixture.invalid/forbidden' }] } : { items: [dispute], links: [] });
  });
  expect(queried).toEqual([1, 2]);
  expect(items).toMatchObject([{ id: dispute.dispute_id, at: Date.parse(changed), preview: expect.stringContaining('2026-11-29T07:00:00.000Z') }]);
  expect(JSON.stringify(items)).not.toMatch(/fixture\.invalid|2026-12-01/);
  await expect(pull!(window, async () => reply({ items: [dispute], links: [{ rel: 'next' }] }))).rejects.toThrow('activity_repeated_page');
  await expect(pull!(window, async () => reply({ unexpected: [] }))).rejects.toThrow('activity_invalid_page');

  const withTimeFilters = activityPoller(provider('paypal', { [tool]: [...fields, 'update_time_after', 'update_time_before'] }))!;
  const recentWindow = { from: Date.now() - hour, until: Date.now() };
  await expect(withTimeFilters(recentWindow, async (_name, args) => {
    expect(args).toMatchObject({ update_time_after: new Date(recentWindow.from).toISOString(),
      update_time_before: new Date(recentWindow.until).toISOString() });
    return reply({ items: [], links: [{ rel: 'self' }] });
  })).resolves.toEqual([]);
});

it('detects Amazon merchant shipping deadlines even if the order has not been updated', async () => {
  const instance = provider('amazon-seller-central', { execute_read: ['action', 'parameters'] });
  expect(activityPoller(instance)).toBeNull();
  instance.connection_parameters = { marketplace_id: 'ATVPDKIKX0DER', environment: 'live' };
  const pull = activityPoller(instance);
  expect(pull).toBeTypeOf('function');
  const order = { orderId: '112-1111111-1111111', createdTime: '2026-10-01T00:00:00Z', lastUpdatedTime: '2026-10-02T00:00:00Z',
    salesChannel: { marketplaceId: 'ATVPDKIKX0DER' }, buyer: { buyerEmail: 'fixture@example.invalid' },
    fulfillment: { fulfilledBy: 'MERCHANT', fulfillmentStatus: 'UNSHIPPED', shipByWindow: { latestDateTime: '2026-11-28T14:00:00Z' } } };
  const withDeadline = (orderId: string, latestDateTime: string, fulfillmentStatus = 'UNSHIPPED') => ({ ...order, orderId,
    fulfillment: { ...order.fulfillment, fulfillmentStatus, shipByWindow: { latestDateTime } } });
  const queried: unknown[] = [];
  const items = await pull!(window, async (name, args) => {
    expect(name).toBe('execute_read');
    expect(args.action).toBe('GET /orders/2026-01-01/orders');
    const { query } = args.parameters as { query: Record<string, unknown> };
    expect(query).toMatchObject({ fulfilledBy: ['MERCHANT'], fulfillmentStatuses: ['UNSHIPPED', 'PARTIALLY_SHIPPED'],
      includedData: ['FULFILLMENT'], marketplaceIds: ['ATVPDKIKX0DER'], createdBefore: '2026-11-28T07:58:00.000Z' });
    expect(query).not.toHaveProperty('lastUpdatedAfter');
    queried.push(query.paginationToken);
    return reply({ result: { data: query.paginationToken ? { orders: [withDeadline('112-2222222-2222222', '2026-11-27T08:00:00Z', 'PARTIALLY_SHIPPED')] }
      : { orders: [order, { ...order, orderId: 'amazon-fulfilled', fulfillment: { ...order.fulfillment, fulfilledBy: 'AMAZON' } },
        { ...order, orderId: 'other-market', salesChannel: { marketplaceId: 'other-id' } },
        withDeadline('already-shipped', '2026-11-28T12:00:00Z', 'SHIPPED'), withDeadline('already-overdue', '2026-11-25T07:00:00Z'),
        withDeadline('overdue-next-window', '2026-11-28T08:00:00Z'),
        { ...order, orderId: 'not-yet-queryable', createdTime: '2026-11-28T07:58:00Z' }], pagination: { nextToken: 'next-amazon' } } } });
  });
  expect(queried).toEqual([undefined, 'next-amazon']);
  expect(items).toMatchObject([
    { referenceId: order.orderId, threadId: order.orderId, at: Date.parse('2026-11-27T14:00:00Z'), preview: expect.stringMatching(/within 24 hours/i) },
    { referenceId: 'overdue-next-window', at: Date.parse('2026-11-27T08:00:00Z'), preview: expect.stringMatching(/within 24 hours/i) },
    { referenceId: '112-2222222-2222222', at: Date.parse('2026-11-27T08:00:00Z'), preview: expect.stringMatching(/overdue/i) },
  ]);
  expect(JSON.stringify(items)).not.toContain('fixture@example.invalid');
  const following = await pull!({ from: window.until, until: Date.parse('2026-11-28T16:00:00Z') }, async () => reply({
    orders: [withDeadline('overdue-next-window', '2026-11-28T08:00:00Z'),
      { ...order, orderId: 'not-yet-queryable', createdTime: '2026-11-28T07:58:00Z' }],
  }));
  expect(following).toEqual(expect.arrayContaining([
    expect.objectContaining({ referenceId: 'overdue-next-window', at: window.until, preview: expect.stringMatching(/overdue/i) }),
    expect.objectContaining({ referenceId: 'not-yet-queryable', at: Date.parse('2026-11-28T14:00:00Z'), preview: expect.stringMatching(/overdue/i) }),
  ]));
});

it('uses the Google Tasks grant to read current Docs and Chat assignments across task lists', async () => {
  const lists = 'GOOGLETASKS_LIST_TASK_LISTS';
  const tasks = 'GOOGLETASKS_LIST_TASKS';
  const listFields = ['max_results', 'page_token'];
  const taskFields = ['tasklist_id', 'max_results', 'page_token', 'updated_min', 'show_completed', 'show_assigned'];
  expect(activityPoller(provider('google-tasks', { [lists]: listFields, [tasks]: taskFields.filter(field => field !== 'show_assigned') }))).toBeNull();
  const pull = activityPoller(provider('google-tasks', { [lists]: listFields, [tasks]: taskFields }));
  expect(pull).toBeTypeOf('function');
  const calls: [string, unknown][] = [];
  const task = { id: 'task-1', title: 'Review launch notes', status: 'needsAction', updated: changed,
    assignmentInfo: { surfaceType: 'DOCUMENT' }, due: '2026-11-28T00:00:00.000Z', notes: 'omit private notes' };
  const items = await pull!(window, async (name, params) => {
    calls.push([name, params.page_token]);
    if (name === lists) return reply({ data: { items: [{ id: params.page_token ? 'list-2' : 'list-1' }],
      ...(!params.page_token ? { nextPageToken: 'next-list' } : {}) } });
    expect(name).toBe(tasks);
    expect(params).toMatchObject({ updated_min: '2026-11-26T08:00:00.000Z', show_completed: false, show_assigned: true });
    if (params.tasklist_id === 'list-2') return reply({ data: { tasks: [{ ...task, assignment_info: { surface_type: 'SPACE' }, assignmentInfo: undefined }] } });
    return reply({ data: { tasks: params.page_token ? [{ ...task, id: 'closed', status: 'completed' },
      { ...task, id: 'already-seen', updated: '2026-11-26T07:59:59Z' }, { ...task, id: 'next-window', updated: '2026-11-28T08:00:00Z' }]
      : [task, { ...task, id: 'personal', assignmentInfo: undefined }, { ...task, id: 'email', assignmentInfo: { surfaceType: 'GMAIL' } },
        { ...task, id: 'deleted', deleted: true }], ...(!params.page_token ? { next_page_token: 'next-task' } : {}) } });
  });
  expect(calls).toEqual([[lists, undefined], [tasks, undefined], [tasks, 'next-task'], [lists, 'next-list'], [tasks, undefined]]);
  expect(items.map(row => row.referenceId)).toEqual(['list-1:task-1', 'list-2:task-1']);
  expect(new Set(items.map(row => row.threadId)).size).toBe(2);
  expect(items[0].preview).toMatch(/scheduled.+2026-11-28/i);
  expect(JSON.stringify(items)).not.toContain('omit private notes');
  await expect(pull!(window, async () => reply({ data: { unexpected: [] } }))).rejects.toThrow('activity_invalid_page');
});

it('reads only personal BoldSign signing and sent exceptions, including older documents with new activity', async () => {
  const action = 'BOLDSIGN_DOCUMENT_LIST';
  const pull = activityPoller(provider('boldsign', { [action]: ['page', 'page_size', 'status', 'transmit_type'] }))!;
  const activityDate = Date.parse(changed) / 1000;
  const document = { messageTitle: 'Agreement', createdDate: activityDate - 500_000, activityDate, status: 'InProgress' };
  const calls: [unknown, unknown][] = [];
  const records = await pull(window, async (name, params) => {
    expect(name).toBe(action);
    expect(params).not.toHaveProperty('start_date');
    calls.push([params.transmit_type, params.page]);
    const received = params.transmit_type === 'Received';
    expect(params.status).toEqual(received ? ['WaitingForMe'] : ['Declined', 'NeedAttention']);
    return reply({ data: { pageDetails: { page: params.page, totalPages: received ? 2 : 1 }, result: received
      ? params.page === 1 ? [{ ...document, documentId: 'doc-pending' }, { ...document, documentId: 'doc-completed', status: 'Completed' }]
        : [{ ...document, documentId: 'doc-old', activityDate: activityDate - 400_000 }]
      : [{ ...document, documentId: 'doc-declined', status: 'Declined' },
        { ...document, documentId: 'doc-failed', status: 'NeedAttention', signerDetails: [{ isDeliveryFailed: true }] },
        { ...document, documentId: 'doc-auth-failed', status: 'NeedAttention', signerDetails: [{ isAuthenticationFailed: true, isDeliveryFailed: false }] },
        { ...document, documentId: 'doc-other-signer' }] } });
  });
  expect(calls).toEqual([['Received', 1], ['Received', 2], ['Sent', 1]]);
  expect(records.map(row => row.id).sort()).toEqual(['doc-declined', 'doc-failed', 'doc-pending']);
  await expect(pull(window, async () => reply({ data: { result: [] } }))).rejects.toThrow('activity_invalid_page');
});

it('identifies the Salesforce grant owner and keeps a fixed owner and time range across task pages', async () => {
  const identity = 'SALESFORCE_GET_USER_INFO';
  const query = 'SALESFORCE_RUN_SOQL_QUERY';
  const pull = activityPoller(provider('salesforce', { [identity]: [], [query]: ['query'] }))!;
  const user = '005000000000001';
  const org = '00D000000000001';
  const task = { OwnerId: user, IsClosed: false, IsDeleted: false, Subject: 'Call customer', LastModifiedDate: changed, ActivityDate: '2026-11-28' };
  const first = Array.from({ length: 20 }, (_, index) => ({ ...task, Id: `00T${String(index + 1).padStart(12, '0')}` }));
  const queries: string[] = [];
  const items = await pull(window, async (name, params) => {
    if (name === identity) return reply({ data: { user_id: user, organization_id: org } });
    expect(name).toBe(query);
    const soql = String(params.query);
    queries.push(soql);
    expect(soql).toContain(`OwnerId = '${user}'`);
    expect(soql).toContain('IsClosed = FALSE');
    expect(soql).toContain('LastModifiedDate >= 2026-11-26T08:00:00Z');
    expect(soql).toContain('LastModifiedDate < 2026-11-28T08:00:00Z');
    return reply({ data: { done: true, records: queries.length === 1 ? first : [
      { ...task, Id: '00T000000000021' }, { ...task, Id: '00T000000000022', IsClosed: true },
      { ...task, Id: '00T000000000023', OwnerId: '005000000000002' },
    ] } });
  });
  expect(queries).toHaveLength(2);
  expect(queries[1]).toContain("Id > '00T000000000020'");
  expect(items.map(row => row.id)).toEqual([...first.map(row => row.Id), '00T000000000021']);
  await expect(pull(window, async name => {
    expect(name).toBe(identity);
    return reply({ data: { user_id: `${user}' OR`, organization_id: org } });
  })).rejects.toThrow('activity_invalid_identity');
});

it('recognizes WooCommerce exceptions from paid time and manual payment method, and follows the returned page size', async () => {
  const instance = provider('woocommerce', { execute_read: ['action', 'parameters'] });
  const pull = activityPoller(instance, 'woocommerce', 48)!;
  const paid = { date_paid_gmt: '2026-11-25T10:00:00', date_created_gmt: '2026-11-25T09:00:00', status: 'processing' };
  const results = await pull(window, async (name, params) => {
    expect(name).toBe('execute_read');
    expect(params.action).toBe('GET /orders');
    const query = (params.parameters as { query: Record<string, unknown> }).query;
    expect(query.dates_are_gmt).toBe(true);
    if ((query.status as string[])[0] === 'on-hold') {
      return reply({ data: [
        { id: 55, status: 'on-hold', payment_method: 'bacs', date_paid_gmt: null, date_created_gmt: '2026-11-27T10:00:00' },
        { id: 56, status: 'on-hold', payment_method: 'stripe', date_paid_gmt: null, date_created_gmt: '2026-11-27T10:00:00' },
      ], pagination: { total_pages: 1 } });
    }
    if (query.page === 1) return reply({ data: [{ ...paid, id: 65 },
      { ...paid, id: 66, date_paid_gmt: '2026-11-26T09:00:00' }], pagination: { total_pages: 2, per_page: 2 } });
    expect(query.per_page).toBe(2);
    return reply({ data: [{ ...paid, id: 67, date_paid_gmt: '2026-11-24T07:00:00Z' },
      { ...paid, id: 68, status: 'completed' }], pagination: { total_pages: 2 } });
  });
  expect(results).toEqual(expect.arrayContaining([
    expect.objectContaining({ referenceId: '65', at: Date.parse('2026-11-27T10:00:00Z') }),
    expect.objectContaining({ referenceId: '55', at: Date.parse('2026-11-27T10:00:00Z') }),
  ]));
  expect(results).toHaveLength(2);
  await expect(pull(window, async () => reply({ data: [], pagination: { total_pages: 'unknown' } })))
    .rejects.toThrow('activity_invalid_page');
  await expect(pull(window, async () => reply({ data: [{ ...paid, id: 65 }], pagination: { total_pages: 2, per_page: 1 } })))
    .rejects.toThrow('activity_invalid_page');
  await expect(pull(window, async (_name, params) => {
    const { page } = (params.parameters as { query: { page: number } }).query;
    return page === 1 ? reply({ data: [{ ...paid, id: 65 }, { ...paid, id: 66 }],
      pagination: { total_pages: 2, total: 4, per_page: 2 } })
      : reply({ data: [{ ...paid, id: 67 }], pagination: { total_pages: 2, total: 3 } });
  })).rejects.toThrow('activity_invalid_page');
});

it('reads WeCom inbox mail and personally actionable to-dos with independent continuations', async () => {
  const instance = provider('wecom', { execute_read: ['action', 'parameters'] });
  const inbox = activityPoller(instance, 'wecom:mail')!;
  const todo = activityPoller(instance)!;
  const time = '2026-11-27 12:00:00';
  const mail = { send_time: time, subject: 'Confirm delivery', folder_name: 'Inbox', is_read: false };
  const mailItems = await inbox(window, async (tool, args) => {
    expect(tool).toBe('execute_read');
    expect(args).toMatchObject({ action: 'mail.search', parameters: { only_unread: true, folder_names: ['Inbox', '收件箱'] } });
    const parameters = args.parameters as Record<string, unknown>;
    return parameters.cursor === 'mail-next' ? reply({ result: { has_more: false, mails: [{ ...mail, mail_id: 'opaque/+id==' }] } })
      : reply({ result: { has_more: true, next_cursor: 'mail-next', mails: [
        { ...mail, mail_id: 'mail-1' }, { ...mail, mail_id: 'draft', folder_name: 'Drafts' },
        { ...mail, mail_id: 'read', is_read: true },
      ] } });
  });
  expect(mailItems).toHaveLength(2);
  expect(mailItems[0]).toMatchObject({ id: 'mail-1' });
  expect(mailItems[1]).toMatchObject({ id: expect.stringMatching(/^[a-f0-9]{64}$/), referenceId: 'opaque/+id==' });
  const checkedSource = { ...source, id: 'wecom:mail' };
  expect(digestCards(JSON.stringify({ cards: [{ sourceIds: [mailItems[1].id], projectId: null, group: 'recent',
    title: 'Delivery mail', summary: 'The delivery date changed.', reason: 'Worth knowing.', action: null }] }),
  checkedSource, mailItems, new Set())).toMatchObject([{ source: checkedSource, referenceIds: ['opaque/+id=='] }]);
  await expect(inbox(window, async () => reply({ result: { has_more: false } }))).resolves.toEqual([]);
  await expect(inbox(window, async () => reply({ result: { errcode: 60011, has_more: false } }))).rejects.toThrow('activity_read_failed');

  const pending = { create_time: time, title: 'Review samples', status: 'proceed', user_status: 'accept', creator: { userid: 'wo_owner' } };
  const items = await todo(window, async (tool, args) => {
    expect(tool).toBe('execute_read');
    expect(args).toMatchObject({ action: 'todo.list', parameters: { status_filter: ['proceed'] } });
    return reply({ result: { has_more: false, items: [
      { ...pending, todo_id: 'td_mine' }, { ...pending, todo_id: 'td_done', user_status: 'finished' },
      { ...pending, todo_id: 'td_removed', user_status: 'removed' }, { ...pending, todo_id: 'td_other', user_status: null },
      { ...pending, todo_id: 'td_closed', status: 'finished' },
    ] } });
  });
  expect(items.map(item => item.id)).toEqual(['td_mine']);
  await expect(todo(window, async () => reply({ result: { has_more: false } }))).resolves.toEqual([]);
});

it('checks incomplete Asana tasks owned by the signed-in user and follows the opaque offset', async () => {
  const tool = 'ASANA_GET_MULTIPLE_TASKS';
  const scopes = 'ASANA_GET_MULTIPLE_WORKSPACES';
  const instance = provider('asana', { [tool]: ['workspace', 'assignee', 'completed_since', 'modified_since', 'opt_fields', 'limit', 'offset'],
    [scopes]: ['limit'] });
  const pull = activityPoller(instance)!;
  const pending = { name: 'Review the prototype', completed: false, modified_at: changed };
  const data = await pull(window, async (name, args) => {
    if (name === scopes) return reply({ data: { data: [{ gid: '123' }], next_page: null } });
    expect(name).toBe(tool);
    expect(args).toMatchObject({ workspace: '123', assignee: 'me', completed_since: 'now', modified_since: new Date(window.from).toISOString() });
    return args.offset === 'offset-2'
      ? reply({ data: { data: [{ ...pending, gid: 'a2' }], next_page: null } })
      : reply({ data: { data: [{ ...pending, gid: 'a1' }, { ...pending, gid: 'closed', completed: true },
        { ...pending, gid: 'future', modified_at: new Date(window.until).toISOString() }], next_page: { offset: 'offset-2' } } });
  });
  expect(data.map(row => row.id)).toEqual(['a1', 'a2']);
  expect(activityPoller({ ...instance, enabled_subtools: [scopes] })).toBeNull();
});

it('checks ClickUp tasks only for the verified account and rejects another assignee or a closed task', async () => {
  const tool = 'CLICKUP_GET_FILTERED_TEAM_TASKS';
  const identity = 'CLICKUP_GET_AUTHORIZED_USER';
  const workspaces = 'CLICKUP_GET_AUTHORIZED_TEAMS_WORKSPACES';
  const instance = provider('clickup', { [tool]: ['team_id', 'assignees', 'date_updated_gt', 'date_updated_lt', 'page', 'include_closed', 'order_by', 'reverse'],
    [identity]: [], [workspaces]: [] });
  const pull = activityPoller(instance)!;
  const pending = { id: 'cu1', name: 'Review quote', assignees: [{ id: 470 }], date_updated: String(Date.parse(changed)),
    status: { type: 'open' } };
  const pages: number[] = [];
  const data = await pull(window, async (name, args) => {
    if (name === identity) return reply({ data: { user: { id: 470 } } });
    if (name === workspaces) return reply({ data: { teams: [{ id: '321' }] } });
    expect(name).toBe(tool);
    expect(args).toMatchObject({ team_id: '321', assignees: ['470'], date_updated_gt: window.from - 1,
      date_updated_lt: window.until, include_closed: false, order_by: 'updated', reverse: true });
    pages.push(Number(args.page));
    return args.page === 1 ? reply({ data: { tasks: [{ ...pending, id: 'cu2' }], last_page: true } })
      : reply({ data: { tasks: [pending, { ...pending, id: 'someone-else', assignees: [{ id: 471 }] },
        { ...pending, id: 'closed', status: { type: 'closed' } }], last_page: false } });
  });
  expect(pages).toEqual([0, 1]);
  expect(data.map(row => row.id)).toEqual(['cu1', 'cu2']);
  await expect(pull(window, async name => {
    expect(name).toBe(identity);
    return reply({ data: { user: {} } });
  })).rejects.toThrow('activity_invalid_identity');
});

it.each(['feishu', 'lark'])('reads only the signed-in user’s pending approvals for %s', async id => {
  const instance = provider(id, { execute_read: ['action', 'parameters'] });
  const pull = activityPoller(instance, `${id}:approvals`)!;
  const pending = { task_id: 'a1', status: '1', instance_status: '1', title: 'Review the purchase request' };
  const items = await pull(window, async (tool, args) => {
    expect(tool).toBe('execute_read');
    expect(args).toMatchObject({ action: 'approval.tasks.query', parameters: { as: 'user', params: {
      topic: '1', start_timestamp: String(window.from / 1000), end_timestamp: String(window.until / 1000 - 1), page_size: 20,
    } } });
    return reply({ data: { tasks: [pending, { ...pending, task_id: 'a2', status: '2' },
      { ...pending, task_id: 'a3', instance_status: '4' }], has_more: false } });
  });
  expect(items).toMatchObject([{ id: 'a1', subject: 'Review the purchase request' }]);
  expect(activityPoller(instance, 'dingtalk:approvals')).toBeNull();
});

it('paginates the current DingTalk user’s pending approvals without loading the forms', async () => {
  const pull = activityPoller(provider('dingtalk', { execute_read: ['action', 'parameters'] }), 'dingtalk:approvals')!;
  const pages: string[] = [];
  const items = await pull(window, async (tool, args) => {
    expect(tool).toBe('execute_read');
    expect(args.action).toBe('oa.approval.list-pending');
    const params = args.parameters as { start: string; end: string; page: string; limit: string };
    expect(params).toMatchObject({ start: new Date(window.from).toISOString(), end: new Date(window.until - 1).toISOString(), limit: '20' });
    pages.push(params.page);
    return reply({ success: true, result: { hasMore: params.page === '1', values: params.page === '1'
      ? [{ processInstanceId: 'p1', title: 'Review request', status: 'RUNNING', processCreateTime: changed },
        { processInstanceId: 'p2', title: 'Cancelled', status: 'TERMINATED', processCreateTime: changed },
        { processInstanceId: 'p3', title: 'Outside the window', status: 'RUNNING', processCreateTime: window.from - 1 }] : [] } });
  });
  expect(pages).toEqual(['1', '2']);
  expect(items).toMatchObject([{ id: 'p1', subject: 'Review request' }]);
});

it('collects only the authenticated GitLab reviewer’s pending merge requests and follows the cursor', async () => {
  const pull = activityPoller(provider('gitlab', { list_todos: ['state', 'action', 'type', 'first', 'after'] }))!;
  const pending = { id: 1001, state: 'pending', action: 'review_requested', targetType: 'MERGEREQUEST', createdAt: changed,
    targetEntity: { name: 'Review the release change', iid: 42 } };
  const cursors: unknown[] = [];
  const result = await pull(window, async (tool, args) => {
    expect(tool).toBe('list_todos');
    expect(args).toMatchObject({ state: 'pending', action: 'review_requested', type: 'MERGEREQUEST', first: 20 });
    cursors.push(args.after);
    return args.after ? reply({ todos: [], pageInfo: { hasNextPage: false } }) : reply({ todos: [pending,
      { ...pending, id: 1002, state: 'done' }, { ...pending, id: 1003, targetType: 'ISSUE' },
      { ...pending, id: 1004, createdAt: new Date(window.from - 1).toISOString() }], pageInfo: { hasNextPage: true, endCursor: 'second' } });
  });
  expect(cursors).toEqual([undefined, 'second']);
  expect(result).toMatchObject([{ id: '1001', subject: 'Review the release change' }]);
  await expect(pull(window, async () => reply({ todos: [pending], pageInfo: { endCursor: 'second' } })))
    .rejects.toThrow('activity_invalid_page');
});

it('keeps only open Intercom conversations assigned to the authorized admin and still awaiting a customer reply', async () => {
  const identity = 'INTERCOM_IDENTIFY_AN_ADMIN';
  const search = 'INTERCOM_SEARCH_CONVERSATIONS';
  expect(activityPoller(provider('intercom', { [search]: ['query', 'pagination'] }))).toBeNull();
  const pull = activityPoller(provider('intercom', { [identity]: [], [search]: ['query', 'pagination'] }))!;
  const waiting = { id: '101', title: 'Delivery confirmation', open: true, state: 'open', admin_assignee_id: 17, waiting_since: Date.parse(changed) / 1000 };
  const results = await pull(window, async (tool, args) => {
    if (tool === identity) return reply({ type: 'admin', id: '17' });
    expect(tool).toBe(search);
    expect(args).toMatchObject({ query: { operator: 'AND', value: expect.arrayContaining([
      { field: 'admin_assignee_id', operator: '=', value: 17 }, { field: 'state', operator: '=', value: 'open' },
    ]) }, pagination: { per_page: 20 } });
    return reply({ conversations: [waiting, { ...waiting, id: '102', admin_assignee_id: 18 },
      { ...waiting, id: '103', waiting_since: null }, { ...waiting, id: '104', state: 'snoozed' }], pages: {} });
  });
  expect(results).toMatchObject([{ id: '101', at: Date.parse(changed), subject: 'Delivery confirmation' }]);
  await expect(pull(window, async tool => tool === identity ? reply({ type: 'admin', id: '17' })
    : reply({ conversations: [waiting], pages: { next: { page: 2 } } }))).rejects.toThrow('activity_invalid_page');
});

it('rejects an incomplete Intercom continuation and reads a valid second page', async () => {
  const identity = 'INTERCOM_IDENTIFY_AN_ADMIN';
  const search = 'INTERCOM_SEARCH_CONVERSATIONS';
  const pull = activityPoller(provider('intercom', { [identity]: [], [search]: ['query', 'pagination'] }))!;
  const invoke = (next: object) => pull(window, async (tool, args) => {
    if (tool === identity) return reply({ type: 'admin', id: '17' });
    if ((args.pagination as { starting_after?: string }).starting_after === 'more') {
      return reply({ conversations: [{ id: '101', open: true, state: 'open', admin_assignee_id: 17,
        waiting_since: Date.parse(changed) / 1000 }], pages: {} });
    }
    return reply({ conversations: [], pages: { next } });
  });
  await expect(invoke({ page: 2 })).rejects.toThrow('activity_invalid_page');
  await expect(invoke({ starting_after: 'more' })).resolves.toMatchObject([{ id: '101' }]);
});

it('requires the latest public Zendesk comment to be from the requester on an open ticket assigned to the user', async () => {
  const identity = 'ZENDESK_GET_ABOUT_ME';
  const search = 'ZENDESK_SEARCH_ZENDESK';
  const comments = 'ZENDESK_GET_TICKET_COMMENTS';
  const pull = activityPoller(provider('zendesk', { [identity]: [], [search]: ['query', 'page', 'per_page'],
    [comments]: ['ticket_id', 'sort_order', 'per_page'] }))!;
  const ticket = { id: 100, subject: 'Shipping question', status: 'open', assignee_id: 17, requester_id: 21, updated_at: changed };
  const checked: number[] = [];
  const results = await pull(window, async (tool, args) => {
    if (tool === identity) return reply({ user: { id: 17 } });
    if (tool === search) {
      expect(args.query).toContain('assignee:17 status<pending');
      return reply({ results: [ticket, { ...ticket, id: 101 }, { ...ticket, id: 102, assignee_id: 18 }], next_page: null });
    }
    expect(tool).toBe(comments);
    expect(args.sort_order).toBe('desc');
    checked.push(Number(args.ticket_id));
    return reply({ comments: [
      { id: 1, public: false, author_id: 17, created_at: changed },
      { id: 2, public: true, author_id: args.ticket_id === 100 ? 21 : 17, created_at: changed, plain_body: 'Can you confirm?' },
    ] });
  });
  expect(checked).toEqual([100, 101]);
  expect(results).toMatchObject([{ id: '100:2', threadId: '100', subject: 'Shipping question' }]);
});

it.each(['feishu', 'lark'])('collects new mentions and incoming direct messages in %s', async id => {
  const pull = activityPoller(provider(id, { execute_read: ['action', 'parameters'] }))!;
  const queryWindow = { from: window.from + 123, until: window.until + 456 };
  const calls: unknown[] = [];
  const result = await pull(queryWindow, async (tool, args) => {
    calls.push(args);
    expect(tool).toBe('execute_read');
    expect(args).toMatchObject({ action: 'im.+messages-search', parameters: { as: 'user', no_reactions: true,
      start: '2026-11-26T08:00:00+00:00', end: '2026-11-28T08:00:01+00:00', page_size: 20 } });
    const params = args.parameters as Record<string, unknown>;
    if (params.chat_type === 'p2p') {
      expect(params).toMatchObject({ sender_type: 'user' });
      expect(params).not.toHaveProperty('is_at_me');
      const direct = { chat_type: 'p2p', chat_partner: { open_id: 'ou_peer' }, create_time: changed, content: '{"text":"Can you review?"}' };
      return reply({ result: { ok: true, data: { has_more: false, messages: [
        { ...direct, message_id: 'om_direct', sender: { id: 'ou_peer', name: 'Colleague' } },
        { ...direct, message_id: 'om_outgoing', sender: { id: 'ou_me' } },
        { ...direct, message_id: 'om_recalled_direct', sender: { id: 'ou_peer' }, deleted: true },
        { ...direct, message_id: 'om_unknown', chat_partner: undefined, sender: { id: 'ou_peer' } },
      ] } } });
    }
    expect(params.is_at_me).toBe(true);
    return reply({ action: 'im.+messages-search', risk: 'R', result: { ok: true, data: { has_more: !params.page_token,
      ...(params.page_token ? {} : { page_token: 'next' }), messages: [
        { message_id: 'om_review', chat_name: 'Growth', create_time: String(Date.parse(changed)), content: { text: 'Please review HX-71' } },
        { message_id: 'om_recalled', chat_name: 'Growth', create_time: String(Date.parse(changed)), deleted: true, content: 'Recall' },
        { message_id: 'om_old', chat_name: 'Growth', create_time: String(queryWindow.from - 1), content: 'Already checked' },
        { message_id: 'om_future', chat_name: 'Growth', create_time: String(queryWindow.until), content: 'Next check' },
      ] } } });
  });
  expect(calls).toHaveLength(3);
  expect(calls[1]).toMatchObject({ parameters: { page_token: 'next' } });
  expect(result).toMatchObject([
    { id: 'om_direct', sender: 'Colleague', preview: 'Can you review?' },
    { id: 'om_review', preview: 'Please review HX-71' },
  ]);
  await expect(pull(window, async () => reply({ result: { ok: false, data: { messages: [] } } }))).rejects.toThrow('activity_read_failed');
  await expect(pull(window, async () => reply({ result: { ok: true, data: { messages: [], page_token: 'second' } } })))
    .rejects.toThrow('activity_invalid_page');
});

it('collects DingTalk mentions and received messages from verified unread direct chats', async () => {
  const pull = activityPoller(provider('dingtalk', { execute_read: ['action', 'parameters'] }))!;
  const result = await pull(window, async (tool, args) => {
    expect(tool).toBe('execute_read');
    switch (args.action) {
      case 'chat.+messages-list-unread-conversations':
        expect(args.parameters).toEqual({ count: 50 });
        return reply({ result: { conversations: [{ conversationId: 'cid_incoming' }, { conversationId: 'cid_group' }] } });
      case 'chat.list-all-conversations':
        if (!(args.parameters as Record<string, unknown>).cursor) {
          return reply({ result: [[{ openConversationId: 'cid_group', singleChat: false },
            { openConversationId: 'cid_read', conversationType: 'P2P' }], 23, true] });
        }
        expect(args.parameters).toMatchObject({ cursor: 23 });
        return reply({ result: [[{ openConversationId: 'cid_incoming', singleChat: true }], 0, false] });
      case 'contact.+me': return reply({ result: { userId: 'me' } });
      case 'chat.message.search-advanced': {
        const message = { senderUserId: 'colleague', createTime: Date.parse(changed), content: '{"text":"Can you confirm?"}' };
        return reply({ result: { success: true, result: { hasMore: false, conversationMessagesList: [
          { openConversationId: 'cid_incoming', messages: [{ ...message, openMessageId: 'incoming' },
            { ...message, openMessageId: 'outgoing', senderUserId: 'me' }, { ...message, openMessageId: 'unknown', senderUserId: undefined }] },
          { openConversationId: 'cid_read', messages: [{ ...message, openMessageId: 'already_read' }] },
          { openConversationId: 'cid_group', messages: [{ ...message, openMessageId: 'group_message' }] },
        ] } } });
      }
    }
    expect(args).toMatchObject({ action: 'chat.message.list-mentions', parameters: { limit: 20, cursor: '0' } });
    return reply({ action: 'chat.message.list-mentions', risk: 'R', result: { success: true, result: { hasMore: false,
      conversationMessagesList: [{ title: 'Launch', messages: [{ openMessageId: 'ding_one', createTime: Date.parse(changed),
        content: { text: 'Please confirm the launch.' } }] }] } } });
  });
  expect(result).toMatchObject([{ id: 'incoming', preview: 'Can you confirm?' }, { id: 'ding_one', preview: 'Please confirm the launch.' }]);
});

it('uses GitHub App-compatible review and assignment searches when both read tools are present', async () => {
  const actions = { search_pull_requests: ['query', 'page', 'perPage'], search_issues: ['query', 'page', 'perPage'] };
  const instance = provider('github', actions);
  for (const tool of instance.tools_cache) delete tool.annotations;
  const pull = activityPoller(instance)!;
  const calls: string[] = [];
  const result = await pull(window, async (tool, args) => {
    calls.push(tool);
    expect(args.query).toContain(tool === 'search_pull_requests' ? 'user-review-requested:@me' : 'assignee:@me');
    expect(args.query).toContain('updated:');
    const html_url = tool === 'search_pull_requests'
      ? 'https://github.com/example/project/pull/42' : 'https://github.com/example/project/issues/25';
    return reply({ items: [{ id: calls.length, title: 'Needs attention', updated_at: changed, body: 'Please review.', html_url }] });
  });
  expect(calls).toEqual(['search_pull_requests', 'search_issues']);
  expect(result).toMatchObject([
    { id: 'pr:1', urls: ['https://github.com/example/project/pull/42'] },
    { id: 'issue:2', urls: ['https://github.com/example/project/issues/25'] },
  ]);
  const [card] = digestCards(JSON.stringify({ cards: [{
    sourceIds: [result[0].id, result[1].id, result[0].id], projectId: null, group: 'attention',
    title: 'Needs attention', summary: 'Review the open work', reason: 'Related work',
    action: { kind: 'review', text: 'Review both items', dueDate: null },
  }] }), { id: 'github', connection: 'a'.repeat(64) }, result, new Set());
  expect(card.urls).toEqual(['https://github.com/example/project/pull/42', 'https://github.com/example/project/issues/25']);
  await expect(pull(window, async tool => reply({ total_count: 0, incomplete_results: false,
    ...(tool === 'search_pull_requests' ? { search_type: 'lexical' } : { items: [] }) }))).resolves.toEqual([]);
  await expect(pull(window, async () => reply({ total_count: 1, incomplete_results: false })))
    .rejects.toThrow('activity_invalid_page');
  await expect(pull(window, async () => reply({ items: [], total_count: 0, incomplete_results: true })))
    .rejects.toThrow('activity_incomplete_results');
  const fullPage = Array.from({ length: 20 }, (_, id) => ({ id, updated_at: changed, title: 'Needs attention' }));
  const lastPages = await pull(window, async (_tool, args) => {
    expect(args.page).toBe(1);
    return reply({ total_count: 20, incomplete_results: false, items: fullPage });
  });
  expect(lastPages).toHaveLength(40);
});

it('collects new Slack direct messages without searching unrelated workspace content', async () => {
  const pull = activityPoller(provider('slack', { slack_search_public_and_private: [
    'filters', 'channel_types', 'content_types', 'after', 'before', 'limit', 'cursor', 'include_context', 'sort', 'sort_dir',
  ] }))!;
  const ts = `${Date.parse(changed) / 1000}.001001`;
  const result = await pull(window, async (tool, args) => {
    expect(tool).toBe('slack_search_public_and_private');
    expect(args).toMatchObject({ filters: 'to:me', channel_types: 'im', content_types: 'messages', limit: 20,
      include_context: false, sort: 'timestamp', sort_dir: 'desc' });
    return reply({ ok: true, results: { messages: [
      { message_ts: ts, channel_id: 'D123', channel_name: 'Launch', author_user_id: 'U123', content: 'Please confirm.' },
      { message_ts: ts, channel_id: 'C123', author_user_id: 'U123', content: 'From a group.' },
      { ts, channel: { id: 'D456', last_read: ts }, text: 'Already read.' },
      { ts, channel: { id: 'D789', unread_count: 0 }, text: 'No unread messages.' },
      { ts, channel: { id: 'D124', last_read: '1.000001' }, text: 'Confirmed unread.' },
    ] } });
  });
  expect(result).toMatchObject([
    { id: `D123:${ts}`, preview: 'Please confirm.', at: Date.parse(changed) + 1 },
    { id: `D124:${ts}`, preview: 'Confirmed unread.', unread: true },
  ]);
  const { batches } = planActivityBatches('en', [], 'slack', result, 24_000);
  expect(batches[0].items.map(message => message.threadId)).toEqual([`D124:${ts}`, `D123:${ts}`]);
});

it('accepts the observed Slack empty page without hiding unreadable results or upstream errors', async () => {
  const pull = activityPoller(provider('slack', { slack_search_public_and_private: [
    'filters', 'channel_types', 'content_types', 'after', 'before', 'limit', 'cursor',
  ] }))!;
  const page = { results: '# Search Results for: \n\nNo results found.\n', pagination_info: '# Pagination Info\n' };
  let calls = 0;
  await expect(pull(window, async () => { calls++; return reply(page); })).resolves.toEqual([]);
  expect(calls).toBe(1);
  await expect(pull(window, async () => reply({ ...page, results: `${page.results}More data\n` })))
    .rejects.toThrow('activity_invalid_payload');
  await expect(pull(window, async () => reply({ ...page, next_cursor: 'unexpected' })))
    .rejects.toThrow('activity_invalid_payload');
  await expect(pull(window, async () => reply({ ...page, ok: false }))).rejects.toThrow('activity_read_failed');
});

it('collects changes to authorized shared Drive files through the existing read-only action', async () => {
  const pull = activityPoller(provider('gdrive', { GOOGLEDRIVE_FIND_FILE: ['q', 'fields', 'page_size', 'page_token'] }))!;
  const calls: unknown[] = [];
  const result = await pull(window, async (tool, args) => {
    calls.push(args);
    expect(tool).toBe('GOOGLEDRIVE_FIND_FILE');
    expect(args.q).toContain('sharedWithMe');
    expect(args.q).toContain("modifiedTime < '2026-11-28T08:00:00.000Z'");
    expect(args.fields).toContain('incompleteSearch');
    return reply({ successful: true, data: { ...(args.page_token ? {} : { nextPageToken: 'next' }), files: [
      { id: 'file_launch', name: 'Launch checklist', modifiedTime: changed },
      { id: 'file_old', name: 'Stale', modifiedTime: '2026-11-25T07:00:00Z' },
    ] } });
  });
  expect(calls[1]).toMatchObject({ page_token: 'next' });
  expect(result).toMatchObject([{ id: 'file_launch', subject: 'Launch checklist' }]);
  await expect(pull(window, async () => reply({ successful: true, data: { incompleteSearch: true, files: [] } })))
    .rejects.toThrow('activity_incomplete_results');
});

it('surfaces new Stripe disputes through the exact read operation exposed by the official MCP', async () => {
  const instance = provider('stripe', { stripe_api_read: ['stripe_api_operation_id', 'parameters'] });
  delete instance.tools_cache[0].annotations;
  const pull = activityPoller(instance)!;
  const result = await pull(window, async (tool, args) => {
    expect(tool).toBe('stripe_api_read');
    expect(args).toMatchObject({ stripe_api_operation_id: 'GetDisputes', parameters: { limit: 20 } });
    return reply({ data: [{ id: 'dp_needs', created: Date.parse(changed) / 1000, status: 'needs_response', reason: 'fraudulent' },
      { id: 'dp_done', created: Date.parse(changed) / 1000, status: 'won' }], has_more: false });
  });
  expect(result).toMatchObject([{ id: 'dp_needs' }]);
});

it('follows a short Stripe list page when Stripe explicitly reports more disputes', async () => {
  const pull = activityPoller(provider('stripe', { stripe_api_read: ['stripe_api_operation_id', 'parameters'] }))!;
  const pages: unknown[] = [];
  const result = await pull(window, async (_tool, args) => {
    const cursor = (args.parameters as Record<string, unknown>).starting_after;
    pages.push(cursor);
    const dispute = { created: Date.parse(changed) / 1000, status: 'needs_response' };
    return reply({ data: { object: 'list', has_more: !cursor, data: [{ ...dispute, id: cursor ? 'dp_next' : 'dp_first' }] } });
  });
  expect(pages).toEqual([undefined, 'dp_first']);
  expect(result.map(row => row.id)).toEqual(['dp_first', 'dp_next']);
  await expect(pull(window, async () => reply({ object: 'list', has_more: false, data: [] }))).resolves.toEqual([]);
  await expect(pull(window, async () => reply({ object: 'list', has_more: true, data: [] })))
    .rejects.toThrow('activity_invalid_page');
});

it('rejects a stalled continuation and recovers the whole window after the provider resumes', async () => {
  const pull = activityPoller(provider('stripe', { stripe_api_read: ['stripe_api_operation_id', 'parameters'] }))!;
  const dispute = { id: 'dp_first', created: Date.parse(changed) / 1000, status: 'needs_response' };
  const requests: unknown[] = [];
  let stalled = true;
  const read = async (_tool: string, args: Record<string, unknown>) => {
    const cursor = (args.parameters as Record<string, unknown>).starting_after;
    requests.push(cursor);
    if (!cursor || stalled) return reply({ object: 'list', has_more: true, data: [dispute] });
    return reply({ object: 'list', has_more: false, data: [{ ...dispute, id: 'dp_second' }] });
  };
  await expect(pull(window, read)).rejects.toThrow('activity_repeated_page');
  stalled = false;
  expect((await pull(window, read)).map(row => row.id)).toEqual(['dp_first', 'dp_second']);
  expect(requests).toEqual([undefined, 'dp_first', undefined, 'dp_first']);
});

it('reads only Teams chat previews newer than an authoritative read position', async () => {
  const tool = 'MICROSOFT_TEAMS_CHATS_GET_ALL_CHATS';
  const profile = 'MICROSOFT_TEAMS_GET_MY_PROFILE';
  const pull = activityPoller(provider('microsoft-teams', { [tool]: ['user_id', 'select', 'top', 'expand'], [profile]: [] }))!;
  const result = await pull(window, async (action, args) => {
    if (action === profile) return reply({ data: { id: 'my_real_id' } });
    expect(action).toBe(tool);
    expect(args).toMatchObject({ user_id: 'me', top: 20 });
    expect(args).not.toHaveProperty('select');
    const lastMessagePreview = { id: 'one', createdDateTime: changed, body: { content: 'Please verify.' },
      from: { user: { id: 'colleague', displayName: 'Sender' } } };
    const viewpoint = { lastMessageReadDateTime: '2026-11-27T06:00:00Z' };
    return reply({ data: { value: [
      { id: 'chat_new', topic: 'Launch', lastMessagePreview, viewpoint },
      { id: 'chat_outgoing', lastMessagePreview: { ...lastMessagePreview, from: { user: { id: 'my_real_id' } } }, viewpoint },
      { id: 'chat_read', lastMessagePreview, viewpoint: { lastMessageReadDateTime: changed } },
      { id: 'chat_unknown', lastMessagePreview },
      { id: 'chat_self', is_self_chat: true, lastMessagePreview, viewpoint },
    ] } });
  });
  expect(result).toMatchObject([{ id: 'chat_new:one', subject: 'Launch', preview: 'Please verify.' }]);
});

it('reads a bounded page of Teams messages when the chat list cannot expand previews', async () => {
  const chats = 'MICROSOFT_TEAMS_CHATS_GET_ALL_CHATS';
  const profile = 'MICROSOFT_TEAMS_GET_MY_PROFILE';
  const messages = 'MICROSOFT_TEAMS_LIST_USER_CHAT_MESSAGES';
  const pull = activityPoller(provider('microsoft-teams', { [chats]: ['user_id', 'top'], [profile]: [],
    [messages]: ['user_id', 'chat_id', 'top'] }))!;
  const calls: string[] = [];
  const result = await pull(window, async (tool, args) => {
    calls.push(tool);
    if (tool === chats) return reply({ value: [{ id: 'direct_chat', chatType: 'oneOnOne',
      viewpoint: { lastMessageReadDateTime: '2026-11-27T06:00:00Z' } }] });
    if (tool === profile) return reply({ id: 'my_real_id' });
    expect(tool).toBe(messages);
    expect(args).toEqual({ user_id: 'my_real_id', chat_id: 'direct_chat', top: 20 });
    return reply({ value: [{ id: 'incoming', createdDateTime: changed, from: { user: { id: 'colleague' } }, body: { content: 'Please review.' } }] });
  });
  expect(result).toMatchObject([{ id: 'direct_chat:incoming', threadId: 'direct_chat' }]);
  expect(calls).toEqual([chats, profile, messages]);
});

it('finds unread incoming Teams messages behind an outgoing preview without including read messages', async () => {
  const chats = 'MICROSOFT_TEAMS_CHATS_GET_ALL_CHATS';
  const profile = 'MICROSOFT_TEAMS_GET_MY_PROFILE';
  const messages = 'MICROSOFT_TEAMS_LIST_USER_CHAT_MESSAGES';
  const pull = activityPoller(provider('microsoft-teams', { [chats]: ['user_id', 'top', 'expand'], [profile]: [],
    [messages]: ['user_id', 'chat_id', 'top'] }))!;
  const lastRead = '2026-11-27T06:00:00Z';
  const outgoing = { id: 'outgoing', createdDateTime: changed, from: { user: { id: 'me' } }, body: { content: 'My message.' } };
  const incoming = { id: 'incoming', createdDateTime: '2026-11-27T06:30:00Z', from: { user: { id: 'colleague' } },
    body: { content: 'Please review.' } };
  const listedChats: unknown[] = [];
  const result = await pull(window, async (tool, args) => {
    if (tool === profile) return reply({ id: 'me' });
    if (tool === chats) return reply({ value: [
      { id: 'with_unread', viewpoint: { lastMessageReadDateTime: lastRead }, lastMessagePreview: outgoing },
      { id: 'read', viewpoint: { lastMessageReadDateTime: changed }, lastMessagePreview: outgoing },
      { id: 'no_read_state', lastMessagePreview: outgoing },
    ] });
    expect(tool).toBe(messages);
    listedChats.push(args.chat_id);
    return reply({ value: [outgoing, incoming, { ...incoming, id: 'already_read', createdDateTime: lastRead }] });
  });
  expect(listedChats).toEqual(['with_unread']);
  expect(result).toMatchObject([{ id: 'with_unread:incoming', preview: 'Please review.' }]);
  expect(result).toHaveLength(1);
});

it('follows Teams message tokens after a usable preview and filters against the read position', async () => {
  const chats = 'MICROSOFT_TEAMS_CHATS_GET_ALL_CHATS';
  const profile = 'MICROSOFT_TEAMS_GET_MY_PROFILE';
  const messages = 'MICROSOFT_TEAMS_LIST_USER_CHAT_MESSAGES';
  const pull = activityPoller(provider('microsoft-teams', { [chats]: ['user_id', 'top', 'expand'], [profile]: [],
    [messages]: ['user_id', 'chat_id', 'top', 'page_token', 'orderby'] }))!;
  const incoming = { id: 'new', createdDateTime: changed, from: { user: { id: 'colleague' } }, body: { content: 'Please review.' } };
  const result = await pull(window, async (tool, args) => {
    if (tool === profile) return reply({ id: 'me' });
    if (tool === chats) return reply({ value: [{ id: 'direct', lastMessagePreview: incoming,
      viewpoint: { lastMessageReadDateTime: '2026-11-27T06:00:00Z' } }] });
    expect(tool).toBe(messages);
    expect(args.orderby).toBe('createdDateTime desc');
    return args.page_token === 'more'
      ? reply({ value: [{ ...incoming, id: 'earlier', createdDateTime: '2026-11-27T06:30:00Z' },
        { ...incoming, id: 'read', createdDateTime: '2026-11-27T06:00:00Z' }] })
      : reply({ value: [incoming], next_page_token: 'more' });
  });
  expect(result.map(message => message.id)).toEqual(['direct:new', 'direct:earlier']);
});

it.each(['offset', 'cursor'] as const)('continues Zendesk %s comment pagination past internal notes', async mode => {
  const who = 'ZENDESK_GET_ABOUT_ME';
  const search = 'ZENDESK_SEARCH_ZENDESK';
  const comments = 'ZENDESK_GET_TICKET_COMMENTS';
  const pull = activityPoller(provider('zendesk', { [who]: [], [search]: ['query', 'page', 'per_page'],
    [comments]: ['ticket_id', 'page', 'per_page', 'sort_order',
      ...(mode === 'cursor' ? ['page_size', 'page_after', 'sort'] : [])] }))!;
  const result = await pull(window, async (tool, args) => {
    if (tool === who) return reply({ user: { id: 7 } });
    if (tool === search) return reply({ results: [{ id: 1, assignee_id: 7, requester_id: 8, status: 'open', updated_at: changed }] });
    expect(tool).toBe(comments);
    expect(args).toMatchObject(mode === 'cursor' ? { page_size: 20, sort: '-created_at' } : { per_page: 20, sort_order: 'desc' });
    if (mode === 'cursor' ? args.page_after === 'more' : args.page === 2) {
      return reply({ comments: [{ id: 1, author_id: 8, public: true, created_at: changed }] });
    }
    const continuation = mode === 'cursor' ? { meta: { has_more: true, after_cursor: 'more' } }
      : { next_page: 'https://help.zendesk.com/api/v2/tickets/1/comments.json?page=2' };
    return reply({ comments: [{ id: 2, public: false, created_at: changed }], ...continuation });
  });
  expect(result.map(message => message.id)).toEqual(['1:1']);
});

it('collects personal unread GitHub issue and pull request notifications from an authorized tool', async () => {
  const instance = provider('github', { list_notifications: ['since', 'before', 'page', 'perPage'] });
  const pull = activityPoller(instance)!;
  const notifications = { unread: true, updated_at: changed, repository: { full_name: 'org/project' }, reason: 'review_requested' };
  const result = await pull(window, async (tool, args) => {
    expect(tool).toBe('list_notifications');
    expect(args).toMatchObject({ page: 1, perPage: 20 });
    return reply([
      { ...notifications, id: 'thread1', subject: { type: 'PullRequest', title: 'Review updates',
        url: 'https://api.github.com/repos/org/project/pulls/42' } },
      { ...notifications, id: 'thread2', unread: false, subject: { type: 'Issue', title: 'Already read' } },
      { ...notifications, id: 'thread3', subject: { type: 'Release', title: 'Unrelated release' } },
    ]);
  });
  expect(result).toEqual([{ id: 'thread1', threadId: 'thread1', subject: 'Review updates', sender: 'org/project',
    preview: 'review_requested', at: Date.parse(changed), urls: ['https://github.com/org/project/pull/42'] }]);
  expect(activityPoller({ ...instance, enabled_subtools: [] })).toBeNull();
});

it('keeps fetched GitHub notifications at the page limit and surfaces real read failures', async () => {
  const pull = activityPoller(provider('github', { list_notifications: ['since', 'before', 'page', 'perPage'] }))!;
  const requests: number[] = [];
  const loadPage = async (_tool: string, args: Record<string, unknown>) => {
    const page = Number(args.page);
    requests.push(page);
    return reply(Array.from({ length: 23 }, (_, i) => ({ id: `${page}-${i}`, unread: true, updated_at: changed,
      repository: { full_name: 'org/project' }, reason: 'review_requested', subject: { type: 'PullRequest', title: `Review ${page}-${i}` } })));
  };
  const result = await pull(window, loadPage);
  expect(requests).toEqual([1, 2, 3]);
  expect(result).toHaveLength(60);
  expect(result.at(-1)?.id).toBe('3-19');
  await expect(pull(window, (tool, args) => args.page === 2 ? Promise.resolve({ isError: true }) : loadPage(tool, args)))
    .rejects.toThrow('activity_read_failed');
});

it('reads Shopify exceptions through the authorized shop and follows only its opaque cursor', async () => {
  const pull = activityPoller(provider('shopify-admin', { execute_read: ['action', 'parameters'] }))!;
  let calls = 0;
  const result = await pull(window, async (tool, args) => {
    expect(tool).toBe('execute_read');
    expect(args).toMatchObject({ action: 'orders.list', parameters: { first: 20, query: expect.stringContaining('updated_at') } });
    calls++;
    if (calls === 2) expect(args.parameters).toMatchObject({ after: 'next' });
    return reply({ orders: { pageInfo: { hasNextPage: calls === 1, endCursor: 'next' }, nodes: calls === 1 ? [
      { id: 'gid://shopify/Order/1', name: '#1001', updatedAt: changed, displayFinancialStatus: 'REFUNDED' },
      { id: 'gid://shopify/Order/2', name: '#1002', updatedAt: changed, displayFinancialStatus: 'PAID' },
    ] : [] } });
  });
  expect(calls).toBe(2);
  expect(result.map(row => row.subject)).toEqual(['#1001']);
});

it('requires an inbox filter and resumes Graph pagination without following provider URLs', async () => {
  const tool = 'OUTLOOK_LIST_MESSAGES';
  expect(activityPoller(provider('m365-mail', { [tool]: ['filter', 'select', 'top'] }))).toBeNull();
  const pull = activityPoller(provider('m365-mail', { [tool]: ['filter', 'select', 'top', 'folder_id', 'skip'] }))!;
  let calls = 0;
  const result = await pull(window, async (_tool, args) => {
    expect(args).toMatchObject({ folder_id: 'inbox', filter: expect.stringContaining('isRead eq false') });
    calls++;
    if (calls === 2) expect(args.skip).toBe(37);
    return reply({ data: { value: [{ id: calls, receivedDateTime: changed, isRead: calls === 2 }],
      ...(calls === 1 ? { '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/messages?$skip=37' } : {}) } });
  });
  expect(result.map(row => row.id)).toEqual(['1']);
  await expect(pull(window, async () => reply({ value: [], '@odata.nextLink': 'https://example.org/?$skip=37' })))
    .rejects.toThrow('activity_page_limit');
});

it('keeps Outlook mail when the connection cannot forward the provider continuation safely', async () => {
  const tool = 'OUTLOOK_LIST_MESSAGES';
  for (const [fields, cursor] of [
    [['filter', 'select', 'top', 'folder_id'], '$skip=20'],
    [['filter', 'select', 'top', 'folder_id', 'skip'], '$skiptoken=opaque'],
  ] as const) {
    const pull = activityPoller(provider('m365-mail', { [tool]: [...fields] }))!;
    let calls = 0;
    const result = await pull(window, async () => {
      calls++;
      return reply({ value: [{ id: 'retained', receivedDateTime: changed, isRead: false }],
        '@odata.nextLink': `https://graph.microsoft.com/v1.0/me/messages?${cursor}` });
    });
    expect(calls).toBe(1);
    expect(result.map(item => item.id)).toEqual(['retained']);
  }
});

it.each([
  { tool: 'GOOGLECALENDAR_EVENTS_LIST', fields: ['calendar_id', 'updated_min', 'page_token', 'max_results', 'show_deleted'],
    list: 'items', cursor: 'page_token', date: 'updated_min', calendar: 'calendar_id' },
  { tool: 'list_events', fields: ['calendarId', 'updatedMin', 'pageToken', 'maxResults'],
    list: 'events', cursor: 'pageToken', date: 'updatedMin', calendar: 'calendarId' },
])('keeps dated Google Calendar changes and skips undated cancellations through $tool', async ({ tool, fields, list, cursor, date, calendar }) => {
  const pull = activityPoller(provider('gcal', { [tool]: fields }))!;
  const tokens: unknown[] = [];
  const items = await pull(window, async (name, args) => {
    expect(name).toBe(tool);
    expect(args).toMatchObject({ [calendar]: 'primary', [date]: new Date(window.from - 1000).toISOString() });
    if (list === 'items') expect(args.show_deleted).toBe(true);
    tokens.push(args[cursor]);
    return args[cursor] ? reply({ [list]: [{ id: 'moved', updated: changed, status: 'confirmed',
      description: 'Starts at 16:00', location: 'Starts at 16:00' }] })
      : reply({ [list]: [{ id: 'cancelled', updated: changed, status: 'cancelled', description: 'Old preparation instructions' },
        { id: 'deleted-without-timestamp', status: 'cancelled' }], nextPageToken: 'calendar-page' });
  });
  expect(tokens).toEqual([undefined, 'calendar-page']);
  expect(items).toMatchObject([{ id: 'cancelled', preview: 'Cancelled', at: Date.parse(changed) },
    { id: 'moved', preview: 'Starts at 16:00' }]);
  await expect(pull(window, async () => reply({ [list]: [{ id: 'undated-active-event', status: 'confirmed' }] })))
    .rejects.toThrow('activity_invalid_timestamp');
});

it('reads Outlook calendar changes by modification time and replaces the stale body of a cancelled event', async () => {
  const tool = 'OUTLOOK_LIST_EVENTS';
  const pull = activityPoller(provider('m365-calendar', { [tool]: ['filter', 'select', 'top'] }))!;
  const items = await pull(window, async (name, args) => {
    expect(name).toBe(tool);
    expect(args.filter).toBe(`lastModifiedDateTime ge ${new Date(window.from).toISOString()} and lastModifiedDateTime lt ${new Date(window.until).toISOString()}`);
    expect(args.select).toContain('isCancelled');
    return reply({ value: [{ id: 'cancelled-event', subject: 'Spring review', isCancelled: true, lastModifiedDateTime: changed,
      bodyPreview: 'Please prepare a presentation' }] });
  });
  expect(items).toMatchObject([{ id: 'cancelled-event', subject: 'Spring review', at: Date.parse(changed),
    preview: expect.stringMatching(/^Cancelled\b/) }]);
  expect(items[0].preview).not.toContain('prepare a presentation');
});

it('collects open work assigned to the user and keeps provider update times', async () => {
  const jira = activityPoller(provider('atlassian', { getAccessibleAtlassianResources: [],
    searchJiraIssuesUsingJql: ['cloudId', 'jql', 'fields', 'maxResults', 'nextPageToken'] }))!;
  await expect(jira(window, async (tool, args) => {
    if (tool === 'getAccessibleAtlassianResources') return reply([{ id: 'tenant' }]);
    expect(args).toMatchObject({ cloudId: 'tenant', jql: expect.stringContaining('assignee = currentUser()') });
    expect(args.jql).toContain('statusCategory != Done');
    return reply({ issues: [{ key: 'OR-1', fields: { summary: 'Open task', updated: changed } }], isLast: true });
  })).resolves.toMatchObject([{ id: 'tenant:OR-1', at: Date.parse(changed) }]);
  const linear = activityPoller(provider('linear', { list_issues: ['assignee', 'updatedAt', 'includeArchived', 'limit', 'cursor'] }))!;
  await expect(linear(window, async (_tool, args) => {
    expect(args).toMatchObject({ assignee: 'me', updatedAt: new Date(window.from).toISOString(), includeArchived: false });
    return reply({ issues: [
      { id: 'ticket1', updatedAt: changed },
      { id: 'ticket2', updatedAt: changed, completedAt: changed },
      { id: 'ticket3', updatedAt: changed, canceledAt: changed },
    ], hasNextPage: false });
  })).resolves.toMatchObject([{ id: 'ticket1', at: Date.parse(changed) }]);
});

it('validates a freshly retrieved Gmail message against the card and rejects a missing or different source', async () => {
  const { verifyGmailActivitySource } = await import('../../../src/main/features/connector_activity/gmail');
  const mail = vi.fn(async (_args: Record<string, unknown>) => reply({ data: { response_data: { id: 'message-11', threadId: 'source-thread' } } }));
  await expect(verifyGmailActivitySource('source-thread', ['message-11'], mail)).resolves.toBeUndefined();
  expect(mail.mock.calls).toEqual([[{ message_id: 'message-11', format: 'metadata' }]]);
  await expect(verifyGmailActivitySource('other-thread', ['message-11'], mail)).rejects.toThrow('activity_mail_read_failed');
  await expect(verifyGmailActivitySource('source-thread', ['message-11'],
    async () => reply({ data: { response_data: {} } }))).rejects.toThrow('activity_mail_read_failed');
});

it('checks linked Lark messages under the current grant and rejects a partial set', async () => {
  const { verifyLarkActivitySource } = await import('../../../src/main/features/connector_activity/pollers');
  const read = vi.fn(async (_tool: string, _args: object) => reply({
    ok: true, data: { messages: [{ message_id: 'om_first' }, { message_id: 'om_second', deleted: true }] },
  }));
  await expect(verifyLarkActivitySource(['om_first'], read)).resolves.toBeUndefined();
  expect(read).toHaveBeenCalledWith('execute_read', {
    action: 'im.+messages-mget', parameters: { as: 'user', message_ids: 'om_first', no_reactions: true },
  });
  await expect(verifyLarkActivitySource(['om_first', 'om_second'], read)).rejects.toThrow('activity_read_failed');
});

it('keeps a revoked in-flight check from settling when the same grant is reselected at the same clock tick', () => {
  const clock = at(24, 9);
  const source = { id: 'gmail', connection: 'gmail-grant' };
  const other = { id: 'slack', connection: 'slack-grant' };
  const selected = updateActivitySettings({ ...emptyActivityState(), enabled: true, device: owner }, owner, { sources: [source, other] }, clock);
  const { state, run } = beginActivityRun(selected, owner.id, clock, 'before-edit', clock);
  expect(run).not.toBeNull();
  const disabled = updateActivitySettings(state, owner, { sources: [other] }, clock);
  const reselected = updateActivitySettings(disabled, owner, { sources: [source, other] }, clock);
  const finished = finishActivityRun(reselected, owner.id, 'before-edit', clock + 1, [
    { ...source, count: 1, complete: true, coveredUntil: clock },
    { ...other, count: 1, complete: true, coveredUntil: clock },
  ]);
  expect(finished.sources.find(entry => entry.id === 'gmail')?.coveredUntil).toBeNull();
  expect(finished.sources.find(entry => entry.id === 'slack')?.coveredUntil).toBe(clock);
});
