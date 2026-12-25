import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';

const desktop = path.resolve(__dirname, '../../..');

describe('desktop app isolation', () => {
  it('no desktop source refers to the Server Agent tree, so the desktop app neither imports nor ships it', () => {
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) { if (entry.name !== 'node_modules') walk(full); }
        else if (/\.(ts|js|cjs|mjs|json)$/.test(entry.name) && /Server[\\/]agent[\\/]/.test(fs.readFileSync(full, 'utf8'))) {
          offenders.push(path.relative(desktop, full));
        }
      }
    };
    for (const dir of ['src', 'bin', 'scripts']) walk(path.join(desktop, dir));
    if (/Server[\\/]agent/.test(fs.readFileSync(path.join(desktop, 'package.json'), 'utf8'))) offenders.push('package.json');
    expect(offenders).toEqual([]);
  });
});
