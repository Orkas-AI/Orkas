'use strict';

const fs = require('node:fs');
const path = require('node:path');

const RETAIN_MS = 7 * 86_400_000;
const RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SUMMARY = 'attempt-summary.json';
const PRUNED = '.artifacts-pruned';

function pruneSuccessfulRuns(root, { currentOutput, limit = 64 } = {}) {
  const testResults = path.join(root, 'test-results');
  const results = path.join(testResults, 'e2e');
  const reports = path.join(root, 'playwright-report');
  // Treat only these two normal runner directories as managed. Check both
  // ancestors so a symlink or junction cannot redirect recursive deletion.
  if (![root, testResults, results].every(dir => fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory())) {
    return 0;
  }
  const currentId = currentOutput ? path.basename(currentOutput) : null;
  if (currentOutput && (!RUN_ID.test(currentId)
      || fs.realpathSync(path.dirname(currentOutput)) !== fs.realpathSync(results))) return 0;
  const reportsStat = fs.lstatSync(reports, { throwIfNoEntry: false });
  if (reportsStat && !reportsStat.isDirectory()) return 0;
  const cutoff = Date.now() - RETAIN_MS;
  let pruned = 0;
  for (const entry of fs.readdirSync(results, { withFileTypes: true })) {
    if (pruned >= limit) break;
    if (!entry.isDirectory() || !RUN_ID.test(entry.name)) continue;
    const run = path.join(results, entry.name);
    if (entry.name === currentId || [PRUNED, '.keep'].some(name => fs.existsSync(path.join(run, name)))) continue;
    const report = path.join(reports, entry.name);
    const reportStat = fs.lstatSync(report, { throwIfNoEntry: false });
    if (reportStat && (!reportStat.isDirectory() || reportStat.mtimeMs > cutoff || fs.existsSync(path.join(report, '.keep')))) {
      continue;
    }
    const summary = path.join(run, SUMMARY);
    const summaryStat = fs.lstatSync(summary, { throwIfNoEntry: false });
    if (!summaryStat?.isFile() || summaryStat.mtimeMs > cutoff) continue;
    let outcome;
    try {
      outcome = JSON.parse(fs.readFileSync(summary, 'utf8'));
    } catch (error) {
      if (error instanceof SyntaxError || error.code === 'ENOENT') continue;
      throw error;
    }
    if (outcome?.schemaVersion !== 1 || outcome.status !== 'passed'
        || !Number.isSafeInteger(outcome.executed) || outcome.executed < 1
        || outcome.firstAttemptPassed !== outcome.executed || outcome.retryRecovered !== 0 || outcome.finalFailed !== 0) continue;

    for (const name of fs.readdirSync(run)) {
      if (name !== SUMMARY && name !== PRUNED && name !== '.keep') {
        fs.rmSync(path.join(run, name), { recursive: true, force: true, maxRetries: 2, retryDelay: 100 });
      }
    }
    fs.rmSync(report, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 });
    fs.writeFileSync(path.join(run, PRUNED), '', { mode: 0o600 });
    pruned++;
  }
  return pruned;
}

module.exports = { pruneSuccessfulRuns };
