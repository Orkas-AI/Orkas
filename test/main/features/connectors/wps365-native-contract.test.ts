import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { findCatalogEntry } from '../../../../src/main/features/connectors/catalog';
import { wps365NativeAsset } from '../../../../src/main/features/connectors/wps365-manifest';
import { wps365McpArguments, wps365McpSchema } from '../../../../src/main/features/connectors/wps365-policy';
import { wps365ApplicationBound, wps365NativeEnvironment } from '../../../../src/main/features/connectors/wps365-runtime';

const contract = JSON.parse(readFileSync(new URL(
  '../../../fixtures/connectors/official-contracts/wps365-0.3.6.json', import.meta.url,
), 'utf8'));

describe('WPS 365 official CLI connector', () => {
  it('selects a pinned native release for macOS and Windows without installing an npm substitute', () => {
    expect(wps365NativeAsset('darwin', 'arm64')).toMatchObject({
      archive: 'wps365-cli-aarch64-apple-darwin.tar.gz',
      archiveSha256: '2605dab1a208327e3fc3b739d589c878ad17c7a22a133dd26171e76c6f81c08f',
    });
    expect(wps365NativeAsset('win32', 'x64')).toMatchObject({
      archive: 'wps365-cli-x86_64-pc-windows-gnu.zip',
      archiveSha256: 'a7837beef2a8cfc237861f553958d4f38cf61784aa675dd524b9cdbc6020e11d',
    });
    expect(wps365NativeAsset('darwin', 'ia32')).toBeUndefined();
  });

  it('executes a local delegated status command and requires both application fields', async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), 'orkas wps365 status '));
    try {
      // The local Node executable treats the first CLI argument as a script.
      writeFileSync(path.join(cwd, 'auth'), `
        if (JSON.stringify(process.argv.slice(2)) !== '["status","--output","json"]') process.exit(9);
        if (process.env.WPS365_AUTH !== 'delegated') process.exit(10);
        const status = process.env.ORKAS_WPS365_TEST_STATUS;
        process.stdout.write(status === 'invalid' ? 'invalid JSON' : JSON.stringify({
          client_id_configured: true, client_secret_configured: status === 'bound',
        }));
      `);
      const env = { ...wps365NativeEnvironment(cwd), ELECTRON_RUN_AS_NODE: '1' };
      const status = (value: string) => wps365ApplicationBound(process.execPath, cwd,
        { ...env, ORKAS_WPS365_TEST_STATUS: value });
      await expect(status('bound')).resolves.toBe(true);
      await expect(status('partial')).resolves.toBe(false);
      await expect(status('invalid')).rejects.toMatchObject({ code: 'local_cli_authorization_failed' });
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('keeps native parameter names and types but never grants application identity', () => {
    const schema = {
      type: 'object',
      properties: { 'drive-id': { type: 'string' }, token_type: { enum: ['delegated', 'app'] } },
      required: ['drive-id'],
      additionalProperties: false,
    };
    expect(wps365McpSchema(schema)).toEqual({ ...schema, properties: { 'drive-id': { type: 'string' } } });
    expect(wps365McpArguments({ 'drive-id': 'drive-1' })).toEqual({ 'drive-id': 'drive-1', token_type: 'delegated' });
    expect(() => wps365McpArguments({ 'drive-id': 'drive-1', token_type: 'app' })).toThrow('wps365_requires_delegated_identity');
    const exportSchema = wps365McpSchema({
      type: 'object', properties: { ...schema.properties, format: { type: 'string' }, 'internal-link': { type: 'boolean' } },
      required: ['format', 'internal-link'],
    }, 'airpage_export_get');
    expect(exportSchema?.properties).toEqual({
      'drive-id': { type: 'string' }, format: { type: 'string', enum: ['docx', 'pdf', 'json'] },
    });
    expect(exportSchema?.required).toEqual(['format']);
  });

  it('covers user-authorized business domains and assigns explicit confirmation to external effects', () => {
    const entry = findCatalogEntry('wps365');
    expect(entry?.local_cli).toMatchObject({ provider: 'wps365', package_version: '0.3.6' });
    expect(entry?.allowed_tools).toEqual(expect.arrayContaining([
      'user_me', 'drive_file_content_get', 'airpage_block_get', 'airsheet_data_get', 'dbsheet_record_search',
      'calendar_event_list', 'im_chat_list', 'mail_message_list', 'meeting_minute_transcript_get',
    ]));
    expect(entry?.tool_policies?.mail_draft_send).toMatchObject({ risk: 'H', confirmation: 'fresh' });
    expect(entry?.tool_policies?.drive_file_delete).toMatchObject({ risk: 'D', confirmation: 'destructive' });
    expect(entry?.tool_policies?.drive_link_open).toMatchObject({ risk: 'H', confirmation: 'fresh' });
    expect(entry?.tool_policies?.drive_link_close).toMatchObject({ risk: 'H', confirmation: 'fresh' });
    expect(entry?.tool_policies?.drive_file_download?.risk).toBe('R');
    expect(entry?.tool_policies?.airpage_export_create).toMatchObject({ risk: 'W', confirmation: 'preview' });
    expect(entry?.tool_policies?.airpage_export_get?.risk).toBe('R');
    expect(entry?.allowed_tools).not.toContain('auth_token');
    expect(entry?.allowed_tools).not.toEqual(expect.arrayContaining(['im_message_send']));
    expect(entry?.allowed_tools).not.toEqual(expect.arrayContaining(['im_chat_message_list']));
    expect(entry?.allowed_tools?.slice().sort()).toEqual(contract.delegatedTools);
  });

  it('keeps official field names and types for high-traffic document, calendar and spreadsheet tools', () => {
    for (const raw of Object.values(contract.tools) as Array<{ types: Record<string, string>; required: string[] }>) {
      const business = Object.fromEntries(Object.entries(raw.types).filter(([name]) => name !== 'token_type'));
      const properties = Object.fromEntries(Object.entries(raw.types).map(([name, type]) => [
        name, name === 'token_type' ? { type, enum: ['delegated', 'app'] } : { type },
      ]));
      const projected = wps365McpSchema({ type: 'object', properties, required: raw.required, additionalProperties: false })!;
      expect(projected.required).toEqual(raw.required);
      expect(projected.properties).toEqual(Object.fromEntries(Object.entries(business).map(([name, type]) => [name, { type }])));
    }
  });
});
