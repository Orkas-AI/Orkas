import AdmZip from 'adm-zip';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { officeCliBinaryPath } from '../../../../src/main/paths';
import { describe, expect, it } from 'vitest';
import { auditXlsxChartRanges } from '../../../../src/main/model/core-agent/xlsx-chart-ranges';

const chartNs = 'http://schemas.openxmlformats.org/drawingml/2006/chart';
const series = (category: string, value: string, categoryType = 'strRef') =>
  `<c:ser><c:cat><c:${categoryType}><c:f>${category}</c:f></c:${categoryType}></c:cat><c:val><c:numRef><c:f>${value}</c:f></c:numRef></c:val></c:ser>`;
const chart = (type: string, content: string) => `<c:${type}>${content}</c:${type}>`;
function workbook(content: string): Buffer {
  const zip = new AdmZip();
  zip.addFile('xl/workbook.xml', Buffer.from('<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheets><sheet name="Report"/><sheet name="O&apos;Brien"/></sheets></workbook>'));
  zip.addFile('xl/drawings/charts/chart1.xml', Buffer.from(`<c:chartSpace xmlns:c="${chartNs}"><c:chart><c:plotArea>${content}</c:plotArea></c:chart></c:chartSpace>`));
  return zip.toBuffer();
}

describe('XLSX chart range advisory', () => {
  it('reports only the mismatching series and its actual source ranges', () => {
    const bytes = workbook(chart('lineChart',
      series('Report!$A$13:$A$18', 'Report!$B$13:$B$18') +
      series('Report!$A$12:$A$18', 'Report!$C$13:$C$18')));
    const before = Buffer.from(bytes);
    const audit = auditXlsxChartRanges(bytes);
    expect(audit).toMatchObject({ complete: true, issues: [{
      severity: 'warning', subtype: 'chart_category_value_range_mismatch',
      path: 'xl/drawings/charts/chart1.xml', series: 2,
      category_range: 'Report!$A$12:$A$18', value_range: 'Report!$C$13:$C$18', category_count: 7, value_count: 6,
    }] });
    expect(bytes).toEqual(before);
  });

  it.each([
    ['four-to-three', 'Report!A22:A25', 'Report!B23:B25', 4, 3],
    ['row selection', "'O''Brien'!$B$1:$E$1", 'Report!$B$2:$D$2', 4, 3],
    ['opposite mismatch', 'Report!A2:A4', 'Report!B2:B5', 3, 4],
  ])('reports %s for ordinary bar charts', (_name, cat, val, categories, values) => {
    expect(auditXlsxChartRanges(workbook(chart('barChart', series(cat, val)))).issues).toMatchObject([
      { category_count: categories, value_count: values },
    ]);
  });

  it.each([
    ['equal points', chart('barChart', series('Report!A2:A5', 'Report!B2:B5'))],
    ['single point', chart('lineChart', series('Report!A2', 'Report!B2'))],
    ['multi-level axes', chart('barChart', series('Report!A1:A5', 'Report!B2:B5', 'multiLvlStrRef'))],
    ['named range', chart('barChart', series('Report!Months', 'Report!B2:B5'))],
    ['external workbook', chart('barChart', series("'[Other.xlsx]Report'!A1:A5", 'Report!B2:B5'))],
    ['rectangular range', chart('barChart', series('Report!A1:B5', 'Report!C2:C5'))],
    ['union range', chart('barChart', series('Report!A1:A2,Report!A4:A5', 'Report!B2:B5'))],
    ['missing sheet', chart('barChart', series('Missing!A1:A5', 'Report!B2:B5'))],
    ['scatter', chart('scatterChart', series('Report!A1:A5', 'Report!B2:B5'))],
    ['combo', chart('barChart', series('Report!A1:A5', 'Report!B2:B5')) + chart('lineChart', series('Report!A1:A5', 'Report!C2:C5'))],
    ['literal category', chart('barChart', '<c:ser><c:cat><c:strLit/></c:cat><c:val><c:numRef><c:f>Report!B2:B5</c:f></c:numRef></c:val></c:ser>')],
  ])('does not warn for %s', (_name, plot) => {
    expect(auditXlsxChartRanges(workbook(plot))).toEqual({ complete: true, issues: [] });
  });

  it('leaves unreadable or over-budget chart packages unassessed', () => {
    expect(auditXlsxChartRanges(Buffer.from('not a workbook'))).toEqual({ complete: false, issues: [] });
    const oversized = workbook(chart('barChart', series('Report!A1:A5', 'Report!B2:B5') + ' '.repeat(1024 * 1024)));
    expect(auditXlsxChartRanges(oversized)).toEqual({ complete: false, issues: [] });
  });
});

it.skipIf(!['darwin', 'win32'].includes(process.platform))('reads aligned and mismatched ranges from native OfficeCLI workbook charts', () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-native-chart-'));
  const bin = officeCliBinaryPath();
  function cli(args: string[], commands?: unknown[]) {
    const run = spawnSync(bin, [...args, '--json'], {
      input: commands && JSON.stringify(commands),
      encoding: 'utf8', timeout: 15_000, env: { ...process.env, OFFICECLI_SKIP_UPDATE: '1' },
    });
    expect(run.error).toBeUndefined();
    expect(run.status, run.stderr).toBe(0);
    expect(JSON.parse(run.stdout).success).toBe(true);
  }
  try {
    for (const count of [6, 7]) {
      const file = path.join(workspace, `chart-${count}.xlsx`);
      cli(['create', file]);
      cli(['close', file]);
      const commands = [
        { command: 'set', path: '/Sheet1/A12', props: { value: 'Month' } },
        { command: 'set', path: '/Sheet1/B12', props: { value: 'Sales' } },
        ...Array.from({ length: 6 }, (_, i) => [
          { command: 'set', path: `/Sheet1/A${13 + i}`, props: { value: `Month ${i + 1}` } },
          { command: 'set', path: `/Sheet1/B${13 + i}`, props: { value: (i + 1) * 100 } },
        ]).flat(),
        { command: 'add', parent: '/Sheet1', type: 'chart', props: {
          type: 'line', dataRange: 'Sheet1!B12:B18', categories: `Sheet1!A${19 - count}:A18`, title: 'Sales trend',
        } },
      ];
      cli(['batch', file, '--stop-on-error'], commands);
      cli(['close', file]);
      const before = fs.readFileSync(file);
      const zip = new AdmZip(before);
      expect(zip.getEntries().some(entry => /\/charts\/chart[^/]*\.xml$/.test(entry.entryName))).toBe(true);
      const audit = auditXlsxChartRanges(before);
      expect(audit.complete).toBe(true);
      if (count === 6) expect(audit.issues).toEqual([]);
      else expect(audit.issues).toMatchObject([{ subtype: 'chart_category_value_range_mismatch', category_count: 7, value_count: 6 }]);
      expect(fs.readFileSync(file)).toEqual(before);
    }
  } finally { fs.rmSync(workspace, { recursive: true, force: true }); }
}, 90_000);
