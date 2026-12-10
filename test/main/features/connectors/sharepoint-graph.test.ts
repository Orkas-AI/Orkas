import { createRequire } from 'node:module';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const graphHost = 'https://graph.microsoft.com/v1.0';

function client(response: unknown = { value: [] }) {
  const { createSharePointClient } = require('../../../../bin/sharepoint-graph-mcp-server.cjs');
  const fetch = vi.fn(async (_url: URL, _init: RequestInit) => Response.json(response));
  return { call: createSharePointClient('fixture-token', fetch), fetch };
}

describe('SharePoint delegated Graph reads', () => {
  it('scopes file search to the selected SharePoint site and uses Graph search pagination', async () => {
    const { call, fetch } = client({ value: [{ hitsContainers: [{ hits: [], moreResultsAvailable: true }] }] });
    await expect(call('search_sharepoint', {
      query: 'annual report', entityType: 'driveItem', siteUrl: 'https://contoso.sharepoint.com/sites/Finance',
      offset: 20, limit: 10,
    })).resolves.toMatchObject({ value: [{ hitsContainers: [{ moreResultsAvailable: true }] }] });
    const [url, init] = fetch.mock.calls[0];
    expect(url.href).toBe(`${graphHost}/search/query`);
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({ requests: [{
      entityTypes: ['driveItem'], query: { queryString: '(annual report) path:"https://contoso.sharepoint.com/sites/Finance"' },
      from: 20, size: 10,
    }] });
    expect(new Headers(init.headers).get('Authorization')).toBe('Bearer fixture-token');
  });

  it('opens a SharePoint page and reads custom list fields using the v1.0 paths', async () => {
    const { call, fetch } = client();
    await call('get_page', { siteId: 'tenant.sharepoint.com,site-id,web-id', pageId: 'page-123' });
    await call('get_list_item', { siteId: 'site-123', listId: 'list-123', itemId: '42' });
    const [page, item] = fetch.mock.calls.map(([url]) => url);
    expect(decodeURIComponent(page.pathname)).toBe('/v1.0/sites/tenant.sharepoint.com,site-id,web-id/pages/page-123/microsoft.graph.sitePage');
    expect(page.searchParams.get('$expand')).toBe('canvasLayout');
    expect(item.href.split('?')[0]).toBe(`${graphHost}/sites/site-123/lists/list-123/items/42`);
    expect(item.searchParams.get('$expand')).toBe('fields');
  });

  it('returns the selected list or library delta cursor and only resumes that exact resource', async () => {
    const list = `${graphHost}/sites/site-123/lists/list-123/items/delta`;
    const drive = `${graphHost}/drives/drive-123/root/delta`;
    const next = `${list}?$skiptoken=fixture%2Bnext`;
    const { call, fetch } = client({ value: [{ id: '42' }], '@odata.nextLink': next });
    const listArgs = { siteId: 'site-123', listId: 'list-123' };
    await expect(call('read_list_changes', { ...listArgs, latest: true })).resolves.toMatchObject({ '@odata.nextLink': next });
    expect(fetch.mock.calls[0][0].href.split('?')[0]).toBe(list);
    expect(Object.fromEntries(fetch.mock.calls[0][0].searchParams)).toEqual({ '$top': '100', token: 'latest' });
    await call('read_list_changes', { ...listArgs, cursor: next });
    expect(fetch.mock.calls[1][0].href).toBe(next);
    const delta = `${drive}?token=fixture%2Bdelta`;
    fetch.mockResolvedValueOnce(Response.json({ value: [], '@odata.deltaLink': delta }));
    await call('read_library_changes', { driveId: 'drive-123', latest: true });
    expect(fetch.mock.calls[2][0].href.split('?')[0]).toBe(drive);
    expect(Object.fromEntries(fetch.mock.calls[2][0].searchParams)).toEqual({ '$top': '100', token: 'latest' });
    for (const cursor of [next.replace('list-123', 'other-list'), next.replace('graph.microsoft.com', 'other.example')]) {
      await expect(call('read_list_changes', { ...listArgs, cursor })).rejects.toThrow('invalid_graph_cursor');
    }
    expect(fetch).toHaveBeenCalledTimes(3);
    await expect(call('read_library_changes', { driveId: 'drive-123' })).rejects.toThrow('invalid_graph_cursor');
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it.each([
    [429, 'sharepoint_rate_limited', { errorCode: 'E_TOOL_CALL_RATE_LIMIT', httpStatus: 429, retryAfterMs: 12_000 }],
    [503, 'sharepoint_api_http_503', { errorCode: 'E_TOOL_CALL_UPSTREAM', httpStatus: 503, retryAfterMs: 12_000 }],
    [410, 'sharepoint_delta_cursor_expired', undefined],
  ] as const)('returns bounded Graph failure advice for a delta read with HTTP %i', async (status, error, meta) => {
    const { call, fetch } = client();
    const { sharePointToolHandler } = require('../../../../bin/sharepoint-graph-mcp-server.cjs');
    const handle = sharePointToolHandler(call);
    fetch.mockResolvedValueOnce(Response.json({ error: { message: 'private Graph error' } }, {
      status, headers: { 'Retry-After': '12' },
    }));
    await expect(handle({ params: { name: 'read_library_changes', arguments: { driveId: 'drive-123' } } })).resolves.toEqual({
      isError: true, content: [{ type: 'text', text: error }], ...(meta ? { _meta: { orkas: meta } } : {}),
    });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('does not send malformed identifiers, personal file searches, or unrecognized arguments', async () => {
    const { call, fetch } = client();
    await expect(call('get_site', { siteId: '../me' })).rejects.toThrow('invalid_sharepoint_arguments');
    await expect(call('search_sharepoint', { query: 'report', entityType: 'driveItem' })).rejects.toThrow('sharepoint_site_url_required');
    await expect(call('search_sharepoint', {
      query: 'report) OR (other', entityType: 'driveItem', siteUrl: 'https://contoso.sharepoint.com/sites/Finance',
    })).rejects.toThrow('invalid_sharepoint_arguments');
    await expect(call('list_lists', { siteId: 'site-123', expand: 'permissions' })).rejects.toThrow('invalid_sharepoint_arguments');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('downloads official file bytes to the host directory without forwarding Graph credentials', async () => {
    const { createSharePointClient } = require('../../../../bin/sharepoint-graph-mcp-server.cjs');
    const location = 'https://contoso.sharepoint.com/sites/Finance/download.aspx?ticket=fixture';
    const fileBytes = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0xff]);
    const fetch = vi.fn(async (_url: URL, _init: RequestInit) => Response.json({}));
    fetch.mockResolvedValueOnce(Response.json({ name: 'Budget.xlsx', size: fileBytes.length, file: {} }));
    fetch.mockResolvedValueOnce(new Response(null, { status: 302, headers: { Location: location } }));
    fetch.mockResolvedValueOnce(new Response(new Uint8Array(fileBytes)));
    const call = createSharePointClient('fixture-token', fetch);
    const dir = await mkdtemp(join(tmpdir(), 'orkas-graph-test-'));
    try {
      await expect(call('download_file', { driveId: 'drive-123', itemId: 'file-123' })).rejects.toThrow('sharepoint_attachment_directory_required');
      expect(fetch).not.toHaveBeenCalled();
      const result = await call('download_file', { driveId: 'drive-123', itemId: 'file-123' }, dir);
      expect(result).toMatchObject({ result: { ok: true, data: { saved_path: 'Budget.xlsx', size_bytes: fileBytes.length } } });
      expect(await readFile(join(dir, 'Budget.xlsx'))).toEqual(fileBytes);
      expect(fetch.mock.calls[2][0].href).toBe(location);
      expect(new Headers(fetch.mock.calls[2][1].headers).has('Authorization')).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
