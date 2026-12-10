import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const TEST_NODE = process.env.ORKAS_TEST_NODE || process.execPath;

// Integration tests for bin/orkas-pkg.cjs — install/scan/registry/shim
// lifecycle against real local git repos (git clone accepts a local path
// source, so no network involved). The registry written here is the
// contract consumed by features/packages.ts + run-skill.cjs.

const TEST_UID = 'u1';
let tmpDir: string;
let wsRoot: string;
const tmpDirs: string[] = [];

const gitAvailable = spawnSync('git', ['--version'], { encoding: 'utf8' }).status === 0;
const itOnNonWindows = process.platform === 'win32' ? it.skip : it;

function pkgsDir(): string {
  return path.join(wsRoot, TEST_UID, 'local', 'packages');
}

function git(cwd: string, ...args: string[]): void {
  const r = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t.t',
      GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t.t',
    },
  });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
}

/** Create a local git repo fixture with the given files. */
function makeRepo(name: string, files: Record<string, string>): string {
  const repo = path.join(tmpDir, 'repos', name);
  fs.mkdirSync(repo, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(repo, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  git(repo, 'init', '-q');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'init');
  return repo;
}

function runPkgWithOptions(args: string[], options: { cwd?: string; env?: Record<string, string> } = {}) {
  const pcRoot = process.cwd();
  const r = spawnSync(TEST_NODE, [path.join(pcRoot, 'bin', 'orkas-pkg.cjs'), ...args], {
    cwd: options.cwd ?? pcRoot,
    encoding: 'utf8',
    env: {
      ...process.env,
      ...options.env,
      ORKAS_WORKSPACE_ROOT: wsRoot,
      ORKAS_UID: TEST_UID,
      ORKAS_PC_DIR: pcRoot,
    },
  });
  // git clone progress is inherited onto stderr, so the JSON payload is the
  // trailing `{...}` block of whichever stream carries the result.
  const text = (r.status === 0 ? r.stdout : r.stderr) || '';
  const start = text.indexOf('{');
  let json: any = null;
  if (start !== -1) {
    try { json = JSON.parse(text.slice(start)); } catch { /* asserted by callers */ }
  }
  return { status: r.status, json, stdout: r.stdout, stderr: r.stderr };
}

function runPkg(...args: string[]) {
  return runPkgWithOptions(args);
}

/** Pause a real CLI at a filesystem boundary; only the schedule is injected. */
function scheduledPkg(hook: string, ...args: string[]) {
  const id = fs.mkdtempSync(path.join(tmpDir, 'schedule-'));
  const ready = path.join(id, 'ready');
  const gate = path.join(id, 'gate');
  const preload = path.join(id, 'preload.cjs');
  fs.writeFileSync(preload, `
    const fs = require('node:fs');
    const lockPath = ${JSON.stringify(path.join(pkgsDir(), '_registry.lock'))};
    const pause = () => {
      fs.writeFileSync(${JSON.stringify(ready)}, 'ready');
      const until = Date.now() + 10000;
      const signal = new Int32Array(new SharedArrayBuffer(4));
      while (!fs.existsSync(${JSON.stringify(gate)})) {
        if (Date.now() > until) throw new Error('test schedule timed out');
        Atomics.wait(signal, 0, 0, 5);
      }
    };
    ${hook}
  `);
  const child = spawn(TEST_NODE, ['--require', preload, path.join(process.cwd(), 'bin', 'orkas-pkg.cjs'), ...args], {
    cwd: process.cwd(), windowsHide: true,
    env: { ...process.env, ORKAS_WORKSPACE_ROOT: wsRoot, ORKAS_UID: TEST_UID },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '', stderr = '';
  child.stdout.on('data', data => { stdout += data; });
  child.stderr.on('data', data => { stderr += data; });
  const done = new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', status => resolve({ status, stdout, stderr }));
  }).then(result => {
    // Account for the non-result stream as well as the JSON asserted below.
    if (result.status === 0) expect(result.stderr).toBe('');
    else expect(result.stdout).toBe('');
    if (result.status === null) expect(result.stderr).toBe('');
    return result;
  });
  return { child, done, release: () => fs.writeFileSync(gate, 'go'),
    async pausedOrExited() {
      const until = Date.now() + 5000;
      while (!fs.existsSync(ready) && child.exitCode === null) {
        if (Date.now() > until) throw new Error('CLI did not reach scheduled boundary');
        await new Promise(resolve => setTimeout(resolve, 5));
      }
      return fs.existsSync(ready);
    },
  };
}

const PAUSE_AFTER_OWNER_READ = `
  const read = fs.readFileSync;
  let armed = true;
  fs.readFileSync = function(file, ...args) {
    const value = read.call(this, file, ...args);
    if (armed && String(file) === lockPath) { armed = false; pause(); }
    return value;
  };
`;

const PAUSE_AFTER_OWNER_WRITE = `
  const open = fs.openSync, write = fs.writeSync;
  let lockFd, armed = true;
  fs.openSync = function(file, ...args) {
    const fd = open.call(this, file, ...args);
    if (String(file) === lockPath) lockFd = fd;
    return fd;
  };
  fs.writeSync = function(fd, ...args) {
    const count = write.call(this, fd, ...args);
    if (armed && fd === lockFd) { armed = false; pause(); }
    return count;
  };
`;

function runPkgInput(input: string, ...args: string[]) {
  const pcRoot = process.cwd();
  const r = spawnSync(TEST_NODE, [path.join(pcRoot, 'bin', 'orkas-pkg.cjs'), ...args], {
    cwd: pcRoot,
    encoding: 'utf8',
    input,
    env: { ...process.env, ORKAS_WORKSPACE_ROOT: wsRoot, ORKAS_UID: TEST_UID, ORKAS_PC_DIR: pcRoot },
  });
  const text = (r.status === 0 ? r.stdout : r.stderr) || '';
  const start = text.indexOf('{');
  let json: any = null;
  if (start !== -1) { try { json = JSON.parse(text.slice(start)); } catch { /* asserted by callers */ } }
  return { status: r.status, json, stdout: r.stdout, stderr: r.stderr };
}

function companionFile(pkg: string): string {
  return path.join(wsRoot, TEST_UID, 'local', 'package_skills', pkg, 'SKILL.md');
}

function readRegistry(): any {
  return JSON.parse(fs.readFileSync(path.join(pkgsDir(), '_registry.json'), 'utf8'));
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-pkg-'));
  tmpDirs.push(tmpDir);
  wsRoot = path.join(tmpDir, 'data');
  fs.mkdirSync(wsRoot, { recursive: true });
});

afterAll(() => {
  if (process.platform === 'win32') {
    // Git for Windows marks clone metadata hidden. Clean from the stock Node
    // helper rather than Electron's still-live worker process, which can keep
    // freshly cloned trees undeletable until the worker exits.
    const cleanup = spawnSync(TEST_NODE, [
      '-e',
      'const fs=require("node:fs");for(const p of process.argv.slice(1))fs.rmSync(p,{recursive:true,force:true,maxRetries:20,retryDelay:100});',
      ...tmpDirs,
    ], { encoding: 'utf8', windowsHide: true });
    if (cleanup.status !== 0) throw new Error(`Windows temp cleanup failed: ${cleanup.stderr}`);
  } else {
    for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('orkas-pkg.cjs source invariants', () => {
  it('hides dependency subprocess windows on Windows', () => {
    const source = fs.readFileSync(path.join(process.cwd(), 'bin', 'orkas-pkg.cjs'), 'utf8');
    const body = source.match(/function run\(cmd, args, opts\) \{[\s\S]*?\n\}/)?.[0] ?? '';

    expect(body).toContain('windowsHide: true');
  });
});

describe('orkas-pkg.cjs registry lock recovery', () => {
  it('backs off before creating a shared lock when both contenders have announced', async () => {
    const hook = `
      const readdir = fs.readdirSync;
      let armed = true;
      fs.readdirSync = function(dir, ...args) {
        if (armed && String(dir).endsWith('.registry-lock-claims')) { armed = false; pause(); }
        return readdir.call(this, dir, ...args);
      };
    `;
    const first = scheduledPkg(hook, 'remove', 'missing');
    let second: ReturnType<typeof scheduledPkg> | undefined;
    try {
      expect(await first.pausedOrExited()).toBe(true);
      second = scheduledPkg(hook, 'remove', 'missing');
      expect(await second.pausedOrExited()).toBe(true);
      first.release();
      const rejected = await first.done;
      expect(rejected.status).toBe(75);
      expect(JSON.parse(rejected.stderr).error).toMatch(/operation is in progress/);
      expect(fs.existsSync(path.join(pkgsDir(), '_registry.lock'))).toBe(false);
      second.release();
      const accepted = await second.done;
      expect(accepted.status).toBe(66);
      expect(JSON.parse(accepted.stderr).error).toMatch(/is not installed/);
      expect(fs.readdirSync(path.join(pkgsDir(), '.registry-lock-claims'))).toEqual([]);
    } finally { first.release(); second?.release(); await first.done; if (second) await second.done; }
  });

  it('does not let two reclaimers enter package mutations together', async () => {
    fs.mkdirSync(pkgsDir(), { recursive: true });
    const exited = spawnSync(TEST_NODE, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' });
    expect(exited.status).toBe(0);
    fs.writeFileSync(path.join(pkgsDir(), '_registry.lock'), exited.stdout);
    for (const name of ['first', 'second']) fs.mkdirSync(path.join(pkgsDir(), name));
    fs.writeFileSync(path.join(pkgsDir(), '_registry.json'), JSON.stringify({ version: 1,
      packages: ['first', 'second'].map(name => ({ name, kind: 'skill', skill_roots: [], bin_entries: [] })),
    }));
    const first = scheduledPkg(PAUSE_AFTER_OWNER_READ, 'remove', 'first');
    let second: ReturnType<typeof scheduledPkg> | undefined;
    try {
      expect(await first.pausedOrExited()).toBe(true);
      second = scheduledPkg(PAUSE_AFTER_OWNER_WRITE, 'remove', 'second');
      const secondOwnsLock = await second.pausedOrExited();
      first.release();
      const a = await first.done;
      // Either contender may win, but the other cannot mutate while it owns the lock.
      if (secondOwnsLock) {
        expect(a.status).toBe(75);
        expect(fs.readFileSync(path.join(pkgsDir(), '_registry.lock'), 'utf8')).toBe(String(second.child.pid));
      }
      second.release();
      const b = await second.done;
      expect([a.status, b.status].sort()).toEqual([0, 75]);
      const winner = a.status === 0 ? 'first' : 'second';
      const loser = a.status === 0 ? 'second' : 'first';
      expect(JSON.parse((a.status === 0 ? a : b).stdout)).toMatchObject({ ok: true, action: 'remove', name: winner });
      expect(JSON.parse((a.status === 75 ? a : b).stderr)).toMatchObject({ ok: false, error: expect.stringMatching(/operation is in progress/) });
      expect(readRegistry().packages.map((p: { name: string }) => p.name)).toEqual([loser]);
      expect(fs.existsSync(path.join(pkgsDir(), loser))).toBe(true);
      expect(fs.existsSync(path.join(pkgsDir(), winner))).toBe(false);
      expect(fs.existsSync(path.join(pkgsDir(), '_registry.lock'))).toBe(false);
      expect(fs.readdirSync(path.join(pkgsDir(), '.registry-lock-claims'))).toEqual([]);
    } finally {
      first.release(); second?.release();
      await first.done; if (second) await second.done;
    }
  });

  it.each(['replace', 'overwrite'] as const)('leaves a foreign lock intact on process.exit (%s)', async mode => {
    fs.mkdirSync(pkgsDir(), { recursive: true });
    const lockPath = path.join(pkgsDir(), '_registry.lock');
    const operation = scheduledPkg(`
      const exit = process.exit;
      process.exit = function(code) {
        ${mode === 'replace' ? 'fs.unlinkSync(lockPath);' : ''}
        fs.writeFileSync(lockPath, ${JSON.stringify(String(process.pid))});
        return exit.call(this, code);
      };
    `, 'remove', 'missing');
    const result = await operation.done;
    expect(result.status).toBe(66);
    expect(JSON.parse(result.stderr).error).toMatch(/is not installed/);
    expect(fs.readFileSync(lockPath, 'utf8')).toBe(String(process.pid));
    expect(fs.readdirSync(path.join(pkgsDir(), '.registry-lock-claims'))).toEqual([]);
  });

  it('recovers after a holder is killed without leaving another permanent recovery lock', async () => {
    const holder = scheduledPkg(PAUSE_AFTER_OWNER_WRITE, 'remove', 'missing');
    try {
      expect(await holder.pausedOrExited()).toBe(true);
      expect(runPkg('remove', 'missing').status).toBe(75);
      // The same machine can operate another account without sharing its lock.
      const otherUser = spawnSync(TEST_NODE, [path.join(process.cwd(), 'bin', 'orkas-pkg.cjs'), 'remove', 'missing'], {
        encoding: 'utf8', timeout: 5000, windowsHide: true,
        env: { ...process.env, ORKAS_WORKSPACE_ROOT: wsRoot, ORKAS_UID: 'u2' },
      });
      expect(otherUser.status).toBe(66);
      expect(JSON.parse(otherUser.stderr).error).toMatch(/is not installed/);
      expect(fs.readFileSync(path.join(pkgsDir(), '_registry.lock'), 'utf8')).toBe(String(holder.child.pid));
      holder.child.kill('SIGKILL');
      await holder.done;
      const recovered = runPkg('remove', 'missing');
      expect(recovered.status).toBe(66);
      expect(recovered.json.error).toMatch(/is not installed/);
      expect(fs.existsSync(path.join(pkgsDir(), '_registry.lock'))).toBe(false);
      expect(fs.readdirSync(path.join(pkgsDir(), '.registry-lock-claims'))).toEqual([]);
    } finally { holder.release(); if (holder.child.exitCode === null) holder.child.kill(); await holder.done; }
  });

  it('cleans its intent after an acquisition exception so a subsequent operation can proceed', async () => {
    const operation = scheduledPkg(`
      const readdir = fs.readdirSync;
      fs.readdirSync = function(dir, ...args) {
        if (String(dir).endsWith('.registry-lock-claims')) throw Object.assign(new Error('fixture access denied'), { code: 'EACCES' });
        return readdir.call(this, dir, ...args);
      };
    `, 'remove', 'missing');
    const failed = await operation.done;
    expect(failed.status).toBe(1);
    expect(JSON.parse(failed.stderr)).toMatchObject({ ok: false, error: 'fixture access denied' });
    expect(fs.existsSync(path.join(pkgsDir(), '_registry.lock'))).toBe(false);
    expect(fs.readdirSync(path.join(pkgsDir(), '.registry-lock-claims'))).toEqual([]);
    const recovered = runPkg('remove', 'missing');
    expect(recovered.status).toBe(66);
    expect(recovered.json.error).toMatch(/is not installed/);
  });

  it('preserves an intent whose process liveness cannot be queried', async () => {
    const claimsDir = path.join(pkgsDir(), '.registry-lock-claims');
    fs.mkdirSync(claimsDir, { recursive: true });
    const foreignClaim = `${process.pid}-${'a'.repeat(32)}`;
    fs.writeFileSync(path.join(claimsDir, foreignClaim), '');
    const operation = scheduledPkg(`
      const kill = process.kill;
      process.kill = function(pid, signal) {
        if (pid === ${process.pid}) throw Object.assign(new Error('fixture permission denied'), { code: 'EPERM' });
        return kill.call(this, pid, signal);
      };
    `, 'remove', 'missing');
    const rejected = await operation.done;
    expect(rejected.status).toBe(75);
    expect(JSON.parse(rejected.stderr).error).toMatch(/operation is in progress/);
    expect(fs.readdirSync(claimsDir)).toEqual([foreignClaim]);
    expect(fs.existsSync(path.join(pkgsDir(), '_registry.lock'))).toBe(false);
  });

  it('reclaims a recent lock left by an abruptly terminated package process', () => {
    const exited = spawnSync(TEST_NODE, ['-e', 'process.stdout.write(String(process.pid))'], {
      encoding: 'utf8',
      windowsHide: true,
    });
    expect(exited.status).toBe(0);

    fs.mkdirSync(pkgsDir(), { recursive: true });
    const lockPath = path.join(pkgsDir(), '_registry.lock');
    const deadPid = exited.stdout.trim();
    fs.writeFileSync(lockPath, deadPid, 'utf8');
    const abandonedStaging = path.join(pkgsDir(), `.staging-abandoned-${deadPid}`);
    const unrelatedStaging = path.join(pkgsDir(), `.staging-unrelated-${process.pid}`);
    fs.mkdirSync(abandonedStaging);
    fs.mkdirSync(unrelatedStaging);

    const r = runPkg('remove', 'missing');
    expect(r.status).toBe(66);
    expect(r.json.error).toMatch(/is not installed/i);
    expect(fs.existsSync(lockPath)).toBe(false);
    expect(fs.existsSync(abandonedStaging)).toBe(false);
    expect(fs.existsSync(unrelatedStaging)).toBe(true);
  });

  it('keeps a lock while its owning package process is alive, even after the mtime fallback age', () => {
    fs.mkdirSync(pkgsDir(), { recursive: true });
    const lockPath = path.join(pkgsDir(), '_registry.lock');
    fs.writeFileSync(lockPath, String(process.pid), 'utf8');
    const old = new Date(Date.now() - 11 * 60 * 1000);
    fs.utimesSync(lockPath, old, old);

    const r = runPkg('remove', 'missing');
    expect(r.status).toBe(75);
    expect(r.json.error).toMatch(/operation is in progress/i);
    expect(fs.readFileSync(lockPath, 'utf8')).toBe(String(process.pid));
  });

  it('keeps the mtime fallback for legacy locks without an owner PID', () => {
    fs.mkdirSync(pkgsDir(), { recursive: true });
    const lockPath = path.join(pkgsDir(), '_registry.lock');
    fs.writeFileSync(lockPath, 'legacy-lock', 'utf8');
    const old = new Date(Date.now() - 11 * 60 * 1000);
    fs.utimesSync(lockPath, old, old);

    const r = runPkg('remove', 'missing');
    expect(r.status).toBe(66);
    expect(r.json.error).toMatch(/is not installed/i);
    expect(fs.existsSync(lockPath)).toBe(false);
  });
});

describe.skipIf(!gitAvailable)('orkas-pkg.cjs', () => {
  it('requires a CLI on the automatic package route and keeps explicit whole-repository installation available', () => {
    const repo = makeRepo('standalone-skill', {
      'SKILL.md': '---\nname: standalone-skill\ndescription: Editing workflow\n---\nReview the draft.',
      'package.json': JSON.stringify({ name: 'standalone-skill', bin: 'missing-launcher.js' }),
      'scripts/check.py': 'print("report")',
    });
    const rejected = runPkg('install', repo, '--require-cli');
    expect(rejected.status).not.toBe(0);
    expect(rejected.json).toMatchObject({ ok: false, code: 'package_cli_required' });
    expect(fs.existsSync(path.join(pkgsDir(), 'standalone-skill'))).toBe(false);
    expect(fs.existsSync(path.join(pkgsDir(), '_registry.json'))).toBe(false);
    expect(runPkg('install', repo).json).toMatchObject({ ok: true, skill_roots: ['.'] });

    const mixed = makeRepo('workspace-suite', {
      'package.json': JSON.stringify({ name: 'workspace-suite', bin: { 'workspace-suite': 'cli.js' } }),
      'cli.js': '#!/usr/bin/env node\nconsole.log("workspace")',
      'skills/agenda/SKILL.md': '---\nname: agenda\ndescription: Read Calendar.\n---\nUse the workspace suite.',
    });
    expect(runPkg('install', mixed, '--require-cli').json).toMatchObject({
      ok: true, kind: 'both', bin_entries: ['workspace-suite'],
    });
  });

  it('installs a skill-shaped repo verbatim and records skill roots', () => {
    const repo = makeRepo('skillpack', {
      'SKILL.md': '---\nname: skillpack\ndescription: top-level\n---\nbody',
      'skills/sub-a/SKILL.md': '---\nname: sub-a\ndescription: nested\n---\nbody',
      'README.md': 'hello',
    });
    const r = runPkg('install', repo);
    expect(r.status).toBe(0);
    expect(r.json.ok).toBe(true);
    expect(r.json.kind).toBe('skill');
    expect(r.json.skill_roots).toEqual(expect.arrayContaining(['.', 'skills']));

    // Verbatim hosting: SKILL.md content untouched (no frontmatter rewrite).
    const installed = path.join(pkgsDir(), 'skillpack');
    expect(fs.readFileSync(path.join(installed, 'SKILL.md'), 'utf8'))
      .toBe('---\nname: skillpack\ndescription: top-level\n---\nbody');

    const reg = readRegistry();
    expect(reg.packages).toHaveLength(1);
    expect(reg.packages[0].enabled).toBe(true);
    expect(reg.packages[0].commit).toMatch(/^[0-9a-f]{40}$/);
  });

  it('reports a missing local source from the working directory and installs after correcting the path', () => {
    const repo = makeRepo('local skill', { 'SKILL.md': '---\nname: local-skill\ndescription: Example\n---\nBody' });
    const cwd = path.join(tmpDir, 'task');
    fs.mkdirSync(cwd);
    const relativeSource = '.' + path.sep + path.basename(repo);
    const failure = runPkgWithOptions(['install', relativeSource, '--name', 'local-skill'], { cwd });

    expect(failure.status).toBe(76);
    expect(failure.json).toMatchObject({
      ok: false, code: 'local_source_unavailable', error: expect.stringMatching(/working directory.*absolute path/i),
    });
    expect(fs.existsSync(path.join(pkgsDir(), '_registry.json'))).toBe(false);
    expect(fs.existsSync(path.join(pkgsDir(), 'local-skill'))).toBe(false);

    const installed = runPkgWithOptions(['install', repo, '--name', 'local-skill'], { cwd });
    expect(installed.status).toBe(0);
    expect(installed.json).toMatchObject({ ok: true, kind: 'skill', skill_roots: ['.'] });
    expect(readRegistry().packages).toEqual([
      expect.objectContaining({ name: 'local-skill', kind: 'skill', enabled: true, skill_roots: ['.'] }),
    ]);
  });

  it('rejects a repo with neither skills nor CLI entry points', () => {
    const repo = makeRepo('agent-only', { 'README.md': 'agent stuff', 'agent.yaml': 'x' });
    const r = runPkg('install', repo);
    expect(r.status).toBe(65);
    expect(r.json.ok).toBe(false);
    expect(r.json.error).toContain('not installable');
    // Nothing promoted, no registry entry.
    expect(fs.existsSync(path.join(pkgsDir(), 'agent-only'))).toBe(false);
  });

  it('records CLI bin entries, creates shims, and defers deps without consent', () => {
    const repo = makeRepo('clitool', {
      'package.json': JSON.stringify({
        name: 'clitool',
        version: '1.0.0',
        bin: { clitool: 'bin/cli.js' },
        dependencies: { 'left-pad': '^1.0.0' },
      }),
      'bin/cli.js': '#!/usr/bin/env node\nconsole.log("hi")\n',
    });
    const r = runPkg('install', repo);
    expect(r.status).toBe(0);
    expect(r.json.kind).toBe('cli');
    expect(r.json.shims).toEqual(['clitool']);
    // Deps declared but no --consent-deps → reported, NOT installed.
    expect(r.json.deps_pending_consent).toEqual(['npm install --omit=dev']);
    expect(r.json.deps_installed).toEqual([]);
    expect(fs.existsSync(path.join(pkgsDir(), 'clitool', 'node_modules'))).toBe(false);

    // Shim exists, is executable, and targets the package entry file.
    const shim = path.join(pkgsDir(), '.bin', 'clitool');
    const content = fs.readFileSync(shim, 'utf8');
    expect(content).toContain(path.join(pkgsDir(), 'clitool', 'bin/cli.js'));
    expect(content).toContain('ORKAS_BUNDLED_NODE');
    expect(content).not.toContain('ORKAS_NODE');
  });

  it('records package-local native executables and creates shims', () => {
    const nativeFile = process.platform === 'win32' ? 'native-tool.exe' : 'native-tool';
    const repo = makeRepo('nativepkg', {
      'package.json': JSON.stringify({
        name: '@vendor/nativepkg',
        version: '1.0.0',
        private: true,
      }),
      'skills/native/SKILL.md': '---\nname: native\ndescription: native\n---\n',
      [`npm/bin/${nativeFile}`]: process.platform === 'win32' ? 'MZ-test-fixture' : '#!/bin/sh\nprintf "native tool\\n"\n',
      'npm/bin/README.md': 'not executable',
    });
    if (process.platform !== 'win32') {
      fs.chmodSync(path.join(repo, 'npm', 'bin', nativeFile), 0o755);
      git(repo, 'add', '--chmod=+x', `npm/bin/${nativeFile}`);
      git(repo, 'commit', '-qm', 'mark native executable');
    }

    const r = runPkg('install', repo);
    expect(r.status).toBe(0);
    expect(r.json.kind).toBe('both');
    expect(r.json.bin_entries).toEqual(['native-tool']);
    expect(r.json.shims).toEqual(['native-tool']);
    const regEntry = readRegistry().packages[0];
    expect(regEntry.bin_entries).toEqual([{ name: 'native-tool', target: `npm/bin/${nativeFile}`, runtime: 'native' }]);

    const shim = fs.readFileSync(path.join(pkgsDir(), '.bin', 'native-tool'), 'utf8');
    expect(shim).toContain(path.join(pkgsDir(), 'nativepkg', 'npm/bin/native-tool'));
  });

  it('withholds an npm-subdirectory launcher until its own install command is authorized', () => {
    const repo = makeRepo('nested-cli', {
      'skills/agenda/SKILL.md': '---\nname: agenda\ndescription: Calendar workflow\n---\nBody',
      'npm/package.json': JSON.stringify({
        name: 'nested-cli', bin: { 'nested-cli': 'run.js' }, scripts: { postinstall: 'node bootstrap.js' },
      }),
      'npm/run.js': 'console.log("launcher")',
      'npm/bootstrap.js': 'throw new Error("This test uses a fake npm executable.");',
    });
    const command = 'npm install --prefix npm --omit=dev';
    expect(runPkg('install', repo, '--require-cli').json).toMatchObject({
      ok: true, kind: 'both', bin_entries: ['nested-cli'], shims: [], deps_pending_consent: [command],
    });
    expect(fs.existsSync(path.join(pkgsDir(), '.bin', 'nested-cli'))).toBe(false);

    // Root-only consent from an older client does not cover the nested project.
    const registry = readRegistry();
    registry.packages[0].deps_consent = true;
    fs.writeFileSync(path.join(pkgsDir(), '_registry.json'), JSON.stringify(registry));
    const fakeBin = path.join(tmpDir, 'nested-fake-bin');
    const npmPath = path.join(fakeBin, process.platform === 'win32' ? 'npm.cmd' : 'npm');
    const argvLog = path.join(tmpDir, 'nested-npm-args');
    fs.mkdirSync(fakeBin, { recursive: true });
    fs.writeFileSync(npmPath, process.platform === 'win32'
      ? '@echo off\r\necho %*> "%NPM_ARGS_LOG%"\r\n'
      : '#!/bin/sh\nprintf "%s\\n" "$*" > "$NPM_ARGS_LOG"\n', { mode: 0o755 });
    const env = { PATH: fakeBin + path.delimiter + process.env.PATH, NPM_ARGS_LOG: argvLog };
    expect(runPkgWithOptions(['update', 'nested-cli'], { env }).json).toMatchObject({
      deps_installed: [], deps_pending_consent: [command], shims: [],
    });
    expect(fs.existsSync(argvLog)).toBe(false);
    expect(runPkgWithOptions(['consent-deps', 'nested-cli'], { env }).json).toMatchObject({
      ok: true, shims: ['nested-cli'], deps_installed: [command],
    });
    expect(fs.readFileSync(argvLog, 'utf8').trim()).toBe('install --prefix npm --omit=dev --no-fund --no-audit');
    expect(readRegistry().packages[0].npm_subdir_deps_consent).toBe(true);
  });

  it('installs Node deps under the user package tree with Orkas npm cache/prefix', () => {
    const repo = makeRepo('npmpkg', {
      'package.json': JSON.stringify({
        name: 'npmpkg',
        version: '1.0.0',
        bin: { npmpkg: 'bin/cli.js' },
        dependencies: { 'left-pad': '1.3.0' },
      }),
      'package-lock.json': JSON.stringify({ name: 'npmpkg', lockfileVersion: 3, packages: {} }),
      'bin/cli.js': '#!/usr/bin/env node\nconsole.log("hi")\n',
    });
    const fakeBin = path.join(tmpDir, 'fake-bin');
    const fakeNpm = path.join(fakeBin, process.platform === 'win32' ? 'npm.cmd' : 'npm');
    const argsLog = path.join(tmpDir, 'npm-args.log');
    const cacheLog = path.join(tmpDir, 'npm-cache.log');
    const prefixLog = path.join(tmpDir, 'npm-prefix.log');
    fs.mkdirSync(fakeBin, { recursive: true });
    if (process.platform === 'win32') {
      fs.writeFileSync(fakeNpm, [
        '@echo off',
        'echo %*> "%NPM_ARGS_LOG%"',
        'echo %NPM_CONFIG_CACHE%> "%NPM_CACHE_LOG%"',
        'echo %NPM_CONFIG_PREFIX%> "%NPM_PREFIX_LOG%"',
        'mkdir node_modules\\fake-dep',
        '',
      ].join('\r\n'));
    } else {
      fs.writeFileSync(fakeNpm, [
        '#!/bin/sh',
        'printf "%s\\n" "$*" > "$NPM_ARGS_LOG"',
        'printf "%s\\n" "$NPM_CONFIG_CACHE" > "$NPM_CACHE_LOG"',
        'printf "%s\\n" "$NPM_CONFIG_PREFIX" > "$NPM_PREFIX_LOG"',
        'mkdir -p node_modules/fake-dep',
        '',
      ].join('\n'));
      fs.chmodSync(fakeNpm, 0o755);
    }

    const install = runPkg('install', repo);
    expect(install.status).toBe(0);
    expect(install.json.deps_pending_consent).toEqual(['npm ci --omit=dev']);
    expect(fs.existsSync(path.join(pkgsDir(), 'npmpkg', 'node_modules'))).toBe(false);

    const env = {
      PATH: `${fakeBin}${path.delimiter}${process.env.PATH || ''}`,
      NPM_ARGS_LOG: argsLog,
      NPM_CACHE_LOG: cacheLog,
      NPM_PREFIX_LOG: prefixLog,
      NPM_CONFIG_CACHE: path.join(tmpDir, 'inherited-global-npm-cache'),
      NPM_CONFIG_PREFIX: path.join(tmpDir, 'inherited-global-npm-prefix'),
    };
    const consent = runPkgWithOptions(['consent-deps', 'npmpkg'], { env });

    expect(consent.status).toBe(0);
    expect(consent.json.deps_installed).toEqual(['npm ci --omit=dev']);
    expect(fs.readFileSync(argsLog, 'utf8').trim()).toBe('ci --omit=dev --no-fund --no-audit');
    expect(fs.readFileSync(cacheLog, 'utf8').trim()).toBe(path.join(wsRoot, 'venv', 'node', 'cache', 'npm'));
    expect(fs.readFileSync(prefixLog, 'utf8').trim()).toBe(path.join(wsRoot, 'venv', 'node', 'prefix'));
    expect(fs.existsSync(path.join(pkgsDir(), 'npmpkg', 'node_modules', 'fake-dep'))).toBe(true);
    expect(path.join(pkgsDir(), 'npmpkg', 'node_modules')).toContain(path.join(TEST_UID, 'local', 'packages'));
  });

  it('parses pyproject [project.scripts] but not look-alike sections', () => {
    const repo = makeRepo('pytool', {
      'pyproject.toml': [
        '[build-system]',
        'requires = ["setuptools"]',
        '',
        '[tool.poetry.scripts]',
        'fake-entry = "pkg:never"',
        '',
        '[project.scripts]',
        '# comment line',
        'real-entry = "pkg.cli:main"',
        '',
        '[project.urls]',
        'homepage = "https://example.invalid"',
      ].join('\n'),
      'pkg/__init__.py': '',
    });
    const r = runPkg('install', repo);
    expect(r.status).toBe(0);
    const names = readRegistry().packages[0].bin_entries.map((b: any) => b.name);
    expect(names).toEqual(['real-entry']);
    // homepage lives in [project.urls], fake-entry in [tool.poetry.scripts] —
    // neither may leak into bin entries.
    expect(names).not.toContain('fake-entry');
    expect(names).not.toContain('homepage');
    // Console script not materialized (no venv) → no shim generated.
    expect(fs.existsSync(path.join(pkgsDir(), '.bin', 'real-entry'))).toBe(false);
  });

  it('uses ORKAS_UV and ORKAS_PYTHON for Python package dependency consent', () => {
    const repo = makeRepo('pyuv', {
      'pyproject.toml': [
        '[build-system]',
        'requires = ["setuptools"]',
        '',
        '[project.scripts]',
        'real-entry = "pkg.cli:main"',
      ].join('\n'),
      'pkg/__init__.py': '',
      ...(process.platform === 'win32' ? {
        venv: [
          'const fs = require("node:fs");',
          'const path = require("node:path");',
          'const root = process.argv.at(-1);',
          'fs.mkdirSync(path.join(root, "Scripts"), { recursive: true });',
          'fs.writeFileSync(path.join(root, "Scripts", "python.exe"), "");',
        ].join('\n'),
        pip: [
          'const fs = require("node:fs");',
          'const path = require("node:path");',
          'const python = process.argv[4];',
          'fs.mkdirSync(path.dirname(python), { recursive: true });',
          'fs.writeFileSync(path.join(path.dirname(python), "real-entry.exe"), "MZ-test-fixture");',
        ].join('\n'),
      } : {}),
    });
    let fakePython: string;
    let fakeUv: string;
    if (process.platform === 'win32') {
      fakePython = TEST_NODE;
      fakeUv = TEST_NODE;
    } else {
      fakePython = path.join(tmpDir, 'fake-python');
      fs.writeFileSync(fakePython, '#!/bin/sh\nexit 0\n');
      fs.chmodSync(fakePython, 0o755);
      fakeUv = path.join(tmpDir, 'fake-uv');
      fs.writeFileSync(fakeUv, [
        '#!/bin/sh',
        'set -eu',
        'if [ "$1" = "venv" ]; then',
        '  if [ "$2" = "--python" ]; then venv="$4"; else venv="$2"; fi',
        '  mkdir -p "$venv/bin"',
        '  printf "#!/bin/sh\\nexit 0\\n" > "$venv/bin/python"',
        '  chmod +x "$venv/bin/python"',
        'elif [ "$1" = "pip" ]; then',
        '  venv="$(dirname "$(dirname "$4")")"',
        '  mkdir -p "$venv/bin"',
        '  printf "#!/bin/sh\\necho real-entry\\n" > "$venv/bin/real-entry"',
        '  chmod +x "$venv/bin/real-entry"',
        'else',
        '  exit 2',
        'fi',
        '',
      ].join('\n'));
      fs.chmodSync(fakeUv, 0o755);
    }
    const env = { ORKAS_UV: fakeUv, ORKAS_PYTHON: fakePython };

    const install = runPkgWithOptions(['install', repo], { env });
    expect(install.status).toBe(0);
    expect(install.json.deps_pending_consent).toHaveLength(1);
    expect(install.json.deps_pending_consent[0]).toContain(path.join(wsRoot, 'venv', 'python', 'packages', 'pyuv-'));
    expect(install.json.deps_pending_consent[0]).toContain('$ORKAS_UV pip install --python');
    expect(install.json.deps_pending_consent[0]).not.toContain(' -e ');
    expect(fs.existsSync(path.join(pkgsDir(), '.bin', 'real-entry'))).toBe(false);

    const consent = runPkgWithOptions(['consent-deps', 'pyuv'], { env });
    expect(consent.status).toBe(0);
    expect(consent.json.deps_installed).toEqual(['uv pip install .']);
    expect(consent.json.shims).toEqual(['real-entry']);
    expect(fs.existsSync(path.join(
      pkgsDir(),
      'pyuv',
      '.venv',
      ...(process.platform === 'win32' ? ['Scripts', 'real-entry.exe'] : ['bin', 'real-entry']),
    ))).toBe(false);
    const shim = fs.readFileSync(path.join(pkgsDir(), '.bin', 'real-entry'), 'utf8');
    expect(shim).toContain(path.join(wsRoot, 'venv', 'python', 'packages'));
    expect(fs.existsSync(path.join(pkgsDir(), '.bin', 'real-entry'))).toBe(true);
  });

  it('refuses duplicate install and supports remove', () => {
    const repo = makeRepo('dup', { 'SKILL.md': '---\nname: dup\n---\nx' });
    expect(runPkg('install', repo).status).toBe(0);
    const again = runPkg('install', repo);
    expect(again.status).toBe(73);
    expect(again.json.error).toContain('already exists');

    const rm = runPkg('remove', 'dup');
    expect(rm.status).toBe(0);
    expect(fs.existsSync(path.join(pkgsDir(), 'dup'))).toBe(false);
    expect(readRegistry().packages).toHaveLength(0);
  });

  it('skill-write authors a companion outside the package tree, and remove prunes it', () => {
    const repo = makeRepo('clionly', {
      'package.json': JSON.stringify({ name: 'clionly', version: '1.0.0', bin: { clionly: 'bin/cli.js' } }),
      'bin/cli.js': '#!/usr/bin/env node\n',
    });
    expect(runPkg('install', repo).json.kind).toBe('cli');

    const md = '---\nname: clionly\ndescription: drive the clionly CLI\n---\n# clionly\nrun `clionly --help`\n';
    const w = runPkgInput(md, 'skill-write', 'clionly');
    expect(w.status).toBe(0);
    expect(w.json.action).toBe('skill-write');
    // Written OUTSIDE the verbatim package tree, with a sidecar _meta.json.
    expect(fs.readFileSync(companionFile('clionly'), 'utf8')).toBe(md);
    expect(fs.existsSync(path.join(pkgsDir(), 'clionly', 'SKILL.md'))).toBe(false);
    const meta = JSON.parse(fs.readFileSync(path.join(path.dirname(companionFile('clionly')), '_meta.json'), 'utf8'));
    expect(meta.source_package).toBe('clionly');

    // remove prunes the companion too — no orphan.
    expect(runPkg('remove', 'clionly').status).toBe(0);
    expect(fs.existsSync(companionFile('clionly'))).toBe(false);
  });

  it('skill-write rejects an uninstalled package and malformed frontmatter', () => {
    const ghost = runPkgInput('---\nname: x\ndescription: y\n---\n', 'skill-write', 'ghost');
    expect(ghost.status).toBe(66);

    const repo = makeRepo('cli2', {
      'package.json': JSON.stringify({ name: 'cli2', version: '1.0.0', bin: { cli2: 'bin/cli.js' } }),
      'bin/cli.js': '#!/usr/bin/env node\n',
    });
    runPkg('install', repo);
    // No frontmatter at all → rejected, nothing written.
    const bad = runPkgInput('just a body, no frontmatter', 'skill-write', 'cli2');
    expect(bad.status).toBe(65);
    expect(fs.existsSync(companionFile('cli2'))).toBe(false);
    // Frontmatter missing description → rejected.
    const noDesc = runPkgInput('---\nname: cli2\n---\nbody', 'skill-write', 'cli2');
    expect(noDesc.status).toBe(65);
  });

  it('list reflects installed packages', () => {
    const repo = makeRepo('listed', { 'SKILL.md': '---\nname: listed\n---\nx' });
    runPkg('install', repo);
    const r = runPkg('list');
    expect(r.status).toBe(0);
    expect(r.json.packages).toHaveLength(1);
    expect(r.json.packages[0]).toMatchObject({ name: 'listed', kind: 'skill', enabled: true });
  });

  it('enable/disable flips the registry flag and regenerates shims', () => {
    const repo = makeRepo('toggle', {
      'package.json': JSON.stringify({ name: 'toggle', version: '1.0.0', bin: { toggle: 'cli.js' } }),
      'cli.js': '#!/usr/bin/env node\n',
    });
    runPkg('install', repo);
    // Installed + enabled → shim exists.
    expect(fs.existsSync(path.join(pkgsDir(), '.bin', 'toggle'))).toBe(true);

    const dis = runPkg('disable', 'toggle');
    expect(dis.status).toBe(0);
    expect(readRegistry().packages[0].enabled).toBe(false);
    // Disabled → shim removed from PATH.
    expect(fs.existsSync(path.join(pkgsDir(), '.bin', 'toggle'))).toBe(false);

    const en = runPkg('enable', 'toggle');
    expect(en.status).toBe(0);
    expect(readRegistry().packages[0].enabled).toBe(true);
    expect(fs.existsSync(path.join(pkgsDir(), '.bin', 'toggle'))).toBe(true);
  });

  it('enable/disable on an unknown package errors', () => {
    expect(runPkg('disable', 'ghost').status).toBe(66);
  });

  itOnNonWindows('refuses to install a repo containing a symbolic link (escape defense)', () => {
    // A public repo can legitimately ship symlinks; one pointing outside the
    // package would let the scan/read follow it out of the tree. Reject install.
    const repo = path.join(tmpDir, 'repos', 'evilpack');
    fs.mkdirSync(repo, { recursive: true });
    fs.writeFileSync(path.join(repo, 'README.md'), 'hi');
    const secret = path.join(tmpDir, 'secret.txt');
    fs.writeFileSync(secret, 'TOPSECRET');
    fs.symlinkSync(secret, path.join(repo, 'SKILL.md')); // SKILL.md -> outside the package
    git(repo, 'init', '-q');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-qm', 'init');

    const r = runPkg('install', repo);
    expect(r.status).not.toBe(0);
    expect(r.stderr + r.stdout).toMatch(/symbolic link/i);
    const regPath = path.join(pkgsDir(), '_registry.json');
    const installed = fs.existsSync(regPath) ? JSON.parse(fs.readFileSync(regPath, 'utf8')).packages.length : 0;
    expect(installed).toBe(0);
  });

  it('refuses a non-allowlisted git source scheme (ext:: command-execution vector)', () => {
    // --name so the source passes name validation and reaches the scheme check.
    const r = runPkg('install', 'ext::sh -c "echo pwned"', '--name', 'evilpkg');
    expect(r.status).not.toBe(0);
    expect(r.stderr + r.stdout).toMatch(/unsupported source/i);
  });
});
