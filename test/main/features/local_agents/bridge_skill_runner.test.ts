import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const requireCjs = createRequire(import.meta.url);
const { createBridgeSkillRunner, killProcessTree } = requireCjs('../../../../bin/bridge-skill-runner.cjs') as {
  createBridgeSkillRunner(options: {
    outputDir: string;
    nodePath: string;
    runnerPath: string;
    timeoutMs?: number;
    previewBytes?: number;
    hardOutputBytes?: number;
    killGraceMs?: number;
    settleMs?: number;
    shutdownSettleMs?: number;
  }): {
    run(input: {
      skillRef: string;
      scriptBase: string;
      args?: string[];
      skillDir: string;
    }): Promise<any>;
    read(input: {
      outputRef: string;
      stream: 'stdout' | 'stderr';
      offset?: number;
      limit?: number;
    }): any;
    shutdown(): Promise<void>;
  };
  killProcessTree(
    child: { pid?: number; kill(signal?: string): boolean },
    signal?: string,
    options?: Record<string, unknown>,
  ): void;
};

const tempDirs: string[] = [];

function fixture(source: string, options: Record<string, number> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-bridge-skill-runner-'));
  tempDirs.push(dir);
  const runnerPath = path.join(dir, 'runner.cjs');
  fs.writeFileSync(runnerPath, source, 'utf8');
  return createBridgeSkillRunner({
    outputDir: path.join(dir, 'output'),
    nodePath: process.execPath,
    runnerPath,
    ...options,
  });
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('condition not reached before timeout');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('CLI bridge Skill runner', () => {
  it.each([['missing', 'js'], ['shadowed', 'js'], ['inherited', 'js'], ['missing', 'cjs']])(
    'runs nested Skill commands when system Node is %s using .%s', async (systemNode, ext) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-skill runtime-'));
    tempDirs.push(dir);
    const runtimeDir = path.join(dir, 'runtime 工具 bin');
    const hostDir = path.join(dir, 'host bin');
    fs.mkdirSync(hostDir);
    const node = process.env.ORKAS_TEST_NODE || process.execPath;
    const name = process.platform === 'win32' ? 'node.exe' : 'node';
    const runtimeNode = path.join(runtimeDir, name);
    // Installed Node may need sibling shared libraries or DLLs. Keep the real
    // runtime intact behind an isolated directory alias, as the connector
    // lifecycle fixture does; missing/shadowed PATH still has no other Node.
    fs.symlinkSync(path.dirname(fs.realpathSync(node)), runtimeDir, 'junction');
    if (systemNode === 'shadowed') {
      fs.writeFileSync(path.join(hostDir, name), 'invalid executable', { mode: 0o755 });
    }
    const skillDir = path.join(dir, 'skill');
    fs.mkdirSync(path.join(skillDir, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(skillDir, 'scripts', `run.${ext}`), `
      module.exports = () => {
        const result = require('node:child_process').spawnSync('node',
          ['-e', 'process.stdout.write(JSON.stringify({ executable: process.execPath, value: 42 }))'],
          { encoding: 'utf8', timeout: 5000 });
        return { ok: result.status === 0, status: result.status, stdout: result.stdout,
          stderr: result.stderr, errorCode: result.error?.code };
      };
    `);
    const inheritedPath = systemNode === 'inherited' ? runtimeDir : hostDir;
    vi.stubEnv('PATH', inheritedPath);
    vi.stubEnv('ORKAS_PATH_PREPEND', systemNode === 'inherited' ? undefined : runtimeDir);
    vi.stubEnv('ORKAS_PC_DIR', path.resolve('.'));
    vi.stubEnv('ELECTRON_RUN_AS_NODE', undefined);
    const runner = createBridgeSkillRunner({
      outputDir: path.join(dir, 'output'), nodePath: node,
      runnerPath: path.resolve('bin/run-skill.cjs'),
    });
    try {
      const result = await runner.run({ skillRef: 'demo', scriptBase: 'run', skillDir });
      expect(result.status).toBe('succeeded');
      expect(result.stderr.text).toBe('');
      const script = JSON.parse(result.stdout.text);
      expect(script).toMatchObject({ ok: true, status: 0, stderr: '' });
      expect(JSON.parse(script.stdout)).toEqual({ executable: fs.realpathSync(runtimeNode), value: 42 });
      expect(process.env.PATH).toBe(inheritedPath);
    } finally {
      await runner.shutdown();
    }
  }, 15_000);

  it('does not expose MCP bridge credentials to Skill subprocesses', async () => {
    const previous = new Map<string, string | undefined>();
    const secrets = {
      ORKAS_BRIDGE_TOKEN: 'private-run-token',
      ORKAS_BRIDGE_SOCKET: '/private/bridge.sock',
      ORKAS_BRIDGE_ENV_FILE: '/private/bridge-env.json',
      ORKAS_BRIDGE_CAPABILITIES: 'connectors,chat.read',
      ORKAS_BRIDGE_SKILL_OUTPUT_DIR: '/private/skill-output',
    };
    for (const [key, value] of Object.entries(secrets)) {
      previous.set(key, process.env[key]);
      process.env[key] = value;
    }
    const runner = fixture(`
      const values = Object.fromEntries(
        Object.keys(process.env)
          .filter((key) => key.startsWith('ORKAS_BRIDGE_'))
          .map((key) => [key, process.env[key]]),
      );
      process.stdout.write(JSON.stringify({ values, skillDir: process.env.ORKAS_RUN_SKILL_DIR }));
    `);

    try {
      const result = await runner.run({
        skillRef: 'demo',
        scriptBase: 'run',
        skillDir: tempDirs[0],
      });
      expect(result.status).toBe('succeeded');
      expect(JSON.parse(result.stdout.text)).toEqual({
        values: {},
        skillDir: tempDirs[0],
      });
    } finally {
      await runner.shutdown();
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it('keeps oversized UTF-8 output readable after the bounded preview', async () => {
    const expected = `${'你'.repeat(200)}END`;
    const expectedError = `${'错'.repeat(160)}ERR`;
    const runner = fixture(
      `process.stdout.write(${JSON.stringify(expected)}); process.stderr.write(${JSON.stringify(expectedError)});`,
      {
        previewBytes: 101,
        hardOutputBytes: 4096,
      },
    );

    const result = await runner.run({
      skillRef: 'demo',
      scriptBase: 'run',
      skillDir: tempDirs[0],
    });

    expect(result.status).toBe('succeeded');
    expect(result.outputLimitExceeded).toBe(false);
    expect(result.stdout.bytes).toBe(Buffer.byteLength(expected));
    expect(result.stdout.truncated).toBe(true);
    expect(result.stdout.text).not.toContain('\ufffd');
    expect(result.outputRef).toMatch(/^[a-f0-9]{32}$/);

    let reconstructed = result.stdout.text;
    let offset = result.stdout.nextOffset;
    let done = false;
    while (!done) {
      const page = runner.read({
        outputRef: result.outputRef,
        stream: 'stdout',
        offset,
        limit: 101,
      });
      expect(page.text).not.toContain('\ufffd');
      expect(page.nextOffset).toBeGreaterThan(offset);
      reconstructed += page.text;
      offset = page.nextOffset;
      done = page.done;
    }
    expect(reconstructed).toBe(expected);

    let reconstructedError = result.stderr.text;
    offset = result.stderr.nextOffset;
    done = false;
    while (!done) {
      const page = runner.read({
        outputRef: result.outputRef,
        stream: 'stderr',
        offset,
        limit: 101,
      });
      expect(page.text).not.toContain('\ufffd');
      expect(page.nextOffset).toBeGreaterThan(offset);
      reconstructedError += page.text;
      offset = page.nextOffset;
      done = page.done;
    }
    expect(reconstructedError).toBe(expectedError);
  });

  it('separates the hard safety limit from preview truncation', async () => {
    const runner = fixture("process.stdout.write('x'.repeat(4096)); setInterval(() => {}, 1000);", {
      timeoutMs: 5000,
      previewBytes: 100,
      hardOutputBytes: 1024,
      killGraceMs: 50,
      settleMs: 100,
    });

    const result = await runner.run({
      skillRef: 'demo',
      scriptBase: 'run',
      skillDir: tempDirs[0],
    });

    expect(result.status).toBe('output_limit');
    expect(result.outputLimitExceeded).toBe(true);
    expect(result.stdout).toMatchObject({
      bytes: 1024,
      truncated: true,
      sourceTruncated: true,
    });
    const retained = runner.read({
      outputRef: result.outputRef,
      stream: 'stdout',
      offset: 0,
      limit: 1024,
    });
    expect(retained).toMatchObject({ done: true, nextOffset: 1024, bytes: 1024 });
    expect(retained.text).toBe('x'.repeat(1024));
  });

  it('returns after timeout when a process tree ignores TERM and holds output open', async () => {
    const grandchild = "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);";
    const source = `
      const fs = require('node:fs');
      const path = require('node:path');
      const { spawn } = require('node:child_process');
      process.on('SIGTERM', () => {});
      const child = spawn(process.execPath, ['-e', ${JSON.stringify(grandchild)}], {
        stdio: ['ignore', 'inherit', 'inherit'],
      });
      fs.writeFileSync(
        path.join(process.env.ORKAS_RUN_SKILL_DIR, 'timeout-pids.json'),
        JSON.stringify({ parent: process.pid, child: child.pid }),
      );
      process.stdout.write('started');
      setInterval(() => {}, 1000);
    `;
    const runner = fixture(source, {
      timeoutMs: 500,
      previewBytes: 100,
      hardOutputBytes: 4096,
      killGraceMs: 60,
      settleMs: 120,
    });
    const startedAt = Date.now();
    const marker = path.join(tempDirs[0], 'timeout-pids.json');
    let processTree: { parent: number; child: number } | null = null;

    try {
      const result = await runner.run({
        skillRef: 'demo',
        scriptBase: 'run',
        skillDir: tempDirs[0],
      });
      processTree = JSON.parse(fs.readFileSync(marker, 'utf8')) as {
        parent: number;
        child: number;
      };

      expect(result.status).toBe('timed_out');
      expect(result.timedOut).toBe(true);
      expect(result.stdout.text).toContain('started');
      expect(Date.now() - startedAt).toBeLessThan(2500);
      await waitFor(() => processTree !== null
        && !processIsAlive(processTree.parent)
        && !processIsAlive(processTree.child));
    } finally {
      if (processTree) {
        for (const pid of [processTree.parent, processTree.child]) {
          if (processIsAlive(pid)) {
            try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
          }
        }
      }
    }
  });

  it.skipIf(process.platform === 'win32').each(['timeout', 'output_limit'] as const)(
    'terminates quiet descendants after the parent exits during %s cleanup',
    async (trigger) => {
      const grandchild = "process.on('SIGTERM', () => {}); process.send('ready'); setInterval(() => {}, 1000);";
      const source = `
        const fs = require('node:fs');
        const path = require('node:path');
        const { spawn } = require('node:child_process');
        const child = spawn(process.execPath, ['-e', ${JSON.stringify(grandchild)}], {
          stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        });
        child.once('message', () => {
          fs.writeFileSync(
            path.join(process.env.ORKAS_RUN_SKILL_DIR, 'quiet-pids.json'),
            JSON.stringify({ parent: process.pid, child: child.pid }),
          );
          process.stdout.write(${JSON.stringify(trigger === 'output_limit' ? 'x'.repeat(2048) : 'ready')});
        });
        setInterval(() => {}, 1000);
      `;
      const runner = fixture(source, {
        timeoutMs: trigger === 'timeout' ? 1000 : 5000,
        previewBytes: 100,
        hardOutputBytes: 1024,
        killGraceMs: 60,
        settleMs: 150,
      });
      const marker = path.join(tempDirs[0], 'quiet-pids.json');
      let processTree: { parent: number; child: number } | undefined;

      try {
        const result = await runner.run({
          skillRef: 'demo',
          scriptBase: 'run',
          skillDir: tempDirs[0],
        });
        processTree = JSON.parse(fs.readFileSync(marker, 'utf8'));
        expect(result.status).toBe(trigger === 'timeout' ? 'timed_out' : 'output_limit');
        await waitFor(() => processTree !== undefined
          && !processIsAlive(processTree.parent)
          && !processIsAlive(processTree.child), 500);
      } finally {
        await runner.shutdown();
        if (!processTree && fs.existsSync(marker)) processTree = JSON.parse(fs.readFileSync(marker, 'utf8'));
        if (processTree) {
          for (const pid of [processTree.parent, processTree.child]) {
            if (processIsAlive(pid)) {
              try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
            }
          }
        }
      }
    },
  );

  it('kills every active Skill process tree when shutdown is repeated', async () => {
    const grandchild = "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);";
    const source = `
      const fs = require('node:fs');
      const path = require('node:path');
      const { spawn } = require('node:child_process');
      const label = process.argv[5];
      const child = spawn(process.execPath, ['-e', ${JSON.stringify(grandchild)}], {
        stdio: 'ignore',
      });
      fs.writeFileSync(
        path.join(process.env.ORKAS_RUN_SKILL_DIR, 'active-pids-' + label + '.json'),
        JSON.stringify({ parent: process.pid, child: child.pid }),
      );
      process.on('SIGTERM', () => {});
      setInterval(() => {}, 1000);
    `;
    const runner = fixture(source, {
      timeoutMs: 5000,
      shutdownSettleMs: 500,
    });
    const markers = ['one', 'two'].map((label) => (
      path.join(tempDirs[0], `active-pids-${label}.json`)
    ));
    const runPromises = ['one', 'two'].map((label) => runner.run({
      skillRef: 'demo',
      scriptBase: 'run',
      args: [label],
      skillDir: tempDirs[0],
    }));
    const processTrees: Array<{ parent: number; child: number }> = [];

    try {
      await waitFor(() => markers.every((marker) => fs.existsSync(marker)));
      for (const marker of markers) {
        processTrees.push(JSON.parse(fs.readFileSync(marker, 'utf8')) as {
          parent: number;
          child: number;
        });
      }
      expect(processTrees.every(({ parent, child }) => (
        processIsAlive(parent) && processIsAlive(child)
      ))).toBe(true);

      await Promise.all([runner.shutdown(), runner.shutdown()]);
      const results = await Promise.all(runPromises);

      expect(results.map((result) => result.status)).toEqual(['aborted', 'aborted']);
      expect(fs.existsSync(path.join(tempDirs[0], 'output'))).toBe(false);
      await waitFor(() => processTrees.every(({ parent, child }) => (
        !processIsAlive(parent) && !processIsAlive(child)
      )));
      expect(() => runner.run({
        skillRef: 'demo',
        scriptBase: 'run',
        skillDir: tempDirs[0],
      })).toThrow(/shutting down/);
    } finally {
      await runner.shutdown();
      for (const { parent, child } of processTrees) {
        for (const pid of [parent, child]) {
          if (processIsAlive(pid)) {
            try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
          }
        }
      }
    }
  });

  it('rejects malformed, expired, and out-of-range continuation reads', async () => {
    const runner = fixture("process.stdout.write('abcdefgh');", {
      previewBytes: 4,
      hardOutputBytes: 64,
    });
    const result = await runner.run({
      skillRef: 'demo',
      scriptBase: 'run',
      skillDir: tempDirs[0],
    });
    expect(result.outputRef).toMatch(/^[a-f0-9]{32}$/);

    expect(() => runner.read({
      outputRef: '../private',
      stream: 'stdout',
    })).toThrow(/valid output_ref/);
    expect(() => runner.read({
      outputRef: '0'.repeat(32),
      stream: 'stdout',
    })).toThrow(/unavailable or expired/);
    expect(() => runner.read({
      outputRef: result.outputRef,
      stream: 'trace' as 'stdout',
    })).toThrow(/stream must be stdout or stderr/);
    expect(() => runner.read({
      outputRef: result.outputRef,
      stream: 'stdout',
      offset: -1,
    })).toThrow(/offset must be a non-negative integer/);
    expect(() => runner.read({
      outputRef: result.outputRef,
      stream: 'stdout',
      limit: 1.5,
    })).toThrow(/limit must be an integer from 1 to 60000/);
    for (const limit of [0, -1, 60_001]) {
      expect(runner.read({ outputRef: result.outputRef, stream: 'stdout', offset: 2, limit }))
        .toMatchObject({ text: 'cdefgh', done: true, offset: 2, nextOffset: 8 });
    }
    expect(() => runner.read({
      outputRef: result.outputRef,
      stream: 'stdout',
      offset: result.stdout.bytes + 1,
    })).toThrow(/offset exceeds available Skill output/);
    expect(runner.read({
      outputRef: result.outputRef,
      stream: 'stdout',
      offset: result.stdout.bytes,
    })).toMatchObject({
      text: '',
      done: true,
      offset: result.stdout.bytes,
      nextOffset: result.stdout.bytes,
    });
  });

  it('targets the detached POSIX process group before the direct child', () => {
    const child = { pid: 321, kill: vi.fn(() => true) };
    const processKill = vi.fn();

    killProcessTree(child, 'SIGTERM', { platform: 'darwin', processKill });

    expect(processKill).toHaveBeenCalledWith(-321, 'SIGTERM');
    expect(child.kill).not.toHaveBeenCalled();
  });

  it('uses taskkill tree termination on Windows', () => {
    const child = { pid: 654, kill: vi.fn(() => true) };
    const killer = Object.assign(new EventEmitter(), { unref: vi.fn() });
    const spawnFn = vi.fn(() => killer);

    killProcessTree(child, 'SIGTERM', { platform: 'win32', spawnFn });

    expect(spawnFn).toHaveBeenCalledWith(
      expect.stringMatching(/[\\/]System32[\\/]taskkill\.exe$/),
      ['/pid', '654', '/t', '/f'],
      { stdio: 'ignore', windowsHide: true },
    );
    expect(killer.unref).toHaveBeenCalled();
    expect(child.kill).not.toHaveBeenCalled();
  });
});
