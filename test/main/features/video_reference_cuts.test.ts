import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, it, vi } from 'vitest';

import { inspectVideoReference } from '../../../src/main/features/video_studio';
import { bundledFfmpegPaths, bundledNodeExecutable } from '../../../src/main/util/bundled-runtime';

it('finds quiet changes between cards without splitting a flash, moving stripe or fade', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reference-cuts-'));
  try {
    vi.stubEnv('ORKAS_BUNDLED_NODE', bundledNodeExecutable() ?? process.execPath);
    const file = path.join(dir, 'cards.mp4');
    // Two low-contrast changes at 1 and 2 s, one strong cut at 3 s.
    const effects = [
      "geq=lum='if(between(N,56,68)*between(X,(N-56)*8,(N-56)*8+7),235,16)':cb=128:cr=128",
      "drawbox=w=iw/2:h=ih:color=0x383838:t=fill:enable='eq(n,10)+between(n,25,49)'",
      "drawbox=w=iw:h=ih:color=white:t=fill:enable='gte(n,75)'",
      'fade=t=out:st=3.4:d=1',
    ];
    execFileSync(bundledFfmpegPaths().ffmpeg!, ['-v', 'error', '-f', 'lavfi', '-i',
      'color=black:s=160x90:r=25:d=5', '-vf', effects.join(','), '-c:v', 'libx264', '-crf', '0', file],
      { timeout: 10_000 });
    const report = await inspectVideoReference({ inputAbsPath: file, compositionDirAbs: dir, readRoots: [dir], writeRoots: [dir] });
    expect(report).toMatchObject({ ok: true, shots: { cuts_sec: [1, 2, 3], count: 4 } });
  } finally {
    vi.unstubAllEnvs();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 20_000);
