#!/usr/bin/env node
require('./proxy-bootstrap.cjs');

const { z } = require('zod');
const { writeFile } = require('node:fs/promises');
const { isAbsolute, join } = require('node:path');
const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { ListToolsRequestSchema, CallToolRequestSchema } = require('@modelcontextprotocol/sdk/types.js');

const GRAPH = 'https://graph.microsoft.com';
const API_VERSION = '/v1.0';
const REQUEST_TIMEOUT_MS = 60_000;
const MAX_PAYLOAD_BYTES = 2 * 1024 * 1024;
const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const SHAREPOINT_HOST = /^[a-z0-9][a-z0-9-]*\.sharepoint\.com$/i;
const id = z.string().min(1).max(300).regex(/^[A-Za-z0-9_!,.\-]+$/).refine(s => s !== '.' && s !== '..');
const cursor = z.string().min(1).max(16_384).optional().describe('Exact nextLink or deltaLink returned by this operation for the same resource.');
const pageSize = z.number().int().min(1).max(100).optional().describe('Maximum requested items per page, when no cursor is provided.');
const page = { limit: pageSize, cursor };
const delta = { cursor, latest: z.boolean().optional().describe('Get a baseline cursor without enumerating existing items. Only for the first call.') };
const siteId = id.describe('Graph site identifier from a SharePoint search hit or site lookup.');
const driveId = id.describe('Graph drive identifier from a SharePoint document library.');
const listId = id.describe('Graph list identifier from a SharePoint site.');
const itemId = id.describe('Graph item identifier from the selected library or list.');

const site = ({ siteId }) => `/sites/${encodeURIComponent(siteId)}`;
const drive = ({ driveId }) => `/drives/${encodeURIComponent(driveId)}`;
const list = (params) => `${site(params)}/lists/${encodeURIComponent(params.listId)}`;
const file = (params) => `${drive(params)}/items/${encodeURIComponent(params.itemId)}`;
const endpoint = (base, suffix) => (params) => `${base(params)}${suffix}`;

function read(description, fields, path, options = {}) {
  return { description, schema: z.strictObject(fields), path, ...options };
}

const actions = {
  search_sharepoint: read('Search authorized SharePoint sites, lists, list items, libraries or files. For types other than site, supply the SharePoint site URL to constrain search.', {
    query: z.string().trim().min(1).max(500).regex(/^[^\u0000-\u001f"()\\]+$/u),
    entityType: z.enum(['site', 'list', 'listItem', 'drive', 'driveItem']),
    siteUrl: z.string().max(2048).optional(),
    offset: z.number().int().min(0).max(1000).optional(),
    limit: pageSize,
  }, () => '/search/query', { search: true }),
  get_site: read('Read a SharePoint site by Graph site ID.', { siteId }, site),
  list_libraries: read('List the document libraries in a SharePoint site.', { siteId, ...page }, endpoint(site, '/drives')),
  list_folder_children: read('List the root of a document library or the children of a selected folder.', {
    driveId, folderId: itemId.optional(), ...page,
  }, (params) => params.folderId ? `${drive(params)}/items/${encodeURIComponent(params.folderId)}/children` : `${drive(params)}/root/children`),
  get_file: read('Read the metadata of a file or folder including its user-accessible SharePoint URL.', { driveId, itemId }, file),
  read_file_text: read('Read a UTF-8 text file from a SharePoint library. This action accepts text, CSV, JSON and XML, with a 128 KiB response limit.', {
    driveId, itemId,
  }, endpoint(file, '/content'), { text: true }),
  download_file: read('Save a SharePoint file as an attachment in the current conversation. Maximum 20 MiB. Use the attachment to read Word, Excel, PowerPoint or PDF content.', {
    driveId, itemId,
  }, endpoint(file, '/content'), { download: true }),
  list_pages: read('List the modern pages in a SharePoint site.', { siteId, ...page }, endpoint(site, '/pages/microsoft.graph.sitePage')),
  get_page: read('Read a modern SharePoint page including its canvas layout and text web parts.', { siteId, pageId: id },
    (params) => `${site(params)}/pages/${encodeURIComponent(params.pageId)}/microsoft.graph.sitePage`, { expand: 'canvasLayout' }),
  list_lists: read('List the lists in a SharePoint site.', { siteId, ...page }, endpoint(site, '/lists')),
  get_list: read('Read the metadata of a selected SharePoint list.', { siteId, listId }, list),
  list_columns: read('List the column definitions of a SharePoint list.', { siteId, listId, ...page }, endpoint(list, '/columns')),
  list_items: read('List and read the field values of items in a SharePoint list.', { siteId, listId, ...page },
    endpoint(list, '/items'), { expand: 'fields' }),
  get_list_item: read('Read a SharePoint list item and its fields.', { siteId, listId, itemId },
    (params) => `${list(params)}/items/${encodeURIComponent(params.itemId)}`, { expand: 'fields' }),
  read_library_changes: read('Read changes in one document library using a Graph delta cursor.', { driveId, ...delta },
    endpoint(drive, '/root/delta'), { delta: true }),
  read_list_changes: read('Read changes in one SharePoint list using a Graph delta cursor.', { siteId, listId, ...delta },
    endpoint(list, '/items/delta'), { delta: true }),
};

const TOOLS = Object.entries(actions).map(([name, action]) => ({
  name, description: action.description, inputSchema: z.toJSONSchema(action.schema),
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
}));

function isSafeUrl(url) {
  return url.protocol === 'https:' && !url.port && !url.username && !url.password && !url.hash;
}

function graphCursor(cursorValue, expected) {
  try {
    const url = new URL(cursorValue);
    if (isSafeUrl(url) && url.origin === GRAPH && url.search &&
      decodeURIComponent(url.pathname) === decodeURIComponent(expected.pathname)) return url;
  } catch { /* Invalid cursor syntax or encoding. */ }
  throw new Error('invalid_graph_cursor');
}

function searchBody(params) {
  let queryString = params.query;
  if (params.siteUrl) {
    let url;
    try { url = new URL(params.siteUrl); } catch { throw new Error('invalid_sharepoint_site_url'); }
    if (!isSafeUrl(url) || !SHAREPOINT_HOST.test(url.hostname) || url.hostname.endsWith('-my.sharepoint.com') || url.search) {
      throw new Error('invalid_sharepoint_site_url');
    }
    queryString = `(${queryString}) path:"${url.href.replace(/\/$/, '')}"`;
  } else if (params.entityType !== 'site') {
    throw new Error('sharepoint_site_url_required');
  }
  return { requests: [{ entityTypes: [params.entityType], query: { queryString }, from: params.offset ?? 0, size: params.limit ?? 20 }] };
}

async function readBounded(response, limit) {
  if (Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel();
    throw new Error('sharepoint_response_too_large');
  }
  const reader = response.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const buffers = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw new Error('sharepoint_response_too_large');
      buffers.push(value);
    }
  } finally {
    await reader.cancel();
  }
  return Buffer.concat(buffers, size);
}

function graphError(status) {
  if (status === 401) return 'sharepoint_authorization_expired';
  if (status === 403) return 'sharepoint_access_denied';
  if (status === 404) return 'sharepoint_resource_not_found';
  if (status === 410) return 'sharepoint_delta_cursor_expired';
  if (status === 429) return 'sharepoint_rate_limited';
  return `sharepoint_api_http_${status}`;
}

function safeFilename(raw) {
  if (typeof raw !== 'string') throw new Error('sharepoint_invalid_file_metadata');
  const cleaned = raw.replace(/[/\\<>:"|?*\u0000-\u001f]/g, '_').trim().replace(/[. ]+$/, '');
  if (!cleaned || Buffer.byteLength(cleaned) > 240) throw new Error('sharepoint_invalid_filename');
  return /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(cleaned) ? '_' + cleaned : cleaned;
}

function activityRetryAfter(value) {
  if (!value || value.length > 64) return undefined;
  const interval = /^[0-9]+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  return Number.isSafeInteger(interval) ? Math.max(0, interval) : undefined;
}

async function readGraphJson(response, activityDelta = false) {
  if (!response.ok) {
    await response.body?.cancel();
    const error = new Error(graphError(response.status));
    if (activityDelta) {
      const status = response.status;
      const errorCode = status === 429 ? 'E_TOOL_CALL_RATE_LIMIT'
        : status === 403 ? 'E_TOOL_CALL_AUTH'
        : status === 408 || status === 504 ? 'E_TOOL_CALL_TIMEOUT'
        : [500, 502, 503].includes(status) ? 'E_TOOL_CALL_UPSTREAM' : undefined;
      if (errorCode) {
        const retryAfterMs = activityRetryAfter(response.headers.get('Retry-After'));
        error.activityFailure = { errorCode, httpStatus: status, ...(retryAfterMs === undefined ? {} : { retryAfterMs }) };
      }
    }
    throw error;
  }
  // Drive item metadata can carry a preauthenticated URL. Keep the normal webUrl and IDs.
  return JSON.parse((await readBounded(response, MAX_PAYLOAD_BYTES)).toString('utf8'),
    (key, value) => key === '@microsoft.graph.downloadUrl' ? undefined : value);
}

function createSharePointClient(token, fetchImpl = fetch) {
  return async function callTool(name, rawArgs = {}, attachmentDirectory) {
    if (!Object.hasOwn(actions, name)) throw new Error('unknown_sharepoint_action');
    if (!token) throw new Error('sharepoint_authorization_required');
    const action = actions[name];
    const parsed = action.schema.safeParse(rawArgs);
    if (!parsed.success) throw new Error('invalid_sharepoint_arguments');
    const params = parsed.data;
    const fileContent = action.text || action.download;
    if (action.download && (typeof attachmentDirectory !== 'string' || !isAbsolute(attachmentDirectory))) {
      throw new Error('sharepoint_attachment_directory_required');
    }
    if (params.cursor && (params.latest !== undefined || params.limit !== undefined)) throw new Error('invalid_sharepoint_arguments');
    const endpointUrl = new URL(API_VERSION + action.path(params), GRAPH);
    if (params.limit !== undefined && !action.search) endpointUrl.searchParams.set('$top', params.limit);
    if (action.delta && !params.cursor) endpointUrl.searchParams.set('$top', 100);
    if (params.latest) endpointUrl.searchParams.set('token', 'latest');
    if (action.expand) endpointUrl.searchParams.set('$expand', action.expand);
    const url = params.cursor ? graphCursor(params.cursor, endpointUrl) : endpointUrl;
    const init = {
      method: action.search ? 'POST' : 'GET',
      headers: { Authorization: `Bearer ${token}`, Accept: fileContent ? '*/*' : 'application/json' },
      redirect: 'manual',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    };
    if (action.search) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(searchBody(params));
    }
    let metadata;
    if (action.download) {
      metadata = await readGraphJson(await fetchImpl(new URL(API_VERSION + file(params), GRAPH), {
        ...init, headers: { ...init.headers, Accept: 'application/json' },
      }));
      if (!metadata.file || !Number.isSafeInteger(metadata.size) || metadata.size < 0) throw new Error('sharepoint_invalid_file_metadata');
      if (metadata.size > MAX_ATTACHMENT_BYTES) throw new Error('sharepoint_response_too_large');
    }
    let response = await fetchImpl(url, init);
    if (!fileContent) {
      const data = await readGraphJson(response, action.delta);
      if (action.delta) {
        for (const key of ['@odata.nextLink', '@odata.deltaLink']) {
          if (data?.[key] !== undefined) graphCursor(data[key], endpointUrl);
        }
      }
      return data;
    }
    if (response.status === 302) {
      const location = response.headers.get('location');
      await response.body?.cancel();
      let download;
      try { download = new URL(location); } catch { throw new Error('invalid_sharepoint_download_url'); }
      if (!isSafeUrl(download) || !SHAREPOINT_HOST.test(download.hostname)) throw new Error('invalid_sharepoint_download_url');
      response = await fetchImpl(download, { method: 'GET', redirect: 'manual', signal: init.signal });
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(graphError(response.status));
    }
    if (action.text) {
      const type = (response.headers.get('content-type') || '').split(';', 1)[0].toLowerCase();
      if (!type.startsWith('text/') && !['application/json', 'application/xml'].includes(type)) {
        await response.body?.cancel();
        throw new Error('sharepoint_unsupported_file_type');
      }
      return { text: new TextDecoder('utf-8', { fatal: true }).decode(await readBounded(response, 128 * 1024)) };
    }
    const contents = await readBounded(response, MAX_ATTACHMENT_BYTES);
    if (contents.length !== metadata.size) throw new Error('sharepoint_file_changed');
    const filename = safeFilename(metadata.name);
    await writeFile(join(attachmentDirectory, filename), contents, { flag: 'wx', mode: 0o600, signal: init.signal });
    return { result: { ok: true, data: { saved_path: filename, size_bytes: contents.length } } };
  };
}

function sharePointToolHandler(call) {
  return async ({ params }) => {
    try {
      const result = await call(params.name, params.arguments, params._meta?.['orkas/local-file-output-directory']);
      return { content: [{ type: 'text', text: JSON.stringify(result) }] };
    } catch (error) {
      const text = /^(?:invalid_(?:graph|sharepoint)_|sharepoint_|unknown_sharepoint_)[a-z0-9_]+$/.test(error?.message)
        ? error.message : 'sharepoint_request_failed';
      const errorCode = {
        sharepoint_authorization_expired: 'E_TOOL_CALL_AUTH',
        sharepoint_rate_limited: 'E_TOOL_CALL_RATE_LIMIT',
      }[text];
      const orkas = error?.activityFailure ?? (errorCode ? { errorCode } : undefined);
      return { isError: true, content: [{ type: 'text', text }], ...(orkas ? { _meta: { orkas } } : {}) };
    }
  };
}

async function main() {
  const call = createSharePointClient(process.env.SHAREPOINT_ACCESS_TOKEN);
  const server = new Server({ name: 'sharepoint-graph', version: '1.0.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));
  server.setRequestHandler(CallToolRequestSchema, sharePointToolHandler(call));
  await server.connect(new StdioServerTransport());
}

module.exports = { TOOLS, createSharePointClient, sharePointToolHandler };

if (require.main === module) main().catch(() => { process.exitCode = 1; });
