import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { expect, it } from 'vitest';

it('preserves first failures, recovery, all attempts and the failing exit through real Playwright workers', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-attempts-'));
  try {
    const output = path.join(root, 'results');
    const reporter = path.resolve('scripts/e2e-attempt-reporter.ts');
    fs.writeFileSync(path.join(root, 'playwright.config.cjs'), `module.exports = {
      testDir: __dirname, workers: 1, retries: 2, outputDir: ${JSON.stringify(output)},
      reporter: [['line'], [${JSON.stringify(reporter)}]] };`);
    fs.writeFileSync(path.join(root, 'attempt.spec.cjs'), `
      const { test, expect } = require(${JSON.stringify(require.resolve('@playwright/test'))});
      test('private customer stable', () => expect(true).toBe(true));
      test('private customer recovery', ({}, info) => expect(info.retry).toBeGreaterThan(0));
      test('private customer failure', () => expect(false).toBe(true));
      test('expected failure', () => { test.fail(); expect(false).toBe(true); });
      test.skip('platform skip', () => {});
    `);
    const result = spawnSync(process.env.ORKAS_TEST_NODE || process.execPath,
      ['scripts/run-e2e.cjs', 'test', '--config', path.join(root, 'playwright.config.cjs')],
      { encoding: 'utf8', timeout: 30_000, env: { ...process.env, NO_COLOR: '1' } });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.stderr).toBe('');
    expect(result.stdout).toContain('1 flaky');
    expect(result.stdout).toContain('[e2e-attempts]');
    const bytes = fs.readFileSync(path.join(output, 'attempt-summary.json'), 'utf8');
    const report = JSON.parse(bytes);
    expect(report).toMatchObject({ schemaVersion: 1, status: 'failed', selected: 5, executed: 4,
      firstAttemptPassed: 2, retryRecovered: 1, finalFailed: 1, skipped: 1, notRun: 0,
      firstAttemptPassRate: 0.5, retryRecoveryRate: 0.5 });
    expect(report.cases.map((row: any) => row.attempts.map((a: any) => a.status))).toEqual([
      ['passed'], ['failed', 'passed'], ['failed', 'failed', 'failed'], ['failed'], ['skipped'],
    ]);
    expect(bytes).not.toContain('private customer');
    expect(bytes).not.toContain(root);
    expect(report.durationMs).toBeGreaterThan(0);
    expect(report.cases[1].attempts[0]).toMatchObject({ retry: 0, expected: false });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}, 40_000);

it('keeps interrupted, skipped and unstarted work out of successful counts and empty rates unavailable', async () => {
  const { summarizeAttempts } = await import('../../../scripts/e2e-attempt-reporter');
  const test = (id: string, results: any[], expectedStatus = 'passed') => ({ id, results, expectedStatus });
  const suite = { allTests: () => [test('not-run', []), test('interrupted', [{ retry: 0, status: 'interrupted', duration: 2 }]),
    test('skipped', [{ retry: 0, status: 'skipped', duration: 0 }], 'skipped'),
    test('failure-then-skip', [{ retry: 0, status: 'failed', duration: 2 }, { retry: 1, status: 'skipped', duration: 0 }], 'skipped')] } as any;
  expect(summarizeAttempts(suite, { status: 'interrupted', duration: 2 } as any)).toMatchObject({
    firstAttemptPassed: 0, retryRecovered: 0, finalFailed: 2, skipped: 1, notRun: 1, executed: 2,
  });
  expect(summarizeAttempts({ allTests: () => [] } as any, { status: 'passed', duration: 0 } as any))
    .toMatchObject({ firstAttemptPassRate: null, retryRecoveryRate: null });
});

it('uses the default local and CI reporter registration without turning recovered tests into a new gate', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-default-attempts-'));
  try {
    const pc = process.cwd();
    fs.writeFileSync(path.join(root, 'playwright.config.ts'), `
      import base from ${JSON.stringify(path.join(pc, 'playwright.config.ts'))};
      export default { ...base, testDir: ${JSON.stringify(root)}, testMatch: '*.spec.cjs', retries: 1,
        outputDir: ${JSON.stringify(path.join(root, 'results'))},
        reporter: base.reporter.map(([name, options]) => [name.startsWith('.') ? ${JSON.stringify(pc)} + '/' + name : name,
          name === 'html' ? { ...options, outputFolder: ${JSON.stringify(path.join(root, 'html'))} } : options]) };
    `);
    fs.writeFileSync(path.join(root, 'recovery.spec.cjs'), `
      const { test, expect } = require(${JSON.stringify(require.resolve('@playwright/test'))});
      test('retry recovers', ({}, info) => expect(info.retry).toBe(1));
    `);
    for (const ci of ['', '1']) {
      const result = spawnSync(process.env.ORKAS_TEST_NODE || process.execPath,
        ['scripts/run-e2e.cjs', 'test', '--config', path.join(root, 'playwright.config.ts')],
        { encoding: 'utf8', timeout: 30_000, env: { ...process.env, CI: ci, NO_COLOR: '1' } });
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stderr).toBe('');
      expect(result.stdout).toContain('[e2e-attempts] first-pass=0/1 recovered=1');
      expect(JSON.parse(fs.readFileSync(path.join(root, 'results/attempt-summary.json'), 'utf8')))
        .toMatchObject({ status: 'passed', firstAttemptPassed: 0, retryRecovered: 1 });
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}, 60_000);

it('prunes expired clean-run attachments after a Playwright run and preserves failure and recovery evidence', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-e2e-retention-'));
  try {
    const ids = Array.from({ length: 7 }, (_, i) => `b000000${i}-0000-4000-8000-000000000000`);
    const results = path.join(root, 'test-results', 'e2e');
    const reports = path.join(root, 'playwright-report');
    const old = new Date(Date.now() - 8 * 86_400_000);
    for (const [i, id] of ids.entries()) {
      const run = path.join(results, id);
      const html = path.join(reports, id);
      if (i === 6) continue;
      fs.mkdirSync(run, { recursive: true });
      fs.mkdirSync(html, { recursive: true });
      fs.writeFileSync(path.join(run, 'trace.zip'), 'trace bytes');
      fs.writeFileSync(path.join(html, 'index.html'), 'report bytes');
      const summary = path.join(run, 'attempt-summary.json');
      if (i !== 4) {
        fs.writeFileSync(summary, JSON.stringify({ schemaVersion: 1, status: i === 2 ? 'failed' : 'passed',
          executed: 1, firstAttemptPassed: i === 5 ? 0 : 1, retryRecovered: i === 5 ? 1 : 0, finalFailed: i === 2 ? 1 : 0 }));
        if (i !== 1) fs.utimesSync(summary, old, old);
      }
      if (i === 3) fs.writeFileSync(path.join(html, '.keep'), '');
      fs.utimesSync(html, old, old);
    }
    const reporter = path.resolve('scripts/e2e-attempt-reporter.ts');
    fs.writeFileSync(path.join(root, 'playwright.config.cjs'), `module.exports = {
      testDir: __dirname, workers: 1, outputDir: ${JSON.stringify(path.join(results, ids[6]))},
      reporter: [['line'], [${JSON.stringify(reporter)}, { retentionRoot: __dirname }]] };`);
    fs.writeFileSync(path.join(root, 'retention.spec.cjs'), `
      const { test, expect } = require(${JSON.stringify(require.resolve('@playwright/test'))});
      test('a completed test', () => expect(true).toBe(true));
    `);
    const result = spawnSync(process.env.ORKAS_TEST_NODE || process.execPath,
      ['scripts/run-e2e.cjs', 'test', '--config', path.join(root, 'playwright.config.cjs')],
      { encoding: 'utf8', timeout: 30_000, env: { ...process.env, NO_COLOR: '1' } });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout).toContain('pruned artifacts from 1 expired successful runs');
    expect(fs.existsSync(path.join(reports, ids[0]))).toBe(false);
    expect(fs.existsSync(path.join(results, ids[0], 'trace.zip'))).toBe(false);
    expect(fs.existsSync(path.join(results, ids[0], 'attempt-summary.json'))).toBe(true);
    for (const id of ids.slice(1, 6)) {
      expect(fs.readFileSync(path.join(results, id, 'trace.zip'), 'utf8')).toBe('trace bytes');
      expect(fs.existsSync(path.join(reports, id, 'index.html'))).toBe(true);
    }
    expect(fs.existsSync(path.join(results, ids[6], 'attempt-summary.json'))).toBe(true);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}, 40_000);
