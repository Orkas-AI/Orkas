import { createHash } from 'node:crypto';

export async function checkNativeStderr(stderr: string) {
  const { ELECTRON_MACOS_TASK_POLICY_WARNING_RE } = await import('../../scripts/model-eval-log-policy.mjs');
  for (const line of stderr.split(/\r?\n/).filter(Boolean)) {
    if (process.platform !== 'darwin' || !ELECTRON_MACOS_TASK_POLICY_WARNING_RE.test(line)) {
      const fixture = /^region-(?:source|word)-evidence: (?:unsupported_document|invalid_page|region_unlocatable|ERR_ASSERTION|AssertionError)$/.test(line);
      const chromium = /^\[\d+(?::\d+)?:\d{4}\/\d{6}\.\d+:ERROR:[^\]]*?([\w-]+\.cc:\d+)\]/.exec(line);
      const signature = createHash('sha256').update(line).digest('hex').slice(0, 12);
      throw new Error('Unexpected native stderr: ' + (fixture ? line : chromium?.[1] ?? 'unclassified') + ' [' + signature + ']');
    }
    console.warn('Native Chromium task policy warning retained for review');
  }
}
