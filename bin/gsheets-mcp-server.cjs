#!/usr/bin/env node
require('./proxy-bootstrap.cjs');
// Google Sheets MCP server (stdio). Wraps `sheets.googleapis.com` v4.

const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { ListToolsRequestSchema, CallToolRequestSchema } = require('@modelcontextprotocol/sdk/types.js');

const TOKEN = process.env.GOOGLE_ACCESS_TOKEN || '';
const BASE = 'https://sheets.googleapis.com/v4';
const REQUEST_TIMEOUT_MS = 60_000;
const SPREADSHEET_ID_DESC =
  'The long hash in the URL after /spreadsheets/d/. For existing files, the user must first ' +
  'select the spreadsheet from the Google Sheets connector menu or use a spreadsheet created by Orkas.';

const TOOLS = [
  {
    name: 'list_sheets',
    description: 'List the tabs (sheets) in a spreadsheet. Returns each tab\'s sheetId, title, and dimensions.',
    inputSchema: {
      type: 'object',
      properties: {
        spreadsheetId: { type: 'string', description: SPREADSHEET_ID_DESC },
      },
      required: ['spreadsheetId'],
    },
  },
  {
    name: 'read_sheet',
    description:
      'Read cell values from a range. `range` uses A1 notation: "Sheet1!A1:C10", "A1:B5" (first tab), ' +
      '"Sheet1" (entire tab). `valueRenderOption=FORMATTED_VALUE` (default) returns user-visible strings; ' +
      'use `UNFORMATTED_VALUE` for raw numbers / serial dates; `FORMULA` to see formulas.',
    inputSchema: {
      type: 'object',
      properties: {
        spreadsheetId: { type: 'string', description: SPREADSHEET_ID_DESC },
        range: { type: 'string', description: 'A1 notation.' },
        valueRenderOption: { type: 'string', enum: ['FORMATTED_VALUE', 'UNFORMATTED_VALUE', 'FORMULA'] },
      },
      required: ['spreadsheetId', 'range'],
    },
  },
  {
    name: 'write_sheet',
    description:
      'Write cell values. `values` is a 2D array of cells (rows of values). `valueInputOption` controls ' +
      'how user input is parsed: `RAW` stores strings verbatim, `USER_ENTERED` parses formulas / dates ' +
      'like typing in the UI (default).',
    inputSchema: {
      type: 'object',
      properties: {
        spreadsheetId: { type: 'string', description: SPREADSHEET_ID_DESC },
        range: { type: 'string', description: 'A1 notation — anchor for the write.' },
        values: {
          type: 'array',
          description: 'Rows of cell values, e.g. [["a", 1], ["b", 2]].',
          items: { type: 'array' },
        },
        valueInputOption: { type: 'string', enum: ['RAW', 'USER_ENTERED'] },
      },
      required: ['spreadsheetId', 'range', 'values'],
    },
  },
  {
    name: 'create_spreadsheet',
    description: 'Create a new empty spreadsheet. Returns spreadsheetId + spreadsheetUrl.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Title of the new spreadsheet.' },
      },
      required: ['title'],
    },
  },
  {
    name: 'append_sheet',
    description:
      'Append rows to the end of a sheet. Google detects the existing data table starting at `range` ' +
      'and appends after the last row. Common pattern: `range="Sheet1!A1"` lets Google find the table.',
    inputSchema: {
      type: 'object',
      properties: {
        spreadsheetId: { type: 'string', description: SPREADSHEET_ID_DESC },
        range: { type: 'string', description: 'A1 notation. Google appends below the table at this anchor.' },
        values: { type: 'array', description: '2D array of row values.', items: { type: 'array' } },
        valueInputOption: { type: 'string', enum: ['RAW', 'USER_ENTERED'] },
      },
      required: ['spreadsheetId', 'range', 'values'],
    },
  },
  {
    name: 'clear_sheet',
    description: 'Clear cell values in a range. Formatting + structure (rows/columns) untouched.',
    inputSchema: {
      type: 'object',
      properties: {
        spreadsheetId: { type: 'string', description: SPREADSHEET_ID_DESC },
        range: { type: 'string', description: 'A1 notation.' },
      },
      required: ['spreadsheetId', 'range'],
    },
  },
  {
    name: 'batch_get',
    description: 'Read values from multiple ranges at once. Returns one entry per range with the same `valueRenderOption`.',
    inputSchema: {
      type: 'object',
      properties: {
        spreadsheetId: { type: 'string', description: SPREADSHEET_ID_DESC },
        ranges: { type: 'array', items: { type: 'string' }, description: 'A1 notation array.' },
        valueRenderOption: { type: 'string', enum: ['FORMATTED_VALUE', 'UNFORMATTED_VALUE', 'FORMULA'] },
      },
      required: ['spreadsheetId', 'ranges'],
    },
  },
  {
    name: 'batch_update_values',
    description: 'Write multiple ranges in one call. `data` is an array of `{range, values}` objects.',
    inputSchema: {
      type: 'object',
      properties: {
        spreadsheetId: { type: 'string', description: SPREADSHEET_ID_DESC },
        data: {
          type: 'array',
          description: 'Each entry: {range: A1, values: 2D array}.',
          items: { type: 'object' },
        },
        valueInputOption: { type: 'string', enum: ['RAW', 'USER_ENTERED'] },
      },
      required: ['spreadsheetId', 'data'],
    },
  },
  {
    name: 'add_sheet',
    description: 'Add a new tab (sheet) to an existing spreadsheet.',
    inputSchema: {
      type: 'object',
      properties: {
        spreadsheetId: { type: 'string', description: SPREADSHEET_ID_DESC },
        title: { type: 'string', description: 'New sheet title.' },
        index: { type: 'integer', description: 'Position index (0-based). Default appends.' },
        rowCount: { type: 'integer' },
        columnCount: { type: 'integer' },
      },
      required: ['spreadsheetId', 'title'],
    },
  },
  {
    name: 'delete_sheet',
    description: 'Delete a tab (sheet) from a spreadsheet. Irreversible. Get `sheetId` from `list_sheets`.',
    inputSchema: {
      type: 'object',
      properties: {
        spreadsheetId: { type: 'string', description: SPREADSHEET_ID_DESC },
        sheetId: { type: 'integer', description: 'The tab\'s sheetId (NOT title) — from `list_sheets`.' },
      },
      required: ['spreadsheetId', 'sheetId'],
    },
  },
  {
    name: 'duplicate_sheet',
    description: 'Copy a tab within the same spreadsheet (or to a different spreadsheet via `destinationSpreadsheetId`).',
    inputSchema: {
      type: 'object',
      properties: {
        spreadsheetId: { type: 'string', description: SPREADSHEET_ID_DESC },
        sheetId: { type: 'integer', description: 'Source tab\'s sheetId.' },
        newSheetName: { type: 'string', description: 'Optional new title.' },
        insertSheetIndex: { type: 'integer', description: 'Position of the copy (default: right after source).' },
      },
      required: ['spreadsheetId', 'sheetId'],
    },
  },
  {
    name: 'find_and_replace',
    description: 'Find and replace text across an entire spreadsheet (or scoped to a single sheet / range). Returns occurrences changed.',
    inputSchema: {
      type: 'object',
      properties: {
        spreadsheetId: { type: 'string', description: SPREADSHEET_ID_DESC },
        find: { type: 'string' },
        replacement: { type: 'string' },
        matchCase: { type: 'boolean' },
        matchEntireCell: { type: 'boolean' },
        searchByRegex: { type: 'boolean' },
        sheetId: { type: 'integer', description: 'Scope to one tab.' },
        range: { type: 'string', description: 'A1 notation. Scope to one range.' },
      },
      required: ['spreadsheetId', 'find', 'replacement'],
    },
  },
];

async function gFetch(pathAndQuery, init) {
  if (!TOKEN) throw new Error('GOOGLE_ACCESS_TOKEN env var not set');
  const res = await fetch(`${BASE}${pathAndQuery}`, {
    ...init,
    signal: init?.signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    headers: {
      Authorization: `Bearer ${TOKEN}`, Accept: 'application/json',
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...(init?.headers || {}),
    },
  });
  const text = await res.text();
  if (!res.ok) {
    let msg = text;
    try { msg = JSON.parse(text).error?.message || text; } catch { /* keep raw */ }
    throw new Error(`Sheets API ${res.status}: ${msg}`);
  }
  return text ? JSON.parse(text) : {};
}

function parseA1Point(point) {
  // Sheets columns run from A through ZZZ. Longer titles such as Sheet1 are not cell addresses.
  const match = /^(?:\$?([A-Za-z]{1,3}))?(?:\$?([1-9][0-9]*))?$/.exec(point);
  if (!match || !point) return null;
  const [, letters, digits] = match;
  let column;
  if (letters) {
    column = 0;
    for (const letter of letters.toUpperCase()) column = column * 26 + letter.charCodeAt(0) - 64;
  }
  return { row: digits ? Number(digits) : undefined, column };
}

function parseA1Bounds(address) {
  const points = address.split(':');
  if (points.length > 2) return null;
  const [first, last] = points;
  const start = parseA1Point(first);
  const end = last === undefined ? start : parseA1Point(last);
  if (!start || !end || (start.column === undefined) !== (end.column === undefined)) return null;
  if (last === undefined && (start.row === undefined || start.column === undefined)) return null;

  // A1 coordinates are 1-based and inclusive. GridRange is 0-based and end-exclusive.
  const bounds = {};
  if (start.row !== undefined) bounds.startRowIndex = start.row - 1;
  if (end.row !== undefined) bounds.endRowIndex = end.row;
  if (start.column !== undefined) bounds.startColumnIndex = start.column - 1;
  if (end.column !== undefined) bounds.endColumnIndex = end.column;
  return bounds;
}

async function resolveFindReplaceRange(id, range, sheetId, signal) {
  if (typeof range !== 'string' || !range.trim()) throw new Error('Provide a non-empty A1 range.');
  const a1 = range.trim();
  // A quoted tab title can itself contain an exclamation mark.
  const wholeQuoted = a1.startsWith("'") && a1.endsWith("'");
  const separator = wholeQuoted ? -1 : a1.lastIndexOf('!');
  const selector = separator === -1 ? a1 : a1.slice(0, separator);
  const quoted = selector.startsWith("'") && selector.endsWith("'");
  const title = quoted ? selector.slice(1, -1).replaceAll("''", "'") : selector;
  const bounds = separator !== -1 ? parseA1Bounds(a1.slice(separator + 1)) : quoted ? null : parseA1Bounds(a1);
  if (!title || (!bounds && (separator !== -1 || (!quoted && a1.includes(':'))))) {
    throw new Error('Provide a valid A1 range, such as Sheet1!B2:C4.');
  }

  const fields = 'sheets(properties(sheetId,title,index,hidden,gridProperties(rowCount,columnCount))),namedRanges(name,range)';
  const metadata = await gFetch(`/spreadsheets/${id}?${new URLSearchParams({ fields })}`, { signal });
  const sheets = (metadata.sheets || []).map(({ properties }) => properties).filter(Boolean);
  const namedRange = separator === -1 && !quoted && !bounds
    ? (metadata.namedRanges || []).find(({ name }) => name?.toLowerCase() === title.toLowerCase())
    : undefined;

  let sheet;
  if (namedRange) {
    sheet = sheets.find((tab) => tab.sheetId === namedRange.range?.sheetId);
  } else if (separator !== -1 || !bounds) {
    sheet = sheets.find((tab) => tab.title === title);
  } else if (sheetId !== undefined) {
    sheet = sheets.find((tab) => tab.sheetId === sheetId);
  } else {
    sheet = sheets.reduce((first, tab) => (
      !tab.hidden && (!first || (tab.index ?? 0) < (first.index ?? 0)) ? tab : first
    ), undefined);
  }

  if (!Number.isInteger(sheet?.sheetId)) throw new Error('The range does not identify an available sheet tab.');
  if (sheetId !== undefined && sheetId !== sheet.sheetId) throw new Error('sheetId and range must target the same tab.');

  const { startRowIndex, endRowIndex, startColumnIndex, endColumnIndex } = namedRange?.range || bounds || {};
  for (const [start, end, size] of [
    [startRowIndex, endRowIndex, sheet.gridProperties?.rowCount],
    [startColumnIndex, endColumnIndex, sheet.gridProperties?.columnCount],
  ]) {
    if (start === undefined && end === undefined) continue;
    const from = start ?? 0;
    const to = end ?? size;
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || !Number.isSafeInteger(size)
        || from < 0 || from >= to || to > size) {
      throw new Error('The A1 range is reversed or outside the sheet grid.');
    }
  }
  return { sheetId: sheet.sheetId, startRowIndex, endRowIndex, startColumnIndex, endColumnIndex };
}

async function callTool(name, args) {
  if (name === 'list_sheets') {
    const id = encodeURIComponent(String(args.spreadsheetId || ''));
    if (!id) throw new Error('spreadsheetId is required');
    // fields= trims response — we only need sheet metadata, not cell data.
    const r = await gFetch(`/spreadsheets/${id}?fields=properties(title),sheets.properties`);
    return {
      title: r.properties?.title,
      sheets: (r.sheets || []).map((s) => ({
        sheetId: s.properties?.sheetId,
        title: s.properties?.title,
        index: s.properties?.index,
        rowCount: s.properties?.gridProperties?.rowCount,
        columnCount: s.properties?.gridProperties?.columnCount,
      })),
    };
  }
  if (name === 'read_sheet') {
    const id = encodeURIComponent(String(args.spreadsheetId || ''));
    const range = String(args.range || '');
    if (!id || !range) throw new Error('spreadsheetId and range are both required');
    const opt = ['FORMATTED_VALUE', 'UNFORMATTED_VALUE', 'FORMULA'].includes(args.valueRenderOption)
      ? args.valueRenderOption : 'FORMATTED_VALUE';
    const r = await gFetch(`/spreadsheets/${id}/values/${encodeURIComponent(range)}?valueRenderOption=${opt}`);
    return { range: r.range, majorDimension: r.majorDimension, values: r.values || [] };
  }
  if (name === 'write_sheet') {
    const id = encodeURIComponent(String(args.spreadsheetId || ''));
    const range = String(args.range || '');
    if (!id || !range) throw new Error('spreadsheetId and range are both required');
    if (!Array.isArray(args.values)) throw new Error('values must be a 2D array');
    const opt = ['RAW', 'USER_ENTERED'].includes(args.valueInputOption) ? args.valueInputOption : 'USER_ENTERED';
    const r = await gFetch(
      `/spreadsheets/${id}/values/${encodeURIComponent(range)}?valueInputOption=${opt}`,
      { method: 'PUT', body: JSON.stringify({ values: args.values }) },
    );
    return {
      updatedRange: r.updatedRange, updatedRows: r.updatedRows,
      updatedColumns: r.updatedColumns, updatedCells: r.updatedCells,
    };
  }
  if (name === 'create_spreadsheet') {
    const title = String(args.title || '').trim();
    if (!title) throw new Error('title is required');
    const r = await gFetch('/spreadsheets', { method: 'POST', body: JSON.stringify({ properties: { title } }) });
    return { spreadsheetId: r.spreadsheetId, spreadsheetUrl: r.spreadsheetUrl, title: r.properties?.title };
  }
  if (name === 'append_sheet') {
    const id = encodeURIComponent(String(args.spreadsheetId || ''));
    const range = String(args.range || '');
    if (!id || !range) throw new Error('spreadsheetId and range are both required');
    if (!Array.isArray(args.values)) throw new Error('values must be a 2D array');
    const opt = ['RAW', 'USER_ENTERED'].includes(args.valueInputOption) ? args.valueInputOption : 'USER_ENTERED';
    const r = await gFetch(
      `/spreadsheets/${id}/values/${encodeURIComponent(range)}:append?valueInputOption=${opt}&insertDataOption=INSERT_ROWS`,
      { method: 'POST', body: JSON.stringify({ values: args.values }) },
    );
    return {
      updates: {
        updatedRange: r.updates?.updatedRange,
        updatedRows: r.updates?.updatedRows,
        updatedColumns: r.updates?.updatedColumns,
        updatedCells: r.updates?.updatedCells,
      },
    };
  }
  if (name === 'clear_sheet') {
    const id = encodeURIComponent(String(args.spreadsheetId || ''));
    const range = String(args.range || '');
    if (!id || !range) throw new Error('spreadsheetId and range are both required');
    const r = await gFetch(`/spreadsheets/${id}/values/${encodeURIComponent(range)}:clear`, { method: 'POST' });
    return { clearedRange: r.clearedRange };
  }
  if (name === 'batch_get') {
    const id = encodeURIComponent(String(args.spreadsheetId || ''));
    const ranges = Array.isArray(args.ranges) ? args.ranges.filter((x) => typeof x === 'string') : [];
    if (!id || !ranges.length) throw new Error('spreadsheetId and ranges are both required');
    const opt = ['FORMATTED_VALUE', 'UNFORMATTED_VALUE', 'FORMULA'].includes(args.valueRenderOption)
      ? args.valueRenderOption : 'FORMATTED_VALUE';
    const qs = new URLSearchParams({ valueRenderOption: opt });
    for (const r of ranges) qs.append('ranges', r);
    const r = await gFetch(`/spreadsheets/${id}/values:batchGet?${qs}`);
    return { valueRanges: r.valueRanges || [] };
  }
  if (name === 'batch_update_values') {
    const id = encodeURIComponent(String(args.spreadsheetId || ''));
    if (!id) throw new Error('spreadsheetId is required');
    const data = Array.isArray(args.data) ? args.data : [];
    if (!data.length) throw new Error('data is required (non-empty array)');
    const opt = ['RAW', 'USER_ENTERED'].includes(args.valueInputOption) ? args.valueInputOption : 'USER_ENTERED';
    const r = await gFetch(`/spreadsheets/${id}/values:batchUpdate`, {
      method: 'POST',
      body: JSON.stringify({ valueInputOption: opt, data }),
    });
    return {
      totalUpdatedRows: r.totalUpdatedRows, totalUpdatedColumns: r.totalUpdatedColumns,
      totalUpdatedCells: r.totalUpdatedCells, totalUpdatedSheets: r.totalUpdatedSheets,
    };
  }
  if (name === 'add_sheet') {
    const id = encodeURIComponent(String(args.spreadsheetId || ''));
    const title = String(args.title || '').trim();
    if (!id || !title) throw new Error('spreadsheetId and title are both required');
    const properties = { title };
    if (Number.isInteger(args.index)) properties.index = args.index;
    if (Number.isInteger(args.rowCount) || Number.isInteger(args.columnCount)) {
      properties.gridProperties = {
        ...(Number.isInteger(args.rowCount) ? { rowCount: args.rowCount } : {}),
        ...(Number.isInteger(args.columnCount) ? { columnCount: args.columnCount } : {}),
      };
    }
    const r = await gFetch(`/spreadsheets/${id}:batchUpdate`, {
      method: 'POST',
      body: JSON.stringify({ requests: [{ addSheet: { properties } }] }),
    });
    const reply = r.replies?.[0]?.addSheet?.properties || {};
    return { sheetId: reply.sheetId, title: reply.title, index: reply.index };
  }
  if (name === 'delete_sheet') {
    const id = encodeURIComponent(String(args.spreadsheetId || ''));
    if (!id) throw new Error('spreadsheetId is required');
    if (!Number.isInteger(args.sheetId)) throw new Error('sheetId is required (integer)');
    await gFetch(`/spreadsheets/${id}:batchUpdate`, {
      method: 'POST',
      body: JSON.stringify({ requests: [{ deleteSheet: { sheetId: args.sheetId } }] }),
    });
    return { ok: true };
  }
  if (name === 'duplicate_sheet') {
    const id = encodeURIComponent(String(args.spreadsheetId || ''));
    if (!id) throw new Error('spreadsheetId is required');
    if (!Number.isInteger(args.sheetId)) throw new Error('sheetId is required (integer)');
    const dup = { sourceSheetId: args.sheetId };
    if (typeof args.newSheetName === 'string') dup.newSheetName = args.newSheetName;
    if (Number.isInteger(args.insertSheetIndex)) dup.insertSheetIndex = args.insertSheetIndex;
    const r = await gFetch(`/spreadsheets/${id}:batchUpdate`, {
      method: 'POST',
      body: JSON.stringify({ requests: [{ duplicateSheet: dup }] }),
    });
    const reply = r.replies?.[0]?.duplicateSheet?.properties || {};
    return { sheetId: reply.sheetId, title: reply.title, index: reply.index };
  }
  if (name === 'find_and_replace') {
    const id = encodeURIComponent(String(args.spreadsheetId || ''));
    if (!id) throw new Error('spreadsheetId is required');
    const find = String(args.find || '');
    if (!find) throw new Error('find is required');
    const { sheetId, range } = args;
    if (sheetId !== undefined && (!Number.isSafeInteger(sheetId) || sheetId < 0)) {
      throw new Error('sheetId must be a non-negative integer.');
    }
    const fr = {
      find,
      replacement: String(args.replacement ?? ''),
      matchCase: args.matchCase === true,
      matchEntireCell: args.matchEntireCell === true,
      searchByRegex: args.searchByRegex === true,
    };
    const signal = range === undefined ? undefined : AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    if (range !== undefined) {
      fr.range = await resolveFindReplaceRange(id, range, sheetId, signal);
    } else if (sheetId !== undefined) {
      fr.sheetId = sheetId;
    } else {
      fr.allSheets = true;
    }
    const r = await gFetch(`/spreadsheets/${id}:batchUpdate`, {
      method: 'POST',
      body: JSON.stringify({ requests: [{ findReplace: fr }] }),
      ...(signal ? { signal } : {}),
    });
    const reply = r.replies?.[0]?.findReplace || {};
    return {
      occurrencesChanged: reply.occurrencesChanged || 0,
      valuesChanged: reply.valuesChanged || 0,
      rowsChanged: reply.rowsChanged || 0,
      sheetsChanged: reply.sheetsChanged || 0,
    };
  }
  throw new Error(`Unknown tool: ${name}`);
}

async function main() {
  const server = new Server({ name: 'gsheets-rest', version: '0.1.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const { name, arguments: args = {} } = req.params;
    try {
      const result = await callTool(name, args || {});
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    } catch (err) {
      return { content: [{ type: 'text', text: (err && err.message) || String(err) }], isError: true };
    }
  });
  await server.connect(new StdioServerTransport());
}

module.exports = { TOOLS, callTool };

if (require.main === module) {
  main().catch((err) => {
    process.stderr.write(`gsheets-mcp-server fatal: ${err && err.message || err}\n`);
    process.exit(1);
  });
}
