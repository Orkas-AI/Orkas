import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { userWebAssistHistoryFile } from '../../../src/main/paths';

// 2026-11-28 (browser review item 12; the requester delegated the design):
// local task-browser history for address suggestions and Settings. The
// oracle is what the user would expect a browser to remember and forget.
async function load() {
  vi.resetModules();
  return import('../../../src/main/features/web_assist_history');
}
const DAY = 24 * 60 * 60 * 1000;

describe('task browser history', () => {
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it('expires cached visits without another navigation and persists the pruned list on cold and warm reads', async () => {
    vi.useFakeTimers();
    const start = Date.now();
    const uid = 'expiry-without-navigation';
    const file = userWebAssistHistoryFile(uid);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const entry = (url: string, days: number) => ({ url, title: 'Example', at: start - days * DAY });
    const keep = entry('https://keep.example/', 1);
    const almost = entry('https://almost.example/', 89);
    fs.writeFileSync(file, JSON.stringify({ version: 1, entries: [entry('https://expired.example/', 91), almost, keep] }));
    const history = await load();
    expect(history.listWebAssistHistory(uid).total).toBe(2);
    await vi.advanceTimersByTimeAsync(1100);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).entries).toEqual([almost, keep]);
    vi.setSystemTime(start + 2 * DAY);
    expect(history.suggestWebAssistHistory(uid, 'almost')).toEqual([]);
    expect(history.listWebAssistHistory(uid).total).toBe(1);
    await vi.advanceTimersByTimeAsync(1100);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).entries).toEqual([keep]);
  });

  it('preserves unreadable history during navigation and retries after the file recovers', async () => {
    vi.useFakeTimers();
    const history = await load();
    const uid = 'history-read-recovery';
    const file = userWebAssistHistoryFile(uid);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const damaged = '{"version":1,"entries":[';
    fs.writeFileSync(file, damaged);
    history.recordWebAssistVisit(uid, 'https://during.example/', 'During');
    history.titleWebAssistVisit(uid, 'https://during.example/', 'During');
    await vi.advanceTimersByTimeAsync(1100);
    expect(fs.readFileSync(file, 'utf8')).toBe(damaged);
    expect(history.suggestWebAssistHistory(uid, 'during')).toEqual([]);
    expect(() => history.listWebAssistHistory(uid)).toThrow('Browser history unavailable');
    expect(() => history.deleteWebAssistHistory(uid, ['missing'])).toThrow('Browser history unavailable');

    const saved = { url: 'https://original.example/', title: 'Original', at: Date.now() - 5000 };
    fs.writeFileSync(file, JSON.stringify({ version: 1, entries: [saved] }));
    history.recordWebAssistVisit(uid, 'https://after.example/', 'After');
    await vi.advanceTimersByTimeAsync(1100);
    expect((await load()).listWebAssistHistory(uid).entries.map(entry => entry.title)).toEqual(['After', 'Original']);
  });

  it('leaves an unsupported history format intact until the user explicitly clears it', async () => {
    vi.useFakeTimers();
    const history = await load();
    const uid = 'history-newer-format';
    const file = userWebAssistHistoryFile(uid);
    const future = JSON.stringify({ version: 2, entries: [], extra: ['kept'] });
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, future);
    history.recordWebAssistVisit(uid, 'https://example.test/', 'Example');
    await vi.advanceTimersByTimeAsync(1100);
    expect(fs.readFileSync(file, 'utf8')).toBe(future);
    expect(() => history.clearWebAssistHistory(uid)).not.toThrow();
    history.recordWebAssistVisit(uid, 'https://after.test/', 'New history');
    expect(history.listWebAssistHistory(uid).total).toBe(1);
    await vi.advanceTimersByTimeAsync(1100);
    expect((await load()).listWebAssistHistory(uid).total).toBe(1);
  });

  it('keeps history available for a retry when explicit deletion cannot reach disk', async () => {
    vi.useFakeTimers();
    const uid = 'retry-history-removal';
    const history = await load();
    history.recordWebAssistVisit(uid, 'https://keep.example/', 'Kept');
    await vi.advanceTimersByTimeAsync(1100);
    const id = history.listWebAssistHistory(uid).entries[0].id;
    const file = userWebAssistHistoryFile(uid);
    fs.renameSync(file, file + '.backup');
    fs.mkdirSync(file);
    try {
      expect(() => history.deleteWebAssistHistory(uid, [id])).toThrow('Browser history deletion failed');
      expect(() => history.clearWebAssistHistory(uid)).toThrow('Browser history removal failed');
      expect(history.listWebAssistHistory(uid).entries[0].id).toBe(id);
    } finally {
      fs.rmdirSync(file);
      fs.renameSync(file + '.backup', file);
    }
    expect(history.deleteWebAssistHistory(uid, [id])).toBe(1);
    expect((await load()).listWebAssistHistory(uid).total).toBe(0);
  });
  it('keeps web pages only, folds a repeat of the newest page, and names a visit when its title arrives', async () => {
    const history = await load();
    vi.spyOn(Date, 'now').mockReturnValue(5000);
    const uid = 'history-record';
    history.recordWebAssistVisit(uid, 'https://shop.example.com/orders', '', 1000);
    history.titleWebAssistVisit(uid, 'https://shop.example.com/orders', '  Orders \n list ');
    history.recordWebAssistVisit(uid, 'https://shop.example.com/orders', 'Orders list', 2000);
    for (const url of ['about:blank', 'file:///etc/passwd', 'https://user:pw@example.com/', 'javascript:alert(1)', 'chrome://settings']) {
      history.recordWebAssistVisit(uid, url, 'x', 3000);
    }
    history.recordWebAssistVisit(uid, 'http://localhost:5173/admin', 'Admin', 4000);
    expect(history.listWebAssistHistory(uid)).toEqual({ total: 2, entries: [
      { id: '4000:http://localhost:5173/admin', url: 'http://localhost:5173/admin', title: 'Admin', at: 4000 },
      { id: '2000:https://shop.example.com/orders', url: 'https://shop.example.com/orders', title: 'Orders list', at: 2000 },
    ] });
  });

  it('suggests distinct pages matching every typed word, newest first', async () => {
    const history = await load();
    vi.spyOn(Date, 'now').mockReturnValue(5100);
    const uid = 'history-suggest';
    history.recordWebAssistVisit(uid, 'https://shop.example.com/orders?page=1', 'Orders', 1000);
    history.recordWebAssistVisit(uid, 'https://docs.example.com/', 'Shipping guide', 2000);
    history.recordWebAssistVisit(uid, 'https://shop.example.com/orders?page=1', 'Orders', 3000);
    history.recordWebAssistVisit(uid, 'https://other.test/', 'Unrelated', 4000);
    expect(history.suggestWebAssistHistory(uid, 'shop ORDERS')).toEqual([{ url: 'https://shop.example.com/orders?page=1', title: 'Orders' }]);
    expect(history.suggestWebAssistHistory(uid, 'example').map(item => item.url)).toEqual(['https://shop.example.com/orders?page=1', 'https://docs.example.com/']);
    expect(history.suggestWebAssistHistory(uid, '   ')).toEqual([]);
    for (let i = 0; i < 12; i += 1) history.recordWebAssistVisit(uid, `https://many.example/${i}`, 'Many', 5000 + i);
    expect(history.suggestWebAssistHistory(uid, 'many')).toHaveLength(8);
  });

  it('deletes chosen entries, clears everything, and keeps what remains across a restart', async () => {
    let history = await load();
    const uid = 'history-delete';
    // Real times: a restart drops anything older than 90 days.
    const base = Date.now() - 60_000;
    history.recordWebAssistVisit(uid, 'https://a.example/', 'A', base);
    history.recordWebAssistVisit(uid, 'https://b.example/', 'B', base + 1000);
    expect(history.deleteWebAssistHistory(uid, [`${base}:https://a.example/`, 'not-an-id', 7])).toBe(1);
    history = await load();
    expect(history.listWebAssistHistory(uid).entries.map(entry => entry.url)).toEqual(['https://b.example/']);
    expect(history.listWebAssistHistory(uid, 'zzz')).toEqual({ entries: [], total: 0 });
    history.clearWebAssistHistory(uid);
    expect(history.listWebAssistHistory(uid).total).toBe(0);
    expect(fs.existsSync(userWebAssistHistoryFile(uid))).toBe(false);
    history = await load();
    expect(history.listWebAssistHistory(uid).total).toBe(0);
  });

  it('forgets visits older than 90 days and keeps the newest 1000', async () => {
    const history = await load();
    const uid = 'history-bounds';
    const now = Date.now();
    history.recordWebAssistVisit(uid, 'https://old.example/', 'Old', now - 91 * DAY);
    for (let i = 0; i < history.MAX_HISTORY_ENTRIES + 5; i += 1) history.recordWebAssistVisit(uid, `https://p.example/${i}`, '', now - 1000 + i);
    const { entries, total } = history.listWebAssistHistory(uid, undefined, 500);
    expect(total).toBe(history.MAX_HISTORY_ENTRIES);
    expect(entries[0].url).toBe(`https://p.example/${history.MAX_HISTORY_ENTRIES + 4}`);
    expect(history.suggestWebAssistHistory(uid, 'old')).toEqual([]);
    expect(history.suggestWebAssistHistory(uid, 'p.example/0')).toEqual([]);
  });

  it('continues a filtered page after a new visit and removal of the last visible visit', async () => {
    const history = await load();
    const uid = 'history-continuation';
    const now = Date.now();
    for (let i = 0; i < 103; i += 1) {
      history.recordWebAssistVisit(uid, `https://example.test/${i}`, i % 2 ? 'Other' : 'Orders', now);
    }
    const first = history.listWebAssistHistory(uid, 'orders', 50);
    expect(first.entries).toHaveLength(50);
    expect(first.total).toBe(52);
    expect(first.entries.at(-1)?.url).toBe('https://example.test/4');
    expect(first.nextCursor).toBeDefined();

    expect(history.deleteWebAssistHistory(uid, [first.entries[49].id])).toBe(1);
    history.recordWebAssistVisit(uid, 'https://example.test/new', 'Orders', now + 1);
    const next = history.listWebAssistHistory(uid, 'orders', 50, first.nextCursor);
    expect(next.entries.map(entry => entry.url)).toEqual(['https://example.test/2', 'https://example.test/0']);
    expect(next.nextCursor).toBeUndefined();
    history.clearWebAssistHistory(uid);
  });
});
