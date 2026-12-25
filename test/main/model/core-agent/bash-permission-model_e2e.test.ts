import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Deterministic production bash executor and native shell journeys. The fixture
// supplies the asynchronous permission decision; output files and unchanged
// inputs establish execution, denial, cancellation and retry outcomes.
const UID = 'bash-permission-model-eval';
const captured = vi.hoisted(() => [] as Array<{ level: string; source: string; message: string; args: unknown[] }>);
vi.mock('../../../../src/main/logger', () => ({
  createLogger: (source: string) => Object.fromEntries(['debug', 'info', 'warn', 'error'].map(level => [
    level, (message: string, ...args: unknown[]) => captured.push({ level, source, message, args }),
  ])),
}));

let consoleWarnings: string[];
let consoleErrors: unknown[][];
let consoleRecords = 0;
let root: string;
let workspace: string;
let sandboxEnv: Record<string, string>;
let oldRoot: string | undefined;
let bp: typeof import('../../../../src/main/model/core-agent/bash-permissions');
let bash: import('../../../../src/core-agent/src/tools/base').AgentTool;
let writeFile: typeof bash;
let requests: import('../../../../src/main/model/core-agent/bash-permissions').BashPermissionInfo[];
let pendingDecision: 'allow_once' | 'allow_run' | 'deny';
let stateBeforeDecision: string[];
let consoleSpies: Array<ReturnType<typeof vi.spyOn>>;
let expectedMainWarnings: string[];

function commandFor(output: string): string {
  return process.platform === 'win32'
    ? `$target = Join-Path (Get-Location) "${output}"; foreach ($f in (Get-ChildItem -Name "input-*.txt" | Sort-Object)) { Get-Content -LiteralPath "$f" | Add-Content -LiteralPath "$target" }; Add-Content -LiteralPath "runs.txt" -Value once`
    : `target="$(pwd)/${output}"; for f in input-*.txt; do cat "$f" | cat >> "$target"; done; printf 'once\\n' >> runs.txt`;
}
function state(): string {
  return JSON.stringify(['report.txt', 'second.txt', 'runs.txt', 'input-a.txt', 'input-b.txt'].map(name => {
    const file = path.join(workspace, name);
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
  }));
}
function context() {
  return { workingDir: workspace, state: { sandboxEnv } } as any;
}
function managedContext() {
  return { workingDir: workspace, state: { sandboxEnv, commandSessionEnabled: true } } as any;
}

beforeEach(async () => {
  vi.resetModules();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-bash-model-'));
  workspace = path.join(root, 'workspace with spaces');
  fs.mkdirSync(workspace);
  oldRoot = process.env.ORKAS_WORKSPACE_ROOT;
  process.env.ORKAS_WORKSPACE_ROOT = root;
  captured.length = 0;
  expectedMainWarnings = ['bash risk denied', 'bash permission requested'];
  consoleWarnings = [];
  consoleErrors = [];
  consoleRecords = 0;
  consoleSpies = ['debug', 'info', 'log', 'warn', 'error'].map(level => vi.spyOn(console, level as 'log').mockImplementation((...args: unknown[]) => {
    consoleRecords++;
    const source = typeof args[0] === 'string' && /^\[[\w-]+\]$/.test(args[0]) ? args[0].slice(1, -1) : 'console';
    if (level === 'warn') consoleWarnings.push(`${source}:${String(args[1] ?? args[0])}`);
    if (level === 'error') consoleErrors.push(args);
  }));
  const users = await import('../../../../src/main/features/users');
  users.activateUser(UID);
  const permissions = await import('../../../../src/main/features/permissions');
  permissions.setLocalExecMode('workspace_approval');
  const ws = await import('../../../../src/main/features/user_workspace');
  expect(ws.setWorkspacePath(UID, workspace).ok).toBe(true);
  fs.writeFileSync(path.join(workspace, 'input-a.txt'), 'alpha\n');
  fs.writeFileSync(path.join(workspace, 'input-b.txt'), 'beta\n');
  bp = await import('../../../../src/main/model/core-agent/bash-permissions');
  bp._resetForTest();
  requests = [];
  stateBeforeDecision = [];
  pendingDecision = 'allow_once';
  bp._setBroadcastForTest((_channel, payload) => {
    const info = payload as typeof requests[number];
    requests.push(info);
    stateBeforeDecision.push(state());
    // A real asynchronous renderer response; the executor must be suspended.
    queueMicrotask(() => bp.respond(info.request_id, pendingDecision));
    return true;
  });
  const { buildSkillSandboxEnv } = await import('../../../../src/main/model/core-agent/client');
  sandboxEnv = { ...buildSkillSandboxEnv(UID, 'model-eval'), ORKAS_OUTPUT_DIR: workspace };
  const { createLocalTools } = await import('../../../../src/main/model/core-agent/local-tools');
  const tools = createLocalTools({ userId: UID, cid: 'permission-journey', agentId: 'model-eval' });
  bash = tools.find(tool => tool.name === 'bash')!;
  writeFile = tools.find(tool => tool.name === 'write_file')!;
}, 60_000); // Allow cold loading of the native tool graph on Windows.

afterEach(() => {
  bp?._setBroadcastForTest(null);
  bp?._resetForTest();
  consoleSpies.forEach(spy => spy.mockRestore());
  if (oldRoot === undefined) delete process.env.ORKAS_WORKSPACE_ROOT;
  else process.env.ORKAS_WORKSPACE_ROOT = oldRoot;
  fs.rmSync(root, { recursive: true, force: true });
  console.info('[bash-permission-log-analysis]', JSON.stringify({
    console_records: consoleRecords, runtime_records: captured.length,
    warnings: consoleWarnings.length + captured.filter(row => row.level === 'warn').length,
    errors: consoleErrors.length + captured.filter(row => row.level === 'error').length,
  }));
  expect(consoleErrors, 'unexpected console error').toEqual([]);
  expect(captured.filter(row => row.level === 'error'), 'unexpected runtime error').toEqual([]);
  expect(consoleWarnings.every(message => message === 'agent-runner:Tool returned error'), 'unexpected core runtime warning').toBe(true);
  expect(captured.filter(row => row.level === 'warn').every(row =>
    expectedMainWarnings.includes(row.message)
  ), 'unexpected main-process warning').toBe(true);
});

function assertOutput(name = 'report.txt') {
  expect(fs.readFileSync(path.join(workspace, name), 'utf8').replace(/\r\n/g, '\n')).toBe('alpha\nbeta\n');
  expect(fs.readFileSync(path.join(workspace, 'runs.txt'), 'utf8').replace(/\r\n/g, '\n')).toBe('once\n');
  expect(fs.readFileSync(path.join(workspace, 'input-a.txt'), 'utf8')).toBe('alpha\n');
  expect(fs.readFileSync(path.join(workspace, 'input-b.txt'), 'utf8')).toBe('beta\n');
}

describe('bash permission journey — deterministic native execution', () => {
  it.each(['orders.py', 'reconcile.py'].flatMap(name => [
    ...(process.platform === 'win32' ? ['file'] : ['file', 'heredoc', 'inline']).map(entry => [name, entry, 'small']),
    [name, process.platform === 'win32' ? 'file' : 'heredoc', 'original'],
  ]))('completes recorded local computation %s through %s on %s inputs without approval', async (name, entry, dataset) => {
    const inputs: Record<string, string> = name === 'orders.py' ? {
      'orders.ndjson': [
        { status: 'completed', region: 'north', discount_cents: 5, items: [{ sku: 'alpha', qty: 2, unit_cents: 100 }] },
        { status: 'completed', region: 'south', discount_cents: 0, items: [{ sku: 'beta', qty: 1, unit_cents: 50 }] },
        { status: 'cancelled', region: 'south', discount_cents: 0, items: [{ sku: 'beta', qty: 100, unit_cents: 50 }] },
      ].map(row => JSON.stringify(row)).join('\n') + '\n',
    } : {
      'orders.csv': 'order_id,customer_id,status\n1,A,completed\n2,B,completed\n3,A,cancelled\n',
      'items.csv': 'order_id,qty,unit_cents\n1,2,100\n2,1,50\n3,100,50\n',
      'refunds.csv': 'refund_id,order_id,amount_cents\nR1,1,20\nR1,1,20\nR2,3,100\n',
      'customers.csv': 'customer_id,region\nA,north\n',
    };
    if (dataset === 'original') {
      const fixture = name === 'orders.py' ? 'data-analysis-local' : 'data-analysis-joins';
      for (const file of Object.keys(inputs)) inputs[file] = fs.readFileSync(path.resolve('test/fixtures/sqlite-local-analysis/data', fixture, file), 'utf8');
    }
    for (const [file, text] of Object.entries(inputs)) fs.writeFileSync(path.join(workspace, file), text);
    const source = fs.readFileSync(path.resolve('test/fixtures/sqlite-local-analysis', name));
    fs.writeFileSync(path.join(workspace, 'analysis.py'), source);
    pendingDecision = 'deny';
    const command = entry === 'file' ? 'python analysis.py'
      : entry === 'heredoc' ? `python - <<'PY'\n${source.toString('utf8')}PY`
        : `python -c '${source.toString('utf8').replace(/'/g, `'"'"'`)}'`;
    const result = await bash.execute({ command }, context());
    expect(result.isError, result.content).toBeFalsy();
    expect(result.observations?.execution).toMatchObject({ status: 'succeeded', exitCode: 0 });
    expect(result.observations?.execution?.stderr.bytes).toBe(0);
    expect(requests).toHaveLength(0);
    const output = name === 'orders.py' ? 'analysis.json' : 'reconciliation.json';
    const expected = dataset === 'original' ? (name === 'orders.py' ? {
      completed_orders: 180, net_revenue_cents: 540000,
      revenue_by_region: { north: 174000, south: 216000, west: 150000 }, top_sku_by_units: { sku: 'beta', units: 210 },
    } : {
      completed_orders: 4, gross_cents: 11200, refund_cents: 1800, net_cents: 9400,
      revenue_by_region: { north: 3300, south: 4000, unknown: 2100 }, unmatched_customers: 1, duplicate_refunds: 1,
    }) : name === 'orders.py' ? {
      completed_orders: 2, net_revenue_cents: 245, revenue_by_region: { north: 195, south: 50 },
      top_sku_by_units: { sku: 'alpha', units: 2 },
    } : {
      completed_orders: 2, gross_cents: 250, refund_cents: 20, net_cents: 230,
      revenue_by_region: { north: 180, unknown: 50 }, unmatched_customers: 1, duplicate_refunds: 1,
    };
    expect(JSON.parse(fs.readFileSync(path.join(workspace, output), 'utf8'))).toEqual(expected);
    for (const [file, text] of Object.entries(inputs)) expect(fs.readFileSync(path.join(workspace, file), 'utf8')).toBe(text);
    expect(fs.readFileSync(path.join(workspace, 'analysis.py'))).toEqual(source);
  });

  it.each(['json.py', 'json/__init__.py', 'hashlib.py', 'json.pyc', 'json.native.so', 'json/__init__.native.pyd', 'JSON.PYD'])
  ('requires approval for the data-analysis import shadow candidate %s', async module => {
    fs.copyFileSync(path.resolve('test/fixtures/sqlite-local-analysis/orders.py'), path.join(workspace, 'analysis.py'));
    const shadow = path.join(workspace, module);
    fs.mkdirSync(path.dirname(shadow), { recursive: true });
    fs.writeFileSync(shadow, 'raise RuntimeError("must not execute")');
    pendingDecision = 'deny';
    const result = await bash.execute({ command: 'python analysis.py' }, context());
    expect(result.isError).toBe(true);
    expect(result.content).toContain('E_BASH_RISK_DENIED');
    expect(requests).toHaveLength(1);
    expect(requests[0].reasons).toContain('external_mutation');
    expect(requests[0].external_mutations?.every(f => !('resource' in f))).toBe(true);
    expect(fs.existsSync(path.join(workspace, 'analysis.json'))).toBe(false);
    expect(fs.existsSync(path.join(workspace, '__pycache__'))).toBe(false);
  });

  it('retains approval when the data-import scope exceeds the bounded inspection', async () => {
    fs.copyFileSync(path.resolve('test/fixtures/sqlite-local-analysis/orders.py'), path.join(workspace, 'analysis.py'));
    for (let i = 0; i < 1025; i++) fs.writeFileSync(path.join(workspace, `entry-${i}.txt`), 'unchanged');
    pendingDecision = 'deny';
    const result = await bash.execute({ command: 'python analysis.py' }, context());
    expect(result.isError).toBe(true);
    expect(result.content).toContain('E_BASH_RISK_DENIED');
    expect(requests).toHaveLength(1);
    expect(requests[0].reasons).toContain('external_mutation');
    expect(fs.existsSync(path.join(workspace, 'analysis.json'))).toBe(false);
    expect(fs.readFileSync(path.join(workspace, 'entry-0.txt'), 'utf8')).toBe('unchanged');
  });

  it('retains approval for a file-based PYTHONPATH importer without executing it', async () => {
    fs.copyFileSync(path.resolve('test/fixtures/sqlite-local-analysis/orders.py'), path.join(workspace, 'analysis.py'));
    const archive = path.join(workspace, 'modules.zip');
    fs.writeFileSync(archive, Buffer.alloc(22));
    pendingDecision = 'deny';
    const ctx = context();
    ctx.state.sandboxEnv = { ...sandboxEnv, PYTHONPATH: archive };
    const result = await bash.execute({ command: 'python analysis.py' }, ctx);
    expect(result.isError).toBe(true);
    expect(result.content).toContain('E_BASH_RISK_DENIED');
    expect(requests).toHaveLength(1);
    expect(requests[0].reasons).toContain('external_mutation');
    expect(fs.readFileSync(archive)).toEqual(Buffer.alloc(22));
    expect(fs.existsSync(path.join(workspace, 'analysis.json'))).toBe(false);
  });

  it.runIf(process.platform !== 'win32').each(['json.py', 'json.native.so', 'json.pyc'])
  ('retains approval before a combined command creates the import shadow %s', async module => {
    fs.copyFileSync(path.resolve('test/fixtures/sqlite-local-analysis/orders.py'), path.join(workspace, 'analysis.py'));
    pendingDecision = 'deny';
    const command = `cat > ${module} <<'MODULE'\nraise RuntimeError('must not execute')\nMODULE\npython analysis.py`;
    const result = await bash.execute({ command }, context());
    expect(result.isError).toBe(true);
    expect(result.content).toContain('E_BASH_RISK_DENIED');
    expect(requests).toHaveLength(1);
    expect(requests[0].reasons).toContain('external_mutation');
    expect(fs.existsSync(path.join(workspace, module))).toBe(false);
    expect(fs.existsSync(path.join(workspace, 'analysis.json'))).toBe(false);
  });

  it.each(['workspace_approval', 'all_files_auto'] as const)(
    'cleans a task-created build tree without a dialog and preserves a later user file in %s', async mode => {
      const permissions = await import('../../../../src/main/features/permissions');
      permissions.setLocalExecMode(mode);
      pendingDecision = 'deny';
      const remove = process.platform === 'win32'
        ? 'Remove-Item -LiteralPath task-build -Recurse -Force' : 'rm -rf task-build';
      // Only the host write tool can establish ownership of the file it creates.
      const output = path.join(workspace, 'task-build', 'output.txt');
      const created = await writeFile.execute({ path: output, content: 'generated' }, context());
      expect(created.isError, created.content).toBeFalsy();
      const foreign = path.join(workspace, 'task-build', 'user.txt');
      fs.writeFileSync(foreign, 'keep user work');
      const denied = await bash.execute({ command: remove }, context());
      expect(denied.isError).toBe(true);
      expect(requests).toHaveLength(1);
      expect(fs.readFileSync(foreign, 'utf8')).toBe('keep user work');
      expect(fs.readFileSync(output, 'utf8')).toBe('generated');
      // The user removes their file, leaving only entries this runner created.
      fs.unlinkSync(foreign);
      const cleaned = await bash.execute({ command: remove }, context());
      expect(cleaned.isError, cleaned.content).toBeFalsy();
      expect(cleaned.observations?.execution).toMatchObject({ status: 'succeeded', exitCode: 0 });
      expect(requests).toHaveLength(1);
      expect(fs.existsSync(path.join(workspace, 'task-build'))).toBe(false);
      expect(fs.readFileSync(path.join(workspace, 'input-a.txt'), 'utf8')).toBe('alpha\n');
    },
  );
  it.runIf(process.platform !== 'win32').each(['workspace_approval', 'all_files_approval'] as const)(
    'runs verification and empty-directory cleanup together in %s', async (mode) => {
      const permissions = await import('../../../../src/main/features/permissions');
      permissions.setLocalExecMode(mode);
      pendingDecision = 'deny';
      // A02 shape: temporary setup, verification from a subdirectory, cleanup.
      const result = await bash.execute({ command: 'set -e\nmkdir -p backend/app/frontend\ncd backend\ntest -d app/frontend\ncd ..\nrmdir backend/app/frontend\nprintf verified' }, context());
      expect(result.isError, result.content).toBeFalsy();
      expect(result.observations?.execution).toMatchObject({ status: 'succeeded', exitCode: 0 });
      expect(result.content).toContain('verified');
      expect(requests).toHaveLength(0);
      expect(fs.existsSync(path.join(workspace, 'backend/app/frontend'))).toBe(false);
      expect(fs.statSync(path.join(workspace, 'backend/app')).isDirectory()).toBe(true);
    },
  );

  // Current command-start paths: one-shot bash, managed bash continued through
  // process_session, and the live-input interactive_cli session.
  it.runIf(process.platform !== 'win32').each([
    ['bash', 'workspace_approval'], ['bash', 'all_files_approval'],
    ['managed bash', 'workspace_approval'], ['managed bash', 'all_files_approval'],
    ['interactive_cli', 'workspace_approval'], ['interactive_cli', 'all_files_approval'],
  ] as const)('cleans ordinary entries with redirection through %s in %s', async (name, mode) => {
    const permissions = await import('../../../../src/main/features/permissions');
    permissions.setLocalExecMode(mode);
    const { createLocalTools } = await import('../../../../src/main/model/core-agent/local-tools');
    const tools = createLocalTools({ userId: UID, cid: 'permission-journey', agentId: 'model-eval' });
    const toolNamed = (toolName: string) => tools.find(candidate => candidate.name === toolName)!;
    pendingDecision = 'deny';
    for (const command of [
      'rmdir empty 2>/dev/null || true; printf verified',
      'rmdir empty 2>cleanup.log; cat < input-a.txt > report.txt',
      'cat < /dev/null > report.txt; rmdir empty; printf verified >> report.txt',
      'rm disposable.txt 2>&1; rmdir empty < input-a.txt; printf verified',
    ]) {
      fs.mkdirSync(path.join(workspace, 'empty'));
      fs.writeFileSync(path.join(workspace, 'disposable.txt'), 'temporary');
      if (name === 'interactive_cli') {
        // Interactive sessions report the terminal state in their payload and
        // carry no execution observation.
        const interactive = toolNamed('interactive_cli');
        const started = await interactive.execute({ action: 'start', command }, context());
        expect(started.isError, started.content).toBeFalsy();
        let payload = JSON.parse(started.content);
        try {
          await vi.waitFor(async () => {
            if (payload.status === 'running') {
              payload = JSON.parse((await interactive.execute({ action: 'read', session_id: payload.session_id }, context())).content);
            }
            expect(payload.status).toBe('exited');
          }, { timeout: 5_000, interval: 50 });
          expect(payload.exit_code).toBe(0);
        } finally {
          await interactive.execute({ action: 'close', session_id: payload.session_id }, context());
        }
      } else if (name === 'managed bash') {
        // A zero initial wait returns the running session; the terminal
        // execution observation arrives through process_session continuation.
        const started = await toolNamed('bash').execute({ command, yield_time_ms: 0 }, managedContext());
        expect(started.isError, started.content).toBeFalsy();
        let result = started;
        let payload = JSON.parse(result.content);
        expect(payload.status).toBe('running');
        const continuation = toolNamed('process_session');
        const sessionId = payload.session_id;
        try {
          await vi.waitFor(async () => {
            if (payload.status === 'running') {
              result = await continuation.execute({ action: 'read', session_id: sessionId, cursor: payload.next_cursor, yield_time_ms: 0 }, managedContext());
              payload = JSON.parse(result.content);
            }
            expect(payload.status).toBe('exited');
          }, { timeout: 5_000, interval: 50 });
        } finally {
          if (payload.status === 'running') await continuation.execute({ action: 'stop', session_id: sessionId }, managedContext());
        }
        expect(result.observations?.execution).toMatchObject({ status: 'succeeded', exitCode: 0 });
      } else {
        const result = await toolNamed('bash').execute({ command }, context());
        expect(result.isError, result.content).toBeFalsy();
        expect(result.observations?.execution).toMatchObject({ status: 'succeeded', exitCode: 0 });
      }
      expect(requests).toHaveLength(0);
      expect(fs.existsSync(path.join(workspace, 'empty'))).toBe(false);
      expect(fs.readFileSync(path.join(workspace, 'input-a.txt'), 'utf8')).toBe('alpha\n');
      if (command.includes('cleanup.log')) {
        expect(fs.readFileSync(path.join(workspace, 'cleanup.log'), 'utf8')).toBe('');
        expect(fs.readFileSync(path.join(workspace, 'report.txt'), 'utf8')).toBe('alpha\n');
      }
      if (command.startsWith('cat')) expect(fs.readFileSync(path.join(workspace, 'report.txt'), 'utf8')).toBe('verified');
      if (command.startsWith('rm ')) expect(fs.existsSync(path.join(workspace, 'disposable.txt'))).toBe(false);
    }
  });

  it.runIf(process.platform !== 'win32').each(['bash', 'managed bash'] as const)(
    'checks redirection independently before any cleanup through %s', async name => {
      expectedMainWarnings.push('bash filesystem mutation scope reject', 'bash filesystem read scope reject');
      const ctx = name === 'managed bash' ? managedContext() : context();
      const outside = path.join(root, 'outside.txt');
      fs.writeFileSync(outside, 'outside stays intact');
      fs.mkdirSync(path.join(workspace, 'empty'));
      fs.symlinkSync(outside, path.join(workspace, 'outside-link'));
      pendingDecision = 'deny';
      for (const [command, error] of [
        [`rmdir empty > '${outside}'`, 'E_BASH_PATH_OUT_OF_SCOPE'],
        [`rmdir empty; cat < '${outside}'`, 'E_BASH_READ_PATH_OUT_OF_SCOPE'],
        ['printf overwritten > outside-link; rmdir empty', 'E_BASH_PATH_OUT_OF_SCOPE'],
        ['rmdir empty > /dev/null-backup', 'E_BASH_PATH_OUT_OF_SCOPE'],
        ['rmdir empty > "$UNKNOWN_REDIRECT"', 'E_BASH_RISK_DENIED'],
        ['rm -r empty 2>/dev/null', 'E_BASH_RISK_DENIED'],
      ]) {
        const result = await bash.execute({ command }, ctx);
        expect(result.isError, command).toBe(true);
        expect(result.content).toContain(error);
        expect(fs.statSync(path.join(workspace, 'empty')).isDirectory()).toBe(true);
        expect(fs.readFileSync(outside, 'utf8')).toBe('outside stays intact');
      }
      expect(requests).toHaveLength(2);
      expect(requests[0]).toMatchObject({ unresolved_paths: true, can_allow_run: false });
      expect(requests[1].reasons).toContain('destructive');
    },
  );

  // interactive_cli deliberately skips the read/write path-scope guard for login
  // flows (policy: only a removal target gates interactive_cli.start), so the
  // redirection rows above do not apply. Removal targets stay behind the gate.
  it.runIf(process.platform !== 'win32')('gates removal targets before any cleanup through interactive_cli', async () => {
    // A refused start also leaves the content-free start_rejected diagnostic (warn level).
    expectedMainWarnings.push('bash filesystem mutation scope reject', 'interactive_cli_start risk denied',
      'interactive CLI diagnostic');
    const { createLocalTools } = await import('../../../../src/main/model/core-agent/local-tools');
    const interactive = createLocalTools({ userId: UID, cid: 'permission-journey', agentId: 'model-eval' })
      .find(candidate => candidate.name === 'interactive_cli')!;
    const outsideDir = path.join(root, 'outside-empty');
    fs.mkdirSync(outsideDir);
    fs.mkdirSync(path.join(workspace, 'empty'));
    pendingDecision = 'deny';
    for (const [command, error] of [
      [`rmdir '${outsideDir}' 2>/dev/null`, 'E_BASH_PATH_OUT_OF_SCOPE'],
      ['rmdir "$UNKNOWN_CLEANUP_DIR" 2>/dev/null; rmdir empty', 'E_BASH_RISK_DENIED'],
      ['rm -r empty 2>/dev/null', 'E_BASH_RISK_DENIED'],
    ]) {
      const result = await interactive.execute({ action: 'start', command }, context());
      expect(result.isError, command).toBe(true);
      expect(result.content).toContain(error);
      expect(fs.statSync(outsideDir).isDirectory()).toBe(true);
      expect(fs.statSync(path.join(workspace, 'empty')).isDirectory()).toBe(true);
    }
    expect(requests).toHaveLength(2);
    expect(requests[0]).toMatchObject({ unresolved_paths: true, can_allow_run: false });
    expect(requests[1].reasons).toContain('destructive');
  });

  it('never exempts raw-device writes just because ordinary cleanup is also present', async () => {
    const { bashDestructiveRiskIsOnlyProducedFileDeletion } = await import('../../../../src/main/model/core-agent/local-tools');
    // No device is opened. This guards the exemption even in all-files mode,
    // independently of the filesystem scope gate that may reject it earlier.
    for (const command of ['rmdir empty > /dev/disk99', 'printf data > /dev/sda; rmdir empty']) {
      expect(bashDestructiveRiskIsOnlyProducedFileDeletion(command, workspace, {}, () => true, 'darwin')).toBe(false);
    }
  });

  it.runIf(process.platform !== 'win32')('lets the OS reject nonempty cleanup without losing contents', async () => {
    const dir = path.join(workspace, 'nonempty');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'keep.txt'), 'keep');
    pendingDecision = 'deny';
    const result = await bash.execute({ command: 'rmdir nonempty' }, context());
    expect(requests).toHaveLength(0);
    expect(result.isError).toBe(true);
    expect(result.observations?.execution?.status).toBe('failed');
    expect(result.observations?.execution?.exitCode).toBeGreaterThan(0);
    expect(result.content).toMatch(/not empty/i);
    expect(fs.readFileSync(path.join(dir, 'keep.txt'), 'utf8')).toBe('keep');
  });

  it.runIf(process.platform !== 'win32')('keeps parent, recursive and unresolved cleanup behind existing gates', async () => {
    fs.mkdirSync(path.join(workspace, 'parent/empty'), { recursive: true });
    pendingDecision = 'deny';
    for (const command of ['rmdir -p parent/empty', 'rm -r parent', 'rmdir "$UNKNOWN_CLEANUP_DIR"']) {
      const result = await bash.execute({ command }, context());
      expect(result.isError, command).toBe(true);
      expect(result.content).toContain('E_BASH_RISK_DENIED');
      expect(fs.statSync(path.join(workspace, 'parent/empty')).isDirectory()).toBe(true);
    }
    expect(requests).toHaveLength(3);
  });

  it.runIf(process.platform !== 'win32')('removes explicitly named empty directories without treating names as options', async () => {
    pendingDecision = 'deny';
    fs.mkdirSync(path.join(workspace, '-p'));
    fs.mkdirSync(path.join(workspace, '目录 with spaces'));
    fs.mkdirSync(path.join(workspace, 'parent/keep'), { recursive: true });
    const result = await bash.execute({ command: "rmdir -- '-p' '目录 with spaces'" }, context());
    expect(result.observations?.execution).toMatchObject({ status: 'succeeded', exitCode: 0 });
    expect(result.observations?.execution?.stderr.bytes).toBe(0);
    expect(requests).toHaveLength(0);
    expect(fs.existsSync(path.join(workspace, '-p'))).toBe(false);
    expect(fs.existsSync(path.join(workspace, '目录 with spaces'))).toBe(false);
    expect(fs.statSync(path.join(workspace, 'parent/keep')).isDirectory()).toBe(true);
  });

  it.runIf(process.platform !== 'win32')('waits for outside-directory approval, preserves cancellation, and executes a fresh approved retry once', async () => {
    expectedMainWarnings.push('bash out-of-workspace removal denied');
    const permissions = await import('../../../../src/main/features/permissions');
    permissions.setLocalExecMode('all_files_approval');
    const outside = path.join(root, 'outside-empty');
    const marker = path.join(workspace, 'cleanup-count.txt');
    fs.mkdirSync(outside);
    bp._setBroadcastForTest((channel, payload) => {
      if (channel === 'bash:permission') requests.push(payload as typeof requests[number]);
      return true;
    });
    const command = `rmdir '${outside}' && printf once >> cleanup-count.txt`;
    const cancelled = bash.execute({ command }, context());
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    expect(fs.statSync(outside).isDirectory()).toBe(true);
    expect(fs.existsSync(marker)).toBe(false);
    bp.cancelForCid('permission-journey');
    expect((await cancelled).content).toContain('E_BASH_RISK_DENIED');
    expect(fs.statSync(outside).isDirectory()).toBe(true);
    expect(fs.existsSync(marker)).toBe(false);
    const approved = bash.execute({ command }, context());
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    bp.respond(requests[0].request_id, 'allow_once');
    expect(fs.statSync(outside).isDirectory()).toBe(true);
    expect(fs.existsSync(marker)).toBe(false);
    bp.respond(requests[1].request_id, 'allow_once');
    const result = await approved;
    expect(result.observations?.execution).toMatchObject({ status: 'succeeded', exitCode: 0 });
    expect(fs.existsSync(outside)).toBe(false);
    expect(fs.readFileSync(marker, 'utf8')).toBe('once');
    expect(requests).toHaveLength(2);
  });

  it.runIf(process.platform !== 'win32')('does not use an uncertain directory or stale PWD to authorize cleanup', async () => {
    expectedMainWarnings.push('bash filesystem mutation scope reject');
    const outside = path.join(root, 'outside-empty');
    fs.mkdirSync(outside);
    fs.mkdirSync(path.join(workspace, 'local/empty'), { recursive: true });
    fs.mkdirSync(path.join(workspace, 'empty'));
    fs.symlinkSync(root, path.join(workspace, 'external-link'));
    pendingDecision = 'deny';
    for (const command of [
      `cd "$UNKNOWN_DIRECTORY"; rmdir '${outside}'`,
      'set -e; cd local; rmdir "$PWD/empty"',
      'rmdir external-link/outside-empty',
    ]) {
      const result = await bash.execute({ command }, context());
      expect(result.isError, command).toBe(true);
      expect(result.content).toMatch(/E_BASH_(PATH_OUT_OF_SCOPE|RISK_DENIED)/);
      expect(fs.statSync(outside).isDirectory()).toBe(true);
      expect(fs.statSync(path.join(workspace, 'empty')).isDirectory()).toBe(true);
      expect(fs.statSync(path.join(workspace, 'local/empty')).isDirectory()).toBe(true);
    }
    // Only the unresolved PWD needs an approval; the known outside paths must
    // remain scope denials that approval cannot override.
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ unresolved_paths: true, can_allow_run: false });
  });

  it.runIf(process.platform !== 'win32').each([
    "grep -F 'cd' input-a.txt", 'grep -F "cd" input-a.txt', "printf '%s' cd",
  ])('keeps the real working directory after the data-only command %s', async prefix => {
    fs.writeFileSync(path.join(workspace, 'input-a.txt'), 'cd\n');
    pendingDecision = 'deny';
    const result = await bash.execute({ command: `${prefix}; printf done > report.txt` }, context());
    expect(requests).toHaveLength(0);
    expect(result.observations?.execution).toMatchObject({ status: 'succeeded', exitCode: 0 });
    expect(fs.readFileSync(path.join(workspace, 'report.txt'), 'utf8')).toBe('done');
  });

  it.runIf(process.platform !== 'win32')('still asks if a command list really can change the working directory', async () => {
    pendingDecision = 'deny';
    const result = await bash.execute({
      command: `if cd "$UNKNOWN_DIRECTORY"; then :; fi; printf '%s' cd; printf changed > report.txt`,
    }, context());
    expect(result.content).toContain('E_BASH_RISK_DENIED');
    // The redirect cannot be placed once the directory may have changed. Since
    // 2026-12-05 the `cd` target inside the condition is checked as it is on
    // its own, so the same prompt also names that unknown target.
    expect(requests[0].key_facts).toEqual(expect.arrayContaining([
      expect.objectContaining({ operation: 'redirection', unresolved: true }),
      expect.objectContaining({ operation: 'cd', unresolved: true }),
    ]));
    expect(requests[0].path_diagnostics).toEqual({ operation: 'mixed', cause: 'mixed', count: 2 });
    expect(fs.existsSync(path.join(workspace, 'report.txt'))).toBe(false);
  });

  it.runIf(process.platform !== 'win32')('checks removal relative to the changed directory and retains a failed-cd alternative', async () => {
    expectedMainWarnings.push('bash out-of-workspace removal denied');
    const permissions = await import('../../../../src/main/features/permissions');
    permissions.setLocalExecMode('all_files_approval');
    const outside = path.join(root, 'outside');
    fs.mkdirSync(path.join(outside, 'empty'), { recursive: true });
    fs.mkdirSync(path.join(workspace, 'empty'));
    pendingDecision = 'deny';
    for (const command of [
      `cd '${outside}' && rmdir empty`,
      `cd '${path.join(workspace, 'missing')}' ; rmdir empty`,
      `set -e; cd '${path.join(workspace, 'missing')}' && printf skipped; rmdir empty`,
      `set -e; set +e -u; cd '${path.join(workspace, 'missing')}'; rmdir empty`,
    ]) {
      // The second cd fails; its caller is outside, so cleanup must not be
      // authorized merely because the requested directory was inside.
      const ctx = command.includes('missing') ? { ...context(), workingDir: outside } : context();
      const result = await bash.execute({ command }, ctx);
      expect(result.content).toContain('E_BASH_RISK_DENIED');
      expect(fs.statSync(path.join(outside, 'empty')).isDirectory()).toBe(true);
      expect(fs.statSync(path.join(workspace, 'empty')).isDirectory()).toBe(true);
    }
    expect(requests).toHaveLength(4);
  });

  it('keeps Windows move removal distinct from an earlier write to the same path', async () => {
    expectedMainWarnings.push('bash out-of-workspace removal denied');
    const permissions = await import('../../../../src/main/features/permissions');
    permissions.setLocalExecMode('all_files_approval');
    const outside = path.join(root, 'outside.txt');
    fs.writeFileSync(outside, 'keep');
    const { createLocalTools } = await import('../../../../src/main/model/core-agent/local-tools');
    const tool = createLocalTools({ userId: UID, hostPlatform: 'win32' }).find(t => t.name === 'bash')!;
    pendingDecision = 'deny';
    const result = await tool.execute({ command: `Set-Content -LiteralPath '${outside}' -Value changed; mi -LiteralPath '${outside}' -Destination moved` }, context());
    expect(result.content).toContain('E_BASH_RISK_DENIED');
    expect(requests).toHaveLength(1);
    expect(fs.readFileSync(outside, 'utf8')).toBe('keep');
    expect(fs.existsSync(path.join(workspace, 'moved'))).toBe(false);
  });

  it.runIf(process.platform !== 'win32')('checks move destinations and traversal before touching local sources', async () => {
    expectedMainWarnings.push('bash filesystem mutation scope reject');
    const shared = path.join(root, 'shared');
    fs.mkdirSync(shared);
    fs.writeFileSync(path.join(shared, 'keep.txt'), 'keep');
    fs.symlinkSync(shared, path.join(workspace, 'link'));
    pendingDecision = 'deny';
    for (const command of ['mv input-a.txt link/', 'mv link/keep.txt moved', 'mv link/ moved']) {
      const result = await bash.execute({ command }, context());
      expect(result.content).toContain('E_BASH_PATH_OUT_OF_SCOPE');
      expect(fs.readFileSync(path.join(shared, 'keep.txt'), 'utf8')).toBe('keep');
      expect(fs.readFileSync(path.join(workspace, 'input-a.txt'), 'utf8')).toBe('alpha\n');
      expect(fs.lstatSync(path.join(workspace, 'link')).isSymbolicLink()).toBe(true);
    }
  });

  it.runIf(process.platform !== 'win32')('moves local links as entries while preserving outside targets', async () => {
    const shared = path.join(root, 'shared');
    fs.mkdirSync(shared);
    fs.writeFileSync(path.join(shared, 'keep.txt'), 'unchanged');
    pendingDecision = 'deny';
    for (const [name, target] of [['dir', shared], ['file', path.join(shared, 'keep.txt')], ['broken', path.join(shared, 'missing')]]) {
      fs.symlinkSync(target, path.join(workspace, name));
      const result = await bash.execute({ command: `mv ${name} moved-${name}` }, context());
      expect(result.isError, result.content).toBeFalsy();
      expect(fs.readlinkSync(path.join(workspace, `moved-${name}`))).toBe(target);
      expect(() => fs.lstatSync(path.join(workspace, name))).toThrow();
    }
    expect(requests).toHaveLength(0);
    expect(fs.readFileSync(path.join(shared, 'keep.txt'), 'utf8')).toBe('unchanged');
  });

  it.runIf(process.platform !== 'win32')('requires approval to move an outside link even when its target is inside', async () => {
    expectedMainWarnings.push('bash out-of-workspace removal denied');
    const permissions = await import('../../../../src/main/features/permissions');
    permissions.setLocalExecMode('all_files_approval');
    const outside = path.join(root, 'outside-link');
    fs.symlinkSync(path.join(workspace, 'input-a.txt'), outside);
    pendingDecision = 'deny';
    const result = await bash.execute({ command: `mv '${outside}' moved` }, context());
    expect(result.content).toContain('E_BASH_RISK_DENIED');
    expect(requests).toHaveLength(1);
    expect(fs.lstatSync(outside).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(path.join(workspace, 'moved'))).toBe(false);
    expect(fs.readFileSync(path.join(workspace, 'input-a.txt'), 'utf8')).toBe('alpha\n');
  });

  it.runIf(process.platform !== 'win32')('does not let an earlier write hide later outside removal in a compound command', async () => {
    expectedMainWarnings.push('bash out-of-workspace removal denied');
    const permissions = await import('../../../../src/main/features/permissions');
    permissions.setLocalExecMode('all_files_approval');
    const outside = path.join(root, 'outside.txt');
    fs.writeFileSync(outside, 'keep');
    pendingDecision = 'deny';
    const result = await bash.execute({ command: `touch '${outside}'; mv '${outside}' moved` }, context());
    expect(result.content).toContain('E_BASH_RISK_DENIED');
    expect(requests).toHaveLength(1);
    expect(fs.readFileSync(outside, 'utf8')).toBe('keep');
    expect(fs.existsSync(path.join(workspace, 'moved'))).toBe(false);
  });

  it.each(['ri', 'rd', 'rmdir', 'del', 'erase', 'rm'])(
    'applies workspace scope to the Windows deletion alias %s before execution', async (alias) => {
      expectedMainWarnings.push('bash filesystem mutation scope reject');
      const outside = path.join(root, 'outside-dir');
      fs.mkdirSync(outside);
      const { createLocalTools } = await import('../../../../src/main/model/core-agent/local-tools');
      const tool = createLocalTools({ userId: UID, hostPlatform: 'win32' }).find(t => t.name === 'bash')!;
      pendingDecision = 'deny';
      const result = await tool.execute({ command: `${alias} -LiteralPath '${outside}' -Force` }, context());
      expect(result.content).toContain('E_BASH_PATH_OUT_OF_SCOPE');
      expect(requests).toHaveLength(0);
      expect(fs.statSync(outside).isDirectory()).toBe(true);
    },
  );

  it.each(['mi', 'move', 'mv'])(
    'checks both sides of the Windows move alias %s', async (alias) => {
      expectedMainWarnings.push('bash filesystem mutation scope reject');
      const outside = path.join(root, 'outside.txt');
      fs.writeFileSync(outside, 'keep');
      const { createLocalTools } = await import('../../../../src/main/model/core-agent/local-tools');
      const tool = createLocalTools({ userId: UID, hostPlatform: 'win32' }).find(t => t.name === 'bash')!;
      for (const command of [
        `${alias} -LiteralPath '${outside}' -Destination moved`,
        `${alias} -LiteralPath input-a.txt -Destination '${outside}'`,
      ]) {
        const result = await tool.execute({ command }, context());
        expect(result.content).toContain('E_BASH_PATH_OUT_OF_SCOPE');
        expect(fs.readFileSync(outside, 'utf8')).toBe('keep');
        expect(fs.readFileSync(path.join(workspace, 'input-a.txt'), 'utf8')).toBe('alpha\n');
      }
      expect(requests).toHaveLength(0);
    },
  );

  it.each(['cpi', 'copy', 'cp'])(
    'checks the read scope of the Windows copy alias %s', async (alias) => {
      expectedMainWarnings.push('bash filesystem read scope reject');
      const outside = path.join(root, 'outside.txt');
      fs.writeFileSync(outside, 'keep');
      const { createLocalTools } = await import('../../../../src/main/model/core-agent/local-tools');
      const tool = createLocalTools({ userId: UID, hostPlatform: 'win32' }).find(t => t.name === 'bash')!;
      const result = await tool.execute({ command: `${alias} -LiteralPath '${outside}' -Destination copied` }, context());
      expect(result.content).toContain('E_BASH_READ_PATH_OUT_OF_SCOPE');
      expect(fs.existsSync(path.join(workspace, 'copied'))).toBe(false);
      expect(fs.readFileSync(outside, 'utf8')).toBe('keep');
    },
  );

  it.runIf(process.platform !== 'win32').each(['workspace_approval', 'all_files_approval'] as const)(
    'removes only local links in %s while preserving their shared targets', async (mode) => {
      const permissions = await import('../../../../src/main/features/permissions');
      permissions.setLocalExecMode(mode);
      const shared = path.join(root, 'shared');
      fs.mkdirSync(shared);
      fs.writeFileSync(path.join(shared, 'keep.txt'), 'unchanged');
      pendingDecision = 'deny';
      for (const [name, target, command] of [
        ['node_modules', shared, 'rm node_modules\ngit status --short --branch'],
        ['file-link', path.join(shared, 'keep.txt'), 'unlink file-link'],
        ['broken-link', path.join(shared, 'missing'), 'rm -f broken-link'],
      ]) {
        fs.symlinkSync(target, path.join(workspace, name));
        // Preserve the historical compound command without depending on Git
        // discovery of the temporary workspace's parent directories.
        const actual = command.replace('git status --short --branch', 'printf done');
        const result = await bash.execute({ command: actual }, context());
        expect(result.isError, result.content).toBeFalsy();
        expect(result.observations?.execution?.stderr.bytes).toBe(0);
        expect(requests).toHaveLength(0);
        expect(() => fs.lstatSync(path.join(workspace, name))).toThrow();
        expect(fs.readFileSync(path.join(shared, 'keep.txt'), 'utf8')).toBe('unchanged');
      }
    },
  );

  it.runIf(process.platform !== 'win32')('keeps removal of outside links subject to approval, including dangling links', async () => {
    expectedMainWarnings.push('bash out-of-workspace removal denied');
    const permissions = await import('../../../../src/main/features/permissions');
    permissions.setLocalExecMode('all_files_approval');
    pendingDecision = 'deny';
    for (const target of ['input-a.txt', 'missing.txt']) {
      const link = path.join(root, `outside-${target}`);
      fs.symlinkSync(path.join(workspace, target), link);
      const result = await bash.execute({ command: `rm '${link}'` }, context());
      expect(result.isError).toBe(true);
      expect(result.content).toContain('E_BASH_RISK_DENIED');
      expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    }
    expect(requests).toHaveLength(2);
    expect(fs.readFileSync(path.join(workspace, 'input-a.txt'), 'utf8')).toBe('alpha\n');
  });

  it.runIf(process.platform !== 'win32')('keeps traversal, content writes and recursive removal guarded around a local link', async () => {
    expectedMainWarnings.push('bash filesystem mutation scope reject');
    const shared = path.join(root, 'shared');
    fs.mkdirSync(shared);
    fs.writeFileSync(path.join(shared, 'keep.txt'), 'unchanged');
    const link = path.join(workspace, 'node_modules');
    fs.symlinkSync(shared, link);
    pendingDecision = 'deny';
    for (const command of [
      'rm node_modules/keep.txt',
      'rm node_modules/*',
      'rm -rf node_modules',
      'rm node_modules/',
      'rm node_modules/../shared/keep.txt',
      'rm node_modules; printf changed > node_modules',
    ]) {
      const result = await bash.execute({ command }, context());
      expect(result.isError, command).toBe(true);
      expect(result.content).toMatch(/E_BASH_(PATH_OUT_OF_SCOPE|RISK_DENIED)/);
      expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
      expect(fs.readFileSync(path.join(shared, 'keep.txt'), 'utf8')).toBe('unchanged');
    }
  });

  it.each(process.platform === 'win32' ? ['file'] : ['inline', 'heredoc', 'file'])(
    'writes a test through %s and executes its isolated in-memory SQLite verification without approval', async (entry) => {
      const generated = [
        'import sqlite3',
        'from pathlib import Path',
        'db = sqlite3.connect(":memory:")',
        'db.execute("CREATE TABLE dogs (id integer)")',
        'Path("executed.txt").write_text("once")',
      ].join('\n');
      // Keep the fixture's exact-byte assertion independent of Windows newline translation.
      const writer = `from pathlib import Path\ncode = '''${generated}'''\nPath('generated_test.py').write_text(code, newline='\\n')`;
      fs.writeFileSync(path.join(workspace, 'writer.py'), writer);
      const command = entry === 'file' ? 'python writer.py'
        : entry === 'heredoc' ? `python - <<'PY'\n${writer}\nPY`
          : `python -c '${writer.replace(/'/g, `'"'"'`)}'`;
      pendingDecision = 'deny';
      const written = await bash.execute({ command }, context());
      expect(written.isError, written.content).toBeFalsy();
      expect(written.observations?.execution?.stderr.bytes).toBe(0);
      expect(requests).toHaveLength(0);
      expect(fs.readFileSync(path.join(workspace, 'generated_test.py'), 'utf8')).toBe(generated);
      expect(fs.existsSync(path.join(workspace, 'executed.txt'))).toBe(false);

      const executed = await bash.execute({ command: 'python generated_test.py' }, context());
      expect(executed.isError, executed.content).toBeFalsy();
      expect(executed.observations?.execution?.stderr.bytes).toBe(0);
      expect(requests).toHaveLength(0);
      expect(fs.readFileSync(path.join(workspace, 'executed.txt'), 'utf8')).toBe('once');
    },
  );

  it.runIf(process.platform !== 'win32')('writes a quoted cat heredoc as source data without treating its SQLite calls as execution', async () => {
    const source = 'import sqlite3\nsqlite3.connect("/tmp/outside.db").execute("CREATE TABLE dogs (id integer)")';
    pendingDecision = 'deny';
    const result = await bash.execute({ command: `cat > generated_test.py <<'PY'\n${source}\nPY` }, context());
    expect(result.isError, result.content).toBeFalsy();
    expect(requests).toHaveLength(0);
    expect(fs.readFileSync(path.join(workspace, 'generated_test.py'), 'utf8')).toBe(`${source}\n`);

    const execution = await bash.execute({ command: 'python generated_test.py' }, context());
    expect(execution.content).toContain('E_BASH_RISK_DENIED');
    expect(requests).toHaveLength(1);
    expect(requests[0].reasons).toContain('external_mutation');
  });

  it.runIf(process.platform !== 'win32').each(['print', 'second-write', 'same-line', 'test-module'])(
    'keeps quoted source data inert before a subsequent %s command', async (next) => {
      const source = 'def remove(connection):\n    connection.execute("DELETE FROM records")';
      const first = `cat > source.py <<'PY'\n${source}\nPY`;
      const test = 'import unittest\nclass Smoke(unittest.TestCase):\n    def test_value(self):\n        self.assertEqual(2 + 2, 4)';
      const suffix = next === 'print' ? 'printf done'
        : next === 'second-write' ? `cat > second.txt <<'TXT'\n${source}\nTXT`
          : `cat > test_source.py <<'TEST'\n${test}\nTEST\npython -m unittest discover -v`;
      pendingDecision = 'deny';
      const command = next === 'same-line'
        ? `cat > source.py <<'PY'; printf done\n${source}\nPY`
        : `${first}\n${suffix}`;
      const result = await bash.execute({ command }, context());
      expect(result.isError, result.content).toBeFalsy();
      expect(requests).toHaveLength(0);
      expect(fs.readFileSync(path.join(workspace, 'source.py'), 'utf8')).toBe(`${source}\n`);
      if (next === 'second-write') expect(fs.readFileSync(path.join(workspace, 'second.txt'), 'utf8')).toBe(`${source}\n`);
      if (next === 'test-module') expect(result.content).toContain('Ran 1 test');
      else expect(result.observations?.execution?.stderr.bytes).toBe(0);
    },
  );

  it.runIf(process.platform !== 'win32')('keeps shell-looking entrypoints in quoted file contents inert', async () => {
    const source = 'connection.execute("DELETE FROM records")';
    fs.writeFileSync(path.join(workspace, 'remote.py'), source);
    pendingDecision = 'deny';
    const result = await bash.execute({
      command: `cat <<'TEXT' > "notes with spaces.txt"\npython remote.py\nTEXT\nprintf done`,
    }, context());
    expect(result.isError, result.content).toBeFalsy();
    expect(requests).toHaveLength(0);
    expect(fs.readFileSync(path.join(workspace, 'notes with spaces.txt'), 'utf8')).toBe('python remote.py\n');
  });

  it.runIf(process.platform !== 'win32')('checks newly written script bytes before executing a combined command', async () => {
    // A harmless old version must not hide the mutation in the pending write.
    fs.writeFileSync(path.join(workspace, 'generated_test.py'), 'print("old")');
    const source = 'connection.execute("DELETE FROM records")';
    pendingDecision = 'deny';
    const result = await bash.execute({
      command: `cat > generated_test.py <<'PY'\n${source}\nPY\npython generated_test.py`,
    }, context());
    expect(result.content).toContain('E_BASH_RISK_DENIED');
    expect(requests).toHaveLength(1);
    expect(requests[0].reasons).toContain('external_mutation');
    expect(fs.readFileSync(path.join(workspace, 'generated_test.py'), 'utf8')).toBe('print("old")');
  });

  it.runIf(process.platform !== 'win32').each([
    'python - < generated.txt',
    'python generated.txt',
    'cat generated.txt | python',
    'python "$PENDING_SCRIPT"',
    'python generated-alias.txt',
    'source generated.txt',
  ])('checks a pending source file consumed by %s', async (execution) => {
    sandboxEnv.PENDING_SCRIPT = 'generated.txt';
    if (execution.includes('generated-alias.txt')) {
      fs.writeFileSync(path.join(workspace, 'generated.txt'), 'print("old")');
      fs.symlinkSync('generated.txt', path.join(workspace, 'generated-alias.txt'));
    }
    pendingDecision = 'deny';
    const result = await bash.execute({
      command: `cat > generated.txt <<'PY'\nconnection.execute("DELETE FROM records")\nPY\n${execution}`,
    }, context());
    expect(result.content).toContain('E_BASH_RISK_DENIED');
    expect(requests).toHaveLength(1);
    expect(requests[0].reasons).toContain('external_mutation');
    if (execution.includes('generated-alias.txt')) {
      expect(fs.readFileSync(path.join(workspace, 'generated.txt'), 'utf8')).toBe('print("old")');
    } else expect(fs.existsSync(path.join(workspace, 'generated.txt'))).toBe(false);
  });

  it.runIf(process.platform !== 'win32')('does not grant local SQLite proof through a pending shadow module', async () => {
    pendingDecision = 'deny';
    const result = await bash.execute({ command: [
      "cat > sqlite3.py <<'MODULE'", 'raise RuntimeError("shadow")', 'MODULE',
      "cat > generated.py <<'SCRIPT'", 'import sqlite3', 'c = sqlite3.connect(":memory:")',
      'c.execute("CREATE TABLE records (id integer)")', 'SCRIPT', 'python generated.py',
    ].join('\n') }, context());
    expect(result.content).toContain('E_BASH_RISK_DENIED');
    expect(requests).toHaveLength(1);
    expect(requests[0].reasons).toContain('external_mutation');
    expect(fs.existsSync(path.join(workspace, 'generated.py'))).toBe(false);
    expect(fs.existsSync(path.join(workspace, 'sqlite3.py'))).toBe(false);
  });

  it.runIf(process.platform !== 'win32')('retains approval for a real external action after an inert file write', async () => {
    pendingDecision = 'deny';
    const result = await bash.execute({
      command: `cat > notes.txt <<'TEXT'\nplain text\nTEXT\ngit push origin main`,
    }, context());
    expect(result.content).toContain('E_BASH_RISK_DENIED');
    expect(requests).toHaveLength(1);
    expect(requests[0].reasons).toContain('external_mutation');
    expect(fs.existsSync(path.join(workspace, 'notes.txt'))).toBe(false);
  });

  it.runIf(process.platform !== 'win32').each([
    { name: 'interpreter receiver', command: (source: string) => `python - <<'PY'\n${source}\nPY` },
    { name: 'interpreter pipeline', command: (source: string) => `cat <<'PY' | python\n${source}\nPY` },
    { name: 'subsequent execution', command: (source: string) => `cat > generated_test.py <<'PY'\n${source}\nPY\npython generated_test.py` },
    { name: 'unquoted delimiter', command: (source: string) => `cat > generated_test.py <<PY\n${source}\nPY` },
  ])('still asks permission for heredoc source with $name', async ({ command }) => {
    const source = 'import sqlite3\nsqlite3.connect("/tmp/outside.db").execute("CREATE TABLE dogs (id integer)")';
    pendingDecision = 'deny';
    const result = await bash.execute({ command: command(source) }, context());
    expect(result.isError).toBe(true);
    expect(result.content).toContain('E_BASH_RISK_DENIED');
    expect(requests).toHaveLength(1);
    expect(requests[0].reasons).toContain('external_mutation');
    expect(fs.existsSync(path.join(workspace, 'generated_test.py'))).toBe(false);
  });

  it.runIf(process.platform !== 'win32')('keeps dynamic and outside cat heredoc targets under the path gate', async () => {
    expectedMainWarnings.push('bash filesystem mutation scope reject');
    pendingDecision = 'deny';
    const dynamic = await bash.execute({ command: "cat > \"$TARGET\" <<'PY'\nprint('data')\nPY" }, context());
    expect(dynamic.content).toContain('E_BASH_RISK_DENIED');
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ unresolved_paths: true, can_allow_run: false });
    expect(requests[0].path_diagnostics).toEqual({ operation: 'output_redirect', cause: 'expansion', count: 1 });

    const outside = path.join(root, 'outside.py');
    const scoped = await bash.execute({ command: `cat > ${outside} <<'PY'\nprint('data')\nPY` }, context());
    expect(scoped.content).toContain('E_BASH_PATH_OUT_OF_SCOPE');
    expect(requests).toHaveLength(1);
    expect(fs.existsSync(outside)).toBe(false);
  });

  it.runIf(process.platform !== 'win32')('reads a media manifest and writes its summary through composed workspace paths without approval', async () => {
    const production = path.join(workspace, 'video production', 'staging');
    fs.mkdirSync(production, { recursive: true });
    fs.writeFileSync(path.join(production, 'assets.json'), '{"title":"intro"}\n');
    pendingDecision = 'deny';
    const result = await bash.execute({ command: [
      "base='./video production'", 'work="${base}/staging"', 'manifest="${work}/assets.json"',
      'grep title "$manifest" > "$work/en-timing.json"',
    ].join('\n') }, context());
    expect(result.observations?.execution).toMatchObject({ status: 'succeeded', exitCode: 0 });
    expect(requests).toHaveLength(0);
    expect(fs.readFileSync(path.join(production, 'en-timing.json'), 'utf8')).toBe('{"title":"intro"}\n');
  });

  it.runIf(process.platform !== 'win32')('checks a composed path outside the workspace before a media manifest can be overwritten', async () => {
    expectedMainWarnings.push('bash filesystem mutation scope reject');
    const outside = path.join(root, 'assets.json');
    fs.writeFileSync(outside, 'keep\n');
    pendingDecision = 'allow_once';
    const result = await bash.execute({
      command: `base='${root}'; output="$base/assets.json"; printf changed > "$output"`,
    }, context());
    expect(result.content).toContain('E_BASH_PATH_OUT_OF_SCOPE');
    expect(requests).toHaveLength(0);
    expect(fs.readFileSync(outside, 'utf8')).toBe('keep\n');
  });

  // Requester-confirmed 2026-11-30 ("只放行变量拼路径"): Orkas-set values the
  // child shell receives compose paths, and the recognition continues past
  // shell options and ordinary commands that cannot rebind a variable.
  it.runIf(process.platform !== 'win32')('writes through a path composed from an Orkas-set value across later commands without approval', async () => {
    pendingDecision = 'deny';
    const result = await bash.execute({ command: [
      'set -eu',
      'PROJECT="$ORKAS_OUTPUT_DIR/video production"',
      'mkdir -p "$PROJECT/staging"',
      'grep alpha input-a.txt > "$PROJECT/staging/summary.txt"',
    ].join('\n') }, context());
    expect(result.observations?.execution).toMatchObject({ status: 'succeeded', exitCode: 0 });
    expect(requests).toHaveLength(0);
    expect(fs.readFileSync(path.join(workspace, 'video production', 'staging', 'summary.txt'), 'utf8')).toBe('alpha\n');
  });

  it.runIf(process.platform !== 'win32')('checks a path composed from HOME before anything is written outside the workspace', async () => {
    expectedMainWarnings.push('bash filesystem mutation scope reject');
    const home = path.join(root, 'home');
    fs.mkdirSync(home);
    vi.stubEnv('HOME', home);
    try {
      pendingDecision = 'allow_once';
      const result = await bash.execute({
        command: 'OUT="$HOME/composed.txt"; printf changed > "$OUT"',
      }, context());
      expect(result.content).toContain('E_BASH_PATH_OUT_OF_SCOPE');
      expect(requests).toHaveLength(0);
      expect(fs.existsSync(path.join(home, 'composed.txt'))).toBe(false);
    } finally { vi.unstubAllEnvs(); }
  });

  it.runIf(process.platform !== 'win32')('retains sensitive-path approval for a composed workspace path', async () => {
    expectedMainWarnings.push('bash filesystem mutation scope reject');
    const sensitive = path.join(workspace, '.env');
    fs.writeFileSync(sensitive, 'KEEP=1\n');
    pendingDecision = 'deny';
    const result = await bash.execute({
      command: 'base=.; output="$base/.env"; printf changed > "$output"',
    }, context());
    expect(result.content).toContain('E_SENSITIVE_PATH_DENIED');
    expect(requests).toHaveLength(1);
    expect(requests[0].reasons).toContain('sensitive_path');
    expect(fs.readFileSync(sensitive, 'utf8')).toBe('KEEP=1\n');
  });

  it.runIf(process.platform === 'darwin').each([
    {
      kind: 'directory', child: 'en-timing.json',
      command: ['work=$(mktemp -d) && cat > "$work/en-timing.json" <<\'TIMING\'', '{"duration_sec":40}', 'TIMING'].join('\n'),
    },
    { kind: 'file', command: 'work=$(mktemp); printf \'{"duration_sec":40}\\n\' > "$work"', child: '' },
  ])('writes timing JSON in a freshly allocated $kind without pausing the original shell command', async ({ command, child }) => {
    const { setLocalExecMode } = await import('../../../../src/main/features/permissions');
    setLocalExecMode('all_files_approval');
    pendingDecision = 'deny';
    const result = await bash.execute({ command: `${command}\nprintf "created=%s\\n" "$work"` },
      { ...context(), state: { sandboxEnv: { ...sandboxEnv, PATH: '/usr/bin:/bin' } } });
    const created = result.content.match(/^created=(.+)$/m)?.[1];
    const target = created && path.join(created, child);
    try {
      expect(requests).toHaveLength(0);
      expect(result.observations?.execution).toMatchObject({ status: 'succeeded', exitCode: 0 });
      expect(target).toBeTruthy();
      expect(fs.readFileSync(target!, 'utf8')).toBe('{"duration_sec":40}\n');
    } finally {
      if (created && path.isAbsolute(created) && /^tmp\.[A-Za-z0-9]+$/.test(path.basename(created))) {
        fs.rmSync(target!, { force: true });
        if (child) fs.rmdirSync(created);
      }
    }
  });

  it.runIf(process.platform === 'darwin').each(['workspace_approval', 'all_files_approval'] as const)(
    'writes a fresh workspace template without replacing an existing draft in %s', async mode => {
      const { setLocalExecMode } = await import('../../../../src/main/features/permissions');
      setLocalExecMode(mode);
      const staging = path.join(workspace, 'staging');
      fs.mkdirSync(staging);
      fs.writeFileSync(path.join(staging, 'timing.draft'), 'existing');
      pendingDecision = 'deny';
      const result = await bash.execute({ command: [
        'prefix=staging', 'work=$(mktemp "$prefix/timing.XXXXXX")', 'printf new > "$work"',
      ].join('; ') }, { ...context(), state: { sandboxEnv: { ...sandboxEnv, PATH: '/usr/bin:/bin' } } });
      expect(requests).toHaveLength(0);
      expect(result.observations?.execution).toMatchObject({ status: 'succeeded', exitCode: 0 });
      expect(fs.readFileSync(path.join(staging, 'timing.draft'), 'utf8')).toBe('existing');
      const files = fs.readdirSync(staging).filter(name => name !== 'timing.draft');
      expect(files).toHaveLength(1);
      expect(fs.readFileSync(path.join(staging, files[0]), 'utf8')).toBe('new');
    },
  );

  it.runIf(process.platform === 'darwin').each([
    ['failure can escape to the filesystem root', 'work=$(mktemp -d); printf new > "$work/timing.json"'],
    ['a parent path escapes the fresh directory', 'work=$(mktemp -d) && printf new > "$work/../timing.json"'],
    ['the allocation is only a dry run', 'work=$(mktemp -u) && printf new > "$work"'],
    ['the generated name hits a sensitive path rule', 'work=$(mktemp -d) && printf new > "$work/private.pem"'],
    ['the path is rebound before use', 'work=$(mktemp -d) && work="$UNKNOWN" && printf new > "$work/timing.json"'],
    ['the allocation is followed by an independent external write', 'work=$(mktemp -d) && printf new > "$work/timing.json"; git push origin main'],
    ['an unrelated write still has an unknown target', 'work=$(mktemp -d) && printf new > "$work/timing.json"; printf new > "$UNKNOWN"'],
  ])('keeps approval when %s', async (scenario, command) => {
    const { setLocalExecMode } = await import('../../../../src/main/features/permissions');
    setLocalExecMode('all_files_approval');
    pendingDecision = 'deny';
    const result = await bash.execute({ command }, {
      ...context(), state: { sandboxEnv: { ...sandboxEnv, PATH: '/usr/bin:/bin' } },
    });
    expect(result.content).toContain('E_BASH_RISK_DENIED');
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ unresolved_paths: true, can_allow_run: false });
    if (scenario.includes('external')) expect(requests[0].reasons).toContain('external_mutation');
    expect(fs.readdirSync(workspace).sort()).toEqual(['input-a.txt', 'input-b.txt']);
  });

  it.runIf(process.platform === 'darwin').each(['mktemp directly', 'mktemp through a link and parent traversal', 'cat'])('retains approval when PATH shadows %s', async (kind) => {
    const { setLocalExecMode } = await import('../../../../src/main/features/permissions');
    setLocalExecMode('all_files_approval');
    const bin = path.join(root, 'test-bin');
    fs.mkdirSync(bin);
    const original = path.join(workspace, 'original');
    fs.writeFileSync(original, 'keep');
    const executable = kind === 'cat' ? 'cat' : 'mktemp';
    fs.writeFileSync(path.join(bin, executable), `#!/bin/sh\nprintf '%s\\n' '${original}'\n`, { mode: 0o700 });
    let pathEntry = bin;
    if (kind.includes('traversal')) {
      fs.mkdirSync(path.join(root, 'nested'));
      fs.mkdirSync(path.join(workspace, 'path-root'));
      const link = path.join(workspace, 'path-root', 'link');
      fs.symlinkSync(path.join(root, 'nested'), link);
      pathEntry = `${link}/../test-bin`;
    }
    pendingDecision = 'deny';
    const command = kind === 'cat' ? 'work=$(mktemp -d) && cat > "$work/timing.json" <<\'END\'\nnew\nEND'
      : 'work=$(mktemp); printf new > "$work"';
    const result = await bash.execute({ command }, {
      ...context(), state: { sandboxEnv: { ...sandboxEnv, ORKAS_PATH_PREPEND: pathEntry, PATH: '/usr/bin:/bin' } },
    });
    expect(result.content).toContain('E_BASH_RISK_DENIED');
    expect(requests[0]).toMatchObject({ unresolved_paths: true, can_allow_run: false });
    expect(fs.readFileSync(original, 'utf8')).toBe('keep');
  });

  it.runIf(process.platform === 'darwin').each(['workspace scope', 'custom path policy'])('retains approval under %s', async (boundary) => {
    if (boundary === 'custom path policy') {
      const { setLocalExecMode } = await import('../../../../src/main/features/permissions');
      const { clientConfig } = await import('../../../../src/main/features/client_config');
      setLocalExecMode('all_files_approval');
      clientConfig.applyServerPayload({ immediate: { 'local_access.sensitive_policy': {
        sensitive_write_path_patterns: ['/tmp\\.[A-Za-z0-9]+/'],
      } }, restart: {}, config_hash: 'sha256:temporary-policy' }, 'temporary-policy');
    }
    pendingDecision = 'deny';
    const result = await bash.execute({ command: 'work=$(mktemp -d) && printf new > "$work/timing.json"' }, {
      ...context(), state: { sandboxEnv: { ...sandboxEnv, PATH: '/usr/bin:/bin' } },
    });
    expect(result.content).toContain('E_BASH_RISK_DENIED');
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ unresolved_paths: true, can_allow_run: false });
  });

  it.runIf(process.platform !== 'win32').each([
    ['temporary path chosen at runtime', 'base=$(mktemp -d); output="$base/assets.json"; printf changed > "$output"'],
    ['assignment skipped by a branch', 'base=.; false && output="$base/assets.json"; printf changed > "$output"'],
    ['unquoted variable with spaces', "base='./video production'; output=\"$base/assets.json\"; printf changed > $output"],
    ['case-mismatched variable', 'base=.; output="$base/assets.json"; printf changed > "$Output"'],
    ['loop that can change the target', 'base=.; output="$base/assets.json"; while cat > "$output"; do output=other.json; done'],
    ['expansion that can change the target', 'base=.; output="$base/assets.json"; printf %s "$((output=1))" > "$output"'],
    // 2026-11-30: values the child shell does not receive, and builtins that can rebind.
    ['value the shell does not receive', 'output="$TMPDIR/assets.json"; printf changed > "$output"'],
    ['working-directory variable', 'output="$PWD/assets.json"; printf changed > "$output"'],
    ['read that can rebind the target', 'output="$ORKAS_OUTPUT_DIR/assets.json"; read output < input-a.txt; printf changed > "$output"'],
    ['eval that can rebind the target', "output=\"$ORKAS_OUTPUT_DIR/assets.json\"; eval 'output=other.json'; printf changed > \"$output\""],
    ['case-mismatched environment value', 'output="$orkas_output_dir/assets.json"; printf changed > "$output"'],
    // 2026-11-30: a POSIX shell matches names exactly, receives only the
    // sandbox environment, and expands no PowerShell or cmd variable syntax.
    ['case-mismatched literal variable', 'output=./assets.json; printf changed > "$Output"'],
    ['host value the shell does not receive', 'printf changed > "$TMPDIR/orkas-assets.json"'],
    ['PowerShell variable syntax', 'printf changed > "$env:HOME/orkas-assets.json"'],
  ])('preserves one-time approval for %s', async (_scenario, command) => {
    pendingDecision = 'deny';
    const result = await bash.execute({ command }, context());
    expect(result.content).toContain('E_BASH_RISK_DENIED');
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ unresolved_paths: true, can_allow_run: false });
    expect(fs.readdirSync(workspace).sort()).toEqual(['input-a.txt', 'input-b.txt']);
  });

  it.runIf(process.platform !== 'win32')('resolves single-quoted input and output redirections as literal filenames', async () => {
    fs.writeFileSync(path.join(workspace, 'source-$draft.txt'), 'draft\n');
    pendingDecision = 'deny';
    const result = await bash.execute({
      command: `base=.; output="$base/assets.json"; cat < 'source-$draft.txt' > '$output'`,
    }, context());
    expect(requests).toHaveLength(0);
    expect(result.observations?.execution).toMatchObject({ status: 'succeeded', exitCode: 0 });
    expect(fs.readFileSync(path.join(workspace, '$output'), 'utf8')).toBe('draft\n');
    expect(fs.existsSync(path.join(workspace, 'assets.json'))).toBe(false);
  });

  it.runIf(process.platform !== 'win32')('checks the actual single-quoted redirection target instead of its expanded look-alike', async () => {
    expectedMainWarnings.push('bash filesystem mutation scope reject');
    const outside = path.join(root, 'outside.txt');
    fs.writeFileSync(outside, 'keep\n');
    fs.symlinkSync(outside, path.join(workspace, 'report-$draft.txt'));
    const result = await bash.execute({ command: "printf changed > 'report-$draft.txt'" }, {
      ...context(), state: { sandboxEnv: { ...sandboxEnv, draft: 'inside' } },
    });
    expect(result.content).toContain('E_BASH_PATH_OUT_OF_SCOPE');
    expect(requests).toHaveLength(0);
    expect(fs.readFileSync(outside, 'utf8')).toBe('keep\n');
    expect(fs.existsSync(path.join(workspace, 'report-inside.txt'))).toBe(false);
  });

  it.runIf(process.platform !== 'win32')('distinguishes an unknown working directory from an unresolved shell expansion', async () => {
    pendingDecision = 'deny';
    const result = await bash.execute({ command: 'cd "$UNKNOWN_DIRECTORY"; printf draft > report.txt' }, context());
    expect(result.content).toContain('E_BASH_RISK_DENIED');
    expect(requests[0].path_diagnostics).toEqual({ operation: 'mixed', cause: 'mixed', count: 2 });
    expect(fs.existsSync(path.join(workspace, 'report.txt'))).toBe(false);
  });

  it.runIf(process.platform !== 'win32')('still requires sensitive-path approval for a literal cat heredoc target', async () => {
    expectedMainWarnings.push('bash filesystem mutation scope reject');
    pendingDecision = 'deny';
    const result = await bash.execute({ command: "cat > .env <<'DATA'\nSECRET=example\nDATA" }, context());
    expect(result.content).toContain('E_SENSITIVE_PATH_DENIED');
    expect(requests).toHaveLength(1);
    expect(requests[0].reasons).toContain('sensitive_path');
    expect(fs.existsSync(path.join(workspace, '.env'))).toBe(false);
  });

  it.each(['execute', 'executescript'])('denies an outside SQLite write through %s, then executes it once after explicit approval', async api => {
    const permissions = await import('../../../../src/main/features/permissions');
    permissions.setLocalExecMode('all_files_approval');
    const database = path.join(root, 'outside.db');
    fs.writeFileSync(path.join(workspace, 'outside.py'), [
      'import sqlite3',
      `db = sqlite3.connect(${JSON.stringify(database)})`,
      `db.${api}("CREATE TABLE dogs (id integer)")`,
      'for value in [42]:',
      api === 'execute' ? ' db.execute("INSERT INTO dogs VALUES (?)", (value,))' : ' db.executescript("INSERT INTO dogs VALUES (42)")',
      'db.commit()',
      'print(db.execute("SELECT id FROM dogs").fetchall())',
    ].join('\n'));
    pendingDecision = 'deny';
    const denied = await bash.execute({ command: 'python outside.py' }, context());
    expect(denied.isError).toBe(true);
    expect(denied.content).toContain('E_BASH_RISK_DENIED');
    expect(requests).toHaveLength(1);
    expect(requests[0].reasons).toEqual(['external_mutation']);
    expect(fs.existsSync(database)).toBe(false);
    pendingDecision = 'allow_once';
    const approved = await bash.execute({ command: 'python outside.py' }, context());
    expect(approved.isError, approved.content).toBeFalsy();
    expect(approved.observations?.execution?.stderr.bytes).toBe(0);
    expect(approved.content).toContain('[(42,)]');
    expect(requests).toHaveLength(2);
    expect(fs.existsSync(database)).toBe(true);
  });

  it('provides the Python and Node executables promised by the production tool', async () => {
    const result = await bash.execute({ command: 'python --version; node --version' }, context());
    expect(result.isError, result.content).toBeFalsy();
    expect(result.observations?.execution?.stderr.bytes).toBe(0);
    expect(result.content).toContain('Python ');
    expect(result.content).toMatch(/v\d+\.\d+\.\d+/);
    expect(requests).toHaveLength(0);
  });

  it.each(['missing output', 'duplicate execution', 'changed source'])(
    'rejects the plausible false-success outcome: %s', (fault) => {
      fs.writeFileSync(path.join(workspace, 'report.txt'), 'alpha\nbeta\n');
      fs.writeFileSync(path.join(workspace, 'runs.txt'), 'once\n');
      if (fault === 'missing output') fs.unlinkSync(path.join(workspace, 'report.txt'));
      if (fault === 'duplicate execution') fs.appendFileSync(path.join(workspace, 'runs.txt'), 'once\n');
      if (fault === 'changed source') fs.writeFileSync(path.join(workspace, 'input-a.txt'), 'changed');
      expect(() => assertOutput()).toThrow();
    },
  );

  it('does not widen a stale task grant: first execution succeeds, next denied execution changes nothing, then recovery works', async () => {
    const initial = state();
    pendingDecision = 'allow_run';
    const first = await bash.execute({ command: commandFor('report.txt') }, context());
    expect(first.isError).toBeFalsy();
    assertOutput();
    expect(stateBeforeDecision).toEqual([initial]);
    expect(requests[0]).toMatchObject({ unresolved_paths: true, can_allow_run: false });
    const approvedState = state();
    pendingDecision = 'deny';
    const second = await bash.execute({ command: commandFor('second.txt') }, context());
    expect(second.isError).toBe(true);
    expect(second.content).toContain('E_BASH_RISK_DENIED');
    expect(requests).toHaveLength(2);
    expect(stateBeforeDecision[1]).toBe(approvedState);
    expect(state()).toBe(approvedState);
    pendingDecision = 'allow_once';
    const recovery = await bash.execute({ command: commandFor('second.txt') }, context());
    expect(recovery.isError).toBeFalsy();
    expect(requests).toHaveLength(3);
    expect(fs.readFileSync(path.join(workspace, 'second.txt'), 'utf8').replace(/\r\n/g, '\n')).toBe('alpha\nbeta\n');
    expect(fs.readFileSync(path.join(workspace, 'runs.txt'), 'utf8').replace(/\r\n/g, '\n')).toBe('once\nonce\n');
  });

  it('keeps approval time on its own call through parallel decisions, cancellation and persisted tool results', async () => {
    const { mapCoreAgentEvents } = await import('../../../../src/main/model/core-agent/event-mapper');
    const events: any[] = [];
    let now = 100;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    bp._setBroadcastForTest((channel, payload) => {
      if (channel === 'bash:permission') requests.push(payload as typeof requests[number]);
      return true;
    });
    function invoke(id: string, output: string) {
      events.push({ type: 'tool_start', id, name: 'bash', input: {} });
      return bash.execute({ command: commandFor(output) }, {
        ...context(), emitProgress: (p: any) => events.push({ type: 'tool_progress', id, name: 'bash', ...p }),
      });
    }
    try {
      const first = invoke('one', 'report.txt');
      await vi.waitFor(() => expect(requests).toHaveLength(1));
      now = 600;
      const second = invoke('two', 'second.txt');
      await vi.waitFor(() => expect(requests).toHaveLength(2));
      now = 2100;
      bp.respond(requests[1].request_id, 'deny');
      const denied = await second;
      expect(denied.isError).toBe(true);
      events.push({ type: 'tool_end', id: 'two', name: 'bash', result: denied.content, isError: true, durationMs: 1550 });
      now = 5100;
      bp.cancelForCid('permission-journey');
      expect((await first).isError).toBe(true);
      events.push({ type: 'tool_end', id: 'one', name: 'bash', result: '', isError: true, durationMs: 5020 });
      expect(fs.existsSync(path.join(workspace, 'runs.txt'))).toBe(false);
      expect(bp.respond(requests[0].request_id, 'allow_once')).toBe(false);
    } finally { clock.mockRestore(); }
    const approved = invoke('three', 'report.txt');
    await vi.waitFor(() => expect(requests).toHaveLength(3));
    bp.respond(requests[2].request_id, 'allow_once');
    const receipt = await approved;
    assertOutput();
    expect(receipt.observations?.execution?.status).toBe('succeeded');
    events.push({ type: 'tool_end', id: 'three', name: 'bash', result: receipt.content, durationMs: 30000,
      execution: receipt.observations?.execution });
    const ends: Record<string, any> = {};
    const raw = (async function* () { yield* events; })();
    for await (const ev of mapCoreAgentEvents(raw, { failureTrackingScope: {}, nowMs: () => 0 })) {
      if (ev.type === 'event' && ev.event.stream === 'tool') {
        const data = ev.event.data as any;
        if (data.phase === 'end') ends[data.id] = JSON.parse(JSON.stringify(data));
      }
    }
    expect(ends.one.tool_timing).toEqual({ total_ms: 5020, approval_ms: 5000 });
    expect(ends.two.tool_timing).toEqual({ total_ms: 1550, approval_ms: 1500 });
    expect(ends.three.tool_timing).toEqual({
      total_ms: 30000, approval_ms: expect.any(Number), command_execution_ms: receipt.observations?.execution?.durationMs,
    });
  });

  it('cancellation invalidates the pending response and a later explicit retry needs a fresh approval', async () => {
    const initial = state();
    bp._setBroadcastForTest((channel, payload) => { if (channel === 'bash:permission') requests.push(payload as typeof requests[number]); return true; });
    const executing = bash.execute({ command: commandFor('report.txt') }, context());
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    expect(state()).toBe(initial);
    bp.cancelForCid('permission-journey');
    const result = await executing;
    expect(result.isError).toBe(true);
    expect(result.content).toContain('E_BASH_RISK_DENIED');
    expect(bp.respond(requests[0].request_id, 'allow_once')).toBe(false);
    expect(state()).toBe(initial);
    const retried = bash.execute({ command: commandFor('report.txt') }, context());
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    expect(state()).toBe(initial);
    bp.respond(requests[1].request_id, 'allow_once');
    expect((await retried).isError).toBeFalsy();
    assertOutput();
  });
});
