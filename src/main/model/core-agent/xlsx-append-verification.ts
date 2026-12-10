import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { closeOfficeFile, OfficeCliError, runOfficeCli } from '../../features/office/office_engine';
import { buildXlsxCellProps, serializeOfficeBatch } from './office-batch';
import { auditXlsxChartRanges, xlsxColumnIndex } from './xlsx-chart-ranges';

const MAX_WORKBOOK_BYTES = 64 * 1024 * 1024;
const MAX_INPUT_CELLS = 32;
const MAX_CHECKS = 16;
const MAX_VALUE_CHARS = 4096;
const DEFAULT_TOLERANCE = 0.000001;
const PROBE_TIMEOUT_MS = 30_000;
const NATIVE_READ_BATCH = 16;

export const xlsxAppendProbeSchema = {
  type: 'object',
  additionalProperties: false,
  description: 'verify_append only. Private revision copy; result: passed, failed (delta mismatch) or unverified.',
  properties: {
    artifact_revision: { type: 'string', pattern: '^[a-f0-9]{16}$', description: 'From the latest create, edit, or review receipt.' },
    cells: {
      type: 'array', minItems: 1, maxItems: MAX_INPUT_CELLS,
      description: 'Blank cells on one new row; user-entered inputs only. Source is unchanged.',
      items: {
        type: 'object', additionalProperties: false, required: ['cell', 'value'],
        properties: {
          cell: { type: 'string', description: 'Named worksheet and A1 cell, e.g. /Details/B25.' },
          value: { type: ['string', 'number', 'boolean'], description: 'Literal text (1–4096 chars), number or boolean. Numeric dates use Excel serials.' },
        },
      },
    },
    checks: {
      type: 'array', minItems: 1, maxItems: MAX_CHECKS,
      description: 'Live numeric formula changes. One delta must exceed tolerance.',
      items: {
        type: 'object', additionalProperties: false, required: ['cell', 'expected_delta'],
        properties: {
          cell: { type: 'string', description: 'Named worksheet and A1 formula cell, e.g. /Summary/C9.' },
          expected_delta: { type: 'number', description: 'Expected after minus before.' },
          tolerance: { type: 'number', minimum: 0, description: 'Absolute difference allowed in the cell’s units. Default 0.000001.' },
          chart_source: { type: 'boolean', description: 'Confirm direct worksheet value-range binding for a native category chart.' },
        },
      },
    },
  },
  required: ['artifact_revision', 'cells', 'checks'],
};

type Address = { cell: string; sheet: string; column: number; row: number };
type InputCell = Address & { value: string | number | boolean };
type Check = Address & { expected_delta: number; tolerance: number; chart_source: boolean };
type AppendProbe = { artifact_revision: string; cells: InputCell[]; checks: Check[] };

function address(value: unknown): Address | undefined {
  if (typeof value !== 'string') return;
  const match = /^\/([^/\\:\[\]?*\u0000-\u001f]{1,31})\/([a-z]{1,3})([1-9]\d{0,6})$/i.exec(value);
  if (!match) return;
  const column = xlsxColumnIndex(match[2]);
  const row = Number(match[3]);
  if (column > 16384 || row > 1048576) return;
  return { cell: value, sheet: match[1].toLowerCase(), column, row };
}

function key({ sheet, column, row }: Address): string {
  return JSON.stringify([sheet, column, row]);
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function only(input: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(input).every(name => keys.includes(name));
}

export function parseXlsxAppendProbe(value: unknown): { probe: AppendProbe } | { error: string } {
  const input = object(value);
  if (!input || !only(input, ['artifact_revision', 'cells', 'checks'])) {
    return { error: 'append_probe takes artifact_revision, cells and checks.' };
  }
  const { artifact_revision: revision, cells, checks } = input;
  if (typeof revision !== 'string' || !/^[a-f0-9]{16}$/.test(revision)) {
    return { error: 'Use the artifact_revision from the latest workbook receipt.' };
  }
  if (!Array.isArray(cells) || !cells.length || cells.length > MAX_INPUT_CELLS
      || !Array.isArray(checks) || !checks.length || checks.length > MAX_CHECKS) {
    return { error: `Supply 1–${MAX_INPUT_CELLS} input cells and 1–${MAX_CHECKS} formula checks.` };
  }

  const inputs: InputCell[] = [];
  for (const [index, item] of cells.entries()) {
    const row = object(item);
    const target = address(row?.cell);
    const literal = row?.value;
    if (!row || !only(row, ['cell', 'value']) || !target || target.row < 2
        || !(typeof literal === 'string' && literal.length > 0 && literal.length <= MAX_VALUE_CHARS
          || typeof literal === 'number' && Number.isFinite(literal) || typeof literal === 'boolean')) {
      return { error: `cells[${index}] requires a /Worksheet/A1 cell on a data row and one literal value (text up to ${MAX_VALUE_CHARS} characters).` };
    }
    inputs.push({ ...target, value: literal });
  }
  const first = inputs[0];
  const inputKeys = new Set(inputs.map(key));
  if (inputKeys.size !== inputs.length || inputs.some(cell => cell.sheet !== first.sheet || cell.row !== first.row)) {
    return { error: 'Input cells must be distinct and on the same row of one worksheet.' };
  }

  const expectations: Check[] = [];
  for (const [index, item] of checks.entries()) {
    const check = object(item);
    const target = address(check?.cell);
    const delta = check?.expected_delta;
    const tolerance = check?.tolerance === undefined ? DEFAULT_TOLERANCE : check.tolerance;
    const chart = check?.chart_source ?? false;
    if (!check || !only(check, ['cell', 'expected_delta', 'tolerance', 'chart_source']) || !target
        || typeof delta !== 'number' || !Number.isFinite(delta)
        || typeof tolerance !== 'number' || !Number.isFinite(tolerance) || tolerance < 0
        || typeof chart !== 'boolean' || check.chart_source === null) {
      return { error: `checks[${index}] requires a formula cell and finite expected_delta, with optional nonnegative tolerance and boolean chart_source.` };
    }
    expectations.push({ ...target, expected_delta: delta, tolerance, chart_source: chart });
  }
  if (new Set(expectations.map(key)).size !== expectations.length || expectations.some(check => inputKeys.has(key(check)))) {
    return { error: 'Formula check cells must be distinct and separate from input cells.' };
  }
  if (!expectations.some(check => Math.abs(check.expected_delta) > check.tolerance)) {
    return { error: 'Choose a sample row that should change at least one checked formula by more than its tolerance.' };
  }
  return { probe: { artifact_revision: revision, cells: inputs, checks: expectations } };
}

type NativeCell = {
  path: string; type: string; text?: string;
  format?: { formula?: string; type?: string; empty?: boolean; evaluated?: boolean; computedValue?: number | string };
};
type NativeBatch = {
  success?: boolean;
  data?: {
    results?: Array<{ index: number; success: boolean; output?: { matches: number; results: NativeCell[] } }>;
    summary?: { total: number; succeeded: number };
  };
};
type Comparison = {
  cell: string; before: number | null; after: number | null; expected_delta: number;
  actual_delta: number | null; tolerance: number; chart_source?: boolean; passed: boolean | null;
};
type Verdict = { status: 'passed' | 'failed' | 'unverified'; reason?: string; cells?: string[]; checks?: Comparison[] };
type UnavailableReason = 'workbook_unavailable' | 'workbook_too_large' | 'workbook_changed' | 'calculation_timeout';

class ProbeUnavailable extends Error {
  constructor(readonly reason: UnavailableReason) { super(reason); }
}

async function snapshot(file: string, signal?: AbortSignal): Promise<Buffer> {
  signal?.throwIfAborted();
  if (!(await fs.stat(file)).isFile()) throw new ProbeUnavailable('workbook_unavailable');
  const fd = await fs.open(file, 'r');
  try {
    const stat = await fd.stat();
    if (!stat.isFile()) throw new ProbeUnavailable('workbook_unavailable');
    if (stat.size > MAX_WORKBOOK_BYTES) throw new ProbeUnavailable('workbook_too_large');
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      signal?.throwIfAborted();
      const { bytesRead } = await fd.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw new ProbeUnavailable('workbook_changed');
      offset += bytesRead;
    }
    if ((await fd.stat()).size !== bytes.length) throw new ProbeUnavailable('workbook_changed');
    return bytes;
  } finally {
    await fd.close();
  }
}

function numericFormula(cell: NativeCell): number | null {
  const format = cell.format;
  const text = format?.computedValue;
  if (format?.type !== 'Number' || format.evaluated !== true || !format.formula
      || !(typeof text === 'number' || typeof text === 'string' && text.trim())) return null;
  const value = Number(text);
  return Number.isFinite(value) ? value : null;
}

async function probeCopy(bytes: Buffer, probe: AppendProbe, signal: AbortSignal | undefined, deadline: number): Promise<Verdict> {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'orkas-office-append-'));
  const file = path.join(cwd, 'verify.xlsx');
  let opened = false;
  const batch = async (operations: ReadonlyArray<Record<string, unknown>>) => {
    const remaining = Math.ceil(deadline - performance.now());
    if (remaining <= 0) throw new ProbeUnavailable('calculation_timeout');
    opened = true;
    const result = await runOfficeCli(['batch', file, '--stop-on-error', '--json'], {
      cwd, stdin: serializeOfficeBatch(operations), signal, timeoutMs: remaining, maxOutputBytes: 512 * 1024,
    });
    if (result.code !== 0) throw Error('calculation_unavailable');
    const parsed: NativeBatch = JSON.parse(result.stdout);
    if (parsed?.success !== true || parsed.data?.summary?.total !== operations.length
        || parsed.data.summary.succeeded !== operations.length) throw Error('calculation_unavailable');
    return parsed.data.results;
  };
  const read = async (targets: Address[]) => {
    const cells: NativeCell[] = [];
    for (let offset = 0; offset < targets.length; offset += NATIVE_READ_BATCH) {
      const slice = targets.slice(offset, offset + NATIVE_READ_BATCH);
      const results = await batch(slice.map(target => ({ command: 'get', path: target.cell })));
      if (results?.length !== slice.length) throw Error('calculation_unavailable');
      for (const [index, item] of results.entries()) {
        const cell = item.output?.results?.[0];
        const located = address(cell?.path);
        if (item.index !== index || item.success !== true || item.output?.matches !== 1
            || cell?.type !== 'cell' || !located || key(located) !== key(slice[index])) throw Error('calculation_unavailable');
        cells.push(cell);
      }
    }
    return cells;
  };

  try {
    await fs.writeFile(file, bytes, { signal, flag: 'wx' });
    const original = await read([...probe.cells, ...probe.checks]);
    const occupied = original.slice(0, probe.cells.length).filter(({ format, text }) =>
      format?.formula || !(format?.empty === true || !format?.type && text === '(empty)'));
    if (occupied.length) return { status: 'unverified', reason: 'input_cells_not_blank', cells: occupied.map(cell => cell.path) };
    const before = original.slice(probe.cells.length);
    await batch(probe.cells.map(({ cell, value }) => ({
      command: 'set', path: cell, props: buildXlsxCellProps({ value, type: typeof value }),
    })));
    // Reopen the persisted scratch workbook so the post-check uses fresh
    // engine values rather than the previous resident or saved formula cache.
    await closeOfficeFile(file, cwd);
    opened = false;
    const after = await read(probe.checks);
    const checks = probe.checks.map((check, index): Comparison => {
      const previous = numericFormula(before[index]);
      const next = numericFormula(after[index]);
      const delta = previous !== null && next !== null && before[index].format?.formula === after[index].format?.formula
        ? next - previous : NaN;
      return {
        cell: check.cell, before: previous, after: next, expected_delta: check.expected_delta,
        actual_delta: Number.isFinite(delta) ? delta : null, tolerance: check.tolerance,
        ...(check.chart_source ? { chart_source: true } : {}),
        passed: Number.isFinite(delta) ? Math.abs(delta - check.expected_delta) <= check.tolerance : null,
      };
    });
    if (checks.some(check => check.passed === false)) return { status: 'failed', checks };
    if (checks.some(check => check.passed === null)) {
      return { status: 'unverified', reason: 'numeric_formula_not_verified', checks };
    }
    return { status: 'passed', checks };
  } finally {
    if (opened) await closeOfficeFile(file, cwd);
    await fs.rm(cwd, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
}

export async function verifyXlsxAppend(abs: string, probe: AppendProbe, signal?: AbortSignal): Promise<Verdict & { artifact_revision?: string }> {
  const deadline = performance.now() + PROBE_TIMEOUT_MS;
  const revisionOf = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex').slice(0, 16);
  try {
    const bytes = await snapshot(abs, signal);
    const revision = revisionOf(bytes);
    if (revision !== probe.artifact_revision) return { status: 'unverified', reason: 'revision_changed', artifact_revision: revision };

    const expectedSources = probe.checks.filter(check => check.chart_source);
    if (expectedSources.length) {
      const remaining = new Set(expectedSources);
      auditXlsxChartRanges(bytes, range => {
        for (const check of remaining) {
          if (check.sheet === range.sheet && check.column >= range.firstColumn && check.column <= range.lastColumn
              && check.row >= range.firstRow && check.row <= range.lastRow) remaining.delete(check);
        }
      });
      if (remaining.size) return {
        status: 'unverified', reason: 'chart_sources_not_verified', artifact_revision: revision,
        cells: [...remaining].map(check => check.cell),
      };
    }

    const verdict = await probeCopy(bytes, probe, signal, deadline);
    const current = revisionOf(await snapshot(abs, signal));
    if (current !== revision) return { status: 'unverified', reason: 'revision_changed', artifact_revision: current };
    return { ...verdict, artifact_revision: revision };
  } catch (error) {
    if (signal?.aborted) return { status: 'unverified', reason: 'cancelled' };
    if (error instanceof ProbeUnavailable) return { status: 'unverified', reason: error.reason };
    if (error instanceof OfficeCliError && error.code === 'E_OFFICE_TIMEOUT') {
      return { status: 'unverified', reason: 'calculation_timeout' };
    }
    return { status: 'unverified', reason: 'calculation_unavailable' };
  }
}
