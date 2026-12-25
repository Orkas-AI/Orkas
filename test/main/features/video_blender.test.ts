/**
 * Blender on demand for VideoStudio: the pinned record, the download (fastest source, resume,
 * checksum, a source that ignores ranges), the real macOS disk image and Windows zip layouts,
 * reuse of Orkas's copy and of the user's own Blender, refusals, cancellation, and the scene
 * kit a production gets. Sources are local HTTP servers; Blender itself is a stand-in script,
 * so these cases need no network and no GPU. The real Blender case is video_blender_kit.test.ts.
 */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import AdmZip from 'adm-zip';

import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({}));
const warn = vi.hoisted(() => vi.fn());
vi.mock('../../../src/main/logger', () => ({ createLogger: () => ({ warn, info: vi.fn(), debug: vi.fn(), error: vi.fn() }) }));

import {
  BLENDER_KIT_REL, BlenderUnavailable, blenderCommand, blenderKitSources, blenderVersionSupported, defaultBlenderDeps, ensureBlender,
  parseBlenderVersion, provideBlenderKit, runProcess, type BlenderDeps, type BlenderProgress, type ProcessResult,
} from '../../../src/main/features/video_blender';
import { BLENDER_BUILDS, blenderBuildUrls, type BlenderBuild } from '../../../src/main/features/video_blender_release';

const KIT_DIR = path.join(__dirname, '../../../resources/builtin/marketplace/agents/79df9cc89f5f/skills/video-studio/assets/blender/kit');
const sha256 = (bytes: Buffer | string) => crypto.createHash('sha256').update(bytes).digest('hex');

let cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const step of cleanup.reverse()) await step();
  cleanup = [];
});

function tmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

type Behaviour = 'serve' | 'stall' | 'corrupt' | 'ignore-range' | 'missing';

interface Source { url: string; requests: Array<{ range: string | undefined }> }

/** Serves `bytes` at /<file>, honouring Range, or misbehaving as asked. */
async function source(bytes: Buffer, file: string, behaviour: Behaviour, opts: { stallAt?: number } = {}): Promise<Source> {
  const requests: Source['requests'] = [];
  const sockets = new Set<import('node:net').Socket>();
  const server = http.createServer((req, res) => {
    const range = req.headers.range;
    requests.push({ range });
    if (behaviour === 'missing' || req.url !== `/${file}`) { res.writeHead(404).end(); return; }
    const body = behaviour === 'corrupt' ? Buffer.from(bytes.map((b) => b ^ 0xff)) : bytes;
    const match = /^bytes=(\d+)-(\d*)$/.exec(range || '');
    if (behaviour === 'stall' && !match?.[2]) {
      // Send up to stallAt, then keep the connection open without another byte.
      const start = match ? Number(match[1]) : 0;
      res.writeHead(match ? 206 : 200, {
        'content-length': body.length - start,
        ...(match ? { 'content-range': `bytes ${start}-${body.length - 1}/${body.length}` } : {}),
      });
      res.write(body.subarray(start, Math.max(start, opts.stallAt ?? 0)));
      return;
    }
    if (!match || behaviour === 'ignore-range') {
      res.writeHead(200, { 'content-length': body.length });
      res.end(body);
      return;
    }
    const start = Number(match[1]);
    const end = match[2] ? Number(match[2]) : body.length - 1;
    const slice = body.subarray(start, end + 1);
    res.writeHead(206, { 'content-range': `bytes ${start}-${end}/${body.length}`, 'content-length': slice.length });
    res.end(slice);
  });
  server.on('connection', (socket) => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanup.push(() => new Promise<void>((resolve) => { for (const s of sockets) s.destroy(); server.close(() => resolve()); }));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/${file}`, requests };
}

/** A stand-in Blender: answers --version and renders the engine check unless told it cannot. */
function fakeBlender(version: string, opts: { engines?: Array<'eevee' | 'cycles'> } = {}) {
  const engines = opts.engines ?? ['eevee', 'cycles'];
  const calls: string[][] = [];
  const run = async (file: string, args: string[], o: { timeoutMs: number; signal?: AbortSignal; cwd?: string }): Promise<ProcessResult> => {
    // The simulated Windows install uses a real ZIP. Linux GNU tar lacks
    // the ZIP support provided by Windows and macOS bsdtar.
    if (process.platform === 'linux' && file === defaultBlenderDeps().tar && args[0] === '-xf') {
      expect(args).toEqual(['-xf', expect.stringMatching(/\.zip$/i), '-C', expect.any(String)]);
      return runProcess('/usr/bin/unzip', ['-q', args[1], '-d', args[3]], o);
    }
    if (!/blender(\.exe)?$/i.test(file)) return runProcess(file, args, o);
    calls.push(args);
    if (args.includes('--version')) return { code: 0, stdout: `Blender ${version}\n\tbuild date: 2026-12-08\n`, stderr: '', timedOut: false };
    const [engine, out] = args.slice(args.indexOf('--') + 1);
    if (!engines.includes(engine as 'eevee')) return { code: 139, stdout: '', stderr: 'Segmentation fault', timedOut: false };
    fs.writeFileSync(out, 'png');
    return { code: 0, stdout: 'ORKAS_CHECK_OK\n', stderr: '', timedOut: false };
  };
  return { run, calls };
}

function build(bytes: Buffer, file: string, version = '9.9.9'): BlenderBuild {
  return { version, file, bytes: bytes.length, sha256: sha256(bytes), mirrors: [] };
}

function deps(root: string, overrides: Partial<BlenderDeps>): BlenderDeps {
  return {
    root,
    platform: 'darwin',
    arch: 'arm64',
    builds: {},
    urls: () => [],
    fetch: (input, init) => globalThis.fetch(input, init),
    existing: async () => [],
    run: runProcess,
    freeBytes: async () => 100 * 1024 ** 3,
    tar: defaultBlenderDeps().tar,
    acceptUrl: (url) => url.startsWith('http://127.0.0.1:'),
    stallMs: 1500,
    ...overrides,
  };
}

/** A real macOS disk image holding Blender.app with a stand-in program. */
function blenderDmg(): Buffer {
  const dir = tmp('orkas-blender-dmg-');
  const exe = path.join(dir, 'src', 'Blender.app', 'Contents', 'MacOS', 'Blender');
  fs.mkdirSync(path.dirname(exe), { recursive: true });
  fs.writeFileSync(exe, '#!/bin/sh\necho Blender 9.9.9\n', { mode: 0o755 });
  // Padding makes the transfer long enough to stall and resume in the middle.
  fs.writeFileSync(path.join(dir, 'src', 'Blender.app', 'Contents', 'padding.bin'), crypto.randomBytes(3 * 1024 * 1024));
  const dmg = path.join(dir, 'blender.dmg');
  const made = spawnSync('/usr/bin/hdiutil', ['create', '-quiet', '-srcfolder', path.join(dir, 'src'), '-volname', 'Blender', '-format', 'UDZO', dmg], { encoding: 'utf8' });
  if (made.status !== 0) throw new Error(made.stderr);
  return fs.readFileSync(dmg);
}

/** blender-<v>-windows-x64.zip with its single top folder, as blender.org ships it. */
function blenderZip(file: string): Buffer {
  const archive = new AdmZip();
  const directory = file.replace(/\.zip$/, '');
  archive.addFile(`${directory}/blender.exe`, Buffer.from('MZ stand-in'));
  archive.addFile(`${directory}/padding.bin`, crypto.randomBytes(512 * 1024));
  return archive.toBuffer();
}

describe('the Blender builds Orkas downloads', () => {
  it('pins blender.org builds by size and sha256, with mirrors at the same path', () => {
    expect(Object.keys(BLENDER_BUILDS).sort()).toEqual(['darwin-arm64', 'darwin-x64', 'win32-arm64', 'win32-x64']);
    for (const [target, b] of Object.entries(BLENDER_BUILDS)) {
      const [platform, arch] = target.split('-');
      expect(b.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(b.bytes).toBeGreaterThan(100 * 1024 * 1024);
      expect(b.file).toBe(`blender-${b.version}-${platform === 'darwin' ? 'macos' : 'windows'}-${arch}.${platform === 'darwin' ? 'dmg' : 'zip'}`);
      expect(blenderVersionSupported(b.version)).toBe(true);
      const urls = blenderBuildUrls(b);
      const series = `Blender${b.version.split('.').slice(0, 2).join('.')}`;
      expect(urls[0]).toBe(`https://download.blender.org/release/${series}/${b.file}`);
      for (const url of urls) expect(url).toMatch(new RegExp(`^https://[^/]+/.*/${series}/${b.file.replace(/\./g, '\\.')}$`));
    }
    // Blender 5 dropped Intel Macs; they stay on the 4.5 LTS line.
    expect(BLENDER_BUILDS['darwin-x64'].version).toMatch(/^4\.5\./);
  });

  it('reads Blender versions and keeps to the range the kit supports', () => {
    expect(parseBlenderVersion('Blender 5.3.1\n\tbuild date: 2026-12-08')).toBe('5.3.1');
    expect(parseBlenderVersion('Blender 4.5.17 LTS')).toBe('4.5.17');
    expect(parseBlenderVersion('Blender 4.2')).toBe('4.2.0');
    expect(parseBlenderVersion('blender: command not found')).toBeNull();
    expect(['4.1.1', '3.6.9', '6.0.0'].map(blenderVersionSupported)).toEqual([false, false, false]);
    expect(['4.2.0', '4.5.17', '5.3.1'].map(blenderVersionSupported)).toEqual([true, true, true]);
  });
});

describe.runIf(process.platform === 'darwin')('downloading and installing Blender', () => {
  it('resumes a stalled download from another source, verifies it and installs the disk image', async () => {
    const bytes = blenderDmg();
    const b = build(bytes, 'blender-9.9.9-macos-arm64.dmg');
    const stalls = await source(bytes, b.file, 'stall', { stallAt: Math.floor(bytes.length * 0.4) });
    const serves = await source(bytes, b.file, 'serve');
    const blender = fakeBlender('9.9.9');
    const root = tmp('orkas-blender-root-');
    const events: BlenderProgress[] = [];
    const runtime = await ensureBlender({
      deps: deps(root, {
        builds: { 'darwin-arm64': b },
        urls: () => [serves.url, stalls.url],
        fetch: async (input, init) => {
          // Slow the good source's speed probe so the stalling one is tried first.
          const range = new Headers(init?.headers).get('range') || '';
          if (String(input) === serves.url && /^bytes=0-\d+$/.test(range)) await new Promise((r) => setTimeout(r, 300));
          return globalThis.fetch(input, init);
        },
        run: blender.run,
      }),
      onProgress: (p) => events.push(p),
    });
    expect(runtime).toMatchObject({ version: '9.9.9', source: 'downloaded', engines: ['eevee', 'cycles'] });
    expect(runtime.executable).toBe(path.join(root, '9.9.9-darwin-arm64', 'Blender.app', 'Contents', 'MacOS', 'Blender'));
    expect(fs.existsSync(runtime.executable)).toBe(true);
    expect(runtime.managedPath).toBe(path.join('9.9.9-darwin-arm64', 'Blender.app', 'Contents', 'MacOS', 'Blender'));
    // The good source continued from where the stalled one stopped.
    const resumed = serves.requests.map((r) => r.range).find((r) => r && /^bytes=[1-9]\d*-$/.test(r));
    expect(Number(/bytes=(\d+)-/.exec(resumed || '')?.[1])).toBe(Math.floor(bytes.length * 0.4));
    const marker = JSON.parse(fs.readFileSync(path.join(root, '9.9.9-darwin-arm64', 'orkas-blender.json'), 'utf8'));
    expect(marker).toMatchObject({ version: '9.9.9', sha256: b.sha256, engines: ['eevee', 'cycles'] });
    expect(fs.existsSync(path.join(root, 'downloads'))).toBe(false);
    expect(fs.readdirSync(root).filter((n) => n.startsWith('.'))).toEqual([]);
    expect(events.map((e) => e.phase)).toEqual(expect.arrayContaining(['blender.download', 'blender.install', 'blender.check']));
    expect(events.filter((e) => e.phase === 'blender.download').at(-1)?.data).toMatchObject({ percent: 100, total: bytes.length });

    // Installed once: the next production gets it without the network.
    const again = await ensureBlender({ deps: deps(root, { builds: { 'darwin-arm64': b }, run: blender.run, fetch: async () => { throw new Error('offline'); } }) });
    expect(again).toMatchObject({ source: 'installed', executable: runtime.executable });
  }, 60_000);
});

describe('downloading Blender', () => {
  it('settles a failed partial file open without an uncaught stream error or an endless drain wait', async () => {
    const bytes = Buffer.alloc(512 * 1024);
    const b = build(bytes, 'demo.dmg');
    const good = await source(bytes, b.file, 'serve');
    const root = tmp('orkas-blender-root-');
    const blocked = path.join(root, 'downloads', b.file + '.part');
    fs.mkdirSync(blocked, { recursive: true });
    await expect(ensureBlender({ deps: deps(root, {
      builds: { 'darwin-arm64': b }, urls: () => [good.url],
    }) })).rejects.toMatchObject({ code: 'E_BLENDER_DOWNLOAD' });
    expect(fs.statSync(blocked).isDirectory()).toBe(true);
  }, 5000);

  it('reports an unexpected setup error without logging its private message', async () => {
    warn.mockClear();
    await expect(ensureBlender({ deps: deps(tmp('orkas-blender-root-'), {
      builds: { 'darwin-arm64': build(Buffer.alloc(8), 'demo.dmg') },
      freeBytes: async () => { throw new Error('private-setup-fixture'); },
    }) })).rejects.toMatchObject({ code: 'E_BLENDER_INSTALL' });
    expect(JSON.stringify(warn.mock.calls)).not.toContain('private-setup-fixture');
    expect(warn).toHaveBeenCalledWith('blender preparation failed', {
      error: expect.objectContaining({ message_hash: expect.any(String) }),
    });
  });


  it('drops a source whose bytes fail the checksum and takes the next one', async () => {
    const bytes = blenderZip('blender-9.9.9-windows-x64.zip');
    const b = build(bytes, 'blender-9.9.9-windows-x64.zip');
    const corrupt = await source(bytes, b.file, 'corrupt');
    const good = await source(bytes, b.file, 'serve');
    const root = tmp('orkas-blender-root-');
    const blender = fakeBlender('9.9.9');
    const runtime = await ensureBlender({ deps: deps(root, {
      platform: 'win32', arch: 'x64', builds: { 'win32-x64': b },
      urls: () => [corrupt.url, good.url],
      fetch: async (input, init) => {
        if (String(input) === good.url) await new Promise((r) => setTimeout(r, 200)); // the corrupt one is "faster"
        return globalThis.fetch(input, init);
      },
      run: blender.run,
    }) });
    expect(runtime).toMatchObject({ source: 'downloaded', version: '9.9.9' });
    // The zip's single top folder becomes the install, as blender.org lays it out.
    expect(runtime.executable).toBe(path.join(root, '9.9.9-win32-x64', 'blender.exe'));
    expect(fs.readFileSync(runtime.executable, 'utf8')).toBe('MZ stand-in');
    expect(corrupt.requests.some((r) => !r.range || r.range === 'bytes=0-')).toBe(true);
  }, 30_000);

  it('refuses when every source serves other bytes, and keeps nothing half-made', async () => {
    const bytes = blenderZip('blender-9.9.9-windows-x64.zip');
    const b = build(bytes, 'blender-9.9.9-windows-x64.zip');
    const corrupt = await source(bytes, b.file, 'corrupt');
    const missing = await source(bytes, b.file, 'missing');
    const root = tmp('orkas-blender-root-');
    const error = await ensureBlender({ deps: deps(root, {
      platform: 'win32', arch: 'x64', builds: { 'win32-x64': b }, urls: () => [corrupt.url, missing.url], run: fakeBlender('9.9.9').run,
    }) }).catch((e) => e);
    expect(error).toBeInstanceOf(BlenderUnavailable);
    expect(error.code).toBe('E_BLENDER_DOWNLOAD');
    expect(fs.existsSync(path.join(root, '9.9.9-win32-x64'))).toBe(false);
    expect(fs.readdirSync(path.join(root, 'downloads'))).toEqual([]);
  }, 30_000);

  it('starts over when a source answers a resumed request with the whole file', async () => {
    const bytes = blenderZip('blender-9.9.9-windows-x64.zip');
    const b = build(bytes, 'blender-9.9.9-windows-x64.zip');
    const whole = await source(bytes, b.file, 'ignore-range');
    const root = tmp('orkas-blender-root-');
    fs.mkdirSync(path.join(root, 'downloads'), { recursive: true });
    // Half a file from an earlier attempt, with bytes this source would not have sent.
    fs.writeFileSync(path.join(root, 'downloads', `${b.file}.part`), crypto.randomBytes(Math.floor(bytes.length / 2)));
    const ranked: string[] = [];
    const runtime = await ensureBlender({ deps: deps(root, {
      platform: 'win32', arch: 'x64', builds: { 'win32-x64': b }, run: fakeBlender('9.9.9').run,
      // A source that ignores ranges fails the speed probe too, so answer the probe here
      // to model a CDN edge that honours ranges for small reads but not for resumes.
      urls: () => [whole.url],
      fetch: async (input, init) => {
        const range = new Headers(init?.headers).get('range') || '';
        if (/^bytes=0-\d+$/.test(range)) {
          ranked.push(String(input));
          return new Response(bytes.subarray(0, 1024), { status: 206, headers: { 'content-range': `bytes 0-1023/${bytes.length}` } });
        }
        return globalThis.fetch(input, init);
      },
      acceptUrl: () => true,
    }) });
    expect(ranked).toEqual([whole.url]);
    expect(runtime.source).toBe('downloaded');
    expect(whole.requests.map((r) => r.range)).toContain(`bytes=${Math.floor(bytes.length / 2)}-`);
  }, 30_000);

  it('refuses before downloading when the disk is short', async () => {
    const b: BlenderBuild = { version: '9.9.9', file: 'blender-9.9.9-windows-x64.zip', bytes: 400 * 1024 * 1024, sha256: 'a'.repeat(64), mirrors: [] };
    const fetch = vi.fn();
    const error = await ensureBlender({ deps: deps(tmp('orkas-blender-root-'), {
      platform: 'win32', arch: 'x64', builds: { 'win32-x64': b }, urls: () => ['http://127.0.0.1:9/x'], fetch, freeBytes: async () => 1024 ** 3,
    }) }).catch((e) => e);
    expect(error.code).toBe('E_BLENDER_DISK');
    expect(error.message).toMatch(/about 2 GB free.*1\.0 GB is free/);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('cancels a download only for the last caller, and resumes it next time', async () => {
    const bytes = blenderZip('blender-9.9.9-windows-x64.zip');
    const b = build(bytes, 'blender-9.9.9-windows-x64.zip');
    const slow = await source(bytes, b.file, 'stall', { stallAt: Math.floor(bytes.length / 3) });
    const root = tmp('orkas-blender-root-');
    const d = deps(root, { platform: 'win32', arch: 'x64', builds: { 'win32-x64': b }, urls: () => [slow.url], run: fakeBlender('9.9.9').run, stallMs: 60_000 });
    const one = new AbortController();
    const two = new AbortController();
    let started!: () => void;
    const downloading = new Promise<void>((resolve) => { started = resolve; });
    const first = ensureBlender({ deps: d, signal: one.signal, onProgress: (p) => { if (p.phase === 'blender.download') started(); } });
    const firstSettled = first.then(() => 'resolved', (e) => e.code);
    const second = ensureBlender({ deps: d, signal: two.signal });
    const secondSettled = second.then(() => 'resolved', (e) => e.code);
    await downloading;
    one.abort();
    // The other caller still waits for the same download.
    await new Promise((r) => setTimeout(r, 100));
    expect(slow.requests.filter((r) => r.range === undefined || r.range === 'bytes=0-').length).toBeLessThanOrEqual(1);
    two.abort();
    expect(await firstSettled).toBe('E_BLENDER_CANCELLED');
    expect(await secondSettled).toBe('E_BLENDER_CANCELLED');
    await new Promise((r) => setTimeout(r, 100));
    const kept = fs.statSync(path.join(root, 'downloads', `${b.file}.part`)).size;
    expect(kept).toBe(Math.floor(bytes.length / 3));

    const good = await source(bytes, b.file, 'serve');
    const runtime = await ensureBlender({ deps: { ...d, urls: () => [good.url] } });
    expect(runtime.source).toBe('downloaded');
    expect(good.requests.map((r) => r.range)).toContain(`bytes=${kept}-`);
  }, 30_000);

  it('prepares once for callers that arrive together', async () => {
    const bytes = blenderZip('blender-9.9.9-windows-x64.zip');
    const b = build(bytes, 'blender-9.9.9-windows-x64.zip');
    const good = await source(bytes, b.file, 'serve');
    const d = deps(tmp('orkas-blender-root-'), { platform: 'win32', arch: 'x64', builds: { 'win32-x64': b }, urls: () => [good.url], run: fakeBlender('9.9.9').run });
    const [a, c] = await Promise.all([ensureBlender({ deps: d }), ensureBlender({ deps: d })]);
    expect(a.executable).toBe(c.executable);
    expect(good.requests.filter((r) => !r.range || r.range === 'bytes=0-')).toHaveLength(1);
  }, 30_000);
});

describe('Blender already on the computer', () => {
  function installs(versions: string[]): string[] {
    const dir = tmp('orkas-blender-user-');
    return versions.map((v) => {
      const exe = path.join(dir, v, 'blender');
      fs.mkdirSync(path.dirname(exe), { recursive: true });
      fs.writeFileSync(exe, v);
      return exe;
    });
  }

  it("uses the newest supported Blender the user has, checks it once, and downloads nothing", async () => {
    const [old, good, future] = installs(['3.6.9', '4.5.3', '6.0.0']);
    const versions: Record<string, string> = { [old]: '3.6.9', [good]: '4.5.3', [future]: '6.0.0' };
    const calls: string[] = [];
    const run = async (file: string, args: string[]): Promise<ProcessResult> => {
      calls.push(`${versions[file]} ${args.includes('--version') ? 'version' : 'render'}`);
      if (args.includes('--version')) return { code: 0, stdout: `Blender ${versions[file]}\n`, stderr: '', timedOut: false };
      fs.writeFileSync(args[args.length - 1], 'png');
      return { code: 0, stdout: 'ORKAS_CHECK_OK', stderr: '', timedOut: false };
    };
    const fetch = vi.fn();
    const root = tmp('orkas-blender-root-');
    const d = deps(root, { platform: 'linux', arch: 'x64', existing: async () => [old, good, future], run, fetch });
    const runtime = await ensureBlender({ deps: d });
    expect(runtime).toEqual({ executable: good, version: '4.5.3', source: 'existing', engines: ['eevee', 'cycles'] });
    expect(fetch).not.toHaveBeenCalled();
    // Out-of-range versions are never asked to render.
    expect(calls).toEqual(['3.6.9 version', '4.5.3 version', '4.5.3 render', '4.5.3 render', '6.0.0 version']);
    calls.length = 0;
    await ensureBlender({ deps: d });
    expect(calls).toEqual([]);
    expect(blenderCommand(runtime, 'darwin')).toBe(`"${good}" -b --factory-startup -Y --python-exit-code 1 -P`);
  });

  it('refuses on a platform Orkas has no build for when no usable Blender is installed', async () => {
    const [good] = installs(['4.5.3']);
    const error = await ensureBlender({ deps: deps(tmp('orkas-blender-root-'), {
      platform: 'linux', arch: 'x64', existing: async () => [good], run: fakeBlender('4.5.3', { engines: [] }).run,
    }) }).catch((e) => e);
    expect(error.code).toBe('E_BLENDER_UNSUPPORTED');
  });

  it('refuses a downloaded Blender that cannot render a test frame here', async () => {
    const bytes = blenderZip('blender-9.9.9-windows-x64.zip');
    const b = build(bytes, 'blender-9.9.9-windows-x64.zip');
    const good = await source(bytes, b.file, 'serve');
    const error = await ensureBlender({ deps: deps(tmp('orkas-blender-root-'), {
      platform: 'win32', arch: 'x64', builds: { 'win32-x64': b }, urls: () => [good.url], run: fakeBlender('9.9.9', { engines: [] }).run,
    }) }).catch((e) => e);
    expect(error.code).toBe('E_BLENDER_CHECK');
  }, 30_000);
});

describe('the scene kit a production gets', () => {
  it('ships a kit whose record matches its files', () => {
    const record = JSON.parse(fs.readFileSync(path.join(KIT_DIR, 'kit.json'), 'utf8'));
    expect(record).toMatchObject({ name: 'orkas-blender-kit', license: 'GPL-2.0-or-later' });
    expect(Object.keys(record.files).sort()).toEqual(fs.readdirSync(KIT_DIR).filter((n) => n !== 'kit.json').sort());
    for (const [name, digest] of Object.entries(record.files)) expect(sha256(fs.readFileSync(path.join(KIT_DIR, name)))).toBe(digest);
    const kit = fs.readFileSync(path.join(KIT_DIR, 'orkas_kit.py'), 'utf8');
    expect(kit).toMatch(/^# SPDX-License-Identifier: GPL-2.0-or-later/);
    expect(kit).toContain(`KIT_VERSION = "${record.version}"`);
  });

  it('copies the kit, restores a missing file, keeps an edited one and takes a newer version', async () => {
    const production = tmp('orkas-blender-production-');
    const first = await provideBlenderKit(production, blenderKitSources());
    const target = path.join(production, BLENDER_KIT_REL, 'orkas_kit.py');
    expect(first.dir).toBe('blender/kit');
    expect(first.copied.sort()).toEqual(['native_assets.py', 'orkas_kit.py', 'studio.blend']);
    expect(fs.readFileSync(target)).toEqual(fs.readFileSync(path.join(KIT_DIR, 'orkas_kit.py')));

    fs.writeFileSync(target, '# edited\n');
    expect((await provideBlenderKit(production, blenderKitSources())).copied).toEqual([]);
    expect(fs.readFileSync(target, 'utf8')).toBe('# edited\n');
    fs.rmSync(target);
    expect((await provideBlenderKit(production, blenderKitSources())).copied).toEqual(['orkas_kit.py']);

    // An installed Skill with a newer kit wins over the bundled one and replaces the copy.
    const agent = tmp('orkas-blender-agent-');
    const newer = path.join(agent, 'skills', 'video-studio', 'assets', 'blender', 'kit');
    fs.mkdirSync(newer, { recursive: true });
    const next = String(Number(JSON.parse(fs.readFileSync(path.join(KIT_DIR, 'kit.json'), 'utf8')).version) + 1);
    const body = `KIT_VERSION = "${next}"\n`;
    fs.writeFileSync(path.join(newer, 'orkas_kit.py'), body);
    fs.writeFileSync(path.join(newer, 'kit.json'), JSON.stringify({ name: 'orkas-blender-kit', version: next, files: { 'orkas_kit.py': sha256(body) } }));
    expect(await provideBlenderKit(production, blenderKitSources(agent))).toMatchObject({ version: next, copied: ['orkas_kit.py'] });
    expect(fs.readFileSync(target, 'utf8')).toBe(body);
    // The bundled, older kit does not move it back.
    expect(await provideBlenderKit(production, blenderKitSources())).toMatchObject({ version: next, copied: [] });
  });

  it('refuses a kit whose files do not match its record', async () => {
    const agent = tmp('orkas-blender-agent-');
    const kit = path.join(agent, 'skills', 'video-studio', 'assets', 'blender', 'kit');
    fs.mkdirSync(kit, { recursive: true });
    fs.writeFileSync(path.join(kit, 'orkas_kit.py'), 'changed');
    fs.writeFileSync(path.join(kit, 'kit.json'), JSON.stringify({ name: 'orkas-blender-kit', version: '9', files: { 'orkas_kit.py': sha256('original') } }));
    await expect(provideBlenderKit(tmp('orkas-blender-production-'), [kit])).rejects.toMatchObject({ code: 'E_BLENDER_INSTALL' });
  });

  it("names Orkas's own Blender through the shell's variable, in each shell's syntax", () => {
    const managed = { executable: '/data/venv/blender/5.3.1-darwin-arm64/Blender.app/Contents/MacOS/Blender', version: '5.3.1', source: 'installed' as const,
      engines: ['eevee' as const], managedPath: path.join('5.3.1-darwin-arm64', 'Blender.app', 'Contents', 'MacOS', 'Blender') };
    expect(blenderCommand(managed, 'darwin'))
      .toBe('"$ORKAS_VENV_ROOT/blender/5.3.1-darwin-arm64/Blender.app/Contents/MacOS/Blender" -b --factory-startup -Y --python-exit-code 1 -P');
    expect(blenderCommand({ ...managed, managedPath: '5.3.1-win32-x64/blender.exe' }, 'win32'))
      .toBe('& "$env:ORKAS_VENV_ROOT\\blender\\5.3.1-win32-x64\\blender.exe" -b --factory-startup -Y --python-exit-code 1 -P');
  });
});

// The real thing, about 360 MB: ORKAS_BLENDER_NET_TEST=1 node scripts/run-tests.mjs run test/main/features/video_blender.test.ts
describe.skipIf(!process.env.ORKAS_BLENDER_NET_TEST)('installing the pinned Blender over the network', () => {
  it('downloads the build for this computer, verifies it, installs it and renders a test frame', async () => {
    const { defaultBlenderDeps } = await import('../../../src/main/features/video_blender');
    const root = tmp('orkas-blender-net-');
    const events: BlenderProgress[] = [];
    const runtime = await ensureBlender({ deps: { ...defaultBlenderDeps(), root, existing: async () => [] }, onProgress: (p) => events.push(p) });
    const pinned = BLENDER_BUILDS[`${process.platform}-${process.arch}`];
    expect(runtime).toMatchObject({ source: 'downloaded', version: pinned.version });
    expect(runtime.engines).toContain('cycles');
    expect(fs.existsSync(runtime.executable)).toBe(true);
    expect(events.filter((e) => e.phase === 'blender.download').at(-1)?.data).toMatchObject({ percent: 100, total: pinned.bytes });
    expect(fs.readdirSync(root).filter((n) => n !== 'existing.json')).toEqual([`${pinned.version}-${process.platform}-${process.arch}`]);
  }, 30 * 60_000);
});
