import { createRequire } from 'node:module';
import { describe, expect, it, vi } from 'vitest';
import { OFFICIAL_API_ENTRIES } from '../../../../src/main/features/connectors/catalog-official-apis';

const require = createRequire(import.meta.url);

describe('Zoho Desk and Books official APIs', () => {
  it('matches every catalog action to the product-specific MCP tool', () => {
    const { toolsForProduct } = require('../../../../bin/zoho-business-mcp-server.cjs');
    for (const product of ['desk', 'books']) {
      const catalog = OFFICIAL_API_ENTRIES.find(entry => entry.id === `zoho-${product}`);
      expect(catalog?.oauth?.provider_id).toBe('zoho');
      expect(toolsForProduct(product).map((tool: { name: string }) => tool.name).sort())
        .toEqual([...(catalog?.allowed_tools ?? [])].sort());
    }
  });

  it('uses the authorized Desk region and the required organization header', async () => {
    const { createZohoClient } = require('../../../../bin/zoho-business-mcp-server.cjs');
    const fetch = vi.fn(async () => Response.json({ data: [] }));
    const call = createZohoClient('desk', 'ca', 'token', fetch);
    await call('list_ticket_threads', { org_id: '42', ticket_id: '123', from: 2, limit: 3 });
    expect(String((fetch.mock.calls[0] as unknown[])[0]))
      .toBe('https://desk.zohocloud.ca/api/v1/tickets/123/threads?from=2&limit=3');
    expect((fetch.mock.calls[0] as unknown[])[1]).toMatchObject({
      headers: { orgId: '42', Authorization: 'Zoho-oauthtoken token' }, redirect: 'error',
    });
    await expect(call('get_invoice', { org_id: '42', invoice_id: '123' })).rejects.toThrow('unknown_zoho_action');
    await expect(call('get_ticket', { ticket_id: '123' })).rejects.toThrow('invalid_zoho_arguments');
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('uses the Books query organization and rejects path and host injection', async () => {
    const { createZohoClient } = require('../../../../bin/zoho-business-mcp-server.cjs');
    const fetch = vi.fn(async () => Response.json({ code: 0, invoices: [] }));
    const call = createZohoClient('books', 'eu', 'token', fetch);
    await call('list_invoices', { org_id: '42', page: 2, per_page: 15 });
    expect(String((fetch.mock.calls[0] as unknown[])[0]))
      .toBe('https://www.zohoapis.eu/books/v3/invoices?organization_id=42&page=2&per_page=15');
    await expect(call('get_invoice', { org_id: '42', invoice_id: '../invoices' })).rejects.toThrow('invalid_zoho_arguments');
    expect(() => createZohoClient('books', 'https://other.example', 'token', fetch)).toThrow('invalid_zoho_region');
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('uses the published Desk ticket filter names and pagination', async () => {
    const { createZohoClient } = require('../../../../bin/zoho-business-mcp-server.cjs');
    const fetch = vi.fn(async () => Response.json({ data: [] }));
    const call = createZohoClient('desk', 'us', 'token', fetch);
    await call('list_tickets', {
      org_id: '42', departmentIds: ['1', '2'], assignee: 'Unassigned', status: 'On Hold', sortBy: '-createdTime',
    });
    const url = new URL(String((fetch.mock.calls[0] as unknown[])[0]));
    expect(Object.fromEntries(url.searchParams)).toEqual({
      limit: '25', departmentIds: '1,2', assignee: 'Unassigned', status: 'On Hold', sortBy: '-createdTime',
    });
  });
});
