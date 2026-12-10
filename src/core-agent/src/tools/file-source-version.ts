import type { Stats } from "node:fs";

/** Local filesystem identity used by extraction caches and read receipts. */
export function fileSourceVersion(stat: Stats): string {
  return JSON.stringify([stat.size, stat.mtimeMs, stat.ctimeMs, stat.birthtimeMs, stat.dev, stat.ino]);
}
