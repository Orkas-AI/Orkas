#!/usr/bin/env node
require('./proxy-bootstrap.cjs');

const { z } = require('zod');
const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { ListToolsRequestSchema, CallToolRequestSchema } = require('@modelcontextprotocol/sdk/types.js');

// Only these documented product endpoints may receive the regional OAuth access token.
const hosts = {
  desk: {
    us: 'desk.zoho.com', eu: 'desk.zoho.eu', in: 'desk.zoho.in', au: 'desk.zoho.com.au',
    jp: 'desk.zoho.jp', ca: 'desk.zohocloud.ca', sa: 'desk.zoho.sa', ae: 'desk.zoho.ae', sg: 'desk.zoho.sg',
  },
  books: {
    us: 'www.zohoapis.com', eu: 'www.zohoapis.eu', in: 'www.zohoapis.in', au: 'www.zohoapis.com.au',
    jp: 'www.zohoapis.jp', ca: 'www.zohoapis.ca', sa: 'www.zohoapis.sa', ae: 'www.zohoapis.ae',
  },
};
const id = z.string().regex(/^[0-9]{1,32}$/);
const org = { org_id: id.describe('Organization ID from the organization listing. Use the ID as a string.') };
const deskPage = {
  from: z.number().int().nonnegative().optional().describe('Zero-based offset.'),
  limit: z.number().int().min(1).max(100).default(25).describe('Number of records to fetch.'),
};
const booksPage = {
  page: z.number().int().positive().default(1).describe('One-based page number.'),
  per_page: z.number().int().min(1).max(200).default(25).describe('Number of records to fetch.'),
};
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const queryKeys = {
  desk: ['from', 'limit', 'departmentIds', 'assignee', 'status', 'sortBy'],
  books: ['page', 'per_page'],
};

function read(description, fields, path) {
  return { description, schema: z.strictObject(fields), path };
}

const desk = {
  list_organizations: read('List Zoho Desk organizations available to this connection.', {}, () => '/organizations'),
  list_ticket_threads: read('List conversations for a Zoho Desk ticket.', { ...org, ...deskPage, ticket_id: id },
    ({ ticket_id }) => `/tickets/${ticket_id}/threads`),
  get_ticket_thread: read('Read a thread in a Zoho Desk ticket.', { ...org, ticket_id: id, thread_id: id },
    ({ ticket_id, thread_id }) => `/tickets/${ticket_id}/threads/${thread_id}`),
};

const books = {
  list_organizations: read('List Zoho Books organizations and their IDs.', {}, () => '/organizations'),
};

function addResource(actions, page, { collection, singular, path = collection, label = collection, filters = {} }) {
  const idField = `${singular}_id`;
  actions[`list_${collection}`] = read(`List ${label} for an organization.`, { ...org, ...page, ...filters }, () => `/${path}`);
  actions[`get_${singular}`] = read(`Read one ${singular.replaceAll('_', ' ')} by ID.`,
    { ...org, [idField]: id }, args => `/${path}/${args[idField]}`);
}

for (const resource of [
  {
    collection: 'tickets', singular: 'ticket',
    filters: {
      departmentIds: z.array(id).min(1).max(10).optional().describe('Department IDs to include.'),
      assignee: z.union([id, z.literal('Unassigned')]).optional().describe('Agent ID or Unassigned.'),
      status: z.string().trim().min(1).max(100).optional(),
      sortBy: z.enum(['createdTime', '-createdTime', 'responseDueDate', '-responseDueDate',
        'customerResponseTime', '-customerResponseTime']).optional(),
    },
  },
  { collection: 'contacts', singular: 'contact' },
  { collection: 'accounts', singular: 'account' },
  { collection: 'departments', singular: 'department' },
  { collection: 'agents', singular: 'agent' },
]) addResource(desk, deskPage, resource);

for (const resource of [
  { collection: 'contacts', singular: 'contact' },
  { collection: 'items', singular: 'item' },
  { collection: 'invoices', singular: 'invoice' },
  { collection: 'estimates', singular: 'estimate' },
  { collection: 'bills', singular: 'bill' },
  { collection: 'customer_payments', singular: 'payment', path: 'customerpayments', label: 'customer payments' },
]) addResource(books, booksPage, resource);

function actionsForProduct(product) {
  if (product === 'desk') return desk;
  if (product === 'books') return books;
  throw new Error('invalid_zoho_product');
}

function toolsForProduct(product) {
  return Object.entries(actionsForProduct(product)).map(([name, action]) => ({
    name,
    description: action.description,
    inputSchema: z.toJSONSchema(action.schema, { io: 'input' }),
    annotations: { readOnlyHint: true, openWorldHint: true },
  }));
}

async function readJson(response) {
  if (!response.body) return null;
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) throw new Error('zoho_response_too_large');
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function createZohoClient(product, region, token, fetchImpl = globalThis.fetch) {
  const actions = actionsForProduct(product);
  if (!Object.hasOwn(hosts[product], region)) throw new Error('invalid_zoho_region');
  if (typeof token !== 'string' || !token.trim()) throw new Error('zoho_authorization_required');
  const base = `https://${hosts[product][region]}${product === 'desk' ? '/api/v1' : '/books/v3'}`;

  return async function call(name, rawArgs) {
    if (!Object.hasOwn(actions, name)) throw new Error('unknown_zoho_action');
    const action = actions[name];
    const parsed = action.schema.safeParse(rawArgs ?? {});
    if (!parsed.success) throw new Error('invalid_zoho_arguments');
    const { org_id, ...args } = parsed.data;
    const url = new URL(base + action.path(args));
    const headers = { Accept: 'application/json', Authorization: `Zoho-oauthtoken ${token}` };
    if (org_id) {
      if (product === 'desk') headers.orgId = org_id;
      else url.searchParams.set('organization_id', org_id);
    }
    for (const key of queryKeys[product]) {
      const value = args[key];
      if (value !== undefined) url.searchParams.set(key, Array.isArray(value) ? value.join(',') : String(value));
    }

    const response = await fetchImpl(url, { headers, redirect: 'error', signal: AbortSignal.timeout(60_000) });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      if (response.status === 401) throw new Error('zoho_authorization_expired');
      if (response.status === 429) throw new Error('zoho_rate_limited');
      throw new Error(`zoho_api_http_${response.status}`);
    }
    if (response.status === 204) return { data: [] };
    const result = await readJson(response);
    if (product === 'books' && result?.code !== 0) throw new Error('zoho_api_request_rejected');
    return result;
  };
}

async function main() {
  const product = process.argv[2];
  const call = createZohoClient(product, process.env.ZOHO_REGION, process.env.ZOHO_ACCESS_TOKEN);
  const server = new Server({ name: `zoho-${product}`, version: '1.0.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: toolsForProduct(product) }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    try {
      const result = await call(params.name, params.arguments);
      return { content: [{ type: 'text', text: JSON.stringify(result) }] };
    } catch (error) {
      const text = /^(?:invalid_zoho_|zoho_|unknown_zoho_)[a-z0-9_]+$/.test(error?.message)
        ? error.message : 'zoho_request_failed';
      const errorCode = {
        zoho_authorization_expired: 'E_TOOL_CALL_AUTH',
        zoho_rate_limited: 'E_TOOL_CALL_RATE_LIMIT',
      }[text];
      return { isError: true, content: [{ type: 'text', text }], ...(errorCode ? { _meta: { orkas: { errorCode } } } : {}) };
    }
  });
  await server.connect(new StdioServerTransport());
}

module.exports = { toolsForProduct, createZohoClient };

if (require.main === module) main().catch(() => { process.exitCode = 1; });
