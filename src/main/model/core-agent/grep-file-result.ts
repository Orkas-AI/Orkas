export interface GrepHit {
  path: string;
  line: number;
  column: number;
  snippet: string;
  before: Array<{ line: number; text: string }>;
  after: Array<{ line: number; text: string }>;
}

const PREVIEW_MAX_CHARS = 4_000;

/** Build the preview around a match in the original UTF-16 line. */
export function formatGrepSnippet(line: string, matchStart?: number, matchLength = 0): string {
  line = line.replace(/\r?\n$|\r$/, '');
  if (matchStart === undefined) return line.slice(0, 160);
  const matchEnd = Math.min(line.length, matchStart + matchLength);
  let start = Math.max(0, matchStart - 40);
  let end = Math.min(line.length, matchEnd + 40);
  const markers = Number(start > 0) + Number(end < line.length);
  if (end - start + markers > PREVIEW_MAX_CHARS) {
    const contentBudget = PREVIEW_MAX_CHARS - 2;
    start = Math.max(start, Math.min(matchStart, matchEnd - contentBudget));
    end = Math.min(end, start + contentBudget);
  }
  // Avoid cutting either half of a surrogate pair in the surrounding text.
  if (isLowSurrogate(line.charCodeAt(start))) start++;
  if (isLowSurrogate(line.charCodeAt(end))) end--;
  return (start > 0 ? '…' : '') + line.slice(start, end).replace(/\s+/g, ' ').trim() + (end < line.length ? '…' : '');
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xDC00 && code <= 0xDFFF;
}

/** Emit the path once per contiguous file group. Preserve hit/context order,
 * including overlapping context; JSON escaping keeps unusual paths unambiguous. */
export function formatGrepFileResults(hits: readonly GrepHit[]): string {
  const lines: string[] = [];
  let previousPath: string | undefined;
  for (const hit of hits) {
    if (hit.path !== previousPath) {
      lines.push(`file: ${JSON.stringify(hit.path)}`);
      previousPath = hit.path;
    }
    for (const entry of hit.before) lines.push(`  -${entry.line}-  ${entry.text}`);
    lines.push(`  :${hit.line}:${hit.column}  ${hit.snippet}`);
    for (const entry of hit.after) lines.push(`  +${entry.line}+  ${entry.text}`);
  }
  return lines.join('\n');
}
