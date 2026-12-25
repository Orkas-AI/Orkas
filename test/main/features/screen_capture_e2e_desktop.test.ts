import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';

const require = createRequire(import.meta.url);

// A separate Electron process, a fresh user profile, and synthetic pixels.
// The fixture replaces OS enumeration, permission, settings and reveal APIs.
it('resumes a pending capture on the next launch, confirms a fresh selection and decodes a changing MP4', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capture-synthetic-'));
  const env: NodeJS.ProcessEnv = { ...process.env, ORKAS_WORKSPACE_ROOT: dir };
  delete env.ELECTRON_RUN_AS_NODE;
  const launch = (arg: string) =>
    promisify(execFile)(require('electron'), [path.resolve('test/main/features/screen_capture_smoke.cjs'), arg], {
      env,
      timeout: 50_000,
      maxBuffer: 256 * 1024,
    });
  try {
    expect((await launch('--prepare')).stdout).toContain('Ready for restart');
    expect((await launch('--resume')).stdout).toContain('Capture smoke passed');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}, 110_000);
