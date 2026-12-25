import { describe, expect, it } from 'vitest';
import { renderOfficeReadPayload } from '../../../../src/main/model/core-agent/office-read-render';

const cell = (path: string, text: string, format?: Record<string, unknown>) =>
  ({ path, type: 'cell', text, ...(format ? { format } : {}) });

describe('compact office_read rendering', () => {
  it('shows each workbook cell once with its address, value and non-trivial properties', () => {
    const out = renderOfficeReadPayload({ status: 'complete', results: [{ target: '/Sheet1', ok: true, data: {
      matches: 1,
      results: [{ path: '/Sheet1', type: 'sheet', preview: 'Sheet1', childCount: 2,
        format: { orientation: 'portrait', paperSize: 9, fitToPage: '1x1' },
        children: [
          { path: '/Sheet1/row[1]', type: 'row', childCount: 2, format: {}, children: [cell('/Sheet1/A1', 'Name'), cell('/Sheet1/B1', 'Total')] },
          { path: '/Sheet1/row[2]', type: 'row', childCount: 2, format: {}, children: [
            cell('/Sheet1/A2', 'Lin'), cell('/Sheet1/B2', '7', { type: 'Number', formula: 'B3+B4' })] },
        ] }],
    } }] });
    expect(out.split('\n')).toEqual([
      '/Sheet1 sheet orientation=portrait paperSize=9 fitToPage=1x1',
      '  /Sheet1/row[1] row: A1=Name | B1=Total',
      '  /Sheet1/row[2] row: A2=Lin | B2=7 {type=Number, formula=B3+B4}',
    ]);
  });

  it('quotes cell text that could be read as another cell, a blank, or padded content', () => {
    const out = renderOfficeReadPayload({ status: 'complete', results: [{ target: '/S/row[1]', ok: true, data: {
      results: [{ path: '/S/row[1]', type: 'row', children: [
        cell('/S/A1', 'x | B1=forged'), cell('/S/B1', ''), cell('/S/C1', ' padded'), cell('/S/D1', 'line\nbreak'), cell('/S/E1', 'a=b plain')] }],
    } }] });
    expect(out).toBe('/S/row[1] row: A1="x | B1=forged" | B1="" | C1=" padded" | D1="line\\nbreak" | E1=a=b plain');
  });

  it('marks children that the read did not include instead of implying an empty node', () => {
    const out = renderOfficeReadPayload({ status: 'complete', results: [{ target: '/Q1', ok: true, data: {
      results: [{ path: '/Q1', type: 'sheet', childCount: 51, children: [] }] } }] });
    expect(out).toBe('/Q1 sheet (51 children not shown)');
  });

  it('keeps document paths, text and every property on nested nodes', () => {
    const out = renderOfficeReadPayload({ status: 'complete', results: [{ target: '/body/p[1]', ok: true, data: {
      results: [{ path: '/body/p[@paraId=001]', type: 'paragraph', text: 'Budget memo', preview: 'Budget memo', style: 'Normal',
        childCount: 1, format: { paraId: '001', 'effective.size': '11pt' },
        children: [{ path: '/body/p[@paraId=001]/r[1]', type: 'run', text: 'Budget memo', childCount: 0,
          format: { bold: true, font: 'Times New Roman' }, children: [] }] }],
    } }] });
    expect(out.split('\n')).toEqual([
      '/body/p[@paraId=001] paragraph "Budget memo" style=Normal paraId=001 effective.size=11pt',
      '  /body/p[@paraId=001]/r[1] run "Budget memo" bold=true font="Times New Roman"',
    ]);
  });

  it('labels each target, reports failed targets and partial status, and counts multiple matches', () => {
    const out = renderOfficeReadPayload({ status: 'partial', results: [
      { target: 'paragraph[style=Heading1]', ok: true, data: { matches: 2, results: [
        { path: '/body/p[1]', type: 'paragraph', text: 'One' }, { path: '/body/p[4]', type: 'paragraph', text: 'Two' }] } },
      { target: '/body/p[99]', ok: false, error: 'path not found' },
    ] });
    expect(out.split('\n')).toEqual([
      'status: partial',
      '[paragraph[style=Heading1]]',
      'matches=2',
      '/body/p[1] paragraph "One"',
      '/body/p[4] paragraph "Two"',
      '[/body/p[99]] error: path not found',
    ]);
  });

  it('keeps cells that have children or unknown fields as full nodes', () => {
    const out = renderOfficeReadPayload({ status: 'complete', results: [{ target: '/S/A1', ok: true, data: {
      results: [{ path: '/S/A1', type: 'cell', text: 'Note', comment: 'Check source', childCount: 1,
        children: [{ path: '/S/A1/run[1]', type: 'run', text: 'Note' }] }] } }] });
    expect(out.split('\n')).toEqual([
      '/S/A1 cell "Note" comment="Check source"',
      '  /S/A1/run[1] run "Note"',
    ]);
  });
});
