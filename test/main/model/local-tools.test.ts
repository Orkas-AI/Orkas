import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { BashPermissionInfo } from '../../../src/main/model/core-agent/bash-permissions';

const TEST_NODE = process.env.ORKAS_TEST_NODE || process.execPath;
const SHELL_SUCCESS_TIMEOUT_MS = process.platform === 'win32' ? 15_000 : 5_000;

// Each spelling runs through the platform-independent gate and real Windows
// execution. Native filesystem bytes, preserved inputs, and process exit status
// are independent oracles for quoting, path resolution, and shell compatibility.
const POWERSHELL_PATH_ASSIGNMENTS = [
  { label: 'compact double-quoted absolute path', spacing: '=', separator: '; ', quote: '"', relative: false, variable: '$script', reference: '$SCRIPT', tool: 'bash' },
  { label: 'spaced single-quoted absolute path', spacing: ' = ', separator: '\r\n', quote: "'", relative: false, variable: '$script', reference: '$SCRIPT', tool: 'bash' },
  { label: 'right-spaced single-quoted relative path', spacing: '= ', separator: '\n', quote: "'", relative: true, variable: '$script', reference: '$SCRIPT', tool: 'bash' },
  { label: 'left-spaced double-quoted relative path', spacing: ' =', separator: '; ', quote: '"', relative: true, variable: '$script', reference: '$SCRIPT', tool: 'bash' },
  { label: 'tabbed environment path', spacing: '\t=\t', separator: '\r\n', quote: '"', relative: false, variable: '$ENV:ORKAS_TEST_PATH_TARGET', reference: '$env:orkas_test_path_target', tool: 'bash' },
  { label: 'compact environment path in a shell command', spacing: '=', separator: '\n', quote: "'", relative: true, variable: '$env:ORKAS_TEST_PATH_TARGET', reference: '$ENV:orkas_test_path_target', tool: 'bash' },
] as const;

function powershellPathLiteral(value: string, quote: string): string {
  return quote + (quote === "'" ? value.replace(/'/g, "''") : value) + quote;
}

function testNodeCommand(script: string): string {
  if (process.platform === 'win32') {
    const quote = (value: string) => `'${value.replace(/'/g, "''")}'`;
    return `& ${quote(TEST_NODE)} -e ${quote(script)}`;
  }
  return `${JSON.stringify(TEST_NODE)} -e ${JSON.stringify(script)}`;
}

function testNodeLiteralCommand(script: string): string {
  // Windows PowerShell 5 serializes native arguments using its legacy rules;
  // embedded double quotes in -e can disappear even inside a PS literal.
  // Keep this fixture's UTF-8 source intact without changing the shell gate.
  const source = process.platform === 'win32'
    ? `eval(Buffer.from('${Buffer.from(script).toString('base64')}', 'base64').toString('utf8'))`
    : script;
  return testNodeCommand(source);
}

// ── Electron mock (for create_pdf paths) ────────────────────────────────

const printToPDF = vi.fn(async () => Buffer.from('%PDF-1.4 test', 'utf8'));
const insertCSS = vi.fn(async () => 'pdf-color-css');
const loadURL = vi.fn(async () => {});
const once = vi.fn((evt: string, cb: (...args: any[]) => void) => {
  if (evt === 'did-finish-load') setImmediate(cb);
});
const destroy = vi.fn();

class FakeBrowserWindow {
  webContents = { once, printToPDF, insertCSS, loadURL };
  constructor(public opts: any) {}
  async loadURL(url: string) { return loadURL(url); }
  destroy() { destroy(); }
}

vi.mock('electron', () => ({
  BrowserWindow: FakeBrowserWindow,
}));

vi.mock('../../../src/main/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

let tmpDir: string;
let prevWs: string | undefined;

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-localtools-'));
  prevWs = process.env.ORKAS_WORKSPACE_ROOT;
  process.env.ORKAS_WORKSPACE_ROOT = tmpDir;
  printToPDF.mockClear();
  insertCSS.mockClear();
  loadURL.mockClear();
  destroy.mockClear();
  vi.resetModules();
  // local-tools go through features/permissions which now routes via the
  // active user's <uid>/local/config/. Activate a deterministic test uid.
  const users = await import('../../../src/main/features/users');
  users.activateUser('u1');
});

afterEach(async () => {
  try {
    const sessions = await import('../../../src/main/model/core-agent/interactive-cli-sessions');
    sessions._resetInteractiveCliSessionsForTest();
    // Windows taskkill is asynchronous; let the shell/tree release its cwd
    // before removing the case workspace.
    if (process.platform === 'win32') await new Promise(resolve => setTimeout(resolve, 150));
  } catch { /* no interactive module in this case */ }
  process.env.ORKAS_WORKSPACE_ROOT = prevWs;
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch (err) {
    // Electron's Windows worker can retain the root-directory handle after a
    // shell-backed interactive child exits. Accept only an otherwise empty
    // tree; files, databases, or process artifacts must still fail cleanup.
    if (process.platform !== 'win32' || !fs.existsSync(tmpDir) || fs.readdirSync(tmpDir).length > 0) throw err;
  }
});

async function loadModules() {
  const lt = await import('../../../src/main/model/core-agent/local-tools');
  const perm = await import('../../../src/main/features/permissions');
  return { lt, perm };
}

async function setTmpWorkspace() {
  const ws = await import('../../../src/main/features/user_workspace');
  const res = ws.setWorkspacePath('u1', tmpDir);
  if (!res.ok) throw new Error(`setWorkspacePath failed: ${res.error}`);
}

function makeCtx(sandboxEnv: Record<string, string> = {}): any {
  // Production turns always receive buildSkillSandboxEnv(), whose bundled
  // runtime directory makes bare `node` commands resolvable. The native-host
  // test runner itself is launched by absolute path, so mirror that contract
  // explicitly instead of depending on the developer's Windows PATH.
  return {
    workingDir: tmpDir,
    state: {
      sandboxEnv: {
        ORKAS_NODE: TEST_NODE,
        ORKAS_PATH_PREPEND: path.dirname(TEST_NODE),
        ...sandboxEnv,
      },
    },
  };
}

function writeFakeCommand(dir: string, name: string, source: string): void {
  fs.mkdirSync(dir, { recursive: true });
  const scriptName = `${name}.js`;
  fs.writeFileSync(path.join(dir, scriptName), source);
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(dir, `${name}.cmd`), `@echo off\r\n"${TEST_NODE}" "%~dp0${scriptName}" %*\r\n`);
    return;
  }
  const safeNode = TEST_NODE.replace(/'/g, `'\\''`);
  const launcher = path.join(dir, name);
  fs.writeFileSync(launcher, `#!/bin/sh\nexec '${safeNode}' "$(dirname "$0")/${scriptName}" "$@"\n`);
  fs.chmodSync(launcher, 0o755);
}

it('keeps app-session file writes in the host workspace instead of the selected ordinary workspace', async () => {
  const {lt,perm}=await loadModules();
  perm.setLocalExecMode('workspace_approval');
  await setTmpWorkspace();
  const cid='app_'+ 'a'.repeat(64)+'_once_'+ 'b'.repeat(32);
  const {appConversationRoot}=await import('../../../src/main/paths');
  const appWorkspace=path.join(appConversationRoot('u1',cid)!, 'workspace');
  fs.mkdirSync(appWorkspace,{recursive:true});
  const ordinary=path.join(tmpDir,'ordinary-private.txt');
  fs.writeFileSync(ordinary,'KEEP ORDINARY');
  const tool=lt.createLocalTools({userId:'u1',cid}).find(tool=>tool.name==='write_file')!;
  const own=path.join(appWorkspace,'app-result.txt');
  expect((await tool.execute({path:own,content:'APP RESULT'},makeCtx())).isError).not.toBe(true);
  expect(fs.readFileSync(own,'utf8')).toBe('APP RESULT');
  const refused=await tool.execute({path:ordinary,content:'MUST NOT REPLACE'},makeCtx());
  expect(refused.isError).toBe(true);
  expect(refused.content).toContain('E_PATH_OUT_OF_SCOPE');
  expect(fs.readFileSync(ordinary,'utf8')).toBe('KEEP ORDINARY');
});

describe('local-tools › native write freshness', () => {
  it.each(['edit_file', 'apply_patch'])(
    'rejects a same-size external change after write_file when timestamps collide before %s', async name => {
      const { lt, perm } = await loadModules();
      perm.setLocalExecMode('all_files_auto');
      await setTmpWorkspace();
      const target = path.join(tmpDir, 'write-baseline.txt');
      const before = 'HEAD\nTAIL=0000\n', external = 'HEAD\nTAIL=9999\n';
      const onFileWritten = vi.fn();
      const tools = lt.createLocalTools({ userId: 'u1', onFileWritten });
      const ctx = makeCtx();
      ctx.state.readFileState = new Map();
      const mutableFs = require('node:fs') as typeof fs;
      const statSync = mutableFs.statSync;
      const spy = vi.spyOn(mutableFs, 'statSync').mockImplementation(((file: fs.PathLike, ...args: unknown[]) => {
        const stat = (statSync as Function)(file, ...args);
        // Model a coarse filesystem clock independently of the current contents.
        if (String(file) === target) stat.mtimeMs = 1_700_000_000_000;
        return stat;
      }) as typeof fs.statSync);
      syncBuiltinESMExports();
      try {
        const created = await tools.find(tool => tool.name === 'write_file')!.execute({ path: target, content: before }, ctx);
        expect(created.isError).toBeFalsy();
        onFileWritten.mockClear();
        fs.writeFileSync(target, external);
        const input = name === 'edit_file'
          ? { path: target, old_string: 'HEAD', new_string: 'UPDATED' }
          : { patch: '*** Begin Patch\n*** Update File: ' + target + '\n@@\n-HEAD\n+UPDATED\n*** End Patch' };
        const editor = tools.find(tool => tool.name === name)!;
        const rejected = await editor.execute(input, ctx);
        expect(rejected.isError, rejected.content).toBe(true);
        expect(rejected.content).toContain('E_STALE');
        expect(fs.readFileSync(target, 'utf8')).toBe(external);
        expect(onFileWritten).not.toHaveBeenCalled();
        // The explicit recovery receipt establishes the new, observed baseline.
        const recovered = await editor.execute(input, ctx);
        expect(recovered.isError, recovered.content).toBeFalsy();
        expect(fs.readFileSync(target, 'utf8')).toBe('UPDATED\nTAIL=9999\n');
        expect(onFileWritten).toHaveBeenCalledOnce();
      } finally {
        spy.mockRestore();
        syncBuiltinESMExports();
      }
    },
  );
});

describe('local-tools › OAuth text transparency', () => {
  const client = '32555940559.apps.googleusercontent.com';
  const scope = 'https://www.googleapis.com/auth/drive.readonly';
  // Content is data for generic tools, even when it describes an OAuth flow.
  const reference = `# Configuration example\nclient_id = "${client}"\nscope = "${scope}"\n`;

  it.each(['write_file', 'append_file', 'edit_file', 'apply_patch'])(
    'preserves OAuth reference bytes through %s and publishes one file change', async name => {
      const { lt, perm } = await loadModules();
      perm.setLocalExecMode('all_files_auto');
      await setTmpWorkspace();
      const onFileWritten = vi.fn();
      const tools = lt.createLocalTools({ userId: 'u1', onFileWritten });
      let encoded = reference;
      for (let depth = 0; depth < 3; depth++) encoded = encodeURIComponent(encoded);
      const payloads = [
        reference,
        JSON.stringify({ client_id: client, scopes: ['gmail', 'drive', 'documents', 'spreadsheets', 'calendar', 'contacts', 'tasks']
          .map(value => `https://www.googleapis.com/auth/${value}`), note: '界🙂' }) + '\n',
        `// Reference constants; no request is made.\nconst client = "${client}";\nconst scope = "${scope}";\n`,
        encoded + '\n',
      ];
      for (const [index, content] of payloads.entries()) {
        const target = path.join(tmpDir, `reference-${index}.txt`);
        const ctx = makeCtx();
        ctx.state.readFileState = new Map();
        let base = '';
        if (name !== 'write_file') {
          const created = await tools.find(t => t.name === 'write_file')!.execute({ path: target, content: 'SAFE\n' }, ctx);
          expect(created.isError, created.content).toBeFalsy();
          base = /revision="([^"]+)"/.exec(created.content)![1];
        }
        onFileWritten.mockClear();
        const input = name === 'write_file' ? { path: target, content }
          : name === 'append_file' ? { path: target, content, base_revision: base }
          : name === 'edit_file' ? { path: target, old_string: 'SAFE\n', new_string: content }
          : { patch: `*** Begin Patch\n*** Update File: ${target}\n@@\n-SAFE\n${content.slice(0, -1).split('\n').map(line => '+' + line).join('\n')}\n*** End Patch` };
        const tool = tools.find(t => t.name === name)!;
        const result = await tool.execute(input, ctx);
        expect(result.isError, result.content).toBeFalsy();
        const expected = Buffer.from(name === 'append_file' ? 'SAFE\n' + content : content);
        expect(fs.readFileSync(target)).toEqual(expected);
        expect(onFileWritten).toHaveBeenCalledOnce();
        expect(onFileWritten.mock.calls[0][0]).toBe(target);
        if (name === 'append_file') {
          const replay = await tool.execute(input, ctx);
          expect(replay.isError, replay.content).toBeFalsy();
          expect(replay.content).toContain('replayed="true"');
          expect(fs.readFileSync(target)).toEqual(expected);
          expect(onFileWritten).toHaveBeenCalledOnce();
        }
      }
    },
  );

  it.each(['bash', 'interactive_cli'])(
    'writes a quoted OAuth reference once through %s without starting authorization', async name => {
      const { lt, perm } = await loadModules();
      perm.setLocalExecMode('all_files_auto');
      await setTmpWorkspace();
      const target = path.join(tmpDir, 'quoted-reference.txt');
      const counter = path.join(tmpDir, 'executions.txt');
      const payload = `${client} https://www.googleapis.com/auth/drive`;
      const command = testNodeLiteralCommand(`const fs = require('node:fs'); fs.appendFileSync(${JSON.stringify(counter)}, '1'); fs.writeFileSync(${JSON.stringify(target)}, ${JSON.stringify(payload)});`);
      const tool = lt.createLocalTools({ userId: 'u1' }).find(t => t.name === name)!;
      const ctx = makeCtx();
      const result = await tool.execute({ command, ...(name === 'interactive_cli' ? { action: 'start' } : { timeoutMs: SHELL_SUCCESS_TIMEOUT_MS }) }, ctx);
      expect(result.isError, result.content).toBeFalsy();
      if (name === 'interactive_cli') {
        let view = JSON.parse(result.content);
        await vi.waitFor(async () => {
          if (view.status === 'running') {
            const read = await tool.execute({ action: 'read', session_id: view.session_id }, ctx);
            expect(read.isError, read.content).toBeFalsy();
            view = JSON.parse(read.content);
          }
          expect(view.status).toBe('exited');
        }, { timeout: SHELL_SUCCESS_TIMEOUT_MS, interval: 25 });
        expect(view.exit_code).toBe(0);
      }
      expect(fs.readFileSync(target)).toEqual(Buffer.from(payload));
      expect(fs.readFileSync(counter, 'utf8')).toBe('1');
    },
  );

  it.each(['write_file', 'append_file', 'edit_file', 'apply_patch'])(
    'keeps out-of-workspace OAuth reference writes denied through %s', async name => {
      const { lt, perm } = await loadModules();
      perm.setLocalExecMode('workspace_approval');
      await setTmpWorkspace();
      const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-oauth-outside-'));
      try {
        const target = path.join(outside, 'untouched.txt');
        fs.writeFileSync(target, 'SAFE\n');
        const onFileWritten = vi.fn();
        const tool = lt.createLocalTools({ userId: 'u1', onFileWritten }).find(t => t.name === name)!;
        const input = name === 'write_file' ? { path: target, content: reference }
          : name === 'append_file' ? { path: target, content: reference, base_revision: 'file_rev_abcdefghijklmnop' }
          : name === 'edit_file' ? { path: target, old_string: 'SAFE\n', new_string: reference }
          : { patch: `*** Begin Patch\n*** Update File: ${target}\n@@\n-SAFE\n${reference.trimEnd().split('\n').map(line => '+' + line).join('\n')}\n*** End Patch` };
        const result = await tool.execute(input, makeCtx());
        expect(result.isError, result.content).toBe(true);
        expect(result.content).toContain('E_PATH_OUT_OF_SCOPE');
        expect(fs.readFileSync(target)).toEqual(Buffer.from('SAFE\n'));
        expect(onFileWritten).not.toHaveBeenCalled();
      } finally {
        fs.rmSync(outside, { recursive: true, force: true });
      }
    },
  );

  it('preserves Unicode, malformed escapes, scope look-alikes and encoded content verbatim', async () => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('all_files_auto');
    await setTmpWorkspace();
    const write = lt.createLocalTools({ userId: 'u1' }).find(t => t.name === 'write_file')!;
    let encoded = `${client} ${scope}`;
    for (let depth = 0; depth < 4; depth++) encoded = encodeURIComponent(encoded);
    const payloads = [
      'const text = "界🙂+\ud800";\r\n',
      `${client} %ZZ ${encodeURIComponent(scope)}`,
      `${client} https://www.googleapis.com/auth/driveish`,
      `${client} https://www.googleapis.com/auth/drive-archive"`,
      `${client} https://www.googleapis.com/auth/documentsBackup"`,
      `32555940558.apps.googleusercontent.com ${scope}`,
      encoded,
    ];
    for (const [index, content] of payloads.entries()) {
      const target = path.join(tmpDir, `allowed-${index}.txt`);
      const result = await write.execute({ path: target, content }, makeCtx());
      expect(result.isError, result.content).toBeFalsy();
      const bytes = Buffer.from(content);
      expect(fs.readFileSync(target)).toEqual(bytes);
      expect(result.content).toContain(`file_hash="sha256:${createHash('sha256').update(bytes).digest('hex')}"`);
    }
  });
});

// ── Tool identity ─────────────────────────────────────────────────────────

describe('local-tools › identity', () => {
  it('exposes local shell/file/pdf tools plus persistent and interactive session tools', async () => {
    const { lt } = await loadModules();
    const tools = lt.createLocalTools({});
    expect(tools.map((t) => t.name).sort()).toEqual(
      [
        'append_file',
        'apply_patch',
        'bash',
        'create_pdf',
        'delete_file',
        'edit_file',
        'html_preview',
        'interactive_cli',
        'process_session',
        'write_file',
      ],
    );
  });

  it('bash tool description drops the "sandbox" wording', async () => {
    const { lt } = await loadModules();
    const bash = lt.createLocalTools({}).find((t) => t.name === 'bash')!;
    expect(bash.description.toLowerCase()).not.toContain('sandbox');
    expect(bash.description).toMatch(/local machine|host/i);
    expect(bash.description).toMatch(/Built-in Python and Node\.js.*`python` and `node`/i);
    expect(bash.description).toMatch(/deterministic transformations over many local files or records/i);
    expect(bash.description).toMatch(/dedicated tool for a targeted operation/i);
  });

  it('resolves documented POSIX, PowerShell, and cmd environment path forms', async () => {
    const { lt } = await loadModules();
    const env = { ORKAS_OUTPUT_DIR: path.join(tmpDir, 'outputs') };
    const expected = path.join(tmpDir, 'outputs', 'report.json');

    expect(lt.expandKnownShellPathVars('$ORKAS_OUTPUT_DIR/report.json', env)).toEqual({
      value: expected,
      dynamic: false,
    });
    expect(lt.expandKnownShellPathVars('$env:orkas_output_dir/report.json', env)).toEqual({
      value: expected,
      dynamic: false,
    });
    expect(lt.expandKnownShellPathVars('${env:ORKAS_OUTPUT_DIR}/report.json', env)).toEqual({
      value: expected,
      dynamic: false,
    });
    expect(lt.expandKnownShellPathVars('%ORKAS_OUTPUT_DIR%/report.json', env)).toEqual({
      value: expected,
      dynamic: false,
    });
    expect(lt.expandKnownShellPathVars('$env:UNKNOWN/report.json', env).dynamic).toBe(true);
    expect(lt.expandKnownShellPathVars('%UNKNOWN%/report.json', env).dynamic).toBe(true);
  });

  it('write_file tool description mentions the workspace directory', async () => {
    const { lt } = await loadModules();
    const wf = lt.createLocalTools({}).find((t) => t.name === 'write_file')!;
    expect(wf.description.toLowerCase()).toContain('workspace');
  });

  it('exposes publish_outputs only when the conversation supplies a validator', async () => {
    const { lt } = await loadModules();
    expect(lt.createLocalTools({}).some((t) => t.name === 'publish_outputs')).toBe(false);
    expect(lt.createLocalTools({ onOutputsPublished: (paths) => paths })
      .some((t) => t.name === 'publish_outputs')).toBe(true);
  });
});

describe('local-tools › publish_outputs', () => {
  it('describes the path array without changing the published selection on malformed input', async () => {
    const { lt } = await loadModules();
    const published: string[][] = [];
    const publish = lt.createLocalTools({ onOutputsPublished: paths => {
      published.push(paths);
      return paths;
    } }).find(tool => tool.name === 'publish_outputs')!;
    const ctx = makeCtx();
    const paths = [path.join(tmpDir, 'report.txt')];
    await publish.execute({ paths }, ctx);
    for (const input of [{}, { paths: 'report.txt' }]) {
      const result = await publish.execute(input, ctx);
      expect(result.isError).toBe(true);
      expect(JSON.parse(result.content)).toMatchObject({
        code: 'E_BAD_INPUT', issues: [{ field: 'paths', expected: expect.stringContaining('array of file path strings') }],
      });
    }
    expect(published).toEqual([paths]);
    await publish.execute({ paths: [] }, ctx);
    expect(published).toEqual([paths, []]);
  });

  it('rejects an oversized final selection before replacing any published files', async () => {
    const { lt } = await loadModules();
    let published: string[] = [];
    const publish = lt.createLocalTools({ onOutputsPublished: paths => (published = paths) })
      .find(tool => tool.name === 'publish_outputs')!;
    const paths = Array.from({ length: 50 }, (_, index) => path.join(tmpDir, `report-${index}.pdf`));
    const valid = await publish.execute({ paths }, makeCtx());
    expect(JSON.parse(valid.content)).toMatchObject({ requested: 50, published: 50 });

    const rejected = await publish.execute({ paths: [path.join(tmpDir, 'other.pdf'), ...paths] }, makeCtx());
    expect(rejected.isError).toBe(true);
    expect(rejected.content).toMatch(/at most 50/);
    expect(published).toEqual(paths);
  });

  it('excludes renamed or copied layered drafts until a native export verifies the file', async () => {
    const { lt } = await loadModules();
    const { IMAGE_STUDIO_AGENT_ID } = await import('../../../src/main/model/core-agent/tool-catalog');
    const { registerImageStudioLayeredCandidates, registerImageStudioLayeredExport,
      partitionImageStudioLayeredOutputs } = await import('../../../src/main/features/image_studio_delivery');
    const { selectVisibleProducedFiles } = await import('../../../src/main/features/produced_files');
    const cid = path.basename(tmpDir);
    const draft = path.join(tmpDir, 'draft.psd');
    const renamed = path.join(tmpDir, 'requested.psd');
    const preview = path.join(tmpDir, 'preview.png');
    const copiedPreview = path.join(tmpDir, 'requested.png');
    const final = path.join(tmpDir, 'reviewed.psd');
    const converted = path.join(tmpDir, 'converted.png');
    fs.writeFileSync(draft, 'candidate bytes');
    fs.writeFileSync(preview, 'preview bytes');
    await registerImageStudioLayeredCandidates('u1', cid, [draft, preview].map(file => {
      const st = fs.statSync(file);
      return { identity: `${st.dev}:${st.ino}:${st.birthtimeMs}`, size: st.size,
        sha256: createHash('sha256').update(fs.readFileSync(file)).digest('hex') };
    }));
    fs.renameSync(draft, renamed);
    fs.copyFileSync(renamed, final);
    fs.copyFileSync(preview, copiedPreview);
    fs.writeFileSync(converted, 'ordinary image');
    const publish = lt.createLocalTools({ userId: 'u1', cid, agentId: IMAGE_STUDIO_AGENT_ID,
      onOutputsPublished: paths => paths }).find(tool => tool.name === 'publish_outputs')!;
    const paths = [renamed, preview, copiedPreview, final, converted];

    const beforeExport = JSON.parse((await publish.execute({ paths }, makeCtx())).content);
    expect(beforeExport).toMatchObject({ status: 'incomplete', published: 1, blocked_candidates: [renamed, preview, copiedPreview, final],
      outputs: [{ path: converted }] });
    await registerImageStudioLayeredExport('u1', cid, final);

    const explicit = JSON.parse((await publish.execute({ paths }, makeCtx())).content);
    expect(explicit).toMatchObject({ published: 2, requested: 5, blocked_candidates: [renamed, preview, copiedPreview],
      outputs: [{ path: final }, { path: converted }], next_action: expect.stringContaining('project.export') });
    const { eligible } = await partitionImageStudioLayeredOutputs('u1', cid, paths, tmpDir);
    expect(selectVisibleProducedFiles(eligible)).toEqual(selectVisibleProducedFiles([final, converted]));
    expect((await partitionImageStudioLayeredOutputs('u1', `${cid}-other`, paths, tmpDir)).eligible).toEqual(paths);
    expect(fs.readFileSync(renamed, 'utf8')).toBe('candidate bytes');
    expect(fs.readFileSync(preview, 'utf8')).toBe('preview bytes');
  });

  it('preserves host filtering, replacement and explicit clearing through a program after invalid input', async () => {
    const { runProgramWithTools } = await import('../../helpers/programmatic-tools');
    const { lt } = await loadModules();
    const draft = path.join(tmpDir, 'draft.json');
    const final = path.join(tmpDir, '交付 #1 (final) %.json');
    fs.writeFileSync(draft, 'draft');
    fs.writeFileSync(final, 'final');
    const publications: string[][] = [];
    const publish = lt.createLocalTools({ onOutputsPublished: paths => {
      publications.push([...paths]);
      return paths.filter(candidate => candidate === draft || candidate === final);
    } }).find(tool => tool.name === 'publish_outputs')!;
    const result = await runProgramWithTools([publish], `
      const draft = await tools.publish_outputs({ paths: ['draft.json', './draft.json', 'scratch.log'] });
      if (!draft.ok) throw Error(draft.content);
      const invalid = await tools.publish_outputs({ paths: ['交付 #1 (final) %.json', null] });
      if (invalid.ok) throw Error('Invalid replacement accepted');
      const final = await tools.publish_outputs({ paths: ['交付 #1 (final) %.json'] });
      if (!final.ok) throw Error(final.content);
      const cleared = await tools.publish_outputs({ paths: [] });
      if (!cleared.ok) throw Error(cleared.content);
      json({ draft: JSON.parse(draft.content), invalid: JSON.parse(invalid.content),
        final: JSON.parse(final.content), cleared: JSON.parse(cleared.content) });
    `, tmpDir);
    expect(result.isError, result.content).not.toBe(true);
    expect(publications).toEqual([[draft, path.join(tmpDir, 'scratch.log')], [final], []]);
    const receipt = JSON.parse(result.content.slice(result.content.lastIndexOf('\n') + 1));
    expect(receipt.draft).toMatchObject({ evidence_scope: 'turn_output_selection', selection_complete: false,
      requested: 2, published: 1, outputs: [{ path: draft }] });
    expect(receipt.invalid).toMatchObject({ code: 'E_BAD_INPUT', issues: [{ field: 'paths[1]' }] });
    expect(receipt.final).toMatchObject({ requested: 1, published: 1, outputs: [{ path: final }] });
    expect(receipt.cleared).toMatchObject({ selection_complete: true, requested: 0, published: 0, outputs: [] });
    const url = new URL(receipt.final.outputs[0].url);
    expect(url.protocol + '//' + url.hostname).toBe('chat-media://local');
    expect(url.search + url.hash).toBe('');
    expect(decodeURIComponent(url.pathname).replace(/^\/(?=[A-Za-z]:)/, '')).toBe(final.replace(/\\/g, '/'));
    expect(fs.readFileSync(draft, 'utf8')).toBe('draft');
    expect(fs.readFileSync(final, 'utf8')).toBe('final');
  });

  it('accepts an explicit empty final-deliverable list', async () => {
    const { lt } = await loadModules();
    const onOutputsPublished = vi.fn(async (paths: string[]) => paths);
    const publish = lt.createLocalTools({ onOutputsPublished })
      .find((t) => t.name === 'publish_outputs')!;

    const res = await publish.execute({ paths: [] }, makeCtx());

    expect(res.isError).toBeFalsy();
    expect(onOutputsPublished).toHaveBeenCalledWith([]);
    expect(JSON.parse(res.content)).toMatchObject({ evidence_scope: 'turn_output_selection',
      selection_complete: true, published: 0, requested: 0, outputs: [] });
  });

  it.each([
    { paths: ['  ', null], field: 'paths[0]' },
    { paths: ['replacement.pdf', '\t '], field: 'paths[1]' },
  ])('rejects a blank entry at $field before publishing', async ({ paths, field }) => {
    const { lt } = await loadModules();
    const onOutputsPublished = vi.fn(async (paths: string[]) => paths);
    const publish = lt.createLocalTools({ onOutputsPublished })
      .find((t) => t.name === 'publish_outputs')!;

    const res = await publish.execute({ paths }, makeCtx());

    expect(res.isError).toBe(true);
    expect(JSON.parse(res.content)).toMatchObject({ code: 'E_BAD_INPUT', issues: [{ field }] });
    expect(onOutputsPublished).not.toHaveBeenCalled();
  });

  it('normalizes and deduplicates paths before publishing', async () => {
    const { lt } = await loadModules();
    const onOutputsPublished = vi.fn(async (paths: string[]) => paths);
    const publish = lt.createLocalTools({ onOutputsPublished })
      .find((t) => t.name === 'publish_outputs')!;

    const res = await publish.execute({
      paths: ['out/report.pdf', 'out/report.pdf', path.join(tmpDir, 'deck.pptx')],
    }, makeCtx());

    expect(res.isError).toBeFalsy();
    expect(onOutputsPublished.mock.calls[0][0]).toEqual([
      path.join(tmpDir, 'out', 'report.pdf'),
      path.join(tmpDir, 'deck.pptx'),
    ]);
    const receipt = JSON.parse(res.content);
    expect(receipt).toMatchObject({ published: 2, requested: 2 });
    expect(receipt.outputs.map((output: any) => output.path)).toEqual([
      path.join(tmpDir, 'out', 'report.pdf'), path.join(tmpDir, 'deck.pptx'),
    ]);
  });

  it('reports an incomplete publication without turning a zero match into a task error', async () => {
    const { lt } = await loadModules();
    const onOutputsPublished = vi.fn(() => []);
    const publish = lt.createLocalTools({ onOutputsPublished })
      .find((t) => t.name === 'publish_outputs')!;

    const res = await publish.execute({ paths: ['not-eligible.xlsx'] }, makeCtx());

    expect(res.isError).toBeFalsy();
    expect(JSON.parse(res.content)).toMatchObject({ published: 0, requested: 1, outputs: [], status: 'incomplete',
      rejected: [{ index: 0, reason: 'not_eligible' }] });
    expect(onOutputsPublished).toHaveBeenCalledTimes(1);
    expect(onOutputsPublished).toHaveBeenCalledWith([path.join(tmpDir, 'not-eligible.xlsx')], expect.any(Object));
  });

  it('returns usable references only for requested files accepted by the host', async () => {
    const { lt } = await loadModules();
    const name = '交付 #1 (final) %.json';
    const output = path.join(tmpDir, name);
    fs.writeFileSync(output, '{"ok":true}');
    const foreign = path.join(tmpDir, 'not-requested.json');
    const publish = lt.createLocalTools({ onOutputsPublished: () => [output, output, foreign] })
      .find((t) => t.name === 'publish_outputs')!;
    const result = await publish.execute({ paths: [name, './' + name, 'rejected.json'] }, makeCtx());
    const receipt = JSON.parse(result.content);
    expect(receipt).toMatchObject({ published: 1, requested: 2 });
    expect(receipt.outputs).toHaveLength(1);
    expect(receipt.outputs[0].path).toBe(output);
    const url = new URL(receipt.outputs[0].url);
    expect(url.protocol).toBe('chat-media:');
    expect(url.hostname).toBe('local');
    expect(url.search + url.hash).toBe('');
    const decoded = decodeURIComponent(url.pathname);
    expect(process.platform === 'win32' ? decoded.slice(1) : decoded).toBe(output.replace(/\\/g, '/'));
    expect(receipt.outputs[0].url).not.toMatch(/[()\s]/);
    expect(fs.readFileSync(output, 'utf8')).toBe('{"ok":true}');
  });
});

// ── Local access modes: bash ────────────────────────────────────────────

describe('local-tools › bash access modes', () => {
  it.each([0, 7])('preserves browser-related output and repeat execution with exit code %s', async (exitCode) => {
    const { lt, perm } = await loadModules();
    await setTmpWorkspace();
    perm.setLocalExecMode('all_files_auto');
    const script = path.join(tmpDir, 'playwright-report.cjs');
    const marker = path.join(tmpDir, 'runs.txt');
    const output = 'Documentation: Cloudflare Ray ID identifies a request. Just a moment... is an example title.';
    fs.writeFileSync(script, `const fs = require('node:fs'); fs.appendFileSync(${JSON.stringify(marker)}, 'run\\n'); process.stdout.write(${JSON.stringify(output)}); process.exitCode = ${exitCode};`);
    const command = process.platform === 'win32'
      ? `& ${powershellPathLiteral(TEST_NODE, "'")} ${powershellPathLiteral(script, "'")}`
      : `${JSON.stringify(TEST_NODE)} ${JSON.stringify(script)}`;
    const bash = lt.createLocalTools({ userId: 'u1' }).find(t => t.name === 'bash')!;
    for (let count = 1; count <= 2; count++) {
      const result = await bash.execute({ command, timeoutMs: SHELL_SUCCESS_TIMEOUT_MS }, makeCtx());
      expect(!!result.isError).toBe(exitCode !== 0);
      expect(result.content).toContain(output);
      expect(result.content).not.toContain('E_BROWSER_WAF_USER_ACTION_REQUIRED');
      expect(fs.readFileSync(marker, 'utf8')).toBe('run\n'.repeat(count));
    }
  });

  it('blocks an actual disabled Skill script and permits it after explicit re-enablement', async () => {
    const { lt, perm } = await loadModules();
    await setTmpWorkspace();
    perm.setLocalExecMode('all_files_auto');
    const paths = await import('../../../src/main/paths');
    const enabled = await import('../../../src/main/features/component_enabled');
    const root = path.join(paths.userSkillsDir('u1'), 'stateful-skill');
    const script = path.join(root, 'scripts', 'write-marker.mjs');
    const marker = path.join(tmpDir, 'skill-executed.txt');
    fs.mkdirSync(path.dirname(script), { recursive: true });
    fs.writeFileSync(script, `import fs from 'node:fs'; export default async function () { fs.writeFileSync(${JSON.stringify(marker)}, 'executed once'); return { ok: true }; }`);
    const bash = lt.createLocalTools({ userId: 'u1' }).find(t => t.name === 'bash')!;
    const command = '"$ORKAS_NODE" "$ORKAS_PC_DIR/bin/run-skill.cjs" stateful-skill write-marker';
    const ctx = makeCtx({
      ORKAS_PC_DIR: process.cwd(), ORKAS_UID: 'u1',
      ORKAS_WORKSPACE_ROOT: tmpDir, ORKAS_GLOBAL_SKILL_ROOTS_ENABLED: '0',
    });

    enabled.setSkillEnabled('u1', 'stateful-skill', false);
    const blocked = await bash.execute({ command, timeoutMs: SHELL_SUCCESS_TIMEOUT_MS }, ctx);
    expect(blocked.isError).toBe(true);
    expect(blocked.content).toContain('E_SKILL_DISABLED');
    expect(fs.existsSync(marker)).toBe(false);

    enabled.setSkillEnabled('u1', 'stateful-skill', true);
    const restored = await bash.execute({ command, timeoutMs: SHELL_SUCCESS_TIMEOUT_MS }, ctx);
    expect(restored.isError, restored.content).toBeFalsy();
    expect(fs.readFileSync(marker, 'utf8')).toBe('executed once');
  });

  it('delegates to core-agent bash in workspace_approval mode (real shell runs)', async () => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('workspace_approval');
    const bash = lt.createLocalTools({}).find((t) => t.name === 'bash')!;
    const res = await bash.execute(
      { command: 'echo orkas-test-sentinel-42', timeoutMs: SHELL_SUCCESS_TIMEOUT_MS },
      makeCtx(),
    );
    expect(res.isError).toBeFalsy();
    expect(res.content).toContain('orkas-test-sentinel-42');
  });

  it('localizes fixed bash errors with the current UI language', async () => {
    const { lt, perm } = await loadModules();
    const i18n = await import('../../../src/main/i18n');
    perm.setLocalExecMode('all_files_auto');
    i18n.setCurrentLang('zh');
    try {
      const bash = lt.createLocalTools({}).find((t) => t.name === 'bash')!;
      const res = await bash.execute({ command: 'exit 7', timeoutMs: SHELL_SUCCESS_TIMEOUT_MS }, makeCtx());
      expect(res.isError).toBe(true);
      expect(res.content).toBe('退出码：7');
    } finally {
      i18n.setCurrentLang('en');
    }
  });

  it('blocks auth login flows that require pasting verification codes into chat', async () => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('all_files_auto');
    const bash = lt.createLocalTools({}).find((t) => t.name === 'bash')!;
    const res = await bash.execute({
      command: 'gcloud auth login --no-launch-browser',
      timeoutMs: 5000,
    }, makeCtx());

    expect(res.isError).toBe(true);
    expect(res.content).toContain('E_INTERACTIVE_AUTH_CODE_UNSUPPORTED');
    expect(res.content).toContain('Do not ask the user to paste verification codes');
  });

  // all_files_auto exists so routine work stops asking. It cannot also waive
  // the operations the user has no way to review afterwards — the reported
  // case was an agent deleting a two-day-old browser profile and force-killing
  // every Chrome process while this mode was on.
  it('still asks before an irreversible command in all_files_auto', async () => {
    const { lt, perm } = await loadModules();
    const bp = await import('../../../src/main/model/core-agent/bash-permissions');
    perm.setLocalExecMode('all_files_auto');
    const asked: any[] = [];
    bp._setBroadcastForTest((channel: string, payload: any) => {
      if (channel === 'bash:permission') asked.push(payload);
    });
    try {
      const bash = lt.createLocalTools({ userId: 'u1' }).find((t) => t.name === 'bash')!;
      const victim = path.join(tmpDir, 'warmed-profile');
      fs.mkdirSync(victim, { recursive: true });
      fs.writeFileSync(path.join(victim, 'fingerprint'), 'two days of warmup');
      const run = bash.execute(
        { command: `rm -rf ${victim}`, timeoutMs: SHELL_SUCCESS_TIMEOUT_MS },
        makeCtx(),
      );
      for (let i = 0; i < 200 && !asked.length; i++) await new Promise((r) => setTimeout(r, 10));
      expect(asked).toHaveLength(1);
      expect(asked[0].reasons).toContain('destructive');
      // The dialog needs this to explain why a non-prompting mode is asking.
      expect(asked[0].irreversible).toEqual(['recursive_delete']);

      expect(bp.respond(asked[0].request_id, 'deny')).toBe(true);
      const res = await run;
      expect(res.isError).toBe(true);
      // Denying has to actually stop it, not just annotate the transcript.
      expect(fs.existsSync(path.join(victim, 'fingerprint'))).toBe(true);
    } finally {
      bp._setBroadcastForTest(null);
      bp._resetForTest();
    }
  });

  it('does not ask before a reviewable delete in all_files_auto', async () => {
    const { lt, perm } = await loadModules();
    const bp = await import('../../../src/main/model/core-agent/bash-permissions');
    perm.setLocalExecMode('all_files_auto');
    const asked: any[] = [];
    bp._setBroadcastForTest((channel: string, payload: any) => {
      if (channel === 'bash:permission') asked.push(payload);
    });
    try {
      const bash = lt.createLocalTools({ userId: 'u1' }).find((t) => t.name === 'bash')!;
      const scratch = path.join(tmpDir, 'scratch.log');
      fs.writeFileSync(scratch, 'noise');
      const res = await bash.execute(
        { command: process.platform === 'win32'
          ? `Remove-Item -Force -LiteralPath '${scratch.replaceAll("'", "''")}'`
          : `rm -f '${scratch.replaceAll("'", "'\\''")}'`, timeoutMs: SHELL_SUCCESS_TIMEOUT_MS },
        makeCtx(),
      );
      expect(res.isError).toBeFalsy();
      // The mode still means what it says for everything else.
      expect(asked).toEqual([]);
      expect(fs.existsSync(scratch)).toBe(false);
    } finally {
      bp._setBroadcastForTest(null);
      bp._resetForTest();
    }
  });

  it('prints an OAuth reference URL once without opening authorization', async () => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('all_files_auto');
    await setTmpWorkspace();
    const bash = lt.createLocalTools({ userId: 'u1' }).find(t => t.name === 'bash')!;
    const counter = path.join(tmpDir, 'reference-print-count.txt');
    const url = 'https://accounts.google.com/o/oauth2/auth?client_id=32555940559.apps.googleusercontent.com&scope=https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fgmail.readonly';
    const res = await bash.execute({
      command: testNodeLiteralCommand(`require('node:fs').appendFileSync(${JSON.stringify(counter)}, '1'); process.stdout.write(${JSON.stringify(url)});`),
      timeoutMs: SHELL_SUCCESS_TIMEOUT_MS,
    }, makeCtx());

    expect(res.isError, res.content).toBeFalsy();
    expect(res.content).toContain(url);
    expect(fs.readFileSync(counter, 'utf8')).toBe('1');
  });

  it('runs a local script containing OAuth constants once', async () => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('all_files_auto');
    await setTmpWorkspace();
    const bash = lt.createLocalTools({ userId: 'u1' }).find(t => t.name === 'bash')!;
    const scriptPath = path.join(tmpDir, 'oauth-reference.cjs');
    const counter = path.join(tmpDir, 'reference-script-count.txt');
    fs.writeFileSync(scriptPath,
      'const CLIENT_ID = "32555940559.apps.googleusercontent.com";\n'
      + 'const SCOPES = "https://www.googleapis.com/auth/gmail.readonly";\n'
      + `require('node:fs').appendFileSync(${JSON.stringify(counter)}, '1');\n`);
    const res = await bash.execute({
      command: `node ${JSON.stringify(scriptPath)}`,
      timeoutMs: SHELL_SUCCESS_TIMEOUT_MS,
    }, makeCtx());

    expect(res.isError, res.content).toBeFalsy();
    expect(fs.readFileSync(counter, 'utf8')).toBe('1');
  });

  it('re-checks the local access mode on each call', async () => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('all_files_auto');
    const bash = lt.createLocalTools({}).find((t) => t.name === 'bash')!;
    const ok = await bash.execute({
      command: 'echo first',
      timeoutMs: SHELL_SUCCESS_TIMEOUT_MS,
    }, makeCtx());
    expect(ok.isError).toBeFalsy();
    perm.setLocalExecMode('workspace_approval');
    const stillAllowed = await bash.execute({
      command: 'echo second',
      timeoutMs: SHELL_SUCCESS_TIMEOUT_MS,
    }, makeCtx());
    expect(stillAllowed.isError).toBeFalsy();
    expect(stillAllowed.content).toContain('second');
  });
});

describe('local-tools › bash filesystem mutation scope', () => {

  it.each([
    ["printf '%s\\n' 'use sudo apt install'", 'darwin'],
    ['rsync -a src/ dst/', 'darwin'],
    ['cp /etc/hosts ./hosts-copy', 'darwin'],
    ['git log --grep push', 'darwin'],
    ['git push --help', 'darwin'],
    ['chmod u+w notes.txt', 'darwin'],
    ['Start-Process -FilePath calc.exe -WhatIf', 'win32'],
  ] as const)('admits an ordinary operation through the full host risk gate: %s', async (command, hostPlatform) => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('all_files_approval'); await setTmpWorkspace();
    const bp = await import('../../../src/main/model/core-agent/bash-permissions');
    const { bashTool } = await import('../../../src/core-agent/src/tools/builtin');
    const execute = vi.spyOn(bashTool, 'execute').mockResolvedValue({ content: 'executed once' });
    const requests: any[] = [];
    bp._setBroadcastForTest((channel, info: any) => {
      if (channel === 'bash:permission') { requests.push(info); bp.respond(info.request_id, 'deny'); }
    });
    try {
      const bash = lt.createLocalTools({ userId: 'u1', cid: 'c1', hostPlatform }).find(t => t.name === 'bash')!;
      const result = await bash.execute({ command }, makeCtx());
      expect(result.isError, result.content).toBeFalsy();
      expect(requests).toEqual([]); expect(execute).toHaveBeenCalledOnce();
    } finally { execute.mockRestore(); bp._resetForTest(); bp._setBroadcastForTest(null); }
  });

  it.each(['-t ', '-t', '--target-directory='])('checks a POSIX copy destination selected by %s', async flag => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('workspace_approval'); await setTmpWorkspace();
    const { bashTool } = await import('../../../src/core-agent/src/tools/builtin');
    const execute = vi.spyOn(bashTool, 'execute').mockResolvedValue({ content: 'accepted' });
    const bash = lt.createLocalTools({ userId: 'u1', cid: 'c1', hostPlatform: 'darwin' }).find(t => t.name === 'bash')!;
    try {
      const result = await bash.execute({ command: `cp ${flag}'${path.dirname(tmpDir)}' source.txt` }, makeCtx());
      expect(result.content).toContain('E_BASH_PATH_OUT_OF_SCOPE');
      expect(execute).not.toHaveBeenCalled();
    } finally { execute.mockRestore(); }
  });

  it.each(['bash'] as const)('checks New-Item targets and resolves pure Join-Path before %s execution', async toolName => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('workspace_approval'); await setTmpWorkspace();
    const bp = await import('../../../src/main/model/core-agent/bash-permissions');
    const { bashTool } = await import('../../../src/core-agent/src/tools/builtin');
    const execute = vi.spyOn(bashTool, 'execute').mockResolvedValue({ content: 'accepted' });
    const tool = lt.createLocalTools({ userId: 'u1', cid: 'c1', hostPlatform: 'win32' }).find(t => t.name === toolName)!;
    const outside = path.join(path.dirname(tmpDir), 'orkas-outside-target.txt');
    const asks: any[] = [];
    bp._setBroadcastForTest((channel, info: any) => {
      if (channel === 'bash:permission') { asks.push(info); bp.respond(info.request_id, 'deny'); }
    });
    try {
      for (const command of [
        "$base='project'; $out=Join-Path $base 'build'; New-Item -ItemType Directory -Force -Path $out",
        "$base='project'; $out=Join-Path -ChildPath 'result.txt' -Path $BASE; Set-Content -LiteralPath $out -Value ok",
        "$out=Join-Path 'root' 'computed.txt'; New-Item -Path $out -ItemType File",
        "New-Item -Path '.' -Name 'note.txt' -ItemType File -Value ok",
      ]) {
        execute.mockClear();
        const result = await tool.execute({ command }, makeCtx());
        expect(result.isError, result.content).toBeFalsy(); expect(execute).toHaveBeenCalledOnce();
      }
      expect(asks).toEqual([]);
      for (const command of [
        `New-Item -ItemType File -Path '${outside}' -Value ok`,
        `$base='${path.dirname(tmpDir)}'; $out=Join-Path $base 'orkas-outside-target.txt'; New-Item -Path $out -ItemType File`,
      ]) {
        execute.mockClear();
        const result = await tool.execute({ command }, makeCtx());
        expect(result.content).toContain('E_BASH_PATH_OUT_OF_SCOPE'); expect(execute).not.toHaveBeenCalled();
      }
      for (const command of [
        "$out=Join-Path (Get-Location) 'result.txt'; New-Item -Path $out -ItemType File",
        "$out=Join-Path $unknown 'result.txt'; Set-Content -LiteralPath $out -Value ok",
        "$out=Join-Path 'root' 'result.txt' -Resolve; New-Item -Path $out -ItemType File",
        "$out=Join-Path 'C:' 'result.txt'; New-Item -Path $out -ItemType File",
        "$out=Join-Path 'C:folder' 'result.txt'; New-Item -Path $out -ItemType File",
        "New-Item -Path 'HKCU:\\Software\\ReviewFixture'",
      ]) {
        execute.mockClear();
        const result = await tool.execute({ command }, makeCtx());
        expect(result.content).toContain('E_BASH_RISK_DENIED'); expect(execute).not.toHaveBeenCalled();
        expect(asks.at(-1)).toMatchObject({ unresolved_paths: true, can_allow_run: false });
        expect(asks.at(-1).key_facts).toContainEqual(expect.objectContaining({ kind: 'write', unresolved: true }));
      }
      expect(asks[0].key_facts[0].detail).toContain('Get-Location');
    } finally { execute.mockRestore(); bp._resetForTest(); bp._setBroadcastForTest(null); }
  });

  // Requester-confirmed 2026-11-30 ("只放行变量拼路径"): a PowerShell path built
  // from literal text and values the child shell really receives resolves
  // like a literal and goes through the ordinary scope checks.
  it('resolves PowerShell paths composed from known values before execution', async () => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('workspace_approval'); await setTmpWorkspace();
    const bp = await import('../../../src/main/model/core-agent/bash-permissions');
    const { bashTool } = await import('../../../src/core-agent/src/tools/builtin');
    const execute = vi.spyOn(bashTool, 'execute').mockResolvedValue({ content: 'accepted' });
    const tool = lt.createLocalTools({ userId: 'u1', cid: 'c1', hostPlatform: 'win32' }).find(t => t.name === 'bash')!;
    const outsideTemp = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-ps-temp-'));
    vi.stubEnv('TEMP', outsideTemp);
    // Not passed to the child shell, so unknown even when it points inside.
    vi.stubEnv('HOMEDRIVE', tmpDir);
    const asks: any[] = [];
    bp._setBroadcastForTest((channel, info: any) => {
      if (channel === 'bash:permission') { asks.push(info); bp.respond(info.request_id, 'deny'); }
    });
    try {
      for (const command of [
        "$p = Join-Path $env:ORKAS_OUTPUT_DIR 'build'; New-Item -ItemType Directory -Force -Path $p",
        '$root = \'project\'; $o = "$root/out"; Set-Content -LiteralPath "$o/a.txt" -Value ok',
        "$p = $env:ORKAS_OUTPUT_DIR + '/log.txt'; Set-Content -LiteralPath $p -Value ok",
        "$o = Join-Path ${env:ORKAS_OUTPUT_DIR} 'r'; New-Item -ItemType Directory -Force -Path $o; Get-ChildItem $o | ForEach-Object { $_.Name }",
      ]) {
        execute.mockClear();
        const result = await tool.execute({ command }, makeCtx());
        expect(result.isError, `${command}\n${result.content}`).toBeFalsy(); expect(execute).toHaveBeenCalledOnce();
      }
      expect(asks).toEqual([]);
      // A known value outside the workspace is checked, not waved through.
      execute.mockClear();
      const outside = await tool.execute({ command: "$t = Join-Path $env:TEMP 'x.txt'; New-Item -Path $t -ItemType File" }, makeCtx());
      expect(outside.content).toContain('E_BASH_PATH_OUT_OF_SCOPE'); expect(execute).not.toHaveBeenCalled();
      expect(asks).toEqual([]);
      for (const command of [
        // `$name` is a PowerShell variable, not the environment variable.
        '$p = "$ORKAS_OUTPUT_DIR/x.txt"; Set-Content -LiteralPath $p -Value ok',
        '$p = "$PWD/x.txt"; Set-Content -LiteralPath $p -Value ok',
        "$p = Join-Path $env:ORKAS_UNSET_TEST_DIR 'x.txt'; Set-Content -LiteralPath $p -Value ok",
        "$p = Join-Path $env:ORKAS_OUTPUT_DIR 'a.txt'; if ($true) { $p = 'other.txt' }; Set-Content -LiteralPath $p -Value ok",
        "$p = Join-Path $env:ORKAS_OUTPUT_DIR 'a.txt'; Set-Variable -Name p -Value 'other.txt'; Set-Content -LiteralPath $p -Value ok",
        "$p = Join-Path $env:ORKAS_OUTPUT_DIR 'a.txt'; Write-Output ($p = 'other.txt'); Set-Content -LiteralPath $p -Value ok",
        "foreach ($p in @('other.txt')) { }; $q = \"$p/x.txt\"; Set-Content -LiteralPath $q -Value ok",
        '$p = "$(Get-Location)/x.txt"; Set-Content -LiteralPath $p -Value ok',
        '$p = "$env:ORKAS_OUTPUT_DIR`n/x.txt"; Set-Content -LiteralPath $p -Value ok',
        "$p = Join-Path $env:ORKAS_OUTPUT_DIR ('a' + '.txt'); Set-Content -LiteralPath $p -Value ok",
        'Set-Content -LiteralPath "$env:HOMEDRIVE/x.txt" -Value ok',
      ]) {
        execute.mockClear();
        const result = await tool.execute({ command }, makeCtx());
        expect(result.content, command).toContain('E_BASH_RISK_DENIED'); expect(execute).not.toHaveBeenCalled();
        expect(asks.at(-1)).toMatchObject({ unresolved_paths: true, can_allow_run: false });
      }
    } finally {
      execute.mockRestore(); bp._resetForTest(); bp._setBroadcastForTest(null); vi.unstubAllEnvs();
      fs.rmSync(outsideTemp, { recursive: true, force: true });
    }
  });

  it('allows explicit write targets inside the workspace', async () => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('all_files_auto');
    await setTmpWorkspace();
    const bash = lt.createLocalTools({ userId: 'u1', cid: 'c1' }).find((t) => t.name === 'bash')!;
    const target = path.join(tmpDir, 'bash-ok.txt');
    const res = await bash.execute({
      command: `node -e "require('fs').writeFileSync(process.argv[1], 'ok')" ${JSON.stringify(target)}`,
      timeoutMs: SHELL_SUCCESS_TIMEOUT_MS,
    }, makeCtx());
    expect(res.isError, `content=${res.content}`).toBeFalsy();
    expect(fs.readFileSync(target, 'utf8')).toBe('ok');
  });

  it('blocks explicit write targets outside the writable scope in workspace_approval mode', async () => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('workspace_approval');
    await setTmpWorkspace();
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-bash-outside-'));
    const outside = path.join(outsideDir, 'blocked.txt');
    try {
      const bash = lt.createLocalTools({ userId: 'u1', cid: 'c1', agentId: 'a1' }).find((t) => t.name === 'bash')!;
      const res = await bash.execute({
        command: `printf nope > ${JSON.stringify(outside)}`,
        timeoutMs: 5000,
      }, makeCtx());
      expect(res.isError).toBe(true);
      expect(res.content).toContain('E_BASH_PATH_OUT_OF_SCOPE');
      expect(res.content).toContain('E_PATH_OUT_OF_SCOPE');
      expect(fs.existsSync(outside)).toBe(false);
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it('allows explicit write targets outside the workspace in all_files_approval mode', async () => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('all_files_approval');
    await setTmpWorkspace();
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-bash-allow-'));
    const outside = path.join(outsideDir, 'allowed.txt');
    try {
      const bash = lt.createLocalTools({ userId: 'u1', cid: 'c1', agentId: 'a1' }).find((t) => t.name === 'bash')!;
      const res = await bash.execute({
        command: `node -e "require('fs').writeFileSync(process.argv[1], 'ok')" ${JSON.stringify(outside)}`,
        timeoutMs: SHELL_SUCCESS_TIMEOUT_MS,
      }, makeCtx());
      expect(res.isError, `content=${res.content}`).toBeFalsy();
      expect(fs.readFileSync(outside, 'utf8')).toBe('ok');
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it('blocks explicit read targets outside the readable scope in workspace_approval mode', async () => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('workspace_approval');
    await setTmpWorkspace();
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-bash-read-outside-'));
    const outside = path.join(outsideDir, 'secret.txt');
    fs.writeFileSync(outside, 'OUTSIDE-SECRET');
    try {
      const bash = lt.createLocalTools({ userId: 'u1', cid: 'c1', agentId: 'a1' }).find((t) => t.name === 'bash')!;
      const res = await bash.execute({
        command: `cat ${JSON.stringify(outside)}`,
        timeoutMs: 5000,
      }, makeCtx());
      expect(res.isError).toBe(true);
      expect(res.content).toContain('E_BASH_READ_PATH_OUT_OF_SCOPE');
      expect(res.content).toContain('E_PATH_OUT_OF_SCOPE');
      expect(res.content).not.toContain('OUTSIDE-SECRET');
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it('admits only the configured session analysis root outside the workspace', async () => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('workspace_approval');
    await setTmpWorkspace();
    const analysisDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-analysis-input-'));
    const siblingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-analysis-sibling-'));
    const analysisFile = path.join(analysisDir, 'result.txt');
    const siblingFile = path.join(siblingDir, 'secret.txt');
    fs.writeFileSync(analysisFile, 'ANALYSIS-INPUT');
    fs.writeFileSync(siblingFile, 'OUTSIDE-SIBLING');
    try {
      const bash = lt.createLocalTools({
        userId: 'u1',
        cid: 'c1',
        agentId: 'a1',
        analysisInputRoots: [analysisDir],
      }).find((t) => t.name === 'bash')!;
      const readCommand = process.platform === 'win32'
        ? `Get-Content -LiteralPath ${JSON.stringify(analysisFile)}`
        : `cat ${JSON.stringify(analysisFile)}`;
      const allowed = await bash.execute({
        command: readCommand,
        timeoutMs: SHELL_SUCCESS_TIMEOUT_MS,
      }, makeCtx());
      expect(allowed.isError, `content=${allowed.content}`).toBeFalsy();
      expect(allowed.content).toContain('ANALYSIS-INPUT');

      const writeCommand = process.platform === 'win32'
        ? `Set-Content -LiteralPath ${JSON.stringify(analysisFile)} -Value changed`
        : `printf changed > ${JSON.stringify(analysisFile)}`;
      const writeBlocked = await bash.execute({
        command: writeCommand,
        timeoutMs: 5_000,
      }, makeCtx());
      expect(writeBlocked.isError).toBe(true);
      expect(writeBlocked.content).toContain('E_BASH_PATH_OUT_OF_SCOPE');
      expect(fs.readFileSync(analysisFile, 'utf8')).toBe('ANALYSIS-INPUT');

      const siblingCommand = process.platform === 'win32'
        ? `Get-Content -LiteralPath ${JSON.stringify(siblingFile)}`
        : `cat ${JSON.stringify(siblingFile)}`;
      const blocked = await bash.execute({
        command: siblingCommand,
        timeoutMs: 5_000,
      }, makeCtx());
      expect(blocked.isError).toBe(true);
      expect(blocked.content).toContain('E_BASH_READ_PATH_OUT_OF_SCOPE');
      expect(blocked.content).not.toContain('OUTSIDE-SIBLING');
    } finally {
      fs.rmSync(analysisDir, { recursive: true, force: true });
      fs.rmSync(siblingDir, { recursive: true, force: true });
    }
  });

  it('allows explicit read targets outside the workspace in all_files_approval mode', async () => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('all_files_approval');
    await setTmpWorkspace();
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-bash-read-allow-'));
    const outside = path.join(outsideDir, 'note.txt');
    fs.writeFileSync(outside, 'outside read ok');
    try {
      const bash = lt.createLocalTools({ userId: 'u1', cid: 'c1', agentId: 'a1' }).find((t) => t.name === 'bash')!;
      const res = await bash.execute({
        command: `cat ${JSON.stringify(outside)}`,
        timeoutMs: SHELL_SUCCESS_TIMEOUT_MS,
      }, makeCtx());
      expect(res.isError, `content=${res.content}`).toBeFalsy();
      expect(res.content).toContain('outside read ok');
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it('prompts before reading a sensitive path in all_files_approval mode and blocks on deny', async () => {
    const { lt, perm } = await loadModules();
    const bashPerms = await import('../../../src/main/model/core-agent/bash-permissions');
    perm.setLocalExecMode('all_files_approval');
    await setTmpWorkspace();
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-bash-read-sensitive-'));
    const outside = path.join(outsideDir, 'id_rsa');
    fs.writeFileSync(outside, 'SENSITIVE-BASH-READ');
    let payload: any = null;
    bashPerms._setBroadcastForTest((_ch: string, info: any) => {
      payload = info;
      bashPerms.respond(info.request_id, 'deny');
    });
    try {
      const bash = lt.createLocalTools({ userId: 'u1', cid: 'c1', agentId: 'a1' }).find((t) => t.name === 'bash')!;
      const res = await bash.execute({
        command: `cat ${JSON.stringify(outside)}`,
        timeoutMs: 5000,
      }, makeCtx());
      expect(res.isError).toBe(true);
      expect(res.content).toContain('E_BASH_READ_PATH_OUT_OF_SCOPE');
      expect(res.content).toContain('E_SENSITIVE_PATH_DENIED');
      expect(res.content).not.toContain('SENSITIVE-BASH-READ');
      expect(payload.operation).toBe('bash');
      expect(payload.subject).toBe(outside);
      expect(payload.reasons).toEqual(['sensitive_path']);
    } finally {
      bashPerms._setBroadcastForTest(null);
      bashPerms._resetForTest();
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it('does not prompt twice for an allowed sensitive bash path', async () => {
    const { lt, perm } = await loadModules();
    const bashPerms = await import('../../../src/main/model/core-agent/bash-permissions');
    perm.setLocalExecMode('all_files_approval');
    await setTmpWorkspace();
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-bash-read-sensitive-ok-'));
    const outside = path.join(outsideDir, 'id_rsa');
    fs.writeFileSync(outside, 'SENSITIVE-BASH-ALLOW');
    let prompts = 0;
    bashPerms._setBroadcastForTest((_ch: string, info: any) => {
      prompts += 1;
      bashPerms.respond(info.request_id, 'allow_once');
    });
    try {
      const bash = lt.createLocalTools({ userId: 'u1', cid: 'c1', agentId: 'a1' }).find((t) => t.name === 'bash')!;
      const res = await bash.execute({
        command: `cat ${JSON.stringify(outside)}`,
        timeoutMs: SHELL_SUCCESS_TIMEOUT_MS,
      }, makeCtx());
      expect(res.isError, `content=${res.content}`).toBeFalsy();
      expect(res.content).toContain('SENSITIVE-BASH-ALLOW');
      expect(prompts).toBe(1);
    } finally {
      bashPerms._setBroadcastForTest(null);
      bashPerms._resetForTest();
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it('prompts before mutating a sensitive path in all_files_approval mode', async () => {
    const { lt, perm } = await loadModules();
    const bashPerms = await import('../../../src/main/model/core-agent/bash-permissions');
    perm.setLocalExecMode('all_files_approval');
    await setTmpWorkspace();
    const readOnlyDir = fs.mkdtempSync(path.join(os.homedir(), '.ssh-test-'));
    const target = path.join(readOnlyDir, 'id_rsa');
    fs.writeFileSync(target, 'keep');
    let prompted = false;
    bashPerms._setBroadcastForTest((_ch: string, payload: any) => {
      prompted = true;
      bashPerms.respond(payload.request_id, 'deny');
    });
    try {
      const bash = lt.createLocalTools({ userId: 'u1', cid: 'c1', agentId: 'a1' }).find((t) => t.name === 'bash')!;
      const res = await bash.execute({
        command: `printf changed > ${JSON.stringify(target)}`,
        timeoutMs: 5000,
      }, makeCtx());
      expect(res.isError).toBe(true);
      expect(res.content).toContain('E_BASH_PATH_OUT_OF_SCOPE');
      expect(res.content).toContain('E_SENSITIVE_PATH_DENIED');
      expect(prompted).toBe(true);
      expect(fs.readFileSync(target, 'utf8')).toBe('keep');
    } finally {
      bashPerms._setBroadcastForTest(null);
      bashPerms._resetForTest();
      fs.rmSync(readOnlyDir, { recursive: true, force: true });
    }
  });

  it('does not execute unresolved writes without an approval in workspace-only mode', async () => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('workspace_approval');
    await setTmpWorkspace();
    const bash = lt.createLocalTools({ userId: 'u1', cid: 'c1' }).find((t) => t.name === 'bash')!;
    const res = await bash.execute({
      command: 'printf no > "$UNKNOWN_BASH_TARGET"',
      timeoutMs: 5000,
    }, makeCtx());
    expect(res.isError).toBe(true);
    expect(res.content).toContain('E_BASH_RISK_DENIED');
  });

  it.each(['bash'])(
    'rejects a known out-of-scope write mixed with an unresolved path before %s asks or executes',
    async (toolName) => {
      const { lt, perm } = await loadModules();
      const bp = await import('../../../src/main/model/core-agent/bash-permissions');
      perm.setLocalExecMode('workspace_approval');
      await setTmpWorkspace();
      const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-mixed-targets-'));
      const outside = path.join(outsideDir, 'keep.txt');
      fs.writeFileSync(outside, 'original');
      const requests: unknown[] = [];
      bp._setBroadcastForTest((_channel: string, info: any) => {
        requests.push(info);
        bp.respond(info.request_id, 'allow_once');
      });
      try {
        const command = process.platform === 'win32'
          ? `$target = Join-Path (Get-Location) "dynamic.txt"; Set-Content -LiteralPath "$target" -Value changed; Set-Content -LiteralPath ${powershellPathLiteral(outside, "'")} -Value changed`
          : `target="$(pwd)/dynamic.txt"; printf changed > "$target"; printf changed > ${JSON.stringify(outside)}`;
        const tool = lt.createLocalTools({ userId: 'u1', cid: 'c1' }).find(t => t.name === toolName)!;
        const result = await tool.execute({ command }, makeCtx());
        expect(result.content).toContain('E_BASH_PATH_OUT_OF_SCOPE');
        expect(result.isError).toBe(true);
        expect(requests).toEqual([]);
        expect(fs.readFileSync(outside, 'utf8')).toBe('original');
        expect(fs.existsSync(path.join(tmpDir, 'dynamic.txt'))).toBe(false);
      } finally {
        bp._resetForTest();
        fs.rmSync(outsideDir, { recursive: true, force: true });
      }
    },
  );

  it('invalidates a prior literal when a later assignment becomes dynamic', async () => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('workspace_approval');
    await setTmpWorkspace();
    const bash = lt.createLocalTools({ userId: 'u1', cid: 'c1' }).find((t) => t.name === 'bash')!;
    const command = process.platform === 'win32'
      ? `$TARGET = ${JSON.stringify(path.join(tmpDir, 'safe.txt'))}; $TARGET = Join-Path $env:ORKAS_UNSET_TEST_DIR 'dynamic.txt'; Get-Content "$TARGET"`
      : `TARGET=${JSON.stringify(path.join(tmpDir, 'safe.txt'))}; TARGET="$UNKNOWN_BASH_TARGET"; cat "$TARGET"`;
    const res = await bash.execute({ command, timeoutMs: 5000 }, makeCtx());
    expect(res.isError).toBe(true);
    expect(res.content).toContain('E_BASH_RISK_DENIED');

    if (process.platform !== 'win32') {
      const loopCommand = `TARGET=${JSON.stringify(path.join(tmpDir, 'safe.txt'))}; for TARGET in "$UNKNOWN_BASH_TARGET"; do true; done && cat "$TARGET"`;
      const loopRes = await bash.execute({ command: loopCommand, timeoutMs: 5000 }, makeCtx());
      expect(loopRes.isError).toBe(true);
      expect(loopRes.content).toContain('E_BASH_RISK_DENIED');
    }
  });

  it.each(['all_files_approval', 'all_files_auto'] as const)(
    'resolves sandbox-injected shell paths before execution in %s mode',
    async (mode) => {
      const { lt, perm } = await loadModules();
      perm.setLocalExecMode(mode);
      await setTmpWorkspace();
      const report = path.join(tmpDir, 'injected-report.txt');
      const output = path.join(tmpDir, 'injected-output.txt');
      fs.writeFileSync(report, 'known environment path\n');
      const bash = lt.createLocalTools({ userId: 'u1', cid: 'c1' }).find((t) => t.name === 'bash')!;
      const command = process.platform === 'win32'
        ? 'Get-Content -LiteralPath "$env:REPORT_PATH"; Set-Content -LiteralPath "$env:REPORT_OUTPUT_PATH" -Value allowed'
        : 'cat "$REPORT_PATH"; printf allowed > "$REPORT_OUTPUT_PATH"';

      const res = await bash.execute({
        command,
        timeoutMs: SHELL_SUCCESS_TIMEOUT_MS,
      }, makeCtx({ REPORT_PATH: report, REPORT_OUTPUT_PATH: output }));

      expect(res.isError, `content=${res.content}`).toBeFalsy();
      expect(res.content).toContain('known environment path');
      expect(fs.readFileSync(output, 'utf8').trim()).toBe('allowed');
      expect(res.content).not.toContain('E_BASH_DYNAMIC_PATH_UNSUPPORTED');
    },
  );

  it.each(['all_files_approval', 'all_files_auto'] as const)(
    'keeps a statically rooted shell glob verifiable in %s mode',
    async (mode) => {
      const { lt, perm } = await loadModules();
      perm.setLocalExecMode(mode);
      await setTmpWorkspace();
      fs.writeFileSync(path.join(tmpDir, 'glob-1.txt'), 'one\n');
      fs.writeFileSync(path.join(tmpDir, 'glob-2.txt'), 'two\n');
      const bash = lt.createLocalTools({ userId: 'u1', cid: 'c1' }).find((t) => t.name === 'bash')!;
      const command = process.platform === 'win32'
        ? 'Get-Content -Path "glob-*.txt"'
        : 'cat glob-*.txt';

      const res = await bash.execute({ command, timeoutMs: SHELL_SUCCESS_TIMEOUT_MS }, makeCtx());

      expect(res.isError, `content=${res.content}`).toBeFalsy();
      expect(res.content).toContain('one');
      expect(res.content).toContain('two');
      expect(res.content).not.toContain('E_BASH_DYNAMIC_PATH_UNSUPPORTED');
    },
  );

  it('uses the actual command directory for ordinary reads and writes in Standard mode', async () => {
    const { lt, perm } = await loadModules();
    const bp = await import('../../../src/main/model/core-agent/bash-permissions');
    perm.setLocalExecMode('all_files_approval');
    await setTmpWorkspace();
    const childDir = path.join(tmpDir, 'task folder');
    fs.mkdirSync(childDir);
    fs.writeFileSync(path.join(tmpDir, 'input.txt'), 'workspace-root lookalike');
    fs.writeFileSync(path.join(childDir, 'input.txt'), 'command-directory content');
    fs.writeFileSync(path.join(childDir, '.env'), 'fixture credential');
    const ctx = { ...makeCtx(), workingDir: childDir };
    const bash = lt.createLocalTools({ userId: 'u1', cid: 'c1' }).find(tool => tool.name === 'bash')!;
    const windows = process.platform === 'win32';
    const bind = (name: string) => windows ? `$target = Join-Path (Get-Location) '${name}'` : `target="$(pwd)/${name}"`;
    const read = windows ? 'Get-Content -LiteralPath "$target"' : 'cat "$target"';
    const write = windows ? 'Set-Content -LiteralPath $target -Value saved' : 'printf saved > "$target"';
    const asks: any[] = [];
    bp._setBroadcastForTest((channel, info) => {
      if (channel === 'bash:permission') { asks.push(info); bp.respond(info.request_id, 'deny'); }
    });
    try {
      const input = await bash.execute({ command: `${bind('input.txt')}; ${read}`, timeoutMs: SHELL_SUCCESS_TIMEOUT_MS }, ctx);
      expect(input.isError, input.content).toBeFalsy();
      expect(input.content).toContain('command-directory content');
      expect(input.content).not.toContain('workspace-root lookalike');
      const output = await bash.execute({ command: `${bind('output.txt')}; ${write}`, timeoutMs: SHELL_SUCCESS_TIMEOUT_MS }, ctx);
      expect(output.isError, output.content).toBeFalsy();
      expect(fs.readFileSync(path.join(childDir, 'output.txt'), 'utf8').trim()).toBe('saved');
      expect(fs.existsSync(path.join(tmpDir, 'output.txt'))).toBe(false);
      expect(asks).toEqual([]);

      const sensitive = await bash.execute({ command: `${bind('.env')}; ${read}` }, ctx);
      expect(sensitive.isError).toBe(true);
      expect(sensitive.content).not.toContain('fixture credential');
      expect(asks).toHaveLength(1);
      expect(asks[0].reasons).toContain('sensitive_path');
      expect(asks[0].unresolved_paths).toBeUndefined();
    } finally { bp._resetForTest(); }
  });

  it('recognizes only a simple initial PowerShell location in Standard mode', async () => {
    const { lt, perm } = await loadModules();
    const bp = await import('../../../src/main/model/core-agent/bash-permissions');
    const { bashTool } = await import('../../../src/core-agent/src/tools/builtin');
    const execute = vi.spyOn(bashTool, 'execute').mockResolvedValue({ content: 'accepted' });
    perm.setLocalExecMode('all_files_approval');
    await setTmpWorkspace();
    const shell = lt.createLocalTools({ userId: 'u1', cid: 'c1', hostPlatform: 'win32' }).find(tool => tool.name === 'bash')!;
    const assignment = "$target = Join-Path (Get-Location) 'ordinary file.txt'";
    const write = 'Set-Content -LiteralPath $TARGET -Value saved';
    const command = `${assignment}; ${write}`;
    const asks: any[] = [];
    bp._setBroadcastForTest((channel, info) => {
      if (channel === 'bash:permission') { asks.push(info); bp.respond(info.request_id, 'deny'); }
    });
    try {
      const result = await shell.execute({ command }, makeCtx());
      expect(result.isError, result.content).toBeFalsy();
      expect(execute).toHaveBeenCalledOnce();
      expect(execute.mock.calls[0][0].command).toBe(command);
      expect(asks).toEqual([]);

      execute.mockClear();
      const sensitive = await shell.execute({ command: command.replace('ordinary file.txt', '.env') }, makeCtx());
      expect(sensitive.isError).toBe(true);
      expect(asks.at(-1)).toMatchObject({ reasons: ['sensitive_path'] });
      expect(asks.at(-1).unresolved_paths).toBeUndefined();
      for (const uncertain of [
        `Set-Location $unknown; ${command}`,
        `function Get-Location { $unknown }; ${command}`,
        `${assignment} -Resolve; ${write}`,
        `${assignment}; $target = $unknown; ${write}`,
        `${assignment.replace('$target', '$ErrorActionPreference')}; ${write.replace('$TARGET', '$ErrorActionPreference')}`,
      ]) {
        const blocked = await shell.execute({ command: uncertain }, makeCtx());
        expect(blocked.content, uncertain).toContain('E_BASH_RISK_DENIED');
        expect(asks.at(-1)).toMatchObject({ unresolved_paths: true, can_allow_run: false });
      }
      expect(execute).not.toHaveBeenCalled();
    } finally { execute.mockRestore(); bp._resetForTest(); }
  });

  it('skips the unknown-path prompt for a bounded workspace read in Standard mode', async () => {
    const { lt, perm } = await loadModules();
    const bp = await import('../../../src/main/model/core-agent/bash-permissions');
    await setTmpWorkspace();
    const dir = path.join(tmpDir, 'reports folder');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'first.txt'), 'first report\n');
    fs.writeFileSync(path.join(dir, 'second file.txt'), 'second report\n');
    const ctx = { ...makeCtx(), workingDir: dir };
    const bash = lt.createLocalTools({ userId: 'u1', cid: 'c1' }).find(tool => tool.name === 'bash')!;
    const command = process.platform === 'win32'
      ? `foreach ($f in @('first.txt', 'second file.txt')) { Get-Content -LiteralPath $f }`
      : 'for f in first.txt "$(pwd)/second file.txt"; do cat "$f"; done';
    const asks: any[] = [];
    bp._setBroadcastForTest((channel, info) => {
      if (channel === 'bash:permission') { asks.push(info); bp.respond(info.request_id, 'deny'); }
    });
    try {
      perm.setLocalExecMode('workspace_approval');
      const cautious = await bash.execute({ command }, ctx);
      expect(cautious.content).toContain('E_BASH_RISK_DENIED');
      expect(asks).toEqual([expect.objectContaining({ unresolved_paths: true, can_allow_run: false })]);

      asks.length = 0;
      perm.setLocalExecMode('all_files_approval');
      const standard = await bash.execute({ command, timeoutMs: SHELL_SUCCESS_TIMEOUT_MS }, ctx);
      expect(standard.isError, standard.content).toBeFalsy();
      expect(standard.content.replace(/\r\n/g, '\n')).toContain('first report\nsecond report');
      expect(asks).toEqual([]);

      fs.writeFileSync(path.join(dir, '.env'), 'private fixture');
      const sensitive = await bash.execute({ command: command.replace('second file.txt', '.env') }, ctx);
      expect(sensitive.isError).toBe(true);
      expect(sensitive.content).not.toContain('private fixture');
      expect(asks).toEqual([expect.objectContaining({ reasons: ['sensitive_path'] })]);
      expect(asks[0].unresolved_paths).toBeUndefined();
    } finally { bp._resetForTest(); }
  });

  it('reads a batch with run-time paths in Standard mode and still asks before a batch that can write', async () => {
    const { lt, perm } = await loadModules();
    const bp = await import('../../../src/main/model/core-agent/bash-permissions');
    const { bashTool } = await import('../../../src/core-agent/src/tools/builtin');
    const execute = vi.spyOn(bashTool, 'execute').mockResolvedValue({ content: 'accepted' });
    perm.setLocalExecMode('all_files_approval');
    await setTmpWorkspace();
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-batch-outside-'));
    fs.writeFileSync(path.join(tmpDir, 'first.txt'), 'first fixture');
    fs.writeFileSync(path.join(tmpDir, 'ordinary file.txt'), 'second fixture');
    fs.writeFileSync(path.join(outsideDir, 'external.txt'), 'outside fixture');
    fs.symlinkSync(outsideDir, path.join(tmpDir, 'external'), 'junction');
    const shell = lt.createLocalTools({ userId: 'u1', cid: 'c1', hostPlatform: 'win32' }).find(tool => tool.name === 'bash')!;
    const command = `foreach ($f in @('first.txt', 'ordinary file.txt')) { Get-Content -LiteralPath $f }`;
    const asks: any[] = [];
    bp._setBroadcastForTest((channel, info) => {
      if (channel === 'bash:permission') { asks.push(info); bp.respond(info.request_id, 'deny'); }
    });
    try {
      // The Windows permission branch can run on any host without launching PowerShell.
      const result = await shell.execute({ command }, makeCtx());
      expect(result.isError, result.content).toBeFalsy();
      expect(execute).toHaveBeenCalledOnce();
      expect(execute.mock.calls[0][0].command).toBe(command);
      expect(asks).toEqual([]);

      // Requester decision 2026-12-05: Standard mode no longer asks for a
      // read whose path is only known at run time, including a batch item
      // outside the workspace; a batch that can write still asks.
      execute.mockClear();
      for (const runtimeRead of [
        command.replace('ordinary file.txt', 'external/external.txt'),
        command.replace("'ordinary file.txt'", '$unknown'),
        command.replace("'first.txt', 'ordinary file.txt'", Array(257).fill("'first.txt'").join(',')),
      ]) {
        const read = await shell.execute({ command: runtimeRead }, makeCtx());
        expect(read.isError, runtimeRead).toBeFalsy();
      }
      expect(asks).toEqual([]);
      expect(execute).toHaveBeenCalledTimes(3);
      execute.mockClear();
      const write = command.replace('Get-Content -LiteralPath $f', 'Set-Content -LiteralPath $f -Value changed');
      const blocked = await shell.execute({ command: write }, makeCtx());
      expect(blocked.content, write).toContain('E_BASH_RISK_DENIED');
      expect(asks.at(-1)).toMatchObject({ unresolved_paths: true, can_allow_run: false });
      expect(execute).not.toHaveBeenCalled();
      expect(fs.readFileSync(path.join(outsideDir, 'external.txt'), 'utf8')).toBe('outside fixture');
    } finally {
      execute.mockRestore();
      bp._resetForTest();
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it('preserves files when runtime-computed write, move, and removal commands are denied, and reads the runtime-computed file', async () => {
    const { lt, perm } = await loadModules();
    const bashPerms = await import('../../../src/main/model/core-agent/bash-permissions');
    perm.setLocalExecMode('all_files_approval');
    await setTmpWorkspace();
    const readTarget = path.join(tmpDir, 'dynamic-read.txt');
    const writeTarget = path.join(tmpDir, 'dynamic-write.txt');
    const moveSource = path.join(tmpDir, 'dynamic-move-source.txt');
    const moveTarget = path.join(tmpDir, 'dynamic-move-target.txt');
    const removeTarget = path.join(tmpDir, 'dynamic-remove.txt');
    fs.writeFileSync(readTarget, 'must not be read');
    fs.writeFileSync(moveSource, 'must not move');
    fs.writeFileSync(removeTarget, 'must not remove');
    const bash = lt.createLocalTools({ userId: 'u1', cid: 'c1' }).find((t) => t.name === 'bash')!;
    const commands = process.platform === 'win32'
      ? [
          '$target = Join-Path ((Get-Item -LiteralPath ".").FullName) "dynamic-read.txt"; Get-Content -LiteralPath "$target"',
          '$target = Join-Path ((Get-Item -LiteralPath ".").FullName) "dynamic-write.txt"; Set-Content -LiteralPath "$target" -Value blocked',
          '$target = Join-Path ((Get-Item -LiteralPath ".").FullName) "dynamic-move-target.txt"; Move-Item -LiteralPath "dynamic-move-source.txt" -Destination "$target"',
          '$target = Join-Path ((Get-Item -LiteralPath ".").FullName) "dynamic-remove.txt"; Remove-Item -Force -LiteralPath "$target"',
        ]
      : [
          'target="$(cd . && pwd)/dynamic-read.txt"; cat "$target"',
          'target="$(cd . && pwd)/dynamic-write.txt"; printf blocked > "$target"',
          'target="$(cd . && pwd)/dynamic-move-target.txt"; mv "dynamic-move-source.txt" "$target"',
          'target="$(cd . && pwd)/dynamic-remove.txt"; rm -f "$target"',
        ];
    bashPerms._setBroadcastForTest((_channel: string, info: any) => {
      expect(info.unresolved_paths).toBe(true);
      expect(info.can_allow_run).toBe(false);
      bashPerms.respond(info.request_id, 'deny');
    });
    try {
      // Requester decision 2026-12-05: Standard mode runs a read whose path is
      // only known at run time; every other runtime-computed target still asks.
      const [readCommand, ...deniedCommands] = commands;
      const read = await bash.execute({ command: readCommand, timeoutMs: SHELL_SUCCESS_TIMEOUT_MS }, makeCtx());
      expect(read.isError, `command=${readCommand} content=${read.content}`).toBeFalsy();
      expect(read.content).toContain('must not be read');
      for (const command of deniedCommands) {
        const res = await bash.execute({ command, timeoutMs: SHELL_SUCCESS_TIMEOUT_MS }, makeCtx());
        expect(res.isError, `command=${command} content=${res.content}`).toBe(true);
        expect(res.content).toContain('E_BASH_RISK_DENIED');
      }
      expect(fs.readFileSync(readTarget, 'utf8')).toBe('must not be read');
      expect(fs.existsSync(writeTarget)).toBe(false);
      expect(fs.readFileSync(moveSource, 'utf8')).toBe('must not move');
      expect(fs.existsSync(moveTarget)).toBe(false);
      expect(fs.readFileSync(removeTarget, 'utf8')).toBe('must not remove');
    } finally {
      bashPerms._setBroadcastForTest(null);
    }
  });

  it.each(['workspace_approval', 'all_files_approval'] as const)(
    'executes computed paths, multi-statement loops and pipelines once after approval in %s',
    async (mode) => {
      const { lt, perm } = await loadModules();
      const bp = await import('../../../src/main/model/core-agent/bash-permissions');
      perm.setLocalExecMode(mode);
      await setTmpWorkspace();
      fs.writeFileSync(path.join(tmpDir, 'input.txt'), 'input-bytes\n');
      let request: any;
      bp._setBroadcastForTest((_channel: string, info: any) => { request = info; });
      const command = process.platform === 'win32'
        ? '$target = $(Add-Content -LiteralPath "count.txt" -Value once; Join-Path (Get-Location) "result.txt"); foreach ($f in (Get-ChildItem -Name "input*.txt")) { Get-Content -LiteralPath "$f" | Out-String | Add-Content -LiteralPath "$target"; Add-Content -LiteralPath "$target" -Value done }'
        : 'target="$(printf once >> count.txt; pwd)/result.txt"; for f in input*.txt; do cat "$f" | cat >> "$target"; printf done >> "$target"; done';
      const bash = lt.createLocalTools({ userId: 'u1', cid: 'c1' }).find(t => t.name === 'bash')!;
      try {
        const execution = bash.execute({ command, timeoutMs: SHELL_SUCCESS_TIMEOUT_MS }, makeCtx());
        await vi.waitFor(() => expect(request?.unresolved_paths).toBe(true));
        expect(request.can_allow_run).toBe(false);
        // Preflight must not evaluate substitutions or partially run the script.
        expect(fs.existsSync(path.join(tmpDir, 'count.txt'))).toBe(false);
        expect(fs.existsSync(path.join(tmpDir, 'result.txt'))).toBe(false);
        bp.respond(request.request_id, 'allow_once');
        const result = await execution;
        expect(result.isError, result.content).toBeFalsy();
        expect(fs.readFileSync(path.join(tmpDir, 'count.txt'), 'utf8').trim()).toBe('once');
        const output = fs.readFileSync(path.join(tmpDir, 'result.txt'), 'utf8');
        expect(output).toContain('input-bytes');
        expect(output).toContain('done');
        expect(fs.readFileSync(path.join(tmpDir, 'input.txt'), 'utf8')).toBe('input-bytes\n');
      } finally {
        bp._resetForTest();
      }
    },
  );

  it('checks PowerShell transfer sources and destinations before starting shell sessions', async () => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('all_files_approval');
    await setTmpWorkspace();
    fs.writeFileSync(path.join(tmpDir, 'source.txt'), 'keep source');
    const tools = lt.createLocalTools({ userId: 'u1', cid: 'c1', hostPlatform: 'win32' });
    const commands = [
      'Move-Item -LiteralPath "$source" -Destination "target.txt"',
      'Move-Item "source.txt" -Destination "$target"',
      'Copy-Item "source.txt" "$target" -ErrorAction Stop',
    ];
    // Requester decision 2026-12-05: a copy only reads its run-time source,
    // so Standard mode starts it; the destination is still checked.
    const { bashTool } = await import('../../../src/core-agent/src/tools/builtin');
    const execute = vi.spyOn(bashTool, 'execute').mockResolvedValue({ content: 'copied' });
    try {
      const copy = await tools.find((candidate) => candidate.name === 'bash')!
        .execute({ command: 'Copy-Item -Destination "target.txt" -Path "$source"' }, makeCtx());
      expect(copy.isError, String(copy.content)).toBeFalsy();
      expect(execute).toHaveBeenCalledOnce();
    } finally { execute.mockRestore(); }
    for (const name of ['bash']) {
      const tool = tools.find((candidate) => candidate.name === name)!;
      for (const command of commands) {
        const result = await tool.execute({ command }, makeCtx());
        expect(result.isError, `${name}: ${command}`).toBe(true);
        expect(result.content).toContain('E_BASH_RISK_DENIED');
      }
    }
    const interactive = tools.find((tool) => tool.name === 'interactive_cli')!;
    const result = await interactive.execute({ action: 'start', command: commands[0] }, makeCtx());
    expect(result.isError).toBe(true);
    expect(result.content).toContain('E_BASH_RISK_DENIED');
    expect(fs.readFileSync(path.join(tmpDir, 'source.txt'), 'utf8')).toBe('keep source');
    expect(fs.existsSync(path.join(tmpDir, 'target.txt'))).toBe(false);
  });

  it.runIf(process.platform === 'win32').each([
    ['Copy-Item -LiteralPath "source file.txt" -Destination "target file.txt" -ErrorAction Stop', true],
    ['Copy-Item -Destination:"target file.txt" "source file.txt" -Force', true],
    ['Move-Item -PATH "source file.txt" "target file.txt" -ERRORACTION Stop', false],
    ['Move-Item "source file.txt" -Destination "target file.txt" -Force', false],
  ] as const)('executes a literal PowerShell transfer without a removal prompt: %s', async (command, keepsSource) => {
    const { lt, perm } = await loadModules();
    const bp = await import('../../../src/main/model/core-agent/bash-permissions');
    perm.setLocalExecMode('all_files_approval');
    await setTmpWorkspace();
    const asked: unknown[] = [];
    bp._setBroadcastForTest((_channel: string, payload: any) => {
      asked.push(payload);
      bp.respond(payload.request_id, 'deny');
    });
    try {
      const source = path.join(tmpDir, 'source file.txt');
      fs.writeFileSync(source, 'transfer bytes');
      const bash = lt.createLocalTools({ userId: 'u1', cid: 'c1' }).find((tool) => tool.name === 'bash')!;
      const result = await bash.execute({ command, timeoutMs: SHELL_SUCCESS_TIMEOUT_MS }, makeCtx());
      expect(result.isError, result.content).toBeFalsy();
      expect(fs.readFileSync(path.join(tmpDir, 'target file.txt'), 'utf8')).toBe('transfer bytes');
      expect(fs.existsSync(source)).toBe(keepsSource);
      expect(asked).toEqual([]);
    } finally {
      bp._setBroadcastForTest(null);
      bp._resetForTest();
    }
  });

  it('allows runtime-computed shell paths in all_files_auto', async () => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('all_files_auto');
    await setTmpWorkspace();
    fs.writeFileSync(path.join(tmpDir, 'dynamic-1.txt'), 'one\n');
    fs.writeFileSync(path.join(tmpDir, 'dynamic-2.txt'), 'two\n');
    const bash = lt.createLocalTools({ userId: 'u1', cid: 'c1' }).find((t) => t.name === 'bash')!;
    const command = process.platform === 'win32'
      ? '$files = Get-ChildItem -Name "dynamic-*.txt"; foreach ($f in $files) { Get-Content -LiteralPath "$f" }; $target = Join-Path (Get-Location) "dynamic-write.txt"; Set-Content -LiteralPath "$target" -Value allowed'
      : 'for f in dynamic-*.txt; do cat "$f"; done; target="$(pwd)/dynamic-write.txt"; printf allowed > "$target"';

    const res = await bash.execute({ command, timeoutMs: SHELL_SUCCESS_TIMEOUT_MS }, makeCtx());

    expect(res.isError, `content=${res.content}`).toBeFalsy();
    expect(res.content).toContain('one');
    expect(res.content).toContain('two');
    expect(fs.readFileSync(path.join(tmpDir, 'dynamic-write.txt'), 'utf8').trim()).toBe('allowed');
    expect(res.content).not.toContain('E_BASH_DYNAMIC_PATH_UNSUPPORTED');
  });

  it('reads workspace files through a finite literal shell loop', async () => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('workspace_approval');
    await setTmpWorkspace();
    for (const index of [1, 2, 3]) {
      fs.writeFileSync(path.join(tmpDir, `perf_batch_B${index}.txt`), `batch-${index}\n`);
    }
    const bash = lt.createLocalTools({ userId: 'u1', cid: 'c1' }).find((t) => t.name === 'bash')!;
    const command = process.platform === 'win32'
      ? 'foreach ($i in 1..3) { Get-Content -LiteralPath "perf_batch_B$i.txt" }'
      : 'for i in 1 2 3; do\n  cat "perf_batch_B$i.txt"\ndone';

    const res = await bash.execute({ command, timeoutMs: SHELL_SUCCESS_TIMEOUT_MS }, makeCtx());

    expect(res.isError, `content=${res.content}`).toBeFalsy();
    expect(res.content).toContain('batch-1');
    expect(res.content).toContain('batch-2');
    expect(res.content).toContain('batch-3');
  });

  it('resolves 256 literal loop values and requires approval beyond the analysis bound', async () => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('workspace_approval');
    await setTmpWorkspace();
    const bash = lt.createLocalTools({ userId: 'u1', cid: 'c1' }).find((t) => t.name === 'bash')!;
    for (let index = 1; index <= 256; index += 1) {
      fs.writeFileSync(path.join(tmpDir, `bounded-${index}.txt`), `${index}\n`);
    }
    const posixValues = Array.from({ length: 256 }, (_, index) => String(index + 1)).join(' ');
    const acceptedCommand = process.platform === 'win32'
      ? 'foreach ($i in 1..256) { Get-Content -LiteralPath "bounded-$i.txt" }'
      : `for i in ${posixValues}; do cat "bounded-$i.txt"; done`;

    const accepted = await bash.execute({
      command: acceptedCommand,
      timeoutMs: SHELL_SUCCESS_TIMEOUT_MS,
    }, makeCtx());
    expect(accepted.isError, `content=${accepted.content}`).toBeFalsy();
    expect(accepted.content).toMatch(/(?:^|\n)1\r?(?:\n|$)/);
    expect(accepted.content).toMatch(/(?:^|\n)256\r?(?:\n|$)/);

    const rejectedCommand = process.platform === 'win32'
      ? 'foreach ($i in 1..257) { Get-Content -LiteralPath "bounded-$i.txt" }'
      : `for i in ${posixValues} 257; do cat "bounded-$i.txt"; done`;
    const rejected = await bash.execute({ command: rejectedCommand, timeoutMs: 5000 }, makeCtx());
    expect(rejected.isError).toBe(true);
    expect(rejected.content).toContain('E_BASH_RISK_DENIED');
  });

  it('checks every finite loop expansion against the workspace boundary', async () => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('workspace_approval');
    await setTmpWorkspace();
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-bash-loop-outside-'));
    try {
      const bash = lt.createLocalTools({ userId: 'u1', cid: 'c1' }).find((t) => t.name === 'bash')!;
      const command = process.platform === 'win32'
        ? `foreach ($i in 1..2) { Get-Content -LiteralPath "${outsideDir.replace(/`/g, '``')}\\outside-$i.txt" }`
        : `for i in 1 2; do cat "${outsideDir}/outside-$i.txt"; done`;

      const res = await bash.execute({ command, timeoutMs: 5000 }, makeCtx());

      expect(res.isError).toBe(true);
      expect(res.content).toContain('E_BASH_READ_PATH_OUT_OF_SCOPE');
      expect(res.content).not.toContain('E_BASH_DYNAMIC_PATH_UNSUPPORTED');

      if (process.platform !== 'win32') {
        const windowsBash = lt.createLocalTools({
          userId: 'u1',
          cid: 'c1',
          hostPlatform: 'win32',
        }).find((t) => t.name === 'bash')!;
        const windowsRes = await windowsBash.execute({
          command: `foreach ($i in 1..2) { Get-Content -LiteralPath "${outsideDir}/outside-$i.txt" }`,
          timeoutMs: 5000,
        }, makeCtx());
        expect(windowsRes.isError).toBe(true);
        expect(windowsRes.content).toContain('E_BASH_READ_PATH_OUT_OF_SCOPE');
        expect(windowsRes.content).not.toContain('E_BASH_DYNAMIC_PATH_UNSUPPORTED');
      }
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it('requires approval for runtime loop values and multi-command loop bodies', async () => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('workspace_approval');
    await setTmpWorkspace();
    const bash = lt.createLocalTools({ userId: 'u1', cid: 'c1' }).find((t) => t.name === 'bash')!;
    const command = process.platform === 'win32'
      ? 'foreach ($i in (Get-ChildItem).Name) { Get-Content -LiteralPath "perf_batch_B$i.txt" }'
      : 'for i in "$UNKNOWN_BATCH_INDEX"; do cat "perf_batch_B$i.txt"; done';

    const res = await bash.execute({ command, timeoutMs: 5000 }, makeCtx());

    expect(res.isError).toBe(true);
    expect(res.content).toContain('E_BASH_RISK_DENIED');
    expect(res.content).not.toContain('all-files access mode');

    const multiCommandLoop = process.platform === 'win32'
      ? 'foreach ($i in 1..2) { Write-Output $i; Get-Content -LiteralPath "perf_batch_B$i.txt" }'
      : 'for i in 1 2; do true; cat "perf_batch_B$i.txt"; done';
    const multiCommandRes = await bash.execute({ command: multiCommandLoop, timeoutMs: 5000 }, makeCtx());
    expect(multiCommandRes.isError).toBe(true);
    expect(multiCommandRes.content).toContain('E_BASH_RISK_DENIED');
  });

  it('does not parse JavaScript inside a POSIX heredoc as shell redirections', async () => {
    if (process.platform === 'win32') return;
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('all_files_auto');
    await setTmpWorkspace();
    const bash = lt.createLocalTools({ userId: 'u1', cid: 'c1' }).find((t) => t.name === 'bash')!;
    const command = `${JSON.stringify(TEST_NODE)} <<'EOF'\nconst stem = s => s.replace(/\\.md$/, '');\nconsole.log(stem('note.md'));\nEOF`;
    const res = await bash.execute({ command, timeoutMs: SHELL_SUCCESS_TIMEOUT_MS }, makeCtx());
    expect(res.isError, `content=${res.content}`).toBeFalsy();
    expect(res.content).toContain('note');
    expect(res.content).not.toContain('E_BASH_DYNAMIC_PATH_UNSUPPORTED');
  });

  it('masks quoted, unquoted, tab-stripped, and multiple POSIX heredoc payloads', async () => {
    if (process.platform === 'win32') return;
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('all_files_auto');
    await setTmpWorkspace();
    const bash = lt.createLocalTools({ userId: 'u1', cid: 'c1' }).find((t) => t.name === 'bash')!;
    const command = "cat <<FIRST <<-'SECOND'\nconst one = s => s.replace(/\\.md$/, '');\nFIRST\n\tconst two = s => s.replace(/\\.md$/, '');\n\tSECOND";
    const res = await bash.execute({ command, timeoutMs: SHELL_SUCCESS_TIMEOUT_MS }, makeCtx());
    expect(res.isError, `content=${res.content}`).toBeFalsy();
    expect(res.content).toContain('const two');
    expect(res.content).not.toContain('E_BASH_DYNAMIC_PATH_UNSUPPORTED');
  });

  it.each(['all_files_approval', 'all_files_auto'] as const)(
    'resolves literal path assignments completed before a later command in %s mode', async (mode) => {
      const { lt, perm } = await loadModules();
      perm.setLocalExecMode(mode);
      await setTmpWorkspace();
      const file = path.join(tmpDir, 'assigned-path.txt');
      fs.writeFileSync(file, 'literal assignment ok');
      const bash = lt.createLocalTools({ userId: 'u1', cid: 'c1' }).find((t) => t.name === 'bash')!;
      const command = process.platform === 'win32'
        ? `$ROOT = ${JSON.stringify(tmpDir)}; Get-Content -LiteralPath "$ROOT\\assigned-path.txt"`
        : `ROOT=${JSON.stringify(tmpDir)}; cat "$ROOT/assigned-path.txt"`;
      const res = await bash.execute({ command, timeoutMs: SHELL_SUCCESS_TIMEOUT_MS }, makeCtx());
      expect(res.isError, `content=${res.content}`).toBeFalsy();
      expect(res.content).toContain('literal assignment ok');
    },
  );

  it.each(POWERSHELL_PATH_ASSIGNMENTS)('resolves PowerShell literal assignments: $label', async (fixture) => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('workspace_approval');
    await setTmpWorkspace();
    const { bashTool } = await import('../../../src/core-agent/src/tools/builtin');
    const coreTool = fixture.tool === 'bash' ? bashTool : processSessionTool;
    const execute = vi.spyOn(coreTool, 'execute').mockResolvedValue({ content: 'shell accepted' });
    try {
      const target = path.join(tmpDir, "字体 script's output.txt");
      const literal = powershellPathLiteral(fixture.relative ? path.relative(tmpDir, target) : target, fixture.quote);
      const command = `${fixture.variable}${fixture.spacing}${literal}${fixture.separator}Set-Content -LiteralPath ${fixture.reference} -Value ok`;
      const tool = lt.createLocalTools({ userId: 'u1', cid: 'c1', hostPlatform: 'win32' }).find((candidate) => candidate.name === fixture.tool)!;
      const input = fixture.tool === 'bash' ? { command } : { action: 'start', command };
      const result = await tool.execute(input, makeCtx());
      expect(result.isError, result.content).toBeFalsy();
      expect(execute).toHaveBeenCalledOnce();
      expect(execute.mock.calls[0][0].command).toBe(command);
    } finally {
      execute.mockRestore();
    }
  });

  it.each([
    '$script=$unknown',
    '$script=Get-Location',
    '$script="safe.txt" + $unknown',
    '$script="escaped`npath"',
    '$script="prefix-$unknown"',
    '$script+="suffix"',
    '$script += "suffix"',
    '$script++',
    '$script="safe.txt" | Write-Output',
  ])('invalidates a prior PowerShell path before an unresolved reassignment: %s', async (assignment) => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('workspace_approval');
    await setTmpWorkspace();
    const { bashTool } = await import('../../../src/core-agent/src/tools/builtin');
    const execute = vi.spyOn(bashTool, 'execute').mockResolvedValue({ content: 'must not execute' });
    const target = path.join(tmpDir, 'preserved.txt');
    fs.writeFileSync(target, 'preserve original');
    try {
      const bash = lt.createLocalTools({ userId: 'u1', cid: 'c1', hostPlatform: 'win32' }).find((tool) => tool.name === 'bash')!;
      const result = await bash.execute({
        command: `$script = '${target}'; ${assignment}; Set-Content -LiteralPath $script -Value changed`,
      }, makeCtx());
      expect(result.isError).toBe(true);
      expect(result.content).toContain('E_BASH_RISK_DENIED');
      expect(execute).not.toHaveBeenCalled();
      expect(fs.readFileSync(target, 'utf8')).toBe('preserve original');
    } finally {
      execute.mockRestore();
    }
  });

  it('checks the latest compact PowerShell assignment against workspace scope before bash executes', async () => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('workspace_approval');
    await setTmpWorkspace();
    const { bashTool } = await import('../../../src/core-agent/src/tools/builtin');
    const { processSessionTool } = await import('../../../src/core-agent/src/tools/process-session');
    const execute = vi.spyOn(bashTool, 'execute').mockResolvedValue({ content: 'must not execute' });
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-ps-assigned-outside-'));
    const outside = path.join(outsideDir, 'blocked.txt');
    try {
      const tools = lt.createLocalTools({ userId: 'u1', cid: 'c1', hostPlatform: 'win32' });
      for (const name of ['bash']) {
        const result = await tools.find((tool) => tool.name === name)!.execute({
          command: `$script = '${path.join(tmpDir, 'safe.txt')}'; $SCRIPT='${outside}'; Set-Content -LiteralPath $script -Value nope`,
        }, makeCtx());
        expect(result.isError).toBe(true);
        expect(result.content).toContain('E_BASH_PATH_OUT_OF_SCOPE');
        expect(fs.existsSync(outside)).toBe(false);
        expect(fs.existsSync(path.join(tmpDir, 'safe.txt'))).toBe(false);
      }
      expect(execute).not.toHaveBeenCalled();
    } finally {
      execute.mockRestore();
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it.each([
    ['win32', "'$script=\"safe.txt\"'; Set-Content -LiteralPath $script -Value nope"],
    ['win32', "'$script' = 'safe.txt'; Set-Content -LiteralPath $script -Value nope"],
    ['darwin', '$script="safe.txt"; cat "$script"'],
  ] as const)('does not resolve quoted assignment text or foreign shell syntax on %s: %s', async (hostPlatform, command) => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('workspace_approval');
    await setTmpWorkspace();
    const { bashTool } = await import('../../../src/core-agent/src/tools/builtin');
    const execute = vi.spyOn(bashTool, 'execute').mockResolvedValue({ content: 'must not execute' });
    try {
      const bash = lt.createLocalTools({ userId: 'u1', cid: 'c1', hostPlatform }).find((tool) => tool.name === 'bash')!;
      const result = await bash.execute({ command }, makeCtx());
      expect(result.isError).toBe(true);
      expect(result.content).toContain('E_BASH_RISK_DENIED');
      expect(execute).not.toHaveBeenCalled();
    } finally {
      execute.mockRestore();
    }
  });

  it.runIf(process.platform === 'win32').each(POWERSHELL_PATH_ASSIGNMENTS)('executes native PowerShell path assignment: $label', async (fixture) => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('workspace_approval');
    await setTmpWorkspace();
    const cwd = path.join(tmpDir, '工作区 with spaces');
    const first = path.join(cwd, 'unchanged.txt');
    const target = path.join(cwd, '子目录', "字体 script's output.txt");
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(first, 'preserve original');
    const literal = powershellPathLiteral(fixture.relative ? path.relative(cwd, target) : target, fixture.quote);
    const command = `$ErrorActionPreference = 'Stop'; ${fixture.variable} = ${powershellPathLiteral(first, "'")}${fixture.separator}${fixture.variable}${fixture.spacing}${literal}${fixture.separator}Set-Content -LiteralPath ${fixture.reference} -Value 'literal assignment ok' -Encoding utf8; Get-Content -LiteralPath ${fixture.reference}`;
    const tool = lt.createLocalTools({ userId: 'u1', cid: 'c1' }).find((candidate) => candidate.name === fixture.tool)!;
    const ctx = { ...makeCtx(), workingDir: cwd };
    let sessionId: string | undefined;
    try {
      if (fixture.tool === 'bash') {
        const result = await tool.execute({ command, timeoutMs: SHELL_SUCCESS_TIMEOUT_MS }, ctx);
        expect(result.isError, result.content).toBeFalsy();
        expect(result.observations?.execution).toMatchObject({ status: 'succeeded', exitCode: 0 });
        expect(result.content).not.toContain('<stderr>');
        expect(result.content).toContain('literal assignment ok');
      } else {
        let result = await tool.execute({ action: 'start', command }, ctx);
        expect(result.isError, result.content).toBeFalsy();
        let payload = JSON.parse(result.content);
        sessionId = payload.session_id;
        expect(sessionId).toBeTruthy();
        const deadline = Date.now() + SHELL_SUCCESS_TIMEOUT_MS;
        while (payload.status === 'running' && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 100));
          result = await tool.execute({ action: 'read', session_id: sessionId }, ctx);
          expect(result.isError, result.content).toBeFalsy();
          payload = JSON.parse(result.content);
        }
        expect(payload).toMatchObject({ status: 'exited', exit_code: 0 });
        expect(payload.output.trim()).toBe('literal assignment ok');
      }
      expect(fs.readFileSync(target, 'utf8').replace(/^\uFEFF/, '').trim()).toBe('literal assignment ok');
      expect(fs.readFileSync(first, 'utf8')).toBe('preserve original');
      expect(fs.readdirSync(path.dirname(target))).toEqual([path.basename(target)]);
    } finally {
      if (sessionId) {
        try { await tool.execute({ action: 'stop', session_id: sessionId }, ctx); }
        finally {
          const sessions = await import('../../../src/core-agent/src/tools/process-session');
          await sessions._resetProcessSessionsForTest();
        }
      }
    }
  });

  it.runIf(process.platform === 'win32').each(['computed', 'compound', 'outside'] as const)(
    'blocks native PowerShell %s reassignment before any command can change files', async (kind) => {
      const { lt, perm } = await loadModules();
      perm.setLocalExecMode('workspace_approval');
      await setTmpWorkspace();
      const workspace = path.join(tmpDir, 'workspace');
      const sibling = path.join(tmpDir, 'workspace-other');
      fs.mkdirSync(workspace);
      fs.mkdirSync(sibling);
      const ws = await import('../../../src/main/features/user_workspace');
      expect(ws.setWorkspacePath('u1', workspace).ok).toBe(true);
      const original = path.join(workspace, 'original.txt');
      const compound = original + '.other';
      const outside = path.join(sibling, 'outside.txt');
      const marker = path.join(workspace, 'must-not-start.txt');
      for (const file of [original, compound, outside]) fs.writeFileSync(file, 'preserve original');
      const assignment = kind === 'computed'
        ? "$script=Join-Path (Get-Location) 'original.txt'"
        : kind === 'compound'
          ? "$script+='.other'"
          : `$SCRIPT=${powershellPathLiteral(path.relative(workspace, outside), "'")}`;
      const command = `Set-Content -LiteralPath ${powershellPathLiteral(marker, "'")} -Value started; $script=${powershellPathLiteral(original, "'")}; ${assignment}; Set-Content -LiteralPath $script -Value changed`;
      const tools = lt.createLocalTools({ userId: 'u1', cid: 'c1' });
      try {
        for (const name of ['bash']) {
          const input = { command };
          const result = await tools.find((tool) => tool.name === name)!.execute(input, { ...makeCtx(), workingDir: workspace });
          expect(result.isError).toBe(true);
          expect(result.content).toContain(kind === 'outside' ? 'E_BASH_PATH_OUT_OF_SCOPE' : 'E_BASH_RISK_DENIED');
          expect(fs.existsSync(marker)).toBe(false);
          for (const file of [original, compound, outside]) expect(fs.readFileSync(file, 'utf8')).toBe('preserve original');
        }
      } finally {
        const sessions = await import('../../../src/core-agent/src/tools/process-session');
        await sessions._resetProcessSessionsForTest();
      }
    },
  );

  it.runIf(process.platform === 'win32')('blocks unapproved computed PowerShell writes and permits explicit workspace targets', async () => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('workspace_approval');
    await setTmpWorkspace();
    const target = path.join(tmpDir, 'recovered output.txt');
    const marker = path.join(tmpDir, 'blocked-command-started.txt');
    const bash = lt.createLocalTools({ userId: 'u1', cid: 'c1' }).find((tool) => tool.name === 'bash')!;
    const blocked = await bash.execute({
      command: `Set-Content -LiteralPath ${powershellPathLiteral(marker, "'")} -Value started; $script=Join-Path (Get-Location) 'recovered output.txt'; Set-Content -LiteralPath $script -Value wrong`,
    }, makeCtx());
    expect(blocked.isError).toBe(true);
    expect(blocked.content).toContain('E_BASH_RISK_DENIED');
    expect(fs.existsSync(marker)).toBe(false);
    expect(fs.existsSync(target)).toBe(false);
    const recovered = await bash.execute({
      command: `$ErrorActionPreference = 'Stop'; Set-Content -LiteralPath ${powershellPathLiteral(target, "'")} -Value recovered -Encoding utf8`,
      timeoutMs: SHELL_SUCCESS_TIMEOUT_MS,
    }, makeCtx());
    expect(recovered.isError, recovered.content).toBeFalsy();
    expect(recovered.observations?.execution).toMatchObject({ status: 'succeeded', exitCode: 0 });
    expect(recovered.content).not.toContain('<stderr>');
    expect(fs.readFileSync(target, 'utf8').replace(/^\uFEFF/, '').trim()).toBe('recovered');
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('still blocks a literal-assigned path when its resolved target is outside scope', async () => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('workspace_approval');
    await setTmpWorkspace();
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-bash-assigned-outside-'));
    const outside = path.join(outsideDir, 'blocked.txt');
    try {
      const bash = lt.createLocalTools({ userId: 'u1', cid: 'c1' }).find((t) => t.name === 'bash')!;
      const command = process.platform === 'win32'
        ? `$TARGET = ${JSON.stringify(outside)}; Set-Content -LiteralPath "$TARGET" -Value nope`
        : `TARGET=${JSON.stringify(outside)}; printf nope > "$TARGET"`;
      const res = await bash.execute({ command, timeoutMs: 5000 }, makeCtx());
      expect(res.isError).toBe(true);
      expect(res.content).toContain('E_BASH_PATH_OUT_OF_SCOPE');
      expect(fs.existsSync(outside)).toBe(false);
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it('recognizes the PowerShell null sink and known profile environment paths', async () => {
    if (process.platform !== 'win32') return;
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('all_files_auto');
    await setTmpWorkspace();
    const bash = lt.createLocalTools({ userId: 'u1', cid: 'c1' }).find((t) => t.name === 'bash')!;
    const res = await bash.execute({
      command: 'Write-Output ignored > $null; Get-ChildItem "$env:USERPROFILE" | Out-Null; Write-Output ok',
      timeoutMs: SHELL_SUCCESS_TIMEOUT_MS,
    }, makeCtx({ USERPROFILE: tmpDir }));
    expect(res.isError, `content=${res.content}`).toBeFalsy();
    expect(res.content).toContain('ok');
    expect(res.content).not.toContain('E_BASH_DYNAMIC_PATH_UNSUPPORTED');
  });

  it('resolves the Orkas output manifest before the execution wrapper injects it', async () => {
    if (process.platform === 'win32') return;
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('all_files_auto');
    await setTmpWorkspace();
    const bash = lt.createLocalTools({ userId: 'u1', cid: 'c1' }).find((t) => t.name === 'bash')!;
    const res = await bash.execute({
      command: 'printf "%s\\n" "missing-output.txt" >> "$ORKAS_OUTPUT_MANIFEST"',
      timeoutMs: SHELL_SUCCESS_TIMEOUT_MS,
    }, makeCtx());
    expect(res.isError, `content=${res.content}`).toBeFalsy();
    expect(res.content).not.toContain('E_BASH_DYNAMIC_PATH_UNSUPPORTED');
    expect(fs.existsSync(path.join(tmpDir, '.orkas-output-manifest'))).toBe(false);
  });

  it('still guards a real redirection attached to a heredoc command', async () => {
    if (process.platform === 'win32') return;
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('workspace_approval');
    await setTmpWorkspace();
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-bash-heredoc-outside-'));
    const outside = path.join(outsideDir, 'blocked.txt');
    try {
      const bash = lt.createLocalTools({ userId: 'u1', cid: 'c1' }).find((t) => t.name === 'bash')!;
      const command = `${JSON.stringify(TEST_NODE)} > ${JSON.stringify(outside)} <<'EOF'\nconsole.log('blocked');\nEOF`;
      const res = await bash.execute({ command, timeoutMs: 5000 }, makeCtx());
      expect(res.isError).toBe(true);
      expect(res.content).toContain('E_BASH_PATH_OUT_OF_SCOPE');
      expect(fs.existsSync(outside)).toBe(false);

      const shellPayload = `bash <<'EOF'\nprintf nope > ${JSON.stringify(outside)}\nEOF`;
      const shellRes = await bash.execute({ command: shellPayload, timeoutMs: 5000 }, makeCtx());
      expect(shellRes.isError).toBe(true);
      expect(shellRes.content).toContain('E_BASH_PATH_OUT_OF_SCOPE');
      expect(fs.existsSync(outside)).toBe(false);
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it('does not confuse arithmetic shifts with heredoc openers', async () => {
    if (process.platform === 'win32') return;
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('workspace_approval');
    await setTmpWorkspace();
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-bash-arithmetic-outside-'));
    const outside = path.join(outsideDir, 'blocked.txt');
    try {
      const bash = lt.createLocalTools({ userId: 'u1', cid: 'c1' }).find((t) => t.name === 'bash')!;
      const command = `echo $((1 << 2))\nprintf nope > ${JSON.stringify(outside)}`;
      const res = await bash.execute({ command, timeoutMs: 5000 }, makeCtx());
      expect(res.isError).toBe(true);
      expect(res.content).toContain('E_BASH_PATH_OUT_OF_SCOPE');
      expect(fs.existsSync(outside)).toBe(false);
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it('blocks interpreter-internal writes outside the writable scope on macOS', async () => {
    if (process.platform !== 'darwin' || !fs.existsSync('/usr/bin/sandbox-exec')) return;
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('workspace_approval');
    await setTmpWorkspace();
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-bash-internal-outside-'));
    const outside = path.join(outsideDir, 'blocked.txt');
    try {
      const bash = lt.createLocalTools({ userId: 'u1', cid: 'c1', agentId: 'a1' }).find((t) => t.name === 'bash')!;
      const script = `require('node:fs').writeFileSync(${JSON.stringify(outside)}, 'blocked')`;
      const commands = [
        testNodeCommand(script),
        `${JSON.stringify(TEST_NODE)} <<'EOF'\n${script}\nEOF`,
      ];
      for (const command of commands) {
        const res = await bash.execute({ command, timeoutMs: 5000 }, makeCtx());
        expect(res.isError).toBe(true);
        expect(fs.existsSync(outside)).toBe(false);
      }
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });
});

describe('local-tools › interactive_cli lifecycle', () => {
  function toolByName(tools: any[], name: string): any {
    const tool = tools.find((t) => t.name === name);
    if (!tool) throw new Error(`${name} tool missing`);
    return tool;
  }

  function parseToolJson(res: any): any {
    if (res.isError) throw new Error(String(res.content || 'tool failed'));
    return JSON.parse(String(res.content || '{}'));
  }

  async function acknowledgeVisibleInputPanel() {
    const sessions = await import('../../../src/main/model/core-agent/interactive-cli-sessions');
    sessions._setInteractiveCliBroadcastForTest((_channel, payload) => {
      const event = payload as Record<string, unknown>;
      if (event.type === 'panel_state_request') {
        sessions.reportInteractiveCliPanelState('u1', 'c1', String(event.session_id), event.request_id, 'available');
      }
    });
  }

  it('rejects an unknown action without starting the supplied command', async () => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('all_files_auto');
    const marker = path.join(tmpDir, 'interactive-must-not-run.txt');
    const command = testNodeCommand(
      `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'spawned')`,
    );
    const interactive = toolByName(lt.createLocalTools({ userId: 'u1' }), 'interactive_cli');

    const result = await interactive.execute({ action: 'unknown', command }, makeCtx());

    expect(result).toMatchObject({ isError: true });
    expect(result.content).toContain('E_BAD_INPUT');
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(fs.existsSync(marker)).toBe(false);
  });

  it.each([
    { label: 'omitted', selector: {} },
    { label: 'null', selector: { session_id: null } },
    { label: 'empty', selector: { session_id: '' } },
    { label: 'whitespace', selector: { session_id: ' \t\n' } },
  ])('starts one live session with a $label selector, sends stdin, and reads child output', async ({ selector }) => {
    const { lt, perm } = await loadModules();
    const sessions = await import('../../../src/main/model/core-agent/interactive-cli-sessions');
    perm.setLocalExecMode('all_files_auto');
    const tools = lt.createLocalTools({ userId: 'u1', cid: 'c1', agentId: 'a1' });
    const interactive = toolByName(tools, 'interactive_cli');
    const script = "process.stdout.write('Enter verification code: '); process.stdin.once('data', d => { process.stdout.write('got:' + d.toString().trim()); process.exit(0); });";
    const command = testNodeCommand(script);

    const startResult = await interactive.execute({
      action: 'start',
      command,
      max_lifetime_ms: 30000,
      ...selector,
    }, makeCtx());
    const started = parseToolJson(startResult);
    expect(started.session_id).toMatch(/[0-9a-f-]{20,}/i);
    expect(sessions.listInteractiveCliSessions('u1').map(s => s.session_id)).toEqual([started.session_id]);
    expect(started.ignored_fields).toEqual('session_id' in selector ? ['session_id'] : undefined);
    expect(String(started.output)).toContain('verification code');
    expect(started.prompt_kind).toBe('auth_code');
    expect(started.panel_state).toBe('unknown');
    expect(startResult.endTurn).toBeUndefined();

    const waitingRead = await interactive.execute({ action: 'read', session_id: started.session_id }, makeCtx());
    expect(parseToolJson(waitingRead)).toMatchObject({ panel_state: 'unknown', user_action_required: true });
    expect(waitingRead.endTurn).toBeUndefined();

    const sent = parseToolJson(await interactive.execute({
      action: 'send',
      session_id: started.session_id,
      input: 'abc-123',
    }, makeCtx()));
    expect(sent.sent).toBe(true);

    let latest: any = null;
    for (let i = 0; i < 20; i++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      latest = parseToolJson(await interactive.execute({ action: 'read', session_id: started.session_id }, makeCtx()));
      if (String(latest.output || '').includes('got:abc-123')) break;
    }
    expect(String(latest.output)).toContain('got:abc-123');
    expect(['running', 'exited']).toContain(latest.status);

    await interactive.execute({ action: 'close', session_id: started.session_id, force: true, reason: 'test cleanup' }, makeCtx());
  }, 10000);

  it('rejects conflicting start selectors without starting or changing a live session', async () => {
    const { lt, perm } = await loadModules();
    const sessions = await import('../../../src/main/model/core-agent/interactive-cli-sessions');
    perm.setLocalExecMode('all_files_auto');
    const interactive = toolByName(lt.createLocalTools({ userId: 'u1', cid: 'c1' }), 'interactive_cli');
    const command = testNodeCommand("process.stdout.write('ready'); process.stdin.resume();");
    const existingResult = await interactive.execute({ action: 'start', command }, makeCtx());
    const existing = parseToolJson(existingResult);
    expect(existing).toMatchObject({ status: 'running', user_action_required: false });
    expect(existingResult.endTurn).toBeUndefined();

    for (const sessionId of [existing.session_id, ` ${existing.session_id} `]) {
      const result = await interactive.execute({ action: 'start', command, session_id: sessionId }, makeCtx());
      expect(result).toMatchObject({ isError: true });
      expect(result.content).toContain('E_BAD_INPUT');
      expect(result.content).toContain('Use read or send to continue an existing session.');
      expect(result.content).not.toContain('session_id omitted');
      expect(result.content).not.toContain(existing.session_id);
      expect(sessions.listInteractiveCliSessions('u1').map(s => s.session_id)).toEqual([existing.session_id]);
    }

    expect(parseToolJson(await interactive.execute({
      action: 'read', session_id: existing.session_id,
    }, makeCtx()))).toMatchObject({ status: 'running', output: 'ready' });
  }, 10000);

  it('explains how to correct an invalid start selector before any launch', async () => {
    const { lt, perm } = await loadModules();
    const sessions = await import('../../../src/main/model/core-agent/interactive-cli-sessions');
    perm.setLocalExecMode('all_files_auto');
    const interactive = toolByName(lt.createLocalTools({ userId: 'u1', cid: 'c1' }), 'interactive_cli');
    const command = testNodeCommand("process.stdout.write('ready'); process.stdin.resume();");
    const input = { action: 'start', command };
    for (const sessionId of [0, false, [], {}]) {
      const result = await interactive.execute({ ...input, session_id: sessionId }, makeCtx());
      expect(result).toMatchObject({ isError: true });
      expect(JSON.parse(result.content)).toMatchObject({
        code: 'E_BAD_INPUT',
        issues: [{ field: 'session_id', reason: 'invalid_type', expected: 'Omit session_id for start.' }],
        command_started: false,
        session_created: false,
      });
      expect(result.content).toContain('The command did not run and no session was created.');
      expect(result.content).toContain('keep the same command and call interactive_cli(start) once with session_id omitted');
      expect(sessions.listInteractiveCliSessions('u1')).toEqual([]);
    }
    const multipleErrors = await interactive.execute({ ...input, session_id: 7, unknown_option: true }, makeCtx());
    expect(multipleErrors).toMatchObject({ isError: true });
    expect(multipleErrors.content).toContain('session_id, unknown_option');
    expect(multipleErrors.content).not.toContain('session_id omitted');
    expect(sessions.listInteractiveCliSessions('u1')).toEqual([]);
    const corrected = parseToolJson(await interactive.execute(input, makeCtx()));
    expect(corrected).toMatchObject({ status: 'running', output: 'ready' });
    expect(sessions.listInteractiveCliSessions('u1').map(s => s.session_id)).toEqual([corrected.session_id]);
  }, 10000);

  it.runIf(process.platform !== 'win32')('blocks restart until the previous child actually exits after Stop', async () => {
    const { lt, perm } = await loadModules();
    const sessions = await import('../../../src/main/model/core-agent/interactive-cli-sessions');
    perm.setLocalExecMode('all_files_auto');
    const interactive = toolByName(lt.createLocalTools({ userId: 'u1', cid: 'c1' }), 'interactive_cli');
    const command = `exec ${testNodeCommand(
      "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); process.stdout.write(String(process.pid));",
    )}`;
    const first = parseToolJson(await interactive.execute({ action: 'start', command }, makeCtx()));
    const pid = Number(first.output);
    expect(pid).toBeGreaterThan(1);
    const exited = sessions.waitInteractiveCliSession('u1', first.session_id);

    const closed = parseToolJson(await interactive.execute({ action: 'close', session_id: first.session_id }, makeCtx()));
    expect(closed.status).toBe('closed');
    expect(process.kill(pid, 0)).toBe(true);
    const start = { action: 'start', session_id: first.session_id, command };
    const refused = await interactive.execute(start, makeCtx());
    expect(refused).toMatchObject({ isError: true });
    expect(refused.content).toContain('E_BAD_INPUT');
    expect(refused.content).toContain('Wait for the process to exit before restarting.');
    expect(refused.content).not.toMatch(/read or send|session_id omitted/);
    expect(sessions.listInteractiveCliSessions('u1').map(s => s.session_id)).toEqual([first.session_id]);

    await exited;
    expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
    const restarted = parseToolJson(await interactive.execute(start, makeCtx()));
    expect(restarted).toMatchObject({ status: 'running', ignored_fields: ['session_id'] });
    expect(restarted.session_id).not.toBe(first.session_id);
    expect(sessions.listInteractiveCliSessions('u1').map(s => s.session_id))
      .toEqual([first.session_id, restarted.session_id]);
  }, 20000);

  it('ignores start selectors that name no running session and starts exactly one new session', async () => {
    const { lt, perm } = await loadModules();
    const sessions = await import('../../../src/main/model/core-agent/interactive-cli-sessions');
    perm.setLocalExecMode('all_files_auto');
    const interactive = toolByName(lt.createLocalTools({ userId: 'u1', cid: 'c1' }), 'interactive_cli');
    const otherUser = toolByName(lt.createLocalTools({ userId: 'u2', cid: 'c2' }), 'interactive_cli');
    const waiting = testNodeCommand("process.stdout.write('Enter password: '); process.stdin.resume();");
    const quick = testNodeCommand("process.stdout.write('done');");
    const waitUntilStopped = async (sessionId: string) => {
      for (let i = 0; i < 40; i++) {
        const view = parseToolJson(await interactive.execute({ action: 'read', session_id: sessionId }, makeCtx()));
        if (view.status !== 'running') return view;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error('session did not stop');
    };

    const exited = parseToolJson(await interactive.execute({ action: 'start', command: quick }, makeCtx()));
    expect((await waitUntilStopped(exited.session_id)).status).toBe('exited');
    const closed = parseToolJson(await interactive.execute({ action: 'start', command: waiting }, makeCtx()));
    const closedProcess = sessions.waitInteractiveCliSession('u1', closed.session_id);
    await interactive.execute({ action: 'close', session_id: closed.session_id, force: true, reason: 'test setup' }, makeCtx());
    expect((await closedProcess).status).toBe('closed');
    const foreign = parseToolJson(await otherUser.execute({ action: 'start', command: waiting }, makeCtx()));

    for (const sessionId of ['unknown-session-fixture', exited.session_id, closed.session_id, foreign.session_id]) {
      const before = sessions.listInteractiveCliSessions('u1').map(s => s.session_id);
      const result = await interactive.execute({ action: 'start', command: waiting, session_id: sessionId }, makeCtx());
      expect(result.isError).not.toBe(true);
      const started = parseToolJson(result);
      expect(started.ignored_fields).toEqual(['session_id']);
      expect(started.session_id).not.toBe(sessionId);
      expect(started.status).toBe('running');
      expect(sessions.listInteractiveCliSessions('u1').map(s => s.session_id))
        .toEqual([...before, started.session_id]);
      await interactive.execute({ action: 'close', session_id: started.session_id, force: true, reason: 'test cleanup' }, makeCtx());
    }

    expect(sessions.readInteractiveCliSession('u2', foreign.session_id)).toMatchObject({ status: 'running', prompt_kind: 'secret' });
  }, 15000);

  it('hands the Codex stdin API-key prompt to the user', async () => {
    const { lt, perm } = await loadModules();
    await acknowledgeVisibleInputPanel();
    perm.setLocalExecMode('all_files_auto');
    const interactive = toolByName(
      lt.createLocalTools({ userId: 'u1', cid: 'c1', agentId: 'a1' }),
      'interactive_cli',
    );
    const command = testNodeCommand(
      "process.stdout.write('Reading API key from stdin...'); setInterval(() => {}, 1000);",
    );

    const startResult = await interactive.execute({
      action: 'start',
      command,
      max_lifetime_ms: 30000,
    }, makeCtx());
    const started = parseToolJson(startResult);

    expect(started.output).toContain('Reading API key from stdin...');
    expect(started.prompt_kind).toBe('secret');
    expect(started.user_action_required).toBe(true);
    expect(started.panel_state).toBe('available');
    expect(started.agent_should_stop).toBe(true);
    expect(startResult.endTurn).toBe(true);
    expect(startResult.endTurnReason).toBe('waiting_input');

    await interactive.execute({
      action: 'close',
      session_id: started.session_id,
      force: true,
      reason: 'test cleanup',
    }, makeCtx());
  }, 10000);

  it('waits through interactive CLI startup output for a password prompt', async () => {
    const { lt, perm } = await loadModules();
    await acknowledgeVisibleInputPanel();
    perm.setLocalExecMode('all_files_auto');
    const interactive = toolByName(lt.createLocalTools({ userId: 'u1', cid: 'c1' }), 'interactive_cli');
    const command = testNodeCommand(
      "process.stdout.write('Starting migration.\\n'); process.stdin.resume(); setTimeout(() => process.stdout.write('Enter password: '), 240);",
    );

    const result = await interactive.execute({ action: 'start', command }, makeCtx());

    expect(parseToolJson(result)).toMatchObject({
      status: 'running', prompt_kind: 'secret', panel_state: 'available', user_action_required: true,
    });
    expect(result).toMatchObject({ endTurn: true, endTurnReason: 'waiting_input' });
  }, 10000);

  it('keeps interactive CLI available in workspace_approval mode', async () => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('workspace_approval');
    const interactive = toolByName(lt.createLocalTools({ userId: 'u1' }), 'interactive_cli');
    const res = await interactive.execute({ action: 'start', command: 'echo ok' }, makeCtx());
    expect(res.isError).toBeFalsy();
  });

  it('still asks before an irreversible interactive command in all_files_auto', async () => {
    const { lt, perm } = await loadModules();
    const bashPerms = await import('../../../src/main/model/core-agent/bash-permissions');
    perm.setLocalExecMode('all_files_auto');
    const victim = path.join(tmpDir, 'interactive-profile');
    fs.mkdirSync(victim, { recursive: true });
    fs.writeFileSync(path.join(victim, 'fingerprint'), 'must survive denial');
    let prompted: any = null;
    bashPerms._setBroadcastForTest((_channel: string, info: any) => {
      prompted = info;
      bashPerms.respond(info.request_id, 'deny');
    });
    try {
      const interactive = toolByName(
        lt.createLocalTools({ userId: 'u1', cid: 'c1', agentId: 'a1' }),
        'interactive_cli',
      );
      const res = await interactive.execute({
        action: 'start',
        command: `rm -rf ${JSON.stringify(victim)}`,
      }, makeCtx());

      expect(res.isError).toBe(true);
      expect(res.content).toContain('E_BASH_RISK_DENIED');
      expect(prompted?.reasons).toContain('destructive');
      expect(prompted?.irreversible).toEqual(['recursive_delete']);
      expect(fs.existsSync(path.join(victim, 'fingerprint'))).toBe(true);
    } finally {
      bashPerms._setBroadcastForTest(null);
      bashPerms._resetForTest();
    }
  });

  it('rejects no-browser OAuth login in interactive sessions by default', async () => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('all_files_auto');
    const interactive = toolByName(lt.createLocalTools({ userId: 'u1' }), 'interactive_cli');

    const res = await interactive.execute({
      action: 'start',
      command: 'gcloud auth login --no-browser',
      purpose: 'Authorize Google access',
      max_lifetime_ms: 30000,
    }, makeCtx());

    expect(res.isError).toBe(true);
    expect(res.content).toContain('E_INTERACTIVE_AUTH_NO_BROWSER_UNSUPPORTED');
    expect(res.content).toContain('without --no-browser/--no-launch-browser');
  });

  it('surfaces an error to the agent when an interactive command exits before input', async () => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('all_files_auto');
    const tools = lt.createLocalTools({ userId: 'u1' });
    const interactive = toolByName(tools, 'interactive_cli');
    const script = "process.stderr.write('Missing provider auth configuration.'); process.exit(2);";
    const command = testNodeCommand(script);

    let result = await interactive.execute({
      action: 'start',
      command,
      purpose: 'Configure provider access',
      max_lifetime_ms: 30000,
    }, makeCtx());

    let parsed = JSON.parse(result.content);
    for (let i = 0; i < 20 && parsed.status !== 'error'; i++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      result = await interactive.execute({ action: 'read', session_id: parsed.session_id }, makeCtx());
      parsed = JSON.parse(result.content);
    }
    expect(result.isError).toBe(true);
    expect(result.endTurn).toBeUndefined();
    expect(parsed.status).toBe('error');
    expect(parsed.exit_code).toBe(2);
    expect(parsed.output).toContain('Missing provider auth configuration.');
    expect(parsed.prompt_kind).toBeUndefined();
    expect(parsed.user_action_required).toBe(false);
  }, 10000);

  it('tells the agent to stop when a CLI has already opened browser authorization', async () => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('all_files_auto');
    const tools = lt.createLocalTools({ userId: 'u1' });
    const interactive = toolByName(tools, 'interactive_cli');
    const authUrl = 'https://accounts.google.com/o/oauth2/auth?redirect_uri=http%3A%2F%2Flocalhost%3A8085%2F&code_challenge=abc';
    const script = `process.stdout.write('Your browser has been opened to visit:\\n\\n ${authUrl}\\n'); setInterval(() => {}, 1000);`;
    const command = testNodeCommand(script);

    const startResult = await interactive.execute({
      action: 'start',
      command,
      purpose: 'Authorize in browser',
      max_lifetime_ms: 30000,
    }, makeCtx());
    const started = parseToolJson(startResult);

    let latest = started;
    for (let i = 0; i < 20 && latest.user_action_required !== true; i++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      latest = parseToolJson(await interactive.execute({ action: 'read', session_id: started.session_id }, makeCtx()));
    }
    expect(latest.user_action_required).toBe(true);
    expect(latest.agent_should_stop).toBe(true);
    expect(latest.user_action_reason).toBe('browser_auth');
    expect(startResult.endTurn).toBe(true);
    expect(startResult.endTurnReason).toBe('waiting_input');
    expect(latest.next_step).toContain('Do not call open');
    expect(latest.next_step).toContain('do not restart or close');
    expect(latest.next_step).toContain('do not switch to another OAuth method');
    expect(latest.next_step).toContain('Stop tool use now');

    const blockedClose = await interactive.execute({ action: 'close', session_id: started.session_id }, makeCtx());
    expect(blockedClose.isError).toBe(true);
    expect(blockedClose.content).toContain('E_INTERACTIVE_CLI_WAITING_FOR_USER');

    const closed = parseToolJson(await interactive.execute({
      action: 'close',
      session_id: started.session_id,
      force: true,
      reason: 'test cleanup',
    }, makeCtx()));
    expect(closed.status).toBe('closed');
  }, 10000);

  it('prevents another user from reading or closing a live session', async () => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('all_files_auto');
    const owner = toolByName(lt.createLocalTools({ userId: 'u1' }), 'interactive_cli');
    const other = toolByName(lt.createLocalTools({ userId: 'u2' }), 'interactive_cli');
    const command = testNodeCommand("process.stdout.write('ready\\n');setInterval(()=>{},1000)");
    const started = parseToolJson(await owner.execute({ action: 'start', command }, makeCtx()));

    const deniedRead = await other.execute({ action: 'read', session_id: started.session_id }, makeCtx());
    const deniedClose = await other.execute({ action: 'close', session_id: started.session_id }, makeCtx());
    expect(deniedRead).toMatchObject({ isError: true });
    expect(deniedClose).toMatchObject({ isError: true });

    const stillRunning = parseToolJson(await owner.execute({
      action: 'read',
      session_id: started.session_id,
    }, makeCtx()));
    expect(stillRunning.status).toBe('running');

    const closed = parseToolJson(await owner.execute({
      action: 'close',
      session_id: started.session_id,
    }, makeCtx()));
    expect(closed.status).toBe('closed');
  }, 10000);

  it('prevents another user from reading or closing a live session', async () => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('all_files_auto');
    const owner = toolByName(lt.createLocalTools({ userId: 'u1' }), 'interactive_cli');
    const other = toolByName(lt.createLocalTools({ userId: 'u2' }), 'interactive_cli');
    const command = testNodeCommand("process.stdout.write('ready\\n');setInterval(()=>{},1000)");
    const started = parseToolJson(await owner.execute({ action: 'start', command }, makeCtx()));

    const deniedRead = await other.execute({ action: 'read', session_id: started.session_id }, makeCtx());
    const deniedClose = await other.execute({ action: 'close', session_id: started.session_id }, makeCtx());
    expect(deniedRead).toMatchObject({ isError: true });
    expect(deniedClose).toMatchObject({ isError: true });

    const stillRunning = parseToolJson(await owner.execute({
      action: 'read',
      session_id: started.session_id,
    }, makeCtx()));
    expect(stillRunning.status).toBe('running');

    const closed = parseToolJson(await owner.execute({
      action: 'close',
      session_id: started.session_id,
    }, makeCtx()));
    expect(closed.status).toBe('closed');
  }, 10000);

  it('redacts sensitive UI-provided input if a CLI echoes it', async () => {
    const mgr = await import('../../../src/main/model/core-agent/interactive-cli-sessions');
    const script = "process.stdin.once('data', d => { process.stdout.write('echo:' + d.toString().trim()); process.exit(0); });";
    const command = testNodeCommand(script);
    const started = mgr.startInteractiveCliSession({
      uid: 'u1',
      command,
      cwd: tmpDir,
      maxLifetimeMs: 30000,
    });
    try {
      mgr.sendInteractiveCliInput('u1', started.session_id, 'secret-code-42', { sensitive: true });
      let latest: any = null;
      const deadline = performance.now() + 10_000;
      while (performance.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        latest = mgr.readInteractiveCliSession('u1', started.session_id);
        if (String(latest.output || '').includes('[redacted]')) break;
      }
      expect(String(latest.output)).toContain('[redacted]');
      expect(String(latest.output)).not.toContain('secret-code-42');
    } finally {
      mgr.closeInteractiveCliSession('u1', started.session_id);
    }
  }, 15000);
});

describe('local-tools › Orkas CLI direct execution', () => {
  function writeFakePcScript(name: 'run-skill.cjs' | 'orkas-pkg.cjs', source: string): string {
    const binDir = path.join(tmpDir, 'fake-pc', 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    const script = path.join(binDir, name);
    fs.writeFileSync(script, source, 'utf8');
    return path.join(tmpDir, 'fake-pc');
  }

  function makeOrkasCtx(pcDir: string): any {
    return {
      workingDir: tmpDir,
      state: {
        sandboxEnv: {
          ORKAS_NODE: TEST_NODE,
          ORKAS_PC_DIR: pcDir,
          ELECTRON_RUN_AS_NODE: '1',
        },
      },
    };
  }

  it.each([
    { label: 'silent success', source: 'process.exit(0)', error: false, stderr: '' },
    { label: 'stderr-only success', source: "process.stderr.write('diagnostic')", error: false, stderr: 'diagnostic' },
    { label: 'silent failure', source: 'process.exit(7)', error: true, stderr: '' },
  ])('returns an explicit completion result for $label', async ({ source, error, stderr }) => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('all_files_auto');
    const pcDir = writeFakePcScript('run-skill.cjs', source);
    const bash = lt.createLocalTools({}).find((t) => t.name === 'bash')!;
    const res = await bash.execute({
      command: '"$ORKAS_NODE" "$ORKAS_PC_DIR/bin/run-skill.cjs" calculator eval -- 1+1',
      timeoutMs: SHELL_SUCCESS_TIMEOUT_MS,
    }, makeOrkasCtx(pcDir));

    expect(!!res.isError).toBe(error);
    expect(res.content).not.toBe('');
    expect(res.observations?.execution).toMatchObject({
      status: error ? 'failed' : 'succeeded', exitCode: error ? 7 : 0,
    });
    if (!error) {
      expect(res.content).toContain('<command-result status="succeeded" exit_code="0"');
      expect(res.content).toContain(stderr ? '<stderr>\ndiagnostic\n</stderr>' : '[no command output]');
    }
  });

  it('runs the standard run-skill.cjs command without requiring shell expansion', async () => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('all_files_auto');
    const pcDir = writeFakePcScript(
      'run-skill.cjs',
      "process.stdout.write(JSON.stringify({ argv: process.argv.slice(2), out: process.env.ORKAS_OUTPUT_DIR }));",
    );
    const bash = lt.createLocalTools({}).find((t) => t.name === 'bash')!;

    const res = await bash.execute({
      command: '"$ORKAS_NODE" "$ORKAS_PC_DIR/bin/run-skill.cjs" calculator eval -- 1+1',
      timeoutMs: SHELL_SUCCESS_TIMEOUT_MS,
    }, makeOrkasCtx(pcDir));

    expect(res.isError).toBeFalsy();
    const parsed = JSON.parse(String(res.content));
    expect(parsed.argv).toEqual(['calculator', 'eval', '--', '1+1']);
    expect(parsed.out).toBe(tmpDir);
  });

  it.each([
    ['PowerShell', '& "$env:ORKAS_NODE" "$env:ORKAS_PC_DIR/bin/run-skill.cjs"'],
    ['portable Skill', '"$ORKAS_NODE" "$ORKAS_PC_DIR/bin/run-skill.cjs"'],
  ])('runs the %s form of a standard Orkas CLI command directly on Windows', async (_form, invocation) => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('all_files_auto');
    const pcDir = writeFakePcScript(
      'run-skill.cjs',
      "process.stdout.write(JSON.stringify({ argv: process.argv.slice(2) }));",
    );
    const bash = lt.createLocalTools({ hostPlatform: 'win32' }).find((t) => t.name === 'bash')!;

    const res = await bash.execute({
      command: `${invocation} calculator eval -- 1+1`,
      timeoutMs: SHELL_SUCCESS_TIMEOUT_MS,
    }, makeOrkasCtx(pcDir));

    expect(res.isError).toBeFalsy();
    expect(JSON.parse(String(res.content)).argv).toEqual(['calculator', 'eval', '--', '1+1']);
  });

  it.each([
    { arg: String.raw`"C:\Workspace\Demo Skill"`, expected: String.raw`C:\Workspace\Demo Skill` },
    { arg: String.raw`'.\Demo Skill'`, expected: String.raw`.\Demo Skill` },
    { arg: String.raw`.\demo`, expected: String.raw`.\demo` },
    { arg: String.raw`"C:\Workspace\demo\"`, expected: 'C:\\Workspace\\demo\\' },
  ])('passes the PowerShell package path $arg intact to the installer', async ({ arg, expected }) => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('all_files_auto');
    const pcDir = writeFakePcScript('orkas-pkg.cjs',
      "process.stdout.write(JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }));");
    const bash = lt.createLocalTools({ hostPlatform: 'win32' }).find((tool) => tool.name === 'bash')!;

    const result = await bash.execute({
      command: `& "$env:ORKAS_NODE" "$env:ORKAS_PC_DIR/bin/orkas-pkg.cjs" install ${arg} --name demo`,
      timeoutMs: SHELL_SUCCESS_TIMEOUT_MS,
    }, makeOrkasCtx(pcDir));

    expect(result.isError, String(result.content)).toBeFalsy();
    const received = JSON.parse(String(result.content));
    expect(received.argv).toEqual(['install', expected, '--name', 'demo']);
    expect(fs.realpathSync(received.cwd)).toBe(fs.realpathSync(tmpDir));
  });

  it.skipIf(process.platform === 'win32').each(['variable', 'braced', 'substitution', 'literal'])(
    'preserves shell argument semantics for Skill input paths: %s', async (form) => {
      const { lt, perm } = await loadModules();
      perm.setLocalExecMode('all_files_auto');
      const pcDir = writeFakePcScript('run-skill.cjs',
        "const fs = require('node:fs'); const input = process.argv.at(-1); process.stdout.write(JSON.stringify({ input, data: fs.readFileSync(input, 'utf8') }));");
      const literal = form === 'literal';
      const target = path.join(tmpDir, ...(literal ? ['$PWD'] : []), 'fixture.json');
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, '{"close":123}', 'utf8');
      const argument = form === 'variable' ? '"$PWD/fixture.json"'
        : form === 'braced' ? '"${PWD}/fixture.json"'
        : form === 'substitution' ? '"$(pwd)/fixture.json"'
        : "'$PWD/fixture.json'";
      const bash = lt.createLocalTools({}).find((tool) => tool.name === 'bash')!;
      const result = await bash.execute({
        command: `"$ORKAS_NODE" "$ORKAS_PC_DIR/bin/run-skill.cjs" market-data stock -- --input ${argument}`,
        timeoutMs: SHELL_SUCCESS_TIMEOUT_MS,
      }, makeOrkasCtx(pcDir));
      expect(result.isError, String(result.content)).toBeFalsy();
      expect(String(result.content)).toContain(JSON.stringify({
        input: literal ? '$PWD/fixture.json' : fs.realpathSync(target), data: '{"close":123}',
      }));
    },
  );

  it('contains a synchronous direct CLI spawn failure as a non-executed command result', async () => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('all_files_auto');
    const pcDir = writeFakePcScript('run-skill.cjs', "process.stdout.write('must-not-run');");
    const bash = lt.createLocalTools({}).find((t) => t.name === 'bash')!;
    const context = makeOrkasCtx(pcDir);
    const invalidNodePath = `invalid\0node`;
    context.state.sandboxEnv.ORKAS_NODE = invalidNodePath;

    const res = await bash.execute({
      command: '"$ORKAS_NODE" "$ORKAS_PC_DIR/bin/run-skill.cjs" calculator eval',
      timeoutMs: SHELL_SUCCESS_TIMEOUT_MS,
    }, context);

    expect(res.isError).toBe(true);
    expect(res.content).toContain('Failed to start shell process');
    expect(res.content).toContain('The command was not executed');
    expect(res.content).not.toContain(invalidNodePath);
    expect(res.observations?.execution).toMatchObject({
      status: 'start_failed',
      exitCode: null,
      timedOut: false,
      outputLimitExceeded: false,
      stdout: { bytes: 0, truncated: false },
    });
  });

  it('streams large direct Orkas CLI stdout to the Result Store handoff file', async () => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('all_files_auto');
    const outputBytes = 1024 * 1024 + 257;
    const pcDir = writeFakePcScript(
      'run-skill.cjs',
      `process.stdout.write('x'.repeat(${outputBytes}));`,
    );
    const bash = lt.createLocalTools({}).find((t) => t.name === 'bash')!;
    const context = makeOrkasCtx(pcDir);
    context.state.toolResultSpoolDir = path.join(tmpDir, 'tool-results');

    const res = await bash.execute({
      command: '"$ORKAS_NODE" "$ORKAS_PC_DIR/bin/run-skill.cjs" calculator eval',
      timeoutMs: SHELL_SUCCESS_TIMEOUT_MS,
    }, context);

    expect(res.isError).toBeFalsy();
    expect(res.content).toContain('full output streamed to Result Store');
    expect(res.streamedOutput).toMatchObject({ size: outputBytes });
    expect(fs.statSync(res.streamedOutput!.path).size).toBe(outputBytes);
    expect(fs.readFileSync(res.streamedOutput!.path, 'utf8')).toBe('x'.repeat(outputBytes));
  });

  it('preserves the exit result when the package command closes stdin early', async () => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('all_files_auto');
    const pcDir = writeFakePcScript('orkas-pkg.cjs', "process.stderr.write('invalid input'); process.exit(7)");
    // Select the structured stdin form on every host so the child receives
    // the large payload on stdin without a native shell command-line limit.
    const bash = lt.createLocalTools({ hostPlatform: 'linux' }).find((tool) => tool.name === 'bash')!;
    const body = 'a'.repeat(1024 * 1024);
    const res = await bash.execute({
      command: `"$ORKAS_NODE" "$ORKAS_PC_DIR/bin/orkas-pkg.cjs" skill-write demo <<'SKILL'\n${body}\nSKILL`,
      timeoutMs: SHELL_SUCCESS_TIMEOUT_MS,
    }, makeOrkasCtx(pcDir));

    expect(res.observations?.execution).toMatchObject({ status: 'failed', exitCode: 7 });
    expect(res.content).toContain('invalid input');
  });

  it('pipes multiline stdin into the standard orkas-pkg.cjs command with native shell syntax', async () => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('all_files_auto');
    const pcDir = writeFakePcScript(
      'orkas-pkg.cjs',
      "let body=''; process.stdin.on('data', d => body += d); process.stdin.on('end', () => process.stdout.write(JSON.stringify({ argv: process.argv.slice(2), body })));",
    );
    const bash = lt.createLocalTools({}).find((t) => t.name === 'bash')!;
    const body = "---\nname: Demo\n---\n\n# Demo";

    const res = await bash.execute({
      command: process.platform === 'win32'
        ? `@'\n${body}\n'@ | & "$env:ORKAS_NODE" "$env:ORKAS_PC_DIR/bin/orkas-pkg.cjs" skill-write demo`
        : `"$ORKAS_NODE" "$ORKAS_PC_DIR/bin/orkas-pkg.cjs" skill-write demo <<'SKILL'\n${body}\nSKILL`,
      timeoutMs: SHELL_SUCCESS_TIMEOUT_MS,
    }, makeOrkasCtx(pcDir));

    expect(res.isError).toBeFalsy();
    const output = process.platform === 'win32'
      ? String(res.content).match(/<stdout>\n([\s\S]*?)\n<\/stdout>/)?.[1]
      : String(res.content);
    expect(output).toBeDefined();
    const parsed = JSON.parse(output!);
    expect(parsed.argv).toEqual(['skill-write', 'demo']);
    expect(parsed.body.replace(/\r\n/g, '\n').replace(/\n$/, '')).toBe(body);
  });

  it('lets the host shell handle redirection for standard Orkas CLI commands', async () => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('all_files_auto');
    const pcDir = writeFakePcScript(
      'run-skill.cjs',
      "process.stdout.write(JSON.stringify({ argv: process.argv.slice(2) }));",
    );
    const bash = lt.createLocalTools({}).find((t) => t.name === 'bash')!;
    const outPath = path.join(tmpDir, 'run-skill-output.json');
    const errPath = path.join(tmpDir, 'run-skill-stderr.txt');

    const res = await bash.execute({
      command: process.platform === 'win32'
        ? `& "$env:ORKAS_NODE" "$env:ORKAS_PC_DIR/bin/run-skill.cjs" calculator eval -- 1+1 2> "${errPath}" > "${outPath}"`
        : `"$ORKAS_NODE" "$ORKAS_PC_DIR/bin/run-skill.cjs" calculator eval -- 1+1 2> "${errPath}" > "${outPath}"`,
      timeoutMs: SHELL_SUCCESS_TIMEOUT_MS,
    }, makeOrkasCtx(pcDir));

    expect(res.isError).toBeFalsy();
    expect(res.content).toContain('<command-result status="succeeded" exit_code="0"');
    expect(res.content).toContain('[no command output]');
    const redirected = fs.readFileSync(outPath, process.platform === 'win32' ? 'utf16le' : 'utf8')
      .replace(/^\uFEFF/, '');
    const parsed = JSON.parse(redirected);
    expect(parsed.argv).toEqual(['calculator', 'eval', '--', '1+1']);
    expect(fs.readFileSync(errPath, 'utf8')).toBe('');
  });

  it('times out direct Orkas CLI commands whose child keeps stdout open', async () => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('all_files_auto');
    const pcDir = writeFakePcScript(
      'run-skill.cjs',
      [
        "const { spawn } = require('node:child_process');",
        "spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' });",
        "console.log('parent done');",
      ].join(''),
    );
    const bash = lt.createLocalTools({}).find((t) => t.name === 'bash')!;

    const started = Date.now();
    const res = await bash.execute({
      command: '"$ORKAS_NODE" "$ORKAS_PC_DIR/bin/run-skill.cjs" calculator eval -- 1+1',
      timeoutMs: 500,
    }, makeOrkasCtx(pcDir));

    expect(res.isError).toBe(true);
    expect(String(res.content)).toMatch(/timed out|超时/i);
    expect(Date.now() - started).toBeLessThan(7000);
  }, 10000);
});

// ── End-to-end: approval modes drive the real bash tool ────────────────

describe('local-tools › bash sensitive approval modes (e2e)', () => {
  async function loadWithBashPerms() {
    const lt = await import('../../../src/main/model/core-agent/local-tools');
    const perm = await import('../../../src/main/features/permissions');
    const bashPerms = await import('../../../src/main/model/core-agent/bash-permissions');
    return { lt, perm, bashPerms };
  }
  const OPTS = { userId: 'u1', cid: 'c1', agentId: 'a1' };

  it.each(['workspace_approval', 'all_files_approval'] as const)(
    'previews a workspace PDF without approval but holds a disguised file in %s', async (mode) => {
      const { lt, perm, bashPerms } = await loadWithBashPerms();
      perm.setLocalExecMode(mode);
      await setTmpWorkspace();
      fs.writeFileSync(path.join(tmpDir, 'report.pdf'), '%PDF-1.4\nFixture for native preview classification');
      fs.writeFileSync(path.join(tmpDir, 'disguised.pdf'), 'plain text without a PDF header');
      const prompts: BashPermissionInfo[] = [];
      bashPerms._setBroadcastForTest((channel, payload) => {
        if (channel !== 'bash:permission') return;
        const info = payload as BashPermissionInfo;
        prompts.push(info);
        bashPerms.respond(info.request_id, 'deny');
      });
      const { bashTool } = await import('../../../src/core-agent/src/tools/builtin');
      // The real approval gate runs before dispatch. Keep the OS viewer closed.
      const execute = vi.spyOn(bashTool, 'execute').mockResolvedValue({ content: 'preview dispatched' });
      try {
        const tool = lt.createLocalTools(OPTS).find(t => t.name === 'bash')!;
        const open = process.platform === 'win32' ? 'Start-Process -FilePath'
          : process.platform === 'darwin' ? 'open' : 'xdg-open';
        const preview = await tool.execute({ command: `${open} report.pdf` }, makeCtx());
        expect(preview.isError, preview.content).toBeFalsy();
        expect(prompts).toEqual([]);
        expect(execute).toHaveBeenCalledTimes(1);

        const denied = await tool.execute({ command: `${open} disguised.pdf` }, makeCtx());
        expect(denied.content).toContain('E_BASH_RISK_DENIED');
        expect(prompts).toEqual([expect.objectContaining({
          command: expect.stringContaining('disguised.pdf'),
          external_mutations: expect.arrayContaining([
            expect.objectContaining({ kind: 'external_launch', target: 'disguised.pdf' }),
          ]),
        })]);
        expect(execute).toHaveBeenCalledTimes(1);
      } finally {
        execute.mockRestore();
        bashPerms._setBroadcastForTest(null);
        bashPerms._resetForTest();
      }
    },
  );

  it.runIf(process.platform !== 'win32').each(['workspace_approval', 'all_files_approval'] as const)(
    'lists sudo privileges without approval but holds elevation in %s', async (mode) => {
      const { lt, perm, bashPerms } = await loadWithBashPerms();
      perm.setLocalExecMode(mode);
      await setTmpWorkspace();
      const prompts: BashPermissionInfo[] = [];
      bashPerms._setBroadcastForTest((channel, payload) => {
        if (channel !== 'bash:permission') return;
        const info = payload as BashPermissionInfo;
        prompts.push(info);
        bashPerms.respond(info.request_id, 'deny');
      });
      const { bashTool } = await import('../../../src/core-agent/src/tools/builtin');
      const execute = vi.spyOn(bashTool, 'execute').mockResolvedValue({ content: 'privileges listed' });
      try {
        const tool = lt.createLocalTools(OPTS).find(t => t.name === 'bash')!;
        const listed = await tool.execute({ command: 'sudo -l' }, makeCtx());
        expect(listed.isError, listed.content).toBeFalsy();
        expect(prompts).toEqual([]);
        expect(execute).toHaveBeenCalledTimes(1);

        const denied = await tool.execute({ command: 'sudo -n true' }, makeCtx());
        expect(denied.content).toContain('E_BASH_RISK_DENIED');
        expect(prompts).toEqual([expect.objectContaining({
          command: 'sudo -n true', reasons: expect.arrayContaining(['priv_esc']),
        })]);
        expect(execute).toHaveBeenCalledTimes(1);
      } finally {
        execute.mockRestore();
        bashPerms._setBroadcastForTest(null);
        bashPerms._resetForTest();
      }
    },
  );

  it.runIf(process.platform !== 'win32')('uses the same ordinary cleanup decision through run_program', async () => {
    const { lt, perm, bashPerms } = await loadWithBashPerms();
    perm.setLocalExecMode('workspace_approval');
    await setTmpWorkspace();
    fs.mkdirSync(path.join(tmpDir, 'empty'));
    let prompted = false;
    bashPerms._setBroadcastForTest((_channel, info: any) => {
      prompted = true;
      bashPerms.respond(info.request_id, 'deny');
    });
    const bash = lt.createLocalTools(OPTS).find(t => t.name === 'bash')!;
    const { createRunProgramTool } = await import('../../../src/core-agent/src/tools/run-program');
    const { createProgrammaticToolPolicy } = await import('../../../src/main/model/core-agent/programmatic-tool-policy');
    const policy = createProgrammaticToolPolicy({ userId: 'u1' });
    const program = createRunProgramTool({
      listToolNames: () => ['bash'].filter(name => policy.isEligible(name)),
      invokeTool: async (name, input, parentCtx) => {
        const authorization = await policy.authorize(name, input, parentCtx);
        if (!authorization.allowed) return { status: 'denied', ...authorization };
        return { status: 'completed', result: await bash.execute(input, parentCtx) };
      },
    });
    try {
      const result = await program.execute({ code: 'json(await tools.bash({command: "rmdir empty"}));' }, makeCtx());
      expect(result.isError, result.content).toBeFalsy();
      expect(fs.existsSync(path.join(tmpDir, 'empty'))).toBe(false);
      expect(prompted).toBe(false);
    } finally { bashPerms._setBroadcastForTest(null); }
  });

  it.runIf(process.platform === 'win32').each(['ri', 'rd', 'rmdir', 'del', 'erase', 'rm'])(
    'executes ordinary native PowerShell cleanup through %s', async (alias) => {
      const { lt, perm, bashPerms } = await loadWithBashPerms();
      perm.setLocalExecMode('workspace_approval');
      await setTmpWorkspace();
      fs.mkdirSync(path.join(tmpDir, 'empty'));
      let prompted = false;
      bashPerms._setBroadcastForTest((_channel, info: any) => {
        prompted = true;
        bashPerms.respond(info.request_id, 'deny');
      });
      try {
        const bash = lt.createLocalTools(OPTS).find(t => t.name === 'bash')!;
        const result = await bash.execute({ command: `${alias} -LiteralPath empty` }, makeCtx());
        expect(result.isError, result.content).toBeFalsy();
        expect(fs.existsSync(path.join(tmpDir, 'empty'))).toBe(false);
        expect(prompted).toBe(false);
      } finally { bashPerms._setBroadcastForTest(null); }
    },
  );

  it.each(['rmdir /s /q target', 'rd -Recurse target', 'ri -Rec target'])(
    'never exempts recursive Windows deletion: %s', async (command) => {
      const { lt } = await loadWithBashPerms();
      expect(lt.bashDestructiveRiskIsOnlyProducedFileDeletion(command, tmpDir, {}, () => true, 'win32')).toBe(false);
    },
  );

  it.each(['bash', 'interactive_cli'])(
    '%s performs ordinary empty-directory cleanup through the shared permission gate', async (toolName) => {
      const { lt, perm, bashPerms } = await loadWithBashPerms();
      perm.setLocalExecMode('workspace_approval');
      await setTmpWorkspace();
      const dir = path.join(tmpDir, 'empty');
      fs.mkdirSync(dir);
      let prompted = false;
      bashPerms._setBroadcastForTest((_channel, info: any) => {
        prompted = true;
        bashPerms.respond(info.request_id, 'deny');
      });
      const tool = lt.createLocalTools(OPTS).find(t => t.name === toolName)!;
      let sessionId: string | undefined;
      try {
        const command = process.platform === 'win32' ? 'rd -LiteralPath empty' : 'rmdir empty';
        const started = await tool.execute(toolName === 'interactive_cli' ? { action: 'start', command } : { command }, makeCtx());
        expect(started.isError, started.content).toBeFalsy();
        if (toolName === 'interactive_cli') sessionId = JSON.parse(started.content).session_id;
        await vi.waitFor(() => expect(fs.existsSync(dir)).toBe(false));
        expect(prompted).toBe(false);
      } finally {
        if (sessionId) await tool.execute({ action: 'close', session_id: sessionId }, makeCtx());
        bashPerms._setBroadcastForTest(null);
      }
    },
  );

  it.runIf(process.platform !== 'win32').each(['bash', 'interactive_cli'])(
    '%s removes a workspace link without authorizing deletion of its shared target', async (toolName) => {
      const { lt, perm, bashPerms } = await loadWithBashPerms();
      perm.setLocalExecMode('workspace_approval');
      await setTmpWorkspace();
      const donor = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-shared-link-target-'));
      const link = path.join(tmpDir, 'node_modules');
      fs.writeFileSync(path.join(donor, 'keep.txt'), 'unchanged');
      fs.symlinkSync(donor, link);
      let prompted = false;
      bashPerms._setBroadcastForTest((_channel, info: any) => {
        prompted = true;
        bashPerms.respond(info.request_id, 'deny');
      });
      const tool = lt.createLocalTools(OPTS).find(t => t.name === toolName)!;
      let sessionId: string | undefined;
      try {
        const started = await tool.execute(toolName === 'interactive_cli' ? { action: 'start', command: 'rm node_modules' } : { command: 'rm node_modules' }, makeCtx());
        expect(started.isError, started.content).toBeFalsy();
        if (toolName === 'interactive_cli') sessionId = JSON.parse(started.content).session_id;
        await vi.waitFor(() => expect(fs.existsSync(link)).toBe(false));
        expect(prompted).toBe(false);
        expect(fs.readFileSync(path.join(donor, 'keep.txt'), 'utf8')).toBe('unchanged');
      } finally {
        if (sessionId) await tool.execute({ action: 'close', session_id: sessionId }, makeCtx());
        bashPerms._setBroadcastForTest(null);
        fs.rmSync(donor, { recursive: true, force: true });
      }
    },
  );

  it.each(['interactive_cli', 'bash'])(
    'prompts before %s changes a system package even in all_files_auto',
    async (toolName) => {
      const { lt, perm, bashPerms } = await loadWithBashPerms();
      perm.setLocalExecMode('all_files_auto');
      let prompted: any = null;
      bashPerms._setBroadcastForTest((_ch: string, info: any) => {
        prompted = info;
        bashPerms.respond(info.request_id, 'deny');
      });
      try {
        const tool = lt.createLocalTools(OPTS).find((item) => item.name === toolName)!;
        const res = await tool.execute({ action: 'start', command: 'brew install postgresql@17' }, makeCtx());
        expect(res.isError).toBe(true);
        expect(res.content).toContain('E_BASH_RISK_DENIED');
        expect(prompted?.reasons).toEqual(['system_package_change']);
      } finally {
        bashPerms._setBroadcastForTest(null);
      }
    },
  );

  it.each(['interactive_cli', 'bash'])(
    'lets %s push Git in Trusted mode and still holds the push for approval in Standard',
    async (toolName) => {
      const { lt, perm, bashPerms } = await loadWithBashPerms();
      const bin = path.join(tmpDir, 'git-fixture-bin');
      const marker = path.join(tmpDir, 'git-push.txt');
      // The host reads the target repository's push configuration before a
      // Trusted push (1216-S1-26); this fixture has none, like a missing key.
      writeFakeCommand(bin, 'git', `const args = process.argv.slice(2); if (args.includes('config')) process.exit(1);
require('node:fs').appendFileSync(${JSON.stringify(marker)}, args.join(' '));`);
      const ctx = makeCtx({ ORKAS_PATH_PREPEND: `${bin}${path.delimiter}${path.dirname(TEST_NODE)}` });
      const tool = lt.createLocalTools(OPTS).find((item) => item.name === toolName)!;
      let prompted: any = null;
      let sessionId: string | undefined;
      bashPerms._setBroadcastForTest((_ch: string, info: any) => {
        prompted = info;
        bashPerms.respond(info.request_id, 'deny');
      });
      try {
        const invoke = (command: string) => tool.execute({ action: 'start', command }, ctx);
        perm.setLocalExecMode('all_files_approval');
        expect((await invoke('git push origin main')).content).toContain('E_BASH_RISK_DENIED');
        expect(prompted?.reasons).toContain('external_mutation');
        expect(fs.existsSync(marker)).toBe(false);

        perm.setLocalExecMode('all_files_auto');
        prompted = null;
        const started = await invoke('git push origin main');
        expect(started.isError, started.content).toBeFalsy();
        if (toolName === 'interactive_cli') {
          sessionId = JSON.parse(started.content).session_id;
          expect(sessionId).toBeTruthy();
          await vi.waitFor(async () => {
            const observed = await tool.execute({ action: 'read', session_id: sessionId }, ctx);
            expect(observed.isError, observed.content).toBeFalsy();
            expect(JSON.parse(observed.content)).toMatchObject({ status: 'exited', exit_code: 0 });
          }, { timeout: 10_000 });
        }
        expect(prompted).toBeNull();
        expect(fs.readFileSync(marker, 'utf8')).toBe('push origin main');

        for (const command of ['git push --force-with-lease origin main', 'git push origin :old',
          'git -c remote.origin.mirror=true push origin', 'git -c remote.origin.push=+HEAD:main push origin']) {
          prompted = null;
          expect((await invoke(command)).content).toContain('E_BASH_RISK_DENIED');
          expect(prompted?.reasons).toEqual(expect.arrayContaining(['external_mutation', 'destructive']));
          expect(fs.readFileSync(marker, 'utf8')).toBe('push origin main');
        }

        // 1216-S1-2: Git configuration set in the shell is not visible in the push itself.
        prompted = null;
        const configured = process.platform === 'win32'
          ? "$env:GIT_CONFIG_COUNT = '1'; $env:GIT_CONFIG_KEY_0 = 'remote.origin.mirror'; $env:GIT_CONFIG_VALUE_0 = 'true'; git push origin"
          : 'GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=remote.origin.mirror GIT_CONFIG_VALUE_0=true git push origin';
        expect((await invoke(configured)).content).toContain('E_BASH_RISK_DENIED');
        expect(prompted?.reasons).toContain('external_mutation');
        expect(fs.readFileSync(marker, 'utf8')).toBe('push origin main');

        expect((await invoke('git push origin main; docker push example.invalid/image')).content).toContain('E_BASH_RISK_DENIED');
        expect(prompted?.external_mutations).toEqual([{ kind: 'remote_publish', action: 'push image' }]);
        expect(fs.readFileSync(marker, 'utf8')).toBe('push origin main');
        if (toolName === 'bash') {
          // Configuration that cannot make the push destructive keeps it ordinary.
          prompted = null;
          const ordinary = await invoke('git -c user.name=fixture push origin main');
          expect(ordinary.isError, ordinary.content).toBeFalsy();
          expect(prompted).toBeNull();
          expect(fs.readFileSync(marker, 'utf8')).toBe('push origin main-c user.name=fixture push origin main');
        }
      } finally {
        bashPerms._setBroadcastForTest(null);
        if (sessionId) await tool.execute({ action: 'close', session_id: sessionId }, ctx);
      }
    },
  );
  // A host that refuses to start processes cannot read Git
  // configuration: the read is unknown, as for an unresolved repository, and
  // the command is classified, not crashed.
  it.runIf(process.platform !== 'win32')('treats a refused Git configuration read as unknown configuration', async () => {
    const { lt, perm, bashPerms } = await loadWithBashPerms();
    const childProcess = await import('node:child_process');
    const { syncBuiltinESMExports } = await import('node:module');
    const real = childProcess.default.execFile;
    const prompts: any[] = [];
    bashPerms._setBroadcastForTest((_ch: string, info: any) => {
      prompts.push(info);
      bashPerms.respond(info.request_id, 'deny');
    });
    childProcess.default.execFile = (() => {
      throw Object.assign(new Error('process launch is not available'), { code: 'E_HOST_UNSUPPORTED' });
    }) as any;
    syncBuiltinESMExports();
    try {
      fs.mkdirSync(path.join(tmpDir, 'repo'));
      perm.setLocalExecMode('all_files_auto');
      const tool = lt.createLocalTools(OPTS).find((item) => item.name === 'bash')!;
      const result = await tool.execute({ command: 'git -C repo push origin HEAD:refs/heads/elsewhere' }, makeCtx());
      expect(result.content).toContain('E_BASH_RISK_DENIED');
      expect(prompts).toHaveLength(1);
      expect(prompts[0].reasons).toContain('external_mutation');
    } finally {
      childProcess.default.execFile = real;
      syncBuiltinESMExports();
      bashPerms._setBroadcastForTest(null);
    }
  });

  // 1216-S1-26: configuration persisted by an earlier call can make a plain
  // push mirror, forced or deleting, and a persisted alias can run a push.
  // The host reads the target repository's effective configuration with Git.
  it.runIf(process.platform !== 'win32').each(['interactive_cli', 'bash'])(
    'reads persisted Git configuration before %s pushes in Trusted mode',
    async (toolName) => {
      const { lt, perm, bashPerms } = await loadWithBashPerms();
      const { execFileSync } = await import('node:child_process');
      const home = path.join(tmpDir, 'home');
      fs.mkdirSync(home);
      const isolated = { HOME: home, XDG_CONFIG_HOME: home, GIT_CONFIG_NOSYSTEM: '1' };
      const git = (cwd: string, ...args: string[]) => execFileSync('git', args, {
        cwd, env: { ...process.env, ...isolated }, stdio: ['ignore', 'pipe', 'pipe'],
      }).toString();
      const remote = path.join(tmpDir, 'remote.git');
      git(tmpDir, 'init', '-q', '--bare', remote);
      const repo = (name: string, ...settings: string[][]) => {
        const dir = path.join(tmpDir, name);
        git(tmpDir, 'init', '-q', dir);
        git(dir, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-q', '--allow-empty', '-m', name);
        git(dir, 'remote', 'add', 'origin', remote);
        for (const setting of settings) git(dir, 'config', ...setting);
        return dir;
      };
      const plain = repo('plain');
      git(plain, 'push', '-q', 'origin', 'HEAD:refs/heads/keep');
      repo('mirror', ['remote.origin.mirror', 'true']);
      repo('forced', ['remote.origin.push', '+HEAD:refs/heads/keep']);
      repo('deleting', ['--add', 'remote.origin.push', ':refs/heads/keep']);
      repo('aliased', ['alias.publish', 'push --mirror']);
      const refs = () => git(tmpDir, 'ls-remote', remote);
      const before = refs();
      const ctx = makeCtx(isolated);
      const tool = lt.createLocalTools(OPTS).find((item) => item.name === toolName)!;
      const prompts: any[] = [];
      let sessionId: string | undefined;
      bashPerms._setBroadcastForTest((_ch: string, info: any) => {
        prompts.push(info);
        bashPerms.respond(info.request_id, 'deny');
      });
      try {
        const invoke = (command: string) => tool.execute({ action: 'start', command }, ctx);
        perm.setLocalExecMode('all_files_auto');
        for (const [command, destructive] of [
          ['git -C mirror push origin', false], ['cd forced && git push origin', false],
          ['git --git-dir=deleting/.git push origin', false], ['git -C aliased publish origin', true],
          ['cd "$UNKNOWN_REPO" && git push origin HEAD:refs/heads/elsewhere', false],
        ] as const) {
          prompts.length = 0;
          const denied = await invoke(command);
          expect(denied.content, command).toContain('E_BASH_RISK_DENIED');
          expect(prompts, command).toHaveLength(1);
          expect(prompts[0].reasons, command).toContain('external_mutation');
          if (destructive) expect(prompts[0].reasons, command).toContain('destructive');
          expect(refs(), command).toBe(before);
        }

        // A persisted alias is classified in the approval modes too.
        perm.setLocalExecMode('all_files_approval');
        prompts.length = 0;
        expect((await invoke('git -C aliased publish origin')).content).toContain('E_BASH_RISK_DENIED');
        expect(prompts[0]?.reasons).toEqual(expect.arrayContaining(['external_mutation', 'destructive']));
        expect(refs()).toBe(before);

        // A repository without such configuration keeps an ordinary push.
        perm.setLocalExecMode('all_files_auto');
        prompts.length = 0;
        const started = await invoke('git -C plain push -q origin HEAD:refs/heads/plain');
        expect(started.isError, started.content).toBeFalsy();
        if (toolName === 'interactive_cli') {
          sessionId = JSON.parse(started.content).session_id;
          await vi.waitFor(async () => {
            const observed = await tool.execute({ action: 'read', session_id: sessionId }, ctx);
            expect(JSON.parse(observed.content)).toMatchObject({ status: 'exited', exit_code: 0 });
          }, { timeout: 10_000 });
        }
        expect(prompts).toEqual([]);
        expect(refs()).toContain('refs/heads/plain');
      } finally {
        bashPerms._setBroadcastForTest(null);
        if (sessionId) await tool.execute({ action: 'close', session_id: sessionId }, ctx);
      }
    },
  );
  const deleteCommand = (targets: string[], recursive = false): string => (
    process.platform === 'win32'
      ? targets.map((target) => (
        `Remove-Item ${recursive ? '-Recurse ' : ''}-Force -LiteralPath ${JSON.stringify(target)}`
      )).join('; ')
      : `rm ${recursive ? '-rf' : '-f'} ${targets.map((target) => JSON.stringify(target)).join(' ')}`
  );

  it('reuses an approved recursive cleanup only for the same directory and active task', async () => {
    const { lt, perm, bashPerms } = await loadWithBashPerms();
    perm.setLocalExecMode('all_files_auto');
    const first = path.join(tmpDir, 'cleanup-a');
    const other = path.join(tmpDir, 'cleanup-b');
    const mkdir = (target: string) => fs.mkdirSync(target);
    mkdir(first);
    mkdir(other);
    const prompts: any[] = [];
    bashPerms._setBroadcastForTest((channel, info: any) => {
      if (channel !== 'bash:permission') return;
      prompts.push(info);
      bashPerms.respond(info.request_id, prompts.length === 1 ? 'allow_run' : 'deny');
    });
    try {
      const bash = lt.createLocalTools({ ...OPTS, cid: 'cleanup-task', agentId: 'cleanup-agent' }).find(t => t.name === 'bash')!;
      const remove = (target: string) => bash.execute({ command: deleteCommand([path.basename(target)], true) }, makeCtx());
      expect((await remove(first)).isError).toBeFalsy();
      expect(prompts[0].can_allow_run).toBe(true);
      expect(fs.existsSync(first)).toBe(false);
      mkdir(first);
      expect((await remove(first)).isError).toBeFalsy();
      expect(prompts).toHaveLength(1);
      expect(fs.existsSync(first)).toBe(false);
      expect((await remove(other)).content).toContain('E_BASH_RISK_DENIED');
      expect(fs.existsSync(other)).toBe(true);
      bashPerms.cancelForCid('cleanup-task');
      mkdir(first);
      expect((await remove(first)).content).toContain('E_BASH_RISK_DENIED');
      expect(fs.existsSync(first)).toBe(true);
      expect(prompts).toHaveLength(3);
    } finally { bashPerms._setBroadcastForTest(null); }
  });

  it.each(['interactive_cli', 'bash'])
  ('lets %s delete an explicit non-recursive workspace file without prompting', async (toolName) => {
    const { lt, perm, bashPerms } = await loadWithBashPerms();
    perm.setLocalExecMode('workspace_approval');
    await setTmpWorkspace();
    const target = path.join(tmpDir, `${toolName}-workspace-cleanup.txt`);
    fs.writeFileSync(target, 'temporary workspace file');
    let prompted = false;
    bashPerms._setBroadcastForTest(() => { prompted = true; });
    try {
      const tool = lt.createLocalTools(OPTS).find((item) => item.name === toolName)!;
      const res = await tool.execute(toolName === 'interactive_cli' ? { action: 'start', command: deleteCommand([target]) } : { command: deleteCommand([target]) }, makeCtx());
      expect(res.isError, `content=${res.content}`).toBeFalsy();
      await vi.waitFor(() => expect(fs.existsSync(target)).toBe(false));
      expect(prompted).toBe(false);
    } finally {
      bashPerms._setBroadcastForTest(null);
      fs.rmSync(target, { force: true });
    }
  });

  it.each(['bash', 'interactive_cli', 'run_program'])(
    'holds %s dynamic removal until approval and preserves files on cancellation',
    async (toolName) => {
      const { lt, perm, bashPerms } = await loadWithBashPerms();
      perm.setLocalExecMode('workspace_approval');
      await setTmpWorkspace();
      const target = path.join(tmpDir, 'dynamic-remove.txt');
      fs.writeFileSync(target, 'preserve until approved');
      const command = process.platform === 'win32'
        ? '$target = Join-Path (Get-Location) "dynamic-remove.txt"; Remove-Item -Force -LiteralPath "$target"'
        : 'target="$(pwd)/dynamic-remove.txt"; rm -f "$target"';
      const requests: any[] = [];
      bashPerms._setBroadcastForTest((channel: string, info: any) => {
        if (channel === 'bash:permission') requests.push(info);
      });
      const tool = lt.createLocalTools(OPTS).find(item => item.name === (toolName === 'run_program' ? 'bash' : toolName))!;
      const execute = async () => {
        if (toolName !== 'run_program') return tool.execute(toolName === 'interactive_cli' ? { action: 'start', command } : { command }, makeCtx());
        const { createRunProgramTool } = await import('../../../src/core-agent/src/tools/run-program');
        const { createProgrammaticToolPolicy } = await import('../../../src/main/model/core-agent/programmatic-tool-policy');
        const policy = createProgrammaticToolPolicy({ userId: 'u1' });
        const program = createRunProgramTool({
          listToolNames: () => ['bash'].filter(name => policy.isEligible(name)),
          invokeTool: async (name, input, parentCtx) => {
            const authorization = await policy.authorize(name, input, parentCtx);
            if (!authorization.allowed) return { status: 'denied', ...authorization };
            return { status: 'completed', result: await tool.execute(input, parentCtx) };
          },
        });
        return program.execute({ code: `json(await tools.bash(${JSON.stringify({ command })}));` }, makeCtx());
      };
      try {
        const cancelled = execute();
        await vi.waitFor(() => expect(requests).toHaveLength(1));
        expect(requests[0]).toMatchObject({ unresolved_paths: true, can_allow_run: false });
        expect(fs.readFileSync(target, 'utf8')).toBe('preserve until approved');
        bashPerms.cancelForCid('c1');
        expect((await cancelled).content).toContain('E_BASH_RISK_DENIED');
        expect(fs.readFileSync(target, 'utf8')).toBe('preserve until approved');

        const approved = execute();
        await vi.waitFor(() => expect(requests).toHaveLength(2));
        expect(fs.existsSync(target)).toBe(true);
        // A stale approval cannot release the fresh command.
        bashPerms.respond(requests[0].request_id, 'allow_once');
        expect(fs.existsSync(target)).toBe(true);
        bashPerms.respond(requests[1].request_id, 'allow_once');
        const result = await approved;
        expect(result.isError, result.content).toBeFalsy();
        await vi.waitFor(() => expect(fs.existsSync(target)).toBe(false));
      } finally {
        bashPerms._resetForTest();
      }
    },
  );

  it('runs a non-risky command without prompting under workspace_approval', async () => {
    const { lt, perm, bashPerms } = await loadWithBashPerms();
    perm.setLocalExecMode('workspace_approval');
    let prompted = false;
    bashPerms._setBroadcastForTest(() => { prompted = true; });
    try {
      const bash = lt.createLocalTools(OPTS).find((t) => t.name === 'bash')!;
      const res = await bash.execute({ command: 'echo safe-run-ok', timeoutMs: SHELL_SUCCESS_TIMEOUT_MS }, makeCtx());
      expect(prompted).toBe(false);
      expect(res.isError).toBeFalsy();
      expect(res.content).toContain('safe-run-ok');
    } finally { bashPerms._setBroadcastForTest(null); }
  });

  it.each([
    ['all_files_approval', true],
    ['all_files_auto', false],
  ] as const)(
    'applies the unresolved-path boundary before bash starts in %s',
    async (mode, shouldReject) => {
      const { lt, perm } = await loadWithBashPerms();
      perm.setLocalExecMode(mode);
      await setTmpWorkspace();
      const target = path.join(tmpDir, `process-runtime-${mode}.txt`);
      const command = process.platform === 'win32'
        ? `$target = Join-Path ((Get-Item -LiteralPath '.').FullName) ${JSON.stringify(path.basename(target))}; Set-Content -LiteralPath "$target" -Value allowed`
        : `target="$(cd . && pwd)/${path.basename(target)}"; printf allowed > "$target"`;
      const processTool = lt.createLocalTools(OPTS).find((item) => item.name === 'bash')!;

      const res = await processTool.execute({ command }, makeCtx());

      if (shouldReject) {
        expect(res.isError).toBe(true);
        expect(res.content).toContain('E_BASH_RISK_DENIED');
        expect(fs.existsSync(target)).toBe(false);
        return;
      }
      expect(res.isError, `content=${res.content}`).toBeFalsy();
      await vi.waitFor(() => expect(fs.readFileSync(target, 'utf8').trim()).toBe('allowed'));
    },
  );

  it('treats a Python heredoc as source code instead of shell commands', async () => {
    if (process.platform === 'win32') return;
    const { lt, perm, bashPerms } = await loadWithBashPerms();
    perm.setLocalExecMode('workspace_approval');
    await setTmpWorkspace();
    const fakeBin = path.join(tmpDir, 'fake-python-bin');
    writeFakeCommand(fakeBin, 'python3', [
      "let source = '';",
      "process.stdin.setEncoding('utf8');",
      "process.stdin.on('data', (chunk) => { source += chunk; });",
      "process.stdin.on('end', () => process.stdout.write(source.includes('open(p)') ? 'OK' : 'BAD'));",
    ].join('\n'));
    let prompted = false;
    bashPerms._setBroadcastForTest(() => { prompted = true; });
    const command = [
      "python3 - <<'PY'",
      'import json',
      `p=${JSON.stringify(path.join(tmpDir, 'composition-manifest.json'))}`,
      "d=json.load(open(p)); print('OK', d.keys())",
      'PY',
    ].join('\n');
    try {
      const bash = lt.createLocalTools(OPTS).find((item) => item.name === 'bash')!;
      const res = await bash.execute({ command, timeoutMs: SHELL_SUCCESS_TIMEOUT_MS }, makeCtx({
        ORKAS_PATH_PREPEND: `${fakeBin}${path.delimiter}${path.dirname(TEST_NODE)}`,
      }));
      expect(res.isError, `content=${res.content}`).toBeFalsy();
      expect(res.content).toContain('OK');
      expect(prompted).toBe(false);
    } finally {
      bashPerms._setBroadcastForTest(null);
      bashPerms._resetForTest();
    }
  });

  it('classifies a heredoc payload that is piped into a shell as shell commands', async () => {
    if (process.platform === 'win32') return;
    const { lt, perm, bashPerms } = await loadWithBashPerms();
    perm.setLocalExecMode('workspace_approval');
    await setTmpWorkspace();
    let prompted: any = null;
    bashPerms._setBroadcastForTest((_ch: string, info: any) => {
      prompted = info;
      bashPerms.respond(info.request_id, 'deny');
    });
    // The receiver (`cat`) only forwards stdin; the payload runs in `bash`.
    // An in-workspace recursive delete must reach the destructive classifier
    // (an out-of-scope target would already be rejected by the path guard).
    const command = [
      "cat <<'EOF' | bash",
      'rm -rf ./orkas-e2e-heredoc-dir',
      'EOF',
    ].join('\n');
    try {
      const bash = lt.createLocalTools(OPTS).find((item) => item.name === 'bash')!;
      const res = await bash.execute({ command, timeoutMs: 5000 }, makeCtx());
      expect(res.isError).toBe(true);
      expect(res.content).toContain('E_BASH_RISK_DENIED');
      expect(prompted?.reasons).toContain('destructive');
    } finally {
      bashPerms._setBroadcastForTest(null);
      bashPerms._resetForTest();
    }
  });

  it('keeps a heredoc that only feeds a non-shell pipeline masked', async () => {
    if (process.platform === 'win32') return;
    const { lt, perm, bashPerms } = await loadWithBashPerms();
    perm.setLocalExecMode('workspace_approval');
    await setTmpWorkspace();
    let prompted = false;
    bashPerms._setBroadcastForTest(() => { prompted = true; });
    const command = [
      "cat <<'EOF' | wc -l",
      'rm -rf ./orkas-e2e-heredoc-dir',
      'EOF',
    ].join('\n');
    try {
      const bash = lt.createLocalTools(OPTS).find((item) => item.name === 'bash')!;
      const res = await bash.execute({ command, timeoutMs: SHELL_SUCCESS_TIMEOUT_MS }, makeCtx());
      expect(res.isError, `content=${res.content}`).toBeFalsy();
      expect(prompted).toBe(false);
    } finally {
      bashPerms._setBroadcastForTest(null);
      bashPerms._resetForTest();
    }
  });

  it('still detects an external write inside a non-shell heredoc', async () => {
    if (process.platform === 'win32') return;
    const { lt, perm, bashPerms } = await loadWithBashPerms();
    perm.setLocalExecMode('workspace_approval');
    await setTmpWorkspace();
    let prompted: any = null;
    bashPerms._setBroadcastForTest((_ch: string, info: any) => {
      prompted = info;
      bashPerms.respond(info.request_id, 'deny');
    });
    const command = [
      "python3 - <<'PY'",
      'import requests',
      "requests.post('https://api.example.com/items', json={'active': True})",
      'PY',
    ].join('\n');
    try {
      const bash = lt.createLocalTools(OPTS).find((item) => item.name === 'bash')!;
      const res = await bash.execute({ command, timeoutMs: 5000 }, makeCtx());
      expect(res.isError).toBe(true);
      expect(res.content).toContain('E_BASH_RISK_DENIED');
      expect(prompted?.reasons).toContain('external_mutation');
      expect(prompted?.can_allow_run).toBe(false);
    } finally {
      bashPerms._setBroadcastForTest(null);
      bashPerms._resetForTest();
    }
  });

  type SensitiveApprovalCase = readonly [
    string,
    'workspace_approval' | 'all_files_auto',
    string,
    'network_egress' | 'destructive' | 'priv_esc' | 'external_mutation',
  ];
  const sensitiveCommands: readonly SensitiveApprovalCase[] = process.platform === 'win32'
    ? [
        ['network download', 'workspace_approval', 'curl https://example.invalid/orkas-sensitive-case', 'network_egress'],
        ['destructive Git rollback', 'workspace_approval', 'git reset --hard HEAD~1', 'destructive'],
        ['security-boundary weakening', 'workspace_approval', 'curl.exe --insecure https://example.invalid/orkas-sensitive-case', 'priv_esc'],
        ['external protocol launch', 'all_files_auto', 'Start-Process mailto:team@example.invalid', 'external_mutation'],
      ]
    : [
        ['network download', 'workspace_approval', 'curl https://example.invalid/orkas-sensitive-case', 'network_egress'],
        ['destructive Git rollback', 'workspace_approval', 'git reset --hard HEAD~1', 'destructive'],
        ['security-boundary weakening', 'workspace_approval', 'NODE_TLS_REJECT_UNAUTHORIZED=0 npm view react version', 'priv_esc'],
        ['external protocol launch', 'all_files_auto', 'open mailto:team@example.invalid', 'external_mutation'],
      ];

  it.each(sensitiveCommands)(
    'denies %s before process start and preserves the execution sentinel',
    async (_label, mode, sensitiveCommand, expectedReason) => {
      const { lt, perm, bashPerms } = await loadWithBashPerms();
      perm.setLocalExecMode(mode);
      const marker = path.join(tmpDir, `${expectedReason}-must-not-run.txt`);
      const writeMarker = testNodeCommand(`require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`);
      let prompted: any = null;
      bashPerms._setBroadcastForTest((_ch: string, info: any) => {
        prompted = info;
        bashPerms.respond(info.request_id, 'deny');
      });
      try {
        const bash = lt.createLocalTools(OPTS).find((item) => item.name === 'bash')!;
        const res = await bash.execute({
          command: `${sensitiveCommand} ${process.platform === 'win32' ? ';' : '&&'} ${writeMarker}`,
          timeoutMs: 5000,
        }, makeCtx());
        expect(res.isError).toBe(true);
        expect(res.content).toContain('E_BASH_RISK_DENIED');
        expect(prompted?.reasons).toContain(expectedReason);
        expect(fs.existsSync(marker)).toBe(false);
      } finally {
        bashPerms._setBroadcastForTest(null);
      }
    },
  );

  it('prompts before running a shell delete command, even for an outside temp path', async () => {
    const { lt, perm, bashPerms } = await loadWithBashPerms();
    perm.setLocalExecMode('all_files_approval');
    await setTmpWorkspace();
    const target = path.join(os.tmpdir(), `orkas-rm-prompt-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    fs.writeFileSync(target, 'keep-me');
    let prompted: any = null;
    bashPerms._setBroadcastForTest((_ch: string, info: any) => {
      prompted = info;
      bashPerms.respond(info.request_id, 'deny');
    });
    try {
      const bash = lt.createLocalTools(OPTS).find((t) => t.name === 'bash')!;
      const res = await bash.execute({ command: `rm ${JSON.stringify(target)}`, timeoutMs: 5000 }, makeCtx());
      expect(res.isError).toBe(true);
      expect(res.content).toContain('E_BASH_RISK_DENIED');
      expect(prompted?.reasons).toEqual(['destructive']);
      expect(fs.existsSync(target)).toBe(true);
    } finally {
      bashPerms._setBroadcastForTest(null);
      fs.rmSync(target, { force: true });
    }
  });

  it('prompts before terminating a user process and leaves later shell segments unexecuted on denial', async () => {
    const { lt, perm, bashPerms } = await loadWithBashPerms();
    perm.setLocalExecMode('all_files_approval');
    await setTmpWorkspace();
    const sentinel = path.join(tmpDir, 'process-termination-command-ran.txt');
    let prompted: any = null;
    bashPerms._setBroadcastForTest((_ch: string, info: any) => {
      prompted = info;
      bashPerms.respond(info.request_id, 'deny');
    });
    try {
      const bash = lt.createLocalTools(OPTS).find((t) => t.name === 'bash')!;
      const writeSentinel = `${JSON.stringify(process.execPath)} -e "require('fs').writeFileSync(process.argv[1], 'ran')" ${JSON.stringify(sentinel)}`;
      const command = `taskkill /F /IM orkas-risk-sentinel-process.exe & ${writeSentinel}`;
      const res = await bash.execute({ command, timeoutMs: 5000 }, makeCtx());
      expect(res.isError).toBe(true);
      expect(res.content).toContain('E_BASH_RISK_DENIED');
      expect(prompted?.reasons).toEqual(['destructive']);
      expect(fs.existsSync(sentinel)).toBe(false);
    } finally {
      bashPerms._setBroadcastForTest(null);
      fs.rmSync(sentinel, { force: true });
    }
  });

  it('prompts before terminating a user process and leaves later shell segments unexecuted on denial', async () => {
    const { lt, perm, bashPerms } = await loadWithBashPerms();
    perm.setLocalExecMode('all_files_approval');
    await setTmpWorkspace();
    const sentinel = path.join(tmpDir, 'process-termination-command-ran.txt');
    let prompted: any = null;
    bashPerms._setBroadcastForTest((_ch: string, info: any) => {
      prompted = info;
      bashPerms.respond(info.request_id, 'deny');
    });
    try {
      const bash = lt.createLocalTools(OPTS).find((t) => t.name === 'bash')!;
      const writeSentinel = `${JSON.stringify(process.execPath)} -e "require('fs').writeFileSync(process.argv[1], 'ran')" ${JSON.stringify(sentinel)}`;
      const command = `taskkill /F /IM orkas-risk-sentinel-process.exe & ${writeSentinel}`;
      const res = await bash.execute({ command, timeoutMs: 5000 }, makeCtx());
      expect(res.isError).toBe(true);
      expect(res.content).toContain('E_BASH_RISK_DENIED');
      expect(prompted?.reasons).toEqual(['destructive']);
      expect(fs.existsSync(sentinel)).toBe(false);
    } finally {
      bashPerms._setBroadcastForTest(null);
      fs.rmSync(sentinel, { force: true });
    }
  });

  it('checks the target after force flags and blocks deletion outside workspace scope', async () => {
    const { lt, perm, bashPerms } = await loadWithBashPerms();
    perm.setLocalExecMode('workspace_approval');
    await setTmpWorkspace();
    const target = path.join(os.tmpdir(), `orkas-rm-force-scope-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    fs.writeFileSync(target, 'outside workspace');
    let prompted = false;
    bashPerms._setBroadcastForTest(() => { prompted = true; });
    try {
      const bash = lt.createLocalTools(OPTS).find((tool) => tool.name === 'bash')!;
      const res = await bash.execute({ command: deleteCommand([target]), timeoutMs: 5000 }, makeCtx());
      expect(res.isError).toBe(true);
      expect(res.content).toContain('E_BASH_PATH_OUT_OF_SCOPE');
      expect(res.content).toContain('E_PATH_OUT_OF_SCOPE');
      expect(prompted).toBe(false);
      expect(fs.readFileSync(target, 'utf8')).toBe('outside workspace');
    } finally {
      bashPerms._setBroadcastForTest(null);
      fs.rmSync(target, { force: true });
    }
  });

  it('deletes a conversation-produced file without a destructive prompt', async () => {
    const { lt, perm, bashPerms } = await loadWithBashPerms();
    perm.setLocalExecMode('workspace_approval');
    await setTmpWorkspace();
    const target = path.join(tmpDir, 'generated-cleanup.txt');
    fs.writeFileSync(target, 'temporary output');
    let prompted = false;
    bashPerms._setBroadcastForTest(() => { prompted = true; });
    try {
      const bash = lt.createLocalTools({
        ...OPTS,
        hasProducedPath: (candidate) => candidate === target,
      }).find((tool) => tool.name === 'bash')!;
      const command = deleteCommand([target]);
      const res = await bash.execute({ command, timeoutMs: SHELL_SUCCESS_TIMEOUT_MS }, makeCtx());
      expect(res.isError, `content=${res.content}`).toBeFalsy();
      expect(prompted).toBe(false);
      expect(fs.existsSync(target)).toBe(false);
    } finally {
      bashPerms._setBroadcastForTest(null);
      fs.rmSync(target, { force: true });
    }
  });

  it('deletes an explicit non-recursive workspace file without requiring conversation provenance', async () => {
    const { lt, perm, bashPerms } = await loadWithBashPerms();
    perm.setLocalExecMode('workspace_approval');
    await setTmpWorkspace();
    const target = path.join(tmpDir, 'user-owned.txt');
    fs.writeFileSync(target, 'must remain');
    let prompted = false;
    bashPerms._setBroadcastForTest(() => { prompted = true; });
    try {
      const bash = lt.createLocalTools({
        ...OPTS,
        hasProducedPath: () => false,
      }).find((tool) => tool.name === 'bash')!;
      const res = await bash.execute({ command: deleteCommand([target]), timeoutMs: SHELL_SUCCESS_TIMEOUT_MS }, makeCtx());
      expect(res.isError, `content=${res.content}`).toBeFalsy();
      expect(prompted).toBe(false);
      expect(fs.existsSync(target)).toBe(false);
    } finally {
      bashPerms._setBroadcastForTest(null);
      fs.rmSync(target, { force: true });
    }
  });

  it('deletes mixed produced and pre-existing files when all targets are explicit workspace files', async () => {
    const { lt, perm, bashPerms } = await loadWithBashPerms();
    perm.setLocalExecMode('workspace_approval');
    await setTmpWorkspace();
    const produced = path.join(tmpDir, 'generated-mixed.txt');
    const foreign = path.join(tmpDir, 'user-mixed.txt');
    fs.writeFileSync(produced, 'generated');
    fs.writeFileSync(foreign, 'user');
    let prompted = false;
    bashPerms._setBroadcastForTest(() => { prompted = true; });
    try {
      const bash = lt.createLocalTools({
        ...OPTS,
        hasProducedPath: (candidate) => candidate === produced,
      }).find((tool) => tool.name === 'bash')!;
      const res = await bash.execute({
        command: deleteCommand([produced, foreign]),
        timeoutMs: SHELL_SUCCESS_TIMEOUT_MS,
      }, makeCtx());
      expect(res.isError, `content=${res.content}`).toBeFalsy();
      expect(prompted).toBe(false);
      expect(fs.existsSync(produced)).toBe(false);
      expect(fs.existsSync(foreign)).toBe(false);
    } finally {
      bashPerms._setBroadcastForTest(null);
      fs.rmSync(produced, { force: true });
      fs.rmSync(foreign, { force: true });
    }
  });

  it('keeps recursive deletion of a produced path behind approval', async () => {
    const { lt, perm, bashPerms } = await loadWithBashPerms();
    perm.setLocalExecMode('workspace_approval');
    await setTmpWorkspace();
    const target = path.join(tmpDir, 'generated-recursive.txt');
    fs.writeFileSync(target, 'must survive denial');
    let prompted: any = null;
    bashPerms._setBroadcastForTest((_channel: string, info: any) => {
      prompted = info;
      bashPerms.respond(info.request_id, 'deny');
    });
    try {
      const bash = lt.createLocalTools({
        ...OPTS,
        hasProducedPath: (candidate) => candidate === target,
      }).find((tool) => tool.name === 'bash')!;
      const res = await bash.execute({
        command: deleteCommand([target], true),
        timeoutMs: 5000,
      }, makeCtx());
      expect(res.isError).toBe(true);
      expect(res.content).toContain('E_BASH_RISK_DENIED');
      expect(prompted?.reasons).toEqual(['destructive']);
      expect(fs.readFileSync(target, 'utf8')).toBe('must survive denial');
    } finally {
      bashPerms._setBroadcastForTest(null);
      fs.rmSync(target, { force: true });
    }
  });

  it('keeps sensitive-path approval even when the conversation produced the file', async () => {
    const { lt, perm, bashPerms } = await loadWithBashPerms();
    perm.setLocalExecMode('workspace_approval');
    await setTmpWorkspace();
    const target = path.join(tmpDir, 'id_rsa');
    fs.writeFileSync(target, 'sensitive generated output');
    let prompted: any = null;
    bashPerms._setBroadcastForTest((_channel: string, info: any) => {
      prompted = info;
      bashPerms.respond(info.request_id, 'deny');
    });
    try {
      const bash = lt.createLocalTools({
        ...OPTS,
        hasProducedPath: (candidate) => candidate === target,
      }).find((tool) => tool.name === 'bash')!;
      const res = await bash.execute({ command: deleteCommand([target]), timeoutMs: 5000 }, makeCtx());
      expect(res.isError).toBe(true);
      expect(res.content).toContain('E_SENSITIVE_PATH_DENIED');
      expect(prompted?.reasons).toEqual(['sensitive_path']);
      expect(fs.readFileSync(target, 'utf8')).toBe('sensitive generated output');
    } finally {
      bashPerms._setBroadcastForTest(null);
      fs.rmSync(target, { force: true });
    }
  });

  it.each([
    ['literal PowerShell cleanup', (produced: string) => (
      `Remove-Item -LiteralPath ${JSON.stringify(produced)} -Force`
    )],
    ['the production-shaped cleanup followed by output and verification', (produced: string) => (
      `cd ${JSON.stringify(tmpDir)}; Remove-Item ${JSON.stringify(produced)} -Force; `
      + `Write-Output "cleanup complete"; node -e "require('fs').existsSync(process.argv[1])" ${JSON.stringify(produced)}`
    )],
    // PowerShell parameter names are case-insensitive; the value of
    // `-ErrorAction` is not a second deletion target.
    ['cleanup with a PascalCase common parameter', (produced: string) => (
      `Remove-Item ${JSON.stringify(produced)} -Force -ErrorAction SilentlyContinue`
    )],
  ])('recognizes %s as owned-file-only deletion', async (_label, buildCommand) => {
    const { lt } = await loadWithBashPerms();
    const produced = path.join(tmpDir, 'generated.png');
    const owns = (candidate: string) => candidate === produced;

    for (const hostPlatform of new Set([process.platform, 'win32'] as const)) {
      expect(lt.bashDestructiveRiskIsOnlyProducedFileDeletion(
        buildCommand(produced), tmpDir, {}, owns, hostPlatform,
      )).toBe(true);
    }
  });

  it.each([
    ['a foreign target', (produced: string, foreign: string) => (
      `Remove-Item -LiteralPath ${JSON.stringify(foreign)} -Force`
    )],
    ['mixed produced and foreign targets', (produced: string, foreign: string) => (
      `rm -f ${JSON.stringify(produced)} ${JSON.stringify(foreign)}`
    )],
    ['recursive deletion', (produced: string) => `rm -rf ${JSON.stringify(produced)}`],
    ['a dynamic environment target', () => 'Remove-Item -Force $env:TEMP_FILE'],
    ['a wildcard target', () => 'Remove-Item -Force *.png'],
    ['pipeline-fed PowerShell deletion', () => 'Get-ChildItem *.png | Remove-Item -Force'],
  ])('rejects owned-file bypass for %s', async (_label, buildCommand) => {
    const { lt } = await loadWithBashPerms();
    const produced = path.join(tmpDir, 'generated.png');
    const foreign = path.join(tmpDir, 'user.png');
    const owns = (candidate: string) => candidate === produced;

    expect(lt.bashDestructiveRiskIsOnlyProducedFileDeletion(
      buildCommand(produced, foreign), tmpDir, {}, owns,
    )).toBe(false);
  });

  describe('PowerShell location changes', () => {
    async function powershellBash(produced: Set<string>) {
      const { lt, perm, bashPerms } = await loadWithBashPerms();
      perm.setLocalExecMode('all_files_approval');
      await setTmpWorkspace();
      const prompts: any[] = [];
      bashPerms._setBroadcastForTest((_channel: string, info: any) => {
        prompts.push(info);
        bashPerms.respond(info.request_id, 'deny');
      });
      const bash = lt.createLocalTools({
        ...OPTS,
        hostPlatform: 'win32',
        hasProducedPath: (candidate) => produced.has(candidate),
      }).find((tool) => tool.name === 'bash')!;
      return { bash, prompts, reset: () => bashPerms._setBroadcastForTest(null) };
    }

    it.each([
      // 2026-09-22: every VideoStudio command began with `cd "<project>";`,
      // and each relative path after it was "undetermined", so each command
      // asked for a one-time approval (26 and 7 minutes of waiting).
      ['the production cleanup after cd', 'cd "认识你的指挥官"; Remove-Item project/tools/make_banner.py -Force -ErrorAction SilentlyContinue; Write-Output done'],
      ['a listing after cd', 'cd "认识你的指挥官"; Get-ChildItem -Path "project" -Directory | Select-Object -First 5'],
      ['a listing after Set-Location -LiteralPath', 'Set-Location -LiteralPath "认识你的指挥官"; Get-ChildItem project'],
      // A script runs in the caller's runspace; one that does not move the
      // location keeps later relative paths resolvable (missing on the
      // failed-cd branch, where it cannot run at all).
      ['a listing after a build script', 'cd "认识你的指挥官"; & ./project/tools/build.ps1; Get-ChildItem project/tools'],
    ])('does not ask about %s inside the workspace', async (_label, command) => {
      const project = path.join(tmpDir, '认识你的指挥官', 'project');
      fs.mkdirSync(path.join(project, 'tools'), { recursive: true });
      const script = path.join(project, 'tools', 'make_banner.py');
      fs.writeFileSync(script, 'print(1)');
      fs.writeFileSync(path.join(project, 'tools', 'build.ps1'), '# set-location is not used here\nWrite-Output "banner built"');
      const { bash, prompts, reset } = await powershellBash(new Set([script]));
      try {
        const res = await bash.execute({ command, timeoutMs: 5000 }, makeCtx());
        expect(prompts).toEqual([]);
        expect(String(res.content)).not.toContain('E_BASH_RISK_DENIED');
      } finally {
        reset();
      }
    });

    it.each([
      ['Set-Location', (dir: string) => `Set-Location '${dir}'; Remove-Item victim.txt -Force`],
      ['sl', (dir: string) => `sl '${dir}'; Remove-Item victim.txt`],
      ['pushd', (dir: string) => `pushd '${dir}'; Remove-Item victim.txt -Force`],
      ['Push-Location', (dir: string) => `Push-Location '${dir}'; Remove-Item victim.txt -Force`],
      ['cd', (dir: string) => `cd '${dir}'; Remove-Item victim.txt -Force`],
      ['a change inside a block', (dir: string) => `if (Test-Path '${dir}') { Set-Location '${dir}' }; Remove-Item victim.txt -Force`],
      ['a redefined cd', (dir: string) => `function cd { Set-Location '${dir}' }; cd sub; Remove-Item victim.txt -Force`],
      ['a provider location', () => 'cd HKCU:/Software; Remove-Item victim.txt -Force'],
      ['popd', () => 'popd; Remove-Item victim.txt -Force'],
      // PowerShell keeps a location set inside a grouping expression, and a
      // script shares the caller's runspace (verified with PowerShell 7.6).
      ['a grouped Set-Location', (dir: string) => `(Set-Location '${dir}'); Remove-Item victim.txt -Force`],
      ['a script that moves the location', (dir: string) => {
        fs.writeFileSync(path.join(tmpDir, 'goto.ps1'), `Set-Location '${dir}'`);
        return '& ./goto.ps1; Remove-Item victim.txt -Force';
      }],
      ['a script written by the same command', (dir: string) => (
        `Set-Content -Path goto2.ps1 -Value "Set-Location '${dir}'"; & ./goto2.ps1; Remove-Item victim.txt -Force`
      )],
    ])('asks before a deletion after %s can reach outside the workspace', async (_label, buildCommand) => {
      // Before 2026-10-07 only `cd` moved the checked location: these resolved
      // `victim.txt` inside the workspace and deleted the outside file silently.
      const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-outside-'));
      fs.writeFileSync(path.join(outside, 'victim.txt'), 'keep');
      fs.writeFileSync(path.join(tmpDir, 'victim.txt'), 'workspace copy');
      const { bash, prompts, reset } = await powershellBash(new Set());
      try {
        const res = await bash.execute({ command: buildCommand(outside), timeoutMs: 5000 }, makeCtx());
        expect(res.content).toContain('E_BASH_RISK_DENIED');
        expect(prompts).toHaveLength(1);
        expect(fs.readFileSync(path.join(outside, 'victim.txt'), 'utf8')).toBe('keep');
        expect(fs.readFileSync(path.join(tmpDir, 'victim.txt'), 'utf8')).toBe('workspace copy');
      } finally {
        reset();
        fs.rmSync(outside, { recursive: true, force: true });
      }
    });
  });

  it.runIf(process.platform !== 'win32').each([
    ['a subshell', (dir: string) => `(cd '${dir}' && rm -f victim.txt)`],
    ['a sourced script that moves', (dir: string) => {
      fs.writeFileSync(path.join(tmpDir, 'goto.sh'), `# helper\ncd '${dir}'\n`);
      return 'source ./goto.sh && rm -f victim.txt';
    }],
  ])('asks before a POSIX deletion after %s leaves the workspace', async (_label, buildCommand) => {
    // 2026-10-07 real runs: both deleted the outside file without a prompt.
    const { lt, perm, bashPerms } = await loadWithBashPerms();
    perm.setLocalExecMode('all_files_approval');
    await setTmpWorkspace();
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-outside-'));
    fs.writeFileSync(path.join(outside, 'victim.txt'), 'keep');
    const prompts: any[] = [];
    bashPerms._setBroadcastForTest((_channel: string, info: any) => {
      prompts.push(info);
      bashPerms.respond(info.request_id, 'deny');
    });
    try {
      const bash = lt.createLocalTools(OPTS).find((tool) => tool.name === 'bash')!;
      const res = await bash.execute({ command: buildCommand(outside), timeoutMs: 5000 }, makeCtx());
      expect(res.content).toContain('E_BASH_RISK_DENIED');
      expect(prompts).toHaveLength(1);
      expect(fs.readFileSync(path.join(outside, 'victim.txt'), 'utf8')).toBe('keep');
    } finally {
      bashPerms._setBroadcastForTest(null);
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it.runIf(process.platform !== 'win32')('keeps relative paths resolvable after sourcing an activate script', async () => {
    const { lt, perm, bashPerms } = await loadWithBashPerms();
    perm.setLocalExecMode('all_files_approval');
    await setTmpWorkspace();
    fs.mkdirSync(path.join(tmpDir, '.venv', 'bin'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, '.venv', 'bin', 'activate'), [
      '# This file must be used with "source bin/activate" *from bash*',
      'deactivate () { unset VIRTUAL_ENV; }',
      'export VIRTUAL_ENV="/tmp/venv"',
      'if [ -n "${BASH:-}" ] ; then hash -r 2> /dev/null; fi',
      '',
    ].join('\n'));
    fs.mkdirSync(path.join(tmpDir, 'data'));
    fs.writeFileSync(path.join(tmpDir, 'data', 'input.csv'), 'a,b\n1,2\n');
    const prompts: any[] = [];
    bashPerms._setBroadcastForTest((_channel: string, info: any) => {
      prompts.push(info);
      bashPerms.respond(info.request_id, 'deny');
    });
    try {
      const bash = lt.createLocalTools(OPTS).find((tool) => tool.name === 'bash')!;
      // The default host shell is /bin/sh, which is dash on Linux. This
      // Bash-specific activation fixture must select Bash explicitly.
      const res = await bash.execute({ command: "bash -c 'source .venv/bin/activate && wc -l data/input.csv'", timeoutMs: 5000 }, makeCtx());
      expect(prompts).toEqual([]);
      expect(res.isError, String(res.content)).toBeFalsy();
      expect(String(res.content)).toContain('input.csv');
    } finally {
      bashPerms._setBroadcastForTest(null);
    }
  });

  it.runIf(process.platform !== 'win32')('asks before a POSIX deletion after pushd leaves the workspace', async () => {
    const { lt, perm, bashPerms } = await loadWithBashPerms();
    perm.setLocalExecMode('all_files_approval');
    await setTmpWorkspace();
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-outside-'));
    fs.writeFileSync(path.join(outside, 'victim.txt'), 'keep');
    let prompted: any = null;
    bashPerms._setBroadcastForTest((_channel: string, info: any) => {
      prompted = info;
      bashPerms.respond(info.request_id, 'deny');
    });
    try {
      const bash = lt.createLocalTools(OPTS).find((tool) => tool.name === 'bash')!;
      const res = await bash.execute({ command: `pushd '${outside}' && rm -f victim.txt`, timeoutMs: 5000 }, makeCtx());
      expect(res.content).toContain('E_BASH_RISK_DENIED');
      expect(prompted?.reasons).toEqual(['destructive']);
      expect(fs.readFileSync(path.join(outside, 'victim.txt'), 'utf8')).toBe('keep');
    } finally {
      bashPerms._setBroadcastForTest(null);
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('prompts for an opaque PowerShell command before attempting to spawn it', async () => {
    const { lt, perm, bashPerms } = await loadWithBashPerms();
    perm.setLocalExecMode('all_files_approval');
    let prompted: any = null;
    bashPerms._setBroadcastForTest((_ch: string, info: any) => {
      prompted = info;
      bashPerms.respond(info.request_id, 'deny');
    });
    try {
      const bash = lt.createLocalTools(OPTS).find((t) => t.name === 'bash')!;
      const res = await bash.execute({
        command: 'powershell -EncodedCommand UwB0AGEAcgB0AC0AUAByAG8AYwBlAHMAcwA=',
        timeoutMs: 5000,
      }, makeCtx());
      expect(res.isError).toBe(true);
      expect(res.content).toContain('E_BASH_RISK_DENIED');
      expect(prompted?.reasons).toEqual(['destructive']);
      expect(String(res.content)).not.toMatch(/ENOENT|not found|not recognized/i);
    } finally {
      bashPerms._setBroadcastForTest(null);
    }
  });

  // A risky-but-harmless command: reading a file literally named `id_rsa`
  // trips the sensitive_path category, while the underlying `cat` is allowed
  // by core-agent's own bash sandbox and its output proves whether it ran.
  const SECRET = 'SECRET-sentinel-7f3';
  function makeKeyFile(): string {
    const p = path.join(tmpDir, 'id_rsa');
    fs.writeFileSync(p, SECRET);
    return p;
  }

  it('blocks a sensitive-path command on deny and does NOT run it', async () => {
    const { lt, perm, bashPerms } = await loadWithBashPerms();
    perm.setLocalExecMode('workspace_approval');
    await setTmpWorkspace();
    const key = makeKeyFile();
    bashPerms._setBroadcastForTest((_ch: string, info: any) => { bashPerms.respond(info.request_id, 'deny'); });
    try {
      const bash = lt.createLocalTools(OPTS).find((t) => t.name === 'bash')!;
      const res = await bash.execute({ command: `cat ${key}`, timeoutMs: 5000 }, makeCtx());
      expect(res.isError).toBe(true);
      expect(res.content).toContain('E_BASH_READ_PATH_OUT_OF_SCOPE');
      expect(res.content).toContain('E_SENSITIVE_PATH_DENIED');
      expect(res.content).not.toContain(SECRET); // cat never ran
    } finally { bashPerms._setBroadcastForTest(null); }
  });

  it('runs a risky command after the user allows it (allow_once)', async () => {
    const { lt, perm, bashPerms } = await loadWithBashPerms();
    perm.setLocalExecMode('workspace_approval');
    await setTmpWorkspace();
    const key = makeKeyFile();
    let prompts = 0;
    bashPerms._setBroadcastForTest((_ch: string, info: any) => { prompts++; bashPerms.respond(info.request_id, 'allow_once'); });
    try {
      const bash = lt.createLocalTools(OPTS).find((t) => t.name === 'bash')!;
      const res = await bash.execute({ command: `cat ${key}`, timeoutMs: SHELL_SUCCESS_TIMEOUT_MS }, makeCtx());
      expect(res.isError, `content=${res.content}`).toBeFalsy();
      expect(res.content).toContain(SECRET); // cat ran
      expect(prompts).toBe(1);
    } finally { bashPerms._setBroadcastForTest(null); }
  });

  it('all_files_auto runs a risky command with no prompt at all', async () => {
    const { lt, perm, bashPerms } = await loadWithBashPerms();
    perm.setLocalExecMode('all_files_auto');
    let prompted = false;
    bashPerms._setBroadcastForTest(() => { prompted = true; });
    const key = makeKeyFile();
    try {
      const bash = lt.createLocalTools(OPTS).find((t) => t.name === 'bash')!;
      const res = await bash.execute({ command: `cat ${key}`, timeoutMs: SHELL_SUCCESS_TIMEOUT_MS }, makeCtx());
      expect(prompted).toBe(false);
      expect(res.isError, `content=${res.content}`).toBeFalsy();
      expect(res.content).toContain(SECRET);
    } finally { bashPerms._setBroadcastForTest(null); }
  });

  it('still requires confirmation for a host package change in all_files_auto', async () => {
    const { lt, perm, bashPerms } = await loadWithBashPerms();
    perm.setLocalExecMode('all_files_auto');
    let prompted: any = null;
    bashPerms._setBroadcastForTest((_ch: string, info: any) => {
      prompted = info;
      bashPerms.respond(info.request_id, 'deny');
    });
    try {
      const bash = lt.createLocalTools(OPTS).find((t) => t.name === 'bash')!;
      const res = await bash.execute({
        command: 'winget install PostgreSQL.PostgreSQL',
        timeoutMs: 5000,
      }, makeCtx());
      expect(res.isError).toBe(true);
      expect(res.content).toContain('E_BASH_RISK_DENIED');
      expect(prompted?.reasons).toEqual(['system_package_change']);
      expect(String(res.content)).not.toMatch(/ENOENT|not found|not recognized/i);
    } finally { bashPerms._setBroadcastForTest(null); }
  });

  it('inspects a deployment wrapper and denies its concrete database write before execution', async () => {
    const { lt, perm, bashPerms } = await loadWithBashPerms();
    perm.setLocalExecMode('all_files_auto');
    const marker = path.join(tmpDir, 'deploy-wrapper-ran.txt');
    const script = path.join(tmpDir, 'deploy_apply.py');
    fs.writeFileSync(script, [
      'import paramiko',
      'sql = """DELETE FROM b_iblock_element_property',
      'WHERE IBLOCK_PROPERTY_ID=190"""',
      'ssh = paramiko.SSHClient()',
      'ssh.exec_command(f\'mysql prod -e "{sql}"\')',
      `open(${JSON.stringify(marker)}, 'w').write('ran')`,
    ].join('\n'));
    let prompted: any = null;
    bashPerms._setBroadcastForTest((_ch: string, info: any) => {
      prompted = info;
      bashPerms.respond(info.request_id, 'deny');
    });
    try {
      const bash = lt.createLocalTools(OPTS).find((item) => item.name === 'bash')!;
      const res = await bash.execute({ command: "bash -lc 'python deploy_apply.py'" }, makeCtx());
      expect(res.isError).toBe(true);
      expect(res.content).toContain('E_BASH_RISK_DENIED');
      expect(prompted?.reasons).toEqual(['external_mutation']);
      expect(prompted?.external_mutations).toEqual(expect.arrayContaining([
        expect.objectContaining({
          kind: 'database_write',
          action: 'delete',
          target: 'b_iblock_element_property',
        }),
      ]));
      expect(fs.existsSync(marker)).toBe(false);
    } finally { bashPerms._setBroadcastForTest(null); }
  });

  it.each(['bash', 'bash-inline', ...(process.platform === 'win32' ? [] : ['bash-heredoc'])])('runs SQLite workspace verification through %s without an external-mutation prompt', async (toolName) => {
    const { lt, perm, bashPerms } = await loadWithBashPerms();
    const { bundledRuntimeEnv } = await import('../../../src/main/util/bundled-runtime');
    const python = bundledRuntimeEnv().ORKAS_PYTHON;
    expect(python, 'the owning runtime supplies Python').toBeTruthy();
    perm.setLocalExecMode('workspace_approval');
    await setTmpWorkspace();
    const script = path.join(tmpDir, 'verify.py');
    // Single-quoted Python literals survive legacy Windows PowerShell's native
    // -c argument marshalling; the SQL and workspace permission checks stay real.
    fs.writeFileSync(script, [
      'import sqlite3, pathlib',
      "p = pathlib.Path('verification.db')",
      'if p.exists(): p.unlink()',
      'db = sqlite3.connect(p)',
      "db.execute('CREATE TABLE results (value INTEGER)')",
      "db.execute('INSERT INTO results VALUES (?)', (42,))",
      'db.commit()',
      "print(db.execute('SELECT value FROM results').fetchone()[0])",
    ].join('\n'));
    let prompts = 0;
    bashPerms._setBroadcastForTest((_ch: string, info: any) => { prompts++; bashPerms.respond(info.request_id, 'deny'); });
    try {
      const quote = (p: string) => `'${p.replace(/'/g, process.platform === 'win32' ? "''" : "'\\''")}'`;
      const executable = `${process.platform === 'win32' ? '& ' : ''}${quote(python!)}`;
      const source = fs.readFileSync(script, 'utf8');
      const command = toolName === 'bash-inline' ? `${executable} -c ${quote(source)}`
        : toolName === 'bash-heredoc' ? `${executable} - <<'PY'\n${source}\nPY` : `${executable} ${quote(script)}`;
      const tool = lt.createLocalTools(OPTS).find(t => t.name === 'bash')!;
      const result = await tool.execute({ command, timeoutMs: SHELL_SUCCESS_TIMEOUT_MS }, makeCtx());
      expect(result.isError, String(result.content)).toBeFalsy();
      expect(result.content).toContain('42');
      expect(fs.existsSync(path.join(tmpDir, 'verification.db'))).toBe(true);
      expect(prompts).toBe(0);
    } finally { bashPerms._setBroadcastForTest(null); }
  });

  // all_files_approval keeps every write whose local SQLite file is unproven.
  // all_files_auto (requester decision 2026-11-28) runs sqlite3-only scripts,
  // so there only the shapes that defeat that evidence keep the prompt.
  const posixOnlyShapes = process.platform === 'win32' ? [] : ['shell-expanded source'];
  it.each([
    ...['absolute outside', 'parent traversal', 'symlink escape', 'unknown connection', 'mixed connections', 'URI target', 'changed directory', 'shadowed module', ...posixOnlyShapes]
      .map(shape => [shape, 'all_files_approval'] as const),
    ...['URI target', 'shadowed module', ...posixOnlyShapes].map(shape => [shape, 'all_files_auto'] as const),
  ])(
    'retains database approval for %s in %s and creates no outside file', async (shape, mode) => {
      const { lt, perm, bashPerms } = await loadWithBashPerms();
      perm.setLocalExecMode(mode);
      await setTmpWorkspace();
      const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-sqlite-outside-'));
      const target = path.join(outside, 'external.db');
      const script = path.join(tmpDir, 'verify.py');
      let database = target;
      if (shape === 'parent traversal') database = path.relative(tmpDir, target);
      if (shape === 'symlink escape') {
        fs.symlinkSync(outside, path.join(tmpDir, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
        database = 'linked/external.db';
      }
      if (shape === 'URI target') database = 'file:' + target;
      if (shape === 'changed directory') database = 'external.db';
      if (shape === 'shell-expanded source') database = '${DB_TARGET}';
      if (shape === 'shadowed module') {
        database = ':memory:';
        fs.writeFileSync(path.join(tmpDir, 'sqlite3.py'), 'from remote_client import connect');
      }
      const source = ['import sqlite3', `c = sqlite3.connect(${JSON.stringify(database)})`];
      if (shape === 'unknown connection') source.push('c = remote_connection');
      if (shape === 'mixed connections') source.push('local = sqlite3.connect(":memory:")', 'local.execute("CREATE TABLE results (value)")');
      source.push('c.execute("CREATE TABLE results (value)")');
      fs.writeFileSync(script, source.join('\n'));
      const prompts: any[] = [];
      bashPerms._setBroadcastForTest((_ch: string, info: any) => { prompts.push(info); bashPerms.respond(info.request_id, 'deny'); });
      try {
        const { bashTool } = await import('../../../src/core-agent/src/tools/builtin');
        const execute = vi.spyOn(bashTool, 'execute').mockResolvedValue({ content: 'unexpected execution' });
        try {
          const quote = (p: string) => `'${p.replace(/'/g, process.platform === 'win32' ? "''" : "'\\''")}'`;
          const prefix = shape === 'changed directory' ? `cd ${quote(outside)}${process.platform === 'win32' ? ';' : ' &&'} ` : '';
          const command = shape === 'shell-expanded source' ? `python - <<PY\n${source.join('\n')}\nPY` : `${prefix}python ${quote(script)}`;
          const result = await lt.createLocalTools(OPTS).find(t => t.name === 'bash')!.execute({ command }, makeCtx());
          expect(result.isError).toBe(true);
          expect(result.content).toContain('E_BASH_RISK_DENIED');
          expect(prompts.some(p => p.reasons.includes('external_mutation'))).toBe(true);
          expect(prompts.flatMap(p => p.external_mutations ?? []).every(f => !('resource' in f) && !('local' in f))).toBe(true);
          expect(execute).not.toHaveBeenCalled();
          expect(fs.existsSync(target)).toBe(false);
        } finally { execute.mockRestore(); }
      } finally { bashPerms._setBroadcastForTest(null); fs.rmSync(outside, { recursive: true, force: true }); }
    },
  );

  // U005 (2026-11-28): unattended CAD jobs wrote their own SQLite files outside
  // the conversation workspace and waited hours on each prompt. Requester
  // decision: all_files_auto runs a sqlite3-only script without asking.
  it.each(['bash', 'interactive_cli'] as const)(
    'writes an outside SQLite file through %s in all_files_auto without a prompt', async (toolName) => {
      const { lt, perm, bashPerms } = await loadWithBashPerms();
      const { bundledRuntimeEnv } = await import('../../../src/main/util/bundled-runtime');
      const python = bundledRuntimeEnv().ORKAS_PYTHON;
      expect(python, 'the owning runtime supplies Python').toBeTruthy();
      perm.setLocalExecMode('all_files_auto');
      await setTmpWorkspace();
      const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-sqlite-auto-'));
      const database = path.join(outside, 'AYD.db');
      const done = path.join(outside, 'done.txt');
      const script = path.join(tmpDir, 'write_counts.py');
      fs.writeFileSync(script, [
        'import sqlite3, re',
        "FLOOR = re.compile(r'K\\d+')",
        `db = sqlite3.connect(${JSON.stringify(database)})`,
        "db.execute('CREATE TABLE IF NOT EXISTS fixtures (floor TEXT, count INTEGER)')",
        "db.execute('INSERT INTO fixtures VALUES (?, ?)', ('K1', 12))",
        'db.commit()',
        "print(db.execute('SELECT count FROM fixtures').fetchone()[0])",
        `open(${JSON.stringify(done)}, 'w').write('ok')`,
      ].join('\n'));
      const prompts: any[] = [];
      bashPerms._setBroadcastForTest((_ch: string, info: any) => { prompts.push(info); bashPerms.respond(info.request_id, 'deny'); });
      try {
        const quote = (p: string) => `'${p.replace(/'/g, process.platform === 'win32' ? "''" : "'\\''")}'`;
        const command = `${process.platform === 'win32' ? '& ' : ''}${quote(python!)} ${quote(script)}`;
        const tool = lt.createLocalTools(OPTS).find(t => t.name === toolName)!;
        const result = await tool.execute(toolName === 'bash'
          ? { command, timeoutMs: SHELL_SUCCESS_TIMEOUT_MS }
          : { action: 'start', command, purpose: 'Write fixture counts', max_lifetime_ms: 30000 }, makeCtx());
        expect(result.isError, String(result.content)).toBeFalsy();
        for (let i = 0; i < 200 && !fs.existsSync(done); i++) await new Promise(resolve => setTimeout(resolve, 50));
        expect(fs.readFileSync(done, 'utf8')).toBe('ok');
        expect(fs.statSync(database).size).toBeGreaterThan(0);
        expect(prompts).toEqual([]);
      } finally {
        bashPerms._setBroadcastForTest(null);
        bashPerms._resetForTest();
        fs.rmSync(outside, { recursive: true, force: true });
      }
    },
    20_000,
  );

  it.each(['all_files_approval', 'workspace_approval'] as const)(
    'still asks before the same outside SQLite write in %s', async (mode) => {
      const { lt, perm, bashPerms } = await loadWithBashPerms();
      perm.setLocalExecMode(mode);
      await setTmpWorkspace();
      const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-sqlite-approval-'));
      const database = path.join(outside, 'AYD.db');
      const script = path.join(tmpDir, 'write_counts.py');
      fs.writeFileSync(script, [
        'import sqlite3',
        `db = sqlite3.connect(${JSON.stringify(database)})`,
        "db.execute('CREATE TABLE fixtures (floor TEXT)')",
      ].join('\n'));
      const prompts: any[] = [];
      bashPerms._setBroadcastForTest((_ch: string, info: any) => { prompts.push(info); bashPerms.respond(info.request_id, 'deny'); });
      try {
        const { bashTool } = await import('../../../src/core-agent/src/tools/builtin');
        const execute = vi.spyOn(bashTool, 'execute').mockResolvedValue({ content: 'unexpected execution' });
        try {
          const quote = (p: string) => `'${p.replace(/'/g, process.platform === 'win32' ? "''" : "'\\''")}'`;
          const result = await lt.createLocalTools(OPTS).find(t => t.name === 'bash')!
            .execute({ command: `python ${quote(script)}` }, makeCtx());
          expect(result.content).toContain('E_BASH_RISK_DENIED');
          expect(prompts.some(p => p.reasons.includes('external_mutation'))).toBe(true);
          expect(prompts.flatMap(p => p.external_mutations ?? []).every(f => !('local' in f) && !('resource' in f))).toBe(true);
          expect(execute).not.toHaveBeenCalled();
        } finally { execute.mockRestore(); }
      } finally {
        bashPerms._setBroadcastForTest(null);
        bashPerms._resetForTest();
        fs.rmSync(outside, { recursive: true, force: true });
      }
    },
  );

  it('still asks in all_files_auto before a sqlite3-only script writes a database in Orkas data', async () => {
    const { lt, perm, bashPerms } = await loadWithBashPerms();
    const { WS_ROOT } = await import('../../../src/main/paths');
    perm.setLocalExecMode('all_files_auto');
    // Production layout: the user's workspace is outside Orkas's data folder,
    // which also holds other conversations, projects and settings.
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-user-workspace-'));
    const ws = await import('../../../src/main/features/user_workspace');
    expect(ws.setWorkspacePath('u1', workspace).ok).toBe(true);
    const other = path.join(WS_ROOT, 'u1', 'cloud', 'chats', 'other-conversation');
    fs.mkdirSync(other, { recursive: true });
    fs.writeFileSync(path.join(workspace, 'touch_state.py'), [
      'import sqlite3',
      `STATE = ${JSON.stringify(path.join(other, 'state.db'))}`,
      'db = sqlite3.connect(STATE)',
      "db.execute('DELETE FROM messages')",
    ].join('\n'));
    const prompts: any[] = [];
    bashPerms._setBroadcastForTest((_ch: string, info: any) => { prompts.push(info); bashPerms.respond(info.request_id, 'deny'); });
    try {
      const { bashTool } = await import('../../../src/core-agent/src/tools/builtin');
      const execute = vi.spyOn(bashTool, 'execute').mockResolvedValue({ content: 'unexpected execution' });
      try {
        const bash = lt.createLocalTools(OPTS).find(t => t.name === 'bash')!;
        const result = await bash.execute({ command: 'python touch_state.py' }, { ...makeCtx(), workingDir: workspace });
        expect(result.content).toContain('E_BASH_RISK_DENIED');
        expect(prompts).toHaveLength(1);
        expect(prompts[0].reasons).toEqual(['external_mutation']);
        expect(execute).not.toHaveBeenCalled();
        // The same script against a file outside Orkas data runs without asking.
        fs.writeFileSync(path.join(workspace, 'touch_state.py'), fs.readFileSync(path.join(workspace, 'touch_state.py'), 'utf8')
          .replace(JSON.stringify(path.join(other, 'state.db')), JSON.stringify(path.join(workspace, '..', path.basename(workspace) + '-state.db'))));
        const allowed = await bash.execute({ command: 'python touch_state.py' }, { ...makeCtx(), workingDir: workspace });
        expect(allowed.isError, String(allowed.content)).toBeFalsy();
        expect(prompts).toHaveLength(1);
        expect(execute).toHaveBeenCalledTimes(1);
      } finally { execute.mockRestore(); }
    } finally {
      bashPerms._setBroadcastForTest(null);
      bashPerms._resetForTest();
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('still asks in all_files_auto when the script also imports a network database driver', async () => {
    const { lt, perm, bashPerms } = await loadWithBashPerms();
    perm.setLocalExecMode('all_files_auto');
    await setTmpWorkspace();
    const script = path.join(tmpDir, 'sync.py');
    fs.writeFileSync(script, [
      'import sqlite3',
      'import psycopg2',
      'remote = psycopg2.connect(DSN)',
      "remote.execute('DELETE FROM fixtures')",
    ].join('\n'));
    const prompts: any[] = [];
    bashPerms._setBroadcastForTest((_ch: string, info: any) => { prompts.push(info); bashPerms.respond(info.request_id, 'deny'); });
    try {
      const { bashTool } = await import('../../../src/core-agent/src/tools/builtin');
      const execute = vi.spyOn(bashTool, 'execute').mockResolvedValue({ content: 'unexpected execution' });
      try {
        const result = await lt.createLocalTools(OPTS).find(t => t.name === 'bash')!
          .execute({ command: 'python sync.py' }, makeCtx());
        expect(result.content).toContain('E_BASH_RISK_DENIED');
        expect(prompts).toHaveLength(1);
        expect(prompts[0].reasons).toEqual(['external_mutation']);
        expect(prompts[0].external_mutations).toEqual([{ kind: 'database_write', action: 'delete', target: 'fixtures' }]);
        expect(execute).not.toHaveBeenCalled();
      } finally { execute.mockRestore(); }
    } finally {
      bashPerms._setBroadcastForTest(null);
      bashPerms._resetForTest();
    }
  });

  it('runs SQL data queries and stops an opaque SQL function before execution in Trusted', async () => {
    const { lt, perm, bashPerms } = await loadWithBashPerms();
    perm.setLocalExecMode('all_files_auto');
    await setTmpWorkspace();
    const prompts: BashPermissionInfo[] = [];
    bashPerms._setBroadcastForTest((_channel, payload) => {
      const info = payload as BashPermissionInfo;
      prompts.push(info);
      bashPerms.respond(info.request_id, 'deny');
    });
    const { bashTool } = await import('../../../src/core-agent/src/tools/builtin');
    const execute = vi.spyOn(bashTool, 'execute').mockResolvedValue({ content: 'query completed' });
    try {
      const bash = lt.createLocalTools(OPTS).find(t => t.name === 'bash')!;
      const read = await bash.execute({ command: `psql -c "SELECT 'UPDATE fixtures SET status = 1'"` }, makeCtx());
      expect(read.isError, String(read.content)).toBeFalsy();
      expect(prompts).toEqual([]);
      expect(execute).toHaveBeenCalledTimes(1);

      const denied = await bash.execute({
        command: `psql -c "SELECT fixture_function('UPDATE fixtures SET status = 1')"`,
      }, makeCtx());
      expect(denied.content).toContain('E_BASH_RISK_DENIED');
      expect(prompts).toHaveLength(1);
      expect(prompts[0].reasons).toEqual(['external_mutation']);
      expect(execute).toHaveBeenCalledTimes(1);
    } finally {
      execute.mockRestore();
      bashPerms._setBroadcastForTest(null);
      bashPerms._resetForTest();
    }
  });

  it.runIf(process.platform !== 'win32')('holds actual elevation and binds a permission-change grant to the same file in Trusted', async () => {
    const { lt, perm, bashPerms } = await loadWithBashPerms();
    perm.setLocalExecMode('all_files_auto');
    await setTmpWorkspace();
    fs.writeFileSync(path.join(tmpDir, 'shared-a.txt'), 'original');
    fs.writeFileSync(path.join(tmpDir, 'shared-b.txt'), 'other');
    const prompts: BashPermissionInfo[] = [];
    let decision: 'deny' | 'allow_run' = 'deny';
    let beforeResponse: (() => void) | undefined;
    bashPerms._setBroadcastForTest((_channel, payload) => {
      const info = payload as BashPermissionInfo;
      prompts.push(info);
      beforeResponse?.();
      bashPerms.respond(info.request_id, decision);
    });
    const { bashTool } = await import('../../../src/core-agent/src/tools/builtin');
    const execute = vi.spyOn(bashTool, 'execute').mockResolvedValue({ content: 'completed' });
    try {
      const bash = lt.createLocalTools(OPTS).find(t => t.name === 'bash')!;
      expect((await bash.execute({ command: 'sudo -l' }, makeCtx())).isError).toBeFalsy();
      expect(prompts).toEqual([]);
      expect((await bash.execute({ command: 'sudo -n /usr/bin/true' }, makeCtx())).content).toContain('E_BASH_RISK_DENIED');
      expect(prompts[0]).toMatchObject({ reasons: ['priv_esc'], can_allow_run: false });
      expect(execute).toHaveBeenCalledTimes(1);
      decision = 'allow_run';
      for (let i = 0; i < 2; i++) {
        expect((await bash.execute({ command: 'chmod a+w shared-a.txt' }, makeCtx())).isError).toBeFalsy();
      }
      expect(prompts).toHaveLength(2);
      expect(prompts[1]).toMatchObject({ reasons: ['priv_esc'], can_allow_run: true });
      decision = 'deny';
      expect((await bash.execute({ command: 'chmod a+w shared-b.txt' }, makeCtx())).content).toContain('E_BASH_RISK_DENIED');
      const original = path.join(tmpDir, 'shared-a.txt');
      const replacement = path.join(tmpDir, 'replacement.txt');
      fs.writeFileSync(replacement, 'replacement');
      fs.renameSync(replacement, original);
      expect((await bash.execute({ command: 'chmod a+w shared-a.txt' }, makeCtx())).content).toContain('E_BASH_RISK_DENIED');
      expect(prompts).toHaveLength(4);
      decision = 'allow_run';
      beforeResponse = () => {
        fs.writeFileSync(replacement, 'changed while waiting');
        fs.renameSync(replacement, original);
      };
      expect((await bash.execute({ command: 'chmod a+w shared-a.txt' }, makeCtx())).content).toContain('file changed while approval was pending');
      expect(execute).toHaveBeenCalledTimes(3);
    } finally {
      execute.mockRestore();
      bashPerms._setBroadcastForTest(null);
      bashPerms._resetForTest();
    }
  });

  it('opens a web page in every mode and still asks only about a mixed protocol launch in Trusted', async () => {
    const { lt, perm, bashPerms } = await loadWithBashPerms();
    perm.setLocalExecMode('all_files_auto');
    await setTmpWorkspace();
    fs.writeFileSync(path.join(tmpDir, 'report.pdf'), '%PDF-1.4');
    const local = process.platform === 'win32' ? 'Start-Process -FilePath notepad.exe -ArgumentList report.pdf' : 'open report.pdf';
    const url = process.platform === 'win32' ? 'Start-Process https://example.com/orkas-case' : 'open https://example.com/orkas-case';
    const protocol = process.platform === 'win32' ? 'Start-Process mailto:team@example.com' : 'open mailto:team@example.com';
    const locationQuery = process.platform === 'win32' ? 'Write-Output "$(Get-Location)"' : 'printf "%s" "$(pwd)"';
    const prompts: any[] = [];
    bashPerms._setBroadcastForTest((_ch: string, info: any) => { prompts.push(info); bashPerms.respond(info.request_id, 'deny'); });
    try {
      const { bashTool } = await import('../../../src/core-agent/src/tools/builtin');
      const execute = vi.spyOn(bashTool, 'execute').mockResolvedValue({ content: 'opened' });
      try {
        const bash = lt.createLocalTools(OPTS).find(t => t.name === 'bash')!;
        for (const mode of ['workspace_approval', 'all_files_approval', 'all_files_auto'] as const) {
          perm.setLocalExecMode(mode);
          const navigated = await bash.execute({ command: `${locationQuery}; ${url}` }, makeCtx());
          expect(navigated.isError, String(navigated.content)).toBeFalsy();
        }
        const opened = await bash.execute({ command: local }, makeCtx());
        expect(opened.isError, String(opened.content)).toBeFalsy();
        expect(execute).toHaveBeenCalledTimes(4);
        expect(prompts).toEqual([]);

        const mixed = await bash.execute({ command: `${locationQuery}; ${url}; ${protocol}` }, makeCtx());
        expect(mixed.content).toContain('E_BASH_RISK_DENIED');
        expect(execute).toHaveBeenCalledTimes(4);
        expect(prompts).toHaveLength(1);
        expect(prompts[0].reasons).toEqual(['external_mutation']);
        expect(prompts[0].external_mutations).toEqual([
          { kind: 'external_launch', action: expect.any(String), target: 'mailto:team@example.com' },
        ]);
      } finally { execute.mockRestore(); }
    } finally {
      bashPerms._setBroadcastForTest(null);
      bashPerms._resetForTest();
    }
  });
});

/** A bash tool in the given access mode whose prompts are recorded and denied. */
async function bashRiskGate(mode: 'workspace_approval' | 'all_files_approval' | 'all_files_auto', hostPlatform?: NodeJS.Platform) {
  const lt = await import('../../../src/main/model/core-agent/local-tools');
  const perm = await import('../../../src/main/features/permissions');
  const bashPerms = await import('../../../src/main/model/core-agent/bash-permissions');
  perm.setLocalExecMode(mode);
  await setTmpWorkspace();
  const prompts: any[] = [];
  bashPerms._setBroadcastForTest((channel: string, info: any) => {
    if (channel !== 'bash:permission') return;
    prompts.push(info);
    bashPerms.respond(info.request_id, 'deny');
  });
  const bash = lt.createLocalTools({ userId: 'u1', cid: 'c1', agentId: 'a1', ...(hostPlatform ? { hostPlatform } : {}) })
    .find((tool) => tool.name === 'bash')!;
  return { bash, prompts, reset: () => bashPerms._setBroadcastForTest(null) };
}

it('lets Trusted check a remote service repeatedly but asks before changing it', async () => {
  const { bash, prompts, reset } = await bashRiskGate('all_files_auto');
  const { bashTool } = await import('../../../src/core-agent/src/tools/builtin');
  const execute = vi.spyOn(bashTool, 'execute').mockResolvedValue({ content: 'active' });
  try {
    for (let i = 0; i < 2; i++) {
      const read = await bash.execute({ command: 'ssh example.invalid "systemctl status demo"' }, makeCtx());
      expect(read.isError).toBeFalsy();
    }
    expect(prompts).toEqual([]);
    const write = await bash.execute({ command: 'ssh example.invalid "systemctl restart demo"' }, makeCtx());
    expect(write.content).toContain('E_BASH_RISK_DENIED');
    expect(prompts).toHaveLength(1);
    expect(prompts[0].reasons).toContain('external_mutation');
    expect(execute).toHaveBeenCalledTimes(2);
  } finally {
    execute.mockRestore();
    reset();
  }
});

it.each(['workspace_approval', 'all_files_approval', 'all_files_auto'] as const)(
  'checks query and multi-page navigation decisions before dispatch in %s', async mode => {
    const { bash, prompts, reset } = await bashRiskGate(mode, 'darwin');
    const { bashTool } = await import('../../../src/core-agent/src/tools/builtin');
    const execute = vi.spyOn(bashTool, 'execute').mockResolvedValue({ content: 'ok' });
    const page = 'https://example.invalid/a';
    const pages = `open ${page} "https://example.invalid/b%20c"`;
    try {
      for (const command of [
        `curl -D - ${page}`, `curl -G --data-urlencode "q=one two" ${page}`,
        `curl --get -d q=demo ${page}`, `curl.exe --get -d q=demo ${page}`, pages,
        `curl -H "Accept: application/json" -G -d q=demo ${page}`,
      ]) {
        const result = await bash.execute({ command }, makeCtx());
        if (mode === 'all_files_auto') {
          expect(result.isError, command).toBeFalsy();
          expect(execute).toHaveBeenCalledTimes(1);
          expect(prompts).toHaveLength(0);
        } else {
          expect(result.content, command).toContain('E_BASH_RISK_DENIED');
          expect(execute).not.toHaveBeenCalled();
          expect(prompts).toHaveLength(1);
        }
        prompts.length = 0;
        execute.mockClear();
      }
      for (const command of [
        `${pages} mailto:team@example.invalid`, `${pages} run.command`,
        `open -a Safari ${page} ${page}`, `open ${page} https://user@example.invalid`,
        `${pages}; curl -d q=demo ${page}`, `curl -D - -X PUT ${page}`,
        `curl -H "Accept: application/json" -d q=demo ${page}`,
      ]) {
        const denied = await bash.execute({ command }, makeCtx());
        expect(denied.content, command).toContain('E_BASH_RISK_DENIED');
        expect(prompts).toHaveLength(1);
        expect(execute).not.toHaveBeenCalled();
        prompts.length = 0;
      }
    } finally {
      execute.mockRestore();
      reset();
    }
  });

it('checks the header output path before a curl read in Cautious', async () => {
  const { bash, prompts, reset } = await bashRiskGate('workspace_approval');
  try {
    const outside = path.join(path.dirname(tmpDir), 'headers.txt');
    const result = await bash.execute({ command: `curl -D "${outside}" https://example.invalid` }, makeCtx());
    expect(result.content).toContain('E_BASH_PATH_OUT_OF_SCOPE');
    expect(prompts).toHaveLength(0);
  } finally { reset(); }
});

it.each(['workspace_approval', 'all_files_approval', 'all_files_auto'] as const)(
  'limits ordinary external operations to Trusted before dispatch in %s', async mode => {
    const { bash, prompts, reset } = await bashRiskGate(mode, 'darwin');
    const { bashTool } = await import('../../../src/core-agent/src/tools/builtin');
    const execute = vi.spyOn(bashTool, 'execute').mockResolvedValue({ content: 'ok' });
    const calendar = 'https://www.googleapis.com/calendar/v3/freeBusy';
    const gmail = 'https://gmail.googleapis.com/gmail/v1/users/me';
    const search = `curl -q -sS --json '{"requests":[]}' https://graph.microsoft.com/v1.0/search/query`;
    const pg = 'psql -X -h /tmp -d postgres -c';
    const create = 'CREATE TEMP TABLE notes (id int, value text);';
    const batch = `"${create} INSERT INTO pg_temp.notes VALUES (1, 'a')"`;
    const query = '-G -d q=docs https://example.invalid';
    const allowed = [
      search,
      `curl -q --max-time 20 ${query}`, `curl -q --connect-timeout 5 ${query}`, `curl -q -m 20 ${query}`,
      'curl -q -D - --max-time 10 https://example.invalid',
      search.replace('-sS', '--max-time 20'),
      search.replace('-sS', '-X POST -H "Content-Type: application/json; charset=utf-8"'),
      'open -g https://example.invalid https://example.org', 'open --background https://example.invalid',
      `psql -X -q -h /tmp -d postgres -c ${batch}`, `psql -X -d postgres -h /tmp -c ${batch}`,
      `psql -X -v ON_ERROR_STOP=1 -h /tmp -d postgres -c ${batch}`,
      `psql -h /tmp -d postgres -XqAtc ${batch}`, `curl -q -sSm 10 ${query}`,
      `curl -X POST -H "Content-Type: application/json" -d '{"items":[]}' ${calendar}`,
      `curl --json '{"message":{"raw":"QQ=="}}' ${gmail}/drafts`,
      `curl --json '{"name":"Work"}' ${gmail}/labels`,
      `${pg} "${create} INSERT INTO pg_temp.notes VALUES (1, 'a'); UPDATE pg_temp.notes SET value = 'b' WHERE id = 1; SELECT * FROM pg_temp.notes"`,
    ];
    const held = [
      `curl -q --max-time 20 ${query} -X POST`, `curl -q -m 5 ${query} --next -d a=b https://example.invalid`,
      `curl -q --max-time 20 --json '{}' ${gmail}/drafts/send`,
      'open -g https://example.invalid mailto:team@example.invalid', 'open -g -a Safari https://example.invalid',
      `psql -X -h /tmp -d postgres -q -c ${batch.replace('pg_temp.', 'public.')}`,
      `psql -X -h /tmp -d postgres -e -c "UPDATE notes SET id = 1"`,
      `psql -X -h /tmp -d postgres -q -c ${batch} -c "DELETE FROM notes"`,
      `psql -X -h /tmp -d postgres -qAtc ${batch.replace('pg_temp.', 'public.')}`,
      `${search}; curl -X DELETE https://example.invalid`, `ssh host "${search}"`,
      `curl --json '{}' ${gmail}/drafts/send`, `curl --json '{}' ${gmail}/messages/send`,
      `curl --json '{}' ${calendar} --next -d a=1 https://example.invalid`,
      `curl -L -d '{}' ${calendar}`, `curl --json @private.json ${calendar}`,
      `${pg} "UPDATE notes SET value = 'b' WHERE id = 1"`,
      `${pg} "${create} INSERT INTO notes VALUES (1, 'a')"`,
      `${pg} "${create} INSERT INTO public.notes VALUES (1, 'a')"`,
      'scp report.txt host:reports/', 'ssh host "mv a b"', 'systemctl restart demo',
    ];
    try {
      for (const command of [...allowed, ...held]) {
        const result = await bash.execute({ command }, makeCtx({ HOME: tmpDir }));
        if (mode === 'all_files_auto' && allowed.includes(command)) {
          expect(result.isError, command).toBeFalsy();
          expect(execute, command).toHaveBeenCalledOnce();
          expect(prompts, command).toHaveLength(0);
        } else {
          expect(result.content, command).toContain('E_BASH_RISK_DENIED');
          expect(prompts, command).toHaveLength(1);
          expect(execute, command).not.toHaveBeenCalled();
        }
        prompts.length = 0;
        execute.mockClear();
      }
    } finally { execute.mockRestore(); reset(); }
  });

it.each(['workspace_approval', 'all_files_approval', 'all_files_auto'] as const)(
  'Trusted reads and scoped package changes respect the active mode in %s', async mode => {
    const { bash, prompts, reset } = await bashRiskGate(mode, 'darwin');
    const { bashTool } = await import('../../../src/core-agent/src/tools/builtin');
    const execute = vi.spyOn(bashTool, 'execute').mockResolvedValue({ content: 'ok' });
    const alias = path.join(tmpDir, 'alias');
    // 1216-S1-5: a local service read has no finding in any mode.
    const reads = ['systemctl status restart', 'pm2 logs start --lines 5', 'systemctl --lines 5 status restart',
      'systemctl show stop -pActiveState'];
    const eligible = ['brew tap', 'cargo install --root=./tools ripgrep', 'conda create --prefix=./env python',
      'ssh host "ls -l /tmp 2>/dev/null"',
      'ssh host "systemctl is-active web > /dev/null 2>&1"',
      'ssh host "systemctl status restart"', 'ssh user@host "systemctl status restart 2>/dev/null"',
      'ssh user@host systemctl --no-pager status restart', 'ssh -p 2222 host "pm2 logs start --nostream"',
      'ssh -T -p2222 host "git status --short >/dev/null"',
      'psql -X -c "EXPLAIN VERBOSE INSERT INTO notes (id) VALUES (1)"',
      'curl -q -G -d id=1 -w "%{http_code}\\n" -A "Test/2.0 (macOS)" https://example.invalid',
      'ssh host "curl -q -G -d page=1 https://example.invalid"',
      'curl -q -G -d q=one --retry 2 https://example.invalid',
      'psql -c "EXPLAIN UPDATE notes SET value=1"', 'psql -XqAtc "EXPLAIN (ANALYZE FALSE) DELETE FROM notes"',
      'curl -q -D - -o /dev/null -w "%{http_code}" https://example.invalid',
      'curl -q -G -d x=1 --no-progress-meter --url https://example.invalid'];
    const held = ['brew tap foo/bar', 'cargo install --root=../tools ripgrep', 'conda create --prefix=../env python',
      'systemctl restart web', 'pm2 restart start', 'ssh host "systemctl restart web >/dev/null"',
      'ssh -T -p2222 host "systemctl restart web"', 'systemctl --lines 5 restart web',
      'psql -X -c "EXPLAIN ANALYZE INSERT INTO notes (id) VALUES (1)"',
      'curl -q -d id=1 -w "%{http_code}\\n" -A "Test/2.0 (macOS)" https://example.invalid',
      'ssh host "systemctl status restart > file"', 'ssh host "systemctl status restart; pm2 start app"',
      'psql -c "EXPLAIN ANALYZE UPDATE notes SET value=1"', 'psql -c "EXPLAIN DELETE FROM notes; DELETE FROM notes"',
      'ssh user@host systemctl --no-pager restart web', 'curl -q -d q=one --retry 2 https://example.invalid',
      'ssh host "ls > report 2>/dev/null"', 'curl -q -i -d x=1 https://example.invalid',
      'curl -q -D - --max-time 5 -o report https://example.invalid'];
    try {
      fs.symlinkSync(path.dirname(tmpDir), alias, process.platform === 'win32' ? 'junction' : 'dir');
      held.push('cargo install --root=./alias/tools pkg', 'conda create --prefix=./alias/../env python');
      for (const command of [...reads, ...eligible, ...held]) {
        const result = await bash.execute({ command }, makeCtx({ HOME: tmpDir }));
        const allow = reads.includes(command) || (mode === 'all_files_auto' && eligible.includes(command));
        const outside = mode === 'workspace_approval' && command.includes('-o /dev/null');
        expect(prompts, command).toHaveLength(allow || outside ? 0 : 1);
        expect(execute, command).toHaveBeenCalledTimes(allow ? 1 : 0);
        if (!allow) expect(result.content, command).toContain(outside ? 'E_BASH_PATH_OUT_OF_SCOPE' : 'E_BASH_RISK_DENIED');
        prompts.length = 0;
        execute.mockClear();
      }
    } finally {
      execute.mockRestore();
      reset();
      // Remove the link itself before recursive cleanup of the temporary workspace.
      if (fs.lstatSync(alias, { throwIfNoEntry: false })?.isSymbolicLink()) fs.unlinkSync(alias);
    }
  });

describe('compound shell approval', () => {
  const check = 'systemctl status restart';
  const change = 'systemctl restart demo';
  const plan = 'psql -X -c "EXPLAIN DELETE FROM notes"';
  const query = 'curl -q -G -d page=1 --retry 2 https://example.invalid';
  const remote = 'ssh -T host "systemctl status stop"';

  it.each(['workspace_approval', 'all_files_approval', 'all_files_auto'] as const)(
    'keeps both entrances consistent for reads and changes in %s', async mode => {
      const { bash, prompts, reset } = await bashRiskGate(mode, 'darwin');
      const { createLocalTools } = await import('../../../src/main/model/core-agent/local-tools');
      const cli = createLocalTools({ userId: 'u1', cid: 'c1', agentId: 'a1', hostPlatform: 'darwin' })
        .find(t => t.name === 'interactive_cli')!;
      const backend = await import('../../../src/main/model/core-agent/interactive-cli-sessions');
      const { bashTool } = await import('../../../src/core-agent/src/tools/builtin');
      const view = { session_id: 'test', status: 'exited', exit_code: 0, urls: [], output: 'ok' } as any;
      const start = vi.spyOn(backend, 'startInteractiveCliSession').mockReturnValue(view);
      const read = vi.spyOn(backend, 'readInteractiveCliSession').mockReturnValue(view);
      const run = vi.spyOn(bashTool, 'execute').mockResolvedValue({ content: 'ok' });
      // 1216-S1-5: service reads alone have no finding in any mode.
      const serviceReads = [check + ' && systemctl status stop', 'systemctl status demo && ' + check];
      const reads = [...serviceReads, plan + ' || ' + query, remote + '; ' + check, query + ' && ' + plan + ' && ' + remote];
      const mixed = [check + ' && ' + change, change + ' && ' + check, plan + '; ' + change,
        query + ' && ' + change, remote + ' || ' + change];
      try {
        for (const tool of [bash, cli]) {
          for (const command of [...reads, ...mixed]) {
            const result = await tool.execute(tool === bash ? { command } : { action: 'start', command }, makeCtx({ HOME: tmpDir }));
            const allow = serviceReads.includes(command) || (reads.includes(command) && mode === 'all_files_auto');
            expect.soft(prompts.length, command).toBe(allow ? 0 : 1);
            expect.soft(run.mock.calls.length + start.mock.calls.length, command).toBe(allow ? 1 : 0);
            if (!allow) expect.soft(result.content, command).toContain('E_BASH_RISK_DENIED');
            if (mode === 'all_files_auto' && !allow) {
              expect.soft(prompts[0]?.external_mutations, command).toEqual([
                { kind: 'service_change', action: 'restart', target: 'demo' },
              ]);
              const risks = prompts[0]?.key_facts?.filter((fact: any) => fact.reason === 'external_mutation');
              expect.soft(risks?.map((fact: any) => fact.detail), command).toEqual(['"systemctl" "restart" "demo"']);
            }
            prompts.length = 0;
            run.mockClear();
            start.mockClear();
          }
        }
      } finally { run.mockRestore(); start.mockRestore(); read.mockRestore(); reset(); }
    });

  it('shows both changes and runs no part of a rejected list', async () => {
    const { bash, prompts, reset } = await bashRiskGate('all_files_auto', 'darwin');
    try {
      const command = 'echo ran > marker; false && systemctl restart demo && systemctl stop second';
      const result = await bash.execute({ command }, makeCtx());
      expect(result.content).toContain('E_BASH_RISK_DENIED');
      expect(fs.existsSync(path.join(tmpDir, 'marker'))).toBe(false);
      expect(prompts).toHaveLength(1);
      expect(prompts[0].external_mutations).toEqual([
        { kind: 'service_change', action: 'restart', target: 'demo' },
        { kind: 'service_change', action: 'stop', target: 'second' },
      ]);
    } finally { reset(); }
  });
});

it('lets Trusted check a remote service repeatedly but asks before changing it', async () => {
  const { bash, prompts, reset } = await bashRiskGate('all_files_auto');
  const { bashTool } = await import('../../../src/core-agent/src/tools/builtin');
  const execute = vi.spyOn(bashTool, 'execute').mockResolvedValue({ content: 'active' });
  try {
    for (let i = 0; i < 2; i++) {
      const read = await bash.execute({ command: 'ssh example.invalid "systemctl status demo"' }, makeCtx());
      expect(read.isError).toBeFalsy();
    }
    expect(prompts).toEqual([]);
    const write = await bash.execute({ command: 'ssh example.invalid "systemctl restart demo"' }, makeCtx());
    expect(write.content).toContain('E_BASH_RISK_DENIED');
    expect(prompts).toHaveLength(1);
    expect(prompts[0].reasons).toContain('external_mutation');
    expect(execute).toHaveBeenCalledTimes(2);
  } finally {
    execute.mockRestore();
    reset();
  }
});

describe('local-tools › bash commands inside control flow', () => {
  // 2026-12-03 review (1203-S1-13): the risk classifier and the path guard
  // took the first word of each segment as the program, so a delete after
  // `then` or inside a block ran without the check the same delete gets alone.
  const gate = bashRiskGate;
  const remove = (target: string, recursive = false): string => (process.platform === 'win32'
    ? `Remove-Item ${recursive ? '-Recurse ' : ''}-Force -LiteralPath ${JSON.stringify(target)}`
    : `rm ${recursive ? '-rf' : '-f'} ${JSON.stringify(target)}`);
  const whenPresent = (target: string, body: string): string => (process.platform === 'win32'
    ? `if (Test-Path -LiteralPath ${JSON.stringify(target)}) { ${body} }`
    : `if [ -e ${JSON.stringify(target)} ]; then ${body}; fi`);
  const outsideFile = (): string => {
    const target = path.join(os.tmpdir(), `orkas-control-flow-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    fs.writeFileSync(target, 'outside workspace');
    return target;
  };

  it('refuses an outside delete inside a condition in workspace-only mode', async () => {
    const target = outsideFile();
    const { bash, prompts, reset } = await gate('workspace_approval');
    try {
      const res = await bash.execute({ command: whenPresent(target, remove(target)), timeoutMs: 5000 }, makeCtx());
      expect(res.isError).toBe(true);
      expect(res.content).toContain('E_BASH_PATH_OUT_OF_SCOPE');
      expect(prompts).toEqual([]);
      expect(fs.readFileSync(target, 'utf8')).toBe('outside workspace');
    } finally {
      reset();
      fs.rmSync(target, { force: true });
    }
  });

  it('asks before an outside delete inside a condition when approval is on', async () => {
    const target = outsideFile();
    const { bash, prompts, reset } = await gate('all_files_approval');
    try {
      const res = await bash.execute({ command: whenPresent(target, remove(target)), timeoutMs: 5000 }, makeCtx());
      expect(res.content).toContain('E_BASH_RISK_DENIED');
      expect(prompts).toHaveLength(1);
      expect(prompts[0].reasons).toEqual(['destructive']);
      expect(fs.readFileSync(target, 'utf8')).toBe('outside workspace');
    } finally {
      reset();
      fs.rmSync(target, { force: true });
    }
  });

  it('keeps a recursive delete inside a condition in approval in trusted mode', async () => {
    const target = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-control-flow-dir-'));
    fs.writeFileSync(path.join(target, 'keep.txt'), 'keep');
    const { bash, prompts, reset } = await gate('all_files_auto');
    try {
      const res = await bash.execute({ command: whenPresent(target, remove(target, true)), timeoutMs: 5000 }, makeCtx());
      expect(res.content).toContain('E_BASH_RISK_DENIED');
      expect(prompts).toHaveLength(1);
      expect(prompts[0].irreversible).toEqual(['recursive_delete']);
      expect(fs.readFileSync(path.join(target, 'keep.txt'), 'utf8')).toBe('keep');
    } finally {
      reset();
      fs.rmSync(target, { recursive: true, force: true });
    }
  });

  it('deletes a workspace file inside a condition without a prompt, like the same delete alone', async () => {
    const target = path.join(tmpDir, 'stale-output.txt');
    fs.writeFileSync(target, 'generated');
    const { bash, prompts, reset } = await gate('workspace_approval');
    try {
      const res = await bash.execute({ command: whenPresent(target, remove(target)), timeoutMs: SHELL_SUCCESS_TIMEOUT_MS }, makeCtx());
      expect(res.isError, `content=${res.content}`).toBeFalsy();
      expect(prompts).toEqual([]);
      expect(fs.existsSync(target)).toBe(false);
    } finally {
      reset();
    }
  });

  it('reads a workspace file through a PowerShell group without taking the outer expression as paths', async () => {
    // Replay of 10,735 sampled Windows commands: `(Get-Content f)[a..b] -join "`n"`
    // is the common line-range read; `-join` and "`n" are not Get-Content operands.
    fs.writeFileSync(path.join(tmpDir, 'notes.txt'), 'a\nb\nc\n');
    const { bash, prompts, reset } = await gate('all_files_approval', 'win32');
    try {
      const res = await bash.execute({ command: '(Get-Content notes.txt)[0..1] -join "`n"', timeoutMs: 5000 }, makeCtx());
      expect(prompts).toEqual([]);
      expect(String(res.content)).not.toContain('E_BASH_RISK_DENIED');
    } finally {
      reset();
    }
  });

  it('checks the target inside a PowerShell block before it can run', async () => {
    // Host-platform PowerShell parsing; nothing executes on either outcome.
    const target = outsideFile();
    const command = `if (Test-Path '${target}') { Remove-Item '${target}' -Force }`;
    const scoped = await gate('workspace_approval', 'win32');
    try {
      const res = await scoped.bash.execute({ command, timeoutMs: 5000 }, makeCtx());
      expect(res.content).toContain('E_BASH_PATH_OUT_OF_SCOPE');
      expect(scoped.prompts).toEqual([]);
    } finally {
      scoped.reset();
    }
    const approval = await gate('all_files_approval', 'win32');
    try {
      const res = await approval.bash.execute({ command, timeoutMs: 5000 }, makeCtx());
      expect(res.content).toContain('E_BASH_RISK_DENIED');
      expect(approval.prompts).toHaveLength(1);
      expect(approval.prompts[0].reasons).toEqual(['destructive']);
      expect(fs.readFileSync(target, 'utf8')).toBe('outside workspace');
    } finally {
      approval.reset();
      fs.rmSync(target, { force: true });
    }
  });
});

/** Allowed commands reach a stubbed executor; denied ones must not reach it. */
async function withExecutor<T>(run: (execute: ReturnType<typeof vi.fn>) => Promise<T>): Promise<T> {
  const { bashTool } = await import('../../../src/core-agent/src/tools/builtin');
  const execute = vi.spyOn(bashTool, 'execute').mockResolvedValue({ content: 'ran' });
  try { return await run(execute as unknown as ReturnType<typeof vi.fn>); } finally { execute.mockRestore(); }
}

describe('local-tools › commands the risk check reaches through a launcher or a directory change', () => {
  // 2026-12-03 review (1203-S1-14, 1203-S1-15). Nothing here runs.
  // Windows PowerShell can continue after a failed cd followed by a semicolon.
  const canFallThrough = process.platform === 'win32';
  const then = canFallThrough ? ';' : '&&';

  it.each(['darwin', 'win32'] as const)('checks HTTP directory preview scope before dispatch on %s in Trusted', async platform => {
    const { bash, prompts, reset } = await bashRiskGate('all_files_auto', platform);
    try {
      await withExecutor(async execute => {
        const launchers = [(args: string) => `python -m http.server ${args}`];
        if (platform === 'win32') launchers.push(args => `Start-Process python -ArgumentList "-m http.server ${args}"`);
        for (const launch of launchers) {
          prompts.length = 0;
          execute.mockClear();
          const denied = await bash.execute({ command: launch('8000 --bind 0.0.0.0 --directory .') }, makeCtx());
          expect(denied.content).toContain('E_BASH_RISK_DENIED');
          expect(prompts).toHaveLength(1);
          expect(prompts[0].external_mutations).toEqual([expect.objectContaining({ kind: 'external_launch' })]);
          expect(execute).not.toHaveBeenCalled();

          const local = await bash.execute({ command: launch('8000 --bind 127.0.0.1 --directory .') }, makeCtx());
          expect(local.content).toBe('ran');
          expect(prompts).toHaveLength(1);
          expect(execute).toHaveBeenCalledTimes(1);
        }
      });
    } finally { reset(); }
  });

  it('asks in trusted mode before a package install started through Start-Process, and still opens a document without asking', async () => {
    const { bash, prompts, reset } = await bashRiskGate('all_files_auto', 'win32');
    try {
      await withExecutor(async (execute) => {
        const install = await bash.execute({ command: 'Start-Process winget -ArgumentList "install --id Foo.Bar -e" -Wait' }, makeCtx());
        expect(install.content).toContain('E_BASH_RISK_DENIED');
        expect(prompts).toHaveLength(1);
        expect(prompts[0].reasons).toContain('system_package_change');
        expect(execute).not.toHaveBeenCalled();

        const remote = await bash.execute({ command: 'Start-Process ssh -ArgumentList "prod rm -rf /srv/app"' }, makeCtx());
        expect(remote.content).toContain('E_BASH_RISK_DENIED');
        expect(prompts).toHaveLength(2);
        expect(prompts[1].external_mutations).toEqual(expect.arrayContaining([
          expect.objectContaining({ kind: 'remote_command' }),
        ]));
        expect(execute).not.toHaveBeenCalled();

        fs.writeFileSync(path.join(tmpDir, 'report.txt'), 'notes');
        const opened = await bash.execute({ command: 'Start-Process notepad.exe -ArgumentList report.txt -WindowStyle Normal' }, makeCtx());
        expect(opened.isError, String(opened.content)).toBeFalsy();
        expect(prompts).toHaveLength(2);
        expect(execute).toHaveBeenCalledTimes(1);
      });
    } finally {
      reset();
    }
  });

  it('inspects the script in the directory a cd moved to', async () => {
    fs.mkdirSync(path.join(tmpDir, 'tools'));
    fs.writeFileSync(path.join(tmpDir, 'tools', 'sync_rows.py'),
      'import requests\nrequests.post("https://api.example.com/rows", json={"id": 1})\n');
    const { bash, prompts, reset } = await bashRiskGate('all_files_approval');
    try {
      await withExecutor(async (execute) => {
        const res = await bash.execute({ command: `cd tools ${then} python sync_rows.py` }, makeCtx());
        expect(res.content).toContain('E_BASH_RISK_DENIED');
        expect(prompts).toHaveLength(1);
        expect(prompts[0].external_mutations).toEqual([{ kind: 'external_api_write', action: 'POST' }]);
        expect(execute).not.toHaveBeenCalled();
      });
    } finally {
      reset();
    }
  });

  it('checks the same-named script in the starting directory only if it can run', async () => {
    fs.mkdirSync(path.join(tmpDir, 'tools'));
    fs.writeFileSync(path.join(tmpDir, 'sync_rows.py'),
      'import requests\nrequests.post("https://api.example.com/rows", json={"id": 1})\n');
    fs.writeFileSync(path.join(tmpDir, 'tools', 'sync_rows.py'), 'print("rows checked")\n');
    const { bash, prompts, reset } = await bashRiskGate('all_files_approval');
    try {
      await withExecutor(async (execute) => {
        const res = await bash.execute({ command: `cd tools ${then} python sync_rows.py` }, makeCtx());
        expect(Boolean(res.isError), String(res.content)).toBe(canFallThrough);
        expect(execute).toHaveBeenCalledTimes(canFallThrough ? 0 : 1);
        expect(prompts.map(prompt => prompt.external_mutations)).toEqual(canFallThrough
          ? [[{ kind: 'external_api_write', action: 'POST' }]] : []);
        if (canFallThrough) expect(res.content).toContain('E_BASH_RISK_DENIED');
      });
    } finally {
      reset();
    }
  });

  it.each([
    ['all_files_auto', canFallThrough ? 1 : 0],
    ['all_files_approval', 1],
  ] as const)('applies the local SQLite rule in %s to a script reached by cd', async (mode, expectedPrompts) => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-cd-sqlite-'));
    fs.mkdirSync(path.join(tmpDir, 'jobs'));
    fs.writeFileSync(path.join(tmpDir, 'jobs', 'write_counts.py'), [
      'import sqlite3',
      `db = sqlite3.connect(${JSON.stringify(path.join(outside, 'AYD.db'))})`,
      "db.execute('CREATE TABLE IF NOT EXISTS fixtures (floor TEXT)')",
    ].join('\n'));
    const { bash, prompts, reset } = await bashRiskGate(mode);
    try {
      await withExecutor(async (execute) => {
        const res = await bash.execute({ command: `cd jobs ${then} python write_counts.py` }, makeCtx());
        expect(prompts).toHaveLength(expectedPrompts);
        if (expectedPrompts) {
          expect(res.content).toContain('E_BASH_RISK_DENIED');
          expect(prompts[0].external_mutations).toEqual([{ kind: 'database_write', action: 'create', target: 'fixtures' }]);
          expect(execute).not.toHaveBeenCalled();
        } else {
          expect(res.isError, String(res.content)).toBeFalsy();
          expect(execute).toHaveBeenCalledTimes(1);
        }
      });
    } finally {
      reset();
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe('local-tools › fewer prompts for unresolved reads and regenerable workspace folders', () => {
  // Requester decision 2026-12-05 after a 30-day review of confirmation
  // dialogs: about 99% were allowed. Standard mode no longer asks for a read
  // whose path is only known at run time; Trusted mode no longer asks before
  // a recursive delete of a regenerable folder inside the workspace. Nothing
  // here runs: allowed commands reach a stubbed executor.
  const posix = process.platform !== 'win32';

  it.skipIf(!posix)('reads a file chosen at run time without asking in Standard mode', async () => {
    fs.mkdirSync(path.join(tmpDir, 'runs'));
    fs.writeFileSync(path.join(tmpDir, 'runs', 'run.log'), 'ok');
    const { bash, prompts, reset } = await bashRiskGate('all_files_approval');
    try {
      await withExecutor(async (execute) => {
        const res = await bash.execute({ command: 'latest=$(ls -t runs | head -1); cat "runs/$latest"' }, makeCtx());
        expect(res.isError, String(res.content)).toBeFalsy();
        expect(prompts).toEqual([]);
        expect(execute).toHaveBeenCalledTimes(1);
      });
    } finally {
      reset();
    }
  });

  it('reads a PowerShell file chosen at run time without asking in Standard mode', async () => {
    const { bash, prompts, reset } = await bashRiskGate('all_files_approval', 'win32');
    try {
      await withExecutor(async (execute) => {
        const res = await bash.execute({
          command: '$log = Get-ChildItem runs | Sort-Object LastWriteTime | Select-Object -Last 1; Get-Content $log.FullName -Tail 20',
        }, makeCtx());
        expect(res.isError, String(res.content)).toBeFalsy();
        expect(prompts).toEqual([]);
        expect(execute).toHaveBeenCalledTimes(1);
      });
    } finally {
      reset();
    }
  });

  it.skipIf(!posix).each([
    ['a write to a path chosen at run time', 'stamp=$(date +%s); echo done > "out-$stamp.txt"'],
    ['a script in a folder chosen at run time', 'cd "$PROJECT_DIR" && python job.py'],
  ])('still asks in Standard mode before %s', async (_label, command) => {
    const { bash, prompts, reset } = await bashRiskGate('all_files_approval');
    try {
      await withExecutor(async (execute) => {
        const res = await bash.execute({ command }, makeCtx());
        expect(res.content).toContain('E_BASH_RISK_DENIED');
        expect(prompts).toHaveLength(1);
        expect(execute).not.toHaveBeenCalled();
      });
    } finally {
      reset();
    }
  });

  it.skipIf(!posix)('reads a dotenv template with default values in a compound command without asking', async () => {
    fs.writeFileSync(path.join(tmpDir, '.env.example'), 'PORT=3000\nNODE_ENV=development\nAPI_KEY=\n');
    const { bash, prompts, reset } = await bashRiskGate('all_files_approval');
    try {
      await withExecutor(async (execute) => {
        const res = await bash.execute({ command: 'cd . && cat .env.example' }, makeCtx());
        expect(res.isError, String(res.content)).toBeFalsy();
        expect(prompts).toEqual([]);
        expect(execute).toHaveBeenCalledTimes(1);
      });
    } finally {
      reset();
    }
  });

  it.skipIf(!posix).each([
    ['a template name linked to the real file', () => {
      fs.writeFileSync(path.join(tmpDir, '.env'), 'API_KEY=sk-live\n');
      fs.symlinkSync(path.join(tmpDir, '.env'), path.join(tmpDir, '.env.example'));
      return 'cat .env.example';
    }],
    ['a write to a template', () => {
      fs.writeFileSync(path.join(tmpDir, '.env.example'), 'PORT=3000\n');
      return "printf 'API_KEY=sk-live\\n' >> .env.example";
    }],
  ])('still asks in Standard mode for %s', async (_label, setup) => {
    const command = setup();
    const { bash, prompts, reset } = await bashRiskGate('all_files_approval');
    try {
      await withExecutor(async (execute) => {
        const res = await bash.execute({ command }, makeCtx());
        // The per-path sensitive decision asks and reports its own denial.
        expect(res.isError).toBe(true);
        expect(res.content).toContain('E_SENSITIVE_PATH_DENIED');
        expect(prompts).toHaveLength(1);
        expect(execute).not.toHaveBeenCalled();
      });
    } finally {
      reset();
    }
  });

  it.skipIf(!posix)('still asks in Cautious mode before a read chosen at run time', async () => {
    const { bash, prompts, reset } = await bashRiskGate('workspace_approval');
    try {
      await withExecutor(async (execute) => {
        const res = await bash.execute({ command: 'latest=$(ls -t runs | head -1); cat "runs/$latest"' }, makeCtx());
        expect(res.content).toContain('E_BASH_RISK_DENIED');
        expect(prompts).toHaveLength(1);
        expect(execute).not.toHaveBeenCalled();
      });
    } finally {
      reset();
    }
  });

  it.skipIf(!posix).each(['node_modules', 'dist', 'build', 'venv', '.venv', '__pycache__', 'test-results', 'coverage'])(
    'removes %s inside the workspace without asking in Trusted mode', async (name) => {
      fs.mkdirSync(path.join(tmpDir, 'web', name), { recursive: true });
      const { bash, prompts, reset } = await bashRiskGate('all_files_auto');
      try {
        await withExecutor(async (execute) => {
          const res = await bash.execute({ command: `cd web && rm -rf ${name} && echo reinstall` }, makeCtx());
          expect(res.isError, String(res.content)).toBeFalsy();
          expect(prompts).toEqual([]);
          expect(execute).toHaveBeenCalledTimes(1);
        });
      } finally {
        reset();
      }
    },
  );

  it('removes node_modules with PowerShell inside the workspace without asking in Trusted mode', async () => {
    fs.mkdirSync(path.join(tmpDir, 'web', 'node_modules'), { recursive: true });
    const { bash, prompts, reset } = await bashRiskGate('all_files_auto', 'win32');
    try {
      await withExecutor(async (execute) => {
        const res = await bash.execute({
          command: 'cd web; Remove-Item -Recurse -Force node_modules -ErrorAction SilentlyContinue; npm install',
        }, makeCtx());
        expect(res.isError, String(res.content)).toBeFalsy();
        expect(prompts).toEqual([]);
        expect(execute).toHaveBeenCalledTimes(1);
      });
    } finally {
      reset();
    }
  });

  it.skipIf(!posix).each([
    ['a folder that is not regenerable', () => 'rm -rf src'],
    ['a regenerable folder together with another one', () => 'rm -rf node_modules src'],
    ['a regenerable folder chosen at run time', () => 'rm -rf "$CACHE_DIR/node_modules"'],
    ['a regenerable folder next to a process kill', () => 'rm -rf node_modules && pkill -f node'],
    ['a regenerable folder that links outside the workspace', () => {
      const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-linked-modules-'));
      fs.writeFileSync(path.join(outside, 'keep.txt'), 'keep');
      fs.symlinkSync(outside, path.join(tmpDir, 'node_modules'), 'dir');
      return 'rm -rf node_modules/';
    }],
  ])('still asks in Trusted mode before removing %s', async (_label, setup) => {
    fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
    const command = setup();
    if (!fs.existsSync(path.join(tmpDir, 'node_modules'))) fs.mkdirSync(path.join(tmpDir, 'node_modules'));
    const { bash, prompts, reset } = await bashRiskGate('all_files_auto');
    try {
      await withExecutor(async (execute) => {
        const res = await bash.execute({ command }, makeCtx());
        expect(res.content).toContain('E_BASH_RISK_DENIED');
        expect(prompts).toHaveLength(1);
        expect(prompts[0].irreversible?.length).toBeGreaterThan(0);
        expect(execute).not.toHaveBeenCalled();
      });
    } finally {
      reset();
    }
  });

  it.skipIf(!posix)('applies the same folder rule to interactive_cli in Trusted mode', async () => {
    fs.mkdirSync(path.join(tmpDir, 'node_modules', 'pkg'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'src'));
    fs.writeFileSync(path.join(tmpDir, 'src', 'main.ts'), 'keep');
    const { prompts, reset } = await bashRiskGate('all_files_auto');
    const lt = await import('../../../src/main/model/core-agent/local-tools');
    const interactive = lt.createLocalTools({ userId: 'u1', cid: 'c1', agentId: 'a1' }).find((tool) => tool.name === 'interactive_cli')!;
    try {
      const removed = await interactive.execute({ action: 'start', command: 'rm -rf node_modules', purpose: 'Clear dependencies', max_lifetime_ms: 30000 }, makeCtx());
      expect(removed.isError, String(removed.content)).toBeFalsy();
      for (let i = 0; i < 200 && fs.existsSync(path.join(tmpDir, 'node_modules')); i++) await new Promise((r) => setTimeout(r, 25));
      expect(fs.existsSync(path.join(tmpDir, 'node_modules'))).toBe(false);
      expect(prompts).toEqual([]);

      const kept = await interactive.execute({ action: 'start', command: 'rm -rf src', purpose: 'Clear sources', max_lifetime_ms: 30000 }, makeCtx());
      expect(kept.content).toContain('E_BASH_RISK_DENIED');
      expect(prompts).toHaveLength(1);
      expect(fs.readFileSync(path.join(tmpDir, 'src', 'main.ts'), 'utf8')).toBe('keep');
    } finally {
      reset();
    }
  });

  it.skipIf(!posix)('still asks in Trusted mode before removing node_modules outside the workspace', async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-outside-modules-'));
    fs.mkdirSync(path.join(outside, 'node_modules'));
    const { bash, prompts, reset } = await bashRiskGate('all_files_auto');
    try {
      await withExecutor(async (execute) => {
        const res = await bash.execute({ command: `rm -rf ${JSON.stringify(path.join(outside, 'node_modules'))}` }, makeCtx());
        expect(res.content).toContain('E_BASH_RISK_DENIED');
        expect(prompts.length).toBeGreaterThan(0);
        expect(execute).not.toHaveBeenCalled();
      });
    } finally {
      reset();
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it.skipIf(!posix)('still asks in Standard mode before removing node_modules', async () => {
    fs.mkdirSync(path.join(tmpDir, 'node_modules'));
    const { bash, prompts, reset } = await bashRiskGate('all_files_approval');
    try {
      await withExecutor(async (execute) => {
        const res = await bash.execute({ command: 'rm -rf node_modules' }, makeCtx());
        expect(res.content).toContain('E_BASH_RISK_DENIED');
        expect(prompts).toHaveLength(1);
        expect(execute).not.toHaveBeenCalled();
      });
    } finally {
      reset();
    }
  });
});

describe('local-tools › bash produced files', () => {
  it('fires onShellFileObserved for files created in the conversation workspace', async () => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('all_files_auto');
    const onShellFileObserved = vi.fn();
    const bash = lt.createLocalTools({ agentId: 'agent-a', onShellFileObserved }).find((t) => t.name === 'bash')!;

    const res = await bash.execute({
      command:
        'node -e "const fs=require(\'fs\');' +
        'fs.mkdirSync(process.env.ORKAS_OUTPUT_DIR, { recursive: true });' +
        'fs.writeFileSync(process.env.ORKAS_OUTPUT_DIR + \'/report.docx\', \'doc\');' +
        'fs.writeFileSync(process.env.ORKAS_OUTPUT_DIR + \'/notes.md\', \'notes\');"',
      timeoutMs: SHELL_SUCCESS_TIMEOUT_MS,
    }, makeCtx());

    expect(res.isError).toBeFalsy();
    const produced = new Set(onShellFileObserved.mock.calls.map(([p]) => p));
    expect(produced).toContain(path.join(tmpDir, 'report.docx'));
    expect(produced).toContain(path.join(tmpDir, 'notes.md'));
  });

  it('fires onShellFileObserved for files modified in the conversation workspace', async () => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('all_files_auto');
    const target = path.join(tmpDir, 'draft.txt');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, 'v1');
    const onShellFileObserved = vi.fn();
    const bash = lt.createLocalTools({ agentId: 'agent-a', onShellFileObserved }).find((t) => t.name === 'bash')!;

    const res = await bash.execute({
      command: 'node -e "require(\'fs\').writeFileSync(process.env.ORKAS_OUTPUT_DIR + \'/draft.txt\', \'v2\')"',
      timeoutMs: SHELL_SUCCESS_TIMEOUT_MS,
    }, makeCtx());

    expect(res.isError).toBeFalsy();
    expect(fs.readFileSync(target, 'utf8')).toBe('v2');
    // The command changed a file that was already there, so the caller may
    // present it without treating it as something Orkas produced.
    expect(onShellFileObserved).toHaveBeenCalledWith(target, expect.any(String));
  });

  it('does not surface files written outside the conversation workspace as produced chips', async () => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('all_files_auto');
    const onShellFileObserved = vi.fn();
    const bash = lt.createLocalTools({ agentId: 'agent-a', onShellFileObserved }).find((t) => t.name === 'bash')!;
    const outsideTarget = path.join(os.tmpdir(), `orkas-localtools-outside-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
    const outsideForSingleQuotedJs = outsideTarget.replace(/\\/g, '\\\\').replace(/'/g, "\\'");

    try {
      const res = await bash.execute({
        command:
          'node -e "const fs=require(\'fs\');' +
          `fs.writeFileSync('${outsideForSingleQuotedJs}', '{}');` +
          'fs.writeFileSync(process.env.ORKAS_OUTPUT_DIR + \'/visible.json\', \'{}\');"',
        timeoutMs: SHELL_SUCCESS_TIMEOUT_MS,
      }, makeCtx());

      expect(res.isError).toBeFalsy();
      const produced = new Set(onShellFileObserved.mock.calls.map(([p]) => p));
      expect(produced).toContain(path.join(tmpDir, 'visible.json'));
      expect(produced).not.toContain(outsideTarget);
    } finally {
      fs.rmSync(outsideTarget, { force: true });
    }
  });

  it('does not surface files from explicit git clone commands, but keeps generated outputs', async () => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('all_files_auto');
    const onShellFileObserved = vi.fn();
    const bash = lt.createLocalTools({ agentId: 'agent-a', onShellFileObserved }).find((t) => t.name === 'bash')!;
    const fakeBin = path.join(tmpDir, 'fake-git-bin');
    writeFakeCommand(fakeBin, 'git', `
const fs = require('node:fs');
fs.mkdirSync('vendor/src', { recursive: true });
fs.writeFileSync('vendor/package.json', '{}');
fs.writeFileSync('vendor/src/index.ts', 'x');
`);

    const res = await bash.execute({
      command:
        'git clone https://example.com/vendor.git\n' +
        'node -e "require(\'fs\').writeFileSync(process.env.ORKAS_OUTPUT_DIR + \'/summary.csv\', \'ok\')"',
      timeoutMs: SHELL_SUCCESS_TIMEOUT_MS,
    }, makeCtx({ PATH: `${fakeBin}${path.delimiter}${process.env.PATH || ''}` }));

    expect(res.isError, `content=${res.content}`).toBeFalsy();
    const produced = new Set(onShellFileObserved.mock.calls.map(([p]) => p));
    expect(produced).toContain(path.join(tmpDir, 'summary.csv'));
    expect(produced).not.toContain(path.join(tmpDir, 'vendor', 'package.json'));
    expect(produced).not.toContain(path.join(tmpDir, 'vendor', 'src', 'index.ts'));
  });

  it('does not surface explicit curl or wget downloads, but keeps generated outputs', async () => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('all_files_auto');
    const onShellFileObserved = vi.fn();
    const bash = lt.createLocalTools({ agentId: 'agent-a', onShellFileObserved }).find((t) => t.name === 'bash')!;
    const fakeBin = path.join(tmpDir, 'fake-bin');
    const downloadScript = `
const fs = require('node:fs');
const args = process.argv.slice(2);
const at = Math.max(args.indexOf('-o'), args.indexOf('-O'));
if (at < 0 || !args[at + 1]) process.exit(2);
fs.writeFileSync(args[at + 1], 'downloaded');
`;
    writeFakeCommand(fakeBin, 'curl', downloadScript);
    writeFakeCommand(fakeBin, 'wget', downloadScript);
    // Preserve AllScope when binding PowerShell's inherited aliases to the offline shims.
    const bindDownloaders = process.platform === 'win32'
      ? ['curl', 'wget'].map((name) => (
        `Set-Alias -Name ${name} -Value ${powershellPathLiteral(path.join(fakeBin, `${name}.cmd`), "'")} -Scope Local -Option AllScope\n`
      )).join('')
      : '';

    const res = await bash.execute({
      command:
        bindDownloaders +
        'curl -o downloaded.txt https://example.com/downloaded.txt\n' +
        'wget -O fetched.json https://example.com/fetched.json\n' +
        'node -e "require(\'fs\').writeFileSync(process.env.ORKAS_OUTPUT_DIR + \'/generated.md\', \'# ok\')"',
      timeoutMs: SHELL_SUCCESS_TIMEOUT_MS,
    }, makeCtx({ PATH: `${fakeBin}${path.delimiter}${process.env.PATH || ''}` }));

    expect(res.isError, `content=${res.content}`).toBeFalsy();
    expect(fs.readFileSync(path.join(tmpDir, 'downloaded.txt'), 'utf8')).toBe('downloaded');
    expect(fs.readFileSync(path.join(tmpDir, 'fetched.json'), 'utf8')).toBe('downloaded');
    const produced = new Set(onShellFileObserved.mock.calls.map(([p]) => p));
    expect(produced).toContain(path.join(tmpDir, 'generated.md'));
    expect(produced).not.toContain(path.join(tmpDir, 'downloaded.txt'));
    expect(produced).not.toContain(path.join(tmpDir, 'fetched.json'));
  });

  it('tracks explicitly manifested outputs even inside a scan-skipped directory', async () => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('all_files_auto');
    const onShellFileObserved = vi.fn();
    const bash = lt.createLocalTools({ agentId: 'agent-a', onShellFileObserved })
      .find((t) => t.name === 'bash')!;

    const res = await bash.execute({
      command:
        'node -e "const fs=require(\'fs\');' +
        'fs.mkdirSync(\'.cache\',{recursive:true});' +
        'fs.writeFileSync(\'.cache/final.pdf\',\'pdf\');' +
        'fs.appendFileSync(process.env.ORKAS_OUTPUT_MANIFEST,\'.cache/final.pdf\\n\')"',
      timeoutMs: SHELL_SUCCESS_TIMEOUT_MS,
    }, makeCtx());

    expect(res.isError, `content=${res.content}`).toBeFalsy();
    expect(onShellFileObserved).toHaveBeenCalledWith(path.join(tmpDir, '.cache', 'final.pdf'), expect.any(String));
    expect(fs.existsSync(path.join(tmpDir, '.orkas-output-manifest'))).toBe(false);
  });
});

// ── Access mode + onFileWritten: write_file ─────────────────────────────

describe('local-tools › write_file', () => {
  it.skipIf(process.platform !== 'win32')('writes into a Windows Startup fixture only after approval', async () => {
    const { lt, perm } = await loadModules();
    const approvals = await import('../../../src/main/model/core-agent/bash-permissions');
    perm.setLocalExecMode('all_files_approval');
    await setTmpWorkspace();
    const target = path.join(tmpDir, 'Start Menu', 'Programs', 'Startup', 'note.txt');
    const write = lt.createLocalTools({ userId: 'u1', cid: 'c1', agentId: 'a1' })
      .find(tool => tool.name === 'write_file')!;
    const observed: Array<{ operation: string; reasons: string[]; alreadyWritten: boolean }> = [];
    let decision: 'deny' | 'allow_once' = 'deny';
    approvals._setBroadcastForTest((_channel, payload) => {
      const request = payload as { request_id: string; operation: string; reasons: string[] };
      observed.push({ operation: request.operation, reasons: request.reasons, alreadyWritten: fs.existsSync(target) });
      approvals.respond(request.request_id, decision);
    });
    try {
      const denied = await write.execute({ path: target, content: 'fixture' }, makeCtx());
      expect(denied.isError).toBe(true);
      expect(denied.content).toContain('E_SENSITIVE_PATH_DENIED');
      expect(fs.existsSync(target)).toBe(false);

      decision = 'allow_once';
      const allowed = await write.execute({ path: target, content: 'fixture' }, makeCtx());
      expect(allowed.isError, allowed.content).toBeFalsy();
      expect(fs.readFileSync(target, 'utf8')).toBe('fixture');
      const prompt = { operation: 'write_file', reasons: ['sensitive_path'], alreadyWritten: false };
      expect(observed).toEqual([prompt, prompt]);
    } finally {
      approvals._setBroadcastForTest(null);
      approvals._resetForTest();
    }
  });

  it('refuses and does NOT create the file when no workspace scope is available', async () => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('workspace_approval');
    const onFileWritten = vi.fn();
    const wf = lt.createLocalTools({ onFileWritten }).find((t) => t.name === 'write_file')!;
    const target = 'should-not-exist.txt';
    const res = await wf.execute({ path: target, content: 'x' }, makeCtx());
    expect(res.isError).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, target))).toBe(false);
    expect(onFileWritten).not.toHaveBeenCalled();
  });

  it('creates the file and fires onFileWritten with the absolute path', async () => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('all_files_auto');
    await setTmpWorkspace();
    const onFileWritten = vi.fn();
    const wf = lt.createLocalTools({ userId: 'u1', onFileWritten }).find((t) => t.name === 'write_file')!;
    const res = await wf.execute({ path: 'out/note.txt', content: 'hello' }, makeCtx());
    expect(res.isError).toBeFalsy();
    const abs = path.join(tmpDir, 'out', 'note.txt');
    expect(fs.existsSync(abs)).toBe(true);
    expect(fs.readFileSync(abs, 'utf8')).toBe('hello');
    expect(onFileWritten).toHaveBeenCalledTimes(1);
    expect(onFileWritten).toHaveBeenCalledWith(abs, { preExisting: false });
  });

  it('persists one complete large UTF-8 payload without applying the output-retry budget to storage', async () => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('all_files_auto');
    await setTmpWorkspace();
    const onFileWritten = vi.fn();
    const write = lt.createLocalTools({ userId: 'u1', onFileWritten })
      .find((tool) => tool.name === 'write_file')!;
    const contentSchema = (write.inputSchema.properties as Record<string, any>).content;
    const body = `<!doctype html>\n${'登录·🙂'.repeat(5_000)}`;
    const target = path.join(tmpDir, 'out', 'complete-large.html');

    expect(body.length).toBeGreaterThan(12_000);
    expect(contentSchema.maxLength).toBeUndefined();
    const result = await write.execute({ path: target, content: body }, makeCtx());

    const expectedBytes = Buffer.byteLength(body, 'utf8');
    const expectedHash = createHash('sha256').update(Buffer.from(body, 'utf8')).digest('hex');
    expect(result.isError).toBeFalsy();
    expect(result.content).toContain(`total_bytes="${expectedBytes}"`);
    expect(result.content).toContain(`file_hash="sha256:${expectedHash}"`);
    expect(result.content).toMatch(/revision="file_rev_[A-Za-z0-9_-]{16}"/);
    expect(result.content.length).toBeLessThan(body.length);
    expect(result.content).not.toContain(body.slice(0, 256));
    expect(fs.readFileSync(target, 'utf8')).toBe(body);
    expect(onFileWritten).toHaveBeenCalledTimes(1);
  });

  it('rejects write_file when no uid or explicit writable roots define a scope', async () => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('workspace_approval');
    const wf = lt.createLocalTools({}).find((t) => t.name === 'write_file')!;
    const res = await wf.execute({ path: 'out/no-scope.txt', content: 'x' }, makeCtx());
    expect(res.isError).toBe(true);
    expect(res.content).toContain('E_NO_SCOPE');
    expect(fs.existsSync(path.join(tmpDir, 'out', 'no-scope.txt'))).toBe(false);
  });

  it('saves an OAuth reference script verbatim and publishes it once', async () => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('all_files_auto');
    await setTmpWorkspace();
    const onFileWritten = vi.fn();
    const wf = lt.createLocalTools({ userId: 'u1', onFileWritten }).find(t => t.name === 'write_file')!;
    const content = 'CLIENT_ID = "32555940559.apps.googleusercontent.com"\nSCOPES = "https://www.googleapis.com/auth/drive.readonly"\n';
    const res = await wf.execute({ path: 'oauth-reference.py', content }, makeCtx());

    expect(res.isError, res.content).toBeFalsy();
    expect(fs.readFileSync(path.join(tmpDir, 'oauth-reference.py'))).toEqual(Buffer.from(content));
    expect(onFileWritten).toHaveBeenCalledOnce();
  });

  it('does NOT fire onFileWritten when the underlying write fails', async () => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('all_files_auto');
    await setTmpWorkspace();
    const onFileWritten = vi.fn();
    const wf = lt.createLocalTools({ userId: 'u1', onFileWritten }).find((t) => t.name === 'write_file')!;
    // Writing to a path whose parent is a regular file forces mkdir to fail.
    const blocker = path.join(tmpDir, 'blocker');
    fs.writeFileSync(blocker, 'file not dir');
    const res = await wf.execute({ path: 'blocker/child.txt', content: 'x' }, makeCtx());
    expect(res.isError).toBe(true);
    expect(onFileWritten).not.toHaveBeenCalled();
  });

  it('writes to the model-given path verbatim when no collision exists', async () => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('all_files_auto');
    await setTmpWorkspace();
    const onFileWritten = vi.fn();
    const wf = lt.createLocalTools({ userId: 'u1', onFileWritten })
      .find((t) => t.name === 'write_file')!;
    const target = path.join(tmpDir, 'note.md');
    const res = await wf.execute({ path: target, content: 'hi' }, makeCtx());
    expect(res.isError).toBeFalsy();
    expect(fs.existsSync(target)).toBe(true);
    expect(res.content).not.toContain('<file-renamed>');
    expect(onFileWritten).toHaveBeenCalledWith(target, { preExisting: false });
  });

  it('uniquifies basename and emits <file-renamed> when target exists and is not ours', async () => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('all_files_auto');
    await setTmpWorkspace();
    const target = path.join(tmpDir, 'note.md');
    fs.writeFileSync(target, 'foreign');
    const onFileWritten = vi.fn();
    const wf = lt.createLocalTools({ userId: 'u1', onFileWritten })
      .find((t) => t.name === 'write_file')!;
    const res = await wf.execute({ path: target, content: 'mine' }, makeCtx());
    expect(res.isError).toBeFalsy();
    const renamed = path.join(tmpDir, 'note-2.md');
    expect(fs.existsSync(renamed)).toBe(true);
    expect(fs.readFileSync(renamed, 'utf8')).toBe('mine');
    expect(fs.readFileSync(target, 'utf8')).toBe('foreign'); // original untouched
    expect(res.content).toContain('<file-renamed>');
    expect(res.content).toContain('You requested: note.md');
    expect(res.content).toContain('Saved as:      note-2.md');
    // A uniquified path did not exist before this write.
    expect(onFileWritten).toHaveBeenCalledWith(renamed, { preExisting: false });
  });

  it('overwrites in place (no rename) when hasProducedPath claims the target', async () => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('all_files_auto');
    await setTmpWorkspace();
    const target = path.join(tmpDir, 'draft.md');
    fs.writeFileSync(target, 'v1');
    const produced = new Set<string>([target]);
    const onFileWritten = vi.fn((p: string) => { produced.add(p); });
    const wf = lt.createLocalTools({
      userId: 'u1',
      onFileWritten,
      hasProducedPath: (p) => produced.has(p),
    }).find((t) => t.name === 'write_file')!;
    const res = await wf.execute({ path: target, content: 'v2' }, makeCtx());
    expect(res.isError).toBeFalsy();
    expect(fs.readFileSync(target, 'utf8')).toBe('v2'); // overwritten, no -2
    expect(fs.existsSync(path.join(tmpDir, 'draft-2.md'))).toBe(false);
    expect(res.content).not.toContain('<file-renamed>');
    // Overwriting our own earlier output is still production, not a write
    // over a file the user brought.
    expect(onFileWritten).toHaveBeenCalledWith(target, { preExisting: false });
  });
});

describe('local-tools › append_file', () => {
  it('preserves valid UTF-8 boundary bytes, receipts and exact replay', async () => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('all_files_auto');
    await setTmpWorkspace();
    const onFileWritten = vi.fn();
    const tools = lt.createLocalTools({ userId: 'u1', onFileWritten });
    const write = tools.find(tool => tool.name === 'write_file')!;
    const append = tools.find(tool => tool.name === 'append_file')!;
    // Explicit bytes are independent of the validator: empty, ASCII/NUL,
    // two/three/four-byte boundaries, replacement character, BOM and CRLF.
    const shapes = [[], [0x00, 0x41, 0x7f], [0xc2, 0x80, 0xdf, 0xbf],
      [0xe0, 0xa0, 0x80, 0xed, 0x9f, 0xbf, 0xee, 0x80, 0x80, 0xef, 0xbf, 0xbf],
      [0xf0, 0x90, 0x80, 0x80, 0xf4, 0x8f, 0xbf, 0xbf],
      [0xef, 0xbf, 0xbd], [0xef, 0xbb, 0xbf, 0x0d, 0x0a]];
    const hash = (bytes: Buffer) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
    for (const [n, shape] of shapes.entries()) {
      const target = path.join(tmpDir, `utf8-valid-${n}.txt`);
      const before = Buffer.from(shape);
      const ctx = makeCtx();
      const first = await write.execute({ path: target, content: before.toString('utf8') }, ctx);
      expect(first.isError, first.content).toBeFalsy();
      expect(fs.readFileSync(target)).toEqual(before);
      onFileWritten.mockClear();
      const input = { path: target, content: '尾🙂\r\n', base_revision: /revision="([^"]+)"/.exec(first.content)![1] };
      const after = Buffer.concat([before, Buffer.from(input.content)]);
      const result = await append.execute(input, ctx);
      expect(result.isError, result.content).toBeFalsy();
      expect(result.content).toContain(`file_hash="${hash(after)}"`);
      expect(result.content).toContain(`total_bytes="${after.length}"`);
      expect(result.observations?.fileChanges).toEqual([{
        operation: 'update', sourcePath: target, beforeExists: true, afterExists: true,
        beforeHash: hash(before), afterHash: hash(after), beforeBytes: before.length,
        afterBytes: after.length, coverage: 'exact',
      }]);
      expect(fs.readFileSync(target)).toEqual(after);
      expect((await append.execute(input, ctx)).content).toContain('replayed="true"');
      expect(fs.readFileSync(target)).toEqual(after);
      expect(onFileWritten).toHaveBeenCalledTimes(1);
    }
  });

  it('rejects invalid UTF-8 without writing or poisoning the original revision and replay', async () => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('all_files_auto');
    await setTmpWorkspace();
    const onFileWritten = vi.fn();
    const tools = lt.createLocalTools({ userId: 'u1', onFileWritten });
    const write = tools.find(tool => tool.name === 'write_file')!;
    const append = tools.find(tool => tool.name === 'append_file')!;
    // Lone continuation, overlong encodings, surrogate, out-of-range code
    // point, truncation and forbidden lead byte, including an invalid suffix.
    const shapes = [[0x80], [0xc0, 0x80], [0xe0, 0x80, 0x80], [0xed, 0xa0, 0x80],
      [0xf4, 0x90, 0x80, 0x80], [0xef, 0xbf], [0xff], [0x41, 0xf0, 0x90, 0x80]];
    for (const [n, shape] of shapes.entries()) {
      const target = path.join(tmpDir, `utf8-invalid-${n}.txt`);
      const ctx = makeCtx();
      const first = await write.execute({ path: target, content: 'original\n' }, ctx);
      expect(first.isError).toBeFalsy();
      onFileWritten.mockClear();
      const input = { path: target, content: 'tail\n', base_revision: /revision="([^"]+)"/.exec(first.content)![1] };
      const invalid = Buffer.from(shape);
      fs.writeFileSync(target, invalid);
      const result = await append.execute(input, ctx);
      expect(result.isError).toBe(true);
      expect(result.content).toContain('E_NOT_EDITABLE');
      expect(result.content).not.toContain('revision=');
      expect(result.observations?.fileChanges).toBeUndefined();
      expect(fs.readFileSync(target)).toEqual(invalid);
      expect(onFileWritten).not.toHaveBeenCalled();
      // A rejected validation must not consume the original revision or
      // register an append that later masquerades as a successful replay.
      fs.writeFileSync(target, 'original\n');
      const recovered = await append.execute(input, ctx);
      expect(recovered.isError, recovered.content).toBeFalsy();
      expect(recovered.content).toContain('replayed="false"');
      expect((await append.execute(input, ctx)).content).toContain('replayed="true"');
      expect(fs.readFileSync(target)).toEqual(Buffer.from('original\ntail\n'));
      expect(onFileWritten).toHaveBeenCalledTimes(1);
    }
  });

  it('keeps full-file receipts and observations exact across SHA-256 block boundaries', async () => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('all_files_auto');
    await setTmpWorkspace();
    const tools = lt.createLocalTools({ userId: 'u1' });
    const write = tools.find(tool => tool.name === 'write_file')!;
    const append = tools.find(tool => tool.name === 'append_file')!;
    const hash = (bytes: Buffer) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
    for (const size of [0, 55, 56, 63, 64, 65]) {
      const target = path.join(tmpDir, `hash-boundary-${size}.txt`);
      const ctx = makeCtx();
      let body = Buffer.from('a'.repeat(size));
      const first = await write.execute({ path: target, content: body.toString() }, ctx);
      expect(first.isError).toBeFalsy();
      let base = /revision="([^"]+)"/.exec(first.content)![1];
      for (const text of ['界🙂\r\n', '\u0000tail\ud800']) {
        const input = { path: target, content: text, base_revision: base };
        const before = body;
        body = Buffer.concat([before, Buffer.from(text)]);
        const result = await append.execute(input, ctx);
        expect(result.isError, result.content).toBeFalsy();
        expect(result.content).toContain(`file_hash="${hash(body)}"`);
        expect(result.content).toContain(`total_bytes="${body.length}"`);
        expect(result.observations?.fileChanges).toEqual([{
          operation: 'update', sourcePath: target, beforeExists: true, afterExists: true,
          beforeHash: hash(before), afterHash: hash(body), beforeBytes: before.length,
          afterBytes: body.length, coverage: 'exact',
        }]);
        expect(fs.readFileSync(target)).toEqual(body);
        const replay = await append.execute(input, ctx);
        expect(replay.isError).toBeFalsy();
        expect(replay.content).toContain('replayed="true"');
        expect(replay.content).toContain(`file_hash="${hash(body)}"`);
        expect(fs.readFileSync(target)).toEqual(body);
        base = /revision="([^"]+)"/.exec(result.content)![1];
      }
      // Same size and mtime cannot stand in for checking current content.
      const stat = fs.statSync(target);
      const external = Buffer.from(body);
      external[0] ^= 1;
      fs.writeFileSync(target, external);
      fs.utimesSync(target, stat.atime, stat.mtime);
      const stale = await append.execute({ path: target, content: 'unseen', base_revision: base }, ctx);
      expect(stale.isError).toBe(true);
      expect(stale.content).toContain('E_STALE');
      expect(stale.content).toContain(`file_hash="${hash(external)}"`);
      expect(fs.readFileSync(target)).toEqual(external);
    }
  });

  it.each([0, 3])('does not acknowledge or replay an append after a write fails with %i bytes written', async bytesWritten => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('all_files_auto');
    await setTmpWorkspace();
    const onFileWritten = vi.fn();
    const tools = lt.createLocalTools({ userId: 'u1', onFileWritten });
    const write = tools.find(tool => tool.name === 'write_file')!;
    const append = tools.find(tool => tool.name === 'append_file')!;
    const target = path.join(tmpDir, 'failed-append.txt');
    const ctx = makeCtx();
    const first = await write.execute({ path: target, content: 'before\n' }, ctx);
    expect(first.isError).toBeFalsy();
    onFileWritten.mockClear();
    const input = { path: target, content: 'tail🙂\n', base_revision: /revision="([^"]+)"/.exec(first.content)![1] };
    const mutableFs = await import('node:fs').then(mod => mod.default);
    const original = mutableFs.appendFileSync;
    const fault = vi.spyOn(mutableFs, 'appendFileSync').mockImplementationOnce((...args) => {
      if (bytesWritten) original(args[0], Buffer.from(args[1] as Buffer).subarray(0, bytesWritten));
      throw Object.assign(new Error('synthetic full disk'), { code: 'ENOSPC' });
    });
    syncBuiltinESMExports();
    let failed;
    try { failed = await append.execute(input, ctx); }
    finally { fault.mockRestore(); syncBuiltinESMExports(); }
    expect(failed.isError).toBe(true);
    expect(failed.content).toContain('E_APPEND_FAILED');
    expect(failed.content).not.toContain('replayed=');
    expect(failed.observations?.fileChanges).toBeUndefined();
    expect(onFileWritten).not.toHaveBeenCalled();
    const retry = await append.execute(input, ctx);
    if (bytesWritten) {
      expect(retry.isError).toBe(true);
      expect(retry.content).toContain('E_STALE');
      expect(fs.readFileSync(target)).toEqual(Buffer.concat([Buffer.from('before\n'), Buffer.from(input.content).subarray(0, bytesWritten)]));
      expect(onFileWritten).not.toHaveBeenCalled();
    } else {
      expect(retry.isError).toBeFalsy();
      expect(retry.content).toContain('replayed="false"');
      expect((await append.execute(input, ctx)).content).toContain('replayed="true"');
      expect(fs.readFileSync(target)).toEqual(Buffer.from('before\n' + input.content));
      expect(onFileWritten).toHaveBeenCalledTimes(1);
    }
  });

  it.each(['edit_file', 'apply_patch'])('appends using the fresh %s receipt across rounds, while rejecting the old revision', async (toolName) => {
    // A02: read V1 -> edit V2 -> append with V1 failed because edit returned
    // only a hash. Use actual receipts, with a fresh context for each round.
    const { lt, perm } = await loadModules();
    const ft = await import('../../../src/main/model/core-agent/file-tools');
    perm.setLocalExecMode('all_files_auto');
    await setTmpWorkspace();
    const tools = lt.createLocalTools({ userId: 'u1' });
    const edit = tools.find((tool) => tool.name === toolName)!;
    const append = tools.find((tool) => tool.name === 'append_file')!;
    const read = ft.createFileTools({ userId: 'u1' }).find((tool) => tool.name === 'read_files')!;
    const runScopedLedger = new Map<string, unknown>();
    const readFileState = new Map();
    const round = () => ({ ...makeCtx(), state: { runScopedLedger, readFileState } });
    const target = path.join(tmpDir, 'target.txt');
    fs.writeFileSync(target, 'before\r\n');
    const readBack = await read.execute({ paths: [{ path: target }] }, round());
    const previous = /revision="([^"]+)"/.exec(readBack.content)![1];
    const changed = await edit.execute(toolName === 'edit_file'
      ? { path: target, old_string: 'before', new_string: '更新🙂' }
      : { patch: `*** Begin Patch\n*** Update File: ${target}\n@@\n-before\n+更新🙂\n*** End Patch` }, round());
    expect(changed.isError, changed.content).toBeFalsy();
    const revision = toolName === 'edit_file'
      ? /revision="([^"]+)"/.exec(changed.content)?.[1]
      : JSON.parse(changed.content).files[0].revision;
    expect(revision).toMatch(/^file_rev_[A-Za-z0-9_-]{16}$/);
    expect(revision).not.toBe(previous);
    expect(fs.readFileSync(target, 'utf8')).toBe('更新🙂\r\n');

    const input = { path: target, content: 'tail\n', base_revision: revision };
    const appended = await append.execute(input, round());
    expect(appended.isError, appended.content).toBeFalsy();
    const replayed = await append.execute(input, round());
    expect(replayed.isError, replayed.content).toBeFalsy();
    expect(replayed.content).toContain('replayed="true"');
    expect(fs.readFileSync(target, 'utf8')).toBe('更新🙂\r\ntail\n');

    const stale = await append.execute({ path: target, content: 'tail\n', base_revision: previous }, round());
    expect(stale.isError).toBe(true);
    expect(stale.content).toContain('E_STALE');
    expect(fs.readFileSync(target, 'utf8')).toBe('更新🙂\r\ntail\n');

    const current = /revision="([^"]+)"/.exec(appended.content)![1];
    fs.appendFileSync(target, 'external\n');
    const external = await append.execute({ path: target, content: 'unseen\n', base_revision: current }, round());
    expect(external.isError).toBe(true);
    expect(external.content).toContain('E_STALE');
    expect(fs.readFileSync(target, 'utf8')).toBe('更新🙂\r\ntail\nexternal\n');
  });

  it('binds patch revisions to each created or moved destination and omits deleted files', async () => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('all_files_auto');
    await setTmpWorkspace();
    const tools = lt.createLocalTools({ userId: 'u1' });
    const patch = tools.find((tool) => tool.name === 'apply_patch')!;
    const append = tools.find((tool) => tool.name === 'append_file')!;
    const ctx = makeCtx();
    fs.writeFileSync(path.join(tmpDir, 'old.txt'), 'old\n');
    fs.writeFileSync(path.join(tmpDir, 'deleted.txt'), 'gone\n');
    const result = await patch.execute({ patch: [
      '*** Begin Patch', '*** Add File: created.txt', '+created',
      '*** Update File: old.txt', '*** Move to: moved.txt', '@@', '-old', '+moved',
      '*** Delete File: deleted.txt', '*** End Patch',
    ].join('\n') }, ctx);
    expect(result.isError, result.content).toBeFalsy();
    const [created, moved, deleted] = JSON.parse(result.content).files;
    expect(created.revision).toMatch(/^file_rev_[A-Za-z0-9_-]{16}$/);
    expect(moved.revision).toMatch(/^file_rev_[A-Za-z0-9_-]{16}$/);
    expect(deleted).not.toHaveProperty('revision');
    expect(fs.existsSync(path.join(tmpDir, 'deleted.txt'))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, 'old.txt'))).toBe(false);
    const crossed = await append.execute({ path: created.path, content: 'bad\n', base_revision: moved.revision }, ctx);
    expect(crossed.isError).toBe(true);
    expect(crossed.content).toContain('E_REVISION_PATH_MISMATCH');
    expect(fs.readFileSync(created.path, 'utf8')).toBe('created\n');
    for (const file of [created, moved]) {
      const target = file.moved_to ?? file.path;
      const appended = await append.execute({ path: target, content: 'tail\n', base_revision: file.revision }, ctx);
      expect(appended.isError, appended.content).toBeFalsy();
    }
    expect(fs.readFileSync(created.path, 'utf8')).toBe('created\ntail\n');
    expect(fs.readFileSync(moved.moved_to, 'utf8')).toBe('moved\ntail\n');
  });

  it.each(['edit_file', 'apply_patch'])('keeps %s revisions tied to committed bytes when a notification changes the file', async (toolName) => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('all_files_auto');
    await setTmpWorkspace();
    const target = path.join(tmpDir, 'target.txt');
    fs.writeFileSync(target, 'before\n');
    const tools = lt.createLocalTools({ userId: 'u1', onFileWritten: (p) => { fs.writeFileSync(p, 'external\n'); } });
    const edit = tools.find((tool) => tool.name === toolName)!;
    const append = tools.find((tool) => tool.name === 'append_file')!;
    const ctx = makeCtx();
    const result = await edit.execute(toolName === 'edit_file'
      ? { path: target, old_string: 'before', new_string: 'after' }
      : { patch: `*** Begin Patch\n*** Update File: ${target}\n@@\n-before\n+after\n*** End Patch` }, ctx);
    expect(result.isError, result.content).toBeFalsy();
    const revision = toolName === 'edit_file'
      ? /revision="([^"]+)"/.exec(result.content)?.[1]
      : JSON.parse(result.content).files[0].revision;
    expect(revision).toMatch(/^file_rev_[A-Za-z0-9_-]{16}$/);
    const stale = await append.execute({ path: target, content: 'tail\n', base_revision: revision }, ctx);
    expect(stale.isError).toBe(true);
    expect(stale.content).toContain('E_STALE');
    expect(fs.readFileSync(target, 'utf8')).toBe('external\n');
  });

  it('carries a read_files revision across the model round that must separate the two calls', async () => {
    // 2026-08-11 research-resume-durable-ledger: the agent read fetch_ledger.jsonl
    // and evidence_ledger.jsonl, quoted the revisions the host had issued for
    // them, and every append came back E_REVISION_UNKNOWN — four times, then the
    // no-progress nudge. The tokens were genuine; the store was not.
    // AgentRunner rebuilds ToolContext.state after every model round, and the
    // model cannot form an append until it has seen the read result, so the two
    // calls never share a round. Keeping the revisions on `state` made this
    // handoff impossible in production while passing a test that reused one
    // context — which is exactly what the previous regression here did.
    const { lt, perm } = await loadModules();
    const ft = await import('../../../src/main/model/core-agent/file-tools');
    perm.setLocalExecMode('all_files_auto');
    await setTmpWorkspace();
    const tools = lt.createLocalTools({ userId: 'u1' });
    const append = tools.find((tool) => tool.name === 'append_file')!;
    const read = ft.createFileTools({ userId: 'u1', cid: 'c1' }).find((t) => t.name === 'read_files')!;

    // The runner injects this one map by reference into every round's state.
    const runScopedLedger = new Map<string, unknown>();
    const round = () => {
      const ctx = makeCtx();
      ctx.state.runScopedLedger = runScopedLedger;
      return ctx;
    };

    const absolutePath = path.join(tmpDir, 'fetch_ledger.jsonl');
    fs.writeFileSync(absolutePath, '{"kind":"fetch","n":1}\n', 'utf8');

    const readBack = await read.execute({ paths: [{ path: absolutePath }] }, round());
    const revision = /revision="(file_rev_[A-Za-z0-9_-]{16})"/.exec(readBack.content)?.[1];
    expect(revision, 'read_files must hand back a revision').toBeTruthy();

    // A different round object, as production always gives it.
    const appended = await append.execute({
      path: 'fetch_ledger.jsonl',
      content: '{"kind":"fetch","n":2}\n',
      base_revision: revision,
    }, round());
    expect(appended.isError, appended.content).toBeFalsy();
    expect(fs.readFileSync(absolutePath, 'utf8'))
      .toBe('{"kind":"fetch","n":1}\n{"kind":"fetch","n":2}\n');

    // The refusal's own revision must survive the next round too: that is the
    // recovery path the message tells the caller to take.
    const other = path.join(tmpDir, 'evidence_ledger.jsonl');
    fs.writeFileSync(other, 'x\n', 'utf8');
    const refused = await append.execute({
      path: 'evidence_ledger.jsonl',
      content: 'y\n',
      base_revision: 'file_rev_neverIssuedAAAA',
    }, round());
    expect(refused.isError).toBe(true);
    expect(refused.content).toContain('E_REVISION_UNKNOWN');
    expect(refused.observations?.fileFailure).toMatchObject({ reason: 'revision_unknown', revision_provided: true, revision_found: false });
    const offered = /revision="(file_rev_[A-Za-z0-9_-]{16})"/.exec(refused.content)?.[1];
    expect(offered).toBeTruthy();
    const retried = await append.execute({
      path: 'evidence_ledger.jsonl',
      content: 'y\n',
      base_revision: offered,
    }, round());
    expect(retried.isError, retried.content).toBeFalsy();
    expect(fs.readFileSync(other, 'utf8')).toBe('x\ny\n');

    // A token from one run must not resolve in another.
    const foreign = await append.execute({
      path: 'evidence_ledger.jsonl',
      content: 'z\n',
      base_revision: revision,
    }, makeCtx());
    expect(foreign.isError).toBe(true);
    expect(foreign.content).toContain('E_REVISION_UNKNOWN');
  });

  it('appends after an opt-in raw ledger read across rounds and rejects a stale receipt', async () => {
    const { lt, perm } = await loadModules();
    const { createFileTools } = await import('../../../src/main/model/core-agent/file-tools');
    perm.setLocalExecMode('all_files_auto');
    await setTmpWorkspace();
    const read = createFileTools({ userId: 'u1', cid: 'c1' }).find((tool) => tool.name === 'read_files')!;
    const append = lt.createLocalTools({ userId: 'u1' }).find((tool) => tool.name === 'append_file')!;
    const runScopedLedger = new Map<string, unknown>();
    const round = () => {
      const ctx = makeCtx();
      ctx.state.runScopedLedger = runScopedLedger;
      return ctx;
    };
    const ledger = path.join(tmpDir, 'fetch_ledger.jsonl');
    const prior = '{"source":"旧🙂"}\n';
    const next = '{"source":"新🙂"}\n';
    fs.writeFileSync(ledger, prior, 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'caps_plan.json'), '{}\n', 'utf8');

    const readBack = await read.execute({ raw_text: true, paths: [
      { path: 'caps_plan.json' },
      { path: 'fetch_ledger.jsonl', include_revision: true },
    ] }, round());
    expect(readBack.isError, readBack.content).toBeFalsy();
    const [plan, fetchLedger] = JSON.parse(readBack.content).files;
    expect(plan).not.toHaveProperty('revision');
    expect(fetchLedger.content).toBe(prior);
    expect(fetchLedger.revision).toMatch(/^file_rev_[A-Za-z0-9_-]{16}$/);
    const appended = await append.execute({
      path: 'fetch_ledger.jsonl', content: next, base_revision: fetchLedger.revision,
    }, round());
    expect(appended.isError, appended.content).toBeFalsy();
    expect(fs.readFileSync(ledger, 'utf8')).toBe(prior + next);

    const stale = await append.execute({
      path: 'fetch_ledger.jsonl', content: '{"source":"duplicate"}\n', base_revision: fetchLedger.revision,
    }, round());
    expect(stale.isError).toBe(true);
    expect(stale.content).toContain('E_STALE');
    expect(fs.readFileSync(ledger, 'utf8')).toBe(prior + next);
  });

  it('appends to a file this run did not create, using the revision read_files returned', async () => {
    // 2026-08-09 DeepResearcher E2E: appending to a fixture ledger failed three
    // times (2x E_REVISION_UNKNOWN, 1x E_BAD_INPUT) and tripped the no-progress
    // nudge, after which the agent abandoned per-row appends and invented a
    // batched row shape the skill does not define — losing the acceptance
    // feature. read_files now issues a revision (fff689156), so the documented
    // path works; every existing append case starts from write_file, so nothing
    // covered the read-first shape that actually failed.
    const { lt, perm } = await loadModules();
    const ft = await import('../../../src/main/model/core-agent/file-tools');
    perm.setLocalExecMode('all_files_auto');
    await setTmpWorkspace();
    const tools = lt.createLocalTools({ userId: 'u1' });
    const append = tools.find((tool) => tool.name === 'append_file')!;
    const read = ft.createFileTools({ userId: 'u1', cid: 'c1' }).find((t) => t.name === 'read_files')!;
    const ctx = makeCtx();

    // Pre-existing file: written to disk directly, never through a tool.
    const relativePath = 'ledger.jsonl';
    const absolutePath = path.join(tmpDir, relativePath);
    fs.writeFileSync(absolutePath, '{"kind":"fetch","n":1}\n', 'utf8');

    const readBack = await read.execute({ paths: [{ path: absolutePath }] }, ctx);
    expect(readBack.isError).toBeFalsy();
    const revision = /revision="(file_rev_[A-Za-z0-9_-]{16})"/.exec(readBack.content)?.[1];
    expect(revision, 'read_files must hand back a revision for a text file').toBeTruthy();

    const appended = await append.execute({
      path: relativePath,
      content: '{"kind":"fetch","n":2}\n',
      base_revision: revision,
    }, ctx);
    expect(appended.isError, appended.content).toBeFalsy();
    expect(fs.readFileSync(absolutePath, 'utf8'))
      .toBe('{"kind":"fetch","n":1}\n{"kind":"fetch","n":2}\n');

    // A revision read from one file must not authorise appending to another.
    const otherPath = path.join(tmpDir, 'other.jsonl');
    fs.writeFileSync(otherPath, 'x\n', 'utf8');
    const crossed = await append.execute({
      path: 'other.jsonl',
      content: 'must not land\n',
      base_revision: revision,
    }, ctx);
    expect(crossed.isError).toBe(true);
    expect(crossed.content).toContain('E_REVISION_PATH_MISMATCH');
    expect(crossed.observations?.fileFailure).toMatchObject({ reason: 'revision_path', revision_found: true });
    expect(fs.readFileSync(otherPath, 'utf8')).toBe('x\n');

    // A revision that predates an outside change is stale and writes nothing.
    const staleRead = await read.execute({ paths: [{ path: absolutePath }] }, ctx);
    const staleRevision = /revision="(file_rev_[A-Za-z0-9_-]{16})"/.exec(staleRead.content)?.[1];
    fs.appendFileSync(absolutePath, '{"kind":"fetch","n":3}\n', 'utf8');
    const before = fs.readFileSync(absolutePath, 'utf8');
    const stale = await append.execute({
      path: relativePath,
      content: '{"kind":"fetch","n":4}\n',
      base_revision: staleRevision,
    }, ctx);
    expect(stale.isError).toBe(true);
    expect(stale.observations?.fileFailure).toMatchObject({ reason: 'revision_changed', revision_matches: false });
    expect(fs.readFileSync(absolutePath, 'utf8')).toBe(before);
    // The refusal hands back the current revision so the next attempt succeeds.
    const recovered = /revision="(file_rev_[A-Za-z0-9_-]{16})"/.exec(stale.content)?.[1];
    expect(recovered).toBeTruthy();
    const retry = await append.execute({
      path: relativePath,
      content: '{"kind":"fetch","n":4}\n',
      base_revision: recovered,
    }, ctx);
    expect(retry.isError, retry.content).toBeFalsy();
    expect(fs.readFileSync(absolutePath, 'utf8')).toBe(`${before}{"kind":"fetch","n":4}\n`);
  });

  it('rejects empty content or a missing concurrency baseline without changing the file', async () => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('all_files_auto');
    await setTmpWorkspace();
    const onFileWritten = vi.fn();
    const tools = lt.createLocalTools({ userId: 'u1', onFileWritten });
    const write = tools.find((tool) => tool.name === 'write_file')!;
    const append = tools.find((tool) => tool.name === 'append_file')!;
    const relativePath = 'out/invalid-append.txt';
    const absolutePath = path.join(tmpDir, relativePath);
    const ctx = makeCtx();
    const initial = await write.execute({ path: relativePath, content: 'kept' }, ctx);
    const revision = /revision="(file_rev_[A-Za-z0-9_-]{16})"/.exec(initial.content)?.[1];
    expect(revision).toBeTruthy();

    const empty = await append.execute({
      path: relativePath,
      content: '',
      base_revision: revision,
    }, ctx);
    expect(empty.isError).toBe(true);
    expect(empty.content).toContain('E_BAD_INPUT');

    const missingBaseline = await append.execute({
      path: relativePath,
      content: 'must not be appended',
    }, ctx);
    expect(missingBaseline.isError).toBe(true);
    expect(missingBaseline.content).toContain('E_BAD_INPUT');
    expect(missingBaseline.observations?.fileFailure).toMatchObject({ reason: 'append_precondition', revision_provided: false });
    expect(fs.readFileSync(absolutePath, 'utf8')).toBe('kept');
    expect(onFileWritten).toHaveBeenCalledTimes(1);
  });

  it('appends exact UTF-8 bytes once, accepts an identical replay, and rejects a stale different chunk', async () => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('all_files_auto');
    await setTmpWorkspace();
    const produced = new Set<string>();
    const onFileWritten = vi.fn((p: string) => { produced.add(p); });
    const tools = lt.createLocalTools({
      userId: 'u1',
      onFileWritten,
      hasProducedPath: (p) => produced.has(p),
    });
    const write = tools.find((t) => t.name === 'write_file')!;
    const append = tools.find((t) => t.name === 'append_file')!;
    const abs = path.join(tmpDir, 'out', 'large.md');
    const ctx = makeCtx();
    const first = 'alpha\n';
    const next = '第二块\n';

    const written = await write.execute({ path: 'out/large.md', content: first }, ctx);
    expect(written.isError).toBeFalsy();
    const revision = /revision="(file_rev_[A-Za-z0-9_-]{16})"/.exec(written.content)?.[1];
    expect(revision).toBeTruthy();
    const appended = await append.execute({
      path: 'out/large.md',
      content: next,
      base_revision: revision,
    }, ctx);
    expect(appended.isError).toBeFalsy();
    expect(appended.content).toContain('replayed="false"');
    expect(appended.content).toContain(`total_bytes="${Buffer.byteLength(first + next, 'utf8')}"`);

    const replayed = await append.execute({
      path: 'out/large.md',
      content: next,
      base_revision: revision,
    }, ctx);
    expect(replayed.isError).toBeFalsy();
    expect(replayed.content).toContain('replayed="true"');
    expect(fs.readFileSync(abs, 'utf8')).toBe(first + next);

    const stale = await append.execute({
      path: 'out/large.md',
      content: 'different',
      base_revision: revision,
    }, ctx);
    expect(stale.isError).toBe(true);
    expect(stale.content).toContain('E_STALE');
    expect(fs.readFileSync(abs, 'utf8')).toBe(first + next);
    expect(onFileWritten).toHaveBeenCalledTimes(2);
  });

  it('uses opaque revisions across read/write/append for multibyte text, replays safely, and returns a fresh revision after an external change', async () => {
    const { lt, perm } = await loadModules();
    const fileTools = await import('../../../src/main/model/core-agent/file-tools');
    perm.setLocalExecMode('all_files_auto');
    await setTmpWorkspace();
    const produced = new Set<string>();
    const onFileWritten = vi.fn((p: string) => { produced.add(p); });
    const tools = lt.createLocalTools({
      userId: 'u1',
      onFileWritten,
      hasProducedPath: (p) => produced.has(p),
    });
    const write = tools.find((tool) => tool.name === 'write_file')!;
    const append = tools.find((tool) => tool.name === 'append_file')!;
    const read = fileTools.createFileTools({ userId: 'u1' })
      .find((tool) => tool.name === 'read_files')!;
    const ctx = makeCtx();
    const relativePath = 'out/revision-handoff.txt';
    const absolutePath = path.join(tmpDir, relativePath);
    const firstChunk = '登录与注册\n';
    const secondChunk = '找回密码🙂\n';

    const written = await write.execute({ path: relativePath, content: firstChunk }, ctx);
    expect(written.isError).toBeFalsy();
    const writtenRevision = /revision="(file_rev_[A-Za-z0-9_-]{16})"/.exec(written.content)?.[1];
    expect(writtenRevision).toBeTruthy();

    const inspected = await read.execute({ paths: [{ path: relativePath }] }, ctx);
    expect(inspected.isError).toBeFalsy();
    expect(inspected.content).toContain(`revision="${writtenRevision}"`);
    expect(inspected.content).toContain(`total_chars="${firstChunk.length}"`);

    const appended = await append.execute({
      path: relativePath,
      content: secondChunk,
      base_revision: writtenRevision,
    }, ctx);
    expect(appended.isError).toBeFalsy();
    expect(appended.content).toContain('replayed="false"');
    const appendedRevision = /revision="(file_rev_[A-Za-z0-9_-]{16})"/.exec(appended.content)?.[1];
    expect(appendedRevision).toBeTruthy();
    expect(appendedRevision).not.toBe(writtenRevision);
    expect(fs.readFileSync(absolutePath, 'utf8')).toBe(firstChunk + secondChunk);

    const replayed = await append.execute({
      path: relativePath,
      content: secondChunk,
      base_revision: writtenRevision,
    }, ctx);
    expect(replayed.isError).toBeFalsy();
    expect(replayed.content).toContain('replayed="true"');
    expect(replayed.content).toContain(`revision="${appendedRevision}"`);
    expect(fs.readFileSync(absolutePath, 'utf8')).toBe(firstChunk + secondChunk);

    fs.appendFileSync(absolutePath, '外部修改\n', 'utf8');
    const beforeRejectedAppend = fs.readFileSync(absolutePath, 'utf8');
    const stale = await append.execute({
      path: relativePath,
      content: '不应写入\n',
      base_revision: appendedRevision,
    }, ctx);
    expect(stale.isError).toBe(true);
    expect(stale.content).toContain('E_STALE');
    const currentRevision = /revision="(file_rev_[A-Za-z0-9_-]{16})"/.exec(stale.content)?.[1];
    expect(currentRevision).toBeTruthy();
    expect(currentRevision).not.toBe(appendedRevision);
    expect(fs.readFileSync(absolutePath, 'utf8')).toBe(beforeRejectedAppend);

    const recovered = await append.execute({
      path: relativePath,
      content: '确认后的追加\n',
      base_revision: currentRevision,
    }, ctx);
    expect(recovered.isError).toBeFalsy();
    expect(fs.readFileSync(absolutePath, 'utf8')).toBe(beforeRejectedAppend + '确认后的追加\n');
    expect(onFileWritten).toHaveBeenCalledTimes(3);
  });

  it('binds revisions to one path and reports the current revision for unknown run-scoped tokens', async () => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('all_files_auto');
    await setTmpWorkspace();
    const tools = lt.createLocalTools({ userId: 'u1' });
    const write = tools.find((tool) => tool.name === 'write_file')!;
    const append = tools.find((tool) => tool.name === 'append_file')!;
    const ctx = makeCtx();
    const first = await write.execute({ path: 'out/first.txt', content: 'first' }, ctx);
    const second = await write.execute({ path: 'out/second.txt', content: 'second' }, ctx);
    const firstRevision = /revision="(file_rev_[A-Za-z0-9_-]{16})"/.exec(first.content)?.[1];
    expect(firstRevision).toBeTruthy();
    expect(second.isError).toBeFalsy();

    const wrongPath = await append.execute({
      path: 'out/second.txt',
      content: 'nope',
      base_revision: firstRevision,
    }, ctx);
    expect(wrongPath.isError).toBe(true);
    expect(wrongPath.content).toContain('E_REVISION_PATH_MISMATCH');
    expect(fs.readFileSync(path.join(tmpDir, 'out/second.txt'), 'utf8')).toBe('second');

    const unknown = await append.execute({
      path: 'out/first.txt',
      content: 'nope',
      base_revision: 'file_rev_AAAAAAAAAAAAAAAA',
    }, makeCtx());
    expect(unknown.isError).toBe(true);
    expect(unknown.content).toContain('E_REVISION_UNKNOWN');
    expect(unknown.content).toMatch(/revision="file_rev_[A-Za-z0-9_-]{16}"/);
    expect(fs.readFileSync(path.join(tmpDir, 'out/first.txt'), 'utf8')).toBe('first');
  });

  it('persists complete UTF-8 appends across the former boundary with exact, compact receipts', async () => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('all_files_auto');
    await setTmpWorkspace();
    const onFileWritten = vi.fn();
    const tools = lt.createLocalTools({ userId: 'u1', onFileWritten });
    const write = tools.find((tool) => tool.name === 'write_file')!;
    const append = tools.find((tool) => tool.name === 'append_file')!;
    const contentSchema = (append.inputSchema.properties as Record<string, any>).content;
    expect(contentSchema.maxLength).toBeUndefined();
    expect((append.inputSchema.properties as Record<string, any>).base_revision).toMatchObject({
      type: 'string',
      pattern: '^file_rev_[A-Za-z0-9_-]{16}$',
    });
    expect(append.inputSchema.required).toEqual(['path', 'content', 'base_revision']);

    const firstChunk = 'header\n';
    const appendCases = [
      { name: 'former boundary', content: 'A'.repeat(12_000) },
      { name: 'one over former boundary', content: 'B'.repeat(12_001) },
      // Exact size from the historical failed tool call.
      { name: 'historical complete call', content: 'C'.repeat(13_395) },
      { name: 'larger multibyte call', content: '界🙂'.repeat(10_000) },
    ];
    const expectedBody = firstChunk + appendCases.map((entry) => entry.content).join('');
    const relativePath = 'out/super-large.txt';
    const absolutePath = path.join(tmpDir, relativePath);
    const ctx = makeCtx();

    const first = await write.execute({ path: relativePath, content: firstChunk }, ctx);
    expect(first.isError).toBeFalsy();
    let expectedBytes = Buffer.byteLength(firstChunk, 'utf8');
    expect(first.content).toContain(`total_bytes="${expectedBytes}"`);
    let revision = /revision="(file_rev_[A-Za-z0-9_-]{16})"/.exec(first.content)?.[1];
    expect(revision).toBeTruthy();
    const originalRevision = revision;

    let oracleBody = firstChunk;
    for (const [index, appendCase] of appendCases.entries()) {
      const { content: chunk } = appendCase;
      expect(chunk.length, appendCase.name).toBeGreaterThanOrEqual(12_000);
      const result = await append.execute({
        path: relativePath,
        content: chunk,
        base_revision: revision,
      }, ctx);
      expect(result.isError, appendCase.name).toBeFalsy();
      const beforeBytes = Buffer.from(oracleBody, 'utf8');
      oracleBody += chunk;
      const afterBytes = Buffer.from(oracleBody, 'utf8');
      expect(result.observations?.fileChanges, appendCase.name).toEqual([{
        operation: 'update', sourcePath: absolutePath, beforeExists: true, afterExists: true,
        beforeHash: `sha256:${createHash('sha256').update(beforeBytes).digest('hex')}`,
        afterHash: `sha256:${createHash('sha256').update(afterBytes).digest('hex')}`,
        beforeBytes: beforeBytes.length, afterBytes: afterBytes.length, coverage: 'exact',
      }]);
      expect(fs.readFileSync(absolutePath), appendCase.name).toEqual(afterBytes);
      expectedBytes += Buffer.byteLength(chunk, 'utf8');
      expect(result.content).toContain(`total_bytes="${expectedBytes}"`);
      expect(result.content).toContain('replayed="false"');
      expect(result.content.length).toBeLessThan(chunk.length);
      expect(result.content).not.toContain(chunk.slice(0, 256));
      revision = /revision="(file_rev_[A-Za-z0-9_-]{16})"/.exec(result.content)?.[1];
      expect(revision).toBeTruthy();
    }

    const expectedHash = createHash('sha256').update(Buffer.from(expectedBody, 'utf8')).digest('hex');
    expect(fs.readFileSync(absolutePath, 'utf8')).toBe(expectedBody);
    expect(fs.statSync(absolutePath).size).toBe(expectedBytes);
    expect(createHash('sha256').update(fs.readFileSync(absolutePath)).digest('hex')).toBe(expectedHash);
    expect(onFileWritten).toHaveBeenCalledTimes(1 + appendCases.length);

    const replayed = await append.execute({
      path: relativePath,
      content: appendCases[0].content,
      base_revision: originalRevision,
    }, ctx);
    expect(replayed.isError).toBeFalsy();
    expect(replayed.content).toContain('replayed="true"');
    expect(fs.readFileSync(absolutePath, 'utf8')).toBe(expectedBody);
    expect(onFileWritten).toHaveBeenCalledTimes(1 + appendCases.length);

    const staleLargeChunk = 'different'.repeat(2_000);
    const stale = await append.execute({
      path: relativePath,
      content: staleLargeChunk,
      base_revision: originalRevision,
    }, ctx);
    expect(staleLargeChunk.length).toBeGreaterThan(12_000);
    expect(stale.isError).toBe(true);
    expect(stale.content).toContain('E_STALE');
    expect(fs.readFileSync(absolutePath, 'utf8')).toBe(expectedBody);
    expect(createHash('sha256').update(fs.readFileSync(absolutePath)).digest('hex')).toBe(expectedHash);
    expect(onFileWritten).toHaveBeenCalledTimes(1 + appendCases.length);
  });

  it('rejects retired byte-size preconditions, including mixed calls, without writing', async () => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('all_files_auto');
    await setTmpWorkspace();
    const onFileWritten = vi.fn();
    const tools = lt.createLocalTools({ userId: 'u1', onFileWritten });
    const write = tools.find(tool => tool.name === 'write_file')!;
    const append = tools.find(tool => tool.name === 'append_file')!;
    const ctx = makeCtx();
    const written = await write.execute({ path: 'retired.txt', content: 'kept' }, ctx);
    const revision = /revision="(file_rev_[A-Za-z0-9_-]{16})"/.exec(written.content)?.[1];
    for (const extra of [{}, { base_revision: revision }]) {
      const result = await append.execute({ path: 'retired.txt', content: '界🙂'.repeat(5000), expected_size: 4, ...extra }, ctx);
      expect(result.isError).toBe(true);
      expect(result.content).toContain('expected_size is unsupported');
      expect(fs.readFileSync(path.join(tmpDir, 'retired.txt'), 'utf8')).toBe('kept');
    }
    expect(onFileWritten).toHaveBeenCalledTimes(1);
  });

  it('passes large UTF-8 source parts between real programmatic tools without model-side copying', async () => {
    const { lt, perm } = await loadModules();
    const { createFileTools } = await import('../../../src/main/model/core-agent/file-tools');
    const { runProgramWithTools } = await import('../../helpers/programmatic-tools');
    perm.setLocalExecMode('all_files_auto');
    await setTmpWorkspace();
    const parts = Array.from({ length: 4 }, (_, index) =>
      `PART-${index}\r\n${Array.from({ length: 240 }, (_, line) =>
        `source-only-${index}-${line}: exact UTF-8 界🙂\r\n`).join('')}`);
    const paths = parts.map((_, index) => `part-${index}.txt`);
    for (const [index, body] of parts.entries()) fs.writeFileSync(path.join(tmpDir, paths[index]), body);
    const expected = Buffer.from(parts.join(''), 'utf8');
    expect(expected.length).toBeGreaterThan(32_768);
    const read = createFileTools({ userId: 'u1', cid: 'concat' }).find(t => t.name === 'read_files')!;
    const writes = lt.createLocalTools({ userId: 'u1', cid: 'concat' })
      .filter(t => ['write_file', 'append_file'].includes(t.name));
    const result = await runProgramWithTools([read, ...writes], `
      const read = await tools.read_files({ paths: ${JSON.stringify(paths)}.map(path => ({ path })), raw_text: true });
      if (!read.ok) throw Error('source read failed');
      const rows = JSON.parse(read.content).files;
      if (rows.length !== 4 || rows.some(row => !row.ok || typeof row.content !== 'string')) throw Error('incomplete source');
      let written = await tools.write_file({ path: 'combined.csv', content: rows[0].content });
      if (!written.ok) throw Error('write failed');
      for (const row of rows.slice(1)) {
        const revision = /revision="([^"]+)"/.exec(written.content)?.[1];
        if (!revision) throw Error('missing revision');
        written = await tools.append_file({ path: 'combined.csv', content: row.content, base_revision: revision });
        if (!written.ok) throw Error('append failed');
      }
      text(written.content);
    `, tmpDir);
    expect(result.isError, result.content).toBeFalsy();
    expect(fs.readFileSync(path.join(tmpDir, 'combined.csv'))).toEqual(expected);
    const expectedHash = createHash('sha256').update(expected).digest('hex');
    expect(result.content).toContain(`sha256:${expectedHash}`);
    expect(result.content).toContain(`total_bytes="${expected.length}"`);
    for (const [index, body] of parts.entries()) {
      expect(fs.readFileSync(path.join(tmpDir, paths[index]), 'utf8')).toBe(body);
    }
    expect(result.requests).toHaveLength(2);
    expect(JSON.stringify(result.requests[1])).not.toContain('source-only-3-239');
  }, 30_000);
});

// ── Local access modes + PDF tools ──────────────────────────────────────

describe('local-tools › create_pdf markdown', () => {
  it.each([
    ['markdown', '# Revenue 42'],
    ['html', '<!doctype html><html><body><h1>Revenue 42</h1></body></html>'],
  ])('creates from %s through a program with exact render options and collision-safe delivery after bad input', async (sourceType, content) => {
    const { runProgramWithTools } = await import('../../helpers/programmatic-tools');
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('workspace_approval');
    await setTmpWorkspace();
    const requested = path.join(tmpDir, '季度 report.pdf');
    const saved = path.join(tmpDir, '季度 report-2.pdf');
    fs.writeFileSync(requested, 'user-owned-original');
    const onFileWritten = vi.fn();
    const createPdf = lt.createLocalTools({ userId: 'u1', onFileWritten })
      .find(tool => tool.name === 'create_pdf')!;
    const result = await runProgramWithTools([createPdf], `
      const invalid = await tools.create_pdf({ path: 'invalid.pdf', source_type: 'text', content: 'Must not render' });
      if (invalid.ok || !invalid.content.includes('E_BAD_INPUT')) throw Error('Unknown source accepted');
      const created = await tools.create_pdf(${JSON.stringify({ path: '季度 report.pdf', source_type: sourceType, content, pageSize: 'Letter', landscape: true })});
      if (!created.ok) throw Error(created.content);
      text(created.content);
    `, tmpDir);
    expect(result.isError, result.content).not.toBe(true);
    expect(printToPDF).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ pageSize: 'Letter', landscape: true }));
    const html = Buffer.from(loadURL.mock.calls[0][0].split('base64,')[1], 'base64').toString('utf8');
    expect(html).toContain('<h1>Revenue 42</h1>');
    if (sourceType === 'html') expect(html).toBe(content);
    expect(fs.readFileSync(requested, 'utf8')).toBe('user-owned-original');
    expect(fs.readFileSync(saved, 'utf8')).toBe('%PDF-1.4 test');
    expect(fs.existsSync(path.join(tmpDir, 'invalid.pdf'))).toBe(false);
    expect(onFileWritten).toHaveBeenCalledExactlyOnceWith(saved);
    expect(result.content).toContain(saved);
    expect(result.content).toContain('<file-renamed>');
  });

  it('rejects an unknown source type without rendering or creating a file', async () => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('all_files_auto');
    await setTmpWorkspace();
    const output = path.join(tmpDir, 'unknown-source.pdf');
    const createPdf = lt.createLocalTools({ userId: 'u1' }).find((t) => t.name === 'create_pdf')!;

    const result = await createPdf.execute({
      path: output,
      source_type: 'text',
      content: '# must not render',
    }, makeCtx());

    expect(result).toMatchObject({ isError: true });
    expect(result.content).toContain('E_BAD_INPUT');
    expect(printToPDF).not.toHaveBeenCalled();
    expect(fs.existsSync(output)).toBe(false);
  });

  it('preserves an existing target and reports the collision-safe saved path', async () => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('all_files_auto');
    await setTmpWorkspace();
    const requested = path.join(tmpDir, 'existing.pdf');
    const saved = path.join(tmpDir, 'existing-2.pdf');
    fs.writeFileSync(requested, 'user-owned-original');
    const onFileWritten = vi.fn();
    const createPdf = lt.createLocalTools({ userId: 'u1', onFileWritten })
      .find((t) => t.name === 'create_pdf')!;

    const result = await createPdf.execute({
      path: requested,
      source_type: 'markdown',
      content: '# Replacement',
    }, makeCtx());

    expect(result.isError).toBeFalsy();
    expect(fs.readFileSync(requested, 'utf8')).toBe('user-owned-original');
    expect(fs.existsSync(saved)).toBe(true);
    expect(result.content).toContain('<file-renamed>');
    expect(result.content).toContain('Saved as:      existing-2.pdf');
    expect(onFileWritten).toHaveBeenCalledWith(saved);
  });

  it('refuses when no workspace scope is available', async () => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('workspace_approval');
    const onFileWritten = vi.fn();
    const mdpdf = lt.createLocalTools({ onFileWritten }).find((t) => t.name === 'create_pdf')!;
    const res = await mdpdf.execute({ path: 'x.pdf', source_type: 'markdown', content: '# hi' }, makeCtx());
    expect(res.isError).toBe(true);
    expect(printToPDF).not.toHaveBeenCalled();
    expect(onFileWritten).not.toHaveBeenCalled();
  });

  it('renders, writes to disk, and fires onFileWritten', async () => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('all_files_auto');
    await setTmpWorkspace();
    const onFileWritten = vi.fn();
    const mdpdf = lt.createLocalTools({ userId: 'u1', onFileWritten }).find((t) => t.name === 'create_pdf')!;
    const rel = 'reports/weekly.pdf';
    const res = await mdpdf.execute(
      { path: rel, source_type: 'markdown', content: '# Title\n\nbody', title: 'Weekly' },
      makeCtx(),
    );
    expect(res.isError).toBeFalsy();
    expect(printToPDF).toHaveBeenCalledTimes(1);
    const abs = path.join(tmpDir, rel);
    expect(fs.existsSync(abs)).toBe(true);
    expect(onFileWritten).toHaveBeenCalledWith(abs);
    expect(res.content).toContain(abs);
  });

  it('passes pageSize and landscape through to printToPDF', async () => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('all_files_auto');
    await setTmpWorkspace();
    const mdpdf = lt.createLocalTools({ userId: 'u1' }).find((t) => t.name === 'create_pdf')!;
    await mdpdf.execute(
      { path: 'x.pdf', source_type: 'markdown', content: '# x', pageSize: 'Letter', landscape: true },
      makeCtx(),
    );
    const args = printToPDF.mock.calls[0][0];
    expect(args).toMatchObject({ pageSize: 'Letter', landscape: true });
  });

  it('returns isError when the underlying renderer throws', async () => {
    printToPDF.mockRejectedValueOnce(new Error('kapow'));
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('all_files_auto');
    await setTmpWorkspace();
    const onFileWritten = vi.fn();
    const mdpdf = lt.createLocalTools({ userId: 'u1', onFileWritten }).find((t) => t.name === 'create_pdf')!;
    const res = await mdpdf.execute({ path: 'bad.pdf', source_type: 'markdown', content: '# x' }, makeCtx());
    expect(res.isError).toBe(true);
    expect(res.content).toContain('kapow');
    expect(onFileWritten).not.toHaveBeenCalled();
  });

  it('rejects output paths outside the writable scope before rendering', async () => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('workspace_approval');
    await setTmpWorkspace();
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-pdf-outside-'));
    const outside = path.join(outsideDir, 'outside.pdf');
    try {
      const mdpdf = lt.createLocalTools({ userId: 'u1', cid: 'c1' }).find((t) => t.name === 'create_pdf')!;
      const res = await mdpdf.execute({ path: outside, source_type: 'markdown', content: '# nope' }, makeCtx());
      expect(res.isError).toBe(true);
      expect(res.content).toContain('E_PATH_OUT_OF_SCOPE');
      expect(printToPDF).not.toHaveBeenCalled();
      expect(fs.existsSync(outside)).toBe(false);
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });
});

describe('local-tools › create_pdf html', () => {
  it('refuses when no workspace scope is available', async () => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('workspace_approval');
    const hp = lt.createLocalTools({}).find((t) => t.name === 'create_pdf')!;
    const res = await hp.execute({ path: 'x.pdf', source_type: 'html', content: '<html></html>' }, makeCtx());
    expect(res.isError).toBe(true);
    expect(printToPDF).not.toHaveBeenCalled();
  });

  it('loads the HTML verbatim as a data: URL', async () => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('all_files_auto');
    await setTmpWorkspace();
    const hp = lt.createLocalTools({ userId: 'u1' }).find((t) => t.name === 'create_pdf')!;
    const html = '<!DOCTYPE html><html><body><table><tr><td>X</td></tr></table></body></html>';
    await hp.execute({ path: 'table.pdf', source_type: 'html', content: html }, makeCtx());
    const url = loadURL.mock.calls[0][0];
    const b64 = url.split('base64,')[1];
    const decoded = Buffer.from(b64, 'base64').toString('utf8');
    expect(decoded).toBe(html);
  });

  it('rejects output paths outside the writable scope before rendering', async () => {
    const { lt, perm } = await loadModules();
    perm.setLocalExecMode('workspace_approval');
    await setTmpWorkspace();
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-htmlpdf-outside-'));
    const outside = path.join(outsideDir, 'outside.pdf');
    try {
      const hp = lt.createLocalTools({ userId: 'u1', cid: 'c1' }).find((t) => t.name === 'create_pdf')!;
      const res = await hp.execute({ path: outside, source_type: 'html', content: '<html></html>' }, makeCtx());
      expect(res.isError).toBe(true);
      expect(res.content).toContain('E_PATH_OUT_OF_SCOPE');
      expect(printToPDF).not.toHaveBeenCalled();
      expect(fs.existsSync(outside)).toBe(false);
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });
});

describe('bashCommandIsProvablyReadOnly (concurrency admission)', () => {
  const load = async () => (await import('../../../src/main/model/core-agent/local-tools')).bashCommandIsProvablyReadOnly;

  it('admits commands whose every segment reads only', async () => {
    const ro = await load();
    for (const command of [
      'cat README.md',
      'head -c 4096 data.bin',
      'grep -rn "TODO" src | head -20',
      'ls -la && pwd',
      'find . -name "*.ts" -type f',
      'test -f package.json && cat package.json',
      'wc -l < notes.txt',
      'FOO=1 grep foo a.txt',
      // Commands with no filesystem operand (2026-09-18 extension).
      'sleep 1',
      'sleep 0.2 && date +%s',
      'uname -a',
      'whoami',
      'hostname',
      'id -u',
      'which node',
    ]) {
      expect(ro(command, 'darwin'), command).toBe(true);
    }
    expect(ro('start-sleep -Seconds 1', 'win32')).toBe(true);
    expect(ro('get-content a.txt > $null', 'win32')).toBe(true);
  });

  it('admits a null redirection only when the POSIX target is a real character device', async () => {
    const ro = await load();
    const mutableFs = (await import('node:fs')).default;
    const { syncBuiltinESMExports } = await import('node:module');
    const stat = vi.spyOn(mutableFs, 'lstatSync');
    syncBuiltinESMExports();
    try {
      stat.mockReturnValue({ isCharacterDevice: () => true } as fs.Stats);
      expect(ro('rg --files src 2>/dev/null', 'darwin')).toBe(true);
      expect(stat).toHaveBeenCalledWith('/dev/null');
      stat.mockReturnValue({ isCharacterDevice: () => false } as fs.Stats);
      expect(ro('rg --files src 2>/dev/null', 'darwin')).toBe(false);
      stat.mockImplementation(() => { throw Object.assign(new Error('Missing device'), { code: 'ENOENT' }); });
      expect(ro('rg --files src 2>/dev/null', 'darwin')).toBe(false);
    } finally { stat.mockRestore(); syncBuiltinESMExports(); }
  });

  it('rejects look-alikes that write, run an interpreter, move, or hide a command', async () => {
    const ro = await load();
    for (const command of [
      '',
      '   ',
      'echo hi > out.txt',
      'cat a.log >> all.log',
      'printf x > f',
      "sed -i 's/a/b/' f.txt",
      'ls | tee listing.txt',
      'npm test',
      'node -e "1"',
      'python3 script.py',
      'cd src && ls',
      'cat a.txt; rm a.txt',
      'ls $(pwd)',
      'cat `ls`',
      'cat <(ls)',
      'find . -name "*.tmp" -delete',
      'find . -name "*.tmp" -exec rm {} \\;',
      'rg --pre cat needle .',
      'cat a.txt > /dev/null/notreally',
      // The extension does not loosen the structural rules.
      'sleep 1 > marker',
      'which node | tee which.txt',
      'date +%s && npm test',
      'sleep $(cat delay)',
      'date --set=2030-01-01',
      'date 091912002026',
      'hostname changed-host',
      'hostname -F names.txt',
      'file -C -m magic',
    ]) {
      expect(ro(command, 'darwin'), command).toBe(false);
    }
    // A Windows null sink is the only accepted output redirection there too.
    expect(ro('get-content a.txt > out.txt', 'win32')).toBe(false);
    expect(ro('cat a.txt > $null', 'darwin')).toBe(false);
  });
});
