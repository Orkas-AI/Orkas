import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import log from 'electron-log/main';
import {
  cachedCliFallbackCandidate,
  detectAll,
  detectOne,
  detectPreferredVersion,
  detectPreferredVersionResult,
  findAllInstalled,
  findAdditionalInstalled,
  invalidateCache,
  localCliCapabilities,
  localCliDefaultPermissionPolicy,
  localCliSupportsAgentMemory,
  localCliSearchDirs,
  localCliResumeStrategy,
  noteCliCandidateFailure,
  noteCliCandidateSuccess,
  resolveCli,
  resolveCliForDispatch,
  warmLocalClis,
  LOCAL_CLI_CAPABILITIES,
  LOCAL_CLI_TYPES,
  VERSION_PROBE_TIMEOUT_MS,
} from '../../../../src/main/features/local_agents/registry';
import { configureBootAdmission, noteBootUserActivity, _resetForTests as resetBoot } from '../../../../src/main/util/boot_init';
import { MIN_VERSIONS } from '../../../../src/main/features/local_agents/version';
import * as versionProbe from '../../../../src/main/features/local_agents/version';
import { buildCliSpawnEnv } from '../../../../src/main/features/local_agents/spawn-command';
import { spawnCli } from '../../../../src/main/features/local_agents/backends/base';
import * as locations from '../../../../src/main/features/local_agents/installation-paths';
import * as lookup from '../../../../src/main/features/local_agents/which';

const isWindows = process.platform === 'win32';
const TEST_NODE = process.env.ORKAS_TEST_NODE || process.execPath;
const stableCliTypes = ['claude', 'codex', 'openclaw', 'opencode', 'hermes'];
const expandedCliCommands = {
  kimi: 'kimi', dsh: 'dsh', traecli: 'traecli', zcode: 'zcode', copilot: 'copilot',
  cursor: 'cursor-agent', antigravity: 'agy', mcode: 'mcode', gemini: 'gemini',
};
const allCliTypes = [...stableCliTypes, ...Object.keys(expandedCliCommands)];

describe('local CLI context capabilities', () => {
  it('declares the complete conversation contract for every registered backend', () => {
    expect(Object.keys(LOCAL_CLI_CAPABILITIES).sort()).toEqual([...LOCAL_CLI_TYPES].sort());
    expect([...LOCAL_CLI_TYPES].sort()).toEqual([...allCliTypes].sort());
    expect(LOCAL_CLI_CAPABILITIES).toMatchObject({
      claude: {
        resume: 'native',
        instructionChannel: 'native',
        durableInstructionScope: 'invocation',
        codingProjectDirectory: true,
        orkasBridge: true,
        agentMemory: true,
        activeRunIngress: 'stream-json',
        progressEvents: true,
        permissionPolicies: ['inherit', 'ask', 'full_access'],
      },
      codex: {
        resume: 'native',
        instructionChannel: 'native',
        durableInstructionScope: 'session',
        codingProjectDirectory: true,
        orkasBridge: true,
        agentMemory: true,
        activeRunIngress: 'codex-app-server',
        progressEvents: true,
        permissionPolicies: ['inherit', 'ask', 'full_access'],
      },
      openclaw: {
        resume: 'session-id',
        instructionChannel: 'user-message',
        durableInstructionScope: 'session',
        codingProjectDirectory: false,
        orkasBridge: true,
        agentMemory: false,
        activeRunIngress: 'none',
        progressEvents: false,
        permissionPolicies: ['inherit'],
      },
      opencode: {
        resume: 'native',
        instructionChannel: 'user-message',
        durableInstructionScope: 'session',
        codingProjectDirectory: true,
        orkasBridge: true,
        agentMemory: false,
        activeRunIngress: 'none',
        progressEvents: true,
        permissionPolicies: ['full_access'],
      },
      hermes: {
        resume: 'none',
        instructionChannel: 'user-message',
        durableInstructionScope: 'invocation',
        codingProjectDirectory: false,
        orkasBridge: true,
        agentMemory: false,
        activeRunIngress: 'none',
        progressEvents: true,
        permissionPolicies: ['inherit', 'ask', 'full_access'],
      },
    });
    for (const type of Object.keys(expandedCliCommands)) {
      expect(localCliCapabilities(type)).toEqual({
        resume: 'native', instructionChannel: 'user-message', durableInstructionScope: 'session',
        codingProjectDirectory: true, orkasBridge: true, agentMemory: false, activeRunIngress: 'none',
        progressEvents: true, permissionPolicies: ['inherit'],
      });
    }
  });

  it('fails closed for an unknown CLI instead of assuming session persistence', () => {
    expect(localCliCapabilities('unknown')).toEqual({
      resume: 'none',
      instructionChannel: 'user-message',
      durableInstructionScope: 'invocation',
      codingProjectDirectory: false,
      orkasBridge: false,
      agentMemory: false,
      activeRunIngress: 'none',
      progressEvents: false,
      permissionPolicies: ['inherit'],
    });
    expect(localCliResumeStrategy('unknown')).toBe('none');
    expect(localCliDefaultPermissionPolicy('unknown')).toBe('inherit');
    expect(localCliDefaultPermissionPolicy('opencode')).toBe('full_access');
  });

  it('enables Agent memory only for Claude and Codex', () => {
    expect(LOCAL_CLI_TYPES.filter(localCliSupportsAgentMemory)).toEqual(['claude', 'codex']);
    expect(localCliSupportsAgentMemory('openclaw')).toBe(false);
    expect(localCliSupportsAgentMemory('opencode')).toBe(false);
    expect(localCliSupportsAgentMemory('hermes')).toBe(false);
    expect(localCliSupportsAgentMemory('unknown')).toBe(false);
  });
});

describe('local CLI startup warmup contract', () => {
  it('registers the shared registry probe as deferred idle process work', () => {
    const mainSource = fs.readFileSync(path.resolve(process.cwd(), 'src/main/index.ts'), 'utf8');
    expect(mainSource).toContain("registerDeferred('local-agents:warm-cli-registry'");
    expect(mainSource).toMatch(/local-agents:warm-cli-registry[\s\S]+warmLocalClis\(signal\)[\s\S]+idleProcess/);
    // A serial barrier would delay the schedulers registered after it (S9-1).
    expect(mainSource).toMatch(/local-agents:warm-cli-registry[\s\S]{0,400}\}, 'parallel', 0, idleProcess\)/);
    expect(mainSource).toMatch(/const idleProcess = \{[\s\S]+resourceClass: 'process'[\s\S]+preferIdle: true/);
  });
});

describe('local CLI version probe scheduling', () => {
  it('allows 15 seconds for production version probes', () => {
    expect(VERSION_PROBE_TIMEOUT_MS).toBe(15_000);
  });

  it('starts compatibility probes together while preserving preferred-result order', async () => {
    const started: string[] = [];
    const timeouts: number[] = [];
    const resolvers = new Map<string, (value: string | null) => void>();
    const pending = detectPreferredVersion(
      '/mock/hermes',
      [['version'], ['--version']],
      async (_binPath, timeoutMs, args) => new Promise((resolve) => {
        started.push(args.join(' '));
        timeouts.push(timeoutMs);
        resolvers.set(args.join(' '), resolve);
      }),
    );

    // Both child operations must be admitted before either one settles.
    expect(started).toEqual(['version', '--version']);
    expect(timeouts).toEqual([15_000, 15_000]);
    resolvers.get('--version')?.('9.9.9');
    resolvers.get('version')?.('0.18.2');

    // Declaration order remains authoritative even when the fallback finishes
    // first, matching the documented Hermes `version` preference.
    await expect(pending).resolves.toBe('0.18.2');
  });

  it('does not wait for a lower-priority probe after the preferred one succeeds', async () => {
    const pending = detectPreferredVersion(
      '/mock/hermes',
      [['version'], ['--version']],
      async (_binPath, _timeoutMs, args) => {
        if (args[0] === 'version') return '0.18.2';
        return new Promise<string | null>(() => {});
      },
    );

    await expect(pending).resolves.toBe('0.18.2');
  });

  it('uses the fallback only after all higher-priority probes fail', async () => {
    const settled: string[] = [];
    const result = await detectPreferredVersion(
      '/mock/hermes',
      [['version'], ['--version']],
      async (_binPath, _timeoutMs, args) => {
        settled.push(args[0]);
        if (args[0] === 'version') return null;
        return '0.17.0';
      },
    );

    expect(settled).toEqual(['version', '--version']);
    expect(result).toBe('0.17.0');
  });

  it('treats a rejected probe as unavailable and still accepts a fallback', async () => {
    const result = await detectPreferredVersion(
      '/mock/hermes',
      [['version'], ['--version']],
      async (_binPath, _timeoutMs, args) => {
        if (args[0] === 'version') throw new Error('spawn failed');
        return '0.17.0';
      },
    );

    expect(result).toBe('0.17.0');
  });

  it('reports timeout only when every compatible version probe times out', async () => {
    const allTimedOut = await detectPreferredVersionResult(
      '/mock/hermes',
      [['version'], ['--version']],
      async () => ({ status: 'timeout', version: null }),
    );
    expect(allTimedOut).toEqual({ status: 'timeout', version: null });

    const mixedFailure = await detectPreferredVersionResult(
      '/mock/hermes',
      [['version'], ['--version']],
      async (_binPath, _timeoutMs, args) => args[0] === 'version'
        ? { status: 'failed', version: null }
        : { status: 'timeout', version: null },
    );
    expect(mixedFailure).toEqual({ status: 'failed', version: null });
  });
});

function writeMockCli(basePath: string, output: string): string {
  const binPath = isWindows ? `${basePath}.cmd` : basePath;
  fs.mkdirSync(path.dirname(binPath), { recursive: true });
  if (isWindows) {
    fs.writeFileSync(binPath, `@echo off\r\necho ${output}\r\n`);
  } else {
    fs.writeFileSync(binPath, `#!/bin/sh\nprintf '%s\\n' ${JSON.stringify(output)}\n`);
    fs.chmodSync(binPath, 0o755);
  }
  return binPath;
}

function writeArgAwareMockCli(
  basePath: string,
  outputs: Partial<Record<'version' | '--version' | 'run', string>>,
): string {
  const binPath = isWindows ? `${basePath}.cmd` : basePath;
  fs.mkdirSync(path.dirname(binPath), { recursive: true });
  if (isWindows) {
    const lines = ['@echo off'];
    for (const [arg, output] of Object.entries(outputs)) {
      lines.push(
        `if "%~1"=="${arg}" (`,
        `  echo ${output}`,
        '  exit /b 0',
        ')',
      );
    }
    lines.push('echo unsupported version probe', 'exit /b 2', '');
    fs.writeFileSync(binPath, lines.join('\r\n'));
  } else {
    const lines = ['#!/bin/sh', 'case "$1" in'];
    for (const [arg, output] of Object.entries(outputs)) {
      lines.push(
        `  ${arg})`,
        `    printf '%s\\n' ${JSON.stringify(output)}`,
        '    ;;',
      );
    }
    lines.push(
      '  *)',
      "    printf '%s\\n' 'unsupported version probe'",
      '    exit 2',
      '    ;;',
      'esac',
      '',
    );
    fs.writeFileSync(binPath, lines.join('\n'));
    fs.chmodSync(binPath, 0o755);
  }
  return binPath;
}

// Logs the probe argument, then answers after a delay so concurrent
// discoveries genuinely overlap. NB: this case clears `PATH`, so the POSIX
// script must not use a `#!/usr/bin/env node` shebang — env would have no PATH
// to resolve `node` from, every probe would produce no output, and the CLIs
// would all report `version_unknown` instead of exercising coalescing. The
// The Windows fixture must use the runner-owned Node executable. Vitest runs
// under Electron, while production intentionally strips ELECTRON_RUN_AS_NODE
// before probing a CLI child.
function writeCountingMockCli(basePath: string, logPath: string, version = '2.1.0'): string {
  if (isWindows) {
    const scriptPath = `${basePath}.js`;
    const script = [
      "const fs = require('node:fs');",
      `fs.appendFileSync(${JSON.stringify(logPath)}, String(process.argv[2] || '') + '\\n');`,
      `setTimeout(() => process.stdout.write(${JSON.stringify(version + '\n')}), 120);`,
      '',
    ].join('\n');
    fs.mkdirSync(path.dirname(scriptPath), { recursive: true });
    fs.writeFileSync(scriptPath, script);
    const binPath = `${basePath}.cmd`;
    fs.writeFileSync(
      binPath,
      `@echo off\r\n"${TEST_NODE}" "${scriptPath}" %*\r\n`,
    );
    return binPath;
  }
  const binPath = basePath;
  fs.mkdirSync(path.dirname(binPath), { recursive: true });
  fs.writeFileSync(binPath, [
    '#!/bin/sh',
    `printf '%s\\n' "$1" >> ${JSON.stringify(logPath)}`,
    'sleep 0.12',
    `printf '%s\\n' ${JSON.stringify(version)}`,
    '',
  ].join('\n'));
  fs.chmodSync(binPath, 0o755);
  return binPath;
}

describe('local_agents/registry', () => {
  let tmpDir: string;
  let savedPath: string | undefined;
  let savedHome: string | undefined;
  let savedUserProfile: string | undefined;
  let savedPathExt: string | undefined;
  let savedFileLevel: unknown;
  let savedEnvOverrides: Record<string, string | undefined> = {};

  const ENV_KEYS = [
    ...LOCAL_CLI_TYPES.map(type => `ORKAS_${type.toUpperCase()}_PATH`),
    'APPDATA',
    'LOCALAPPDATA',
    'VOLTA_HOME',
    'PNPM_HOME',
    'NVM_SYMLINK',
  ];

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-registry-'));
    savedPath = process.env.PATH;
    savedHome = process.env.HOME;
    savedUserProfile = process.env.USERPROFILE;
    savedPathExt = process.env.PATHEXT;
    process.env.HOME = path.join(tmpDir, 'home');
    process.env.USERPROFILE = process.env.HOME;
    if (isWindows) process.env.PATHEXT = '.CMD;.EXE;.BAT';
    fs.mkdirSync(process.env.HOME, { recursive: true });
    fs.mkdirSync(path.join(process.env.HOME, 'Library', 'Logs', 'orkas'), { recursive: true });
    savedFileLevel = log.transports.file.level;
    log.transports.file.level = false;
    savedEnvOverrides = {};
    for (const k of ENV_KEYS) {
      savedEnvOverrides[k] = process.env[k];
      delete process.env[k];
    }
    process.env.APPDATA = path.join(process.env.HOME, 'AppData', 'Roaming');
    process.env.LOCALAPPDATA = path.join(process.env.HOME, 'AppData', 'Local');
    vi.spyOn(locations, 'installationPaths').mockResolvedValue({ dirs: [] });
    invalidateCache();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    process.env.PATH = savedPath;
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    if (savedUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = savedUserProfile;
    if (savedPathExt === undefined) delete process.env.PATHEXT;
    else process.env.PATHEXT = savedPathExt;
    log.transports.file.level = savedFileLevel as any;
    for (const k of ENV_KEYS) {
      const v = savedEnvOverrides[k];
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    // Version probes run concurrent .cmd children on Windows. Yield between
    // retries so their close callbacks can release the fixture directory.
    await fs.promises.rm(tmpDir, {
      recursive: true,
      force: true,
      maxRetries: isWindows ? 50 : 0,
      retryDelay: isWindows ? 100 : 0,
    });
    invalidateCache();
  });

  it('discovers and validates a supported CLI despite a stale disabled release setting', async () => {
    const probeLog = path.join(tmpDir, 'kimi-probe.log');
    const bin = writeCountingMockCli(path.join(tmpDir, 'kimi'), probeLog, '2.7.0');
    vi.stubEnv('ORKAS_KIMI_PATH', bin);
    vi.stubEnv('ORKAS_EXTERNAL_CLI_EXPANSION_ENABLED', '0');
    try {
      const installed = await findAllInstalled();
      expect(installed.map(entry => entry.type).sort()).toEqual([...allCliTypes].sort());
      expect(installed.find(entry => entry.type === 'kimi')).toMatchObject({ available: true, validation: 'pending' });
      expect(fs.existsSync(probeLog)).toBe(false);
      expect(await resolveCliForDispatch('kimi')).toMatchObject({ available: true, version: '2.7.0' });
      expect(fs.existsSync(probeLog)).toBe(true);
    } finally { vi.unstubAllEnvs(); }
  });

  it('finds installed CLIs without starting version processes', async () => {
    const probeLog = path.join(tmpDir, 'presence-probe-calls.log');
    const fake = writeCountingMockCli(path.join(tmpDir, 'present-opencode'), probeLog);
    process.env.PATH = '';
    process.env.ORKAS_CLAUDE_PATH = path.join(tmpDir, 'missing-claude');
    process.env.ORKAS_CODEX_PATH = path.join(tmpDir, 'missing-codex');
    process.env.ORKAS_OPENCLAW_PATH = path.join(tmpDir, 'missing-openclaw');
    process.env.ORKAS_OPENCODE_PATH = fake;
    process.env.ORKAS_HERMES_PATH = path.join(tmpDir, 'missing-hermes');

    const result = await findAllInstalled();
    const opencode = result.find(entry => entry.type === 'opencode');

    expect(opencode).toEqual({
      type: 'opencode',
      path: fake,
      version: null,
      available: true,
      validation: 'pending',
    });
    expect(fs.existsSync(probeLog)).toBe(false);
  });

  it('keeps presence-only scans of a 30-directory local PATH within the 500ms onboarding target', async () => {
    const dirs = Array.from({ length: 30 }, (_, index) => path.join(tmpDir, 'path-' + index));
    dirs.forEach(dir => fs.mkdirSync(dir));
    const probeLog = path.join(tmpDir, 'unexpected-presence-process.log');
    const installed = [...stableCliTypes, ...Object.values(expandedCliCommands)]
      .map(command => writeCountingMockCli(path.join(dirs[29], command), probeLog, '999.0.0'));
    process.env.PATH = dirs.join(path.delimiter);
    const samples: number[] = [];
    for (let round = 0; round < 10; round += 1) {
      const start = performance.now();
      const found = await findAllInstalled();
      samples.push(performance.now() - start);
      // Windows PATHEXT may spell the same file with an uppercase extension.
      // Compare filesystem identity after timing, preserving the cold scan.
      expect(found.map(entry => entry.path ? fs.realpathSync.native(entry.path) : null))
        .toEqual(installed.map(file => fs.realpathSync.native(file)));
      expect(found.every(entry => entry.available && entry.validation === 'pending' && entry.version === null)).toBe(true);
    }
    expect(fs.existsSync(probeLog)).toBe(false);
    const ordered = samples.slice().sort((a, b) => a - b);
    const measurement = {
      path_dirs: 30, samples: samples.length, cli_processes: 0,
      first_ms: samples[0], p50_ms: ordered[4], p95_ms: ordered[9], max_ms: ordered[9],
    };
    const artifactDir = path.resolve(process.cwd(), 'test-results/local-cli-onboarding-performance');
    fs.mkdirSync(artifactDir, { recursive: true });
    fs.writeFileSync(path.join(artifactDir, 'presence-scan.json'), JSON.stringify(measurement, null, 2));
    // This is the documented local-filesystem target, not a network-disk guarantee.
    expect(Math.max(...samples)).toBeLessThan(500);
  });

  it('recovers standard installs for every CLI when only the runtime needs the user PATH', async () => {
    const standard = path.join(process.env.HOME!, '.local', 'bin');
    const runtime = path.join(tmpDir, 'custom runtime');
    process.env.PATH = tmpDir;
    writeArgAwareMockCli(path.join(runtime, 'fixture-runtime'), {
      '--version': '9999.0.0', version: '9999.0.0', run: 'started',
    });
    for (const command of [...stableCliTypes, ...Object.values(expandedCliCommands)]) {
      const bin = writeMockCli(path.join(standard, command), '');
      fs.writeFileSync(bin, isWindows
        ? '@echo off\r\ncall fixture-runtime.cmd %*\r\n'
        : '#!/bin/sh\nexec fixture-runtime "$@"\n');
    }
    // Keep real system installations out of both discovery and version checks.
    const scan = lookup.whichBins;
    vi.spyOn(lookup, 'whichBins').mockImplementation((name, opts) =>
      scan(name, { ...opts, extraDirs: opts?.extraDirs?.filter(dir => dir === standard) }));
    vi.mocked(locations.installationPaths).mockResolvedValue({ dirs: [runtime] });
    const probe = vi.spyOn(versionProbe, 'detectVersionResult');
    const entries = await Promise.all(LOCAL_CLI_TYPES.map(type => resolveCliForDispatch(type)));
    expect(entries.filter(entry => !entry.available).map(entry => entry.type)).toEqual([]);
    for (const entry of entries) {
      expect(entry.version).toBe('9999.0.0');
      expect(path.dirname(entry.path!)).toBe(standard);
      expect(await resolveCliForDispatch(entry.type)).toEqual(entry);
      const child = spawnCli(entry.path!, ['run'], tmpDir);
      let output = '';
      child.stdout.on('data', chunk => { output += chunk; });
      await new Promise<void>((resolve, reject) => {
        child.once('error', reject);
        child.once('close', code => code === 0 ? resolve() : reject(new Error(entry.type + ' launch failed')));
      });
      expect(output.trim()).toBe('started');
    }
    // Hermes has two version commands. Cache hits must not launch further probes.
    expect(probe).toHaveBeenCalledTimes(2 * (LOCAL_CLI_TYPES.length + 1));
    expect(buildCliSpawnEnv(path.join(tmpDir, 'other')).PATH!.split(path.delimiter)).not.toContain(runtime);
    expect(process.env.PATH).toBe(tmpDir);
  });

  it('retries only the unidentified candidate among old and timed-out installs', async () => {
    const unknown = path.join(tmpDir, 'unknown');
    const slow = path.join(tmpDir, 'slow');
    const old = path.join(tmpDir, 'old');
    const runtime = path.join(tmpDir, 'runtime');
    vi.spyOn(lookup, 'whichBins').mockImplementation(async (_, opts) => opts?.onlyDirs ? [] : [unknown, slow, old]);
    vi.mocked(locations.installationPaths).mockResolvedValue({ dirs: [runtime] });
    const probe = vi.spyOn(versionProbe, 'detectVersionResult').mockImplementation(async bin => {
      if (bin === slow) return { status: 'timeout', version: null };
      if (bin === old) return { status: 'success', version: '1.0.0' };
      return buildCliSpawnEnv(bin).PATH!.split(path.delimiter).includes(runtime)
        ? { status: 'success', version: '3.0.0' } : { status: 'failed', version: null };
    });
    expect(await detectOne('kimi')).toMatchObject({ available: true, path: unknown });
    expect(probe.mock.calls.map(([bin]) => bin)).toEqual([unknown, slow, old, unknown]);
    for (const bin of [old, slow]) expect(buildCliSpawnEnv(bin).PATH!.split(path.delimiter)).not.toContain(runtime);
  });

  it.each([
    [{ status: 'failed', version: null }, 'version_unknown'],
    [{ status: 'timeout', version: null }, 'version_timeout'],
    [{ status: 'success', version: '1.0.0' }, 'version_too_old'],
  ] as const)('discards the extra PATH after a failed retry (%s) and reports %s', async (result, error) => {
    const bin = path.join(tmpDir, 'kimi');
    const runtime = path.join(tmpDir, 'runtime');
    vi.spyOn(lookup, 'whichBins').mockImplementation(async (_, opts) => opts?.onlyDirs ? [] : [bin]);
    vi.mocked(locations.installationPaths).mockResolvedValue({ dirs: [runtime] });
    const probe = vi.spyOn(versionProbe, 'detectVersionResult')
      .mockResolvedValueOnce({ status: 'failed', version: null })
      .mockResolvedValue(result);
    expect(await detectOne('kimi')).toMatchObject({ available: false, error });
    expect(probe).toHaveBeenCalledTimes(2);
    expect(buildCliSpawnEnv(bin).PATH!.split(path.delimiter)).not.toContain(runtime);
  });

  it('does not retry Hermes when even one version command timed out', async () => {
    const bin = path.join(tmpDir, 'hermes');
    vi.spyOn(lookup, 'whichBins').mockImplementation(async (_, opts) => opts?.onlyDirs ? [] : [bin]);
    vi.mocked(locations.installationPaths).mockResolvedValue({ dirs: [path.join(tmpDir, 'runtime')] });
    const probe = vi.spyOn(versionProbe, 'detectVersionResult')
      .mockResolvedValueOnce({ status: 'timeout', version: null })
      .mockResolvedValue({ status: 'failed', version: null });
    expect(await detectOne('hermes')).toMatchObject({ error: 'version_unknown' });
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it('can use a directory already searched for launchers when it is missing from the runtime PATH', async () => {
    const bin = path.join(tmpDir, 'kimi');
    const runtime = path.join(process.env.HOME!, '.kimi-code', 'bin');
    const scan = vi.spyOn(lookup, 'whichBins').mockImplementation(async (_, opts) => opts?.onlyDirs ? [] : [bin]);
    vi.mocked(locations.installationPaths).mockResolvedValue({ dirs: [runtime] });
    vi.spyOn(versionProbe, 'detectVersionResult').mockImplementation(async file =>
      buildCliSpawnEnv(file).PATH!.split(path.delimiter).includes(runtime)
        ? { status: 'success', version: '3.0.0' } : { status: 'failed', version: null });
    expect(await detectOne('kimi')).toMatchObject({ available: true, path: bin });
    expect(scan.mock.calls[1][1]?.onlyDirs).toEqual([]);
  });

  it('does not repeat probes during warmup or without a new runtime directory', async () => {
    const bin = path.join(tmpDir, 'kimi');
    vi.spyOn(lookup, 'whichBins').mockImplementation(async (_, opts) => opts?.onlyDirs ? [] : [bin]);
    const probe = vi.spyOn(versionProbe, 'detectVersionResult').mockResolvedValue({ status: 'failed', version: null });
    vi.mocked(locations.installationPaths).mockResolvedValue({ dirs: [tmpDir] });
    expect(await resolveCli('kimi', { warmup: true })).toMatchObject({ error: 'version_unknown' });
    expect(locations.installationPaths).not.toHaveBeenCalled();
    expect(await resolveCliForDispatch('kimi')).toMatchObject({ error: 'version_unknown' });
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it.skipIf(isWindows)('shares one shell lookup across absent CLIs, then validates and launches with the recovered PATH', async () => {
    vi.mocked(locations.installationPaths).mockRestore();
    const bin = path.join(tmpDir, 'custom cli');
    const runtime = path.join(tmpDir, 'custom runtime');
    fs.mkdirSync(bin);
    fs.mkdirSync(runtime);
    fs.writeFileSync(path.join(runtime, 'fixture-runtime'), '#!/bin/sh\necho 99.0.0\n', { mode: 0o755 });
    for (const name of ['kimi', 'zcode']) {
      fs.writeFileSync(path.join(bin, name), '#!/usr/bin/env fixture-runtime\n', { mode: 0o755 });
    }
    const shell = path.join(tmpDir, 'zsh');
    const logFile = path.join(tmpDir, 'lookups');
    fs.writeFileSync(shell, [
      '#!/bin/sh', 'echo startup-noise', 'echo called >> "' + logFile + '"',
      'export PATH="' + [bin, runtime, bin, '.', '/usr/bin'].join(':') + '"',
      'exec /bin/sh -c "$2"',
    ].join('\n'), { mode: 0o755 });
    vi.stubEnv('SHELL', shell);
    process.env.PATH = '/usr/bin';
    const fast = await findAllInstalled();
    expect(fast.find(e => e.type === 'kimi')?.available).toBe(false);
    expect(fs.existsSync(logFile)).toBe(false);
    const [found, selected] = await Promise.all([findAdditionalInstalled(['kimi', 'zcode']), resolveCliForDispatch('kimi')]);
    expect(found.map(e => e.type)).toEqual(['kimi', 'zcode']);
    expect(selected).toMatchObject({ available: true, path: path.join(bin, 'kimi'), version: '99.0.0' });
    const dirs = buildCliSpawnEnv(selected.path!).PATH!.split(':');
    expect(dirs).toContain(runtime);
    expect(dirs).not.toContain('.');
    expect(buildCliSpawnEnv(path.join(tmpDir, 'other')).PATH!.split(':')).not.toContain(runtime);
    const child = spawnCli(selected.path!, [], tmpDir);
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    await new Promise<void>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', code => code === 0 ? resolve() : reject(new Error('fixture failed')));
    });
    expect(output.trim()).toBe('99.0.0');
    expect(process.env.PATH).toBe('/usr/bin');
    expect(await findAdditionalInstalled(['copilot'])).toEqual([]);
    expect(fs.readFileSync(logFile, 'utf8').trim()).toBe('called');
    fs.unlinkSync(selected.path!);
    expect(await resolveCliForDispatch('kimi')).toMatchObject({ available: false, error: 'not_found' });
  });

  it.skipIf(isWindows)('bounds a stalled shell, preserves fast hits and caches the miss', async () => {
    vi.mocked(locations.installationPaths).mockRestore();
    const shell = path.join(tmpDir, 'bash');
    const logFile = path.join(tmpDir, 'calls');
    fs.writeFileSync(shell, '#!/bin/sh\necho called >> "' + logFile + '"\n/bin/sleep 20\n', { mode: 0o755 });
    vi.stubEnv('SHELL', shell);
    process.env.PATH = tmpDir;
    fs.writeFileSync(path.join(tmpDir, 'kimi'), '#!/bin/sh\necho 3.0.0\n', { mode: 0o755 });
    vi.stubEnv('ORKAS_ZCODE_PATH', path.join(tmpDir, 'absent'));
    expect(await findAdditionalInstalled(['zcode'])).toEqual([]);
    expect(await resolveCliForDispatch('kimi')).toMatchObject({ available: true });
    expect(fs.existsSync(logFile)).toBe(false);
    const start = performance.now();
    expect(await findAdditionalInstalled(['copilot'])).toEqual([]);
    expect(await findAdditionalInstalled(['copilot'])).toEqual([]);
    expect(performance.now() - start).toBeLessThan(2000);
    expect(fs.readFileSync(logFile, 'utf8').trim()).toBe('called');
  });

  it('checks registered macOS bundle layouts and falls back from an incompatible primary', async () => {
    const app = path.join(tmpDir, 'custom location', 'DeepSeek Harness.app');
    const nested = path.join(app, 'Contents', 'Resources', 'runtime', 'cli', 'bin');
    const cli = writeMockCli(path.join(nested, 'dsh'), '0.2.2-rc.5');
    writeMockCli(path.join(tmpDir, 'dsh'), '0.0.1');
    process.env.PATH = tmpDir;
    vi.mocked(locations.installationPaths).mockResolvedValue({ dirs: [], dsh: [nested] });
    await warmLocalClis();
    expect(locations.installationPaths).not.toHaveBeenCalled();
    expect(locations.macBundleDirs('dsh', '/Custom/DeepSeek Harness.app')).toEqual(['/Custom/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin']);
    expect(locations.macBundleDirs('codex', '/Custom/ChatGPT.app')).toContain('/Custom/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS');
    expect(locations.macBundleDirs('kimi', '/Custom/ChatGPT.app')).toEqual([]);
    const warm = resolveCli('dsh', { warmup: true });
    const result = await resolveCliForDispatch('dsh');
    expect(await warm).toBe(result);
    expect(locations.installationPaths).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ available: true, version: '0.2.2' });
    expect(fs.realpathSync.native(result.path!)).toBe(fs.realpathSync.native(cli));
  });

  it.skipIf(!isWindows)('reads the Windows machine PATH when the GUI has only an isolated directory', async () => {
    vi.mocked(locations.installationPaths).mockRestore();
    process.env.PATH = tmpDir;
    const { dirs } = await locations.installationPaths('kimi');
    const system32 = path.win32.join(process.env.SystemRoot!, 'System32');
    expect(dirs.some(dir => path.win32.resolve(dir).toLowerCase() === system32.toLowerCase())).toBe(true);
    expect(process.env.PATH).toBe(tmpDir);
  });

  it('uses absolute Windows PATH entries and CLI subdirectories without treating GUI programs as commands', () => {
    const paths = locations.windowsLocations(JSON.stringify({
      search: 'C:\\System;"D:\\Custom Tools";.;relative',
      apps: ['"E:\\OpenAI\\Codex.exe"', 'D:\\Apps\\DeepSeek Harness.exe', 'E:\\Tools\\dsh.exe'],
    }));
    expect(paths.dirs).toEqual(['C:\\System', 'D:\\Custom Tools']);
    expect(paths.codex).toEqual(['E:\\OpenAI\\bin', 'E:\\OpenAI\\resources']);
    expect(paths.dsh).toEqual(['D:\\Apps\\resources\\runtime\\cli\\bin', 'E:\\Tools']);
  });

  it('marks not_found when binary missing on PATH', async () => {
    process.env.PATH = tmpDir;
    const r = await detectOne('opencode');
    expect(r.available).toBe(false);
    expect(r.error).toBe('not_found');
    expect(r.type).toBe('opencode');
  });

  it('honors ORKAS_<TYPE>_PATH override', async () => {
    const fake = writeMockCli(path.join(tmpDir, 'my-claude'), '2.0.0');
    // Print a version that satisfies the claude minimum so it ends up "available".
    process.env.PATH = '';
    process.env.ORKAS_CLAUDE_PATH = fake;

    const r = await detectOne('claude');
    expect(isWindows ? r.path?.toLowerCase() : r.path).toBe(isWindows ? fake.toLowerCase() : fake);
    expect(r.version).toBe('2.0.0');
    expect(r.available).toBe(true);
    expect(r.error).toBeUndefined();
  });

  it('finds Codex in the standalone default ~/.local/bin even when PATH omits it', async () => {
    const binDir = path.join(process.env.HOME!, '.local', 'bin');
    const fake = writeMockCli(path.join(binDir, 'codex'), 'codex-cli 0.145.0');
    process.env.PATH = '';

    // Restrict this probe to the already-asserted default directory so a real
    // newer Codex/ChatGPT app on the developer machine cannot replace the
    // fixture and make the test host-version-dependent.
    const r = await detectOne('codex', { searchDirs: [binDir] });
    expect(isWindows ? r.path?.toLowerCase() : r.path).toBe(isWindows ? fake.toLowerCase() : fake);
    expect(r.version).toBe('0.145.0');
    expect(r.available).toBe(true);
  });

  it('selects the newest Codex installation instead of the first PATH hit', async () => {
    const oldDir = path.join(tmpDir, 'old-codex');
    const newDir = path.join(tmpDir, 'new-codex');
    const oldBin = writeMockCli(path.join(oldDir, 'codex'), 'codex-cli 0.139.0');
    const newBin = writeMockCli(path.join(newDir, 'codex'), 'codex-cli 0.145.0-alpha.18');
    process.env.PATH = `${oldDir}${path.delimiter}${newDir}`;

    // PATH is the subject of this case. Exclude host fallback directories so
    // a bundled GUI-app Codex cannot outrank both controlled candidates.
    const r = await detectOne('codex', { searchDirs: [] });
    expect(isWindows ? r.path?.toLowerCase() : r.path).toBe(isWindows ? newBin.toLowerCase() : newBin);
    expect(r.path).not.toBe(oldBin);
    expect(r.version).toBe('0.145.0');
    expect(r.available).toBe(true);
  });

  it('prefers a stable Codex from any source and reuses the cached fallback after failure', async () => {
    const alphaDir = path.join(tmpDir, 'bundled-alpha');
    const stableDir = path.join(tmpDir, 'standalone-stable');
    const alphaBin = writeMockCli(path.join(alphaDir, 'codex'), 'codex-cli 0.151.0-alpha.7.2');
    const stableBin = writeMockCli(path.join(stableDir, 'codex'), 'codex-cli 0.146.0');
    process.env.PATH = `${alphaDir}${path.delimiter}${stableDir}`;

    const selected = await detectOne('codex', { searchDirs: [] });
    expect(isWindows ? selected.path?.toLowerCase() : selected.path).toBe(isWindows ? stableBin.toLowerCase() : stableBin);
    expect(selected.version).toBe('0.146.0');

    noteCliCandidateFailure(selected);
    const fallback = cachedCliFallbackCandidate(selected);
    expect(fallback).toMatchObject({
      version: '0.151.0',
      fullVersion: '0.151.0-alpha.7.2',
      prerelease: true,
      available: true,
    });

    expect(isWindows ? fallback!.path?.toLowerCase() : fallback!.path).toBe(isWindows ? alphaBin.toLowerCase() : alphaBin);

    noteCliCandidateSuccess(fallback!);
  });

  it('keeps a ranked fallback pool for non-Codex CLIs too', async () => {
    const newestDir = path.join(tmpDir, 'newest-claude');
    const olderDir = path.join(tmpDir, 'older-claude');
    const newestBin = writeMockCli(path.join(newestDir, 'claude'), '2.2.0');
    const olderBin = writeMockCli(path.join(olderDir, 'claude'), '2.1.0');
    process.env.PATH = `${olderDir}${path.delimiter}${newestDir}`;

    const selected = await detectOne('claude', { searchDirs: [] });
    expect(isWindows ? selected.path?.toLowerCase() : selected.path).toBe(isWindows ? newestBin.toLowerCase() : newestBin);
    noteCliCandidateFailure(selected);
    expect(cachedCliFallbackCandidate(selected)).toMatchObject({
      type: 'claude', version: '2.1.0', available: true,
    });
    const fallback = cachedCliFallbackCandidate(selected)!;
    expect(isWindows ? fallback.path?.toLowerCase() : fallback.path).toBe(isWindows ? olderBin.toLowerCase() : olderBin);
    noteCliCandidateSuccess(cachedCliFallbackCandidate(selected)!);
  });

  it('keeps ORKAS_CODEX_PATH authoritative even when a newer Codex is discoverable', async () => {
    const pinned = writeMockCli(path.join(tmpDir, 'pinned-codex'), 'codex-cli 0.145.0');
    const newerDir = path.join(tmpDir, 'newer-codex');
    writeMockCli(path.join(newerDir, 'codex'), 'codex-cli 0.150.0');
    process.env.PATH = newerDir;
    process.env.ORKAS_CODEX_PATH = pinned;

    const r = await detectOne('codex');
    expect(isWindows ? r.path?.toLowerCase() : r.path).toBe(isWindows ? pinned.toLowerCase() : pinned);
    expect(r.version).toBe('0.145.0');
    expect(r.available).toBe(true);
  });

  it('uses the npm Codex package version when the wrapper has no --version output', async () => {
    if (isWindows) return;
    const pkgRoot = path.join(tmpDir, 'node_modules', '@openai', 'codex');
    const binDir = path.join(pkgRoot, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(path.join(pkgRoot, 'package.json'), JSON.stringify({
      name: '@openai/codex',
      version: '0.145.0',
    }));
    const fake = path.join(binDir, 'codex.js');
    fs.writeFileSync(fake, '#!/bin/sh\necho ""\n');
    fs.chmodSync(fake, 0o755);
    process.env.PATH = '';
    process.env.ORKAS_CODEX_PATH = fake;

    const r = await detectOne('codex');
    expect(r.path).toBe(fake);
    expect(r.version).toBe('0.145.0');
    expect(r.available).toBe(true);
  });

  it('marks version_too_old when below minimum', async () => {
    const fake = writeMockCli(path.join(tmpDir, 'old-claude'), '1.5.0');
    process.env.PATH = '';
    process.env.ORKAS_CLAUDE_PATH = fake;

    const r = await detectOne('claude');
    expect(r.available).toBe(false);
    expect(r.error).toBe('version_too_old');
    expect(r.errorDetail).toMatch(/below required minimum/);
  });

  it.each([
    ['openclaw', '2026.4.10', '2026.4.11', 'ORKAS_OPENCLAW_PATH'],
    ['hermes', '0.8.9', '0.9.0', 'ORKAS_HERMES_PATH'],
    ['gemini', '0.74.0', '0.74.1', 'ORKAS_GEMINI_PATH'],
  ] as const)('enforces the %s floor for externally pinned installations', async (cli, below, floor, envKey) => {
    const fake = writeMockCli(path.join(tmpDir, `pinned-${cli}`), below);
    process.env[envKey] = fake;
    const rejected = await detectOne(cli);
    expect(rejected).toMatchObject({ available: false, error: 'version_too_old', version: below });
    expect(rejected.errorDetail).toContain(floor);
    // Hermes returns the preferred probe before its concurrent fallback has
    // necessarily closed the old Windows shim. Keep both version fixtures
    // immutable; replacing a live .cmd races the shell's file handle.
    process.env[envKey] = writeMockCli(path.join(tmpDir, `pinned-${cli}-floor`), floor);
    expect(await detectOne(cli)).toMatchObject({ available: true, version: floor });
  });

  it('marks version_unknown when --version output has no semver', async () => {
    const fake = writeMockCli(path.join(tmpDir, 'mute-cli'), 'no version');
    process.env.PATH = '';
    process.env.ORKAS_OPENCODE_PATH = fake;

    const r = await detectOne('opencode');
    expect(r.available).toBe(false);
    expect(r.error).toBe('version_unknown');
    expect(r.path).toBe(fake);
  });

  it('discovers the official OpenCode install without shell PATH and preserves an explicit missing pin', async () => {
    process.env.PATH = '';
    const bin = writeMockCli(path.join(process.env.HOME!, '.opencode', 'bin', 'opencode'), MIN_VERSIONS.opencode);
    const detected = await detectOne('opencode');
    expect(detected).toMatchObject({ available: true, version: MIN_VERSIONS.opencode });
    expect(isWindows ? detected.path?.toLowerCase() : detected.path).toBe(isWindows ? bin.toLowerCase() : bin);
    process.env.ORKAS_OPENCODE_PATH = path.join(tmpDir, 'missing-pinned-opencode');
    expect(await detectOne('opencode')).toMatchObject({ available: false, path: null, error: 'not_found' });
  });

  it('discovers the official MiniMax Code install without shell PATH and enforces its ACP version', async () => {
    process.env.PATH = '';
    vi.stubEnv('MCODE_INSTALL_DIR', undefined);
    vi.stubEnv('ORKAS_MCODE_PATH', undefined);
    const directory = path.join(process.env.HOME!, '.minimax-code', ...(isWindows ? [] : ['bin']));
    const bin = writeMockCli(path.join(directory, 'mcode'), '0.8.3');
    try {
      const presence = (await findAllInstalled()).find(entry => entry.type === 'mcode');
      expect(presence).toMatchObject({ available: true, validation: 'pending', version: null });
      expect(presence?.path && fs.realpathSync.native(presence.path)).toBe(fs.realpathSync.native(bin));
      expect(await resolveCliForDispatch('mcode')).toMatchObject({ available: false, version: '0.8.3', error: 'version_too_old' });
      writeMockCli(path.join(directory, 'mcode'), '0.8.4');
      expect(await resolveCli('mcode', { force: true })).toMatchObject({ available: true, version: '0.8.4' });
      vi.stubEnv('ORKAS_MCODE_PATH', path.join(tmpDir, 'missing-mcode'));
      expect(await resolveCli('mcode', { force: true })).toMatchObject({ available: false, path: null, error: 'not_found' });
    } finally { vi.unstubAllEnvs(); }
  });

  it.runIf(isWindows)('discovers a native Antigravity install without PATH and still validates its version and explicit pin', async () => {
    process.env.PATH = '';
    vi.stubEnv('ORKAS_ANTIGRAVITY_PATH', undefined);
    const bin = path.join(process.env.LOCALAPPDATA!, 'agy', 'bin', 'agy.exe');
    const probe = vi.spyOn(versionProbe, 'detectVersionResult');
    try {
      expect(await detectOne('antigravity')).toMatchObject({ available: false, path: null, error: 'not_found' });
      fs.mkdirSync(path.dirname(bin), { recursive: true });
      // Exercise native Windows filesystem lookup, with the vendor process
      // substituted at the version-probe boundary (no CLI installation).
      fs.writeFileSync(bin, 'native CLI fixture');
      probe.mockResolvedValue({ status: 'success', version: '1.5.1' });
      const presence = (await findAllInstalled()).find(entry => entry.type === 'antigravity');
      expect(presence).toMatchObject({ available: true, validation: 'pending', version: null });
      expect(presence?.path?.toLowerCase()).toBe(bin.toLowerCase());
      expect(probe).not.toHaveBeenCalled();
      expect(await resolveCliForDispatch('antigravity')).toMatchObject({ available: true, version: '1.5.1' });
      expect(probe).toHaveBeenCalledWith(expect.stringMatching(/agy\.exe$/i), VERSION_PROBE_TIMEOUT_MS, ['--version']);
      probe.mockResolvedValue({ status: 'success', version: '1.5.0' });
      expect(await resolveCli('antigravity', { force: true })).toMatchObject({ available: false, error: 'version_too_old' });
      vi.stubEnv('ORKAS_ANTIGRAVITY_PATH', path.join(tmpDir, 'missing-agy.exe'));
      expect(await resolveCli('antigravity', { force: true })).toMatchObject({ available: false, path: null, error: 'not_found' });
    } finally { vi.unstubAllEnvs(); }
  });

  it('marks version_timeout when an installed CLI exceeds the probe deadline', async () => {
    const fake = writeCountingMockCli(
      path.join(tmpDir, 'slow-opencode'),
      path.join(tmpDir, 'slow-opencode-probe.log'),
    );
    process.env.PATH = '';
    process.env.ORKAS_OPENCODE_PATH = fake;

    const r = await detectOne('opencode', { versionProbeTimeoutMs: 20 });
    expect(r.available).toBe(false);
    expect(r.error).toBe('version_timeout');
    expect(r.path).toBe(fake);
    expect(r.errorDetail).toContain('did not finish within 20ms');
  });

  it('uses the documented version subcommand for Hermes', async () => {
    const fake = writeArgAwareMockCli(path.join(tmpDir, 'hermes'), {
      version: 'Hermes Agent v0.18.2',
      '--version': 'Hermes Agent v9.9.9',
    });
    process.env.PATH = '';
    process.env.ORKAS_HERMES_PATH = fake;

    const r = await detectOne('hermes');
    expect(isWindows ? r.path?.toLowerCase() : r.path).toBe(isWindows ? fake.toLowerCase() : fake);
    expect(r.version).toBe('0.18.2');
    expect(r.available).toBe(true);
    expect(r.error).toBeUndefined();
  });

  it('falls back to --version for Hermes installations without the version subcommand', async () => {
    const fake = writeArgAwareMockCli(path.join(tmpDir, 'legacy-hermes'), {
      '--version': 'Hermes Agent v0.17.0',
    });
    process.env.PATH = '';
    process.env.ORKAS_HERMES_PATH = fake;

    const r = await detectOne('hermes');
    expect(isWindows ? r.path?.toLowerCase() : r.path).toBe(isWindows ? fake.toLowerCase() : fake);
    expect(r.version).toBe('0.17.0');
    expect(r.available).toBe(true);
    expect(r.error).toBeUndefined();
  });

  it('detectAll keeps results cached for the process lifetime until forced', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    const fake = writeMockCli(path.join(tmpDir, 'ok-opencode'), MIN_VERSIONS.opencode);
    process.env.PATH = '';
    process.env.ORKAS_OPENCODE_PATH = fake;

    const first = await detectAll();
    const opencodeFirst = first.find(e => e.type === 'opencode')!;
    expect(opencodeFirst.available).toBe(true);

    // Delete the binary and move far past the former 60-second TTL. A normal
    // read still uses the process-lifetime cache.
    fs.rmSync(fake);
    now.mockReturnValue(86_401_000);
    const cached = await detectAll();
    expect(cached.find(e => e.type === 'opencode')!.available).toBe(true);

    // Force re-detect bypasses cache.
    const fresh = await detectAll({ force: true });
    expect(fresh.find(e => e.type === 'opencode')!.available).toBe(false);
  });

  it('coalesces concurrent forced discovery into one set of version processes', async () => {
    const versionProcesses = vi.spyOn(versionProbe, 'detectVersionResult');
    const probeLog = path.join(tmpDir, 'probe-calls.log');
    // This version clears all floors, including the date-based OpenClaw and Cursor floors.
    const fake = writeCountingMockCli(path.join(tmpDir, 'counting-cli'), probeLog, '2026.11.1');
    process.env.PATH = '';
    process.env.ORKAS_CLAUDE_PATH = fake;
    process.env.ORKAS_CODEX_PATH = fake;
    process.env.ORKAS_OPENCLAW_PATH = fake;
    process.env.ORKAS_OPENCODE_PATH = fake;
    process.env.ORKAS_HERMES_PATH = fake;
    for (const type of Object.keys(expandedCliCommands)) {
      process.env[`ORKAS_${type.toUpperCase()}_PATH`] = fake;
    }

    const [first, second] = await Promise.all([
      detectAll({ force: true }),
      detectAll({ force: true }),
    ]);

    expect(second).toBe(first);
    expect(first.filter(e => !e.available).map(e => ({ type: e.type, error: e.error, path: e.path }))).toEqual([]);
    // Discovery may return before Hermes's lower-priority probe has finished.
    await Promise.all(versionProcesses.mock.results.map(result => result.value));
    const probes = fs.readFileSync(probeLog, 'utf8').trim().split(/\r?\n/).sort();
    // Each CLI uses --version once, and Hermes also tries its version subcommand.
    expect(probes).toEqual([...allCliTypes.map(() => '--version'), 'version']);
  });

  it('lets dispatch join the startup idle probe instead of launching another process', async () => {
    const probeLog = path.join(tmpDir, 'warm-probe-calls.log');
    const fake = writeCountingMockCli(path.join(tmpDir, 'counting-claude'), probeLog);
    process.env.PATH = '';
    process.env.ORKAS_CLAUDE_PATH = fake;
    process.env.ORKAS_CODEX_PATH = path.join(tmpDir, 'missing-codex');
    process.env.ORKAS_OPENCLAW_PATH = path.join(tmpDir, 'missing-openclaw');
    process.env.ORKAS_OPENCODE_PATH = path.join(tmpDir, 'missing-opencode');
    process.env.ORKAS_HERMES_PATH = path.join(tmpDir, 'missing-hermes');

    const [warm, dispatched] = await Promise.all([
      warmLocalClis(),
      resolveCliForDispatch('claude'),
    ]);

    expect(dispatched).toMatchObject({ type: 'claude', path: fake, available: true });
    expect(warm.find(entry => entry.type === 'claude')).toBe(dispatched);
    expect(fs.readFileSync(probeLog, 'utf8').trim().split(/\r?\n/)).toEqual(['--version']);
  });

  it.each(['conversation', 'interaction', 'abort', 'idle'] as const)('respects %s activity during warmup and keeps on-demand dispatch available', async (activity) => {
    const first = writeMockCli(path.join(tmpDir, 'first-cli'), '2.1.0');
    const next = writeMockCli(path.join(tmpDir, 'next-cli'), '2.1.0');
    // Admission is checked between probes. Hold the first result explicitly:
    // process-start latency and a 120ms sleep cannot synchronize this contract.
    let started!: () => void;
    let release!: () => void;
    const firstStarted = new Promise<void>(resolve => { started = resolve; });
    const firstReleased = new Promise<void>(resolve => { release = resolve; });
    const detector = vi.spyOn(versionProbe, 'detectVersionResult').mockImplementation(async bin => {
      if (bin === first) { started(); await firstReleased; }
      return { status: 'success', version: '2.1.0' };
    });
    process.env.PATH = '';
    for (const type of LOCAL_CLI_TYPES) process.env[`ORKAS_${type.toUpperCase()}_PATH`] = path.join(tmpDir, `missing-${type}`);
    process.env.ORKAS_CLAUDE_PATH = first;
    process.env.ORKAS_CODEX_PATH = next;
    resetBoot();
    const controller = new AbortController();
    let warming: Promise<unknown> | undefined;
    try {
      warming = warmLocalClis(controller.signal);
      await firstStarted;
      if (activity === 'conversation') configureBootAdmission({ isRuntimeBusy: () => true });
      else if (activity === 'interaction') noteBootUserActivity();
      else if (activity === 'abort') controller.abort();
      else vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 3_000);
      release();
      await warming;
      expect(detector.mock.calls.filter(([bin]) => bin === next)).toHaveLength(activity === 'idle' ? 1 : 0);
      const dispatched = await resolveCliForDispatch('codex');
      expect(dispatched).toMatchObject({ available: true, version: '2.1.0' });
      expect(detector.mock.calls.filter(([bin]) => bin === next)).toEqual([[next, VERSION_PROBE_TIMEOUT_MS, ['--version']]]);
    } finally {
      controller.abort();
      release();
      await warming;
      resetBoot();
    }
  });

  it('reuses a validated dispatch result indefinitely while its file identity is unchanged', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    const probeLog = path.join(tmpDir, 'dispatch-probe-calls.log');
    const fake = writeCountingMockCli(path.join(tmpDir, 'counting-claude'), probeLog);
    process.env.PATH = '';
    process.env.ORKAS_CLAUDE_PATH = fake;

    const first = await resolveCliForDispatch('claude');
    now.mockReturnValue(86_401_000);
    const second = await resolveCliForDispatch('claude');

    expect(second).toBe(first);
    expect(fs.readFileSync(probeLog, 'utf8').trim().split(/\r?\n/)).toEqual(['--version']);
  });

  it('re-probes dispatch after an upgrade or uninstall and sees a later reinstall', async () => {
    const fake = writeMockCli(path.join(tmpDir, 'mutable-claude'), '2.1.0');
    process.env.PATH = '';
    process.env.ORKAS_CLAUDE_PATH = fake;

    expect(await resolveCliForDispatch('claude')).toMatchObject({ version: '2.1.0', available: true });
    writeMockCli(path.join(tmpDir, 'mutable-claude'), '2.10.0');
    expect(await resolveCliForDispatch('claude')).toMatchObject({ version: '2.10.0', available: true });

    fs.rmSync(fake);
    expect(await resolveCliForDispatch('claude')).toMatchObject({ available: false, error: 'not_found' });
    writeMockCli(path.join(tmpDir, 'mutable-claude'), '2.11.0');
    expect(await resolveCliForDispatch('claude')).toMatchObject({ version: '2.11.0', available: true });
  });

  it('shares a normal cached resolver result across UI and runtime callers', async () => {
    const probeLog = path.join(tmpDir, 'shared-resolver-probe-calls.log');
    const fake = writeCountingMockCli(path.join(tmpDir, 'counting-claude'), probeLog);
    process.env.PATH = '';
    process.env.ORKAS_CLAUDE_PATH = fake;

    const [first, second] = await Promise.all([resolveCli('claude'), resolveCli('claude')]);
    expect(second).toBe(first);
    expect(fs.readFileSync(probeLog, 'utf8').trim().split(/\r?\n/)).toEqual(['--version']);
  });

  it('lets a forced UI refresh join and retain an in-flight startup probe', async () => {
    const probeLog = path.join(tmpDir, 'forced-join-probe-calls.log');
    const fake = writeCountingMockCli(path.join(tmpDir, 'counting-claude'), probeLog);
    process.env.PATH = '';
    process.env.ORKAS_CLAUDE_PATH = fake;

    const startupProbe = resolveCli('claude');
    const uiRefresh = resolveCli('claude', { force: true });
    const [startupEntry, uiEntry] = await Promise.all([startupProbe, uiRefresh]);
    const laterDispatch = await resolveCliForDispatch('claude');

    expect(uiEntry).toBe(startupEntry);
    expect(laterDispatch).toBe(startupEntry);
    expect(fs.readFileSync(probeLog, 'utf8').trim().split(/\r?\n/)).toEqual(['--version']);
  });
});

describe('local_agents/registry › Windows GUI search paths', () => {
  it('uses the correct MiniMax Code launcher locations for each operating system', () => {
    expect(localCliSearchDirs('mcode', 'win32', { MCODE_INSTALL_DIR: 'D:\\MiniMax Code' }, 'C:\\Users\\fixture').slice(0, 4)).toEqual([
      'D:\\MiniMax Code', 'D:\\MiniMax Code\\bin', 'C:\\Users\\fixture\\.minimax-code', 'C:\\Users\\fixture\\.minimax-code\\bin',
    ]);
    expect(localCliSearchDirs('mcode', 'darwin', { MCODE_INSTALL_DIR: '/custom/mcode' }, '/users/fixture').slice(0, 2)).toEqual([
      '/custom/mcode/bin', '/users/fixture/.minimax-code/bin',
    ]);
    expect(localCliSearchDirs('mcode', 'linux', { MCODE_INSTALL_DIR: 'relative' }, '/home/test')[0])
      .toBe('/home/test/.minimax-code/bin');
  });

  it.each([
    [{ LOCALAPPDATA: 'D:\\Local Profile' }, 'D:\\Local Profile\\agy\\bin'],
    [{}, 'C:\\Users\\fixture\\AppData\\Local\\agy\\bin'],
  ] as const)('includes Antigravity’s native Windows install location with and without LOCALAPPDATA (%j)', (env, installDir) => {
    const home = 'C:\\Users\\fixture';
    expect(localCliSearchDirs('antigravity', 'win32', env, home)).toContain(installDir);
    for (const type of LOCAL_CLI_TYPES.filter(type => type !== 'antigravity')) {
      expect(localCliSearchDirs(type, 'win32', env, home)).not.toContain(installDir);
    }
    expect(localCliSearchDirs('antigravity', 'darwin', env, '/users/fixture')).not.toContain(installDir);
  });

  it.each(['darwin', 'linux', 'win32'] as const)('includes the official OpenCode installation only for OpenCode on %s', platform => {
    const pathApi = platform === 'win32' ? path.win32 : path.posix;
    const userDir = platform === 'win32' ? 'C:\\Users\\fixture' : '/users/fixture';
    const installDir = pathApi.join(userDir, '.opencode', 'bin');
    expect(localCliSearchDirs('opencode', platform, {}, userDir)).toContain(installDir);
    expect(localCliSearchDirs('claude', platform, {}, userDir)).not.toContain(installDir);
  });

  it('covers npm, WindowsApps, pnpm, Volta, nvm, and the Codex app directory', () => {
    const dirs = localCliSearchDirs('codex', 'win32', {
      APPDATA: 'C:\\Users\\alice\\AppData\\Roaming',
      LOCALAPPDATA: 'C:\\Users\\alice\\AppData\\Local',
      VOLTA_HOME: 'C:\\Users\\alice\\.volta',
      PNPM_HOME: 'D:\\pnpm',
      NVM_SYMLINK: 'C:\\Program Files\\nodejs',
    }, 'C:\\Users\\alice');

    expect(dirs).toEqual(expect.arrayContaining([
      'C:\\Users\\alice\\AppData\\Roaming\\npm',
      'C:\\Users\\alice\\AppData\\Local\\Microsoft\\WindowsApps',
      'C:\\Users\\alice\\AppData\\Local\\pnpm',
      'C:\\Users\\alice\\.local\\bin',
      'C:\\Users\\alice\\.volta\\bin',
      'D:\\pnpm',
      'C:\\Program Files\\nodejs',
      'C:\\Users\\alice\\AppData\\Local\\Programs\\OpenAI\\Codex\\bin',
    ]));
  });
});

describe('local_agents/registry › macOS GUI search paths', () => {
  it('covers user npm installs and bundled Codex app locations', () => {
    const dirs = localCliSearchDirs('codex', 'darwin', {
      NPM_CONFIG_PREFIX: '/Users/user/custom-npm',
      VOLTA_HOME: '/Users/user/.volta',
      PNPM_HOME: '/Users/user/Library/pnpm',
    }, '/Users/user');

    expect(dirs).toEqual(expect.arrayContaining([
      '/Users/user/.local/bin',
      '/Users/user/.npm-global/bin',
      '/Users/user/custom-npm/bin',
      '/Users/user/.volta/bin',
      '/Users/user/Library/pnpm',
      '/Applications/Codex.app/Contents/Resources',
      '/Applications/ChatGPT.app/Contents/Resources',
    ]));
  });
});
