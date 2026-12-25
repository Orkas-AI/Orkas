/**
 * Blender for VideoStudio, provided the first time a production asks for it.
 *
 * Blender is not shipped with Orkas: most users never make a 3D shot, and the build is
 * 300–425 MB. `ensureBlender` returns a Blender this machine can render with, in order:
 *
 * 1. the pinned build Orkas installed before, under `venv/blender/<version>-<platform>-<arch>`;
 * 2. a Blender the user installed themselves, between 4.2 and 5.x, that passes the render check;
 * 3. the pinned build, downloaded from blender.org or a mirror serving the same file. The size
 *    and sha256 come from `video_blender_release.ts`, written from blender.org's own list, so a
 *    mirror cannot substitute anything else. A download resumes where it stopped.
 *
 * Orkas only installs and checks Blender. The model runs it through the shell tool, so
 * running a scene script keeps the shell's own permission and approval rules.
 */

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createLogger } from '../logger';
import { BLENDER_VENV_ROOT } from '../paths';
import { logErrorSummary } from '../util/log-redact';
import { BLENDER_BUILDS, blenderBuildUrls, type BlenderBuild } from './video_blender_release';
import { builtinSkillAssetCandidates } from './video_studio';

const log = createLogger('video-blender');

/** Oldest Blender the kit supports: EEVEE Next, Principled v2 and sphere light probes. */
export const BLENDER_MIN_VERSION = '4.2.0';
/** Newest major the kit has been checked against. */
export const BLENDER_MAX_MAJOR = 5;

const MARKER = 'orkas-blender.json';
const EXISTING_CACHE = 'existing.json';
const PROBE_BYTES = 256 * 1024;
const PROBE_TIMEOUT_MS = 10_000;
const STALL_MS = 30_000;
const VERSION_TIMEOUT_MS = 30_000;
const CHECK_TIMEOUT_MS = 180_000;
const INSTALL_TIMEOUT_MS = 10 * 60_000;
/** Download, unpacked copy and a few renders. */
const SPACE_FACTOR = 4;

export type BlenderEngine = 'eevee' | 'cycles';

export interface BlenderRuntime {
  executable: string;
  version: string;
  /** installed: Orkas's copy was already here; existing: the user's own Blender. */
  source: 'downloaded' | 'installed' | 'existing';
  engines: BlenderEngine[];
  /** For Orkas's own copy: the executable relative to the Blender root. */
  managedPath?: string;
}

export interface BlenderProgress {
  phase: 'blender.download' | 'blender.install' | 'blender.check';
  message: string;
  data?: Record<string, unknown>;
}

export type BlenderErrorCode =
  | 'E_BLENDER_UNSUPPORTED'
  | 'E_BLENDER_DISK'
  | 'E_BLENDER_DOWNLOAD'
  | 'E_BLENDER_INSTALL'
  | 'E_BLENDER_CHECK'
  | 'E_BLENDER_CANCELLED';

export class BlenderUnavailable extends Error {
  constructor(readonly code: BlenderErrorCode, message: string) {
    super(message);
    this.name = 'BlenderUnavailable';
  }
}

export interface ProcessResult { code: number | null; stdout: string; stderr: string; timedOut: boolean }

export interface BlenderDeps {
  root: string;
  platform: NodeJS.Platform;
  arch: string;
  builds: Readonly<Record<string, BlenderBuild>>;
  urls: (build: BlenderBuild) => string[];
  fetch: typeof fetch;
  /** Executables of Blender installs the user may already have. */
  existing: () => Promise<string[]>;
  run: (file: string, args: string[], opts: { timeoutMs: number; signal?: AbortSignal; cwd?: string }) => Promise<ProcessResult>;
  freeBytes: (dir: string) => Promise<number | null>;
  /** Unpacks a Windows zip; bsdtar reads zip files. */
  tar: string;
  /** Where a response may come from after redirects. */
  acceptUrl: (url: string) => boolean;
  /** How long a download may go without a byte before the next source is tried. */
  stallMs: number;
}

// ── processes ────────────────────────────────────────────────────────────

const OUTPUT_CAP = 64 * 1024;

export function runProcess(file: string, args: string[], opts: { timeoutMs: number; signal?: AbortSignal; cwd?: string }): Promise<ProcessResult> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    const child = spawn(file, args, { cwd: opts.cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const kill = () => { try { child.kill('SIGKILL'); } catch { /* already gone */ } };
    const timer = setTimeout(() => { timedOut = true; kill(); }, opts.timeoutMs);
    const onAbort = () => kill();
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.on('data', (chunk: Buffer) => { if (stdout.length < OUTPUT_CAP) stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk: Buffer) => { if (stderr.length < OUTPUT_CAP) stderr += chunk.toString('utf8'); });
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      resolve({ code, stdout, stderr, timedOut });
    };
    child.once('error', (error) => { stderr += String(error.message || error); finish(null); });
    child.once('close', (code) => finish(code));
  });
}

// ── versions ─────────────────────────────────────────────────────────────

export function parseBlenderVersion(output: string): string | null {
  const match = /Blender\s+(\d+)\.(\d+)(?:\.(\d+))?/.exec(output);
  return match ? `${match[1]}.${match[2]}.${match[3] ?? '0'}` : null;
}

function versionParts(version: string): number[] {
  return version.split('.').map((part) => Number(part) || 0);
}

export function blenderVersionSupported(version: string): boolean {
  const [major, minor, patch] = versionParts(version);
  const [minMajor, minMinor, minPatch] = versionParts(BLENDER_MIN_VERSION);
  if (major > BLENDER_MAX_MAJOR) return false;
  if (major !== minMajor) return major > minMajor;
  if (minor !== minMinor) return minor > minMinor;
  return patch >= minPatch;
}

function newer(a: string, b: string): boolean {
  const pa = versionParts(a);
  const pb = versionParts(b);
  for (let i = 0; i < 3; i += 1) if (pa[i] !== pb[i]) return pa[i] > pb[i];
  return false;
}

// ── layout ───────────────────────────────────────────────────────────────

export function blenderTarget(platform: NodeJS.Platform, arch: string): string {
  return `${platform}-${arch}`;
}

export function managedDirName(build: BlenderBuild, target: string): string {
  return `${build.version}-${target}`;
}

export function managedExecutable(platform: NodeJS.Platform): string {
  return platform === 'darwin' ? path.join('Blender.app', 'Contents', 'MacOS', 'Blender') : 'blender.exe';
}

interface Marker {
  version: string;
  file: string;
  sha256: string;
  executable: string;
  engines: BlenderEngine[];
  installed_at: string;
}

async function readJson<T>(file: string): Promise<T | null> {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8')) as T;
  } catch {
    return null;
  }
}

async function isFile(file: string): Promise<boolean> {
  return fs.stat(file).then((st) => st.isFile(), () => false);
}

// ── render check ─────────────────────────────────────────────────────────

const CHECK_SCRIPT = `
import bpy, os, sys
engine, out = sys.argv[sys.argv.index("--") + 1:][:2]
scene = bpy.context.scene
scene.render.resolution_x = scene.render.resolution_y = 32
scene.render.resolution_percentage = 100
if engine == "eevee":
    for name in ("BLENDER_EEVEE", "BLENDER_EEVEE_NEXT"):
        try:
            scene.render.engine = name
            break
        except TypeError:
            pass
    scene.eevee.taa_render_samples = 1
else:
    scene.render.engine = "CYCLES"
    scene.cycles.samples = 1
    scene.cycles.device = "CPU"
scene.render.filepath = out
bpy.ops.render.render(write_still=True)
print("ORKAS_CHECK_OK" if os.path.getsize(out) > 0 else "ORKAS_CHECK_EMPTY")
`;

/** Renders one tiny frame per engine, each in its own process: EEVEE without a GPU may crash. */
export async function checkBlenderEngines(executable: string, deps: Pick<BlenderDeps, 'root' | 'run'>, signal?: AbortSignal): Promise<BlenderEngine[]> {
  await fs.mkdir(deps.root, { recursive: true });
  const dir = await fs.mkdtemp(path.join(deps.root, '.check-'));
  try {
    const engines: BlenderEngine[] = [];
    for (const engine of ['eevee', 'cycles'] as const) {
      if (signal?.aborted) throw new BlenderUnavailable('E_BLENDER_CANCELLED', 'Preparing Blender was cancelled.');
      const out = path.join(dir, `${engine}.png`);
      const result = await deps.run(executable, [
        '-b', '--factory-startup', '-Y', '--python-exit-code', '1', '--python-expr', CHECK_SCRIPT, '--', engine, out,
      ], { timeoutMs: CHECK_TIMEOUT_MS, signal, cwd: dir });
      if (result.code === 0 && result.stdout.includes('ORKAS_CHECK_OK') && await isFile(out)) engines.push(engine);
    }
    return engines;
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

// ── the user's own Blender ───────────────────────────────────────────────

export async function existingBlenderCandidates(platform: NodeJS.Platform = process.platform): Promise<string[]> {
  const out: string[] = [];
  const listDirs = async (parent: string, pattern: RegExp) => {
    const names = await fs.readdir(parent).catch(() => [] as string[]);
    return names.filter((name) => pattern.test(name)).sort().reverse().map((name) => path.join(parent, name));
  };
  if (platform === 'darwin') {
    const roots = ['/Applications', path.join(os.homedir(), 'Applications')];
    for (const root of roots) {
      for (const app of await listDirs(root, /^Blender.*\.app$/i)) out.push(path.join(app, 'Contents', 'MacOS', 'Blender'));
    }
    out.push(path.join(os.homedir(), 'Library', 'Application Support', 'Steam', 'steamapps', 'common', 'Blender', 'Blender.app', 'Contents', 'MacOS', 'Blender'));
  } else if (platform === 'win32') {
    for (const programs of [process.env.ProgramFiles, process.env['ProgramFiles(x86)']].filter((v): v is string => !!v)) {
      for (const dir of await listDirs(path.join(programs, 'Blender Foundation'), /^Blender/i)) out.push(path.join(dir, 'blender.exe'));
      out.push(path.join(programs, 'Steam', 'steamapps', 'common', 'Blender', 'blender.exe'));
    }
  }
  const present: string[] = [];
  for (const file of out) if (await isFile(file)) present.push(file);
  return present;
}

interface ExistingCacheRow { executable: string; mtimeMs: number; size: number; version: string | null; engines: BlenderEngine[] }

async function findExisting(deps: BlenderDeps, signal: AbortSignal | undefined, report: (p: BlenderProgress) => void): Promise<BlenderRuntime | null> {
  const cacheFile = path.join(deps.root, EXISTING_CACHE);
  const cache = (await readJson<ExistingCacheRow[]>(cacheFile)) ?? [];
  const rows: ExistingCacheRow[] = [];
  let best: BlenderRuntime | null = null;
  for (const executable of await deps.existing()) {
    const st = await fs.stat(executable).catch(() => null);
    if (!st) continue;
    let row = cache.find((r) => r.executable === executable && r.mtimeMs === st.mtimeMs && r.size === st.size);
    if (!row) {
      const probe = await deps.run(executable, ['-b', '--factory-startup', '--version'], { timeoutMs: VERSION_TIMEOUT_MS, signal });
      const version = parseBlenderVersion(probe.stdout);
      let engines: BlenderEngine[] = [];
      if (version && blenderVersionSupported(version)) {
        report({ phase: 'blender.check', message: `Checking the Blender ${version} already on this computer.` });
        engines = await checkBlenderEngines(executable, deps, signal);
      }
      row = { executable, mtimeMs: st.mtimeMs, size: st.size, version, engines };
    }
    rows.push(row);
    if (row.version && blenderVersionSupported(row.version) && row.engines.length
      && (!best || newer(row.version, best.version))) {
      best = { executable, version: row.version, source: 'existing', engines: row.engines };
    }
  }
  await fs.mkdir(deps.root, { recursive: true });
  await fs.writeFile(cacheFile, JSON.stringify(rows, null, 2)).catch(() => {});
  return best;
}

// ── download ─────────────────────────────────────────────────────────────

async function sha256File(file: string): Promise<string> {
  const hash = crypto.createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

function host(url: string): string {
  try { return new URL(url).host; } catch { return 'unknown'; }
}

/** Fastest first; a source that fails the probe or serves another size is dropped. */
async function rankSources(urls: string[], build: BlenderBuild, deps: BlenderDeps, signal?: AbortSignal): Promise<string[]> {
  const timed = await Promise.all(urls.map(async (url) => {
    const controller = new AbortController();
    const stop = () => controller.abort();
    const timer = setTimeout(stop, PROBE_TIMEOUT_MS);
    signal?.addEventListener('abort', stop, { once: true });
    const started = Date.now();
    try {
      const res = await deps.fetch(url, { headers: { Range: `bytes=0-${PROBE_BYTES - 1}` }, signal: controller.signal });
      const total = Number(/\/(\d+)$/.exec(res.headers.get('content-range') || '')?.[1]);
      if (res.status !== 206 || total !== build.bytes || !res.body || !deps.acceptUrl(res.url)) {
        await res.body?.cancel().catch(() => {});
        return null;
      }
      let received = 0;
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) received += chunk.byteLength;
      return received > 0 ? { url, rate: received / Math.max(1, Date.now() - started) } : null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
    }
  }));
  return timed.filter((t): t is { url: string; rate: number } => !!t).sort((a, b) => b.rate - a.rate).map((t) => t.url);
}

/** Appends to `partial` from its current size; resolves true when the file is complete. */
async function fetchInto(url: string, partial: string, build: BlenderBuild, deps: BlenderDeps,
  signal: AbortSignal | undefined, report: (received: number) => void): Promise<boolean> {
  let offset = await fs.stat(partial).then((st) => st.size, () => 0);
  if (offset > build.bytes) {
    await fs.rm(partial, { force: true });
    offset = 0;
  }
  if (offset === build.bytes) return true;
  const controller = new AbortController();
  const stop = () => controller.abort();
  signal?.addEventListener('abort', stop, { once: true });
  let stall = setTimeout(stop, deps.stallMs);
  try {
    const res = await deps.fetch(url, { headers: offset ? { Range: `bytes=${offset}-` } : {}, signal: controller.signal });
    if (!res.body || !deps.acceptUrl(res.url)) return false;
    if (offset && res.status === 200) {
      offset = 0; // the source ignored the range: start over from its first byte
    } else if (offset ? res.status !== 206 : res.status !== 200) {
      await res.body.cancel().catch(() => {});
      return false;
    }
    if (res.status === 206 && !(res.headers.get('content-range') || '').startsWith(`bytes ${offset}-`)) {
      await res.body.cancel().catch(() => {});
      return false;
    }
    const out = await fs.open(partial, offset ? 'a' : 'w');
    let received = offset;
    try {
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        clearTimeout(stall);
        stall = setTimeout(stop, deps.stallMs);
        if (received + chunk.byteLength > build.bytes) throw new Error('source sent more than the build size');
        await out.writeFile(chunk);
        received += chunk.byteLength;
        report(received);
      }
    } finally {
      await out.close();
    }
    return received === build.bytes;
  } catch {
    return false;
  } finally {
    controller.abort();
    clearTimeout(stall);
    signal?.removeEventListener('abort', stop);
  }
}

async function download(build: BlenderBuild, deps: BlenderDeps, signal: AbortSignal | undefined,
  progress: (p: BlenderProgress) => void): Promise<{ archive: string; source: string }> {
  const dir = path.join(deps.root, 'downloads');
  await fs.mkdir(dir, { recursive: true });
  const archive = path.join(dir, build.file);
  if (await isFile(archive) && await sha256File(archive) === build.sha256) return { archive, source: 'cache' };
  await fs.rm(archive, { force: true });
  const partial = `${archive}.part`;
  const mb = (n: number) => Math.round(n / 1024 / 1024);
  let lastReport = 0;
  const report = (received: number, from: string) => {
    const now = Date.now();
    if (now - lastReport < 1000 && received < build.bytes) return;
    lastReport = now;
    progress({
      phase: 'blender.download',
      message: `Downloading Blender ${build.version}: ${mb(received)} of ${mb(build.bytes)} MB from ${from}.`,
      data: { received, total: build.bytes, percent: Math.floor((received / build.bytes) * 100), source: from },
    });
  };
  const failed = new Set<string>();
  for (let round = 0; round < 2; round += 1) {
    const ranked = (await rankSources(deps.urls(build), build, deps, signal)).filter((url) => !failed.has(url));
    if (signal?.aborted) throw new BlenderUnavailable('E_BLENDER_CANCELLED', 'Preparing Blender was cancelled; the download resumes next time.');
    for (const url of ranked) {
      const complete = await fetchInto(url, partial, build, deps, signal, (received) => report(received, host(url)));
      if (signal?.aborted) throw new BlenderUnavailable('E_BLENDER_CANCELLED', 'Preparing Blender was cancelled; the download resumes next time.');
      if (!complete) continue;
      if (await sha256File(partial) === build.sha256) {
        await fs.rename(partial, archive);
        return { archive, source: host(url) };
      }
      // A complete file with the wrong bytes: its source cannot be trusted for this build.
      failed.add(url);
      await fs.rm(partial, { force: true });
      log.warn('blender download failed its checksum', { source: host(url), version: build.version });
    }
  }
  throw new BlenderUnavailable('E_BLENDER_DOWNLOAD',
    `Blender ${build.version} could not be downloaded from blender.org or its mirrors. Check the network or proxy; the download resumes where it stopped next time.`);
}

// ── install ──────────────────────────────────────────────────────────────

async function unpack(build: BlenderBuild, archive: string, stage: string, deps: BlenderDeps, signal?: AbortSignal): Promise<string> {
  if (build.file.endsWith('.dmg')) {
    const mount = await fs.mkdtemp(path.join(deps.root, '.mnt-'));
    const attach = await deps.run('/usr/bin/hdiutil', ['attach', '-nobrowse', '-readonly', '-noautoopen', '-noverify', '-mountpoint', mount, archive],
      { timeoutMs: INSTALL_TIMEOUT_MS, signal });
    if (attach.code !== 0) {
      await fs.rm(mount, { recursive: true, force: true }).catch(() => {});
      throw new BlenderUnavailable('E_BLENDER_INSTALL', `The Blender ${build.version} disk image could not be opened.`);
    }
    try {
      const copy = await deps.run('/usr/bin/ditto', [path.join(mount, 'Blender.app'), path.join(stage, 'Blender.app')], { timeoutMs: INSTALL_TIMEOUT_MS, signal });
      if (copy.code !== 0) throw new BlenderUnavailable('E_BLENDER_INSTALL', `Blender ${build.version} could not be copied out of its disk image.`);
    } finally {
      const detach = await deps.run('/usr/bin/hdiutil', ['detach', mount], { timeoutMs: 60_000 });
      if (detach.code !== 0) await deps.run('/usr/bin/hdiutil', ['detach', '-force', mount], { timeoutMs: 60_000 });
      await fs.rm(mount, { recursive: true, force: true }).catch(() => {});
    }
    return stage;
  }
  const result = await deps.run(deps.tar, ['-xf', archive, '-C', stage], { timeoutMs: INSTALL_TIMEOUT_MS, signal });
  if (result.code !== 0) throw new BlenderUnavailable('E_BLENDER_INSTALL', `The Blender ${build.version} archive could not be unpacked.`);
  // blender-<version>-windows-<arch>.zip holds one folder named like the file.
  const inner = path.join(stage, build.file.replace(/\.zip$/i, ''));
  return await isFile(path.join(inner, 'blender.exe')) ? inner : stage;
}

async function install(build: BlenderBuild, target: string, deps: BlenderDeps, signal: AbortSignal | undefined,
  progress: (p: BlenderProgress) => void): Promise<BlenderRuntime> {
  const free = await deps.freeBytes(deps.root);
  const need = build.bytes * SPACE_FACTOR;
  if (free !== null && free < need) {
    throw new BlenderUnavailable('E_BLENDER_DISK',
      `Blender needs about ${Math.ceil(need / 1024 ** 3)} GB free on the disk holding Orkas's data, and ${(free / 1024 ** 3).toFixed(1)} GB is free.`);
  }
  const started = Date.now();
  const { archive, source } = await download(build, deps, signal, progress);
  progress({ phase: 'blender.install', message: `Installing Blender ${build.version}.` });
  const stage = await fs.mkdtemp(path.join(deps.root, '.stage-'));
  const finalDir = path.join(deps.root, managedDirName(build, target));
  try {
    const unpacked = await unpack(build, archive, stage, deps, signal);
    const executable = path.join(unpacked, managedExecutable(deps.platform));
    if (!await isFile(executable)) throw new BlenderUnavailable('E_BLENDER_INSTALL', `Blender ${build.version} has no program where its release puts it.`);
    const probe = await deps.run(executable, ['-b', '--factory-startup', '--version'], { timeoutMs: VERSION_TIMEOUT_MS, signal });
    if (parseBlenderVersion(probe.stdout) !== build.version) {
      throw new BlenderUnavailable('E_BLENDER_INSTALL', `The installed Blender did not start as ${build.version}.`);
    }
    await fs.rm(finalDir, { recursive: true, force: true });
    await fs.rename(unpacked, finalDir);
  } finally {
    await fs.rm(stage, { recursive: true, force: true }).catch(() => {});
  }
  const executable = path.join(finalDir, managedExecutable(deps.platform));
  progress({ phase: 'blender.check', message: `Checking that Blender ${build.version} can render here.` });
  const engines = await checkBlenderEngines(executable, deps, signal);
  if (!engines.length) {
    throw new BlenderUnavailable('E_BLENDER_CHECK', `Blender ${build.version} is installed but could not render a test frame on this computer.`);
  }
  const marker: Marker = {
    version: build.version, file: build.file, sha256: build.sha256,
    executable: managedExecutable(deps.platform), engines, installed_at: new Date().toISOString(),
  };
  await fs.writeFile(path.join(finalDir, MARKER), JSON.stringify(marker, null, 2));
  await fs.rm(archive, { force: true }).catch(() => {});
  await prune(deps.root, managedDirName(build, target));
  log.info('blender installed', { version: build.version, source, engines, seconds: Math.round((Date.now() - started) / 1000) });
  return { executable, version: build.version, source: 'downloaded', engines, managedPath: path.join(managedDirName(build, target), managedExecutable(deps.platform)) };
}

/** Removes other versions, unpacking leftovers and downloads of other builds. */
async function prune(root: string, keep: string): Promise<void> {
  for (const name of await fs.readdir(root).catch(() => [] as string[])) {
    if (name === keep || name === 'downloads' || name === EXISTING_CACHE) continue;
    if (/^\d+\.\d+\.\d+-/.test(name) || name.startsWith('.stage-') || name.startsWith('.check-')) {
      await fs.rm(path.join(root, name), { recursive: true, force: true }).catch(() => {});
    }
  }
  await fs.rm(path.join(root, 'downloads'), { recursive: true, force: true }).catch(() => {});
}

async function installed(build: BlenderBuild, target: string, deps: BlenderDeps): Promise<BlenderRuntime | null> {
  const dir = path.join(deps.root, managedDirName(build, target));
  const marker = await readJson<Marker>(path.join(dir, MARKER));
  if (!marker || marker.version !== build.version || marker.sha256 !== build.sha256 || !marker.engines?.length) return null;
  const executable = path.join(dir, managedExecutable(deps.platform));
  if (!await isFile(executable)) return null;
  return {
    executable, version: build.version, source: 'installed', engines: marker.engines,
    managedPath: path.join(managedDirName(build, target), managedExecutable(deps.platform)),
  };
}

// ── entry ────────────────────────────────────────────────────────────────

export function defaultBlenderDeps(): BlenderDeps {
  return {
    root: BLENDER_VENV_ROOT,
    platform: process.platform,
    arch: process.arch,
    builds: BLENDER_BUILDS,
    urls: blenderBuildUrls,
    fetch: (input, init) => globalThis.fetch(input, init),
    existing: () => existingBlenderCandidates(process.platform),
    run: runProcess,
    freeBytes: async (dir) => {
      await fs.mkdir(dir, { recursive: true }).catch(() => {});
      const st = await fs.statfs(dir).catch(() => null);
      return st ? Number(st.bavail) * Number(st.bsize) : null;
    },
    tar: process.platform === 'win32'
      ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
      : '/usr/bin/tar',
    acceptUrl: (url) => url.startsWith('https:'),
    stallMs: STALL_MS,
  };
}

async function resolveBlender(deps: BlenderDeps, signal: AbortSignal | undefined, progress: (p: BlenderProgress) => void): Promise<BlenderRuntime> {
  await fs.mkdir(deps.root, { recursive: true });
  const target = blenderTarget(deps.platform, deps.arch);
  const build = deps.builds[target];
  if (build) {
    const ready = await installed(build, target, deps);
    if (ready) return ready;
  }
  const existing = await findExisting(deps, signal, progress);
  if (existing) return existing;
  if (!build) {
    throw new BlenderUnavailable('E_BLENDER_UNSUPPORTED',
      `Orkas has no Blender build for ${target}, and no Blender ${BLENDER_MIN_VERSION} or later is installed here.`);
  }
  return install(build, target, deps, signal, progress);
}

interface Flight {
  promise: Promise<BlenderRuntime>;
  controller: AbortController;
  waiters: number;
  listeners: Set<(p: BlenderProgress) => void>;
}

const flights = new Map<string, Flight>();

/**
 * One preparation per Blender root at a time; callers wait for the same one. The work is
 * cancelled only when every waiting caller has been cancelled; a download keeps its bytes.
 */
export async function ensureBlender(opts: {
  signal?: AbortSignal;
  onProgress?: (p: BlenderProgress) => void;
  deps?: BlenderDeps;
} = {}): Promise<BlenderRuntime> {
  const deps = opts.deps ?? defaultBlenderDeps();
  if (opts.signal?.aborted) throw new BlenderUnavailable('E_BLENDER_CANCELLED', 'Preparing Blender was cancelled.');
  let flight = flights.get(deps.root);
  if (!flight) {
    const controller = new AbortController();
    const listeners = new Set<(p: BlenderProgress) => void>();
    const created: Flight = {
      controller, listeners, waiters: 0,
      promise: resolveBlender(deps, controller.signal, (p) => { for (const listener of listeners) listener(p); })
        .finally(() => { if (flights.get(deps.root) === created) flights.delete(deps.root); }),
    };
    created.promise.catch(() => {});
    flight = created;
    flights.set(deps.root, flight);
  }
  const current = flight;
  current.waiters += 1;
  if (opts.onProgress) current.listeners.add(opts.onProgress);
  let onAbort: (() => void) | undefined;
  const cancelled = new Promise<never>((_, reject) => {
    if (!opts.signal) return;
    onAbort = () => reject(new BlenderUnavailable('E_BLENDER_CANCELLED', 'Preparing Blender was cancelled; the download resumes next time.'));
    opts.signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([current.promise, cancelled]);
  } catch (error) {
    if (error instanceof BlenderUnavailable) throw error;
    log.warn('blender preparation failed', { error: logErrorSummary(error, { closed: true }) });
    throw new BlenderUnavailable('E_BLENDER_INSTALL', 'Blender could not be prepared on this computer.');
  } finally {
    if (onAbort) opts.signal?.removeEventListener('abort', onAbort);
    if (opts.onProgress) current.listeners.delete(opts.onProgress);
    current.waiters -= 1;
    if (current.waiters === 0 && opts.signal?.aborted) current.controller.abort();
  }
}

// ── the scene kit ────────────────────────────────────────────────────────

/** Where a production keeps the kit its scene scripts import, relative to the production. */
export const BLENDER_KIT_REL = 'blender/kit';
const KIT_RECORD = 'kit.json';

interface KitRecord { name: string; version: string; files: Record<string, string> }

function kitVersion(record: KitRecord | null): number {
  const n = Number(record?.version);
  return Number.isInteger(n) && n > 0 ? n : 0;
}

async function readKit(dir: string): Promise<KitRecord | null> {
  const record = await readJson<KitRecord>(path.join(dir, KIT_RECORD));
  if (!record || !kitVersion(record) || !record.files || typeof record.files !== 'object') return null;
  for (const [name, digest] of Object.entries(record.files)) {
    if (name.includes('/') || name.includes('\\') || name.startsWith('.') || !/^[0-9a-f]{64}$/.test(String(digest))) return null;
  }
  return record;
}

/** The kit in the installed VideoStudio Skill when it has one, else the one bundled with the app. */
export function blenderKitSources(installedAgentDir?: string): string[] {
  const installed = installedAgentDir
    ? [path.join(installedAgentDir, 'skills', 'video-studio', 'assets', 'blender', 'kit')]
    : [];
  return [...installed, ...builtinSkillAssetCandidates(path.join('blender', 'kit'))];
}

/**
 * Copies the kit into `<production>/blender/kit`. A newer kit replaces an older one, since
 * the kit keeps its functions working across versions; the same version only gets missing
 * files back, so a file someone edited stays as it is.
 */
export async function provideBlenderKit(productionDirAbs: string, sources: string[]): Promise<{ dir: string; version: string; copied: string[] }> {
  let source: { dir: string; record: KitRecord } | null = null;
  for (const dir of sources) {
    const record = await readKit(dir);
    if (record) { source = { dir, record }; break; }
  }
  if (!source) throw new BlenderUnavailable('E_BLENDER_INSTALL', 'The VideoStudio Blender kit is missing from this installation.');
  const target = path.join(productionDirAbs, ...BLENDER_KIT_REL.split('/'));
  const current = await readKit(target);
  const replace = kitVersion(source.record) > kitVersion(current);
  const copied: string[] = [];
  await fs.mkdir(target, { recursive: true });
  for (const [name, digest] of Object.entries(source.record.files)) {
    const to = path.join(target, name);
    if (!replace && await isFile(to)) continue;
    const bytes = await fs.readFile(path.join(source.dir, name)).catch(() => null);
    if (!bytes || crypto.createHash('sha256').update(bytes).digest('hex') !== digest) {
      throw new BlenderUnavailable('E_BLENDER_INSTALL', `The VideoStudio Blender kit file ${name} does not match its record.`);
    }
    await fs.writeFile(to, bytes);
    copied.push(name);
  }
  if (replace || !current) await fs.copyFile(path.join(source.dir, KIT_RECORD), path.join(target, KIT_RECORD));
  return { dir: BLENDER_KIT_REL, version: replace || !current ? source.record.version : current.version, copied };
}

/** The start of a command that runs a scene script with this Blender, in the shell's syntax. */
export function blenderCommand(runtime: BlenderRuntime, platform: NodeJS.Platform = process.platform): string {
  const flags = '-b --factory-startup -Y --python-exit-code 1 -P';
  if (platform === 'win32') {
    const exe = runtime.managedPath
      ? `$env:ORKAS_VENV_ROOT\\blender\\${runtime.managedPath.split(/[\\/]/).join('\\')}`
      : runtime.executable;
    return `& "${exe}" ${flags}`;
  }
  const exe = runtime.managedPath ? `$ORKAS_VENV_ROOT/blender/${runtime.managedPath.split(path.sep).join('/')}` : runtime.executable;
  return `"${exe}" ${flags}`;
}
