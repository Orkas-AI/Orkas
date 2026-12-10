import type { ActivityItem } from './state';

export type ActivityReadPage = {
  items: ActivityItem[]; next: string | null; unverified?: true; splitWindow?: true;
  deltaCursor?: string; resetDeltaCursor?: true;
};
export type ActivityPageReader = (cursor: string | null, index: number) => Promise<ActivityReadPage>;

export const ACTIVITY_PAGE_LIMIT = 3;
export const ACTIVITY_SCAN_STREAM_LIMIT = 1024;

export interface ActivityPager {
  readonly deltaCursor?: string;
  readonly initial?: boolean;
  collect(stream: string, page: ActivityPageReader, pageLimit?: number): Promise<ActivityItem[]>;
  isDone(stream: string): boolean;
  markUnverified(): void;
}

/** Direct adapter calls can still read a bounded sample without opening a scan. */
export const boundedActivityPager: ActivityPager = {
  async collect(_stream, page, pageLimit = ACTIVITY_PAGE_LIMIT) {
    const items = new Map<string, ActivityItem>();
    const tokens = new Set<string>();
    let cursor: string | null = null;
    for (let index = 0; index < Math.min(pageLimit, ACTIVITY_PAGE_LIMIT); index++) {
      const result = await page(cursor, index);
      for (const item of result.items) items.set(item.id, item);
      cursor = result.next;
      if (!cursor) break;
      if (tokens.has(cursor)) throw new Error('activity_repeated_page');
      tokens.add(cursor);
    }
    return [...items.values()];
  },
  isDone() { return true; },
  markUnverified() {},
};
