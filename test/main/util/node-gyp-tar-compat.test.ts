import * as fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const fromNodeGyp = createRequire(require.resolve('node-gyp/lib/install.js'));
const tar = require('tar');
const headerTar = fromNodeGyp('tar');

describe('node-gyp header installation with the locked tar runtime', () => {
  let root: string;
  let archive: string;
  let destination: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'orkas-node-headers-'));
    archive = path.join(root, 'headers.tgz');
    destination = path.join(root, 'installed');
    await fs.mkdir(destination);
    await fs.mkdir(path.join(root, 'release'));
    await fs.writeFile(path.join(root, 'release', 'node.h'), '#define NODE_FIXTURE 1\n');
    await fs.writeFile(path.join(root, 'release', 'README'), 'Not a header');
    await tar.create({ cwd: root, file: archive, gzip: true }, ['release/node.h', 'release/README']);
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it.each(['file', 'stream'])('installs only headers from the %s input', async (mode) => {
    const options = { cwd: destination, strip: 1, filter: (name: string) => name.endsWith('.h') };
    if (mode === 'file') {
      await headerTar.extract({ ...options, file: archive });
    } else {
      const bytes = await fs.readFile(archive);
      const chunks = [bytes.subarray(0, 9), bytes.subarray(9)];
      await pipeline(Readable.from(chunks), headerTar.extract(options));
    }

    expect(await fs.readdir(destination)).toEqual(['node.h']);
    expect(await fs.readFile(path.join(destination, 'node.h'), 'utf8')).toBe('#define NODE_FIXTURE 1\n');
  });

  it('reports an interrupted source and installs nothing when no payload arrived', async () => {
    const interrupted = new Error('fixture headers transfer interrupted');
    const source = Readable.from((async function* () {
      yield (await fs.readFile(archive)).subarray(0, 3);
      throw interrupted;
    })());

    await expect(pipeline(source, headerTar.extract({ cwd: destination }))).rejects.toBe(interrupted);
    expect(await fs.readdir(destination)).toEqual([]);
  });
});
