import { checkNativeStderr } from '../../../fixtures/native-chromium-stderr';
import { it, expect } from 'vitest';
import { spawn } from 'node:child_process';
import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';

// The read-only DOCX render may recover once from a busy OfficeCLI resident.
function isExpectedOfficeRetry(line: string): boolean {
  return /^\[(?:\d{4}-\d{2}-\d{2} )?\d{2}:\d{2}:\d{2}\.\d+\]\s+\[info\]\s+\[\s*\(region-document\)\] retrying Office region view after resident delivery failure \{ format: 'docx', page: 1 \}$/.test(line);
}

it('classifies the exact read-only Office retry on console and disk', () => {
  const event = "[info]  [ (region-document)] retrying Office region view after resident delivery failure { format: 'docx', page: 1 }";
  const consoleLine = `[03:10:49.184] ${event}`;
  expect(isExpectedOfficeRetry(consoleLine)).toBe(true);
  expect(isExpectedOfficeRetry(`[2026-12-04 03:10:49.184] ${event}`)).toBe(true);
  for (const other of [consoleLine.replace('[info]', '[warn]'), consoleLine.replace('[info]', '[error]'),
    consoleLine.replace('region-document', 'other'), consoleLine.replace('delivery failure', 'unknown failure')]) {
    expect(isExpectedOfficeRetry(other)).toBe(false);
  }
});

it('binds real PDF/Word drafts, crop evidence and reference geometry through native account/conversation owners without a model', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'orkas-region-source-e2e-'));
  const env = { ...process.env, ORKAS_WORKSPACE_ROOT: root, ORKAS_TEST_DISABLE_LOG_DELIVERY: '0' };
  delete env.ELECTRON_RUN_AS_NODE;
  let child: ReturnType<typeof spawn> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
      child = spawn(require('electron') as string, [path.resolve(__dirname, '../../../fixtures/region-source-evidence.cjs')], {
        env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '', stderr = '';
      child.stdout!.on('data', chunk => { stdout += String(chunk); if (stdout.length > 64000) { child!.kill(); reject(new Error('Source evidence stdout limit')); } });
      child.stderr!.on('data', chunk => { stderr += String(chunk); if (stderr.length > 64000) { child!.kill(); reject(new Error('Source evidence stderr limit')); } });
      child.once('error', reject);
      child.once('close', code => resolve({ code: numberOrFailure(code), stdout, stderr }));
      timer = setTimeout(() => { child!.kill(); reject(new Error('Source evidence deadline')); }, 120_000);
    });
    await checkNativeStderr(result.stderr);
    expect(result.code).toBe(0);
    const lines = result.stdout.trim().split(/\r?\n/);
    const summaryLine = lines.filter(line => line.startsWith('{"sourceEvidence":'));
    expect(summaryLine).toHaveLength(1);
    const summary = JSON.parse(summaryLine[0]);
    expect(summary).toMatchObject({ sourceEvidence: true, formats: 2, originalBytesUnchanged: true,
      croppedEvidence: true, correctSource: true, accountDenied: true, originalReplacementIsolated: true, deletedOriginalReadable: true,
      fontReflowRejected: true, logSentinelDelivered: true, fullLogCoveragePassed: true });
    // Native module info logs are not silently discarded: every additional
    // stdout line must be an attributed informational line. Warn/error and
    // unclassified native output fail this case, even if assertions passed.
    const other = lines.filter(line => line !== summaryLine[0]);
    let seenInfo = false;
    for (const line of other) {
      if (isExpectedOfficeRetry(line)) continue;
      if (/^\[\d{2}:\d{2}:\d{2}\.\d+\]\s+\[info\]\s+\[\s*\((users|chats|chat_attachments|region-source-test)\)\]/.test(line)) seenInfo = true;
      else expect(seenInfo && /^(?:\s+|})/.test(line)).toBe(true);
    }
    expect(seenInfo).toBe(true);
    const logFiles = await fs.readdir(path.join(root, 'logs'));
    expect(logFiles.filter(name => name.endsWith('.log')).length).toBeGreaterThan(0);
    for (const name of logFiles.filter(name => name.endsWith('.log'))) {
      const content = await fs.readFile(path.join(root, 'logs', name), 'utf8');
      expect(content.length).toBeLessThan(64000);
      let record = false;
      for (const line of content.trim().split(/\r?\n/)) {
        if (isExpectedOfficeRetry(line)) continue;
        if (/^\[\d{4}-.*\]\s+\[info\]\s+\[\s*\((users|chats|chat_attachments|region-source-test)\)\]/.test(line)) record = true;
        else expect(record && /^(?:\s+|})/.test(line)).toBe(true);
      }
    }
  } finally {
    if (timer) clearTimeout(timer);
    child?.kill();
    await fs.rm(root, { recursive: true, force: true });
  }
}, 130_000);
function numberOrFailure(value: number | null): number { return value ?? -1; }
