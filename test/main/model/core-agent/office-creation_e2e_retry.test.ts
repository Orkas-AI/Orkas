import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import AdmZip from 'adm-zip';
import * as engine from '../../../../src/main/features/office/office_engine';
import { createOfficeTools } from '../../../../src/main/model/core-agent/office-tools';

function creationReceipt(result: { content: string }) {
  const receipt = /<office-creation>(.+)<\/office-creation>/.exec(result.content)?.[1];
  expect(receipt).toBeDefined();
  return JSON.parse(receipt!);
}

// 2026-12-05 retest: a workbook rejected for a reference the engine could not
// find was reported as not retryable, and the user got no file. Real OfficeCLI
// (bundled for desktop macOS and Windows) certifies the rejection.
describe.skipIf(!['darwin', 'win32'].includes(process.platform))('Workbook creation after a missing-sheet rejection', () => {
  let workspace = '';
  let written: string[] = [];
  let commands: Array<{ verb: string; code: number }> = [];

  beforeEach(() => {
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-xlsx-retry-'));
    written = [];
    commands = [];
    const native = engine.runOfficeCli;
    vi.spyOn(engine, 'runOfficeCli').mockImplementation(async (args, opts) => {
      const output = await native(args, opts);
      commands.push({ verb: args[0], code: output.code });
      return output;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
  });

  function createXlsx() {
    const tool = createOfficeTools({ userId: 'office-retry-fixture', extraRoots: [workspace],
      creationStateDir: path.join(workspace, '.creation-state'),
      onFileWritten: file => { written.push(file); } }).find(candidate => candidate.name === 'create_xlsx');
    if (!tool) throw new Error('missing create_xlsx');
    return tool;
  }

  const rows = [['Month', 'Sales'], ['Jan', 120], ['Feb', 135], ['Mar', 150]];
  const input = (sheet: string) => ({ path: 'monthly.xlsx', preview: false, sheets: [{ name: 'Summary', rows,
    charts: [{ type: 'line', title: 'Sales', dataRange: `${sheet}!B1:B4`, categories: `${sheet}!A2:A4` }] }] });

  it('keeps a competing workbook created while the first native batch runs', async () => {
    const target = path.join(workspace, 'monthly.xlsx');
    const native = vi.mocked(engine.runOfficeCli).getMockImplementation()!;
    vi.mocked(engine.runOfficeCli).mockImplementation(async (args, opts) => {
      const result = await native(args, opts);
      if (args[0] === 'batch' && result.code === 0) fs.writeFileSync(target, 'independent');
      return result;
    });
    const result = await createXlsx().execute(input('Summary'), { workingDir: workspace, state: {} });
    expect(result.isError).toBeUndefined();
    expect(fs.readFileSync(target, 'utf8')).toBe('independent');
    const saved = path.join(workspace, 'monthly-2.xlsx');
    expect(written).toEqual([saved]);
    expect(fs.readFileSync(saved).subarray(0, 2).toString()).toBe('PK');
    expect(fs.readdirSync(workspace).sort()).toEqual(['.creation-state', 'monthly-2.xlsx', 'monthly.xlsx']);
  }, 90_000);

  it('allows one corrected attempt and publishes only the corrected workbook', async () => {
    const target = path.join(workspace, 'monthly.xlsx');
    const failed = await createXlsx().execute(input('Trend'), { workingDir: workspace, state: {} });
    expect(failed.isError).toBe(true);
    expect(failed.content).toMatch(/^E_OFFICE_BATCH_FAILED:/);
    expect(failed.content).toContain('not_found');
    const failure = creationReceipt(failed);
    expect(failure).toMatchObject({ attempt: 1, publication: 'not_published', retry_available: true });
    expect(fs.existsSync(target)).toBe(false);
    expect(written).toEqual([]);

    // A fresh factory (actor rebuild) still sees the one allowed correction.
    const unchanged = await createXlsx().execute({ ...input('Trend'), retry_of: failure.operation_id }, { workingDir: workspace, state: {} });
    expect(unchanged.content).toMatch(/^E_OFFICE_RETRY_NOT_ALLOWED:/);
    const corrected = await createXlsx().execute({ ...input('Summary'), retry_of: failure.operation_id }, { workingDir: workspace, state: {} });
    expect(corrected.isError, corrected.content).toBeUndefined();
    expect(creationReceipt(corrected)).toMatchObject({ operation_id: failure.operation_id, attempt: 2,
      publication: 'published', retry_available: false });
    expect(written).toEqual([target]);
    const chart = new AdmZip(fs.readFileSync(target)).getEntries()
      .find(entry => /^xl\/charts\/chart\d+\.xml$|^xl\/drawings\/charts\/chart\d+\.xml$/.test(entry.entryName));
    expect(chart?.getData().toString('utf8')).toMatch(/<c:f>'?Summary'?!\$B\$2:\$B\$4<\/c:f>/);

    // The correction is spent: neither a second retry nor a fresh create replaces the delivered file.
    const saved = fs.readFileSync(target);
    const calls = commands.length;
    expect((await createXlsx().execute({ ...input('Summary'), retry_of: failure.operation_id }, { workingDir: workspace, state: {} })).isError).toBe(true);
    expect((await createXlsx().execute(input('Summary'), { workingDir: workspace, state: {} })).isError).toBe(true);
    expect(commands).toHaveLength(calls);
    expect(fs.readFileSync(target)).toEqual(saved);
  }, 90_000);

  it('stops a real private workbook creation and explicitly recreates it at the original name', async () => {
    const target = path.join(workspace, 'monthly.xlsx');
    const controller = new AbortController();
    const native = vi.mocked(engine.runOfficeCli).getMockImplementation()!;
    vi.mocked(engine.runOfficeCli).mockImplementation(async (args, opts) => {
      const result = await native(args, opts);
      if (args[0] === 'batch' && opts.signal === controller.signal) {
        expect(result.code).toBe(0);
        controller.abort();
      }
      return result;
    });
    const stopped = await createXlsx().execute(input('Summary'), { workingDir: workspace, state: {}, signal: controller.signal });
    expect(stopped.isError).toBe(true);
    const receipt = creationReceipt(stopped);
    expect(receipt).toMatchObject({ attempt: 1, publication: 'not_published', retry_available: true });
    expect(fs.existsSync(target)).toBe(false);
    expect(written).toEqual([]);
    expect(commands.filter(command => command.verb === 'create')).toHaveLength(1);

    const recovered = await createXlsx().execute(input('Summary'), { workingDir: workspace, state: {} });
    expect(recovered.isError, recovered.content).toBeUndefined();
    expect(creationReceipt(recovered)).toMatchObject({ operation_id: receipt.operation_id, attempt: 2,
      publication: 'published', retry_available: false });
    expect(written).toEqual([target]);
    expect(fs.readdirSync(workspace).sort()).toEqual(['.creation-state', 'monthly.xlsx']);
    const chart = new AdmZip(fs.readFileSync(target)).getEntries()
      .find(entry => /^xl\/charts\/chart\d+\.xml$|^xl\/drawings\/charts\/chart\d+\.xml$/.test(entry.entryName));
    expect(chart?.getData().toString('utf8')).toMatch(/<c:f>'?Summary'?!\$B\$2:\$B\$4<\/c:f>/);
  }, 90_000);
});
