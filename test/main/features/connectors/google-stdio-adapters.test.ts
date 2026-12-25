import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

const requireCjs = createRequire(import.meta.url);

type Adapter = {
  TOOLS: Array<{ name: string }>;
  callTool: (name: string, args: Record<string, unknown>) => Promise<unknown>;
  _buildRawMessage?: (args: Record<string, unknown>) => { raw: string; threadId?: string };
};

function loadAdapter(file: string): Adapter {
  const full = path.join(process.cwd(), 'bin', file);
  delete requireCjs.cache[full];
  return requireCjs(full) as Adapter;
}

function jsonResponse(body: unknown, status = 200): { ok: boolean; status: number; text: () => Promise<string> } {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  };
}

function mockFetchOnce(body: unknown, status = 200): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async () => jsonResponse(body, status));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function decodeBase64Url(s: string): string {
  const padded = s.replace(/-/g, '+').replace(/_/g, '/');
  return Buffer.from(padded, 'base64').toString('utf8');
}

describe('Google stdio REST adapters', () => {
  beforeEach(() => {
    process.env.GOOGLE_ACCESS_TOKEN = 'test-access-token';
  });

  afterEach(() => {
    delete process.env.GOOGLE_ACCESS_TOKEN;
    vi.unstubAllGlobals();
  });

  it('exports tool metadata without starting the stdio server', () => {
    for (const file of [
      'gmail-mcp-server.cjs',
      'gcal-mcp-server.cjs',
      'gdocs-mcp-server.cjs',
      'gsheets-mcp-server.cjs',
      'gtasks-mcp-server.cjs',
      'google-workspace-mcp-server.cjs',
    ]) {
      const adapter = loadAdapter(file);
      expect(adapter.TOOLS.length).toBeGreaterThan(0);
      expect(typeof adapter.callTool).toBe('function');
    }
  });

  it('preserves Search Console sitemap data for URL-prefix and domain properties', async () => {
    const sitemap = { path: 'https://example.test/sitemap.xml', isPending: false, warnings: '0', errors: '0' };
    const fetchMock = mockFetchOnce({ sitemap: [sitemap] });
    const adapter = loadAdapter('gsearch-console-mcp-server.cjs');
    for (const siteUrl of ['https://example.test/', 'sc-domain:example.test']) {
      await expect(adapter.callTool('list_sitemaps', { siteUrl })).resolves.toMatchObject({ sitemaps: [sitemap] });
      expect(fetchMock).toHaveBeenLastCalledWith(
        `https://www.googleapis.com/webmasters/v3/sites/${encodeURIComponent(siteUrl)}/sitemaps`,
        expect.objectContaining({ headers: expect.objectContaining({ Authorization: 'Bearer test-access-token' }) }),
      );
    }
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('reports Search Console credential, permission and quota failures separately through real stdio', async () => {
    const marker = 'https://private-fixture.example.test/secret';
    const legacy = (reason: string) => ({ error: { message: marker, errors: [{ domain: 'global', reason }] } });
    const errorInfo = (domain: string, reason: string) => ({
      error: { message: marker, details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', domain, reason,
        metadata: { property: marker } }] },
    });
    const failures = [
      { status: 400, body: marker, code: 'E_BAD_INPUT', type: 'validation', hint: /parameters/i },
      { status: 401, body: JSON.stringify(legacy('authError')), code: 'E_TOOL_CALL_AUTH', type: 'auth', hint: /reconnect/i },
      { status: 403, body: JSON.stringify(legacy('insufficientPermissions')), code: 'E_TOOL_CALL_PERMISSION_DENIED', type: 'auth', hint: /access.*property/i },
      { status: 403, body: JSON.stringify(legacy('quotaExceeded')), code: 'E_TOOL_CALL_RATE_LIMIT', type: 'upstream', hint: /quota/i },
      { status: 403, body: JSON.stringify(errorInfo('googleapis.com', 'RATE_LIMIT_EXCEEDED')), code: 'E_TOOL_CALL_RATE_LIMIT', type: 'upstream', hint: /quota/i },
      { status: 403, body: JSON.stringify(errorInfo('googleapis.com', 'ACCESS_TOKEN_SCOPE_INSUFFICIENT')), code: 'E_TOOL_CALL_PERMISSION_DENIED', type: 'auth', hint: /access.*property/i },
      { status: 429, body: marker, code: 'E_TOOL_CALL_RATE_LIMIT', type: 'upstream', hint: /quota/i },
      { status: 403, body: JSON.stringify(errorInfo('lookalike.example.test', 'RATE_LIMIT_EXCEEDED')), code: 'E_TOOL_CALL_UPSTREAM', type: 'upstream', hint: /could not/i },
      { status: 403, body: JSON.stringify({ error: { errors: [{ reason: 'insufficientPermissions' }, { reason: 'quotaExceeded' }] } }), code: 'E_TOOL_CALL_UPSTREAM', type: 'upstream', hint: /could not/i },
      { status: 403, body: JSON.stringify({ ...legacy('quotaExceeded'), padding: 'x'.repeat(32 * 1024) }), code: 'E_TOOL_CALL_UPSTREAM', type: 'upstream', hint: /could not/i },
      { status: 504, body: marker, code: 'E_TOOL_CALL_TIMEOUT', type: 'timeout', hint: /timed out/i },
    ];
    const directory = await mkdtemp(path.join(tmpdir(), 'orkas-gsc-fixture-'));
    const preload = path.join(directory, 'fixture.cjs');
    const { Client } = requireCjs('@modelcontextprotocol/sdk/client/index.js');
    const { StdioClientTransport } = requireCjs('@modelcontextprotocol/sdk/client/stdio.js');
    const transport = new StdioClientTransport({
      command: process.env.ORKAS_TEST_NODE || process.execPath, stderr: 'pipe',
      args: ['--require', preload, path.join(process.cwd(), 'bin/gsearch-console-mcp-server.cjs')],
      env: { GOOGLE_ACCESS_TOKEN: 'fixture-credential', ORKAS_PROXY_MODE: 'direct', ELECTRON_RUN_AS_NODE: '1' },
    });
    const client = new Client({ name: 'gsc-contract-test', version: '1' }, { capabilities: {} });
    let stderr = '';
    transport.stderr?.on('data', (part: Buffer) => { stderr += part.toString(); });
    try {
      await writeFile(preload, `
        const replies = ${JSON.stringify([...failures.map(({ status, body }) => ({ status, body })),
          { status: 200, body: '{"sitemap":[{"path":"https://example.test/sitemap.xml"}]}' }])};
        global.fetch = async (url, init) => {
          if (url !== 'https://www.googleapis.com/webmasters/v3/sites/sc-domain%3Aexample.test/sitemaps'
              || init.headers.Authorization !== 'Bearer fixture-credential') throw new Error('Unexpected request');
          const reply = replies.shift();
          if (!reply) throw new Error('Unexpected retry');
          return new Response(reply.body, { status: reply.status });
        };
      `);
      await client.connect(transport);
      const call = () => client.callTool({ name: 'list_sitemaps', arguments: { siteUrl: 'sc-domain:example.test' } });
      for (const { code, hint } of failures) {
        const result = await call();
        expect(result).toMatchObject({ isError: true, _meta: { orkas: { errorCode: code } },
          content: [{ type: 'text', text: expect.stringMatching(hint) }] });
        expect(JSON.stringify(result)).not.toContain(marker);
      }
      const recovered = await call();
      expect(recovered.isError).toBeUndefined();
      expect(JSON.parse(recovered.content[0].text)).toEqual({ sitemaps: [{ path: 'https://example.test/sitemap.xml' }] });
    } finally {
      try {
        await client.close();
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
    expect(stderr).toBe('');
  }, 10_000);

  it('google workspace adapter aggregates service tools without starting the stdio server', () => {
    const adapter = loadAdapter('google-workspace-mcp-server.cjs');
    const names = adapter.TOOLS.map((t) => t.name);

    expect(new Set(names).size).toBe(names.length);
    expect(names).toContain('send_message');
    expect(names).toContain('list_events');
    expect(names).toContain('get_document');
    expect(names).toContain('read_sheet');
    expect(names).toContain('list_tasks');
  });

  it('gmail list_labels maps labels and sends the bearer token', async () => {
    const fetchMock = mockFetchOnce({ labels: [{ id: 'INBOX', name: 'Inbox', type: 'system' }] });
    const adapter = loadAdapter('gmail-mcp-server.cjs');

    await expect(adapter.callTool('list_labels', {})).resolves.toEqual({
      labels: [{ id: 'INBOX', name: 'Inbox', type: 'system' }],
    });
    expect(fetchMock).toHaveBeenCalledWith(
      'https://gmail.googleapis.com/gmail/v1/users/me/labels',
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer test-access-token' }),
      }),
    );
  });

  it('gmail encodes non-ASCII send bodies as MIME-safe base64 text', () => {
    const adapter = loadAdapter('gmail-mcp-server.cjs');
    const message = adapter._buildRawMessage?.({
      to: 'receiver@example.com',
      subject: '测试邮件',
      body: '你好，世界\n第二行',
      threadId: 'thread-1',
    });

    expect(message?.threadId).toBe('thread-1');
    const raw = decodeBase64Url(message?.raw || '');
    expect(raw).toContain('Subject: =?utf-8?B?5rWL6K+V6YKu5Lu2?=');
    expect(raw).toContain('Content-Type: text/plain; charset=UTF-8');
    expect(raw).toContain('Content-Transfer-Encoding: base64');

    const encodedBody = raw.split('\r\n\r\n')[1] || '';
    expect(encodedBody.split('\r\n').every((line) => line.length <= 76)).toBe(true);
    expect(Buffer.from(encodedBody.replace(/\r\n/g, ''), 'base64').toString('utf8')).toBe('你好，世界\n第二行');
  });

  it('calendar list_calendars maps calendarList items', async () => {
    mockFetchOnce({ items: [{ id: 'primary', summary: 'Work', primary: true, accessRole: 'owner', timeZone: 'UTC' }] });
    const adapter = loadAdapter('gcal-mcp-server.cjs');

    await expect(adapter.callTool('list_calendars', {})).resolves.toEqual({
      calendars: [{ id: 'primary', summary: 'Work', primary: true, accessRole: 'owner', timeZone: 'UTC' }],
    });
  });

  it('lists changes and cancellations by update time even when an event is far in the future', async () => {
    const updated = '2026-11-27T12:00:00Z';
    const fetchMock = mockFetchOnce({ items: [{ id: 'cancelled', status: 'cancelled', updated }], nextPageToken: 'next' });
    const adapter = loadAdapter('gcal-mcp-server.cjs');
    await expect(adapter.callTool('list_events', { updatedMin: updated, pageToken: 'resume' })).resolves.toMatchObject({
      events: [{ id: 'cancelled', status: 'cancelled', updated }], nextPageToken: 'next',
    });
    const url = new URL(fetchMock.mock.calls[0][0]);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      maxResults: '20', updatedMin: updated, showDeleted: 'true', orderBy: 'updated', pageToken: 'resume',
    });
  });

  it('docs create_document posts a title and returns document metadata', async () => {
    const fetchMock = mockFetchOnce({ documentId: 'doc-1', title: 'Spec' });
    const adapter = loadAdapter('gdocs-mcp-server.cjs');

    await expect(adapter.callTool('create_document', { title: 'Spec' })).resolves.toEqual({
      documentId: 'doc-1',
      title: 'Spec',
    });
    expect(fetchMock).toHaveBeenCalledWith(
      'https://docs.googleapis.com/v1/documents',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ title: 'Spec' }),
      }),
    );
  });

  it('sheets read_sheet encodes range and preserves values', async () => {
    const fetchMock = mockFetchOnce({ range: 'Sheet1!A1:B2', majorDimension: 'ROWS', values: [['A', 'B']] });
    const adapter = loadAdapter('gsheets-mcp-server.cjs');

    await expect(adapter.callTool('read_sheet', { spreadsheetId: 'sheet 1', range: 'Sheet1!A1:B2' })).resolves.toEqual({
      range: 'Sheet1!A1:B2',
      majorDimension: 'ROWS',
      values: [['A', 'B']],
    });
    expect(fetchMock.mock.calls[0][0]).toBe(
      'https://sheets.googleapis.com/v4/spreadsheets/sheet%201/values/Sheet1!A1%3AB2?valueRenderOption=FORMATTED_VALUE',
    );
  });

  it('bounds every Sheets JSON request with the 60 s timeout', async () => {
    const fetchMock = mockFetchOnce({ sheets: [], replies: [{ findReplace: {} }] });
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    try {
      const adapter = loadAdapter('gsheets-mcp-server.cjs');
      await adapter.callTool('read_sheet', { spreadsheetId: 'sheet', range: 'A1' });
      await adapter.callTool('list_sheets', { spreadsheetId: 'sheet' });
      await adapter.callTool('find_and_replace', { spreadsheetId: 'sheet', find: 'a', replacement: 'b' });
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(fetchMock.mock.calls.every(([, init]) => init?.signal instanceof AbortSignal)).toBe(true);
      expect(timeout.mock.calls).toEqual([[60_000], [60_000], [60_000]]);
    } finally { timeout.mockRestore(); }
  });

  describe('Sheets find and replace scopes', () => {
    const args = { spreadsheetId: 'workbook', find: 'before', replacement: 'after' };
    const gridProperties = { rowCount: 40, columnCount: 32 };
    const metadata = {
      sheets: [
        { properties: { sheetId: 0, index: 0, title: 'Hidden', hidden: true, gridProperties } },
        { properties: { sheetId: 81, index: 2, title: "O'Brien! FY", gridProperties } },
        { properties: { sheetId: 17, index: 1, title: 'OtherTab', gridProperties } },
        { properties: { sheetId: 99, index: 3, title: 'Sheet1', gridProperties } },
        { properties: { sheetId: 38, index: 4, title: 'B2', gridProperties } },
      ],
      namedRanges: [{ name: 'OtherTab', range: { sheetId: 81, startRowIndex: 2, endRowIndex: 4,
        startColumnIndex: 1, endColumnIndex: 3 } }],
    };
    const changes = { occurrencesChanged: 2, valuesChanged: 2, rowsChanged: 2, sheetsChanged: 1 };

    it('replaces only cells inside a named tab and rectangle', async () => {
      const cells = [
        { tab: 17, row: 1, column: 1, value: 'before' }, // B2
        { tab: 17, row: 3, column: 2, value: 'before' }, // C4
        { tab: 17, row: 0, column: 1, value: 'before' }, // B1
        { tab: 17, row: 4, column: 2, value: 'before' }, // C5
        { tab: 17, row: 2, column: 0, value: 'before' }, // A3
        { tab: 17, row: 2, column: 3, value: 'before' }, // D3
        { tab: 0, row: 1, column: 1, value: 'before' },
      ];
      const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
        if (!init.method || init.method === 'GET') {
          expect(new URL(url).pathname).toBe('/v4/spreadsheets/workbook');
          expect(new URL(url).searchParams.get('fields')).not.toMatch(/\bdata\b/);
          return jsonResponse(metadata);
        }
        expect([url, init.method]).toEqual(['https://sheets.googleapis.com/v4/spreadsheets/workbook:batchUpdate', 'POST']);
        const { requests: [{ findReplace: { range, find, replacement } }] } = JSON.parse(String(init.body));
        let count = 0;
        for (const cell of cells) {
          if (cell.tab !== range.sheetId || cell.value !== find) continue;
          if (cell.row < (range.startRowIndex ?? 0) || cell.row >= (range.endRowIndex ?? Infinity)) continue;
          if (cell.column < (range.startColumnIndex ?? 0) || cell.column >= (range.endColumnIndex ?? Infinity)) continue;
          cell.value = replacement;
          count++;
        }
        return jsonResponse({ replies: [{ findReplace: { ...changes, occurrencesChanged: count } }] });
      });
      vi.stubGlobal('fetch', fetchMock);
      const adapter = loadAdapter('gsheets-mcp-server.cjs');
      await expect(adapter.callTool('find_and_replace', { ...args, range: 'OtherTab!B2:C4' })).resolves.toEqual(changes);
      expect(cells.map(({ value }) => value)).toEqual(['after', 'after', 'before', 'before', 'before', 'before', 'before']);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it.each([
      [{ range: 'B2' }, { sheetId: 17, startRowIndex: 1, endRowIndex: 2, startColumnIndex: 1, endColumnIndex: 2 }],
      [{ range: "'B2'" }, { sheetId: 38 }],
      [{ sheetId: 81, range: "'O''Brien! FY'!$AA$5:AB" }, { sheetId: 81, startRowIndex: 4, startColumnIndex: 26, endColumnIndex: 28 }],
      [{ sheetId: 81, range: '1:2' }, { sheetId: 81, startRowIndex: 0, endRowIndex: 2 }],
      [{ range: 'OtherTab!A:B' }, { sheetId: 17, startColumnIndex: 0, endColumnIndex: 2 }],
      [{ range: "'OtherTab'" }, { sheetId: 17 }],
      [{ range: 'OtherTab' }, metadata.namedRanges[0].range],
      [{ range: 'Sheet1' }, { sheetId: 99 }],
    ])('sends the exact GridRange through Google Workspace for %j', async (scope, range) => {
      const fetchMock = mockFetchOnce(metadata)
        .mockResolvedValueOnce(jsonResponse(metadata))
        .mockResolvedValueOnce(jsonResponse({ replies: [{ findReplace: changes }] }));
      const adapter = loadAdapter('google-workspace-mcp-server.cjs');
      await expect(adapter.callTool('find_and_replace', { ...args, ...scope, matchCase: true, searchByRegex: true })).resolves.toEqual(changes);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({ requests: [{ findReplace: {
        find: args.find, replacement: args.replacement, matchCase: true, matchEntireCell: false, searchByRegex: true, range,
      } }] });
    });

    it.each([[{}, { allSheets: true }], [{ sheetId: 0 }, { sheetId: 0 }]])(
      'preserves explicit whole-tab or workbook behavior for %j', async (scope, expected) => {
        const fetchMock = mockFetchOnce({ replies: [{ findReplace: changes }] });
        const adapter = loadAdapter('gsheets-mcp-server.cjs');
        await expect(adapter.callTool('find_and_replace', { ...args, ...scope })).resolves.toEqual(changes);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ requests: [{ findReplace: {
          find: args.find, replacement: args.replacement, matchCase: false, matchEntireCell: false, searchByRegex: false, ...expected,
        } }] });
      },
    );

    it.each([
      [{ range: 'OtherTab!C4:B2' }, /range/i],
      [{ range: 'OtherTab!B2:C.4' }, /range/i],
      [{ range: 'OtherTab!B2:AG3' }, /range/i],
      [{ range: 'OtherTab!B0:C4' }, /range/i],
      [{ range: 'OtherTab!' }, /range/i],
      [{ range: '' }, /range/i],
      [{ range: 'Missing!B2:C4' }, /sheet|tab/i],
      [{ sheetId: 0, range: 'OtherTab!B2:C4' }, /sheetId/i],
      [{ sheetId: '17' }, /sheetId/i],
    ])('rejects %j without any write request', async (scope, message) => {
      const fetchMock = mockFetchOnce(metadata);
      const adapter = loadAdapter('gsheets-mcp-server.cjs');
      await expect(adapter.callTool('find_and_replace', { ...args, ...scope })).rejects.toThrow(message);
      expect(fetchMock.mock.calls.every(([, init]) => !init.method || init.method === 'GET')).toBe(true);
    });

    it('stops before writing when the target metadata cannot be read', async () => {
      const fetchMock = mockFetchOnce({ error: { message: 'unavailable' } }, 503);
      const adapter = loadAdapter('gsheets-mcp-server.cjs');
      await expect(adapter.callTool('find_and_replace', { ...args, range: 'OtherTab!B2:C4' })).rejects.toThrow(/503/);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0][1].method ?? 'GET').toBe('GET');
    });
  });

  it('tasks list_tasklists maps task list summaries', async () => {
    mockFetchOnce({ items: [{ id: 'tl-1', title: 'Today', updated: '2026-05-15T00:00:00Z' }] });
    const adapter = loadAdapter('gtasks-mcp-server.cjs');

    await expect(adapter.callTool('list_tasklists', {})).resolves.toEqual({
      tasklists: [{ id: 'tl-1', title: 'Today', updated: '2026-05-15T00:00:00Z' }],
    });
  });

  it('surfaces provider error messages with service and status', async () => {
    const cases: Array<[string, string, string, Record<string, unknown>]> = [
      ['gmail-mcp-server.cjs', 'Gmail API 403: denied', 'list_labels', {}],
      ['gcal-mcp-server.cjs', 'Calendar API 403: denied', 'list_calendars', {}],
      ['gdocs-mcp-server.cjs', 'Docs API 403: denied', 'create_document', { title: 'Spec' }],
      ['gsheets-mcp-server.cjs', 'Sheets API 403: denied', 'read_sheet', { spreadsheetId: 's1', range: 'A1' }],
      ['gtasks-mcp-server.cjs', 'Tasks API 403: denied', 'list_tasklists', {}],
    ];

    for (const [file, message, tool, args] of cases) {
      mockFetchOnce({ error: { message: 'denied' } }, 403);
      const adapter = loadAdapter(file);
      await expect(adapter.callTool(tool, args)).rejects.toThrow(message);
      vi.unstubAllGlobals();
    }
  });
});
