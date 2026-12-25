import AdmZip from 'adm-zip';
import { XMLParser } from 'fast-xml-parser';

// Only the ODT body is text input. Never unpack paths, load linked resources
// or interpret macros, styles, tracked deletions or annotation metadata.
export function odtBufferToText(buf: Buffer): string {
  const limit = 16 * 1024 * 1024;
  function fail(): never {
    throw new Error('Cannot extract ODT text. Check the document, remove encryption or export a smaller DOCX or text copy.');
  }
  try {
    const zip = new AdmZip(buf);
    if (zip.getEntryCount() > 8192) fail();
    function readPart(name: string, max: number): string {
      const entries = zip.getEntries().filter(entry => entry.entryName === name);
      if (entries.length !== 1 || entries[0].header.size > max) fail();
      const bytes = entries[0].getData();
      if (bytes.length !== entries[0].header.size || bytes.length > max) fail();
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    }
    if (readPart('mimetype', 128).trim() !== 'application/vnd.oasis.opendocument.text') fail();
    const xml = readPart('content.xml', limit);
    if (/<!DOCTYPE\b/i.test(xml)) fail();
    type Node = Record<string, any>;
    let nodes = 0;
    const tree: Node[] = new XMLParser({
      preserveOrder: true, ignoreAttributes: false, trimValues: false, parseTagValue: false,
      removeNSPrefix: true, maxNestedTags: 96,
      updateTag(name) { if (++nodes > 250000) fail(); return name; },
    }).parse(xml, true);
    const child = (items: Node[], key: string): Node[] => {
      const children = items.find(item => Array.isArray(item[key]))?.[key];
      return children ?? fail();
    };
    const body = child(child(child(tree, 'document-content'), 'body'), 'text');
    let remaining = limit;
    function repeat(node: Node, key: string, value: string): string {
      const n = Number(node[':@']?.['@_' + key] ?? 1);
      if (!Number.isSafeInteger(n) || n < 1 || n > 65536 || (remaining -= n * value.length) < 0) fail();
      return value.repeat(n);
    }
    function render(items: Node[], inline = false): string {
      const parts: string[] = [];
      for (const item of items) {
        const key = Object.keys(item)[0];
        const children = item[key];
        if (key === '#text') {
          if (inline) parts.push(String(children));
        } else if (key === 's') parts.push(repeat(item, 'c', ' '));
        else if (key === 'tab') parts.push('\t');
        else if (key === 'line-break') parts.push('\n');
        else if (key === 'p' || key === 'h') parts.push(render(children, true) + '\n');
        else if (key === 'table-row') {
          const row = render(children).replace(/\t$/, '') + '\n';
          parts.push(repeat(item, 'number-rows-repeated', row));
        } else if (key === 'table-cell' || key === 'covered-table-cell') {
          const cell = render(children).replace(/\n$/, '').replace(/\n/g, ' ');
          parts.push(repeat(item, 'number-columns-repeated', cell + '\t'));
        } else if (Array.isArray(children) && !['tracked-changes', 'annotation', 'scripts', 'binary-data'].includes(key)) {
          parts.push(render(children, inline));
        }
      }
      return parts.join('');
    }
    return render(body).replace(/\n$/, '');
  } catch { return fail(); }
}

function readZipText(zip: AdmZip, name: string): string {
  const entry = zip.getEntry(name);
  if (!entry) return '';
  return entry.getData().toString('utf8');
}

function decodeXmlText(raw: string): string {
  return raw
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_m, dec) => String.fromCodePoint(parseInt(dec, 10)));
}

function textNodes(xml: string): string[] {
  const out: string[] = [];
  const re = tagBlockRe('t');
  let match: RegExpExecArray | null;
  while ((match = re.exec(xml))) {
    const text = decodeXmlText(match[1] || '').replace(/\s+/g, ' ').trim();
    if (text) out.push(text);
  }
  return out;
}

function stripTags(xml: string): string {
  return decodeXmlText(xml.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

function tagBlockRe(localName: string): RegExp {
  return new RegExp(`<(?:[A-Za-z_][\\w.-]*:)?${localName}\\b[^>]*>([\\s\\S]*?)<\\/(?:[A-Za-z_][\\w.-]*:)?${localName}>`, 'g');
}

function tagOpenRe(localName: string): RegExp {
  return new RegExp(`<(?:[A-Za-z_][\\w.-]*:)?${localName}\\b([^>]*)\\/?>`, 'g');
}

function escapeRegExp(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function attrValue(attrs: string, name: string): string {
  const re = new RegExp(`(?:^|\\s)${escapeRegExp(name)}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`);
  const match = re.exec(attrs);
  return decodeXmlText(match?.[1] ?? match?.[2] ?? '');
}

function tagBlocks(xml: string, localName: string): string[] {
  const out: string[] = [];
  const re = tagBlockRe(localName);
  let match: RegExpExecArray | null;
  while ((match = re.exec(xml))) out.push(match[0]);
  return out;
}

function firstTagBlock(xml: string, localName: string): string {
  const match = tagBlockRe(localName).exec(xml);
  return match?.[0] || '';
}

function firstTagText(xml: string, localName: string): string {
  const match = tagBlockRe(localName).exec(xml);
  return decodeXmlText(match?.[1] || '').trim();
}

function columnIndex(cellRef: string): number {
  const letters = (cellRef.match(/^[A-Z]+/i)?.[0] || '').toUpperCase();
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n || 9999;
}

function normalizeZipTarget(baseDir: string, target: string): string {
  const raw = decodeXmlText(target || '').replace(/\\/g, '/').trim();
  if (!raw) return '';
  const joined = raw.startsWith('/') ? raw.slice(1) : `${baseDir.replace(/\/+$/g, '')}/${raw}`;
  const parts: string[] = [];
  for (const part of joined.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') parts.pop();
    else parts.push(part);
  }
  return parts.join('/');
}

function sortOfficePaths(a: string, b: string, token: string): number {
  const ai = Number(a.match(new RegExp(`${token}(\\d+)\\.xml$`, 'i'))?.[1] || 0);
  const bi = Number(b.match(new RegExp(`${token}(\\d+)\\.xml$`, 'i'))?.[1] || 0);
  return (ai || Number.MAX_SAFE_INTEGER) - (bi || Number.MAX_SAFE_INTEGER) || a.localeCompare(b);
}

function parseSharedStrings(zip: AdmZip): string[] {
  const xml = readZipText(zip, 'xl/sharedStrings.xml');
  if (!xml) return [];
  const items = tagBlocks(xml, 'si');
  if (!items.length) return textNodes(xml);
  return items.map((item) => {
    const parts = textNodes(item);
    return parts.length ? parts.join('') : stripTags(item);
  });
}

interface SpreadsheetSheetRef {
  name: string;
  path: string;
  number: number;
}

function parseSpreadsheetSheetRefs(zip: AdmZip): SpreadsheetSheetRef[] {
  const workbook = readZipText(zip, 'xl/workbook.xml');
  const rels = readZipText(zip, 'xl/_rels/workbook.xml.rels');
  if (!workbook) return [];

  const relTargets = new Map<string, string>();
  if (rels) {
    const relRe = tagOpenRe('Relationship');
    let relMatch: RegExpExecArray | null;
    while ((relMatch = relRe.exec(rels))) {
      const attrs = relMatch[1] || '';
      const id = attrValue(attrs, 'Id');
      const target = attrValue(attrs, 'Target');
      if (id && target) relTargets.set(id, normalizeZipTarget('xl', target));
    }
  }

  const refs: SpreadsheetSheetRef[] = [];
  const sheetRe = tagOpenRe('sheet');
  let sheetMatch: RegExpExecArray | null;
  let seq = 1;
  while ((sheetMatch = sheetRe.exec(workbook))) {
    const attrs = sheetMatch[1] || '';
    const rid = attrValue(attrs, 'r:id') || attrValue(attrs, 'id');
    const sheetId = Number(attrValue(attrs, 'sheetId') || seq);
    const target = rid ? relTargets.get(rid) : '';
    const fallbackPath = sheetId ? `xl/worksheets/sheet${sheetId}.xml` : '';
    const sheetPath = target || fallbackPath;
    if (sheetPath) {
      refs.push({
        name: attrValue(attrs, 'name') || `Sheet ${seq}`,
        path: sheetPath,
        number: sheetId || seq,
      });
    }
    seq++;
  }
  return refs.filter((ref) => !!zip.getEntry(ref.path));
}

function fallbackSpreadsheetSheetRefs(zip: AdmZip): SpreadsheetSheetRef[] {
  return zip.getEntries()
    .map((entry) => entry.entryName)
    .filter((name) => /^xl\/worksheets\/[^/]+\.xml$/i.test(name))
    .sort((a, b) => sortOfficePaths(a, b, 'sheet'))
    .map((sheetPath, index) => {
      const sheetNumber = Number(sheetPath.match(/sheet(\d+)\.xml$/i)?.[1] || index + 1);
      return { name: `Sheet ${sheetNumber}`, path: sheetPath, number: sheetNumber };
    });
}

function cellValue(cellXml: string, sharedStrings: string[]): string {
  const type = cellXml.match(/\bt="([^"]+)"/)?.[1] || '';
  const inline = firstTagBlock(cellXml, 'is');
  if (inline) return textNodes(inline).join('');
  const value = firstTagText(cellXml, 'v');
  if (!value) return '';
  if (type === 's') return sharedStrings[Number(value)] || '';
  if (type === 'b') return value === '1' ? 'TRUE' : 'FALSE';
  return value;
}

function escapeHtml(raw: string): string {
  return String(raw)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

interface SpreadsheetSheet {
  name: string;
  facts?: string;
  rows: { number: number; cells: string[] }[];
}

// Report only saved settings, including explicit zeroes. A fit target alone
// neither enables fit-to-page nor proves that printing fits on one page.
function worksheetFacts(xml: string, formulaCells: number): string {
  const settings: string[] = [];
  for (const [tag, keys] of [
    ['pageSetUpPr', ['fitToPage']],
    ['pageSetup', ['paperSize', 'orientation', 'fitToWidth', 'fitToHeight', 'scale']],
  ] as const) {
    const attrs = tagOpenRe(tag).exec(xml)?.[1];
    if (!attrs) continue;
    for (const key of keys) {
      const value = attrValue(attrs, key);
      if (/^(?:\d{1,10}|true|false|portrait|landscape|default)$/.test(value)) settings.push(`${key} ${value}`);
    }
  }
  return `[Formula cells ${formulaCells}${settings.length ? ' | Page setup ' + settings.join(', ') : ''}]`;
}

function parseSpreadsheetSheets(buf: Buffer, includeFacts = false): SpreadsheetSheet[] {
  if (!buf?.length) throw new Error('empty or invalid spreadsheet');
  const zip = new AdmZip(buf);
  const sharedStrings = parseSharedStrings(zip);
  const sheetRefs = parseSpreadsheetSheetRefs(zip);
  const sheets = sheetRefs.length ? sheetRefs : fallbackSpreadsheetSheetRefs(zip);

  if (!sheets.length) throw new Error('spreadsheet contains no worksheets');

  return sheets.map((sheet) => {
    const xml = readZipText(zip, sheet.path);
    // Empty row/cell elements still advance implicit addresses. Never pair
    // a self-closing element with the following element's closing tag.
    const rows: SpreadsheetSheet['rows'] = [];
    let formulaCells = 0;
    let nextRow = 1;
    for (const [, attrs, body] of xml.matchAll(/<(?:[\w.-]+:)?row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:[\w.-]+:)?row>)/g)) {
      const cells: string[] = [];
      let rowNumber = Number(attrValue(attrs, 'r'));
      let nextCol = 1;
      for (const [cell, cellAttrs] of (body || '').matchAll(/<(?:[\w.-]+:)?c\b([^>]*?)(?:\/>|>[\s\S]*?<\/(?:[\w.-]+:)?c>)/g)) {
        if (includeFacts && /<(?:[\w.-]+:)?f[\s/>]/.test(cell)) formulaCells++;
        const ref = attrValue(cellAttrs, 'r');
        if (!rowNumber && ref) rowNumber = Number(ref.match(/\d+$/)?.[0]);
        const col = ref ? columnIndex(ref) : nextCol;
        nextCol = col + 1;
        const value = cellValue(cell, sharedStrings);
        if (value.trim() && col >= 1 && col <= 16_384) cells[col - 1] = value;
      }
      const number = rowNumber || nextRow;
      nextRow = number + 1;
      if (cells.length) rows.push({ number, cells });
    }
    return { name: sheet.name, rows, facts: includeFacts ? worksheetFacts(xml, formulaCells) : undefined };
  });
}

interface PresentationSlide {
  number: number;
  texts: string[];
}

function parsePresentationSlides(buf: Buffer): PresentationSlide[] {
  if (!buf?.length) throw new Error('empty or invalid presentation');
  const zip = new AdmZip(buf);
  const slideEntries = parsePresentationSlideRefs(zip);

  if (!slideEntries.length) {
    const presentation = readZipText(zip, 'ppt/presentation.xml');
    if (!presentation) throw new Error('empty or invalid presentation');

    // A newly-created PowerPoint file may be a valid package whose slide list
    // is empty. Treat that as an empty document, while still rejecting a deck
    // that declares slides whose relationship or XML payload is missing.
    if (tagOpenRe('sldId').test(presentation)) {
      throw new Error('presentation slide data is missing');
    }
    return [];
  }

  return slideEntries.map((slide) => ({
    number: slide.number,
    texts: textNodes(readZipText(zip, slide.path)),
  }));
}

function parsePresentationSlideRefs(zip: AdmZip): Array<{ path: string; number: number }> {
  const presentation = readZipText(zip, 'ppt/presentation.xml');
  const rels = readZipText(zip, 'ppt/_rels/presentation.xml.rels');
  const relTargets = new Map<string, string>();
  if (rels) {
    const relRe = tagOpenRe('Relationship');
    let relMatch: RegExpExecArray | null;
    while ((relMatch = relRe.exec(rels))) {
      const attrs = relMatch[1] || '';
      const id = attrValue(attrs, 'Id');
      const target = attrValue(attrs, 'Target');
      if (id && target) relTargets.set(id, normalizeZipTarget('ppt', target));
    }
  }

  const ordered: Array<{ path: string; number: number }> = [];
  if (presentation && relTargets.size) {
    const slideRe = tagOpenRe('sldId');
    let slideMatch: RegExpExecArray | null;
    while ((slideMatch = slideRe.exec(presentation))) {
      const attrs = slideMatch[1] || '';
      const rid = attrValue(attrs, 'r:id') || attrValue(attrs, 'id');
      const target = rid ? relTargets.get(rid) : '';
      if (target && /^ppt\/slides\/[^/]+\.xml$/i.test(target) && zip.getEntry(target)) {
        ordered.push({ path: target, number: ordered.length + 1 });
      }
    }
  }
  if (ordered.length) return ordered;

  return zip.getEntries()
    .map((entry) => entry.entryName)
    .filter((name) => /^ppt\/slides\/slide\d+\.xml$/i.test(name))
    .sort((a, b) => sortOfficePaths(a, b, 'slide'))
    .map((path, index) => ({ path, number: index + 1 }));
}

/** Slide part names of a PPTX package in presentation order. */
export function pptxSlidePartNames(zip: AdmZip): string[] {
  return parsePresentationSlideRefs(zip).map((slide) => slide.path);
}

/** Package-internal relationship targets of one part, by relationship id. */
export function packagePartRelationships(zip: AdmZip, partName: string): Map<string, string> {
  const folder = partName.slice(0, Math.max(0, partName.lastIndexOf('/')));
  const rels = readZipText(zip, `${folder}/_rels/${partName.slice(folder.length + 1)}.rels`);
  const targets = new Map<string, string>();
  const relRe = tagOpenRe('Relationship');
  let relMatch: RegExpExecArray | null;
  while ((relMatch = relRe.exec(rels))) {
    const attrs = relMatch[1] || '';
    if (/^external$/i.test(attrValue(attrs, 'TargetMode'))) continue;
    const id = attrValue(attrs, 'Id');
    const target = attrValue(attrs, 'Target');
    if (id && target) targets.set(id, normalizeZipTarget(folder, target));
  }
  return targets;
}

function columnLetters(index: number): string {
  let letters = '';
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) {
    letters = String.fromCharCode(65 + (n - 1) % 26) + letters;
  }
  return letters;
}

export function xlsxBufferToMarkdown(buf: Buffer, cellAddresses = false): string {
  const sheets = parseSpreadsheetSheets(buf, cellAddresses);
  const sections: string[] = ['# Spreadsheet'];
  for (const sheet of sheets) {
    sections.push(`\n## ${sheet.name}`);
    if (sheet.facts) sections.push(sheet.facts);
    for (const { number, cells } of sheet.rows) {
      if (cellAddresses) {
        const values: string[] = [];
        cells.forEach((value, index) => values.push(`${columnLetters(index)}${number}=${value}`));
        sections.push(values.join(' | '));
      } else {
        sections.push(`Row ${number}: ${cells.join('\t')}`);
      }
    }
  }
  return `${sections.join('\n').trim()}\n`;
}

export function xlsxBufferToHtml(buf: Buffer): string {
  const sheets = parseSpreadsheetSheets(buf);
  return sheets.map((sheet) => {
    const maxCols = sheet.rows.reduce((max, row) => Math.max(max, row.cells.length), 0);
    const rows = sheet.rows.map(({ cells: row }) => (
      `<tr>${Array.from({ length: maxCols }, (_unused, i) => `<td>${escapeHtml(row[i] || '')}</td>`).join('')}</tr>`
    )).join('');
    return [
      '<section class="office-sheet">',
      `<h2>${escapeHtml(sheet.name)}</h2>`,
      '<div class="office-table-wrap">',
      `<table><tbody>${rows}</tbody></table>`,
      '</div>',
      '</section>',
    ].join('');
  }).join('');
}

export function pptxBufferToMarkdown(buf: Buffer): string {
  const slides = parsePresentationSlides(buf);
  const sections: string[] = ['# Presentation'];
  for (const slide of slides) {
    sections.push(`\n## Slide ${slide.number}`);
    sections.push(slide.texts.length ? slide.texts.map((line) => `- ${line}`).join('\n') : '(no text)');
  }
  return `${sections.join('\n').trim()}\n`;
}

export function pptxBufferToHtml(buf: Buffer): string {
  const slides = parsePresentationSlides(buf);
  if (!slides.length) {
    return [
      '<section class="office-slide office-slide-blank" aria-label="Blank presentation">',
      '<div class="office-slide-body"></div>',
      '</section>',
    ].join('');
  }
  return slides.map((slide) => {
    const lines = slide.texts.map((line) => `<p>${escapeHtml(line)}</p>`).join('');
    return [
      `<section class="office-slide" aria-label="Slide ${slide.number}">`,
      '<div class="office-slide-body">',
      lines,
      '</div>',
      '</section>',
    ].join('');
  }).join('');
}
