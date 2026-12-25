import AdmZip from 'adm-zip';
import { describe, it, expect } from 'vitest';

import {
  xlsxBufferToHtml,
  xlsxBufferToMarkdown,
  pptxBufferToHtml,
  pptxBufferToMarkdown,
} from '../../../src/main/util/extract-office';
import {
  makeMinimalXlsx,
  makeNamespacedDirectXlsx,
  makeReorderedPptx,
  makeReorderedSheetsXlsx,
  makeSparseXlsx,
  makeMinimalPptx,
} from '../../fixtures/make-minimal-office';

describe('extract-office › xlsxBufferToMarkdown', () => {
  it('pairs saved print attributes and formula counts with the right sheet on addressed reads', () => {
    const zip = new AdmZip(makeReorderedSheetsXlsx());
    zip.updateFile('xl/worksheets/sheet2.xml', Buffer.from(`<x:worksheet xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
      <x:sheetPr><x:pageSetUpPr fitToPage="1"/></x:sheetPr>
      <x:sheetData><x:row r="4"><x:c r="A4"><x:f>1+2</x:f><x:v>3</x:v></x:c>
        <x:c r="B4"><x:f t="shared" si="0"/></x:c><x:c r="C4"><x:v>4</x:v></x:c>
      </x:row></x:sheetData>
      <x:pageSetup orientation="portrait" paperSize="9" fitToWidth="1" fitToHeight="1" copies="12"/>
    </x:worksheet>`));
    zip.updateFile('xl/worksheets/sheet1.xml', Buffer.from(`<worksheet>
      <sheetPr><pageSetUpPr fitToPage="false"/></sheetPr>
      <sheetData><row><c t="inlineStr"><is><t>=2+2</t></is></c></row></sheetData>
      <pageSetup orientation="landscape" scale="80" fitToHeight="0"/>
    </worksheet>`));
    const bytes = zip.toBuffer();
    const [, first, second] = xlsxBufferToMarkdown(bytes, true).split('## ');
    expect(first).toContain('First In Workbook\n[Formula cells 2');
    expect(first).toContain('A4=3 | C4=4');
    for (const attr of ['fitToPage 1', 'paperSize 9', 'orientation portrait', 'fitToWidth 1', 'fitToHeight 1']) {
      expect(first).toContain(attr);
    }
    expect(first).not.toMatch(/copies|1\+2|landscape/);
    expect(second).toContain('Second In Workbook\n[Formula cells 0');
    expect(second).toContain('A1==2+2');
    expect(second).toContain('fitToPage false');
    expect(second).toContain('fitToHeight 0');
    expect(second).toContain('scale 80');
    expect(second).not.toMatch(/paperSize|fitToWidth|portrait/);
    expect(xlsxBufferToMarkdown(bytes)).not.toMatch(/Formula cells|fitToPage/);
    expect(xlsxBufferToHtml(bytes)).not.toMatch(/Formula cells|fitToPage/);
  });

  it('keeps sheet addresses across omitted rows, empty elements and implicit references', () => {
    const zip = new AdmZip(makeSparseXlsx());
    zip.updateFile('xl/worksheets/sheet1.xml', Buffer.from(`<worksheet><sheetData>
      <row r="1"><c r="A1"><v>Header</v></c></row><row r="2"/>
      <row r="44"><c r="E44"><v>47</v></c><c r="F44"/><c r="H44"><v>Target</v></c></row>
      <row><c r="AA48"><v>Adjacent</v></c><c><v>Other</v></c></row>
      <row><c/><c><v>Next</v></c></row>
    </sheetData></worksheet>`));
    const book = zip.toBuffer();
    expect(xlsxBufferToMarkdown(book, true).split('\n').filter(line => line.includes('='))).toEqual([
      'A1=Header', 'E44=47 | H44=Target', 'AA48=Adjacent | AB48=Other', 'B49=Next',
    ]);
    expect(xlsxBufferToMarkdown(book)).toContain('Row 44: \t\t\t\t47\t\t\tTarget');
  });
  it('extracts shared-string worksheet rows', () => {
    const md = xlsxBufferToMarkdown(makeMinimalXlsx({
      sheetName: 'Scores',
      rows: [
        ['Name', 'Score'],
        ['Ada', '99'],
      ],
    }));

    expect(md).toContain('# Spreadsheet');
    expect(md).toContain('## Scores');
    expect(md).toContain('Row 1: Name\tScore');
    expect(md).toContain('Row 2: Ada\t99');
  });

  it('extracts namespaced direct-string worksheet rows', () => {
    const md = xlsxBufferToMarkdown(makeNamespacedDirectXlsx({
      sheetName: 'Sheet1',
      rows: [
        ['序号', '姓名', '身高(cm)'],
        ['1', '张伟', '178'],
      ],
    }));

    expect(md).toContain('## Sheet1');
    expect(md).toContain('Row 1: 序号\t姓名\t身高(cm)');
    expect(md).toContain('Row 2: 1\t张伟\t178');
  });

  it('preserves blank columns instead of shifting sparse worksheet cells left', () => {
    const md = xlsxBufferToMarkdown(makeSparseXlsx());

    expect(md).toContain('Row 1: Left\t\tRight');
    expect(md).toContain('Row 2: \t\tOnly C');
  });

  it('uses workbook sheet order instead of worksheet filename order', () => {
    const md = xlsxBufferToMarkdown(makeReorderedSheetsXlsx());

    expect(md.indexOf('## First In Workbook')).toBeLessThan(md.indexOf('## Second In Workbook'));
    expect(md.indexOf('First sheet body')).toBeLessThan(md.indexOf('Second sheet body'));
  });

  it('rejects empty buffers', () => {
    expect(() => xlsxBufferToMarkdown(Buffer.alloc(0))).toThrow(/empty|invalid/i);
  });
});

describe('extract-office › xlsxBufferToHtml', () => {
  it('renders every row of a large worksheet without exceeding the argument limit', () => {
    const count = 150000;
    const source = makeMinimalXlsx({ rows: Array.from({ length: count }, (_, i) => [`record-${i + 1}`]) });
    const html = xlsxBufferToHtml(source);

    expect(html.match(/<tr>/g)).toHaveLength(count);
    expect(html).toContain('<td>record-1</td>');
    expect(html).toContain('<td>record-150000</td>');
  }, 15000);

  it('renders worksheet rows as escaped table HTML', () => {
    const html = xlsxBufferToHtml(makeMinimalXlsx({
      sheetName: 'Scores & Totals',
      rows: [
        ['Name', 'Score'],
        ['Ada <admin>', '99'],
      ],
    }));

    expect(html).toContain('class="office-sheet"');
    expect(html).toContain('<table>');
    expect(html).toContain('Scores &amp; Totals');
    expect(html).toContain('Ada &lt;admin&gt;');
  });

  it('renders namespaced direct-string worksheets without treating them as empty', () => {
    const html = xlsxBufferToHtml(makeNamespacedDirectXlsx({
      rows: [
        ['姓名', '身高(cm)'],
        ['张伟', '178'],
      ],
    }));

    expect(html).toContain('张伟');
    expect(html).toContain('身高(cm)');
    expect(html).not.toContain('(empty sheet)');
  });
});

describe('extract-office › pptxBufferToMarkdown', () => {
  it('extracts slide text nodes', () => {
    const md = pptxBufferToMarkdown(makeMinimalPptx({
      slides: [
        ['Roadmap', 'Launch in June'],
        ['Risks', 'Capacity'],
      ],
    }));

    expect(md).toContain('# Presentation');
    expect(md).toContain('## Slide 1');
    expect(md).toContain('- Roadmap');
    expect(md).toContain('- Launch in June');
    expect(md).toContain('## Slide 2');
    expect(md).toContain('- Risks');
  });

  it('uses presentation slide order instead of slide filename order', () => {
    const md = pptxBufferToMarkdown(makeReorderedPptx());

    expect(md.indexOf('- First slide in deck')).toBeLessThan(md.indexOf('- Second slide in deck'));
    expect(md).toContain('## Slide 1\n- First slide in deck');
    expect(md).toContain('## Slide 2\n- Second slide in deck');
  });

  it('rejects empty buffers', () => {
    expect(() => pptxBufferToMarkdown(Buffer.alloc(0))).toThrow(/empty|invalid/i);
  });
});

describe('extract-office › pptxBufferToHtml', () => {
  it('renders slide text as escaped readonly sections', () => {
    const html = pptxBufferToHtml(makeMinimalPptx({
      slides: [
        ['Roadmap', 'Launch <June>'],
      ],
    }));

    expect(html).toContain('class="office-slide"');
    expect(html).toContain('aria-label="Slide 1"');
    expect(html).toContain('<p>Roadmap</p>');
    expect(html).toContain('Launch &lt;June&gt;');
  });

  it('renders a valid zero-slide presentation as a blank page', () => {
    const html = pptxBufferToHtml(makeMinimalPptx({ slides: [] }));

    expect(html).toContain('class="office-slide office-slide-blank"');
    expect(html).toContain('aria-label="Blank presentation"');
  });

  it('rejects a presentation that declares a slide but has no slide data', () => {
    const zip = new AdmZip(makeMinimalPptx({ slides: [['Missing']] }));
    zip.deleteFile('ppt/slides/slide1.xml');

    expect(() => pptxBufferToHtml(zip.toBuffer())).toThrow(/slide data is missing/i);
  });
});
