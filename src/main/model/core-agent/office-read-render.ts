/**
 * Compact model-facing rendering of `office_read` get/query results.
 *
 * The JSON node tree from OfficeCLI repeats `path`, `type`, `children` and
 * punctuation on every node. A direct model call sees the same facts as one
 * line per node: full editable path, type, text and every property. XLSX rows
 * of leaf cells collapse to `A1=value` pairs like the text view. Programmatic
 * callers keep the original JSON (see `office_read`).
 */

type OfficeNode = Record<string, unknown>;

const NODE_KEYS = new Set(['path', 'type', 'text', 'preview', 'childCount', 'children', 'format']);
const XLSX_CELL_TAIL = /^\/[^/]+\/([A-Za-z]{1,3}[1-9]\d*)$/;

function scalar(value: unknown): string {
  if (typeof value === 'string') {
    // Quote only when the bare value could be misread inside a line.
    return value === '' || /[\s|"=,{}]/.test(value) || value !== value.trim() ? JSON.stringify(value) : value;
  }
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return String(value);
  return JSON.stringify(value);
}

function cellValue(value: string): string {
  // Match the text view (`A1=value`) and quote only ambiguous cell text.
  return value === '' || /[\n\r|]/.test(value) || value !== value.trim() ? JSON.stringify(value) : value;
}

function properties(node: OfficeNode): string[] {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(node)) {
    if (NODE_KEYS.has(key) || value === undefined) continue;
    parts.push(`${key}=${scalar(value)}`);
  }
  const format = node.format;
  if (format && typeof format === 'object' && !Array.isArray(format)) {
    for (const [key, value] of Object.entries(format as Record<string, unknown>)) {
      if (value !== undefined) parts.push(`${key}=${scalar(value)}`);
    }
  } else if (format !== undefined) {
    parts.push(`format=${scalar(format)}`);
  }
  return parts;
}

function childrenOf(node: OfficeNode): OfficeNode[] | undefined {
  return Array.isArray(node.children)
    ? node.children.filter((child): child is OfficeNode => !!child && typeof child === 'object')
    : undefined;
}

/** A cell with no descendants can be shown as `A1=value` without losing facts. */
function leafCellTail(node: OfficeNode): string | null {
  if (node.type !== 'cell' || typeof node.path !== 'string') return null;
  const tail = XLSX_CELL_TAIL.exec(node.path)?.[1];
  if (!tail) return null;
  const children = childrenOf(node);
  if (children && children.length) return null;
  if (typeof node.childCount === 'number' && node.childCount > 0) return null;
  return tail;
}

function renderCell(node: OfficeNode, tail: string): string {
  const text = typeof node.text === 'string' ? node.text : '';
  const extra = properties(node);
  if (typeof node.preview === 'string' && node.preview !== text && node.preview !== tail) {
    extra.unshift(`preview=${scalar(node.preview)}`);
  }
  return `${tail}=${cellValue(text)}${extra.length ? ` {${extra.join(', ')}}` : ''}`;
}

function omittedNote(node: OfficeNode, shown: number): string {
  const count = typeof node.childCount === 'number' ? node.childCount : undefined;
  return count !== undefined && count > shown ? ` (${count - shown} children not shown)` : '';
}

function renderNode(node: OfficeNode, indent: string, lines: string[]): void {
  const children = childrenOf(node) ?? [];
  const tail = leafCellTail(node);
  if (tail) {
    lines.push(indent + renderCell(node, tail));
    return;
  }
  const nodePath = typeof node.path === 'string' ? node.path : '';
  const head: string[] = nodePath ? [nodePath] : [];
  if (typeof node.type === 'string') head.push(node.type);
  if (typeof node.text === 'string') head.push(JSON.stringify(node.text));
  // A preview that only repeats the text or the last path segment adds nothing.
  if (typeof node.preview === 'string' && node.preview !== node.text
    && node.preview !== nodePath.slice(nodePath.lastIndexOf('/') + 1)) {
    head.push(`preview=${JSON.stringify(node.preview)}`);
  }
  head.push(...properties(node));
  // A row whose children are all leaf cells reads like the text view.
  const cellTails = children.map(leafCellTail);
  if (children.length && cellTails.every(Boolean)) {
    const cells = children.map((child, i) => renderCell(child, cellTails[i]!));
    lines.push(`${indent}${head.join(' ')}${omittedNote(node, children.length)}: ${cells.join(' | ')}`);
    return;
  }
  lines.push(indent + head.join(' ') + omittedNote(node, children.length));
  for (const child of children) renderNode(child, indent + '  ', lines);
}

function renderData(data: unknown, lines: string[]): void {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    lines.push(typeof data === 'string' ? data : JSON.stringify(data));
    return;
  }
  const record = data as Record<string, unknown>;
  const results = Array.isArray(record.results) ? record.results : undefined;
  if (!results) {
    renderNode(record, '', lines);
    return;
  }
  const others = Object.entries(record).filter(([key, value]) => key !== 'results' && key !== 'matches' && value !== undefined);
  if ((typeof record.matches === 'number' && record.matches !== results.length) || results.length !== 1) {
    lines.push(`matches=${typeof record.matches === 'number' ? record.matches : results.length}`);
  }
  for (const [key, value] of others) lines.push(`${key}=${scalar(value)}`);
  for (const node of results) {
    if (node && typeof node === 'object') renderNode(node as OfficeNode, '', lines);
    else lines.push(JSON.stringify(node));
  }
}

/** Render the `office_read` get/query payload `{status, results:[{target, ok, data|error}]}`. */
export function renderOfficeReadPayload(payload: { status: string; results: Array<Record<string, unknown>> }): string {
  const lines: string[] = [];
  if (payload.status !== 'complete') lines.push(`status: ${payload.status}`);
  const multiple = payload.results.length > 1;
  for (const result of payload.results) {
    const target = String(result.target ?? '');
    if (result.ok !== true) {
      lines.push(`[${target}] error: ${typeof result.error === 'string' ? result.error : JSON.stringify(result.error)}`);
      continue;
    }
    if (multiple) lines.push(`[${target}]`);
    renderData(result.data, lines);
  }
  return lines.join('\n');
}
