import AdmZip from 'adm-zip';
import { XMLParser } from 'fast-xml-parser';

// This advisory is deliberately limited to ordinary category charts and direct
// local one-dimensional A1 references. Dynamic/complex bindings are not errors.
const CATEGORY_CHARTS = new Set(['barChart', 'lineChart', 'areaChart', 'pieChart', 'doughnutChart', 'radarChart']);
const MAX_PACKAGE_BYTES = 64 * 1024 * 1024;
const MAX_XML_BYTES = 1024 * 1024;
const MAX_TOTAL_XML_BYTES = 8 * MAX_XML_BYTES;
const MAX_CHARTS = 64;
const MAX_FINDINGS = 32;

type XmlRecord = Record<string, unknown>;
function record(value: unknown): XmlRecord | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as XmlRecord : undefined;
}
function list(value: unknown): unknown[] { return Array.isArray(value) ? value : value === undefined ? [] : [value]; }

type XlsxChartRange = {
  sheet: string; firstColumn: number; lastColumn: number; firstRow: number; lastRow: number; count: number;
};

export function xlsxColumnIndex(letters: string): number {
  return [...letters.toUpperCase()].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0);
}

function chartRange(reference: unknown, sheets: Set<string>): XlsxChartRange | undefined {
  if (typeof reference !== 'string' || reference.length > 256) return;
  const match = /^(?:'((?:[^'\[\]:]|'')+)'|([^'!\[\]:]+))!\$?([A-Z]{1,3})\$?([1-9]\d{0,6})(?::\$?([A-Z]{1,3})\$?([1-9]\d{0,6}))?$/i.exec(reference);
  if (!match) return;
  const sheet = (match[1] ?? match[2]).replace(/''/g, "'").toLowerCase();
  if (!sheets.has(sheet)) return;
  const c1 = xlsxColumnIndex(match[3]), c2 = xlsxColumnIndex(match[5] ?? match[3]);
  const r1 = Number(match[4]), r2 = Number(match[6] ?? match[4]);
  if (c2 < c1 || c2 > 16384 || r2 < r1 || r2 > 1048576 || (c1 !== c2 && r1 !== r2)) return;
  return { sheet, firstColumn: c1, lastColumn: c2, firstRow: r1, lastRow: r2, count: (c2 - c1 + 1) * (r2 - r1 + 1) };
}

function formula(container: unknown, types: readonly string[]): unknown {
  const node = record(container);
  if (!node || Object.keys(node).some(key => !types.includes(key))) return;
  const candidates = types.filter(key => node[key] !== undefined);
  if (candidates.length !== 1) return;
  return record(node[candidates[0]])?.f;
}

export function auditXlsxChartRanges(
  bytes: Buffer,
  onValueRange?: (range: XlsxChartRange) => void,
): { issues: Array<Record<string, unknown>>; complete: boolean } {
  const issues: Array<Record<string, unknown>> = [];
  if (bytes.length > MAX_PACKAGE_BYTES) return { issues, complete: false };
  let complete = true;
  try {
    const zip = new AdmZip(bytes);
    const charts = zip.getEntries().filter(entry => /^xl\/(?:drawings\/)?charts\/chart\d+\.xml$/i.test(entry.entryName));
    if (!charts.length) return { issues, complete };
    const parser = new XMLParser({ removeNSPrefix: true, ignoreAttributes: false, parseTagValue: false, trimValues: true });
    let total = 0;
    const read = (entry: NonNullable<ReturnType<AdmZip['getEntry']>> | null): XmlRecord | undefined => {
      if (!entry || entry.header.size > MAX_XML_BYTES || total + entry.header.size > MAX_TOTAL_XML_BYTES) return;
      total += entry.header.size;
      const data = entry.getData();
      if (data.length > MAX_XML_BYTES) return;
      const xml = data.toString('utf8');
      if (/<!DOCTYPE\b/i.test(xml)) return;
      try { return record(parser.parse(xml, true)); } catch { return; }
    };
    const workbook = record(read(zip.getEntry('xl/workbook.xml'))?.workbook);
    const sheets = new Set(list(record(workbook?.sheets)?.sheet)
      .map(sheet => record(sheet)?.['@_name']).filter((name): name is string => typeof name === 'string').map(name => name.toLowerCase()));
    if (!sheets.size) return { issues, complete: false };
    if (charts.length > MAX_CHARTS) complete = false;
    for (const entry of charts.slice(0, MAX_CHARTS)) {
      if (issues.length >= MAX_FINDINGS) { complete = false; break; }
      const plot = record(record(record(read(entry)?.chartSpace)?.chart)?.plotArea);
      if (!plot) { complete = false; continue; }
      const chartTypes = Object.keys(plot).filter(key => key.endsWith('Chart'));
      // Do not infer matching rules for combo, scatter, bubble or multi-level axes.
      if (chartTypes.length !== 1 || !CATEGORY_CHARTS.has(chartTypes[0])) continue;
      const chart = record(plot[chartTypes[0]]);
      if (!chart) continue;
      for (const [index, raw] of list(chart.ser).entries()) {
        if (issues.length >= MAX_FINDINGS) { complete = false; break; }
        const series = record(raw);
        const category = formula(series?.cat, ['strRef', 'numRef']);
        const value = formula(series?.val, ['numRef']);
        const valueRange = chartRange(value, sheets);
        if (valueRange) onValueRange?.(valueRange);
        const categoryCount = chartRange(category, sheets)?.count, valueCount = valueRange?.count;
        if (categoryCount === undefined || valueCount === undefined || categoryCount === valueCount) continue;
        issues.push({
          id: `ORKAS_CHART_RANGE_${issues.length + 1}`,
          type: 'format', subtype: 'chart_category_value_range_mismatch', severity: 'warning',
          path: entry.entryName, series: index + 1,
          category_range: category, value_range: value, category_count: categoryCount, value_count: valueCount,
          message: `Chart series ${index + 1} has ${categoryCount} category cells (${category}) but ${valueCount} value cells (${value}). Check the intended source ranges and align the category and value counts without including the header.`,
        });
      }
    }
  } catch { complete = false; }
  return { issues, complete };
}
