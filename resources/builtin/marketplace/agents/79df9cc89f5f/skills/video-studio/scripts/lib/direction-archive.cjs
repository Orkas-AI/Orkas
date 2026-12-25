'use strict';

// Shared by the installed script and its offline page. Store-only ZIP32 keeps the
// browser independent of a runtime or CDN. Only the publisher can stream a movie.
function archives() {
  const encode = text => new TextEncoder().encode(text);
  const crc = Uint32Array.from({ length: 256 }, (_, n) => {
    for (let k = 0; k < 8; k++) n = (n >>> 1) ^ (n & 1 ? 0xedb88320 : 0);
    return n;
  });
  function packed(values) {
    const result = new Uint8Array(values.reduce((n, item) => n + (Array.isArray(item) ? 4 : 2), 0));
    const view = new DataView(result.buffer);
    let offset = 0;
    for (const item of values) {
      if (Array.isArray(item)) { view.setUint32(offset, item[0], true); offset += 4; }
      else { view.setUint16(offset, item, true); offset += 2; }
    }
    return result;
  }
  function* zip(files, movie) {
    const central = [];
    let offset = 0;
    const entries = Object.entries(files);
    if (movie) entries.push(['final.mp4', movie]);
    for (const [name, value] of entries) {
      const key = encode(name);
      const streaming = value === movie && !!movie;
      const input = typeof value === 'string' ? encode(value) : value;
      const info = [20, streaming ? 8 : 0, 0, 0, 33];
      const start = offset;
      let size = 0, checksum = -1;
      function count(data) {
        size += data.byteLength;
        for (let i = 0; i < data.length; i++) checksum = crc[(checksum ^ data[i]) & 255] ^ (checksum >>> 8);
      }
      const sizes = () => [[~checksum], [size], [size]];
      if (!streaming) count(input);
      yield packed([[0x04034b50], ...info, ...sizes(), key.length, 0]);
      yield key;
      if (streaming) {
        for (const chunk of movie) { count(chunk); yield chunk; }
        yield packed([[0x08074b50], ...sizes()]);
      } else yield input;
      central.push(packed([[0x02014b50], 20, ...info, ...sizes(), key.length, 0, 0, 0, 0, [0], [start]]), key);
      offset += 30 + key.length + size + (streaming ? 16 : 0);
      if (offset > 0xffffffff) throw new RangeError('Archive too large');
    }
    yield* central;
    const length = central.reduce((n, data) => n + data.length, 0);
    yield packed([[0x06054b50], 0, 0, entries.length, entries.length, [length], [offset], 0]);
  }

  // Only known numeric values are numeric cells. User strings are always literal.
  function spreadsheet(sheets) {
    const ns = 'http://schemas.openxmlformats.org/';
    const doc = ns + 'officeDocument/2006/relationships';
    const sheetNS = ns + 'spreadsheetml/2006/main';
    const xml = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c])
      .replace(/[\uFFFE\uFFFF]/g, '\uFFFD');
    const column = n => (n >= 26 ? column(Math.floor(n / 26) - 1) : '') + String.fromCharCode(65 + n % 26);
    const types = 'application/vnd.openxmlformats-officedocument.spreadsheetml.';
    const files = {};
    const links = items => `<Relationships xmlns="${ns}package/2006/relationships">${items.map(([type, file], i) =>
      `<Relationship Id="r${i}" Type="${doc}/${type}" Target="${file}"/>`).join('')}</Relationships>`;
    files['_rels/.rels'] = links([['officeDocument', 'xl/workbook.xml']]);
    const parts = [['styles', 'styles.xml']];
    const names = [];
    files['xl/styles.xml'] = `<styleSheet xmlns="${sheetNS}">
<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><color rgb="FFFFFFFF"/><sz val="11"/><name val="Calibri"/></font></fonts>
<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF185849"/></patternFill></fill></fills>
<borders count="1"><border/></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>
<xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFill="1" applyFont="1" applyAlignment="1"><alignment vertical="center" wrapText="1"/></xf></cellXfs>
<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`;
    for (const [name, rows] of sheets) {
      const index = parts.length;
      const file = `worksheets/sheet${index}.xml`;
      parts.push(['worksheet', file]);
      names.push(`<sheet name="${xml(name)}" sheetId="${index}" r:id="r${index}"/>`);
      const widths = rows[0].map((_, i) => Math.min(68, Math.max(16, ...rows.map(row => String(row[i] ?? '').length * 1.4))));
      const cols = widths.map((w, i) => `<col min="${i+1}" max="${i+1}" width="${Math.ceil(w)}" customWidth="1"/>`);
      const content = rows.map((row, r) => {
        const cells = row.map((value, c) => {
          const attrs = `r="${column(c)}${r+1}" s="${r ? 0 : 1}"`;
          return Number.isFinite(value) ? `<c ${attrs}><v>${value}</v></c>`
            : `<c ${attrs} t="inlineStr"><is><t xml:space="preserve">${xml(value)}</t></is></c>`;
        });
        return `<row r="${r+1}" ht="${r ? 64 : 32}" customHeight="1">${cells.join('')}</row>`;
      });
      files['xl/' + file] = `<worksheet xmlns="${sheetNS}"><sheetViews><sheetView workbookViewId="0"><pane xSplit="1" ySplit="1" topLeftCell="B2" activePane="bottomRight" state="frozen"/></sheetView></sheetViews><cols>${cols.join('')}</cols><sheetData>${content.join('')}</sheetData><autoFilter ref="A1:${column(widths.length-1)}${rows.length}"/></worksheet>`;
    }
    files['xl/workbook.xml'] = `<workbook xmlns="${sheetNS}" xmlns:r="${doc}"><sheets>${names.join('')}</sheets></workbook>`;
    files['xl/_rels/workbook.xml.rels'] = links(parts);
    files['[Content_Types].xml'] = `<Types xmlns="${ns}package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="${types}sheet.main+xml"/>${parts.map(([type,file]) =>
      `<Override PartName="/xl/${file}" ContentType="${types}${type}+xml"/>`).join('')}</Types>`;
    const chunks = [...zip(files)];
    const book = new Uint8Array(chunks.reduce((n, chunk) => n + chunk.length, 0));
    let offset = 0;
    for (const chunk of chunks) { book.set(chunk, offset); offset += chunk.length; }
    return book;
  }

  function previews(images) {
    const files = {};
    for (const [name, uri] of images) {
      const bytes = atob(uri.slice(uri.indexOf(',') + 1));
      const data = new Uint8Array(bytes.length);
      for (let i = 0; i < bytes.length; i++) data[i] = bytes.charCodeAt(i);
      files[name] = data;
    }
    return files;
  }
  return { zip, spreadsheet, previews };
}

module.exports = { archives };
