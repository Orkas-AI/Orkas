import { checkNativeStderr } from '../../../fixtures/native-chromium-stderr';
import { it, expect } from 'vitest';
import { spawn } from 'node:child_process';
import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';

it('renders a real multi-page Word with Electron/OfficeCLI, binds page crops and rejects a nonexistent page', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'orkas-region-word-e2e-'));
  const env = { ...process.env, ORKAS_WORKSPACE_ROOT: root };
  delete env.ELECTRON_RUN_AS_NODE;
  const executable = require('electron') as string;
  let child: ReturnType<typeof spawn> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
      child = spawn(executable, [path.resolve(__dirname, '../../../fixtures/region-word-evidence.cjs')], {
        env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '', stderr = '';
      child.stdout!.on('data', chunk => { stdout += String(chunk); if (stdout.length > 64000) { child!.kill(); reject(new Error('Word evidence stdout limit')); } });
      child.stderr!.on('data', chunk => { stderr += String(chunk); if (stderr.length > 64000) { child!.kill(); reject(new Error('Word evidence stderr limit')); } });
      child.once('error', reject);
      child.once('close', code => resolve({ code, stdout, stderr }));
      timer = setTimeout(() => { child!.kill(); reject(new Error('Word evidence deadline')); }, 120_000);
    });
    // All child streams must be classified, not silently ignored. The summary
    // contains only counts/dimensions/booleans; no document/private paths.
    await checkNativeStderr(result.stderr);
    expect(result.code).toBe(0);
    const lines = result.stdout.trim().split(/\r?\n/);
    expect(lines).toHaveLength(1);
    const summary = JSON.parse(lines[0]);
    expect(summary).toMatchObject({ ok: true, sourceUnchanged: true, cropOnly: true, differentPages: true, invalidPageRejected: true });
    expect(summary.pageCount).toBeGreaterThan(1);
  } finally {
    if (timer) clearTimeout(timer);
    child?.kill();
    await fs.rm(root, { recursive: true, force: true });
  }
}, 130_000);
