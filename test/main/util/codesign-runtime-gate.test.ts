import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as crypto from 'node:crypto';
import { createRequire } from 'node:module';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const require = createRequire(import.meta.url);
const afterPack = require('../../../scripts/codesign-adhoc.cjs') as ((context: any) => Promise<void>) & {
  __test: {
    pruneBetterSqlite3BuildArtifacts(nodeModules: string): void;
    verifyOnnxRuntimePackage(pkgDir: string, platform: string, arch: string, verified: string[]): void;
  };
};

let tmpDir: string;

async function removeFixtureTree(root: string): Promise<void> {
  const deadline = Date.now() + (process.platform === 'win32' ? 15_000 : 2_000);
  let lastError: unknown;
  do {
    try {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (process.platform !== 'win32' || !['EPERM', 'EBUSY', 'ENOTEMPTY'].includes(String(code))) throw err;
      lastError = err;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  } while (Date.now() < deadline);
  throw lastError;
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-afterpack-'));
  fs.cpSync(path.join(process.cwd(), 'resources/xls-reader'), path.join(tmpDir, 'resources/xls-reader'), { recursive: true });
});

afterEach(async () => {
  // A full Windows run can leave Defender scanning the synthetic PE/runtime
  // fixture briefly after validation. Retry this suite-owned temp tree instead
  // of turning delayed handle release into a packaging-gate failure.
  await removeFixtureTree(tmpDir);
});

const RUNTIME_SIZES: Record<'python' | 'uv' | 'node', number> = { python: 101, uv: 202, node: 303 };

it('serializes ONNX gate receipts with portable separators without relaxing the architecture boundary', () => {
  const root = path.join(tmpDir, 'onnx-receipt');
  const binary = path.join(root, 'bin', 'napi-v3', 'win32', 'x64', 'onnxruntime_binding.node');
  fs.mkdirSync(path.dirname(binary), { recursive: true });
  fs.writeFileSync(binary, 'fixture binding');
  const verified: string[] = [];
  afterPack.__test.verifyOnnxRuntimePackage(root, 'win32', 'x64', verified);
  expect(verified).toEqual(['bin/napi-v3/win32/x64']);
  fs.mkdirSync(path.join(root, 'bin', 'napi-v3', 'win32', 'arm64'));
  expect(() => afterPack.__test.verifyOnnxRuntimePackage(root, 'win32', 'x64', [])).toThrow(/unexpected onnxruntime arch arm64/);
});

function writeEntrypointPayload(): string {
  const require = createRequire(import.meta.url);
  const gate = require('../../../bin/packaged-entrypoint-gate.cjs') as {
    PACKAGED_BIN_ENTRYPOINTS: readonly string[];
    PACKAGED_BIN_HELPERS: readonly string[];
    PACKAGED_JS_LOADER_FILES: readonly { packageName: string; entry: string }[];
    PACKAGED_MCP_RUNTIME_FILES: readonly {
      lockPath: string;
      packagedPath?: string;
      packageName: string;
      entries: readonly string[];
    }[];
  };
  const pcRoot = path.join(tmpDir, 'entrypoint-fixture');
  const binRoot = path.join(pcRoot, 'bin');
  fs.mkdirSync(binRoot, { recursive: true });
  for (const name of gate.PACKAGED_BIN_ENTRYPOINTS) {
    fs.copyFileSync(path.join(process.cwd(), 'bin', name), path.join(binRoot, name));
  }
  for (const name of gate.PACKAGED_BIN_HELPERS) {
    fs.copyFileSync(path.join(process.cwd(), 'bin', name), path.join(binRoot, name));
  }
  const lock = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'package-lock.json'), 'utf8'));
  for (const spec of gate.PACKAGED_JS_LOADER_FILES) {
    const packageDir = path.join(pcRoot, 'node_modules', ...spec.packageName.split('/'));
    const entry = path.join(packageDir, ...spec.entry.split('/'));
    fs.mkdirSync(path.dirname(entry), { recursive: true });
    fs.writeFileSync(path.join(packageDir, 'package.json'), JSON.stringify({
      name: spec.packageName,
      version: lock.packages[`node_modules/${spec.packageName}`].version,
    }));
    fs.writeFileSync(entry, 'module.exports = {};\n');
  }
  for (const spec of gate.PACKAGED_MCP_RUNTIME_FILES) {
    const sourceDir = path.join(process.cwd(), ...spec.lockPath.split('/'));
    const packageDir = path.join(pcRoot, ...(spec.packagedPath || spec.lockPath).split('/'));
    fs.mkdirSync(path.dirname(packageDir), { recursive: true });
    fs.cpSync(sourceDir, packageDir, { recursive: true });
    if (spec.packageName === '@modelcontextprotocol/sdk') {
      // Match electron-builder's flattened packaged layout so the post-pack
      // smoke cannot fall back to SDK-nested source dependencies.
      fs.rmSync(path.join(packageDir, 'node_modules'), { recursive: true, force: true });
    }
  }
  return pcRoot;
}

function windowsPe(): Buffer {
  const buf = Buffer.alloc(0x100);
  buf.write('MZ', 0, 'ascii');
  buf.writeUInt32LE(0x80, 0x3c);
  buf.write('PE\0\0', 0x80, 'ascii');
  buf.writeUInt16LE(0x8664, 0x84);
  return buf;
}

function fileRecord(bytes: Buffer): { bytes: number; sha256: string } {
  return {
    bytes: bytes.length,
    sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
  };
}

function whisperFixture(key: string): { contract: any; files: Record<string, Buffer> } {
  const files = {
    'bin/whisper-cli.exe': windowsPe(),
    'bin/vcruntime140.dll': windowsPe(),
    'models/ggml-base-q5_1.bin': Buffer.from('test multilingual whisper model'),
    'LICENSE.whisper.cpp': Buffer.from('test whisper license'),
    'LICENSE.model': Buffer.from('test model license'),
  };
  return {
    files,
    contract: {
      schema: 1,
      version: 'test-whisper',
      model: { name: 'base-q5_1', relativePath: 'models/ggml-base-q5_1.bin', ...fileRecord(files['models/ggml-base-q5_1.bin']) },
      licenses: {
        'LICENSE.whisper.cpp': fileRecord(files['LICENSE.whisper.cpp']),
        'LICENSE.model': fileRecord(files['LICENSE.model']),
      },
      targets: {
        [key]: {
          files: { 'bin/whisper-cli.exe': { ...fileRecord(files['bin/whisper-cli.exe']), executable: true } },
          appLocalFiles: { 'bin/vcruntime140.dll': fileRecord(files['bin/vcruntime140.dll']) },
        },
      },
    },
  };
}

function vcFixture(key: string): { contract: any; files: Record<string, Buffer> } {
  const files = { 'vcruntime140.dll': windowsPe() };
  return {
    files,
    contract: {
      schema: 1,
      version: 'test-vc',
      platformKey: key,
      source: { sha256: 'test-vc-source' },
      files: Object.fromEntries(Object.entries(files).map(([name, bytes]) => [name, fileRecord(bytes)])),
    },
  };
}

function writeVcRuntime(key: string, fixture: ReturnType<typeof vcFixture>): void {
  const dir = path.join(tmpDir, 'resources', 'runtime', 'vc', key);
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, bytes] of Object.entries(fixture.files)) {
    fs.writeFileSync(path.join(dir, name), bytes);
    fs.writeFileSync(path.join(tmpDir, name), bytes);
  }
  fs.writeFileSync(path.join(dir, 'NOTICE.txt'), 'test notice\n');
  fs.writeFileSync(path.join(dir, '.orkas-vc-runtime.json'), JSON.stringify({
    schema: fixture.contract.schema,
    platformKey: key,
    version: fixture.contract.version,
    sourceSha256: fixture.contract.source.sha256,
    files: Object.fromEntries(Object.entries(fixture.files).map(([name, bytes]) => [name, fileRecord(bytes)])),
  }, null, 2));
}

function writeWhisperRuntime(key: string, fixture: ReturnType<typeof whisperFixture>): void {
  const dir = path.join(tmpDir, 'resources', 'runtime', 'whisper', key);
  for (const [relativePath, bytes] of Object.entries(fixture.files)) {
    const file = path.join(dir, ...relativePath.split('/'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, bytes);
  }
  fs.writeFileSync(path.join(dir, 'NOTICE.txt'), 'test notice\n');
  fs.writeFileSync(path.join(dir, '.orkas-whisper-ready.json'), JSON.stringify({
    schema: fixture.contract.schema,
    platformKey: key,
    version: fixture.contract.version,
    model: fixture.contract.model.name,
    files: Object.fromEntries(Object.entries(fixture.files).map(([name, bytes]) => [name, fileRecord(bytes)])),
  }, null, 2));
}

function writeRuntime(kind: 'python' | 'uv' | 'node', key: string, executable: string): void {
  const dir = path.join(tmpDir, 'resources', 'runtime', kind, key);
  const exe = path.join(dir, ...executable.split('/'));
  fs.mkdirSync(path.dirname(exe), { recursive: true });
  fs.writeFileSync(exe, windowsPe());
  if (kind === 'python') {
    const scriptsDir = path.join(path.dirname(exe), 'Scripts');
    fs.mkdirSync(scriptsDir, { recursive: true });
    for (const name of ['pip', 'pip3', 'pip3.12']) {
      fs.writeFileSync(path.join(scriptsDir, `${name}.cmd`), '@echo off\r\n');
    }
  } else if (kind === 'uv') {
    fs.writeFileSync(path.join(path.dirname(exe), 'uvx.exe'), windowsPe());
  } else if (kind === 'node') {
    // The gate verifies npm/npx companions live next to the node executable.
    fs.writeFileSync(path.join(path.dirname(exe), 'npm.cmd'), '');
    fs.writeFileSync(path.join(path.dirname(exe), 'npx.cmd'), '');
  }
  fs.writeFileSync(path.join(dir, '.orkas-runtime.json'), JSON.stringify({
    schema: 1,
    kind,
    platformKey: key,
    version: `test-${kind}`,
    source: 'test',
    release: 'test',
    asset: `${kind}.zip`,
    sha256: `${kind}-sha`,
    size: RUNTIME_SIZES[kind],
  }, null, 2));
}

function writeManifest(key: string): void {
  const runtimeRoot = path.join(tmpDir, 'resources', 'runtime');
  fs.mkdirSync(runtimeRoot, { recursive: true });
  fs.writeFileSync(path.join(runtimeRoot, 'manifest.json'), JSON.stringify({
    schema: 1,
    python: {
      version: 'test-python',
      source: 'test',
      release: 'test',
      assets: {
        [key]: {
          name: 'python.zip',
          url: 'https://example.invalid/python.zip',
          sha256: 'python-sha',
          size: 101,
          archive: 'zip',
          executable: 'python/python.exe',
        },
      },
    },
    uv: {
      version: 'test-uv',
      source: 'test',
      release: 'test',
      assets: {
        [key]: {
          name: 'uv.zip',
          url: 'https://example.invalid/uv.zip',
          sha256: 'uv-sha',
          size: 202,
          archive: 'zip',
          executable: 'uv.exe',
        },
      },
    },
    node: {
      version: 'test-node',
      source: 'test',
      release: 'test',
      assets: {
        [key]: {
          name: 'node.zip',
          url: 'https://example.invalid/node.zip',
          sha256: 'node-sha',
          size: 303,
          archive: 'zip',
          executable: 'node.exe',
        },
      },
    },
  }, null, 2));
}

function writeFfmpegRuntime(key: string): void {
  const dir = path.join(tmpDir, 'resources', 'runtime', 'ffmpeg', key);
  fs.mkdirSync(dir, { recursive: true });
  const binaries = { ffmpeg: windowsPe(), ffprobe: windowsPe() };
  for (const [name, bytes] of Object.entries(binaries)) {
    fs.writeFileSync(path.join(dir, `${name}.exe`), bytes);
  }
  fs.writeFileSync(path.join(dir, 'NOTICE.txt'), 'test notice\n');
  fs.writeFileSync(path.join(dir, '.orkas-ffmpeg-ready.json'), JSON.stringify({
    schema: 1,
    platformKey: key,
    verification: 'pinned-sha256',
    capabilities: ['libass', 'ass', 'subtitles'],
    binaries: Object.fromEntries(Object.entries(binaries).map(([name, bytes]) => [name, {
      bytes: bytes.length,
      sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
    }])),
  }, null, 2));
}

function writeEmbeddingModel(): void {
  const source = path.join(process.cwd(), 'resources', 'embedding-model', 'fast-bge-small-zh-v1.5');
  const dest = path.join(tmpDir, 'resources', 'embedding-model', 'fast-bge-small-zh-v1.5');
  fs.mkdirSync(dest, { recursive: true });
  for (const name of fs.readdirSync(source)) {
    const from = path.join(source, name);
    const to = path.join(dest, name);
    // Keep fixture lifecycle changes off the source inode used by checkpoint fingerprints.
    fs.copyFileSync(from, to, fs.constants.COPYFILE_FICLONE);
  }
}

describe('codesign-adhoc runtime gate', () => {
  it('keeps only the better-sqlite3 runtime binding when the rebuild leaves extra binaries', () => {
    const nodeModules = path.join(tmpDir, 'node_modules');
    const sqliteDir = path.join(nodeModules, 'better-sqlite3');
    const releaseDir = path.join(sqliteDir, 'build', 'Release');
    const rebuildDir = path.join(sqliteDir, 'bin', 'darwin-arm64-146');
    fs.mkdirSync(releaseDir, { recursive: true });
    fs.mkdirSync(rebuildDir, { recursive: true });
    const production = path.join(releaseDir, 'better_sqlite3.node');
    const testExtension = path.join(releaseDir, 'test_extension.node');
    const hostCopy = path.join(rebuildDir, 'better-sqlite3.node');
    fs.writeFileSync(production, 'production');
    fs.writeFileSync(testExtension, 'test-only');
    fs.writeFileSync(hostCopy, 'host-only');

    afterPack.__test.pruneBetterSqlite3BuildArtifacts(nodeModules);

    expect(fs.readFileSync(production, 'utf8')).toBe('production');
    expect(fs.existsSync(testExtension)).toBe(false);
    expect(fs.existsSync(hostCopy)).toBe(false);
  });

  it('verifies packed runtime payload before signing can continue', async () => {
    const key = 'win32-x64';
    const whisper = whisperFixture(key);
    const vc = vcFixture(key);
    writeManifest(key);
    writeRuntime('python', key, 'python/python.exe');
    writeRuntime('uv', key, 'uv.exe');
    writeRuntime('node', key, 'node.exe');
    writeFfmpegRuntime(key);
    writeWhisperRuntime(key, whisper);
    writeVcRuntime(key, vc);
    writeEmbeddingModel();
    const entrypointRoot = writeEntrypointPayload();
    await afterPack({
      electronPlatformName: 'win32',
      arch: 1,
      appOutDir: tmpDir,
      __orkasTestWhisperContract: whisper.contract,
      __orkasTestLibRawContract: require('../../fixtures/libraw-runtime.cjs').write(path.join(tmpDir, 'resources/runtime'), key),
      __orkasTestWindowsVcContract: vc.contract,
      __orkasTestEntrypointRoot: entrypointRoot,
      __orkasTestBuiltinRoot: path.join(process.cwd(), 'resources', 'builtin'),
      __orkasTestDependencyGate: () => ({
        verificationEntry: 'dependency:lock-graph:win32-x64:packages=3:edges=2:overrides=0',
      }),
      packager: {
        appInfo: { productFilename: 'Orkas' },
        config: {},
      },
    });

    const marker = JSON.parse(fs.readFileSync(path.join(tmpDir, '.orkas-native-deps-verified.json'), 'utf8'));
    expect(marker.status).toBe('passed');
    expect(marker.verified).toContain('runtime:python:win32-x64');
    expect(marker.verified).toContain('runtime:uv:win32-x64');
    expect(marker.verified).toContain('runtime:node:win32-x64');
    expect(marker.verified).toContain('runtime:ffmpeg:win32-x64');
    expect(marker.verified).toContain('runtime:whisper:win32-x64');
    expect(marker.verified).toContain('runtime:libraw:win32-x64');
    expect(marker.verified).toContain('runtime:vc:win32-x64');
    expect(marker.verified).toContain('runtime:vc-app-local:win32-x64');
    expect(marker.verified).toContain('runtime:vc-import-closure:win32-x64');
    expect(marker.verified).toContain('resource:embedding-model:fast-bge-small-zh-v1.5');
    expect(marker.verified).toContain('resource:xls-reader:2.0.2');
    expect(marker.verified).toContain('resource:builtin:manifest-v1');
    expect(marker.verified).toContain('entrypoint:bin/run-skill.cjs');
    expect(marker.verified).toContain('loader:tsx');
    expect(marker.verified).toContain('mcp-runtime:node_modules/@modelcontextprotocol/sdk');
    expect(marker.verified).toContain('connector-smoke:direct:bin/composio-mcp-server.cjs');
    expect(marker.verified).toContain('connector-smoke:env-proxy:bin/composio-mcp-server.cjs');
    expect(marker.verified).toContain('dependency:lock-graph:win32-x64:packages=3:edges=2:overrides=0');
  }, 60_000);

  it('blocks signing when FFmpeg is absent from the packaged app', async () => {
    const key = 'win32-x64';
    const whisper = whisperFixture(key);
    const vc = vcFixture(key);
    writeManifest(key);
    writeRuntime('python', key, 'python/python.exe');
    writeRuntime('uv', key, 'uv.exe');
    writeRuntime('node', key, 'node.exe');
    writeWhisperRuntime(key, whisper);

    await expect(afterPack({
      electronPlatformName: 'win32',
      arch: 1,
      appOutDir: tmpDir,
      __orkasTestWhisperContract: whisper.contract,
      __orkasTestLibRawContract: require('../../fixtures/libraw-runtime.cjs').write(path.join(tmpDir, 'resources/runtime'), key),
      __orkasTestWindowsVcContract: vc.contract,
      packager: {
        appInfo: { productFilename: 'Orkas' },
        config: {},
      },
    })).rejects.toThrow(/missing runtime ffmpeg directory/);
  });

  it('blocks signing when the embedding model is absent from the packaged app', async () => {
    const key = 'win32-x64';
    const whisper = whisperFixture(key);
    const vc = vcFixture(key);
    writeManifest(key);
    writeRuntime('python', key, 'python/python.exe');
    writeRuntime('uv', key, 'uv.exe');
    writeRuntime('node', key, 'node.exe');
    writeFfmpegRuntime(key);
    writeWhisperRuntime(key, whisper);
    writeVcRuntime(key, vc);

    await expect(afterPack({
      electronPlatformName: 'win32',
      arch: 1,
      appOutDir: tmpDir,
      __orkasTestWhisperContract: whisper.contract,
      __orkasTestLibRawContract: require('../../fixtures/libraw-runtime.cjs').write(path.join(tmpDir, 'resources/runtime'), key),
      __orkasTestWindowsVcContract: vc.contract,
      packager: {
        appInfo: { productFilename: 'Orkas' },
        config: {},
      },
    })).rejects.toThrow(/missing embedding-model root/);
  });

  it('blocks signing when the packaged Whisper model is tampered', async () => {
    const key = 'win32-x64';
    const whisper = whisperFixture(key);
    const vc = vcFixture(key);
    writeManifest(key);
    writeRuntime('python', key, 'python/python.exe');
    writeRuntime('uv', key, 'uv.exe');
    writeRuntime('node', key, 'node.exe');
    writeFfmpegRuntime(key);
    writeWhisperRuntime(key, whisper);
    writeEmbeddingModel();
    fs.appendFileSync(path.join(tmpDir, 'resources', 'runtime', 'whisper', key, 'models', 'ggml-base-q5_1.bin'), 'tampered');

    await expect(afterPack({
      electronPlatformName: 'win32',
      arch: 1,
      appOutDir: tmpDir,
      __orkasTestWhisperContract: whisper.contract,
      __orkasTestLibRawContract: require('../../fixtures/libraw-runtime.cjs').write(path.join(tmpDir, 'resources/runtime'), key),
      __orkasTestWindowsVcContract: vc.contract,
      packager: {
        appInfo: { productFilename: 'Orkas' },
        config: {},
      },
    })).rejects.toThrow(/whisper runtime hash\/size mismatch/);
  });
});
