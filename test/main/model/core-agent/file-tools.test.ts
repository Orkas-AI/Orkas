import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import AdmZip from 'adm-zip';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { makeMinimalPdf } from '../../../fixtures/make-minimal-pdf';
import { makeMinimalDocx } from '../../../fixtures/make-minimal-docx';
import { makeMinimalXlsx, makeMinimalPptx } from '../../../fixtures/make-minimal-office';

const nodeRequire = createRequire(import.meta.url);

vi.mock('../../../../src/main/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

const UID = 'u-ftools-001';
const CID = 'conv-x';
const PROJECT_ID = 'projfiletools';
const PROJECT_CID = 'conv-project-x';

let tmpDir: string;
let prevWs: string | undefined;
let prevHome: string | undefined;
let prevUserProfile: string | undefined;
let prevGuard: string | undefined;

function faultStatForPath(targetPath: string, code: 'EACCES' | 'EPERM'): {
  statAttempts: string[];
  parentReaddirAttempts: string[];
  restore(): void;
} {
  const mutableFs = nodeRequire('node:fs') as Record<string, any>;
  const originalStatSync = mutableFs.statSync;
  const originalReaddirSync = mutableFs.readdirSync;
  const target = path.resolve(targetPath);
  const parent = path.dirname(target);
  const statAttempts: string[] = [];
  const parentReaddirAttempts: string[] = [];
  const resolveArg = (value: unknown): string => {
    if (typeof value === 'string') return path.resolve(value);
    if (Buffer.isBuffer(value)) return path.resolve(value.toString());
    return '';
  };

  mutableFs.statSync = function injectedStatFailure(this: unknown, ...args: any[]) {
    const requested = resolveArg(args[0]);
    if (requested === target) {
      statAttempts.push(requested);
      throw Object.assign(new Error(`${code}: permission denied, stat '${target}'`), {
        code,
        errno: code === 'EACCES' ? -13 : -1,
        path: target,
        syscall: 'stat',
      });
    }
    return Reflect.apply(originalStatSync, this, args);
  };
  mutableFs.readdirSync = function recordParentRead(this: unknown, ...args: any[]) {
    const requested = resolveArg(args[0]);
    if (requested === parent) parentReaddirAttempts.push(requested);
    return Reflect.apply(originalReaddirSync, this, args);
  };
  syncBuiltinESMExports();

  return {
    statAttempts,
    parentReaddirAttempts,
    restore() {
      mutableFs.statSync = originalStatSync;
      mutableFs.readdirSync = originalReaddirSync;
      syncBuiltinESMExports();
    },
  };
}

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-filetools-'));
  prevWs = process.env.ORKAS_WORKSPACE_ROOT;
  prevHome = process.env.HOME;
  prevUserProfile = process.env.USERPROFILE;
  prevGuard = process.env.ORKAS_TCC_GUARD_FORCE;
  process.env.ORKAS_WORKSPACE_ROOT = tmpDir;
  process.env.HOME = path.join(tmpDir, 'home');
  if (process.platform === 'win32') process.env.USERPROFILE = process.env.HOME;
  expect(os.homedir()).toBe(process.env.HOME);
  delete process.env.ORKAS_TCC_GUARD_FORCE;
  vi.resetModules();
  const users = await import('../../../../src/main/features/users');
  users.activateUser(UID);
});

afterEach(async () => {
  vi.doUnmock('../../../../src/main/features/file_indexer');
  vi.restoreAllMocks();
  process.env.ORKAS_WORKSPACE_ROOT = prevWs;
  if (prevHome === undefined) delete process.env.HOME;
  else process.env.HOME = prevHome;
  if (prevUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = prevUserProfile;
  if (prevGuard === undefined) delete process.env.ORKAS_TCC_GUARD_FORCE;
  else process.env.ORKAS_TCC_GUARD_FORCE = prevGuard;
  await fs.promises.rm(tmpDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
});

function attachmentDir(): string {
  return path.join(tmpDir, UID, 'cloud', 'chat_attachments', CID);
}

function searchResults(content: string): {
  roots: string[];
  files: Array<{ root: number; path: string; read_path: string; name: string; size: number; mtime: string; source: string; total_chars?: number }>;
} {
  return JSON.parse(content.slice(content.indexOf('{')));
}

async function buildTools(options: {
  rawTextMaxBytes?: number;
} = {}) {
  const mod = await import('../../../../src/main/model/core-agent/file-tools');
  const ws = await import('../../../../src/main/features/user_workspace');
  const wsDir = path.join(tmpDir, 'ws');
  fs.mkdirSync(wsDir, { recursive: true });
  const r = ws.setWorkspacePath(UID, wsDir);
  if (!r.ok) throw new Error(`setWorkspacePath failed: ${r.error}`);
  const tools = mod.createFileTools({ userId: UID, cid: CID, ...options });
  fs.mkdirSync(attachmentDir(), { recursive: true });
  return { tools, wsDir, attDir: attachmentDir() };
}

async function buildProjectTools() {
  const mod = await import('../../../../src/main/model/core-agent/file-tools');
  const ws = await import('../../../../src/main/features/user_workspace');
  const paths = await import('../../../../src/main/paths');
  const wsDir = path.join(tmpDir, 'project-ws');
  fs.mkdirSync(wsDir, { recursive: true });
  const r = ws.setWorkspacePath(UID, wsDir);
  if (!r.ok) throw new Error(`setWorkspacePath failed: ${r.error}`);

  fs.mkdirSync(path.dirname(paths.projectMetaFile(UID, PROJECT_ID)), { recursive: true });
  fs.writeFileSync(paths.projectMetaFile(UID, PROJECT_ID), JSON.stringify({
    project_id: PROJECT_ID,
    name: 'Project File Tools',
  }), 'utf8');
  fs.mkdirSync(path.dirname(paths.projectChatIndexFile(UID, PROJECT_ID)), { recursive: true });
  fs.writeFileSync(paths.projectChatIndexFile(UID, PROJECT_ID), JSON.stringify([{
    conversation_id: PROJECT_CID,
    project_id: PROJECT_ID,
    title: 'Project conversation',
    created_at: '2026-07-09T00:00:00.000Z',
    updated_at: '2026-07-09T00:00:00.000Z',
  }]), 'utf8');

  const attDir = paths.projectChatAttachmentDir(UID, PROJECT_ID, PROJECT_CID);
  fs.mkdirSync(attDir, { recursive: true });
  const tools = mod.createFileTools({ userId: UID, cid: PROJECT_CID, projectId: PROJECT_ID });
  return { tools, wsDir, attDir };
}

function getTool(tools: any[], name: string) {
  const t = tools.find((x) => x.name === name);
  if (t) return t;
  // Keep the older behavior assertions below focused on the shared item
  // executor while the explicit surface tests verify that these aliases are
  // no longer registered for the model.
  const readFiles = tools.find((x) => x.name === 'read_files');
  if (name === 'read_file' && readFiles) {
    return {
      inputSchema: (readFiles.inputSchema as any).properties.paths.items,
      execute: (input: Record<string, unknown>, ctx: unknown) => (
        readFiles.execute({ paths: [input] }, ctx)
      ),
    };
  }
  if (name === 'stat_file' && readFiles) {
    return {
      execute: (input: Record<string, unknown>, ctx: unknown) => (
        readFiles.execute({ paths: [input], metadata_only: true }, ctx)
      ),
    };
  }
  throw new Error(`tool ${name} not found`);
}

describe('file-tools › Skill reference validation', () => {
  it.each([false, true])('distinguishes malformed and unavailable refs without changing valid reads (raw=%s)', async (rawText) => {
    const root = path.join(tmpDir, 'ref-fixture');
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, 'SKILL.md'), 'protocol sentinel');
    fs.writeFileSync(path.join(root, 'part},{.txt'), 'child sentinel');
    const { bindRuntimeSkillTarget } = await import('../../../../src/main/model/core-agent/skill-registry');
    const bindings = new Map();
    const ref = bindRuntimeSkillTarget({ id: 'ref-fixture', name: 'system:skill-creator.v1_2+test@host', root, entry: path.join(root, 'SKILL.md'), source: 'system' }, bindings);
    expect(ref).toBe('system:skill-creator.v1_2+test@host');
    const { createFileTools } = await import('../../../../src/main/model/core-agent/file-tools');
    const tool = createFileTools({ userId: UID, skillRuntimeBindings: bindings }).find(t => t.name === 'read_files')!;
    const ctx = { workingDir: tmpDir, state: {} } as any;
    for (const requested of [`@skill/${ref}`, `@skill/${ref}/part},{.txt`]) {
      const result = await tool.execute({ paths: [{ path: requested }], raw_text: rawText }, ctx);
      expect(result.isError).toBeFalsy();
      expect(result.content).toContain('sentinel');
    }
    for (const suffix of ['},{', ' extra', '%7D', '\"', '<ref>', '']) {
      const requested = suffix ? `@skill/${ref}${suffix}` : '@skill/';
      const input = { paths: [{ path: requested }], raw_text: rawText };
      const result = await tool.execute(input, ctx);
      expect(result.isError).toBe(true);
      expect(result.content).toContain('E_SKILL_REF_INVALID');
      expect(result.content).not.toContain('sentinel');
      expect(result.observations?.fileFailure).toEqual({ code: 'E_SKILL_REF_INVALID', reason: 'skill_ref_format', stage: 'input', skill_ref_valid: false, item_index: 0 });
      expect(input.paths[0].path).toBe(requested);
    }
    const missing = await tool.execute({ paths: [{ path: '@skill/missing' }], raw_text: rawText }, ctx);
    expect(missing.content).toContain('E_SKILL_NOT_AVAILABLE');
    expect(missing.observations?.fileFailure).toMatchObject({ skill_ref_valid: true, skill_binding_found: false });
    // Partial success still preserves the failed item's classification and index.
    const mixed = await tool.execute({ paths: [{ path: `@skill/${ref}` }, { path: '@skill/skill-creator},{' }], raw_text: rawText }, ctx);
    expect(mixed.isError).toBeFalsy();
    expect(mixed.content).toContain('protocol sentinel');
    expect(mixed.observations?.fileFailure).toMatchObject({ code: 'E_SKILL_REF_INVALID', item_index: 1 });
  });

  it('rejects malformed references consistently at directory, search and source-loading boundaries', async () => {
    const { createFileTools, createProgramSourceLoader } = await import('../../../../src/main/model/core-agent/file-tools');
    const opts = { userId: UID, skillRuntimeBindings: new Map() };
    const tools = createFileTools(opts);
    const ctx = { workingDir: tmpDir, state: {} } as any;
    for (const name of ['list_files', 'search_files', 'grep_files']) {
      const result = await tools.find(t => t.name === name)!.execute({ path: '@skill/skill-creator},{', root: '@skill/skill-creator},{', query: 'sample', pattern: 'sample' }, ctx);
      expect(result.content).toContain('E_SKILL_REF_INVALID');
      expect(result.isError).toBe(true);
      expect(result.observations?.fileFailure).toMatchObject({ skill_ref_valid: false });
    }
    const source = await createProgramSourceLoader(opts)('@skill/skill-creator},{', ctx, 100);
    expect(source).toMatchObject({ status: 'denied', code: 'E_PROGRAM_SOURCE_PATH', reason: expect.stringContaining('E_SKILL_REF_INVALID') });
  });
});

describe('file-tools › program artifact addresses', () => {
  it('reads the actual generated files from returned artifact paths across workspace directories', async () => {
    const { tools, wsDir } = await buildTools();
    const work = path.join(wsDir, 'current-task');
    fs.mkdirSync(work);
    const a = path.join(wsDir, 'source-a', 'report.txt');
    const b = path.join(wsDir, 'source b', 'report.txt');
    for (const file of [a, b]) fs.mkdirSync(path.dirname(file));
    const existing = path.join(work, 'report.txt');
    fs.writeFileSync(existing, 'Existing current-task report');
    const { createLocalTools } = await import('../../../../src/main/model/core-agent/local-tools');
    const { createRunProgramTool } = await import('../../../../src/core-agent/src/tools/run-program');
    const local = createLocalTools({ userId: UID, cid: CID });
    const available = new Map([...tools, ...local].filter(t => ['read_files', 'write_file'].includes(t.name)).map(t => [t.name, t]));
    const program = createRunProgramTool({
      listToolNames: () => [...available.keys()],
      invokeTool: async (name, input, ctx) => ({
        status: 'completed',
        result: await available.get(name)!.execute(input, ctx),
      }),
    });
    // Use the actual Host write/read tools and VM result protocol. The
    // program must consume the returned artifact identities, not its input
    // paths, to verify that it really reads back the files it just created.
    const result = await program.execute({ code: [
      `const a=await tools.write_file({path:${JSON.stringify(a)},content:"First generated report"});`,
      `const b=await tools.write_file({path:${JSON.stringify(b)},content:"Second generated report"});`,
      'const paths=[a.artifacts[0].path,b.artifacts[0].path];',
      'const r=await tools.read_files({paths:paths.map(path=>({path})),raw_text:true});',
      'json({paths,contents:JSON.parse(r.content).files.map(f=>f.content)});',
    ].join('\n') }, { workingDir: work, state: {} });
    expect(result.isError, result.content).toBeFalsy();
    expect(fs.readFileSync(a, 'utf8')).toBe('First generated report');
    expect(fs.readFileSync(b, 'utf8')).toBe('Second generated report');
    expect(fs.readFileSync(existing, 'utf8')).toBe('Existing current-task report');
    const emitted = JSON.parse(result.content.split('\n\n').at(-1)!);
    expect(emitted.paths).toEqual(['../source-a/report.txt', '../source b/report.txt']);
    expect(emitted.contents).toEqual(['First generated report', 'Second generated report']);
    const receipt = JSON.parse(result.content.split('\n').find(line => line.startsWith('Execution receipt: '))!.slice('Execution receipt: '.length));
    expect(receipt.changed_files.items.map((file: { path: string }) => file.path)).toEqual(emitted.paths);
    expect(receipt.failed_calls).toBe(0);
    // Both original file observations remain available without rewriting or
    // granting access based on the presentation of their relative paths.
    expect(result.observations?.fileChanges?.map(change => change.sourcePath)).toEqual([a, b]);
  }, 60_000); // Includes cold loading of the host tools and the QuickJS runtime.
});

describe('file-tools › run_program source loader', () => {
  it('loads exact UTF-8 source through the ordinary workspace scope', async () => {
    const perm = await import('../../../../src/main/features/permissions');
    perm.setLocalExecMode('workspace_approval');
    const { wsDir } = await buildTools();
    const sourcePath = path.join(wsDir, 'consolidate-corrections.js');
    const source = "const rows = [1, 2, 3]; json({ count: rows.length });\n";
    fs.writeFileSync(sourcePath, source, 'utf8');
    const mod = await import('../../../../src/main/model/core-agent/file-tools');
    const loader = mod.createProgramSourceLoader({ userId: UID, cid: CID });

    await expect(loader('consolidate-corrections.js', {
      workingDir: wsDir,
      state: {},
    }, 64_000)).resolves.toEqual({
      status: 'completed',
      source,
      resolvedPath: sourcePath,
    });
  });

  it('rejects out-of-scope and symlink-escaped program sources', async () => {
    const perm = await import('../../../../src/main/features/permissions');
    perm.setLocalExecMode('workspace_approval');
    const { wsDir } = await buildTools();
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-program-source-outside-'));
    const outside = path.join(outsideDir, 'secret.js');
    fs.writeFileSync(outside, "text('secret');\n", 'utf8');
    const link = path.join(wsDir, 'escape.js');
    let symlinkCreated = true;
    try { fs.symlinkSync(outside, link); }
    catch { symlinkCreated = false; }
    const mod = await import('../../../../src/main/model/core-agent/file-tools');
    const loader = mod.createProgramSourceLoader({ userId: UID, cid: CID });
    try {
      const outsideResult = await loader(outside, { workingDir: wsDir, state: {} }, 64_000);
      expect(outsideResult).toMatchObject({ status: 'denied', code: 'E_PROGRAM_SOURCE_DENIED' });
      if (symlinkCreated) {
        const escaped = await loader(link, { workingDir: wsDir, state: {} }, 64_000);
        expect(escaped).toMatchObject({ status: 'denied', code: 'E_PROGRAM_SOURCE_DENIED' });
      }
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it('rejects non-UTF-8 and oversized saved sources before execution', async () => {
    const { wsDir } = await buildTools();
    const invalid = path.join(wsDir, 'invalid.js');
    const oversized = path.join(wsDir, 'oversized.js');
    fs.writeFileSync(invalid, Buffer.from([0xff, 0xfe, 0xfd]));
    fs.writeFileSync(oversized, 'x'.repeat(33), 'utf8');
    const mod = await import('../../../../src/main/model/core-agent/file-tools');
    const loader = mod.createProgramSourceLoader({ userId: UID, cid: CID });

    await expect(loader(invalid, { workingDir: wsDir, state: {} }, 64_000))
      .resolves.toMatchObject({ status: 'denied', code: 'E_PROGRAM_SOURCE_ENCODING' });
    await expect(loader(oversized, { workingDir: wsDir, state: {} }, 32))
      .resolves.toMatchObject({ status: 'denied', code: 'E_PROGRAM_SOURCE_LIMIT' });
  });
});

describe('file-tools › working-directory-relative paths', () => {
  it('identifies the missing paths array and recovers a guessed directory without changing scope', async () => {
    const { tools, wsDir } = await buildTools();
    const ctx = { workingDir: wsDir, state: {} };
    const read = getTool(tools, 'read_files');
    const rejected = await read.execute({ path: 'private.csv' }, ctx);
    expect(rejected.isError).toBe(true);
    expect(JSON.parse(rejected.content)).toMatchObject({ code: 'E_BAD_INPUT', issues: [{ field: 'paths' }] });
    expect(rejected.content).not.toContain('private.csv');
    const root = path.join(wsDir, 'guessed');
    const file = 'permit.csv';
    fs.writeFileSync(path.join(wsDir, file), 'correct-location');
    const miss = await read.execute({ paths: [{ path: path.join(root, file) }], raw_text: true }, ctx);
    expect(miss.isError).toBe(true);
    expect(miss.content).toMatch(/inferred.*relative.*working directory/i);
    const searchFiles = getTool(tools, 'search_files');
    expect((searchFiles.inputSchema as any).properties.root.description).toMatch(/omit.*never guess/i);
    const search = await searchFiles.execute({ root, query: file }, ctx);
    expect(search.isError).toBe(true);
    expect(search.content).toMatch(/inferred.*omit.*root/i);
    expect(search.content).not.toContain('correct-location');
    const recovered = await searchFiles.execute({ query: file }, ctx);
    expect(recovered.isError).toBeFalsy();
    expect(recovered.content).toContain(file);
    const result = await read.execute({ paths: [{ path: file }] }, ctx);
    expect(result.content).toContain('correct-location');
  });

  it.each([false, true])('scopes missing-file lookup to required inputs alongside an uncreated output (absolute=%s)', async absolute => {
    const { tools, wsDir } = await buildTools();
    const reader = getTool(tools, 'read_files');
    const output = path.join(wsDir, 'totals.csv');
    fs.writeFileSync(path.join(wsDir, 'entries.csv'), 'count\n4\n');
    const result = await reader.execute({ raw_text: true, paths: [{ path: 'entries.csv' }, { path: absolute ? output : 'totals.csv' }] },
      { workingDir: wsDir, state: {} });
    const [input, missing] = JSON.parse(result.content).files;
    expect(input.content).toContain('count\n4');
    expect(missing.error).toContain('E_NOT_FOUND');
    expect(fs.existsSync(output)).toBe(false);
    expect(reader.description).toMatch(/existing files/i);
    expect(missing.error).toMatch(/only for required inputs[\s\S]*search_files/i);
  });

  it.each([false, true])('keeps a successful read and guides recovery of only the missing relative file (raw_text=%s)', async rawText => {
    const { tools, wsDir, attDir } = await buildTools();
    const workingDir = path.join(wsDir, 'conversation');
    fs.mkdirSync(workingDir);
    fs.writeFileSync(path.join(workingDir, 'periods.csv'), 'current periods');
    fs.writeFileSync(path.join(wsDir, 'periods.csv'), 'other periods');
    fs.writeFileSync(path.join(wsDir, 'policy.md'), 'workspace rules');
    const ctx = { workingDir, state: {} };
    const read = (...names: string[]) => getTool(tools, 'read_files').execute({
      paths: names.map(path => ({ path })), raw_text: rawText,
    }, ctx);
    const partial = await read('periods.csv', 'policy.md');
    expect(partial.isError).toBeFalsy();
    expect(partial.content).toContain('current periods');
    expect(partial.content).not.toMatch(/other periods|workspace rules/);
    expect(partial.observations?.fileReadBatch?.failures).toEqual([{ index: 1, code: 'E_NOT_FOUND' }]);
    const failure = rawText ? JSON.parse(partial.content).files[1].error : partial.content;
    expect(failure).toMatch(/search_files.*only this missing file/i);
    expect(failure).toMatch(/read_path.*unambiguous/i);
    expect(failure).not.toContain('If the user supplied this exact path');

    const findPolicy = async () => searchResults((await getTool(tools, 'search_files')
      .execute({ query: 'policy.md' }, ctx)).content).files;
    const found = await findPolicy();
    expect(found).toHaveLength(1);
    expect((await read(found[0].read_path)).content).toContain('workspace rules');

    fs.writeFileSync(path.join(attDir, 'policy.md'), 'attachment rules');
    expect(new Set((await findPolicy()).map(file => file.read_path)).size).toBe(2);
    const ambiguous = await read('policy.md');
    expect(ambiguous.isError).toBe(true);
    expect(ambiguous.content).toMatch(/ask.*ambiguous/i);
    expect(ambiguous.content).not.toMatch(/workspace rules|attachment rules/);
  });

  it.each(['conversation', 'workspace'])('keeps supporting material with the target in the %s directory', async (location) => {
    const { tools, wsDir } = await buildTools();
    const workingDir = path.join(wsDir, 'conversation');
    fs.mkdirSync(workingDir);
    const ctx = { workingDir, state: {} };
    const targetDir = location === 'conversation' ? workingDir : wsDir;
    const otherDir = targetDir === workingDir ? wsDir : workingDir;
    fs.writeFileSync(path.join(targetDir, 'records.tsv'), 'source record');
    fs.writeFileSync(path.join(targetDir, 'format.txt'), 'use five columns');
    fs.writeFileSync(path.join(otherDir, 'format.txt'), 'different format');
    fs.writeFileSync(path.join(targetDir, 'unrelated.txt'), 'unrelated content');

    const read = getTool(tools, 'read_files');
    const direct = await read.execute({ paths: [{ path: 'records.tsv' }] }, ctx);
    let target = 'records.tsv';
    if (location === 'workspace') {
      expect(direct.content).toContain('E_NOT_FOUND');
      const search = await getTool(tools, 'search_files').execute({ root: wsDir, query: target }, ctx);
      const { files } = searchResults(search.content);
      expect(files).toHaveLength(1);
      target = files[0].read_path;
    } else {
      expect(direct.content).toContain('source record');
    }
    const dir = path.dirname(target);
    const listing = await getTool(tools, 'list_files').execute({ path: dir }, ctx);
    expect(listing.content).toContain('format.txt');
    expect(listing.content).not.toMatch(/use five columns|different format|unrelated content/);
    const result = await read.execute({ paths: [{ path: target }, { path: path.join(dir, 'format.txt') }] }, ctx);
    expect(result.content).toContain('source record');
    expect(result.content).toContain('use five columns');
    expect(result.content).not.toMatch(/different format|unrelated content/);
  });

  it('advertises and resolves relative locations consistently across workspace readers', async () => {
    const { tools, wsDir } = await buildTools();
    const recordsDir = path.join(wsDir, 'inputs', 'records');
    const notePath = path.join(recordsDir, 'note.txt');
    const scanPath = path.join(wsDir, 'inputs', 'scan.png');
    fs.mkdirSync(recordsDir, { recursive: true });
    fs.writeFileSync(notePath, 'relative-path-marker\n', 'utf8');
    const { Jimp } = await import('jimp' as any);
    const image: any = new Jimp({ width: 12, height: 12, color: 0xFFFFFFFF });
    fs.writeFileSync(scanPath, await image.getBuffer('image/png'));

    const readFiles = getTool(tools, 'read_files');
    const listFiles = getTool(tools, 'list_files');
    const searchFiles = getTool(tools, 'search_files');
    const grepFiles = getTool(tools, 'grep_files');
    const pathDescriptions = [
      (readFiles.inputSchema as any).properties.paths.items.properties.path.description,
      (listFiles.inputSchema as any).properties.path.description,
      (searchFiles.inputSchema as any).properties.root.description,
      (grepFiles.inputSchema as any).properties.root.description,
    ];
    for (const description of pathDescriptions) {
      expect(description.toLowerCase()).toContain('relative to the working directory');
      expect(description.toLowerCase()).toContain('visible absolute');
    }

    const ctx = { workingDir: wsDir, signal: undefined } as any;
    const read = await readFiles.execute({
      paths: [{ path: 'inputs/records/note.txt' }],
    }, ctx);
    const list = await listFiles.execute({ path: 'inputs' }, ctx);
    const search = await searchFiles.execute({ root: 'inputs', query: 'note.txt' }, ctx);
    const grep = await grepFiles.execute({ root: 'inputs', pattern: 'relative-path-marker' }, ctx);
    const preview = await readFiles.execute({ paths: [{ path: 'inputs/scan.png' }] }, ctx);

    expect(read.isError).toBeFalsy();
    expect(read.content).toContain('relative-path-marker');
    expect(list.isError).toBeFalsy();
    expect(list.content).toContain('d records');
    expect(search.isError).toBeFalsy();
    expect(search.content).toContain('note.txt');
    expect(grep.isError).toBeFalsy();
    expect(grep.content).toContain('relative-path-marker');
    expect(preview.isError).toBeFalsy();
    expect(preview.images).toHaveLength(1);
  });
});

describe('file-tools › list_files', () => {
  it('lets a caller follow a parent listing to the right copy without guessing the working directory', async () => {
    const { tools, wsDir } = await buildTools();
    const cwd = path.join(wsDir, 'conversation');
    const nested = path.join(cwd, 'inputs');
    fs.mkdirSync(nested, { recursive: true });
    const name = 'same name.txt';
    for (const [dir, text] of [[wsDir, 'parent'], [cwd, 'current'], [nested, 'nested']])
      fs.writeFileSync(path.join(dir, name), text);
    const ctx = { workingDir: cwd, state: {} } as any;
    const list = getTool(tools, 'list_files');
    const address = (result: string, label: string) => {
      const row = result.split('\n').find(line => line.startsWith(label + '\tread_path='));
      expect(row, label).toBeDefined();
      return JSON.parse(row!.split('\tread_path=')[1]);
    };
    const parent = await list.execute({ path: '..' }, ctx);
    const here = address(parent.content, 'd conversation');
    expect(here).toBe('.');
    const direct = await list.execute({ path: here }, ctx);
    expect(direct.content.split('\n')).toContain('f ' + name);
    const child = await list.execute({ path: 'inputs' }, ctx);
    const outside = address(parent.content, 'f ' + name);
    const inside = address(child.content, 'f ' + name);
    expect(outside).toBe(path.join(wsDir, name));
    expect(inside).toBe(path.join('inputs', name));
    for (const [file, text] of [[outside, 'parent'], [inside, 'nested']]) {
      const read = await getTool(tools, 'read_files').execute({ paths: [{ path: file }] }, ctx);
      expect(read.content).toContain(text);
      expect(read.content).not.toContain('current');
    }
  });

  it.skipIf(process.platform === 'win32')('escapes a name that could forge a second listing row', async () => {
    const { tools, wsDir } = await buildTools();
    const name = 'note\t"x"\nf false.txt';
    fs.writeFileSync(path.join(wsDir, name), 'original');
    const ctx = { workingDir: wsDir, state: {} } as any;
    const listed = await getTool(tools, 'list_files').execute({ path: '.' }, ctx);
    expect(listed.content.split('\n')).toHaveLength(1);
    expect(JSON.parse(listed.content.split('\tread_path=')[1])).toBe(name);
  });

  it('limits empty listings and searches to their requested scope when the workspace has matches elsewhere', async () => {
    const { tools, wsDir } = await buildTools();
    const empty = path.join(wsDir, 'new-draft-directory');
    fs.mkdirSync(empty);
    fs.writeFileSync(path.join(wsDir, 'report.py'), 'scope-marker');
    const ctx = { workingDir: empty, state: {} } as any;
    const list = getTool(tools, 'list_files');
    const search = getTool(tools, 'search_files');
    const grep = getTool(tools, 'grep_files');

    const checks = [
      [await list.execute({ path: '.' }, ctx), 'No direct children in the requested directory.'],
      [await search.execute({ root: '.' }, ctx), 'No files found in the searched scope.\ncomplete=true'],
      [await search.execute({ root: '.', query: '*.py' }, ctx), 'No matches for "*.py" in the searched scope.\ncomplete=true'],
      [await grep.execute({ root: '.', pattern: 'scope-marker', include_glob: ['*.py'] }, ctx), 'No files matched glob filters in the searched scope.'],
      [await grep.execute({ root: '.', pattern: 'scope-marker' }, ctx), 'in the searched scope.'],
    ] as const;
    for (const [result, message] of checks) {
      expect.soft(result.isError).toBeFalsy();
      expect.soft(result.content).toContain(message);
      expect.soft(result.content).not.toContain(empty);
    }
    expect(checks[3][0].content).toContain('complete=true');
    expect(checks[4][0].content).toContain('complete=true');
    expect((await list.execute({ path: '..' }, ctx)).content).toContain('f report.py');
    expect((await search.execute({ root: '..', query: '*.py' }, ctx)).content).toContain('report.py');
    expect((await grep.execute({ root: '..', pattern: 'scope-marker' }, ctx)).content).toContain('report.py');
  });

  it('advertises the existing nonempty path requirement while dot lists the current directory', async () => {
    const { tools, wsDir } = await buildTools();
    fs.writeFileSync(path.join(wsDir, 'accounts.csv'), 'customer,value\nAster,1500\n');
    fs.mkdirSync(path.join(wsDir, 'nested'));
    fs.writeFileSync(path.join(wsDir, 'nested', 'child.csv'), 'fixture');
    const tool = getTool(tools, 'list_files');
    const ctx = { workingDir: wsDir, state: {} } as any;
    const invalid = await tool.execute({ path: '' }, ctx);
    expect(invalid.isError).toBe(true);
    expect(invalid.content).toContain('E_BAD_INPUT');
    const listed = await tool.execute({ path: '.' }, ctx);
    expect(listed.isError).toBeFalsy();
    expect(listed.content).toContain('f accounts.csv');
    expect(listed.content).toContain('d nested');
    expect(listed.content).not.toContain('child.csv');
    const { toToolDefinition } = await import('../../../../src/core-agent/src/tools');
    const schema = toToolDefinition(tool).inputSchema as any;
    expect(schema.required).toContain('path');
    expect(schema.properties.path).toMatchObject({ type: 'string', minLength: 1 });
    expect(schema.properties.path.description).toContain('use "." for that directory');
  });

  it('treats a lazy, not-yet-created conversation cwd as an empty directory', async () => {
    const { tools, wsDir } = await buildTools();
    const lazyCwd = path.join(wsDir, 'new-conversation');
    const result = await getTool(tools, 'list_files').execute(
      { path: lazyCwd },
      { workingDir: lazyCwd, signal: undefined } as any,
    );

    expect(result.isError).toBeFalsy();
    expect(result.content).toBe('(empty directory)');
    expect(fs.existsSync(lazyCwd)).toBe(false);
  });

  it('identifies a missing directory and lets the caller list its parent', async () => {
    const { tools, wsDir } = await buildTools();
    const tool = getTool(tools, 'list_files');
    const ctx = { workingDir: wsDir, signal: undefined } as any;
    fs.mkdirSync(path.join(wsDir, 'existing-child'));

    const result = await tool.execute({ path: 'missing-child' }, ctx);
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/^E_NOT_FOUND:.*missing-child/);
    expect(fs.existsSync(path.join(wsDir, 'missing-child'))).toBe(false);

    const parent = await tool.execute({ path: '.' }, ctx);
    expect(parent.isError).toBeFalsy();
    expect(parent.content).toContain('d existing-child');
  });

  it('identifies a regular file passed as a directory', async () => {
    const { tools, wsDir } = await buildTools();
    fs.writeFileSync(path.join(wsDir, 'report.txt'), 'report contents');

    const result = await getTool(tools, 'list_files').execute(
      { path: 'report.txt' }, { workingDir: wsDir, signal: undefined } as any,
    );

    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/^E_NOT_DIRECTORY:.*report\.txt/);
    expect(result.content).not.toContain('report contents');
  });

  it('retains the general listing failure for an unexpected filesystem error', async () => {
    const { tools, wsDir } = await buildTools();
    const readdir = vi.spyOn(fs.promises, 'readdir').mockRejectedValueOnce(
      Object.assign(new Error('I/O error'), { code: 'EIO' }),
    );

    const result = await getTool(tools, 'list_files').execute(
      { path: '.' }, { workingDir: wsDir, signal: undefined } as any,
    );

    expect(readdir).toHaveBeenCalledWith(wsDir, { withFileTypes: true });
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/^E_LIST_FAILED:.*I\/O error/);
  });
});

async function run(tool: any, input: Record<string, any>) {
  const ctx = { workingDir: '.', signal: undefined } as any;
  return await tool.execute(input, ctx);
}

describe('file-tools › read_file (text)', () => {
  it('advertises one tagged range object instead of mutually exclusive flat fields', async () => {
    const { tools } = await buildTools();
    const schema = getTool(tools, 'read_file').inputSchema as any;
    expect(schema.properties).not.toHaveProperty('charStart');
    expect(schema.properties).not.toHaveProperty('charEnd');
    expect(schema.properties).not.toHaveProperty('lineStart');
    expect(schema.properties).not.toHaveProperty('lineEnd');
    expect(schema.properties.range).toMatchObject({
      type: 'object',
      additionalProperties: false,
      required: ['unit', 'start', 'end'],
      properties: {
        unit: { type: 'string', enum: ['line', 'char'] },
        start: { type: 'integer' },
        end: { type: 'integer' },
      },
    });
  });

  it('reads whole file when no range given and reports total_chars + covered + lines', async () => {
    const { tools, wsDir } = await buildTools();
    const body = 'A\nB\nC\nD\nE';
    const p = path.join(wsDir, 'note.md');
    fs.writeFileSync(p, body);
    const r = await run(getTool(tools, 'read_file'), { path: p });
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain(`total_chars="${body.length}"`);
    expect(r.content).toContain(`covered="0-${body.length}"`);
    expect(r.content).toContain('lines="1-5"');
    expect(r.content).toMatch(/revision="file_rev_[A-Za-z0-9_-]{16}"/);
    // Lines are shown with absolute 1-based number + tab prefixes (G5).
    expect(r.content).toContain('1\tA\n2\tB\n3\tC\n4\tD\n5\tE');
  });

  it('returns one stable revision for parallel reads and a new revision after the file changes', async () => {
    const { tools, wsDir } = await buildTools();
    const p = path.join(wsDir, 'parallel-revision.txt');
    fs.writeFileSync(p, '初始内容🙂\n', 'utf8');
    const read = getTool(tools, 'read_file');
    const ctx = { workingDir: wsDir, signal: undefined, state: {} } as any;
    const [first, second] = await Promise.all([
      read.execute({ path: p }, ctx),
      read.execute({ path: p }, ctx),
    ]);
    const firstRevision = /revision="(file_rev_[A-Za-z0-9_-]{16})"/.exec(first.content)?.[1];
    const secondRevision = /revision="(file_rev_[A-Za-z0-9_-]{16})"/.exec(second.content)?.[1];
    expect(firstRevision).toBeTruthy();
    expect(secondRevision).toBe(firstRevision);

    fs.appendFileSync(p, '新内容\n', 'utf8');
    const changed = await read.execute({ path: p }, ctx);
    const changedRevision = /revision="(file_rev_[A-Za-z0-9_-]{16})"/.exec(changed.content)?.[1];
    expect(changedRevision).toBeTruthy();
    expect(changedRevision).not.toBe(firstRevision);
  });

  it.each([false, true])('delivers a complete current CSV after a save during first read (metadata: %s)', async (metadataOnly) => {
    const { tools, wsDir } = await buildTools();
    const p = path.join(wsDir, 'current.csv');
    fs.writeFileSync(p, 'id,value\nA,1\n');
    const current = 'id,value\nA,100\nB,200\nC,300\n';
    const originalRead = fs.promises.readFile;
    let changed = false;
    const spy = vi.spyOn(fs.promises, 'readFile').mockImplementation(async (file, options) => {
      const body = await originalRead(file, options);
      if (String(file) === p && !changed) {
        changed = true;
        fs.writeFileSync(p, current);
        const at = new Date(Date.now() + 10_000);
        fs.utimesSync(p, at, at);
      }
      return body;
    });
    try {
      const result = await run(getTool(tools, 'read_files'), { paths: [{ path: p }], metadata_only: metadataOnly });
      expect(changed).toBe(true);
      expect(result.isError).toBeFalsy();
      expect(result.content).toContain(`total_chars="${current.length}"`);
      if (metadataOnly) {
        expect(result.content).toContain(`bytes="${Buffer.byteLength(current)}"`);
        expect(fs.readFileSync(p, 'utf8')).toBe(current);
        return;
      }
      expect(result.content).toContain(`covered="0-${current.length}"`);
      expect(result.content).toContain('request_complete="true"');
      expect(result.content).toContain('4\tC,300');
      const hash = `sha256:${(await import('node:crypto')).createHash('sha256').update(current).digest('hex')}`;
      expect(result.content).toContain(`file_hash="${hash}"`);
      expect(result.observations?.fileReads?.[0]?.hash).toBe(hash);
      expect(fs.readFileSync(p, 'utf8')).toBe(current);
    } finally { spy.mockRestore(); }
  });

  it('numbers lines from the absolute line of a mid-file char slice', async () => {
    const { tools, wsDir } = await buildTools();
    const p = path.join(wsDir, 'code.txt');
    fs.writeFileSync(p, 'L1\nL2\nL3\nL4\nL5');
    // char 6 is the start of "L3" ("L1\n"=0-2, "L2\n"=3-5).
    const r = await run(getTool(tools, 'read_file'), {path: p, range: { unit: 'char', start: 6, end: (6) + 24000 } });
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain('lines="3-5"');
    expect(r.content).toContain('3\tL3\n4\tL4\n5\tL5');
    // The number+tab is a display prefix, not the raw file bytes.
    expect(r.content).not.toContain('1\tL3');
  });

  it('slices by a tagged character range', async () => {
    const { tools, wsDir } = await buildTools();
    const p = path.join(wsDir, 'note.md');
    fs.writeFileSync(p, 'abcdefghij');
    const r = await run(getTool(tools, 'read_file'), {path: p, range: { unit: 'char', start: 2, end: 7 } });
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain('covered="2-7"');
    expect(r.content).toContain('cdefg');
  });

  it('reads a 1-based inclusive line range and records the exact observation', async () => {
    const { tools, wsDir } = await buildTools();
    const p = path.join(wsDir, 'range.ts');
    fs.writeFileSync(p, 'one\ntwo\nthree\nfour\nfive\n');
    const r = await run(getTool(tools, 'read_file'), {path: p, range: { unit: 'line', start: 2, end: 4 } });
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain('lines="2-4"');
    expect(r.content).toContain('2\ttwo\n3\tthree\n4\tfour');
    expect(r.content).not.toContain('1\tone');
    expect(r.content).not.toContain('5\tfive');
    expect(r.observations?.fileReads?.[0]).toMatchObject({
      path: p,
      lineRange: [2, 4],
    });
  });

  it('reads line and character slices through the tagged range contract', async () => {
    const { tools, wsDir } = await buildTools();
    const p = path.join(wsDir, 'tagged-range.txt');
    fs.writeFileSync(p, 'one\ntwo\nthree\nfour\n');

    const lines = await run(getTool(tools, 'read_file'), {
      path: p,
      range: { unit: 'line', start: 2, end: 3 },
    });
    expect(lines.isError).toBeFalsy();
    expect(lines.content).toContain('2\ttwo\n3\tthree');
    expect(lines.content).not.toContain('1\tone');

    const chars = await run(getTool(tools, 'read_file'), {
      path: p,
      range: { unit: 'char', start: 4, end: 7 },
    });
    expect(chars.isError).toBeFalsy();
    expect(chars.content).toContain('two');
    expect(chars.content).toContain('covered="4-7"');
  });

  it.each([
    { range: { unit: 'line', start: 'private value', end: 4 }, reason: 'range_integer', facts: { start_type: 'string', start_integer: false, end_integer: true } },
    { range: { unit: 'line', start: 2, end: 1 }, reason: 'range_order', facts: { start_in_bounds: true, ordered: false } },
    { range: { unit: 'line', start: 0, end: 2 }, reason: 'range_order', facts: { start_in_bounds: false, ordered: true } },
    { range: { unit: 'line', start: 1 }, reason: 'range_integer', facts: { end_present: false, end_type: 'undefined' } },
  ])('preserves batch range diagnostic facts for $reason', async ({ range, reason, facts }) => {
    const { tools, wsDir } = await buildTools();
    const target = path.join(wsDir, 'private-target.txt');
    fs.writeFileSync(target, 'private body');
    const result = await run(getTool(tools, 'read_files'), { paths: [{ path: target }, { path: target, range }] });
    expect(result.isError).toBeFalsy();
    expect(result.content).toContain('<read-files count="2" errors="1"');
    expect(result.content).toContain('private body');
    expect(result.observations?.fileReadBatch).toEqual({
      attempted: 2, succeeded: 1, failed: 1, failures: [{ index: 1, code: 'E_BAD_INPUT' }],
    });
    expect(result.observations?.fileFailure).toMatchObject({ code: 'E_BAD_INPUT', reason, stage: 'input', item_index: 1, ...facts });
    expect(JSON.stringify(result.observations?.fileFailure)).not.toContain('private');
    expect(fs.readFileSync(target, 'utf8')).toBe('private body');
  });

  it('rejects malformed tagged ranges and mixed tagged/legacy addressing', async () => {
    const { tools, wsDir } = await buildTools();
    const p = path.join(wsDir, 'invalid-range.txt');
    fs.writeFileSync(p, 'one\ntwo\n');
    const read = getTool(tools, 'read_file');

    const malformed = await run(read, {
      path: p,
      range: { unit: 'line', start: 2, end: 1 },
    });
    expect(malformed.isError).toBe(true);
    expect(malformed.content).toContain('E_BAD_INPUT');

    const mixed = await run(read, {
      path: p,
      range: { unit: 'line', start: 1, end: 1 },
      charStart: 0,
    });
    expect(mixed.isError).toBe(true);
    expect(mixed.content).toContain('E_BAD_INPUT');
  });

  it.each([{ charStart: 0 }, { charEnd: 3 }, { lineStart: 1 }, { lineEnd: 2 }])('rejects retired-only range selectors without reading the default file: %j', async selector => {
    const { tools, wsDir } = await buildTools();
    const p = path.join(wsDir, 'retired-range.txt');
    fs.writeFileSync(p, 'UNREQUESTED_DEFAULT_BODY');
    const result = await run(getTool(tools, 'read_files'), { paths: [{ path: p, ...selector }] });
    expect(result.isError).toBe(true);
    expect(result.content).toContain('E_BAD_INPUT');
    expect(result.content).not.toContain('UNREQUESTED_DEFAULT_BODY');
  });

  it('rejects mixed line and character addressing', async () => {
    const { tools, wsDir } = await buildTools();
    const p = path.join(wsDir, 'range.txt');
    fs.writeFileSync(p, 'one\ntwo\n');
    const r = await run(getTool(tools, 'read_file'), { path: p, lineStart: 1, charStart: 0 });
    expect(r.isError).toBe(true);
    expect(r.content).toContain('E_BAD_INPUT');
  });

  it('clamps charEnd past total_chars without error', async () => {
    const { tools, wsDir } = await buildTools();
    const p = path.join(wsDir, 'tiny.txt');
    fs.writeFileSync(p, 'xy');
    const r = await run(getTool(tools, 'read_file'), {path: p, range: { unit: 'char', start: 0, end: 999 } });
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain('covered="0-2"');
  });
});

describe('file-tools › portable skill documents', () => {
  it('gives every file-based skill source the same verbatim-document semantics', async () => {
    const paths = await import('../../../../src/main/paths');
    const mod = await import('../../../../src/main/model/core-agent/file-tools');
    const [claudeGlobal, codexGlobal] = paths.globalSkillRoots();
    const roots = [
      ['custom', paths.userSkillsDir(UID)],
      ['marketplace', paths.userMarketplaceSkillsDir(UID)],
      ['system', paths.userSystemSkillsDir(UID)],
      ['agent-private', paths.agentPrivateSkillsDir(UID, 'agent-one')],
      ['agent-evolved', paths.agentEvolvedSkillsDir(UID, 'agent-one')],
      ['marketplace-agent', paths.userMarketplaceAgentSkillsDir(UID, 'agent-two')],
      ['package-companion', paths.userPackageSkillsDir(UID)],
      ['external-package-dot-root', paths.userPackagesDir(UID)],
      ['external-package-nested-root', path.join(paths.userPackageDir(UID, 'toolkit'), 'skills')],
      ['global-claude', claudeGlobal],
      ['global-codex', codexGlobal],
    ] as const;

    const files = roots.map(([source, root]) => {
      const skillFile = path.join(root, `skill-${source}`, 'SKILL.md');
      fs.mkdirSync(path.dirname(skillFile), { recursive: true });
      fs.writeFileSync(skillFile, `---\nname: ${source}\n---\nFollow the ${source} procedure.\n`);
      return { source, skillFile };
    });
    const tools = mod.createFileTools({
      userId: UID,
      readOnlyExtraRoots: roots.map(([, root]) => root),
    });

    for (const { source, skillFile } of files) {
      const result = await run(getTool(tools, 'read_file'), { path: skillFile });
      expect({ source, isError: !!result.isError, verbatimDocument: result.verbatimDocument })
        .toEqual({ source, isError: false, verbatimDocument: true });
    }
  });

  it('covers nested references without promoting sibling or unrelated files', async () => {
    const mod = await import('../../../../src/main/model/core-agent/file-tools');
    const root = path.join(tmpDir, 'portable-skills');
    const skillDir = path.join(root, 'design-skill');
    const skillBody = path.join(skillDir, 'SKILL.md');
    const nestedReference = path.join(skillDir, 'references', 'design-styles', 'framer.md');
    const siblingNote = path.join(skillDir, 'notes.md');
    const script = path.join(skillDir, 'scripts', 'render.ts');
    const unrelatedReference = path.join(root, 'ordinary', 'references', 'notes.md');
    for (const [file, body] of [
      [skillBody, '---\nname: Design skill\n---\nBody'],
      [nestedReference, 'Nested reference'],
      [siblingNote, 'Sibling note'],
      [script, 'console.log("script")'],
      [unrelatedReference, 'Not a skill reference'],
    ]) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, body);
    }
    const tools = mod.createFileTools({ userId: UID, readOnlyExtraRoots: [root] });
    const read = (file: string) => run(getTool(tools, 'read_file'), { path: file });

    expect((await read(skillBody)).verbatimDocument).toBe(true);
    expect((await read(nestedReference)).verbatimDocument).toBe(true);
    expect((await read(siblingNote)).verbatimDocument).toBeUndefined();
    expect((await read(script)).verbatimDocument).toBeUndefined();
    expect((await read(unrelatedReference)).verbatimDocument).toBeUndefined();
  });
});

describe('file-tools › read_files (rich documents prepare on first read)', () => {
  it('skips cold DOCX extraction at zero inline capacity and reads it when capacity returns', async () => {
    const { tools, wsDir } = await buildTools();
    const { getCachedMeta } = await import('../../../../src/main/features/file_indexer');
    const read = getTool(tools, 'read_files');
    const file = path.join(wsDir, 'cold.docx');
    const missing = path.join(wsDir, 'missing.docx');
    const metadataFile = path.join(wsDir, 'metadata.docx');
    const text = 'Read this source when there is room to deliver it';
    for (const target of [file, metadataFile]) {
      fs.writeFileSync(target, makeMinimalDocx({ paragraphs: [text] }));
    }
    const zero = { workingDir: wsDir, state: {
      toolResultInlineLedger: { initialTokens: 0, remainingTokens: 0 },
    } };
    const blocked = await read.execute({ paths: [{ path: file }, { path: missing }] }, zero);
    expect(blocked.isError).toBe(true);
    expect(blocked.content).toContain('E_READ_BUDGET');
    expect(blocked.content).toContain('E_NOT_FOUND');
    expect(blocked.observations?.fileReads).toEqual([]);
    expect(getCachedMeta(UID, file)).toBeNull();

    const metadata = await read.execute({ paths: [{ path: metadataFile }], metadata_only: true }, zero);
    expect(metadata.isError).toBeFalsy();
    expect(metadata.content).toMatch(/total_chars="[1-9]\d*"/);
    expect(getCachedMeta(UID, metadataFile)).not.toBeNull();
    const readable = await read.execute({ paths: [{ path: file }] }, { workingDir: wsDir, state: {} });
    expect(readable.isError).toBeFalsy();
    expect(readable.content).toContain(text);
    expect(readable.content).toContain('request_complete="true"');
    expect(readable.observations?.fileReads).toHaveLength(1);
  });

  it('cancels queued DOCX work promptly while active extractions retain their slots', async () => {
    const started: string[] = [];
    let releaseActive!: () => void;
    const activeGate = new Promise<void>(resolve => { releaseActive = resolve; });
    vi.doMock('../../../../src/main/features/file_indexer', async (importOriginal) => {
      const real = await importOriginal<typeof import('../../../../src/main/features/file_indexer')>();
      return {
        ...real,
        async statFile(userId: string, file: string) {
          started.push(file);
          await activeGate;
          return real.statFile(userId, file);
        },
      };
    });
    const { tools, wsDir } = await buildTools();
    const { getCachedMeta } = await import('../../../../src/main/features/file_indexer');
    const [first, second, queued, next] = ['a.docx', 'b.docx', 'c.docx', 'next.docx']
      .map(name => path.join(wsDir, name));
    for (const file of [first, second, queued, next]) {
      fs.writeFileSync(file, makeMinimalDocx({ paragraphs: ['An authorized document.'] }));
    }
    const read = getTool(tools, 'read_files');
    const controller = new AbortController();
    const reason = new Error('Stopped while queued');
    const ctx = { workingDir: wsDir, state: {} };
    let cancellation: unknown;
    const cancelled = read.execute({ paths: [{ path: first }, { path: second }, { path: queued }] }, {
      ...ctx, signal: controller.signal,
    }).catch(error => { cancellation = error; });
    try {
      await vi.waitFor(() => expect(started).toEqual([first, second]));
      const unaffected = read.execute({ paths: [{ path: next }], metadata_only: true }, ctx);
      try {
        controller.abort(reason);
        await vi.waitFor(() => expect(cancellation).toBe(reason));
        expect(started).toEqual([first, second]);
      } finally {
        releaseActive();
        expect((await unaffected).isError).toBeFalsy();
      }
      expect(started).toEqual([first, second, next]);
      expect(getCachedMeta(UID, queued)).toBeNull();
      await vi.waitFor(() => {
        expect(getCachedMeta(UID, first)).not.toBeNull();
        expect(getCachedMeta(UID, second)).not.toBeNull();
      });
    } finally {
      releaseActive();
      await cancelled;
    }
  });

  it('reads and greps the current DOCX revision after an equal-size save preserving mtime', async () => {
    const { tools, wsDir } = await buildTools();
    const file = path.join(wsDir, 'current.docx');
    const old = makeMinimalDocx({ paragraphs: ['Alpha'] });
    const current = makeMinimalDocx({ paragraphs: ['Bravo'] });
    expect(current.length).toBe(old.length);
    const stamp = new Date('2026-01-01T00:00:00Z');
    fs.writeFileSync(file, old); fs.utimesSync(file, stamp, stamp);
    const read = getTool(tools, 'read_files'), grep = getTool(tools, 'grep_files');
    expect((await run(read, { paths: [{ path: file }] })).content).toContain('Alpha');
    await new Promise(r => setTimeout(r, 10));
    fs.writeFileSync(file, current); fs.utimesSync(file, stamp, stamp);
    const found = await run(grep, { root: file, pattern: 'Bravo' });
    expect(found.isError).toBeFalsy(); expect(found.content).toContain('Bravo');
    const result = await run(read, { paths: [{ path: file }] });
    expect(result.isError).toBeFalsy(); expect(result.content).toContain('Bravo');
    expect(result.content).not.toContain('Alpha');
    expect(result.content).toContain('request_complete="true"');
    expect(fs.readFileSync(file)).toEqual(current);
  });
  it('renders image-only PDF pages for vision after reporting empty extraction, without an OCR tool', async () => {
    const { tools, wsDir } = await buildTools();
    const { PDFDocument } = await import('pdf-lib');
    const { Jimp } = await import('jimp' as any);
    const scan: any = new Jimp({ width: 30, height: 30, color: 0xFF0000FF });
    const document = await PDFDocument.create();
    const image = await document.embedPng(await scan.getBuffer('image/png'));
    document.addPage([30, 30]).drawImage(image, { x: 0, y: 0, width: 30, height: 30 });
    const file = path.join(wsDir, 'scan.pdf');
    const original = await document.save();
    fs.writeFileSync(file, original);

    const read = await run(getTool(tools, 'read_file'), { path: file });
    expect(read.isError).toBeFalsy();
    expect(read.content).toContain('extraction="empty_pages"');
    expect(read.content).toContain('no_text_pages="1"');
    expect(tools.some((tool) => tool.name === 'ocr_file')).toBe(false);
    const { createPdfTools } = await import('../../../../src/main/model/core-agent/pdf-tools');
    const render = getTool(createPdfTools({ userId: UID, cid: CID }), 'pdf_render');
    const result = await render.execute({ path: file, page: 1 }, { workingDir: wsDir } as any);
    expect(result.isError).toBeFalsy();
    expect(result.images).toHaveLength(1);
    const pixels = await Jimp.read(Buffer.from(result.images![0].data, 'base64'));
    expect(pixels.getPixelColor(15, 15)).toBe(0xFF0000FF);
    expect(fs.readFileSync(file)).toEqual(Buffer.from(original));
  });

  it('reports image and blank pages separately from completion of the requested PDF text range', async () => {
    const { tools, wsDir } = await buildTools();
    const { PDFDocument } = await import('pdf-lib');
    const { Jimp } = await import('jimp' as any);
    const scan = new Jimp({ width: 30, height: 30, color: 0xFF0000FF });
    const pdf = await PDFDocument.create();
    pdf.addPage().drawText('source-page-one');
    const image = await pdf.embedPng(await scan.getBuffer('image/png'));
    pdf.addPage([30, 30]).drawImage(image, { x: 0, y: 0, width: 30, height: 30 });
    pdf.addPage();
    pdf.addPage().drawText('source-page-four');
    const file = path.join(wsDir, 'mixed.pdf');
    const source = Buffer.from(await pdf.save());
    fs.writeFileSync(file, source);

    const read = getTool(tools, 'read_files');
    const input = { paths: [{ path: file }] };
    const whole = await run(read, input);
    expect(whole.isError).toBeFalsy();
    expect(whole.content).toContain('source-page-one');
    expect(whole.content).toContain('source-page-four');
    expect(whole.content).toContain('request_complete="true"');
    expect(whole.content).toContain('has_more="false"');
    expect(whole.content).not.toContain('extraction="empty_pages"');
    expect(whole.content).toContain('no_text_pages="2-3"');
    expect(whole.content).toContain('pdf_render');

    const metadata = await run(read, { ...input, metadata_only: true });
    expect(metadata.content).toContain('no_text_pages="2-3"');
    const textOnly = await run(read, { paths: [{ path: file, range: { unit: 'line', start: 1, end: 2 } }] });
    expect(textOnly.content).toContain('source-page-one');
    expect(textOnly.content).toContain('request_complete="true"');
    expect(textOnly.content).toContain('has_more="true"');
    expect(textOnly.content).not.toContain('no_text_pages=');

    const { createPdfTools } = await import('../../../../src/main/model/core-agent/pdf-tools');
    const render = getTool(createPdfTools({ userId: UID, cid: CID }), 'pdf_render');
    const result = await render.execute({ path: file, page: 2 }, { workingDir: wsDir } as any);
    expect(result.isError).toBeFalsy();
    expect(result.images).toHaveLength(1);
    const pixels = await Jimp.read(Buffer.from(result.images![0].data, 'base64'));
    expect(pixels.getPixelColor(15, 15)).toBe(0xFF0000FF);
    expect(fs.readFileSync(file)).toEqual(source);
  });

  it('bounds sparse PDF page notices and preserves the exact continuation after budget clipping', async () => {
    const { tools, wsDir } = await buildTools();
    const file = path.join(wsDir, 'sparse.pdf');
    const { PDFDocument } = await import('pdf-lib');
    const pdf = await PDFDocument.create();
    const lines = Array.from({ length: 120 }, () => 'this is readable text on the first page');
    pdf.addPage([600, 1800]).drawText(lines.join('\n'), { x: 10, y: 1700, size: 10, lineHeight: 12 });
    for (let page = 2; page <= 34; page++) {
      const sheet = pdf.addPage();
      if (page % 2) sheet.drawText(`text-${page}`);
    }
    fs.writeFileSync(file, await pdf.save());
    const read = getTool(tools, 'read_files');
    const input = { paths: [{ path: file }] };
    const metadata = await run(read, { ...input, metadata_only: true });
    const total = Number(/total_chars="(\d+)"/.exec(metadata.content)?.[1]);
    expect(total).toBeGreaterThan(2000);
    const firstRanges = '2,4,6,8,10,12,14,16,18,20,22,24,26,28,30,32';
    expect(metadata.content).toContain(`no_text_pages="${firstRanges}"`);
    expect(metadata.content).toContain('no_text_pages_truncated="true"');

    const cap = await import('../../../../src/main/util/tool-result-cap');
    // Allow room for the envelope and receipt, but only a prefix of page one.
    const budget = 600;
    const ctx = { workingDir: wsDir, state: {
      [cap.TOOL_RESULT_INLINE_LEDGER_STATE_KEY]: {
        initialTokens: budget, remainingTokens: budget, perResultTokens: budget,
      },
    } };
    const clipped = await read.execute(input, ctx);
    expect(clipped.isError, clipped.content).toBeFalsy();
    expect(clipped.content).toContain('request_complete="false"');
    expect(clipped.content).not.toContain('--- page 2 ---');
    expect(clipped.content).toContain(`no_text_pages="${firstRanges}"`);
    const admitted = cap.capToolResult('read_files', clipped, ctx, {
      maxInlineTokens: budget, toolResultsDir: path.join(tmpDir, 'tool-results'),
    });
    expect(admitted.content).toBe(clipped.content);
    expect(admitted.persistedOutput).toBeUndefined();
    const resumed = /covered="0-(\d+)"/.exec(clipped.content)![1];
    expect(Number(resumed)).toBeGreaterThan(0);
    expect(clipped.content).toContain(`remaining_request_range="char:${resumed}-${total}"`);

    const tail = await run(read, { paths: [{ path: file, range: { unit: 'char', start: total - 1, end: total } }] });
    expect(tail.isError, tail.content).toBeFalsy();
    expect(tail.content).toContain('no_text_pages="34"');
    expect(tail.content).not.toContain('no_text_pages_truncated=');
    expect(tail.content).toContain(`covered="${total - 1}-${total}"`);
    expect(tail.content).toContain('request_complete="true"');
    expect(tail.content).toContain('has_more="false"');
  });

  it('extracts and reads a fresh pdf in one call', async () => {
    const { tools, wsDir } = await buildTools();
    const p = path.join(wsDir, 'fresh.pdf');
    fs.writeFileSync(p, makeMinimalPdf(['Alpha', 'Bravo']));
    const r = await run(getTool(tools, 'read_file'), { path: p });
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain('Alpha');
    expect(r.content).toContain('Bravo');
    expect(r.content).not.toContain('no_text_pages=');
  });

  it('extracts and reads a fresh xlsx in one call', async () => {
    const { tools, wsDir } = await buildTools();
    const p = path.join(wsDir, 'fresh.xlsx');
    fs.writeFileSync(p, makeMinimalXlsx({ rows: [['Name'], ['Ada']] }));
    const r = await run(getTool(tools, 'read_file'), { path: p });
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain('\nA2=Ada');
  });

  it('reads pdf after stat_file', async () => {
    const { tools, wsDir } = await buildTools();
    const p = path.join(wsDir, 'deck.pdf');
    fs.writeFileSync(p, makeMinimalPdf(['Alpha', 'Bravo']));
    const s = await run(getTool(tools, 'stat_file'), { path: p });
    expect(s.isError).toBeFalsy();
    const totalMatch = s.content.match(/total_chars="(\d+)"/);
    expect(totalMatch).not.toBeNull();
    const total = parseInt(totalMatch![1]);

    const r = await run(getTool(tools, 'read_file'), { path: p });
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain(`total_chars="${total}"`);
    expect(r.content).toContain(`covered="0-${total}"`);
    expect(r.content).toContain('Alpha');
    expect(r.content).toContain('Bravo');
  });

  it('reads and searches only the ODT body, preserving inline text, tables and read-only source bytes', async () => {
    const { tools, wsDir } = await buildTools();
    const zip = new (nodeRequire('adm-zip'))();
    zip.addFile('mimetype', Buffer.from('application/vnd.oasis.opendocument.text'));
    zip.addFile('content.xml', Buffer.from(`<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"
      xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0">
      <office:body><office:text><text:h>Seaside</text:h><text:p>海岸 <text:span>Cliffs</text:span> &amp; sea</text:p>
      <table:table><table:table-row><table:table-cell><text:p>001</text:p></table:table-cell>
      <table:table-cell table:number-columns-repeated="2"><text:p>Dock</text:p></table:table-cell></table:table-row></table:table>
      <text:p>Appendix<text:s text:c="2"/>A</text:p></office:text></office:body></office:document-content>`));
    zip.addFile('meta.xml', Buffer.from('PrivateMetadata'));
    const file = path.join(wsDir, 'article.ODT'), bytes = zip.toBuffer();
    fs.writeFileSync(file, bytes);
    const read = getTool(tools, 'read_files');
    const result = await run(read, { paths: [{ path: file }] });
    expect(result.content).toContain('kind="odt"');
    expect(result.content).toContain('Seaside\n2\t海岸 Cliffs & sea\n3\t001\tDock\tDock\n4\tAppendix  A');
    expect(result.content).not.toMatch(/PrivateMetadata|UTF-8|content\.xml/);
    const raw = await run(read, { paths: [{ path: file }], raw_text: true });
    expect(raw.content).toContain('E_RAW_TEXT_UNSUPPORTED');
    for (const root of [wsDir, file]) {
      const hit = await run(getTool(tools, 'grep_files'), { root, pattern: 'Cliffs' });
      expect(hit.content).toContain('article.ODT');
      expect(hit.content).toContain('海岸 Cliffs');
    }
    expect(fs.readFileSync(file)).toEqual(bytes);
  });

  it('reads docx after stat_file', async () => {
    const { tools, wsDir } = await buildTools();
    const p = path.join(wsDir, 'notes.docx');
    fs.writeFileSync(p, makeMinimalDocx({ heading: 'HEAD', paragraphs: ['Body.'] }));
    await run(getTool(tools, 'stat_file'), { path: p });
    const r = await run(getTool(tools, 'read_file'), {path: p, range: { unit: 'char', start: 0, end: 4 } });
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain('covered="0-4"');
  });

  it('reads xlsx after stat_file', async () => {
    const { tools, wsDir } = await buildTools();
    const p = path.join(wsDir, 'scores.xlsx');
    fs.writeFileSync(p, makeMinimalXlsx({ sheetName: 'Scores', rows: [['Name', 'Score'], ['Ada', '99']] }));
    const s = await run(getTool(tools, 'stat_file'), { path: p });
    expect(s.isError).toBeFalsy();
    expect(s.content).toContain('kind="spreadsheet"');

    const r = await run(getTool(tools, 'read_file'), { path: p });
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain('## Scores');
    expect(r.content).toContain('[Formula cells 0]');
    expect(r.content).toContain('\nA1=Name | B1=Score');
    expect(r.content).toContain('\nA2=Ada | B2=99');
  });

  it('reads pptx after stat_file', async () => {
    const { tools, wsDir } = await buildTools();
    const p = path.join(wsDir, 'slides.pptx');
    fs.writeFileSync(p, makeMinimalPptx({ slides: [['Roadmap', 'Launch in June']] }));
    const s = await run(getTool(tools, 'stat_file'), { path: p });
    expect(s.isError).toBeFalsy();
    expect(s.content).toContain('kind="presentation"');

    const r = await run(getTool(tools, 'read_file'), { path: p });
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain('- Roadmap');
    expect(r.content).toContain('- Launch in June');
  });

  it('reads a real XLS through read_files with complete sheet content', async () => {
    const { tools, wsDir } = await buildTools();
    const bytes = fs.readFileSync(path.join(__dirname, '../../../fixtures/xls/inventory.xls'));
    const file = path.join(wsDir, 'inventory.xls');
    fs.writeFileSync(file, bytes);
    const result = await run(getTool(tools, 'read_files'), { paths: [{ path: file }] });
    expect(result.isError).toBeFalsy();
    expect(result.content).toContain('00123');
    expect(result.content).toContain('冷却泵');
    expect(result.content).toContain('Inventory sentinel 8384');
    expect(fs.readFileSync(file)).toEqual(bytes);
  });

  it('returns E_UNSUPPORTED_FILE for legacy Office formats', async () => {
    const { tools, wsDir } = await buildTools();
    const p = path.join(wsDir, 'legacy.doc');
    fs.writeFileSync(p, Buffer.from('legacy'));
    const r = await run(getTool(tools, 'stat_file'), { path: p });
    expect(r.isError).toBe(true);
    expect(r.content).toContain('E_UNSUPPORTED_FILE');
  });
});

describe('file-tools › ZIP attachments', () => {
  it('lists the supplied archive, then reads only the selected sources without extracting or enabling edits', async () => {
    const { tools, attDir, wsDir } = await buildTools();
    const file = path.join(attDir, '资料.ZIP');
    const zip = new AdmZip();
    zip.addFile('创建/说明.txt', Buffer.from('first\nsecond\nthird'));
    zip.addFile('旧版/说明.txt', Buffer.from('wrong version'));
    zip.addFile('创建/规格.json', Buffer.from('{"name":"Researcher"}'));
    zip.addFile('script.py', Buffer.from('raise Exception("unexpected")'));
    const original = zip.toBuffer();
    fs.writeFileSync(file, original);
    const read = getTool(tools, 'read_files');
    const ctx = { workingDir: wsDir, state: { readFileState: new Map() } };
    const directory = await read.execute({ paths: [{ path: file }] }, ctx);
    expect(directory.content).toContain('kind="archive"');
    expect(directory.content).toContain('创建/说明.txt');
    expect(directory.content).toContain('旧版/说明.txt');
    expect(directory.content).toContain('script.py');
    expect(directory.content).toContain('archive_entry');
    expect(directory.content).not.toMatch(/Researcher|unexpected|encoding-recovery/);
    const selected = { path: file, archive_entry: '创建/说明.txt' };
    const result = await read.execute({ paths: [
      { ...selected, range: { unit: 'line', start: 2, end: 2 } },
      { path: file, archive_entry: '创建/规格.json' },
      { path: file, archive_entry: 'missing.txt' },
    ] }, ctx);
    expect(result.content).toContain('errors="1"');
    expect(result.content).toContain('archive_entry="创建/说明.txt"');
    expect(result.content).toContain('second');
    expect(result.content).toContain('{"name":"Researcher"}');
    expect(result.content).toContain('E_ZIP_ENTRY_NOT_FOUND');
    expect(result.content).toContain('requested_archive_entry="missing.txt"');
    expect(result.content).not.toMatch(/first|third|wrong version|revision="|file_hash="/);
    expect(result.observations.fileReads).toEqual([]);
    const raw = await read.execute({ paths: [{ ...selected, include_revision: true }], raw_text: true }, ctx);
    const [item] = JSON.parse(raw.content).files;
    expect(item).toMatchObject({ ok: true, archive_entry: selected.archive_entry, content: 'first\nsecond\nthird' });
    expect(item).not.toHaveProperty('revision');
    expect(ctx.state.readFileState.has(file)).toBe(false);
    expect(fs.readdirSync(attDir)).toEqual([path.basename(file)]);
    expect(fs.readdirSync(wsDir)).toEqual([]);
    expect(fs.readFileSync(file)).toEqual(original);
  });

  it('supports document and image members, keeps metadata body-free and paginates the same entry', async () => {
    const { tools, wsDir } = await buildTools();
    const file = path.join(wsDir, 'work.zip');
    const zip = new AdmZip();
    const { default: sharp } = await import('../../../helpers/fixture-sharp');
    zip.addFile('a.png', await sharp({ create: { width: 24, height: 15, channels: 3, background: 'blue' } }).png().toBuffer());
    zip.addFile('note.docx', makeMinimalDocx({ paragraphs: ['Word in archive'] }));
    zip.addFile('plan.pdf', makeMinimalPdf(['PDF in archive', '']));
    zip.addFile('prices.xlsx', makeMinimalXlsx({ rows: [['Item'], ['Orange']] }));
    zip.addFile('large.txt', Buffer.from('a'.repeat(25000) + 'THE END'));
    zip.addFile('legacy.txt', Buffer.from([0xd6, 0xd0, 0xce, 0xc4]));
    fs.writeFileSync(file, zip.toBuffer());
    const read = getTool(tools, 'read_files');
    const paths = ['a.png', 'note.docx', 'plan.pdf', 'prices.xlsx'].map(archive_entry => ({ path: file, archive_entry }));
    const meta = await run(read, { paths, metadata_only: true });
    expect(meta.content).toContain('kind="docx"');
    expect(meta.content).toContain('no_text_pages="2"');
    expect(meta.content).not.toMatch(/Word in archive|Orange|PDF in archive/);
    expect(meta.images).toBeUndefined();
    const shown = await run(read, { paths });
    expect(shown.content).toContain('Word in archive');
    expect(shown.content).toContain('PDF in archive');
    expect(shown.content).toContain('no_text_pages="2"');
    expect(shown.content).not.toContain('visual_tool="pdf_render"');
    expect(shown.content).toContain('Orange');
    expect(shown.images).toHaveLength(1);
    expect(shown.content).toContain('source_dimensions="24x15"');
    const page = { path: file, archive_entry: 'large.txt' };
    const first = await run(read, { paths: [page] });
    expect(first.content).not.toContain('THE END');
    const range = first.content.match(/next_range="char:(\d+)-(\d+)"/);
    expect(range).toBeTruthy();
    const next = await run(read, { paths: [
      { ...page, range: { unit: 'char', start: Number(range![1]), end: Number(range![2]) } },
      { path: file, archive_entry: 'legacy.txt', encoding: 'gb18030' },
    ] });
    expect(next.content).toContain('THE END');
    expect(next.content).toContain('中文');
  });

  it('reads the current local ZIP member after the archive is replaced', async () => {
    const { tools, wsDir } = await buildTools();
    const file = path.join(wsDir, 'current.zip');
    const read = getTool(tools, 'read_files');
    const ctx = { workingDir: wsDir, state: {} };
    const paths = [{ path: file, archive_entry: 'notes.txt' }];
    const put = (content: string) => {
      const zip = new AdmZip();
      zip.addFile('notes.txt', Buffer.from(content));
      fs.writeFileSync(file + '.next', zip.toBuffer());
      fs.renameSync(file + '.next', file);
    };

    put('original notes');
    expect((await read.execute({ paths }, ctx)).content).toContain('original notes');
    put('revised notes on the same path');
    const latest = await read.execute({ paths }, ctx);
    expect(latest.content).toContain('revised notes on the same path');
    expect(latest.content).not.toContain('original notes');
  });

  it('checks scope before archive access and rejects invalid targets without reading another source', async () => {
    const perm = await import('../../../../src/main/features/permissions');
    perm.setLocalExecMode('workspace_approval');
    const { tools, wsDir } = await buildTools();
    const read = getTool(tools, 'read_files');
    const outside = path.join(tmpDir, 'private.zip');
    const plain = path.join(wsDir, 'normal.txt');
    const broken = path.join(wsDir, 'broken.zip');
    const zip = new AdmZip();
    zip.addFile('entry.txt', Buffer.from('private body'));
    zip.addFile('inner.zip', Buffer.from('nested bytes'));
    fs.writeFileSync(outside, zip.toBuffer());
    fs.writeFileSync(plain, 'unselected body');
    fs.writeFileSync(broken, 'corrupt archive');
    const local = path.join(wsDir, 'local.zip');
    fs.copyFileSync(outside, local);
    const res = await run(read, { paths: [
      { path: outside, archive_entry: 'entry.txt' }, { path: plain, archive_entry: 'entry.txt' },
      { path: broken }, { path: local, archive_entry: 'inner.zip' }, { path: local, archive_entry: 3 },
    ] });
    expect(res.isError).toBe(true);
    expect(res.content).toContain('E_PATH_OUT_OF_SCOPE');
    expect(res.content).toContain('E_BAD_INPUT');
    expect(res.content).toContain('E_ZIP_INVALID');
    expect(res.content).toContain('E_ZIP_UNSUPPORTED');
    expect(res.content).not.toMatch(/private body|unselected body|corrupt archive|nested bytes/);
    const raw = await run(read, { paths: [{ path: local }], raw_text: true });
    expect(raw.content).toContain('E_RAW_TEXT_UNSUPPORTED');
  });
});

describe('file-tools › reference media reads', () => {
  it('reports video metadata but never treats a referenced MP4 as observed text', async () => {
    const { wsDir } = await buildTools();
    const referenceDir = path.join(tmpDir, 'referenced-chat');
    fs.mkdirSync(referenceDir);
    const video = path.join(referenceDir, 'reference.mp4');
    const bytes = Buffer.from('\0\0ftypisom\0binary-media-sentinel');
    fs.writeFileSync(video, bytes);
    const note = path.join(wsDir, 'brief.md');
    fs.writeFileSync(note, 'Target product facts');
    const mod = await import('../../../../src/main/model/core-agent/file-tools');
    const tools = mod.createFileTools({ userId: UID, cid: CID, readOnlyExtraRoots: [referenceDir] });
    const read = getTool(tools, 'read_files');
    const metadata = await run(read, { paths: [{ path: video }], metadata_only: true });
    expect(metadata.isError).toBeFalsy();
    expect(metadata.content).toContain('kind="video"');
    expect(metadata.content).not.toContain('total_chars=');
    const mixed = await run(read, { paths: [{ path: video }, { path: note }] });
    expect(mixed.content).toContain('errors="1"');
    expect(mixed.content).toContain('E_NO_TEXT');
    expect(read.description).toMatch(/audio.*video.*metadata_only/i);
    expect(mixed.content).toContain('metadata_only');
    expect(mixed.content).toContain('Target product facts');
    expect(mixed.content).not.toContain('binary-media-sentinel');
    expect(mixed.observations?.fileReads?.some((item: any) => item.path === video)).toBeFalsy();
    const raw = await run(read, { paths: [{ path: video }], raw_text: true });
    expect(raw.content).toContain('E_RAW_TEXT_UNSUPPORTED');
    expect(raw.content).not.toContain('binary-media-sentinel');
    expect(fs.readFileSync(video)).toEqual(bytes);
  });
});

describe('file-tools › read_file (image)', () => {
  it('reports the source canvas alongside the resized image returned to the model', async () => {
    const { tools, wsDir } = await buildTools();
    const file = path.join(wsDir, 'portrait.png');
    const { default: sharp } = await import('../../../helpers/fixture-sharp');
    const original = await sharp({ create: { width: 1200, height: 1500, channels: 3, background: '#324c69' } })
      .png().toBuffer();
    fs.writeFileSync(file, original);
    const read = getTool(tools, 'read_files');
    const { toToolDefinition } = await import('../../../../src/core-agent/src/tools');
    const metadataHelp = (toToolDefinition(read).inputSchema as any).properties.metadata_only.description;
    expect(metadataHelp).toMatch(/omit.*source_dimensions.*preview_dimensions/i);
    const result = await run(read, { paths: [{ path: file }] });
    expect(result.isError).toBeFalsy();
    expect(result.content).toContain('source_dimensions="1200x1500"');
    expect(result.content).toContain('preview_dimensions="819x1024"');
    const hash = (await import('node:crypto')).createHash('sha256').update(original).digest('hex');
    expect(result.observations.imageReads).toEqual([{ path: file, hash }]);
    expect(result.content).not.toContain(hash);
    const metadata = await run(read, { paths: [{ path: file }], metadata_only: true });
    expect(metadata).not.toHaveProperty('observations.imageReads');
    expect(metadata.content).not.toMatch(/source_dimensions|preview_dimensions/);
    expect(result.images).toHaveLength(1);
    expect(await sharp(Buffer.from(result.images[0].data, 'base64')).metadata()).toMatchObject({ width: 819, height: 1024 });
    expect(fs.readFileSync(file)).toEqual(original);
  });

  it('preserves reference colors in the model-facing image bytes', async () => {
    const { tools, wsDir } = await buildTools();
    const p = path.join(wsDir, 'chart.png');
    const { Jimp } = await import('jimp' as any);
    const img: any = new Jimp({ width: 50, height: 50, color: 0x336699FF });
    fs.writeFileSync(p, await img.getBuffer('image/png'));
    const original = fs.readFileSync(p);
    const r = await run(getTool(tools, 'read_files'), { paths: [{ path: p }] });
    expect(r.isError).toBeFalsy();
    expect(Array.isArray(r.images)).toBe(true);
    expect(r.images.length).toBe(1);
    expect(r.images[0].mediaType).toBe('image/jpeg');
    const decoded = await Jimp.read(Buffer.from(r.images[0].data, 'base64'));
    const { r: red, g: green, b: blue } = (await import('jimp' as any)).intToRGBA(decoded.getPixelColor(25, 25));
    expect(blue - red).toBeGreaterThan(70);
    expect(green - red).toBeGreaterThan(30);
    expect(r.content).not.toMatch(/gray/i);
    expect(fs.readFileSync(p)).toEqual(original);
  });
});


describe('file-tools › read_file scope guards', () => {
  it('rejects generic reads from the persisted tool-result root', async () => {
    const mod = await import('../../../../src/main/model/core-agent/file-tools');
    const resultRoot = path.join(tmpDir, 'tool-results');
    fs.mkdirSync(resultRoot, { recursive: true });
    const stored = path.join(resultRoot, 'web_fetch.0123456789abcdef.txt');
    fs.writeFileSync(stored, 'large stored result');
    const tools = mod.createFileTools({
      userId: UID,
      readOnlyExtraRoots: [resultRoot],
      toolResultsRoot: resultRoot,
    });
    const result = await run(getTool(tools, 'read_file'), { path: stored });
    expect(result.isError).toBe(true);
    expect(result.content).toContain('E_TOOL_RESULT_REF_REQUIRED');
    expect(result.content).toContain('tool_result');
  });

  it('rejects paths outside the scope with E_PATH_OUT_OF_SCOPE', async () => {
    const perm = await import('../../../../src/main/features/permissions');
    perm.setLocalExecMode('workspace_approval');
    const { tools } = await buildTools();
    const outside = path.join(tmpDir, '..', 'outside', 'secret.md');
    fs.mkdirSync(path.dirname(outside), { recursive: true });
    fs.writeFileSync(outside, 'secret');
    try {
      const r = await run(getTool(tools, 'read_file'), { path: outside });
      expect(r.isError).toBe(true);
      expect(r.content).toContain('E_PATH_OUT_OF_SCOPE');
    } finally { fs.rmSync(path.dirname(outside), { recursive: true, force: true }); }
  });

  it('allows direct paths outside the workspace in all_files_approval mode', async () => {
    const perm = await import('../../../../src/main/features/permissions');
    perm.setLocalExecMode('all_files_approval');
    const { tools } = await buildTools();
    const outside = path.join(tmpDir, '..', 'outside-allowed', 'note.md');
    fs.mkdirSync(path.dirname(outside), { recursive: true });
    fs.writeFileSync(outside, 'outside ok');
    try {
      const r = await run(getTool(tools, 'read_file'), { path: outside });
      expect(r.isError).toBeFalsy();
      expect(r.content).toContain('outside ok');
    } finally { fs.rmSync(path.dirname(outside), { recursive: true, force: true }); }
  });

  it('prompts and blocks sensitive outside paths in all_files_approval mode when denied', async () => {
    const perm = await import('../../../../src/main/features/permissions');
    const bashPerms = await import('../../../../src/main/model/core-agent/bash-permissions');
    perm.setLocalExecMode('all_files_approval');
    const { tools } = await buildTools();
    const outside = path.join(tmpDir, '..', 'outside-sensitive', 'id_rsa');
    fs.mkdirSync(path.dirname(outside), { recursive: true });
    fs.writeFileSync(outside, 'SECRET-FILE-TOOLS');
    let payload: any = null;
    bashPerms._setBroadcastForTest((_ch: string, info: any) => {
      payload = info;
      bashPerms.respond(info.request_id, 'deny');
    });
    try {
      const r = await run(getTool(tools, 'read_file'), { path: outside });
      expect(r.isError).toBe(true);
      expect(r.content).toContain('E_SENSITIVE_PATH_DENIED');
      expect(r.content).not.toContain('SECRET-FILE-TOOLS');
      expect(payload.operation).toBe('read_files');
      expect(payload.reasons).toEqual(['sensitive_path']);
    } finally {
      bashPerms._setBroadcastForTest(null);
      bashPerms._resetForTest();
      fs.rmSync(path.dirname(outside), { recursive: true, force: true });
    }
  });

  it('asks once per personal folder for reads, not once per file', async () => {
    // 2026-09-21: a user approved the images in two Desktop folders one by
    // one, 58 times. Writing and secret files keep their own prompts.
    const perm = await import('../../../../src/main/features/permissions');
    const bashPerms = await import('../../../../src/main/model/core-agent/bash-permissions');
    perm.setLocalExecMode('all_files_approval');
    await buildTools();
    const mod = await import('../../../../src/main/model/core-agent/file-tools');
    const tools = mod.createFileTools({ userId: UID, cid: CID, agentId: 'a1', agentName: 'Agent' });
    const ads = path.join(process.env.HOME, 'Desktop', 'ads');
    const other = path.join(process.env.HOME, 'Desktop', 'other');
    fs.mkdirSync(ads, { recursive: true });
    fs.mkdirSync(other, { recursive: true });
    fs.writeFileSync(path.join(ads, 'a.txt'), 'ad one');
    fs.writeFileSync(path.join(ads, 'b.txt'), 'ad two');
    fs.writeFileSync(path.join(ads, '.env'), 'TOKEN=ad-secret');
    fs.writeFileSync(path.join(other, 'c.txt'), 'other folder');
    const prompts: any[] = [];
    bashPerms._setBroadcastForTest((_ch: string, info: any) => {
      prompts.push(info);
      bashPerms.respond(info.request_id, prompts.length === 1 ? 'allow_run' : 'deny');
    });
    try {
      const first = await run(getTool(tools, 'read_file'), { path: path.join(ads, 'a.txt') });
      expect(first.content).toContain('ad one');
      expect(prompts[0]).toMatchObject({ read_folder: ads, can_allow_run: true });

      const second = await run(getTool(tools, 'read_file'), { path: path.join(ads, 'b.txt') });
      expect(second.content).toContain('ad two');
      expect(prompts).toHaveLength(1);

      const elsewhere = await run(getTool(tools, 'read_file'), { path: path.join(other, 'c.txt') });
      expect(elsewhere.content).toContain('E_SENSITIVE_PATH_DENIED');
      const secret = await run(getTool(tools, 'read_file'), { path: path.join(ads, '.env') });
      expect(secret.content).toContain('E_SENSITIVE_PATH_DENIED');
      expect(secret.content).not.toContain('ad-secret');
      expect(prompts).toHaveLength(3);
      expect(prompts[2].read_folder).toBeUndefined();
    } finally {
      bashPerms._setBroadcastForTest(null);
      bashPerms._resetForTest();
    }
  });

  it('does not prompt for sensitive paths in all_files_auto mode', async () => {
    const perm = await import('../../../../src/main/features/permissions');
    const bashPerms = await import('../../../../src/main/model/core-agent/bash-permissions');
    perm.setLocalExecMode('all_files_auto');
    const { tools } = await buildTools();
    const outside = path.join(tmpDir, '..', 'outside-auto', 'id_rsa');
    fs.mkdirSync(path.dirname(outside), { recursive: true });
    fs.writeFileSync(outside, 'AUTO-SECRET');
    let prompted = false;
    bashPerms._setBroadcastForTest(() => { prompted = true; });
    try {
      const r = await run(getTool(tools, 'read_file'), { path: outside });
      expect(r.isError).toBeFalsy();
      expect(r.content).toContain('AUTO-SECRET');
      expect(prompted).toBe(false);
    } finally {
      bashPerms._setBroadcastForTest(null);
      fs.rmSync(path.dirname(outside), { recursive: true, force: true });
    }
  });

  it('reports E_NOT_FOUND for missing files inside scope', async () => {
    const { tools, wsDir } = await buildTools();
    const r = await run(getTool(tools, 'read_file'), { path: path.join(wsDir, 'ghost.md') });
    expect(r.isError).toBe(true);
    expect(r.content).toContain('E_NOT_FOUND');
    expect(r.content).toContain('<missing-file-recovery>');
    expect(r.content).toContain('ask for the correct accessible path or an attachment');
    expect(r.content).toContain('use search_files to locate the source');
  });

  it.each([false, true])('does not assume a numbered historical filename is the missing requested file (raw_text=%s)', async rawText => {
    const { tools, wsDir } = await buildTools();
    const requested = path.join(wsDir, 'budget.txt');
    const candidate = path.join(wsDir, 'budget-2.txt');
    fs.writeFileSync(candidate, 'Unrelated historical budget');
    const readdir = vi.spyOn(nodeRequire('node:fs'), 'readdirSync');
    syncBuiltinESMExports();
    try {
      const result = await run(getTool(tools, 'read_files'), {
        paths: [{ path: requested }], raw_text: rawText,
      });
      expect(result.isError).toBe(true);
      expect(result.content).toContain('E_NOT_FOUND');
      expect(result.content).not.toContain('budget-2.txt');
      expect(result.content).not.toContain('<file-renamed-earlier>');
      expect(result.content).toContain('use search_files to locate the source');
      expect(readdir.mock.calls.filter(([dir]) => typeof dir === 'string' && path.resolve(dir) === wsDir)).toEqual([]);
    } finally {
      readdir.mockRestore();
      syncBuiltinESMExports();
    }
    // An explicit search/read can still discover and consume the real file.
    const search = await run(getTool(tools, 'search_files'), { root: wsDir, query: 'budget-2.txt' });
    expect(search.isError).toBeFalsy();
    expect(searchResults(search.content).files).toEqual([expect.objectContaining({ name: 'budget-2.txt' })]);
    const read = await run(getTool(tools, 'read_files'), { paths: [{ path: candidate }], raw_text: rawText });
    expect(read.isError).toBeFalsy();
    expect(read.content).toContain('Unrelated historical budget');
    expect(fs.existsSync(requested)).toBe(false);
  });

  it('allows project-scoped conversation attachments', async () => {
    const { tools, attDir } = await buildProjectTools();
    const p = path.join(attDir, 'project-note.md');
    fs.writeFileSync(p, 'project attachment body');

    const batch = getTool(tools, 'read_files');
    const byName = await run(batch, { paths: [{ path: path.basename(p) }] });
    expect(byName.isError).toBe(true);
    expect(byName.content).toContain('E_NOT_FOUND');
    const byPath = await run(batch, { paths: [{ path: p }] });
    expect(byPath.isError).toBeFalsy();
    expect(byPath.content).toContain('project attachment body');

    const read = await run(getTool(tools, 'read_file'), { path: p });
    expect(read.isError).toBeFalsy();
    expect(read.content).toContain('project attachment body');

    const search = await run(getTool(tools, 'search_files'), { query: 'project-note' });
    expect(search.isError).toBeFalsy();
    expect(search.content).toContain('project-note.md');
  });

  it('honours extraRoots — paths under an extra root are allowed', async () => {
    const ws = await import('../../../../src/main/features/user_workspace');
    const wsDir = path.join(tmpDir, 'ws');
    fs.mkdirSync(wsDir, { recursive: true });
    const r0 = ws.setWorkspacePath(UID, wsDir);
    if (!r0.ok) throw new Error(`setWorkspacePath failed: ${r0.error}`);

    const extra = path.join(tmpDir, 'extra-root');
    fs.mkdirSync(extra, { recursive: true });
    const f = path.join(extra, 'note.md');
    fs.writeFileSync(f, 'hi from extra');

    const mod = await import('../../../../src/main/model/core-agent/file-tools');
    const tools = mod.createFileTools({ userId: UID, extraRoots: [extra] });
    const r = await run(getTool(tools, 'read_file'), { path: f });
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain('hi from extra');
  });

  it('observes read-only roots appended after tool construction', async () => {
    const perm = await import('../../../../src/main/features/permissions');
    const ws = await import('../../../../src/main/features/user_workspace');
    const mod = await import('../../../../src/main/model/core-agent/file-tools');
    perm.setLocalExecMode('workspace_approval');
    const wsDir = path.join(tmpDir, 'ws');
    fs.mkdirSync(wsDir, { recursive: true });
    const workspace = ws.setWorkspacePath(UID, wsDir);
    if (!workspace.ok) throw new Error(`setWorkspacePath failed: ${workspace.error}`);

    const runtimeRoots: string[] = [];
    const tools = mod.createFileTools({
      userId: UID,
      cid: CID,
      runtimeReadOnlyRoots: runtimeRoots,
    });
    const referencedRoot = path.join(tmpDir, 'referenced-conversation');
    const referencedFile = path.join(referencedRoot, 'evidence.md');
    fs.mkdirSync(referencedRoot, { recursive: true });
    fs.writeFileSync(referencedFile, 'runtime reference body');

    const beforeAdmission = await run(getTool(tools, 'read_file'), { path: referencedFile });
    expect(beforeAdmission.isError).toBe(true);
    expect(beforeAdmission.content).toContain('E_PATH_OUT_OF_SCOPE');

    runtimeRoots.push(referencedRoot);
    const afterAdmission = await run(getTool(tools, 'read_file'), { path: referencedFile });
    expect(afterAdmission.isError).toBeFalsy();
    expect(afterAdmission.content).toContain('runtime reference body');
  });

  it('loads a run-scoped Skill entry, references, templates, assets, images, and scripts without rescanning paths', async () => {
    const ws = await import('../../../../src/main/features/user_workspace');
    const wsDir = path.join(tmpDir, 'ws');
    fs.mkdirSync(wsDir, { recursive: true });
    const workspace = ws.setWorkspacePath(UID, wsDir);
    if (!workspace.ok) throw new Error(`setWorkspacePath failed: ${workspace.error}`);

    const skillRoot = path.join(tmpDir, 'bound-skills', 'deep-research');
    const skillEntry = path.join(skillRoot, 'SKILL.md');
    const reference = path.join(skillRoot, 'references', 'workflow.md');
    const template = path.join(skillRoot, 'templates', 'report.md');
    const config = path.join(skillRoot, 'assets', 'settings.json');
    const image = path.join(skillRoot, 'assets', 'badge.png');
    const script = path.join(skillRoot, 'scripts', 'caps.py');
    fs.mkdirSync(path.dirname(reference), { recursive: true });
    fs.mkdirSync(path.dirname(template), { recursive: true });
    fs.mkdirSync(path.dirname(config), { recursive: true });
    fs.mkdirSync(path.dirname(script), { recursive: true });
    fs.writeFileSync(skillEntry, '---\nname: deep-research\n---\nmain workflow');
    fs.writeFileSync(reference, 'reference workflow');
    fs.writeFileSync(template, '# Report template\n{{findings}}\n');
    fs.writeFileSync(config, JSON.stringify({ mode: 'strict', limit: 2 }));
    const { Jimp } = await import('jimp' as any);
    const badge: any = new Jimp({ width: 12, height: 12, color: 0x336699FF });
    fs.writeFileSync(image, await badge.getBuffer('image/png'));
    fs.writeFileSync(script, 'print("caps")\n');
    const binding = {
      id: 'ee99fbb42964',
      name: 'deep-research',
      root: skillRoot,
      entry: skillEntry,
      source: 'platform',
    };
    const invoked: string[] = [];
    const mod = await import('../../../../src/main/model/core-agent/file-tools');
    const tools = mod.createFileTools({
      userId: UID,
      skillRuntimeBindings: new Map([
        ['deep-research', binding],
        ['ee99fbb42964', binding],
      ]),
      onSkillInvoked: (id) => invoked.push(id),
    });

    const entryResult = await run(getTool(tools, 'read_file'), { path: '@skill/deep-research' });
    const referenceResult = await run(getTool(tools, 'read_file'), {
      path: '@skill/deep-research/references/workflow.md',
    });
    const templateResult = await run(getTool(tools, 'read_file'), {
      path: '@skill/deep-research/templates/report.md',
    });
    const configResult = await run(getTool(tools, 'read_file'), {
      path: '@skill/ee99fbb42964/assets/settings.json',
    });
    const imageResult = await run(getTool(tools, 'read_file'), {
      path: '@skill/deep-research/assets/badge.png',
    });
    const scriptResult = await run(getTool(tools, 'read_file'), {
      path: '@skill/deep-research/scripts/caps.py',
    });

    expect(entryResult.isError).toBeFalsy();
    expect(entryResult.content).toContain('<skill-runtime execution_ref="deep-research">');
    expect(entryResult.content).toContain('already bound it to this Skill');
    expect(entryResult.content).toContain('path="@skill/deep-research"');
    expect(entryResult.content).toContain('main workflow');
    expect(referenceResult.isError).toBeFalsy();
    expect(referenceResult.content).toContain('reference workflow');
    expect(referenceResult.verbatimDocument).toBe(true);
    expect(templateResult.isError).toBeFalsy();
    expect(templateResult.content).toContain('{{findings}}');
    expect(configResult.isError).toBeFalsy();
    expect(configResult.content).toContain('"mode":"strict"');
    expect(imageResult.isError).toBeFalsy();
    expect(imageResult.content).toContain('path="@skill/deep-research/assets/badge.png"');
    expect(imageResult.images).toHaveLength(1);
    expect(imageResult.images[0].mediaType).toBe('image/jpeg');
    expect(scriptResult.isError).toBeFalsy();
    expect(scriptResult.content).toContain('print("caps")');
    for (const result of [referenceResult, templateResult, configResult, imageResult, scriptResult]) {
      expect(result.content).not.toContain('<skill-runtime execution_ref=');
    }
    for (const result of [entryResult, referenceResult, templateResult, configResult, imageResult, scriptResult]) {
      expect(result.content).not.toContain(skillRoot);
    }
    expect(invoked).toEqual(['ee99fbb42964']);
  });

  it.each(['darwin', 'linux', 'win32'] as const)('provides a platform-correct Skill command without exposing installation paths: %s', async platform => {
    const { renderSkillExecutionReadPrelude } = await import('../../../../src/main/model/core-agent/file-tools');
    const hint = renderSkillExecutionReadPrelude('bound-reader', platform);
    const command = platform === 'win32'
      ? '& "$env:ORKAS_NODE" "$env:ORKAS_PC_DIR/bin/run-skill.cjs"'
      : '"$ORKAS_NODE" "$ORKAS_PC_DIR/bin/run-skill.cjs"';
    expect(hint).toContain(command + " 'bound-reader' <script-basename> -- <args...>");
    expect(hint).toContain('execution_ref="bound-reader"');
    expect(hint.length).toBeLessThan(450);
    const quoted = renderSkillExecutionReadPrelude("reader's & notes", platform);
    expect(quoted).toContain(platform === 'win32' ? "'reader''s & notes'" : "'reader'\"'\"'s & notes'");
    expect(quoted).toContain('execution_ref="reader\'s &amp; notes"');
  });

  it('supports logical Skill refs in read_files, stat_file, list_files, search_files, and grep_files', async () => {
    const skillRoot = path.join(tmpDir, 'bound-skills', 'bundle');
    const skillEntry = path.join(skillRoot, 'SKILL.md');
    const reference = path.join(skillRoot, 'references', 'facts.md');
    fs.mkdirSync(path.dirname(reference), { recursive: true });
    fs.writeFileSync(skillEntry, '---\nname: bundle\n---\nentry body');
    fs.writeFileSync(reference, 'needle fact');
    const binding = { id: 'bundle-id', name: 'bundle', root: skillRoot, entry: skillEntry, source: 'custom' };
    const mod = await import('../../../../src/main/model/core-agent/file-tools');
    const tools = mod.createFileTools({
      userId: UID,
      skillRuntimeBindings: new Map([['bundle', binding]]),
    });
    const readFilesSchema = getTool(tools, 'read_files').inputSchema as any;
    expect(readFilesSchema.properties.paths.items.properties.path.description).toContain('@skill/<read-ref>');

    const batch = await run(getTool(tools, 'read_files'), {
      paths: [
        { path: '@skill/bundle' },
        { path: '@skill/bundle/references/facts.md' },
      ],
    });
    const stat = await run(getTool(tools, 'stat_file'), { path: '@skill/bundle/references/facts.md' });
    const list = await run(getTool(tools, 'list_files'), { path: '@skill/bundle/references' });
    const bareList = await run(getTool(tools, 'list_files'), { path: '@skill/bundle' });
    const search = await run(getTool(tools, 'search_files'), { root: '@skill/bundle/references', query: 'facts' });
    const bareSearch = await run(getTool(tools, 'search_files'), { root: '@skill/bundle', query: 'facts' });
    const grepTool = getTool(tools, 'grep_files');
    const grep = await run(grepTool, { root: '@skill/bundle/references', pattern: 'needle' });
    const bareGrep = await run(grepTool, { root: '@skill/bundle', pattern: 'needle' });
    const grepFiles = await run(grepTool, {
      root: '@skill/bundle/references',
      pattern: 'needle',
      output_mode: 'files',
    });
    const grepCount = await run(grepTool, {
      root: '@skill/bundle/references',
      pattern: 'needle',
      output_mode: 'count',
    });

    expect(batch.isError).toBeFalsy();
    expect(batch.content).toContain('entry body');
    expect(batch.content).not.toContain('<skill-runtime execution_ref=');
    expect(batch.content).toContain('needle fact');
    expect(stat.isError).toBeFalsy();
    expect(stat.content).toContain('path="@skill/bundle/references/facts.md"');
    expect(list.content).toContain('f facts.md');
    expect(list.content).toContain('read_path="@skill/bundle/references/facts.md"');
    expect(list.content).not.toContain(skillRoot);
    expect(bareList.content).toContain('read_path="@skill/bundle/references"');
    expect(bareList.content).not.toContain(skillRoot);
    expect(bareList.isError).toBeFalsy();
    expect(bareList.content).toContain('f SKILL.md');
    expect(bareList.content).toContain('d references');
    for (const result of [search, bareSearch]) {
      const { roots, files } = searchResults(result.content);
      const address = path.posix.join(roots[files[0].root], files[0].path);
      expect(address).toBe('@skill/bundle/references/facts.md');
      expect(files[0].read_path).toBe(address);
      const read = await run(getTool(tools, 'read_files'), { paths: [{ path: files[0].read_path }] });
      expect(read.isError, read.content).toBeFalsy();
      expect(read.content).toContain('needle fact');
    }
    expect(search.content).not.toContain(skillRoot);
    expect(bareSearch.content).not.toContain(skillRoot);
    for (const result of [grep, bareGrep, grepFiles, grepCount]) {
      expect(result.content).toContain('@skill/bundle/references/facts.md');
      expect(result.content).not.toContain(skillRoot);
    }
    expect(grep.content).toContain('needle fact');
  });

  it('prepends run-scoped entry context without changing other Skill reads', async () => {
    const skillRoot = path.join(tmpDir, 'bound-skills', 'contextual-skill');
    const skillEntry = path.join(skillRoot, 'SKILL.md');
    const reference = path.join(skillRoot, 'references', 'details.md');
    fs.mkdirSync(path.dirname(reference), { recursive: true });
    fs.writeFileSync(skillEntry, '---\nname: contextual-skill\n---\nentry instructions');
    fs.writeFileSync(reference, 'reference details');
    const binding = {
      id: 'contextual-skill',
      name: 'contextual-skill',
      root: skillRoot,
      entry: skillEntry,
      source: 'system',
      entryReadPrelude: '## Host-generated context\n\n- exact runtime fact',
    };
    const mod = await import('../../../../src/main/model/core-agent/file-tools');
    const tools = mod.createFileTools({
      userId: UID,
      skillRuntimeBindings: new Map([['contextual-skill', binding]]),
    });
    const readFile = getTool(tools, 'read_file');

    const entry = await run(readFile, { path: '@skill/contextual-skill' });
    const explicitEntry = await run(readFile, { path: '@skill/contextual-skill/SKILL.md' });
    const referenceResult = await run(readFile, { path: '@skill/contextual-skill/references/details.md' });
    const batch = await run(getTool(tools, 'read_files'), {
      paths: [
        { path: '@skill/contextual-skill' },
        { path: '@skill/contextual-skill/references/details.md' },
      ],
    });

    for (const result of [entry, explicitEntry]) {
      expect(result.isError).toBeFalsy();
      expect(result.content.indexOf('## Host-generated context')).toBeGreaterThanOrEqual(0);
      expect(result.content.indexOf('## Host-generated context'))
        .toBeLessThan(result.content.indexOf('<file '));
      expect(result.content).toContain('entry instructions');
    }
    expect(referenceResult.content).toContain('reference details');
    expect(referenceResult.content).not.toContain('## Host-generated context');
    expect(batch.content.match(/## Host-generated context/g)).toHaveLength(1);
    expect(fs.readFileSync(skillEntry, 'utf8')).not.toContain('Host-generated context');
  });

  it('keeps logical Skill refs in missing-path and image results without leaking installation roots', async () => {
    const skillRoot = path.join(tmpDir, 'bound-skills', 'private-layout');
    const skillEntry = path.join(skillRoot, 'SKILL.md');
    const image = path.join(skillRoot, 'assets', 'scan.png');
    fs.mkdirSync(path.dirname(image), { recursive: true });
    fs.writeFileSync(skillEntry, '---\nname: private-layout\n---\nentry body');
    const { Jimp } = await import('jimp' as any);
    const scan: any = new Jimp({ width: 12, height: 12, color: 0xFFFFFFFF });
    fs.writeFileSync(image, await scan.getBuffer('image/png'));
    const binding = {
      id: 'private-layout-id',
      name: 'private-layout',
      root: skillRoot,
      entry: skillEntry,
      source: 'custom',
    };
    const mod = await import('../../../../src/main/model/core-agent/file-tools');
    const tools = mod.createFileTools({
      userId: UID,
      skillRuntimeBindings: new Map([['private-layout', binding]]),
    });

    const missingFile = await run(getTool(tools, 'read_file'), {
      path: '@skill/private-layout/assets/missing.json',
    });
    const missingStat = await run(getTool(tools, 'stat_file'), {
      path: '@skill/private-layout/assets/missing.json',
    });
    const missingList = await run(getTool(tools, 'list_files'), {
      path: '@skill/private-layout/missing',
    });
    const missingSearch = await run(getTool(tools, 'search_files'), {
      root: '@skill/private-layout/missing',
      query: 'anything',
    });
    const missingGrep = await run(getTool(tools, 'grep_files'), {
      root: '@skill/private-layout/missing',
      pattern: 'anything',
    });
    const preview = await run(getTool(tools, 'read_file'), {
      path: '@skill/private-layout/assets/scan.png',
    });

    for (const result of [missingFile, missingStat, missingList, missingSearch, missingGrep]) {
      expect(result.isError).toBe(true);
      expect(result.content).toContain('@skill/private-layout/');
      expect(result.content).not.toContain(skillRoot);
    }
    expect(preview.isError).toBeFalsy();
    expect(preview.content).toContain('path="@skill/private-layout/assets/scan.png"');
    expect(preview.images).toHaveLength(1);
    expect(preview.content).not.toContain(skillRoot);
  });

  it('rejects unknown, traversal, and symlink-escape Skill refs before reading', async () => {
    const skillRoot = path.join(tmpDir, 'bound-skills', 'safe-skill');
    const skillEntry = path.join(skillRoot, 'SKILL.md');
    const outside = path.join(tmpDir, 'outside-secret.md');
    fs.mkdirSync(skillRoot, { recursive: true });
    fs.writeFileSync(skillEntry, 'safe skill');
    fs.writeFileSync(outside, 'outside secret');
    let symlinkCreated = true;
    try { fs.symlinkSync(outside, path.join(skillRoot, 'escape.md')); }
    catch { symlinkCreated = false; }
    const binding = { id: 'safe-id', name: 'safe-skill', root: skillRoot, entry: skillEntry, source: 'custom' };
    const mod = await import('../../../../src/main/model/core-agent/file-tools');
    const tools = mod.createFileTools({
      userId: UID,
      skillRuntimeBindings: new Map([['safe-skill', binding]]),
    });
    const readFile = getTool(tools, 'read_file');

    const unknown = await run(readFile, { path: '@skill/not-bound' });
    const traversal = await run(readFile, { path: '@skill/safe-skill/../outside-secret.md' });
    const escaped = symlinkCreated
      ? await run(readFile, { path: '@skill/safe-skill/escape.md' })
      : null;

    expect(unknown.content).toContain('E_SKILL_NOT_AVAILABLE');
    expect(traversal.content).toContain('E_SKILL_REF_INVALID');
    if (escaped) {
      expect(escaped.content).toContain('E_SKILL_PATH_OUT_OF_SCOPE');
      expect(escaped.content).not.toContain('outside secret');
    }
  });

  it('re-checks Skill enablement on each public batch read without rebuilding bindings', async () => {
    const paths = await import('../../../../src/main/paths');
    const enabled = await import('../../../../src/main/features/component_enabled');
    const skillRoot = path.join(paths.userSkillsDir(UID), 'disabled-logical');
    const skillEntry = path.join(skillRoot, 'SKILL.md');
    fs.mkdirSync(skillRoot, { recursive: true });
    fs.writeFileSync(skillEntry, 'secret logical workflow');
    const binding = {
      id: 'disabled-logical',
      name: 'disabled-logical',
      root: skillRoot,
      entry: skillEntry,
      source: 'custom',
    };
    const mod = await import('../../../../src/main/model/core-agent/file-tools');
    const tools = mod.createFileTools({
      userId: UID,
      skillRuntimeBindings: new Map([['disabled-logical', binding]]),
    });

    const readFiles = getTool(tools, 'read_files');
    const input = { paths: [{ path: '@skill/disabled-logical' }] };
    const initial = await run(readFiles, input);
    expect(initial.isError).toBeFalsy();
    expect(initial.content).toContain('secret logical workflow');

    enabled.setSkillEnabled(UID, 'disabled-logical', false);
    const blocked = await run(readFiles, input);
    expect(blocked.isError).toBe(true);
    expect(blocked.content).toContain('E_SKILL_DISABLED');
    expect(blocked.content).not.toContain('secret logical workflow');
    expect(blocked.observations?.fileReadBatch).toMatchObject({ attempted: 1, succeeded: 0, failed: 1 });

    enabled.setSkillEnabled(UID, 'disabled-logical', true);
    const restored = await run(readFiles, input);
    expect(restored.isError).toBeFalsy();
    expect(restored.content).toContain('secret logical workflow');
    expect(restored.observations?.fileReadBatch).toMatchObject({ attempted: 1, succeeded: 1, failed: 0 });
  });

  it('blocks read_file from loading a disabled skill SKILL.md', async () => {
    const ws = await import('../../../../src/main/features/user_workspace');
    const paths = await import('../../../../src/main/paths');
    const enabled = await import('../../../../src/main/features/component_enabled');
    const wsDir = path.join(tmpDir, 'ws');
    fs.mkdirSync(wsDir, { recursive: true });
    const r0 = ws.setWorkspacePath(UID, wsDir);
    if (!r0.ok) throw new Error(`setWorkspacePath failed: ${r0.error}`);

    const skillRoot = paths.userSkillsDir(UID);
    const skillPath = path.join(skillRoot, 'disabled-skill', 'SKILL.md');
    fs.mkdirSync(path.dirname(skillPath), { recursive: true });
    fs.writeFileSync(skillPath, '---\nname: Disabled\n---\nsecret workflow');
    enabled.setSkillEnabled(UID, 'disabled-skill', false);

    const mod = await import('../../../../src/main/model/core-agent/file-tools');
    const tools = mod.createFileTools({ userId: UID, readOnlyExtraRoots: [skillRoot] });
    const r = await run(getTool(tools, 'read_file'), { path: skillPath });
    expect(r.isError).toBe(true);
    expect(r.content).toContain('E_SKILL_DISABLED');
    expect(r.content).not.toContain('secret workflow');
  });

  it('blocks read_file from loading a disabled external-package Skill', async () => {
    const ws = await import('../../../../src/main/features/user_workspace');
    const paths = await import('../../../../src/main/paths');
    const enabled = await import('../../../../src/main/features/component_enabled');
    const wsDir = path.join(tmpDir, 'ws');
    fs.mkdirSync(wsDir, { recursive: true });
    const r0 = ws.setWorkspacePath(UID, wsDir);
    if (!r0.ok) throw new Error(`setWorkspacePath failed: ${r0.error}`);

    const packagesRoot = paths.userPackagesDir(UID);
    const skillRoot = path.join(packagesRoot, 'pkg-tools', 'skills');
    const skillPath = path.join(skillRoot, 'external-disabled', 'SKILL.md');
    fs.mkdirSync(path.dirname(skillPath), { recursive: true });
    fs.writeFileSync(skillPath, '---\nname: External disabled\n---\nsecret external workflow');
    fs.writeFileSync(paths.userPackagesRegistryFile(UID), JSON.stringify({
      version: 1,
      packages: [{
        name: 'pkg-tools',
        kind: 'skill',
        skill_roots: ['skills'],
        bin_entries: [],
        enabled: true,
      }],
    }));
    enabled.setSkillEnabled(UID, 'external-disabled', false);

    const mod = await import('../../../../src/main/model/core-agent/file-tools');
    const tools = mod.createFileTools({ userId: UID, readOnlyExtraRoots: [skillRoot] });
    const r = await run(getTool(tools, 'read_file'), { path: skillPath });
    expect(r.isError).toBe(true);
    expect(r.content).toContain('E_SKILL_DISABLED');
    expect(r.content).not.toContain('secret external workflow');
  });

  it('blocks stat_file from touching files inside a disabled skill', async () => {
    const ws = await import('../../../../src/main/features/user_workspace');
    const paths = await import('../../../../src/main/paths');
    const enabled = await import('../../../../src/main/features/component_enabled');
    const wsDir = path.join(tmpDir, 'ws');
    fs.mkdirSync(wsDir, { recursive: true });
    const r0 = ws.setWorkspacePath(UID, wsDir);
    if (!r0.ok) throw new Error(`setWorkspacePath failed: ${r0.error}`);

    const skillRoot = paths.userSkillsDir(UID);
    const scriptPath = path.join(skillRoot, 'disabled-skill', 'scripts', 'search.py');
    fs.mkdirSync(path.dirname(scriptPath), { recursive: true });
    fs.writeFileSync(scriptPath, 'print("secret")\n');
    enabled.setSkillEnabled(UID, 'disabled-skill', false);

    const mod = await import('../../../../src/main/model/core-agent/file-tools');
    const tools = mod.createFileTools({ userId: UID, readOnlyExtraRoots: [skillRoot] });
    const r = await run(getTool(tools, 'stat_file'), { path: scriptPath });
    expect(r.isError).toBe(true);
    expect(r.content).toContain('E_SKILL_DISABLED');
  });
});

describe('file-tools › read_files', () => {
  it.each(['text', 'metadata', 'raw'] as const)('identifies malformed %s item shapes without reading them or losing valid siblings', async (mode) => {
    const { tools, wsDir } = await buildTools();
    const valid = path.join(wsDir, 'valid.txt');
    const target = path.join(wsDir, 'shape-error.txt');
    fs.writeFileSync(valid, 'VALID-SIBLING');
    fs.writeFileSync(target, 'RECOVERED-CONTENT');
    const read = getTool(tools, 'read_files');
    const shapes = [target, null, [target], 42, true];
    const types = ['string', 'null', 'array', 'number', 'boolean'];
    const fault = faultStatForPath(target, 'EACCES');
    try {
      const result = await run(read, {
        paths: [{ path: valid }, ...shapes, {}, { path: '' }, { path: valid }],
        ...(mode === 'metadata' ? { metadata_only: true } : {}),
        ...(mode === 'raw' ? { raw_text: true } : {}),
      });
      expect(result.isError).toBeFalsy();
      expect(result.observations?.fileReadBatch).toEqual({
        attempted: 9, succeeded: 2, failed: 7,
        failures: [1, 2, 3, 4, 5, 6, 7].map(index => ({ index, code: 'E_BAD_INPUT' })),
      });
      const items = mode === 'raw'
        ? JSON.parse(result.content).files.map((file: any) => file.error ?? file.content ?? '')
        : [...result.content.matchAll(/<read-result index="\d+" ok="(?:true|false)">([\s\S]*?)<\/read-result>/g)].map(match => match[1]);
      expect(items).toHaveLength(9);
      for (const [index, type] of types.entries()) {
        expect(items[index + 1]).toContain(`paths[${index + 1}]`);
        expect(items[index + 1]).toContain('expected an object');
        expect(items[index + 1]).toContain(`received ${type}`);
        expect(items[index + 1]).toContain('{"path":"<file-path>"}');
        expect(items[index + 1]).not.toContain('must be a non-empty string');
      }
      expect(items[6]).toContain('`path` must be a non-empty string');
      expect(items[7]).toContain('`path` must be a non-empty string');
      expect(result.content).not.toContain(target);
      expect(result.content).not.toContain('RECOVERED-CONTENT');
      expect(fault.statAttempts).toEqual([]);
      expect(result.observations?.fileReads.map((item: any) => item.path)).toEqual(mode === 'metadata' ? [] : [valid, valid]);
      if (mode !== 'metadata') {
        expect(items[0]).toContain('VALID-SIBLING');
        expect(items[8]).toContain('VALID-SIBLING');
      }
    } finally { fault.restore(); }

    const recovered = await run(read, { paths: [{ path: target }] });
    expect(recovered.isError).toBeFalsy();
    expect(recovered.content).toContain('RECOVERED-CONTENT');
    expect(recovered.observations?.fileReads.map((item: any) => item.path)).toEqual([target]);
  });

  it.each(['text', 'metadata', 'raw'] as const)('keeps valid %s items before and after invalid inputs and missing files', async (mode) => {
    const { tools, wsDir } = await buildTools();
    const first = path.join(wsDir, 'first.txt');
    const last = path.join(wsDir, 'last.txt');
    const invalid = path.join(wsDir, 'invalid.txt');
    fs.writeFileSync(first, 'FIRST-PRESERVED\n');
    fs.writeFileSync(last, 'LAST-PRESERVED\n');
    fs.writeFileSync(invalid, 'MUST-NOT-READ\n');
    const fault = faultStatForPath(invalid, 'EACCES');
    try {
      const result = await run(getTool(tools, 'read_files'), {
        paths: [
          { path: first },
          { path: invalid, range: { unit: 'line', start: 9, end: 2 } },
          { path: 123 },
          { path: path.join(wsDir, 'missing.txt') },
          { path: last },
        ],
        ...(mode === 'metadata' ? { metadata_only: true } : {}),
        ...(mode === 'raw' ? { raw_text: true } : {}),
      });
      expect(result.isError).toBeFalsy();
      expect(result.observations?.fileReadBatch).toEqual({
        attempted: 5, succeeded: 2, failed: 3,
        failures: [{ index: 1, code: 'E_BAD_INPUT' }, { index: 2, code: 'E_BAD_INPUT' }, { index: 3, code: 'E_NOT_FOUND' }],
      });
      expect(fault.statAttempts).toEqual([]);
      expect(result.content).not.toContain('MUST-NOT-READ');
      if (mode === 'raw') {
        const files = JSON.parse(result.content).files;
        expect(files.map((file: any) => file.ok)).toEqual([true, false, false, false, true]);
        expect(files[0]).toMatchObject({ requested_path: first, content: 'FIRST-PRESERVED\n' });
        expect(files[4]).toMatchObject({ requested_path: last, content: 'LAST-PRESERVED\n' });
        expect(files[1].error).toContain('E_BAD_INPUT');
      } else {
        expect(result.content).toContain('<read-files count="5" errors="3"');
        const blocks = [...result.content.matchAll(/<read-result index="(\d+)" ok="(true|false)">([\s\S]*?)<\/read-result>/g)];
        expect(blocks.map((match) => [match[1], match[2]])).toEqual([
          ['0', 'true'], ['1', 'false'], ['2', 'false'], ['3', 'false'], ['4', 'true'],
        ]);
        expect(blocks[1][3]).toContain('start=9');
        expect(blocks[1][3]).toContain('end=2');
        if (mode === 'text') {
          expect(blocks[0][3]).toContain('FIRST-PRESERVED');
          expect(blocks[4][3]).toContain('LAST-PRESERVED');
        } else {
          expect(blocks[0][3]).toContain('total_chars="16"');
          expect(blocks[4][3]).toContain('total_chars="15"');
          expect(result.content).not.toContain('FIRST-PRESERVED');
        }
      }
      expect(result.observations?.fileReads.map((read: any) => read.path)).toEqual(mode === 'metadata' ? [] : [first, last]);
    } finally { fault.restore(); }
  });

  it.each([false, true])('reports every invalid item when the whole batch fails (raw_text=%s)', async (rawText) => {
    const { tools, wsDir } = await buildTools();
    const target = path.join(wsDir, 'invalid.txt');
    fs.writeFileSync(target, 'MUST-NOT-READ');
    const fault = faultStatForPath(target, 'EACCES');
    try {
      const result = await run(getTool(tools, 'read_files'), {
        paths: [
          { path: target, range: { unit: 'line', start: 8, end: 2 } },
          { path: target, range: null },
          {},
          null,
        ],
        raw_text: rawText,
      });
      expect(result.isError).toBe(true);
      expect(result.observations?.fileReadBatch).toEqual({
        attempted: 4, succeeded: 0, failed: 4,
        failures: [0, 1, 2, 3].map((index) => ({ index, code: 'E_BAD_INPUT' })),
      });
      expect(result.observations?.fileReads).toEqual([]);
      expect(fault.statAttempts).toEqual([]);
      if (rawText) {
        expect(JSON.parse(result.content).files.map((file: any) => file.ok)).toEqual([false, false, false, false]);
      } else {
        expect(result.content).toContain('<read-files count="4" errors="4"');
        expect(result.content.match(/ok="false"/g)).toHaveLength(4);
      }
    } finally { fault.restore(); }
  });

  it('advertises the enforced batch limit and lets callers split a larger finite set', async () => {
    const { tools, wsDir } = await buildTools();
    const read = getTool(tools, 'read_files');
    const { toToolDefinition } = await import('../../../../src/core-agent/src/tools');
    const paths = Array.from({ length: 13 }, (_, index) => ({ path: path.join(wsDir, `batch-${index}.txt`) }));
    paths.forEach((entry, index) => fs.writeFileSync(entry.path, `record-${index}`));
    const schema = toToolDefinition(read).inputSchema as any;
    expect(schema.properties.paths).toMatchObject({ maxItems: 12, description: expect.stringContaining('12') });
    const oversized = await run(read, { paths });
    expect(oversized.isError).toBe(true);
    expect(oversized.content).toContain('at most 12 files per call');
    const first = await run(read, { paths: paths.slice(0, 12) });
    const last = await run(read, { paths: paths.slice(12) });
    expect(first.observations?.fileReadBatch).toMatchObject({ succeeded: 12, failed: 0 });
    expect(last.observations?.fileReadBatch).toMatchObject({ succeeded: 1, failed: 0 });
  });

  it.each(['text', 'metadata', 'raw'] as const)('identifies malformed %s item shapes without reading them or losing valid siblings', async (mode) => {
    const { tools, wsDir } = await buildTools();
    const valid = path.join(wsDir, 'valid.txt');
    const target = path.join(wsDir, 'shape-error.txt');
    fs.writeFileSync(valid, 'VALID-SIBLING');
    fs.writeFileSync(target, 'RECOVERED-CONTENT');
    const read = getTool(tools, 'read_files');
    const shapes = [target, null, [target], 42, true];
    const types = ['string', 'null', 'array', 'number', 'boolean'];
    const fault = faultStatForPath(target, 'EACCES');
    try {
      const result = await run(read, {
        paths: [{ path: valid }, ...shapes, {}, { path: '' }, { path: valid }],
        ...(mode === 'metadata' ? { metadata_only: true } : {}),
        ...(mode === 'raw' ? { raw_text: true } : {}),
      });
      expect(result.isError).toBeFalsy();
      expect(result.observations?.fileReadBatch).toEqual({
        attempted: 9, succeeded: 2, failed: 7,
        failures: [1, 2, 3, 4, 5, 6, 7].map(index => ({ index, code: 'E_BAD_INPUT' })),
      });
      const items = mode === 'raw'
        ? JSON.parse(result.content).files.map((file: any) => file.error ?? file.content ?? '')
        : [...result.content.matchAll(/<read-result index="\d+" ok="(?:true|false)">([\s\S]*?)<\/read-result>/g)].map(match => match[1]);
      expect(items).toHaveLength(9);
      for (const [index, type] of types.entries()) {
        expect(items[index + 1]).toContain(`paths[${index + 1}]`);
        expect(items[index + 1]).toContain('expected an object');
        expect(items[index + 1]).toContain(`received ${type}`);
        expect(items[index + 1]).toContain('{"path":"<file-path>"}');
        expect(items[index + 1]).not.toContain('must be a non-empty string');
      }
      expect(items[6]).toContain('`path` must be a non-empty string');
      expect(items[7]).toContain('`path` must be a non-empty string');
      expect(result.content).not.toContain(target);
      expect(result.content).not.toContain('RECOVERED-CONTENT');
      expect(fault.statAttempts).toEqual([]);
      expect(result.observations?.fileReads.map((item: any) => item.path)).toEqual(mode === 'metadata' ? [] : [valid, valid]);
      if (mode !== 'metadata') {
        expect(items[0]).toContain('VALID-SIBLING');
        expect(items[8]).toContain('VALID-SIBLING');
      }
    } finally { fault.restore(); }

    const recovered = await run(read, { paths: [{ path: target }] });
    expect(recovered.isError).toBeFalsy();
    expect(recovered.content).toContain('RECOVERED-CONTENT');
    expect(recovered.observations?.fileReads.map((item: any) => item.path)).toEqual([target]);
  });

  it.each(['text', 'metadata', 'raw'] as const)('keeps valid %s items before and after invalid inputs and missing files', async (mode) => {
    const { tools, wsDir } = await buildTools();
    const first = path.join(wsDir, 'first.txt');
    const last = path.join(wsDir, 'last.txt');
    const invalid = path.join(wsDir, 'invalid.txt');
    fs.writeFileSync(first, 'FIRST-PRESERVED\n');
    fs.writeFileSync(last, 'LAST-PRESERVED\n');
    fs.writeFileSync(invalid, 'MUST-NOT-READ\n');
    const fault = faultStatForPath(invalid, 'EACCES');
    try {
      const result = await run(getTool(tools, 'read_files'), {
        paths: [
          { path: first },
          { path: invalid, range: { unit: 'line', start: 9, end: 2 } },
          { path: 123 },
          { path: path.join(wsDir, 'missing.txt') },
          { path: last },
        ],
        ...(mode === 'metadata' ? { metadata_only: true } : {}),
        ...(mode === 'raw' ? { raw_text: true } : {}),
      });
      expect(result.isError).toBeFalsy();
      expect(result.observations?.fileReadBatch).toEqual({
        attempted: 5, succeeded: 2, failed: 3,
        failures: [{ index: 1, code: 'E_BAD_INPUT' }, { index: 2, code: 'E_BAD_INPUT' }, { index: 3, code: 'E_NOT_FOUND' }],
      });
      expect(fault.statAttempts).toEqual([]);
      expect(result.content).not.toContain('MUST-NOT-READ');
      if (mode === 'raw') {
        const files = JSON.parse(result.content).files;
        expect(files.map((file: any) => file.ok)).toEqual([true, false, false, false, true]);
        expect(files[0]).toMatchObject({ requested_path: first, content: 'FIRST-PRESERVED\n' });
        expect(files[4]).toMatchObject({ requested_path: last, content: 'LAST-PRESERVED\n' });
        expect(files[1].error).toContain('E_BAD_INPUT');
      } else {
        expect(result.content).toContain('<read-files count="5" errors="3"');
        const blocks = [...result.content.matchAll(/<read-result index="(\d+)" ok="(true|false)">([\s\S]*?)<\/read-result>/g)];
        expect(blocks.map((match) => [match[1], match[2]])).toEqual([
          ['0', 'true'], ['1', 'false'], ['2', 'false'], ['3', 'false'], ['4', 'true'],
        ]);
        expect(blocks[1][3]).toContain('start=9');
        expect(blocks[1][3]).toContain('end=2');
        if (mode === 'text') {
          expect(blocks[0][3]).toContain('FIRST-PRESERVED');
          expect(blocks[4][3]).toContain('LAST-PRESERVED');
        } else {
          expect(blocks[0][3]).toContain('total_chars="16"');
          expect(blocks[4][3]).toContain('total_chars="15"');
          expect(result.content).not.toContain('FIRST-PRESERVED');
        }
      }
      expect(result.observations?.fileReads.map((read: any) => read.path)).toEqual(mode === 'metadata' ? [] : [first, last]);
    } finally { fault.restore(); }
  });

  it.each([false, true])('reports every invalid item when the whole batch fails (raw_text=%s)', async (rawText) => {
    const { tools, wsDir } = await buildTools();
    const target = path.join(wsDir, 'invalid.txt');
    fs.writeFileSync(target, 'MUST-NOT-READ');
    const fault = faultStatForPath(target, 'EACCES');
    try {
      const result = await run(getTool(tools, 'read_files'), {
        paths: [
          { path: target, range: { unit: 'line', start: 8, end: 2 } },
          { path: target, range: null },
          {},
          null,
        ],
        raw_text: rawText,
      });
      expect(result.isError).toBe(true);
      expect(result.observations?.fileReadBatch).toEqual({
        attempted: 4, succeeded: 0, failed: 4,
        failures: [0, 1, 2, 3].map((index) => ({ index, code: 'E_BAD_INPUT' })),
      });
      expect(result.observations?.fileReads).toEqual([]);
      expect(fault.statAttempts).toEqual([]);
      if (rawText) {
        expect(JSON.parse(result.content).files.map((file: any) => file.ok)).toEqual([false, false, false, false]);
      } else {
        expect(result.content).toContain('<read-files count="4" errors="4"');
        expect(result.content.match(/ok="false"/g)).toHaveLength(4);
      }
    } finally { fault.restore(); }
  });

  it('keeps scope rejection isolated without granting access to an invalid or outside item', async () => {
    const perm = await import('../../../../src/main/features/permissions');
    perm.setLocalExecMode('workspace_approval');
    const { tools, wsDir } = await buildTools();
    const allowed = path.join(wsDir, 'allowed.txt');
    const outside = path.join(tmpDir, 'outside.txt');
    fs.writeFileSync(allowed, 'ALLOWED-CONTENT');
    fs.writeFileSync(outside, 'OUTSIDE-CONTENT');
    const result = await run(getTool(tools, 'read_files'), {
      paths: [
        { path: allowed, range: { unit: 'line', start: 2, end: 1 } },
        { path: outside },
        { path: allowed },
      ],
    });
    expect(result.isError).toBeFalsy();
    expect(result.content).toContain('ALLOWED-CONTENT');
    expect(result.content).not.toContain('OUTSIDE-CONTENT');
    expect(result.observations?.fileReads.map((read: any) => read.path)).toEqual([allowed]);
    expect(result.observations?.fileReadBatch).toEqual({
      attempted: 3, succeeded: 1, failed: 2,
      failures: [{ index: 0, code: 'E_BAD_INPUT' }, { index: 1, code: 'E_PATH_OUT_OF_SCOPE' }],
    });
  });

  it('is the only model-visible file content/metadata reader', async () => {
    const { tools } = await buildTools();
    const names = tools.map((tool) => tool.name);
    expect(names).toContain('read_files');
    expect(names).not.toContain('read_file');
    expect(names).not.toContain('stat_file');
  });

  it('advertises and executes the same tagged range contract for every batch item', async () => {
    const { tools, wsDir } = await buildTools();
    const readFiles = getTool(tools, 'read_files');
    const { toToolDefinition } = await import('../../../../src/core-agent/src/tools');
    const definition = toToolDefinition(readFiles);
    const schema = definition.inputSchema as any;
    const itemSchema = schema.properties.paths.items;
    expect(schema.required).toEqual(['paths']);
    expect(schema.properties.metadata_only.type).toBe('boolean');
    expect(schema.properties.raw_text.type).toBe('boolean');
    expect(schema.properties.raw_text.description).toMatch(/plain[- ]text(?: files)? only/i);
    expect(schema.properties.raw_text.description).toMatch(/full text.*JSON.*files\[\]/i);
    expect(schema.properties.raw_text.description).toMatch(/file_hash.*UTF-8.*encoding.*decoded/);
    expect(schema.properties.raw_text.description).toContain('sha256:<64 lowercase hex>');
    expect(schema.properties.raw_text.description).toMatch(/omit.*range.*metadata_only/i);
    expect(schema.properties.paths.items.properties.include_revision).toMatchObject({ type: 'boolean' });
    expect(definition.description).toMatch(/ranges.*structure or samples/);
    expect(definition.description).toMatch(/PDF and Office.*raw_text is omitted/);
    expect(schema.properties.raw_text.description).not.toContain('run_program only');
    expect(itemSchema.properties).not.toHaveProperty('charStart');
    expect(itemSchema.properties).not.toHaveProperty('lineStart');
    expect(itemSchema.properties.path).toMatchObject({ type: 'string', minLength: 1 });
    expect(itemSchema.properties.range).toMatchObject({
      type: 'object',
      additionalProperties: false,
      required: ['unit', 'start', 'end'],
      properties: {
        start: { type: 'integer', minimum: 0 },
        end: { type: 'integer', minimum: 0 },
      },
    });

    const p = path.join(wsDir, 'batch-range.txt');
    fs.writeFileSync(p, 'one\ntwo\nthree\n');
    const result = await run(readFiles, {
      paths: [{ path: p, range: { unit: 'line', start: 2, end: 2 } }],
    });
    expect(result.isError).toBeFalsy();
    expect(result.content).toContain('2\ttwo');
    expect(result.content).not.toContain('1\tone');
    expect(result.observations?.fileReadBatch).toEqual({
      attempted: 1,
      succeeded: 1,
      failed: 0,
      failures: [],
    });
  });

  it('reads related slices together and keeps partial successes usable', async () => {
    const { tools, wsDir } = await buildTools();
    const first = path.join(wsDir, 'first.ts');
    const second = path.join(wsDir, 'second.ts');
    const missing = path.join(wsDir, 'missing.ts');
    fs.writeFileSync(first, 'export const first = 1;\n');
    fs.writeFileSync(second, 'export const second = 2;\n');

    const r = await run(getTool(tools, 'read_files'), {
      paths: [
        { path: first },
        { path: second, range: { unit: 'char', start: 7, end: 19 } },
        { path: missing },
      ],
    });

    expect(r.isError).toBeFalsy();
    expect(r.content).toContain('<read-files count="3" errors="1"');
    expect(r.content).toContain('export const first = 1');
    expect(r.content).toContain('const second');
    expect(r.content).toContain('E_NOT_FOUND');
    expect(r.observations?.fileReadBatch).toEqual({
      attempted: 3,
      succeeded: 2,
      failed: 1,
      failures: [{ index: 2, code: 'E_NOT_FOUND' }],
    });
  });

  it.each(['EACCES', 'EPERM'] as const)(
    'reports %s as permission denied without scanning the parent directory for renamed siblings',
    async (osCode) => {
      const { tools, wsDir } = await buildTools();
      const denied = path.join(wsDir, 'permission-denied.txt');
      fs.writeFileSync(denied, 'must not be read');
      const fault = faultStatForPath(denied, osCode);

      try {
        const result = await run(getTool(tools, 'read_files'), {
          paths: [{ path: denied }],
        });

        expect(result.isError).toBe(true);
        expect(result.content).toContain('E_PERMISSION_DENIED');
        expect(result.content).toContain(`os_code=${osCode}`);
        expect(result.content).not.toContain('E_NOT_FOUND');
        expect(result.content).not.toContain('<missing-file-recovery>');
        expect(result.content).not.toContain('<file-renamed-earlier>');
        expect(result.observations?.fileReadBatch).toEqual({
          attempted: 1,
          succeeded: 0,
          failed: 1,
          failures: [{ index: 0, code: 'E_PERMISSION_DENIED' }],
        });
        expect(fault.statAttempts).toEqual([denied]);
        expect(fault.parentReaddirAttempts).toEqual([]);
      } finally {
        fault.restore();
      }
    },
  );

  it('bounds omitted ranges to a 24K-character slice', async () => {
    const { tools, wsDir } = await buildTools();
    const large = path.join(wsDir, 'large.txt');
    fs.writeFileSync(large, 'x'.repeat(30_000));
    const r = await run(getTool(tools, 'read_files'), { paths: [{ path: large }] });
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain('covered="0-24000"');
    expect(r.content).toContain('read_status="complete"');
    expect(r.content).toContain('has_more="true"');
    expect(r.content.length).toBeLessThan(30_000);
  });

  it('returns the same exact machine-readable bulk text directly and inside run_program', async () => {
    const { tools, wsDir } = await buildTools({
      rawTextMaxBytes: 2 * 1024 * 1024,
    });
    const first = path.join(wsDir, 'day-01.jsonl');
    const second = path.join(wsDir, 'day-02.jsonl');
    const firstBody = `${Array.from({ length: 1200 }, (_, index) => JSON.stringify({ id: index, value: `第一批-${index}` })).join('\n')}\n`;
    const secondBody = `${Array.from({ length: 1200 }, (_, index) => JSON.stringify({ id: index + 1200, value: `第二批-${index}` })).join('\n')}\n`;
    expect(firstBody.length).toBeGreaterThan(24_000);
    fs.writeFileSync(first, firstBody, 'utf8');
    fs.writeFileSync(second, secondBody, 'utf8');
    const readFiles = getTool(tools, 'read_files');

    const direct = await readFiles.execute({
      paths: [{ path: first }, { path: second }],
      raw_text: true,
    }, { workingDir: wsDir, state: {} } as any);
    expect(direct.isError).toBeFalsy();

    const programmatic = await readFiles.execute({
      paths: [{ path: first }, { path: second }],
      raw_text: true,
    }, { workingDir: wsDir, state: { programmatic: true } } as any);
    expect(programmatic.isError).toBeFalsy();
    expect(programmatic.content).toBe(direct.content);
    const payload = JSON.parse(programmatic.content);
    expect(payload.files).toHaveLength(2);
    expect(payload.files[0]).toMatchObject({
      requested_path: first,
      ok: true,
      path: first,
      content: firstBody,
      total_chars: firstBody.length,
      file_hash: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
    });
    expect(payload.files[1].content).toBe(secondBody);
    expect(payload.files[0]).not.toHaveProperty('revision');
    expect(payload.files[1]).not.toHaveProperty('revision');
    expect(programmatic.content).not.toContain('<read-files');
    expect(programmatic.content).not.toContain('1\\t');
    expect(programmatic.observations?.fileReads).toHaveLength(2);
    expect(programmatic.observations?.fileReadBatch).toEqual({
      attempted: 2,
      succeeded: 2,
      failed: 0,
      failures: [],
    });

    const cap = await import('../../../../src/main/util/tool-result-cap');
    const toolResultsDir = path.join(tmpDir, 'tool-results');
    const final = cap.capToolResult('read_files', direct, {
      workingDir: wsDir,
      state: {
        [cap.TOOL_RESULT_INLINE_LEDGER_STATE_KEY]: {
          initialTokens: 1_000,
          remainingTokens: 1_000,
          perResultTokens: 1_000,
          verbatimDocumentTokens: 1_000,
        },
      },
    } as any, {
      maxInlineTokens: 1_000,
      toolResultsDir,
    });
    expect(final.persistedOutput?.ref).toMatch(/^read_files\.[a-f0-9]{64}$/);
    expect(final.content).toContain('chars omitted; full result is stored');
    expect(final.content.length).toBeLessThan(direct.content.length);
    expect(fs.readFileSync(final.persistedOutput!.path, 'utf8')).toBe(direct.content);
    expect(cap.persistToolResult(toolResultsDir, 'read_files', programmatic.content)).toBe(final.persistedOutput!.path);
  });

  it('keeps raw_text input and result limits explicit and recoverable', async () => {
    const { tools, wsDir } = await buildTools({
      rawTextMaxBytes: 180,
    });
    const source = path.join(wsDir, 'source.txt');
    fs.writeFileSync(source, 'private-value-'.repeat(20), 'utf8');
    const readFiles = getTool(tools, 'read_files');

    const incompatible = await readFiles.execute({
      paths: [{ path: source, range: { unit: 'char', start: 0, end: 10 } }],
      raw_text: true,
    }, { workingDir: wsDir, state: {} } as any);
    expect(incompatible.isError).toBe(true);
    expect(incompatible.content).toContain('E_BAD_INPUT');

    const oversized = await readFiles.execute({
      paths: [{ path: source }],
      raw_text: true,
    }, { workingDir: wsDir, state: {} } as any);
    expect(oversized.isError).toBe(true);
    expect(oversized.content).toContain('E_RAW_TEXT_LIMIT');
    expect(oversized.content).not.toContain('private-value');
  });

  it('guides raw_text document failures back to ordinary Word and PDF reads', async () => {
    const { tools, wsDir } = await buildTools();
    const word = path.join(wsDir, 'notes.docx');
    const pdf = path.join(wsDir, 'appendix.pdf');
    fs.writeFileSync(word, makeMinimalDocx({ heading: 'Notes', paragraphs: ['Quarterly Word notes'] }));
    fs.writeFileSync(pdf, makeMinimalPdf(['Quarterly PDF appendix']));
    const readFiles = getTool(tools, 'read_files');
    const paths = [{ path: word }, { path: pdf }];

    const refused = await run(readFiles, { paths, raw_text: true });
    expect(refused.isError).toBe(true);
    const { files } = JSON.parse(refused.content);
    expect(files.map((file: { requested_path: string }) => file.requested_path)).toEqual([word, pdf]);
    for (const file of files) {
      expect(file.ok).toBe(false);
      expect(file).not.toHaveProperty('content');
      expect(file.error).toMatch(/^E_RAW_TEXT_UNSUPPORTED:.*plain-text files only/i);
      expect(file.error).toMatch(/PDF and Office.*omit raw_text/i);
      expect(file.error).not.toMatch(/UTF-8.*only/i);
    }

    const recovered = await run(readFiles, { paths });
    expect(recovered.isError).toBeFalsy();
    expect(recovered.content).toContain('Quarterly Word notes');
    expect(recovered.content).toContain('Quarterly PDF appendix');
  });

  it('returns partial raw_text errors without dropping valid files', async () => {
    const { tools, wsDir } = await buildTools();
    const present = path.join(wsDir, 'present.txt');
    const missing = path.join(wsDir, 'missing.txt');
    fs.writeFileSync(present, 'usable source\n', 'utf8');

    const result = await getTool(tools, 'read_files').execute({
      paths: [{ path: present }, { path: missing }],
      raw_text: true,
    }, { workingDir: wsDir, state: {} } as any);
    expect(result.isError).toBeFalsy();
    const payload = JSON.parse(result.content);
    expect(payload.files[0]).toMatchObject({ ok: true, content: 'usable source\n' });
    expect(payload.files[1]).toMatchObject({ ok: false });
    expect(payload.files[1].error).toContain('E_NOT_FOUND');
    expect(result.observations?.fileReadBatch).toEqual({
      attempted: 2,
      succeeded: 1,
      failed: 1,
      failures: [{ index: 1, code: 'E_NOT_FOUND' }],
    });
  });

  it.each(['line', 'char'] as const)('marks a complete %s request complete even when the file continues', async (unit) => {
    const { tools, wsDir } = await buildTools();
    const file = path.join(wsDir, 'section.txt');
    fs.writeFileSync(file, 'first\nsecond\nthird');
    const range = unit === 'line' ? { unit, start: 1, end: 2 } : { unit, start: 0, end: 12 };
    const result = await run(getTool(tools, 'read_files'), { paths: [{ path: file, range }] });
    expect(result.isError).toBeFalsy();
    expect(result.content).toContain('request_complete="true"');
    expect(result.content).toContain('has_more="true"');
    expect(result.content).not.toContain('remaining_request_range=');
    expect(result.content).toContain('second');
    expect(result.content).not.toContain('third');
  });

  it.each([
    { body: '', range: { unit: 'line', start: 1, end: 35 } },
    { body: 'last', range: { unit: 'line', start: 1, end: 35 } },
    { body: 'last', range: { unit: 'char', start: 1, end: 100 } },
    { body: 'last', range: { unit: 'line', start: 20, end: 35 } },
  ])('treats EOF as completion rather than budget truncation: $range', async ({ body, range }) => {
    const { tools, wsDir } = await buildTools();
    const file = path.join(wsDir, 'end.txt');
    fs.writeFileSync(file, body);
    const result = await run(getTool(tools, 'read_files'), { paths: [{ path: file, range }] });
    expect(result.isError).toBeFalsy();
    expect(result.content).toContain('read_status="complete"');
    expect(result.content).toContain('request_complete="true"');
    expect(result.content).toContain('has_more="false"');
    expect(result.content).not.toContain('remaining_request_range=');
  });

  it('distinguishes unread text from a partial page and a genuinely empty file in one batch', async () => {
    const { tools, wsDir } = await buildTools();
    const first = path.join(wsDir, 'first.txt');
    const deferred = path.join(wsDir, 'deferred.txt');
    const empty = path.join(wsDir, 'empty.txt');
    fs.writeFileSync(first, '甲'.repeat(3000));
    fs.writeFileSync(deferred, '乙'.repeat(1000));
    fs.writeFileSync(empty, '');
    const cap = await import('../../../../src/main/util/tool-result-cap');
    const ctx = { workingDir: wsDir, state: {
      [cap.TOOL_RESULT_INLINE_LEDGER_STATE_KEY]: {
        initialTokens: 900, remainingTokens: 900, perResultTokens: 900,
      },
    } };
    const read = getTool(tools, 'read_files');
    const result = await read.execute({ paths: [
      { path: first },
      { path: deferred, range: { unit: 'char', start: 2, end: 902 } },
      { path: empty },
    ] }, ctx);
    const pages = [...result.content.matchAll(/<file ([^\n]*)>\n([\s\S]*?)\n<\/file>/g)];
    expect(pages).toHaveLength(3);
    const [partialPage, unreadPage, emptyPage] = pages;
    expect(partialPage[2]).toContain('甲');
    expect(unreadPage[2]).toBe('');
    const continuation = /remaining_request_range="char:(\d+)-(\d+)"/.exec(unreadPage[1]);
    expect(continuation?.slice(1)).toEqual(['2', '902']);
    expect(emptyPage[2]).toBe('');
    expect(emptyPage[1]).toContain('covered="0-0"');
    expect(emptyPage[1]).not.toContain('remaining_request_range=');
    expect(result.content).toContain('<read-result index="1" ok="true">');
    expect(result.observations?.fileReadBatch).toMatchObject({ attempted: 3, succeeded: 3, failed: 0 });
    expect(result.observations?.fileReads?.map(({ path }) => path)).toEqual([first, empty]);
    expect(pages.map(([, header]) => /read_status="([^"]+)"/.exec(header)?.[1]))
      .toEqual(['partial', 'unread', 'complete']);

    const admitted = cap.capToolResult('read_files', result, ctx, {
      maxInlineTokens: 900, toolResultsDir: path.join(tmpDir, 'tool-results'),
    });
    expect(admitted.content).toBe(result.content);
    expect(admitted.persistedOutput).toBeUndefined();
    const next = await run(read, { paths: [{ path: deferred, range: {
      unit: 'char', start: Number(continuation![1]), end: Number(continuation![2]),
    } }] });
    expect(next.content).toContain('read_status="complete"');
    expect(next.content).toContain('covered="2-902"');
    expect(/<file [^\n]*>\n([\s\S]*?)\n<\/file>/.exec(next.content)?.[1]).toBe(`1\t${'乙'.repeat(900)}`);
  });

  it.each(['line', 'char'] as const)('resumes a budget-clipped %s request exactly without reading beyond it', async (unit) => {
    const { tools, wsDir } = await buildTools();
    const file = path.join(wsDir, 'clipped.txt');
    const wanted = '请求内容'.repeat(300);
    const body = `before\n${wanted}\nAFTER-REQUEST`;
    fs.writeFileSync(file, body);
    const cap = await import('../../../../src/main/util/tool-result-cap');
    const ctx = { workingDir: wsDir, state: {
      [cap.TOOL_RESULT_INLINE_LEDGER_STATE_KEY]: {
        initialTokens: 900, remainingTokens: 900, perResultTokens: 900,
      },
    } } as any;
    const readFiles = getTool(tools, 'read_files');
    const range = unit === 'line' ? { unit, start: 2, end: 2 } : { unit, start: 7, end: 1207 };
    const first = await readFiles.execute({ paths: [{ path: file, range }] }, ctx);
    expect(first.isError).toBeFalsy();
    expect(first.content).toContain('request_complete="false"');
    const remainder = /remaining_request_range="char:(\d+)-(\d+)"/.exec(first.content);
    expect(remainder).not.toBeNull();
    const start = Number(remainder![1]);
    expect(start).toBeGreaterThan(7);
    expect(start).toBeLessThan(1207);
    expect(Number(remainder![2])).toBe(1207);
    const bounded = cap.capToolResult('read_files', first, ctx, {
      maxInlineTokens: 900, toolResultsDir: path.join(tmpDir, 'tool-results'),
    });
    expect(bounded.content).toBe(first.content);
    expect(bounded.persistedOutput).toBeUndefined();
    const next = await run(readFiles, { paths: [{ path: file, range: { unit: 'char', start, end: 1207 } }] });
    expect(next.content).toContain('request_complete="true"');
    expect(next.content).not.toContain('remaining_request_range=');
    const plain = (content: string) => /<file [^\n]*>\n([\s\S]*?)\n<\/file>/.exec(content)![1].replace(/^\d+\t/gm, '');
    expect(plain(first.content) + plain(next.content)).toBe(wanted);
    expect(first.content + next.content).not.toContain('AFTER-REQUEST');
    expect(fs.readFileSync(file, 'utf8')).toBe(body);
  });

  it('pages and resumes a real >4 MiB UTF-8 file through the model-visible contract', async () => {
    const { tools, wsDir } = await buildTools();
    const readFiles = getTool(tools, 'read_files');
    const large = path.join(wsDir, 'large-streamed.log');
    const firstPage = `${'a'.repeat(23_990)}0123456789`;
    const secondPageMarker = '第二页开始🙂';
    const targetLine = '需要按行读取的目标';
    const body = `${firstPage}${secondPageMarker}\n${targetLine}\n${'z'.repeat(4_500_000)}`;
    fs.writeFileSync(large, body, 'utf8');
    expect(fs.statSync(large).size).toBeGreaterThan(4 * 1024 * 1024);

    const first = await run(readFiles, { paths: [{ path: large }] });
    expect(first.isError).toBeFalsy();
    expect(first.content).toContain('covered="0-24000"');
    expect(first.content).toContain('request_complete="true"');
    expect(first.content).not.toContain('remaining_request_range=');
    expect(first.content).toContain('has_more="true"');
    expect(first.content).toContain('next_range="char:24000-48000"');
    expect(first.content).not.toContain(secondPageMarker);
    expect(first.content.length).toBeLessThan(30_000);

    const firstHash = /file_hash="([^"]+)"/.exec(first.content)?.[1];
    expect(firstHash).toMatch(/^sha256:[a-f0-9]{64}$/);
    const second = await run(readFiles, {
      paths: [{ path: large, range: { unit: 'char', start: 24_000, end: 48_000 } }],
    });
    expect(second.isError).toBeFalsy();
    expect(second.content).toContain('covered="24000-48000"');
    expect(second.content).toContain(secondPageMarker);
    expect(second.content).toContain(`file_hash="${firstHash}"`);
    expect(second.content.length).toBeLessThan(30_000);

    const line = await run(readFiles, {
      paths: [{ path: large, range: { unit: 'line', start: 2, end: 2 } }],
    });
    expect(line.isError).toBeFalsy();
    expect(line.content).toContain(`2\t${targetLine}`);
    expect(line.content).not.toContain('zzzzz');
    expect(line.content.length).toBeLessThan(2_000);
  });

  it('uses the current round token budget and returns a resumable prefix without Result Store spill', async () => {
    const { tools, wsDir } = await buildTools();
    const large = path.join(wsDir, 'large-cjk.txt');
    fs.writeFileSync(large, '需要继续读取的大文件内容。'.repeat(4_000));
    const cap = await import('../../../../src/main/util/tool-result-cap');
    const ledger = {
      initialTokens: 900,
      remainingTokens: 900,
      perResultTokens: 900,
      verbatimDocumentTokens: 900,
    };
    const ctx = {
      workingDir: wsDir,
      signal: undefined,
      state: { [cap.TOOL_RESULT_INLINE_LEDGER_STATE_KEY]: ledger },
    } as any;

    const raw = await getTool(tools, 'read_files').execute({ paths: [{ path: large }] }, ctx);
    expect(raw.content).toContain('request_complete="false"');
    expect(raw.content).toMatch(/remaining_request_range="char:\d+-24000"/);
    expect(raw.content).toContain('has_more="true"');
    expect(raw.content).toMatch(/next_range="char:\d+-\d+"/);
    const final = cap.capToolResult('read_files', raw, ctx, {
      maxInlineTokens: cap.DEFAULT_INLINE_RESULT_TOKENS,
      toolResultsDir: path.join(tmpDir, 'tool-results'),
    });
    expect(final.persistedOutput).toBeUndefined();
    expect(final.content).toBe(raw.content);

    const continuation = /next_range="char:(\d+)-(\d+)"/.exec(raw.content);
    expect(continuation).toBeTruthy();
    const continuationStart = Number(continuation![1]);
    const continuationEnd = Number(continuation![2]);
    const nextCtx = {
      ...ctx,
      state: {
        [cap.TOOL_RESULT_INLINE_LEDGER_STATE_KEY]: {
          initialTokens: 900,
          remainingTokens: 900,
          perResultTokens: 900,
          verbatimDocumentTokens: 900,
        },
      },
    } as any;
    const next = await getTool(tools, 'read_files').execute({
      paths: [{
        path: large,
        range: { unit: 'char', start: continuationStart, end: continuationEnd },
      }],
    }, nextCtx);
    expect(next.isError).toBeFalsy();
    expect(next.content).toContain(`covered="${continuationStart}-`);
  });

  it('pages dense numeric data within budget and reconstructs the original without gaps', async () => {
    const { tools, wsDir } = await buildTools();
    const file = path.join(wsDir, 'records.csv');
    const body = 'record_id,quantity,price\n' + Array.from({ length: 300 }, (_, i) => (
      `REC-${String(i).padStart(5, '0')},${i % 10},12.75\n`
    )).join('');
    fs.writeFileSync(file, body);
    const cap = await import('../../../../src/main/util/tool-result-cap');
    const readFiles = getTool(tools, 'read_files');
    let offset = 0;
    let reconstructed = '';
    for (let page = 0; offset < body.length && page < 20; page++) {
      const ctx = { workingDir: wsDir, state: {
        [cap.TOOL_RESULT_INLINE_LEDGER_STATE_KEY]: {
          initialTokens: 1600, remainingTokens: 1600, perResultTokens: 1600,
        },
      } } as any;
      const raw = await readFiles.execute({ paths: [{
        path: file,
        ...(offset ? { range: { unit: 'char', start: offset, end: body.length } } : {}),
      }] }, ctx);
      expect(raw.isError).toBeFalsy();
      const covered = /covered="(\d+)-(\d+)"/.exec(raw.content)!;
      expect(Number(covered[1])).toBe(offset);
      const end = Number(covered[2]);
      expect(end).toBeGreaterThan(offset);
      const numbered = /<file [^\n]*>\n([\s\S]*?)\n<\/file>/.exec(raw.content)![1];
      const slice = numbered.replace(/^\d+\t/gm, '');
      expect(slice).toBe(body.slice(offset, end));
      // Independent o200k calibration: each complete data row costs 11 tokens
      // before the reader adds line numbers and metadata. A 1600-token page
      // must not contain hundreds of such rows under a chars/4 estimate.
      expect(slice.split('\n').length - 1).toBeLessThanOrEqual(Math.floor(1600 / 11));
      const bounded = cap.capToolResult('read_files', raw, ctx, {
        maxInlineTokens: 1600, toolResultsDir: path.join(tmpDir, 'tool-results'),
      });
      expect(bounded.persistedOutput).toBeUndefined();
      expect(bounded.content).toBe(raw.content);
      reconstructed += slice;
      offset = end;
      if (end < body.length) expect(raw.content).toContain(`next_range="char:${end}-`);
      else expect(raw.content).toContain('has_more="false"');
    }
    expect(reconstructed).toBe(body);
    expect(fs.readFileSync(file, 'utf8')).toBe(body);
  });

  it.each([false, true])('keeps parallel read pages independent with ample headroom (Skill: %s)', async (skill) => {
    const { tools, wsDir } = await buildTools();
    const cap = await import('../../../../src/main/util/tool-result-cap');
    const { calculateToolResultInlineBudget } = await import('../../../../src/core-agent/src/agent/runner');
    const count = skill ? 2 : 3;
    const bodies = Array.from({ length: count }, (_, i) => String.fromCharCode(97 + i).repeat(skill ? 80_000 : 28_000));
    const files = bodies.map((body, i) => {
      const file = path.join(wsDir, `source-${i}`, skill ? 'SKILL.md' : 'report.txt');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, body);
      return file;
    });
    const headroom = calculateToolResultInlineBudget({
      requestTokensBeforeResults: 2_000, usableInputTokens: 120_000, toolCallCount: count,
    });
    const ctx = { workingDir: wsDir, state: {
      [cap.TOOL_RESULT_INLINE_LEDGER_STATE_KEY]: {
        initialTokens: headroom, remainingTokens: headroom,
        perResultTokens: 10_000, verbatimDocumentTokens: 25_000,
      },
    } };
    const readFiles = getTool(tools, 'read_files');
    const results = await Promise.all(files.map(async (file, i) => {
      const raw = await readFiles.execute({ paths: [{
        path: file, range: { unit: 'char', start: 0, end: bodies[i].length },
      }] }, ctx);
      return cap.capToolResult('read_files', raw, ctx, {
        maxInlineTokens: 10_000, toolResultsDir: path.join(tmpDir, 'parallel-results'),
      });
    }));
    for (let i = 0; i < count; i++) {
      expect(results[i].persistedOutput).toBeUndefined();
      expect(results[i].isError).toBeFalsy();
      expect(results[i].content).toContain(bodies[i]);
      expect(results[i].content).toContain('request_complete="true"');
      expect(cap.estimateToolResultTokens(results[i].content)).toBeLessThanOrEqual(skill ? 25_000 : 10_000);
    }
  });

  it.each(['SKILL.md', 'references/guide.md'])(
    'keeps a 16K Skill document complete through read and final admission (%s)', async (relativePath) => {
      const { tools, wsDir } = await buildTools();
      const root = path.join(wsDir, 'large-skill');
      const file = path.join(root, relativePath);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(path.join(root, 'SKILL.md'), '---\nname: Large Skill\n---\nRead references/guide.md.\n');
      const body = `---\nname: Large Skill\n---\n${'x'.repeat(64_000)}\nCRITICAL-END-RULE\n`;
      fs.writeFileSync(file, body);
      const cap = await import('../../../../src/main/util/tool-result-cap');
      const policy = await import('../../../../src/core-agent/src/agent/context-budget');
      const ctx = { workingDir: wsDir, state: {
        [cap.TOOL_RESULT_INLINE_LEDGER_STATE_KEY]: {
          initialTokens: 60_000, remainingTokens: 60_000,
          perResultTokens: policy.MAX_PER_RESULT_INLINE_TOKENS,
          verbatimDocumentTokens: policy.MAX_VERBATIM_DOCUMENT_INLINE_TOKENS,
        },
      } };
      const raw = await getTool(tools, 'read_files').execute({ paths: [{ path: file }] }, ctx);
      expect(raw.verbatimDocument).toBe(true);
      expect(cap.estimateToolResultTokens(raw.content)).toBeGreaterThan(12_500);
      const result = cap.capToolResult('read_files', raw, ctx, {
        maxInlineTokens: cap.DEFAULT_INLINE_RESULT_TOKENS,
        toolResultsDir: path.join(tmpDir, 'fixed-budget-results'),
      });
      expect(result.persistedOutput).toBeUndefined();
      expect(result.content).toBe(raw.content);
      expect(result.content).toContain('CRITICAL-END-RULE');
      expect(result.content).toContain('x'.repeat(64_000));
    },
  );

  it.each([
    ['50K-token ASCII long line', 'x'.repeat(200_000)],
    ['CJK and emoji', '读完🙂ab\n'.repeat(5_000)],
  ])('pages an oversized Skill without losing content: %s', async (_label, body) => {
    const { tools, wsDir } = await buildTools();
    const file = path.join(wsDir, 'paged', 'SKILL.md');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body);
    const cap = await import('../../../../src/main/util/tool-result-cap');
    let offset = 0;
    let reconstructed = '';
    let range: { unit: string; start: number; end: number } | undefined;
    for (let page = 0; offset < body.length && page < 30; page++) {
      const ctx = { workingDir: wsDir, state: {
        [cap.TOOL_RESULT_INLINE_LEDGER_STATE_KEY]: {
          initialTokens: 60_000, remainingTokens: 60_000,
          perResultTokens: 10_000, verbatimDocumentTokens: 25_000,
        },
      } };
      const raw = await getTool(tools, 'read_files').execute({ paths: [{ path: file, ...(range ? { range } : {}) }] }, ctx);
      expect(raw.isError, raw.content).toBeFalsy();
      expect(raw.verbatimDocument).toBe(true);
      expect(cap.estimateToolResultTokens(raw.content)).toBeLessThanOrEqual(25_000);
      const covered = /covered="(\d+)-(\d+)"/.exec(raw.content)!;
      const end = Number(covered[2]);
      expect(Number(covered[1])).toBe(offset);
      expect(end).toBeGreaterThan(offset);
      const slice = /<file [^\n]*>\n([\s\S]*?)\n<\/file>/.exec(raw.content)![1].replace(/^\d+\t/gm, '');
      expect(slice).toBe(body.slice(offset, end));
      expect(Buffer.from(slice).toString('utf8')).toBe(slice);
      expect(raw.observations.fileReads[0].charRange).toEqual([offset, end]);
      const requestedEnd = range?.end ?? body.length;
      expect(raw.content).toContain(`request_complete="${end === requestedEnd}"`);
      if (end < requestedEnd) expect(raw.content).toContain(`remaining_request_range="char:${end}-${requestedEnd}"`);
      const admitted = cap.capToolResult('read_files', raw, ctx, {
        maxInlineTokens: 10_000, toolResultsDir: path.join(tmpDir, 'paged-results'),
      });
      expect(admitted.persistedOutput).toBeUndefined();
      expect(admitted.content).toBe(raw.content);
      reconstructed += slice;
      offset = end;
      if (end < body.length) {
        const next = /next_range="char:(\d+)-(\d+)"/.exec(raw.content)!;
        range = { unit: 'char', start: Number(next[1]), end: Number(next[2]) };
      } else expect(raw.content).toContain('has_more="false"');
    }
    expect(reconstructed).toBe(body);
    expect(fs.readFileSync(file, 'utf8')).toBe(body);
  });

  it.each([['Skill', false], ['Skill', true], ['ordinary', true]] as const)(
    'bounds %s preparation for million-character input (line request=%s)', async (kind, lineRequest) => {
    const prepared: Array<{ chars: number; requestedEnd?: number }> = [];
    vi.doMock('../../../../src/main/features/file_indexer', async (importOriginal) => {
      const actual = await importOriginal<typeof import('../../../../src/main/features/file_indexer')>();
      return { ...actual, readRange: async (...args: Parameters<typeof actual.readRange>) => {
        const result = await actual.readRange(...args);
        prepared.push({ chars: result.content.length, requestedEnd: result.requestedCharEnd });
        return result;
      } };
    });
    const { tools, wsDir } = await buildTools();
    const file = path.join(wsDir, kind === 'Skill' ? 'SKILL.md' : 'ordinary.txt');
    const line = 'x'.repeat(1_000_000);
    const body = `head\n${line}\nTAIL`;
    fs.writeFileSync(file, body);
    const cap = await import('../../../../src/main/util/tool-result-cap');
    const ceiling = kind === 'Skill' ? 25_000 : 10_000;
    const ctx = { workingDir: wsDir, state: {
      [cap.TOOL_RESULT_INLINE_LEDGER_STATE_KEY]: {
        initialTokens: 60_000, remainingTokens: 60_000,
        perResultTokens: 10_000, verbatimDocumentTokens: 25_000,
      },
    } };
    const raw = await getTool(tools, 'read_files').execute({ paths: [{
      path: file, ...(lineRequest ? { range: { unit: 'line', start: 2, end: 2 } } : {}),
    }] }, ctx);
    expect(prepared).toHaveLength(1);
    expect(prepared[0].chars).toBeLessThanOrEqual(kind === 'Skill' ? 100_000 : 40_000);
    const start = lineRequest ? 5 : 0;
    const requestedEnd = lineRequest ? 1_000_005 : body.length;
    expect(prepared[0].requestedEnd).toBe(requestedEnd);
    const covered = /covered="(\d+)-(\d+)"/.exec(raw.content)!;
    expect(Number(covered[1])).toBe(start);
    const end = Number(covered[2]);
    expect(end).toBeGreaterThan(start);
    expect(raw.content).toContain('request_complete="false"');
    expect(raw.content).toContain(`remaining_request_range="char:${end}-${requestedEnd}"`);
    const returned = /<file [^\n]*>\n([\s\S]*?)\n<\/file>/.exec(raw.content)![1].replace(/^\d+\t/gm, '');
    expect(returned).toBe(body.slice(start, end));
    expect(cap.estimateToolResultTokens(raw.content)).toBeLessThanOrEqual(ceiling);
    const admitted = cap.capToolResult('read_files', raw, ctx, {
      maxInlineTokens: 10_000, toolResultsDir: path.join(tmpDir, 'bounded-line-results'),
    });
    expect(admitted.persistedOutput).toBeUndefined();
    expect(admitted.content).toBe(raw.content);
  });

  it.each([3_000, 400, 0])('includes bound Skill preludes in the remaining %i-token allowance', async (remainingTokens) => {
    const { wsDir } = await buildTools();
    const root = path.join(wsDir, 'bounded-skill');
    fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
    const entry = path.join(root, 'SKILL.md');
    const body = 'header\n' + '🙂'.repeat(20_000) + '\nlast rule';
    fs.writeFileSync(entry, body);
    const prelude = 'Host context. '.repeat(300);
    const mod = await import('../../../../src/main/model/core-agent/file-tools');
    const onSkillInvoked = vi.fn();
    const tools = mod.createFileTools({ userId: UID, onSkillInvoked,
      skillRuntimeBindings: new Map([['bounded', {
        id: 'bounded', name: 'bounded', source: 'custom', root, entry, entryReadPrelude: prelude,
      }]]),
    });
    const cap = await import('../../../../src/main/util/tool-result-cap');
    const ctx = { workingDir: wsDir, state: {
      readFileState: new Map(),
      [cap.TOOL_RESULT_INLINE_LEDGER_STATE_KEY]: {
        initialTokens: 60_000, remainingTokens, perResultTokens: 10_000, verbatimDocumentTokens: 25_000,
      },
    } };
    const raw = await getTool(tools, 'read_files').execute({ paths: [{
      path: '@skill/bounded', range: { unit: 'line', start: 2, end: 2 },
    }] }, ctx);
    if (remainingTokens === 0) {
      expect(raw.isError).toBe(true);
      expect(raw.content).toContain('E_READ_BUDGET');
      expect(raw.content).not.toContain('<file ');
      expect(raw.observations.fileReads).toEqual([]);
      expect(onSkillInvoked).not.toHaveBeenCalled();
    } else if (remainingTokens === 400) {
      expect(raw.isError).toBeFalsy();
      expect(raw.content).toContain('covered="7-7"');
      expect(raw.content).toContain('request_complete="false"');
      expect(raw.content).toContain(`remaining_request_range="char:7-${body.indexOf('\nlast')}"`);
      expect(raw.content).not.toContain(prelude.trim());
      expect(raw.observations.fileReads).toEqual([]);
      expect(onSkillInvoked).not.toHaveBeenCalled();
    } else {
      expect(raw.isError).toBeFalsy();
      expect(raw.content).toContain(prelude.trim());
      expect(cap.estimateToolResultTokens(raw.content)).toBeLessThanOrEqual(remainingTokens);
      const [start, end] = raw.observations.fileReads[0].charRange;
      expect(start).toBe('header\n'.length);
      expect(end).toBeGreaterThan(start);
      expect((end - start) % 2).toBe(0);
      expect(raw.content).toContain('request_complete="false"');
      expect(raw.content).toContain(`remaining_request_range="char:${end}-${body.indexOf('\nlast')}"`);
      expect(onSkillInvoked).toHaveBeenCalledWith('bounded', 'A.custom', 'read_file');
    }
    expect(ctx.state.readFileState.has(entry)).toBe(remainingTokens >= 1_000);
    const admitted = cap.capToolResult('read_files', raw, ctx, {
      maxInlineTokens: 10_000, toolResultsDir: path.join(tmpDir, 'bounded-results'),
    });
    expect(admitted.persistedOutput).toBeUndefined();
    expect(admitted.content).toBe(raw.content);
  });

  it('preserves exact raw Skill text and lets final admission persist the complete JSON', async () => {
    const { tools, wsDir } = await buildTools();
    const file = path.join(wsDir, 'raw-skill', 'SKILL.md');
    const body = 'Skill instructions\n' + 'x'.repeat(120_000) + '\nEND-RULE';
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body);
    const cap = await import('../../../../src/main/util/tool-result-cap');
    const ctx = { workingDir: wsDir, state: {
      [cap.TOOL_RESULT_INLINE_LEDGER_STATE_KEY]: {
        initialTokens: 60_000, remainingTokens: 60_000,
        perResultTokens: 10_000, verbatimDocumentTokens: 25_000,
      },
    } };
    const raw = await getTool(tools, 'read_files').execute({ paths: [{ path: file }], raw_text: true }, ctx);
    expect(JSON.parse(raw.content).files[0].content).toBe(body);
    const admitted = cap.capToolResult('read_files', raw, ctx, {
      maxInlineTokens: 10_000, toolResultsDir: path.join(tmpDir, 'raw-skill-results'),
    });
    expect(admitted.persistedOutput).toBeDefined();
    expect(fs.readFileSync(admitted.persistedOutput!.path, 'utf8')).toBe(raw.content);
  });

  it.each([
    ['Skill', false, 25_000],
    ['Skill', true, 25_000],
    ['ordinary', false, 10_000],
    ['ordinary', true, 10_000],
  ] as const)('spends the %s batch allowance in request order (overflow=%s)', async (kind, overflow, ceiling) => {
    // Complete the second read first: preparation must stay concurrent while
    // delivery priority follows the request, not I/O completion order.
    let started = 0;
    const completed: number[] = [];
    let releaseFirst!: () => void;
    const secondFinished = new Promise<void>(resolve => { releaseFirst = resolve; });
    vi.doMock('../../../../src/main/features/file_indexer', async (importOriginal) => {
      const actual = await importOriginal<typeof import('../../../../src/main/features/file_indexer')>();
      return { ...actual, readRange: async (...args: Parameters<typeof actual.readRange>) => {
        const index = started++;
        if (index === 0) await secondFinished;
        const result = await actual.readRange(...args);
        completed.push(index);
        if (index === 1) releaseFirst();
        return result;
      } };
    });
    const { tools, wsDir } = await buildTools();
    const bodies = [kind === 'Skill' ? 'a'.repeat(80_000) : '中'.repeat(5_200),
      'b'.repeat(overflow ? 24_000 : 4_000)];
    const files = bodies.map((body, index) => {
      const file = kind === 'Skill'
        ? path.join(wsDir, `ordered-${index}`, 'SKILL.md')
        : path.join(wsDir, `ordered-${index}.txt`);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, body);
      return file;
    });
    const cap = await import('../../../../src/main/util/tool-result-cap');
    const makeContext = () => ({ workingDir: wsDir, state: {
      [cap.TOOL_RESULT_INLINE_LEDGER_STATE_KEY]: {
        initialTokens: 60_000, remainingTokens: 60_000,
        perResultTokens: 10_000, verbatimDocumentTokens: 25_000,
      },
    } });
    const ctx = makeContext();
    const reader = getTool(tools, 'read_files');
    const raw = await reader.execute({ paths: files.map(path => ({ path })) }, ctx);
    expect(started).toBe(2);
    expect(completed).toEqual([1, 0]);
    const pages = [...raw.content.matchAll(/<file ([^\n]*)>\n([\s\S]*?)\n<\/file>/g)];
    expect(pages).toHaveLength(2);
    // A 20K Skill followed by 1K fits the 25K batch. The first page must
    // remain whole, even though it exceeds half the batch allowance.
    expect(pages[0][2].replace(/^\d+\t/gm, '').length).toBe(bodies[0].length);
    expect(pages[0][2].replace(/^\d+\t/gm, '')).toBe(bodies[0]);
    expect(pages[0][1]).toContain('request_complete="true"');
    const secondSlice = pages[1][2].replace(/^\d+\t/gm, '');
    expect(secondSlice).toBe(bodies[1].slice(0, secondSlice.length));
    expect(secondSlice.length).toBeGreaterThan(0);
    expect(pages[1][1]).toContain(`request_complete="${!overflow}"`);
    expect(raw.observations.fileReads.map((read: { charRange: number[] }) => read.charRange))
      .toEqual([[0, bodies[0].length], [0, secondSlice.length]]);
    expect(cap.estimateToolResultTokens(raw.content)).toBeLessThanOrEqual(ceiling);
    const admitted = cap.capToolResult('read_files', raw, ctx, {
      maxInlineTokens: 10_000, toolResultsDir: path.join(tmpDir, 'ordered-results'),
    });
    expect(admitted.persistedOutput).toBeUndefined();
    expect(admitted.content).toBe(raw.content);
    if (overflow) {
      expect(cap.estimateToolResultTokens(raw.content)).toBeGreaterThan(ceiling * 0.95);
      expect(secondSlice.length).toBeLessThan(bodies[1].length);
      const remaining = /remaining_request_range="char:(\d+)-(\d+)"/.exec(pages[1][1])!;
      expect(remaining.slice(1).map(Number)).toEqual([secondSlice.length, bodies[1].length]);
      const resumed = await reader.execute({ paths: [{ path: files[1], range: {
        unit: 'char', start: Number(remaining[1]), end: Number(remaining[2]),
      } }] }, makeContext());
      const resumedBody = /<file [^\n]*>\n([\s\S]*?)\n<\/file>/.exec(resumed.content)![1].replace(/^\d+\t/gm, '');
      expect(secondSlice + resumedBody).toBe(bodies[1]);
      expect(resumed.content).toContain('request_complete="true"');
    } else {
      expect(secondSlice).toBe(bodies[1]);
      expect(raw.content).not.toContain('remaining_request_range=');
    }
  });

  it('shares one bounded allowance across Skill and ordinary files in a batch', async () => {
    const { tools, wsDir } = await buildTools();
    const ordinaryFile = path.join(wsDir, 'ordinary.md');
    fs.writeFileSync(ordinaryFile, 'ordinary notes\n');
    const readFiles = getTool(tools, 'read_files');
    const skillFiles = Array.from({ length: 5 }, (_, index) => {
      const file = path.join(wsDir, `batch-skill-${index}`, 'SKILL.md');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `---\nname: Batch ${index}\n---\n${'x'.repeat(30_000)}\nEND-SKILL-${index}\n`);
      return file;
    });
    const referenceFile = path.join(wsDir, 'reference-skill', 'references', 'nested', 'details.md');
    fs.mkdirSync(path.dirname(referenceFile), { recursive: true });
    fs.writeFileSync(path.join(wsDir, 'reference-skill', 'SKILL.md'), '---\nname: Reference skill\n---\nBody\n');
    fs.writeFileSync(referenceFile, `${'r'.repeat(30_000)}\nEND-NESTED-REFERENCE\n`);

    const cap = await import('../../../../src/main/util/tool-result-cap');
    const readFileState = new Map();
    const ctx = { workingDir: wsDir, state: {
      readFileState,
      [cap.TOOL_RESULT_INLINE_LEDGER_STATE_KEY]: {
        initialTokens: 60_000, remainingTokens: 60_000,
        perResultTokens: 10_000, verbatimDocumentTokens: 25_000,
      },
    } };
    const withSkill = await readFiles.execute({
      paths: [...skillFiles.map((path) => ({ path })), { path: referenceFile }, { path: ordinaryFile }],
    }, ctx);
    expect(withSkill.verbatimDocument).toBe(true);
    for (let index = 0; index < 3; index++) expect(withSkill.content).toContain(`END-SKILL-${index}`);
    expect(withSkill.content).not.toContain('END-SKILL-3');
    expect(withSkill.content.match(/request_complete="false"/g)).toHaveLength(3);
    expect(withSkill.content.match(/covered="0-0"/g)).toHaveLength(2);
    expect(withSkill.observations.fileReads.map((read: { path: string }) => read.path))
      .toEqual([...skillFiles.slice(0, 4), ordinaryFile]);
    expect([...readFileState.keys()]).toEqual([...skillFiles.slice(0, 4), ordinaryFile]);
    expect(withSkill.content).toContain('ordinary notes');
    expect(withSkill.content).not.toContain('END-SKILL-4');
    expect(withSkill.content).not.toContain('END-NESTED-REFERENCE');
    expect(cap.estimateToolResultTokens(withSkill.content)).toBeLessThanOrEqual(25_000);
    const admitted = cap.capToolResult('read_files', withSkill, ctx, {
      maxInlineTokens: 10_000, toolResultsDir: path.join(tmpDir, 'batch-results'),
    });
    expect(admitted.persistedOutput).toBeUndefined();
    expect(admitted.content).toBe(withSkill.content);

    const ordinaryOnly = await run(readFiles, { paths: [{ path: ordinaryFile }] });
    expect(ordinaryOnly.verbatimDocument).toBeUndefined();
  });
});

describe('file-tools › read_files encoding', () => {
  // These strings were confirmed word for word with the requester. A change is a
  // model-facing change, so these are exact on purpose.
  const READ_NOTE = '<text-encoding-recovery>\nThis file is not valid UTF-8, so the text below may be garbled. Do not infer meaning from garbled text. Read it again with `encoding` set to a likely encoding such as gb18030, big5, shift_jis or utf-16le, and check that the result reads correctly. If none works and most of the text below reads correctly, work from it and tell the user which parts are unreadable. Otherwise tell the user the file could not be decoded.\n</text-encoding-recovery>';
  const RAW_NOTE = '<text-encoding-recovery>\nThis file is not valid UTF-8. Read it again with `encoding` set to a likely encoding such as gb18030, big5, shift_jis or utf-16le, and check that the result reads correctly. If none works, read it without raw_text to see whether most of it is readable; if not, tell the user the file could not be decoded.\n</text-encoding-recovery>';
  // Written out by hand so the oracle does not depend on the decoder: 中文,AB\n
  const GBK = Buffer.from([0xD6, 0xD0, 0xCE, 0xC4, 0x2C, 0x41, 0x42, 0x0A]);
  const GBK_TEXT = '中文,AB\n';
  const INVALID_GB18030 = Buffer.from([0xFF, 0xFF]);
  const plain = (content: string) => /<file [^\n]*>\n([\s\S]*?)\n<\/file>/.exec(content)![1].replace(/^\d+\t/gm, '');
  const blocks = (content: string) => [...content.matchAll(/<read-result index="\d+" ok="(?:true|false)">[\s\S]*?<\/read-result>/g)].map(match => match[0]);
  const mismatch = (file: string, encoding: string) =>
    `E_TEXT_ENCODING: ${file}: the bytes are not valid ${encoding}. Try another likely encoding, or read it without encoding to see whether most of it is readable.`;

  it('advertises encoding on each path item with the confirmed wording', async () => {
    const { tools } = await buildTools();
    const { toToolDefinition } = await import('../../../../src/core-agent/src/tools');
    const schema = toToolDefinition(getTool(tools, 'read_files')).inputSchema as any;
    expect(schema.properties.paths.items.properties.encoding).toEqual({
      type: 'string',
      minLength: 1,
      description: 'Decode a non-UTF-8 text file with this encoding label, such as gb18030, big5, shift_jis or utf-16le. Fails if the bytes are invalid for it.',
    });
    expect(schema.properties.paths.items.required).toEqual(['path']);
    expect(schema.properties).not.toHaveProperty('encoding');
  });

  it('warns once before the page, and only for the file that is not UTF-8', async () => {
    const { tools, wsDir } = await buildTools();
    const gbk = path.join(wsDir, 'orders.csv');
    const utf8 = path.join(wsDir, 'notes.txt');
    fs.writeFileSync(gbk, GBK);
    fs.writeFileSync(utf8, '中文 notes\n');
    const result = await run(getTool(tools, 'read_files'), { paths: [{ path: gbk }, { path: utf8 }] });
    expect(result.isError).toBeFalsy();
    expect(result.content).toContain('errors="0"');
    const [first, second] = blocks(result.content);
    expect(first.split(READ_NOTE)).toHaveLength(2);
    expect(first.indexOf(READ_NOTE)).toBeLessThan(first.indexOf('<file '));
    expect(second).not.toContain('text-encoding-recovery');
    expect(plain(second)).toBe('中文 notes\n');
  });

  it.each([
    ['a character range', { unit: 'char', start: 0, end: 3 }],
    ['a line range', { unit: 'line', start: 1, end: 1 }],
  ])('warns on %s too', async (_label, range) => {
    const { tools, wsDir } = await buildTools();
    const gbk = path.join(wsDir, 'orders.csv');
    fs.writeFileSync(gbk, GBK);
    const result = await run(getTool(tools, 'read_files'), { paths: [{ path: gbk, range }] });
    expect(result.content).toContain(READ_NOTE);
  });

  it.each([
    ['a UTF-8 byte-order mark', Buffer.from('﻿中文')],
    ['an authored replacement character', Buffer.from('a�b')],
    ['an empty file', Buffer.alloc(0)],
  ])('does not warn for %s', async (_label, bytes) => {
    const { tools, wsDir } = await buildTools();
    const file = path.join(wsDir, 'valid.txt');
    fs.writeFileSync(file, bytes);
    const result = await run(getTool(tools, 'read_files'), { paths: [{ path: file }] });
    expect(result.isError).toBeFalsy();
    expect(result.content).not.toContain('text-encoding-recovery');
  });

  it('returns the authored text for the requested encoding, with no edit evidence', async () => {
    const { tools, wsDir } = await buildTools();
    const gbk = path.join(wsDir, 'orders.csv');
    fs.writeFileSync(gbk, GBK);
    const ctx = { workingDir: wsDir, state: { readFileState: new Map() } } as any;
    const result = await getTool(tools, 'read_files').execute({ paths: [{ path: gbk, encoding: 'gb18030' }] }, ctx);
    expect(result.isError).toBeFalsy();
    expect(plain(result.content)).toBe(GBK_TEXT);
    expect(result.content).toContain('encoding="gb18030"');
    expect(result.content).toContain(`total_chars="${GBK_TEXT.length}"`);
    expect(result.content).toContain('has_more="false"');
    expect(result.content).not.toContain('text-encoding-recovery');
    expect(result.content).not.toContain('file_hash=');
    expect(result.content).not.toContain('revision=');
    expect(ctx.state.readFileState.size).toBe(0);
    expect(result.observations?.fileReads).toEqual([{
      path: gbk, charRange: [0, GBK_TEXT.length], lineRange: [1, expect.any(Number)],
      pagination: {
        sourceVersion: expect.any(String), displayPath: gbk,
        totalChars: GBK_TEXT.length, requestedEnd: GBK_TEXT.length, pageChars: 24_000,
        encoding: 'gb18030',
      },
    }]);
    expect(fs.readFileSync(gbk)).toEqual(GBK);
  });

  it('reports the encoding it applied for a label alias', async () => {
    const { tools, wsDir } = await buildTools();
    const gbk = path.join(wsDir, 'orders.csv');
    fs.writeFileSync(gbk, GBK);
    const result = await run(getTool(tools, 'read_files'), { paths: [{ path: gbk, encoding: 'GB2312' }] });
    expect(plain(result.content)).toBe(GBK_TEXT);
    expect(result.content).toContain('encoding="gbk"');
  });

  it('reconstructs a long file exactly by following next_range with the same encoding', async () => {
    const { tools, wsDir } = await buildTools();
    const file = path.join(wsDir, 'long.csv');
    const rows = 12_000;
    fs.writeFileSync(file, Buffer.concat(Array.from({ length: rows }, () => GBK)));
    const expected = GBK_TEXT.repeat(rows);
    const read = getTool(tools, 'read_files');
    let range: any;
    let text = '';
    for (let page = 0; page < 20; page++) {
      const result = await run(read, { paths: [{ path: file, encoding: 'gb18030', ...(range ? { range } : {}) }] });
      expect(result.isError).toBeFalsy();
      expect(result.content).toContain(`total_chars="${expected.length}"`);
      const body = /<file [^\n]*>\n([\s\S]*?)\n<\/file>/.exec(result.content)![1].replace(/^\d+\t/gm, '');
      text += body;
      const next = /next_range="char:(\d+)-(\d+)"/.exec(result.content);
      if (!next) break;
      range = { unit: 'char', start: Number(next[1]), end: Number(next[2]) };
    }
    expect(text).toBe(expected);
  });

  it('clips a decoded page to the inline budget and resumes from the reported range', async () => {
    const { tools, wsDir } = await buildTools();
    const file = path.join(wsDir, 'clipped.csv');
    const wanted = '中文'.repeat(1500);
    fs.writeFileSync(file, Buffer.concat(Array.from({ length: 1500 }, () => Buffer.from([0xD6, 0xD0, 0xCE, 0xC4]))));
    const cap = await import('../../../../src/main/util/tool-result-cap');
    const ctx = { workingDir: wsDir, state: {
      [cap.TOOL_RESULT_INLINE_LEDGER_STATE_KEY]: { initialTokens: 900, remainingTokens: 900, perResultTokens: 900 },
    } } as any;
    const read = getTool(tools, 'read_files');
    const first = await read.execute({ paths: [{ path: file, encoding: 'gb18030', range: { unit: 'char', start: 0, end: wanted.length } }] }, ctx);
    const remainder = /remaining_request_range="char:(\d+)-(\d+)"/.exec(first.content);
    expect(remainder).not.toBeNull();
    const next = await run(read, { paths: [{ path: file, encoding: 'gb18030', range: { unit: 'char', start: Number(remainder![1]), end: Number(remainder![2]) } }] });
    expect(next.content).toContain('request_complete="true"');
    expect(plain(first.content) + plain(next.content)).toBe(wanted);
  });

  it('reports bytes that do not fit the encoding per item and keeps the sibling', async () => {
    const { tools, wsDir } = await buildTools();
    const bad = path.join(wsDir, 'bad.csv');
    const good = path.join(wsDir, 'good.txt');
    fs.writeFileSync(bad, INVALID_GB18030);
    fs.writeFileSync(good, 'still readable\n');
    const ctx = { workingDir: wsDir, state: { readFileState: new Map() } } as any;
    const read = getTool(tools, 'read_files');
    const mixed = await read.execute({ paths: [{ path: bad, encoding: 'gb18030' }, { path: good }] }, ctx);
    expect(mixed.isError).toBeFalsy();
    const [first, second] = blocks(mixed.content);
    expect(first).toContain('ok="false"');
    expect(first).toContain(mismatch(bad, 'gb18030'));
    expect(plain(second)).toBe('still readable\n');
    expect(mixed.observations?.fileReadBatch).toEqual({
      attempted: 2, succeeded: 1, failed: 1, failures: [{ index: 0, code: 'E_TEXT_ENCODING' }],
    });
    expect([...ctx.state.readFileState.keys()]).toEqual([good]);

    const alone = await read.execute({ paths: [{ path: bad, encoding: 'gb18030' }] }, ctx);
    expect(alone.isError).toBe(true);
    expect(alone.content).toContain(mismatch(bad, 'gb18030'));
    expect(alone.content).not.toContain('<file ');
  });

  it.each([['cp936'], [42], [''], [{ label: 'gbk' }]])('refuses encoding %j before touching the file and keeps the sibling', async (encoding) => {
    const { tools, wsDir } = await buildTools();
    const good = path.join(wsDir, 'good.txt');
    fs.writeFileSync(good, 'still readable\n');
    const missing = path.join(wsDir, 'never-created.csv');
    const result = await run(getTool(tools, 'read_files'), { paths: [{ path: missing, encoding }, { path: good }] });
    expect(result.isError).toBeFalsy();
    const [first, second] = blocks(result.content);
    expect(first).toContain('E_BAD_INPUT');
    expect(first).toContain('unknown encoding');
    expect(first).toContain('gb18030, big5, shift_jis or utf-16le');
    expect(first).not.toContain('E_NOT_FOUND');
    expect(plain(second)).toBe('still readable\n');
  });

  it('raw_text carries the recovery note without encoding and decodes with it', async () => {
    const { tools, wsDir } = await buildTools();
    const gbk = path.join(wsDir, 'orders.csv');
    const bad = path.join(wsDir, 'bad.csv');
    fs.writeFileSync(gbk, GBK);
    fs.writeFileSync(bad, INVALID_GB18030);
    const ctx = { workingDir: wsDir, state: { readFileState: new Map() } } as any;
    const read = getTool(tools, 'read_files');

    const refused = await read.execute({ paths: [{ path: gbk }], raw_text: true }, ctx);
    expect(refused.isError).toBe(true);
    expect(JSON.parse(refused.content).files[0].error).toBe(
      `E_RAW_TEXT_ENCODING: ${gbk}: raw_text requires valid UTF-8.\n\n${RAW_NOTE}`,
    );

    const decoded = await read.execute({ paths: [{ path: gbk, encoding: 'gb18030', include_revision: true }], raw_text: true }, ctx);
    expect(decoded.isError).toBeFalsy();
    const file = JSON.parse(decoded.content).files[0];
    expect(file).toMatchObject({ ok: true, content: GBK_TEXT, encoding: 'gb18030', total_chars: GBK_TEXT.length });
    expect(file).not.toHaveProperty('file_hash');
    expect(file).not.toHaveProperty('revision');
    expect(ctx.state.readFileState.size).toBe(0);

    const wrong = await read.execute({ paths: [{ path: bad, encoding: 'gb18030' }], raw_text: true }, ctx);
    expect(wrong.isError).toBe(true);
    expect(JSON.parse(wrong.content).files[0].error).toBe(mismatch(bad, 'gb18030'));
  });

  it('raw_text keeps its size limit with encoding', async () => {
    const { tools, wsDir } = await buildTools({ rawTextMaxBytes: 4 });
    const gbk = path.join(wsDir, 'orders.csv');
    fs.writeFileSync(gbk, GBK);
    const result = await run(getTool(tools, 'read_files'), { paths: [{ path: gbk, encoding: 'gb18030' }], raw_text: true });
    expect(result.isError).toBe(true);
    expect(result.content).toContain('E_RAW_TEXT_LIMIT');
    expect(result.content).not.toContain('中文');
  });

  it('treats an explicit utf-8 label as the ordinary read, on both read paths', async () => {
    const { tools, wsDir } = await buildTools();
    const valid = path.join(wsDir, 'valid.txt');
    const gbk = path.join(wsDir, 'orders.csv');
    fs.writeFileSync(valid, '中文\n');
    fs.writeFileSync(gbk, GBK);
    const read = getTool(tools, 'read_files');
    const page = await run(read, { paths: [{ path: valid, encoding: 'utf-8' }] });
    expect(page.content).toContain('file_hash="sha256:');
    expect(page.content).not.toContain('encoding=');
    const raw = JSON.parse((await run(read, { paths: [{ path: valid, encoding: 'utf8' }], raw_text: true })).content).files[0];
    expect(raw).toMatchObject({ ok: true, content: '中文\n', file_hash: expect.stringMatching(/^sha256:/) });
    expect(raw).not.toHaveProperty('encoding');

    const refused = await run(read, { paths: [{ path: gbk, encoding: 'utf-8' }] });
    expect(refused.isError).toBe(true);
    expect(refused.content).toContain(mismatch(gbk, 'utf-8'));
    const rawRefused = JSON.parse((await run(read, { paths: [{ path: gbk, encoding: 'utf-8' }], raw_text: true })).content).files[0];
    expect(rawRefused.error).toContain('E_RAW_TEXT_ENCODING');
  });

  it('ignores encoding for kinds that are not plain text and for metadata reads', async () => {
    const { tools, wsDir } = await buildTools();
    const pdf = path.join(wsDir, 'report.pdf');
    fs.writeFileSync(pdf, await makeMinimalPdf(['Quarterly sentinel 8841']));
    const read = getTool(tools, 'read_files');
    const plainPdf = await run(read, { paths: [{ path: pdf }] });
    const labelled = await run(read, { paths: [{ path: pdf, encoding: 'gb18030' }] });
    expect(labelled.content).toBe(plainPdf.content);
    expect(labelled.content).toContain('Quarterly sentinel 8841');
    expect(labelled.content).not.toContain('text-encoding-recovery');

    const gbk = path.join(wsDir, 'orders.csv');
    fs.writeFileSync(gbk, GBK);
    const metadata = await run(read, { paths: [{ path: gbk, encoding: 'gb18030' }], metadata_only: true });
    expect(metadata.isError).toBeFalsy();
    expect(metadata.content).toContain(`bytes="${GBK.length}"`);
    expect(metadata.content).not.toContain('中文');
  });

  it('applies the ordinary scope gate before decoding', async () => {
    const perm = await import('../../../../src/main/features/permissions');
    perm.setLocalExecMode('workspace_approval');
    const { tools } = await buildTools();
    const outside = path.join(tmpDir, '..', 'outside-encoding', 'secret.csv');
    fs.mkdirSync(path.dirname(outside), { recursive: true });
    fs.writeFileSync(outside, GBK);
    try {
      const result = await run(getTool(tools, 'read_files'), { paths: [{ path: outside, encoding: 'gb18030' }] });
      expect(result.isError).toBe(true);
      expect(result.content).toContain('E_PATH_OUT_OF_SCOPE');
      expect(result.content).not.toContain('中文');
    } finally { fs.rmSync(path.dirname(outside), { recursive: true, force: true }); }
  });

  it('reads a GBK attachment admitted through the real import, leaving the stored bytes alone', async () => {
    const { tools, attDir } = await buildTools();
    const chatAttachments = await import('../../../../src/main/features/chat_attachments');
    const source = path.join(tmpDir, '订单历史(5378).csv');
    fs.writeFileSync(source, GBK);
    const imported = await chatAttachments.importAttachmentFromPath(UID, CID, source);
    expect(imported).toMatchObject({ ok: true });
    if (!imported.ok) return;
    const stored = path.join(attDir, imported.info.name);
    const read = getTool(tools, 'read_files');

    const first = await run(read, { paths: [{ path: stored }] });
    expect(first.content).toContain(READ_NOTE);
    expect(first.content).toContain('ok="true"');

    const second = await run(read, { paths: [{ path: stored, encoding: 'gb18030' }] });
    expect(plain(second.content)).toBe(GBK_TEXT);
    expect(fs.readFileSync(stored)).toEqual(GBK);
    expect(fs.readFileSync(source)).toEqual(GBK);
  });
});

describe('file-tools › read_files metadata_only', () => {
  it('reports a failed analysis per item instead of claiming a populated CSV is empty', async () => {
    const { tools, wsDir } = await buildTools();
    const file = path.join(wsDir, 'populated.csv');
    const empty = path.join(wsDir, 'empty.csv');
    const text = 'id,value\nA,100\nB,200\n';
    fs.writeFileSync(file, text);
    fs.writeFileSync(empty, '');
    const originalRead = fs.promises.readFile;
    const spy = vi.spyOn(fs.promises, 'readFile').mockImplementation(async (target, options) => {
      if (String(target) === file) throw Object.assign(new Error('Controlled analysis failure'), { code: 'EIO' });
      return originalRead(target, options);
    });
    const read = getTool(tools, 'read_files');
    try {
      const result = await run(read, { paths: [{ path: file }, { path: empty }], metadata_only: true });
      expect(result.isError).toBeFalsy();
      expect(result.content).toContain('errors="1"');
      expect(result.content).toContain('<read-result index="0" ok="false">');
      expect(result.content).toContain('<read-result index="1" ok="true">');
      expect(result.content).toContain('E_READ_FAILED');
    } finally { spy.mockRestore(); }
    const retry = await run(read, { paths: [{ path: file }], metadata_only: true });
    expect(retry.isError).toBeFalsy();
    expect(retry.content).toContain(`total_chars="${text.length}"`);
    expect(fs.readFileSync(file, 'utf8')).toBe(text);
  });

  it('returns total_chars for text without extra extraction work', async () => {
    const { tools, wsDir } = await buildTools();
    const p = path.join(wsDir, 'hello.txt');
    fs.writeFileSync(p, 'hello');
    const r = await run(getTool(tools, 'stat_file'), { path: p });
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain('kind="text"');
    expect(r.content).toContain('total_chars="5"');
  });

  it('extracts pdf and returns total_chars', async () => {
    const { tools, wsDir } = await buildTools();
    const p = path.join(wsDir, 'deck.pdf');
    fs.writeFileSync(p, makeMinimalPdf(['One']));
    const r = await run(getTool(tools, 'stat_file'), { path: p });
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain('kind="pdf"');
    expect(r.content).toMatch(/total_chars="\d+"/);
  });

  it('extracts xlsx and pptx and returns total_chars', async () => {
    const { tools, wsDir } = await buildTools();
    const sheet = path.join(wsDir, 'scores.xlsx');
    const deck = path.join(wsDir, 'slides.pptx');
    fs.writeFileSync(sheet, makeMinimalXlsx({ rows: [['Name'], ['Ada']] }));
    fs.writeFileSync(deck, makeMinimalPptx({ slides: [['Roadmap']] }));

    const s1 = await run(getTool(tools, 'stat_file'), { path: sheet });
    const s2 = await run(getTool(tools, 'stat_file'), { path: deck });

    expect(s1.isError).toBeFalsy();
    expect(s1.content).toContain('kind="spreadsheet"');
    expect(s1.content).toMatch(/total_chars="\d+"/);
    expect(s2.isError).toBeFalsy();
    expect(s2.content).toContain('kind="presentation"');
    expect(s2.content).toMatch(/total_chars="\d+"/);
  });

  it('returns image metadata without loading an image body', async () => {
    const { tools, wsDir } = await buildTools();
    const p = path.join(wsDir, 'chart.png');
    const { Jimp } = await import('jimp' as any);
    const img: any = new Jimp({ width: 30, height: 30, color: 0xFF00FFFF });
    fs.writeFileSync(p, await img.getBuffer('image/png'));
    const r = await run(getTool(tools, 'stat_file'), { path: p });
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain('kind="image"');
    expect(r.content).toMatch(/bytes="\d+"/);
    expect(r.images).toBeUndefined();
  });

  it('prepares and reports metadata for several rich documents in one call', async () => {
    const { tools, wsDir } = await buildTools();
    const pdf = path.join(wsDir, 'metadata.pdf');
    const sheet = path.join(wsDir, 'metadata.xlsx');
    fs.writeFileSync(pdf, makeMinimalPdf(['Prepared PDF']));
    fs.writeFileSync(sheet, makeMinimalXlsx({ rows: [['Name'], ['Ada']] }));

    const result = await run(getTool(tools, 'read_files'), {
      paths: [{ path: pdf }, { path: sheet }],
      metadata_only: true,
    });

    expect(result.isError).toBeFalsy();
    expect(result.content).toContain('metadata_only="true"');
    expect(result.content).toContain('kind="pdf"');
    expect(result.content).toContain('kind="spreadsheet"');
    expect(result.content.match(/total_chars="\d+"/g)).toHaveLength(2);
    expect(result.content).not.toContain('Prepared PDF');
    expect(result.content).not.toContain('Ada');
  });

  it('limits rich-document extraction to two concurrent jobs across one batch', async () => {
    let active = 0;
    let peak = 0;
    vi.doMock('../../../../src/main/features/file_indexer', async (importOriginal) => {
      const actual = await importOriginal<typeof import('../../../../src/main/features/file_indexer')>();
      return {
        ...actual,
        statFile: async (_userId: string, absPath: string) => {
          active++;
          peak = Math.max(peak, active);
          await new Promise<void>((resolve) => setTimeout(resolve, 8));
          active--;
          const source = fs.statSync(absPath);
          return {
            kind: actual.kindOf(absPath),
            absPath,
            bytes: source.size,
            mtime: source.mtimeMs,
            source: 'workspace',
            totalChars: 42,
          };
        },
      };
    });

    const ws = await import('../../../../src/main/features/user_workspace');
    const wsDir = path.join(tmpDir, 'concurrency-ws');
    fs.mkdirSync(wsDir, { recursive: true });
    const selected = ws.setWorkspacePath(UID, wsDir);
    if (!selected.ok) throw new Error(`setWorkspacePath failed: ${selected.error}`);
    const mod = await import('../../../../src/main/model/core-agent/file-tools');
    const readFiles = getTool(mod.createFileTools({ userId: UID }), 'read_files');
    const files = Array.from({ length: 6 }, (_, index) => {
      const file = path.join(wsDir, `rich-${index}.pdf`);
      fs.writeFileSync(file, `%PDF-${index}`);
      return file;
    });

    const result = await run(readFiles, {
      paths: files.map((path) => ({ path })),
      metadata_only: true,
    });
    expect(result.isError).toBeFalsy();
    expect(result.content.match(/total_chars="42"/g)).toHaveLength(files.length);
    expect(peak).toBe(2);
  });

  it('rejects paths outside scope', async () => {
    const perm = await import('../../../../src/main/features/permissions');
    perm.setLocalExecMode('workspace_approval');
    const { tools } = await buildTools();
    const outside = path.join(tmpDir, '..', 'outside2', 'x.md');
    fs.mkdirSync(path.dirname(outside), { recursive: true });
    fs.writeFileSync(outside, 's');
    try {
      const r = await run(getTool(tools, 'stat_file'), { path: outside });
      expect(r.isError).toBe(true);
      expect(r.content).toContain('E_PATH_OUT_OF_SCOPE');
    } finally { fs.rmSync(path.dirname(outside), { recursive: true, force: true }); }
  });
});

describe('file-tools › search_files', () => {
  it.each([false, true])('skips built-in excluded directories at every depth during recursive search (%s)', async (includeIgnored) => {
    const { tools, wsDir } = await buildTools();
    const visible = ['packages/lib/src/real.txt', 'packages/lib/node_modules-notes/guide.txt', 'notes/node_modules'];
    const excluded = [
      'node_modules/top.txt',
      'packages/lib/node_modules/dep.txt',
      'packages/lib/build/generated.txt',
      'packages/lib/.git/metadata.txt',
    ];
    for (const relative of [...visible, ...excluded]) {
      const file = path.join(wsDir, relative);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'needle ' + relative);
    }
    const request = { root: wsDir, include_ignored: includeIgnored };
    const search = getTool(tools, 'search_files');
    const grep = getTool(tools, 'grep_files');
    const originalPath = process.env.PATH;
    try {
      for (const fallback of [false, true]) {
        if (fallback) process.env.PATH = tmpDir;
        const listing = await run(search, request);
        expect(listing.isError, listing.content).toBeFalsy();
        expect(listing.content).toContain('complete=true');
        expect(searchResults(listing.content).files.map(hit => hit.path.split(path.sep).join('/')).sort()).toEqual([...visible].sort());
        for (const glob of [undefined, '*']) {
          const result = await run(grep, { ...request, pattern: 'needle', glob });
          expect(result.isError, result.content).toBeFalsy();
          expect(result.content).toContain('complete=true');
          const paths = [...result.content.matchAll(/^file: (.+)$/gm)].map(match =>
            path.relative(wsDir, JSON.parse(match[1])).split(path.sep).join('/'));
          expect(paths.sort()).toEqual([...visible].sort());
        }
      }
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
    }
    const direct = await run(getTool(tools, 'read_files'), {
      paths: [{ path: path.join(wsDir, 'packages/lib/node_modules/dep.txt') }],
    });
    expect(direct.isError).toBeFalsy();
    expect(direct.content).toContain('needle packages/lib/node_modules/dep.txt');
  });

  it.each(['search_files', 'grep_files'])('keeps file and directory ignore scopes distinct across rescans (%s)', async (name) => {
    const { tools, wsDir } = await buildTools();
    const files = ['excluded.txt/hidden.txt', 'visible/excluded.txt', 'visible/deep/needle.txt',
      'pkg/keep.txt', 'pkg/drop.txt', 'pkg/child/drop.txt', 'pkg/child/keep.txt', 'peer/other.txt'];
    for (const relative of files) {
      const file = path.join(wsDir, relative);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'needle\n');
    }
    fs.writeFileSync(path.join(wsDir, '.gitignore'), 'excluded.txt/\n');
    fs.writeFileSync(path.join(wsDir, 'pkg', '.gitignore'), '*.txt\n!keep.txt\n');
    const originalPath = process.env.PATH;
    process.env.PATH = tmpDir;
    try {
      for (const phase of [0, 1]) {
        if (phase === 1) fs.writeFileSync(path.join(wsDir, '.gitignore'), 'visible/\n');
        const visible = phase === 0
          ? ['visible/excluded.txt', 'visible/deep/needle.txt', 'pkg/keep.txt', 'pkg/child/keep.txt', 'peer/other.txt']
          : ['excluded.txt/hidden.txt', 'pkg/keep.txt', 'pkg/child/keep.txt', 'peer/other.txt'];
        for (const includeIgnored of [false, true]) {
          const result = await run(getTool(tools, name), {
            root: wsDir, query: '*.txt', pattern: 'needle', include_glob: ['*.txt'], include_ignored: includeIgnored,
          });
          expect(result.isError, result.content).toBeFalsy();
          expect(result.content).toContain('backend=walk');
          expect(result.content).toContain('complete=true');
          const expected = (includeIgnored ? files : visible).map(relative => path.join(wsDir, relative)).sort();
          if (name === 'search_files') {
            const listing = searchResults(result.content);
            expect(listing.files.map(file => path.join(listing.roots[file.root], file.path)).sort()).toEqual(expected);
          } else {
            expect(result.content).toContain(`${expected.length} match(es)`);
            for (const relative of files) {
              const absolute = path.join(wsDir, relative);
              expect(result.content.includes(`file: ${JSON.stringify(absolute)}\n`), relative).toBe(expected.includes(absolute));
            }
          }
        }
      }
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
    }
  });

  it.each(['search_files', 'grep_files'])('honours trailing double-star ignores through the walk fallback (%s)', async (name) => {
    const { tools, wsDir } = await buildTools();
    const files = ['logs/today.txt', 'logs/old/jan.txt', 'logs/keep.txt', 'src/logs/a.txt',
      'cache/index.txt', 'cache/v1/data.txt', 'pkg/generated/data.txt', 'pkg/visible.txt'];
    for (const relative of files) {
      const file = path.join(wsDir, relative);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'needle\n');
    }
    fs.writeFileSync(path.join(wsDir, '.gitignore'), 'logs/**\n!logs/keep.txt\ncache/**/\n');
    fs.writeFileSync(path.join(wsDir, 'pkg', '.gitignore'), 'generated/**\n');
    const visible = ['logs/keep.txt', 'src/logs/a.txt', 'cache/index.txt', 'pkg/visible.txt'];
    const originalPath = process.env.PATH;
    // Exercise the real tool, traversal, and filesystem with rg unavailable.
    process.env.PATH = tmpDir;
    try {
      for (const includeIgnored of [false, true]) {
        const result = await run(getTool(tools, name), {
          root: wsDir, query: '*.txt', pattern: 'needle', include_ignored: includeIgnored,
        });
        expect(result.isError, result.content).toBeFalsy();
        expect(result.content).toContain('backend=walk');
        expect(result.content).toContain('complete=true');
        const expected = (includeIgnored ? files : visible).map(relative => path.join(wsDir, relative)).sort();
        if (name === 'search_files') {
          const listing = searchResults(result.content);
          expect(listing.files.map(file => path.join(listing.roots[file.root], file.path)).sort()).toEqual(expected);
        } else {
          for (const relative of files) {
            const marker = `file: ${JSON.stringify(path.join(wsDir, relative))}\n`;
            expect(result.content.includes(marker), relative).toBe(expected.includes(path.join(wsDir, relative)));
          }
        }
      }
    } finally { process.env.PATH = originalPath; }
  });

  it.each(['account', 'project'])('reads discovered files directly from a nested %s conversation cwd', async (scope) => {
    const { tools, wsDir, attDir } = scope === 'project' ? await buildProjectTools() : await buildTools();
    const cwd = path.join(wsDir, 'conversation');
    const sources = [
      [path.join(cwd, 'accounts.csv'), 'current conversation'],
      [path.join(cwd, 'conversation', 'accounts.csv'), 'real nested directory'],
      [path.join(attDir, 'accounts.csv'), 'current attachment'],
    ];
    for (const [file, body] of sources) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, body);
    }
    const ctx = { workingDir: cwd, state: {} } as any;
    const result = await getTool(tools, 'search_files').execute({ query: 'accounts.csv' }, ctx);
    expect(result.isError, result.content).toBeFalsy();
    const { roots, files } = searchResults(result.content);
    expect(files).toHaveLength(sources.length);
    for (const [file, body] of sources) {
      const found = files.find(f => path.join(roots[f.root], f.path) === file)!;
      expect(found, file).toBeDefined();
      expect(found.read_path).toBe(file.startsWith(`${cwd}${path.sep}`) ? path.relative(cwd, file) : file);
      const read = await getTool(tools, 'read_files').execute({ paths: [{ path: found.read_path }] }, ctx);
      expect(read.isError, read.content).toBeFalsy();
      expect(read.content).toContain(body);
      expect(fs.readFileSync(file, 'utf8')).toBe(body);
    }
    // The old scan-relative path stays available, but is never silently repaired.
    const current = files.find(f => f.read_path === 'accounts.csv')!;
    expect(current.path).toBe(path.join('conversation', 'accounts.csv'));
    fs.unlinkSync(path.join(cwd, 'conversation', 'accounts.csv'));
    const wrong = await getTool(tools, 'read_files').execute({ paths: [{ path: current.path }] }, ctx);
    expect(wrong.isError).toBe(true);
    expect(wrong.content).toContain('E_NOT_FOUND');
  });

  it.for(['native', 'fallback'] as const)('discovers an existing admin page outside a guessed app directory without confusing another root (%s)', async (backend, { skip }) => {
    // The native case needs ripgrep on PATH; Orkas falls back to the walk without it.
    if (backend === 'native' && spawnSync('rg', ['--version']).status !== 0) return skip();
    const { wsDir } = await buildTools();
    const cwd = path.join(wsDir, 'apps', 'web');
    const relative = path.join('packages', 'control-panel', '.routes', 'AdminDashboard.tsx');
    const otherRoot = path.join(tmpDir, 'other-project');
    const current = path.join(wsDir, relative);
    const decoy = path.join(otherRoot, relative);
    const source = 'export const AdminDashboard = () => "active-project-admin-revision-7";';
    const otherSource = 'export const AdminDashboard = () => "other-project-admin-revision-2";';
    fs.mkdirSync(cwd, { recursive: true });
    for (const [file, body] of [[current, source], [decoy, otherSource]]) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, body);
    }
    const { createFileTools } = await import('../../../../src/main/model/core-agent/file-tools');
    const tools = createFileTools({ userId: UID, cid: CID, readOnlyExtraRoots: [otherRoot] });
    const ctx = { workingDir: cwd, state: {} } as any;
    const tree = fs.readdirSync(wsDir, { recursive: true }).sort();
    const originalPath = process.env.PATH;
    if (backend === 'fallback') process.env.PATH = tmpDir;
    try {
      const search = getTool(tools, 'search_files');
      const narrow = await search.execute({ root: '.', query: 'AdminDashboard.tsx' }, ctx);
      expect(narrow.isError, narrow.content).toBeFalsy();
      expect(narrow.content).toContain('No matches');
      expect(narrow.content).toContain('complete=true');
      // A complete search in apps/web says nothing about the rest of this project.
      const expanded = await search.execute({ root: '../..', query: 'AdminDashboard.tsx' }, ctx);
      expect(expanded.isError, expanded.content).toBeFalsy();
      expect(expanded.content).toContain(`backend=${backend === 'native' ? 'rg' : 'walk'}`);
      expect(expanded.content).toContain('complete=true');
      const selected = searchResults(expanded.content);
      expect(selected.roots).toEqual([wsDir]);
      expect(selected.files).toHaveLength(1);
      expect(path.join(selected.roots[selected.files[0].root], selected.files[0].path)).toBe(current);
      const all = searchResults((await search.execute({ query: 'AdminDashboard.tsx' }, ctx)).content);
      expect(all.files).toHaveLength(2);
      // Consume the actual returned read_path, retaining each root's identity.
      for (const [file, body, wrong] of [[current, source, otherSource], [decoy, otherSource, source]]) {
        const hit = all.files.find(f => path.join(all.roots[f.root], f.path) === file)!;
        expect(hit, file).toBeDefined();
        const read = await getTool(tools, 'read_files').execute({ paths: [{ path: hit.read_path }] }, ctx);
        expect(read.isError, read.content).toBeFalsy();
        expect(read.content).toContain(body);
        expect(read.content).not.toContain(wrong);
        expect(fs.readFileSync(file, 'utf8')).toBe(body);
      }
      expect(fs.readdirSync(wsDir, { recursive: true }).sort()).toEqual(tree);
    } finally { process.env.PATH = originalPath; }
  });

  it('keeps discovered read paths subject to the existing scope check', async () => {
    const permissions = await import('../../../../src/main/features/permissions');
    permissions.setLocalExecMode('workspace_approval');
    const { tools, wsDir } = await buildTools();
    const root = path.join(tmpDir, 'references');
    const file = path.join(root, 'report.txt');
    fs.mkdirSync(root);
    fs.writeFileSync(file, 'visible report');
    const { createFileTools } = await import('../../../../src/main/model/core-agent/file-tools');
    const referenceTools = createFileTools({ userId: UID, cid: CID, readOnlyExtraRoots: [root] });
    const ctx = { workingDir: wsDir, state: {} } as any;
    const result = await getTool(referenceTools, 'search_files').execute({ query: 'report.txt' }, ctx);
    const found = searchResults(result.content).files[0];
    expect(found.read_path).toBe(file);
    const allowed = await getTool(referenceTools, 'read_files').execute({ paths: [{ path: found.read_path }] }, ctx);
    expect(allowed.isError, allowed.content).toBeFalsy();
    expect(allowed.content).toContain('visible report');
    const read = await getTool(tools, 'read_files').execute({ paths: [{ path: found.read_path }] }, ctx);
    expect(read.isError).toBe(true);
    expect(read.content).not.toContain('visible report');
  });

  it.each(['native', 'fallback'])('finds a selective filename beyond the old enumeration cap (%s)', async (backend) => {
    const { tools, wsDir } = await buildTools();
    for (let i = 0; i < 2100; i++) fs.writeFileSync(path.join(wsDir, `source-${i}.ts`), 'needle\n');
    const repository = await import('../../../../src/main/model/core-agent/repository-search');
    const first = await repository.listRepositoryFiles(wsDir, 2000);
    const target = backend === 'fallback'
      ? fs.readdirSync(wsDir, { withFileTypes: true })[2000].name
      : fs.readdirSync(wsDir).find(name => !first.files.includes(path.join(wsDir, name)))!;
    const originalPath = process.env.PATH;
    if (backend === 'fallback') process.env.PATH = tmpDir;
    try {
      const result = await run(getTool(tools, 'search_files'), { root: wsDir, query: target });
      expect(result.isError).toBeFalsy();
      expect(searchResults(result.content).files.map(file => file.name)).toEqual([target]);
      expect(result.content).toContain('complete=true');
    } finally { process.env.PATH = originalPath; }
  });

  it.each(['default', 'fallback'])('handles literal filename brackets and valid ranges in the same search (%s)', async backend => {
    const { tools, wsDir } = await buildTools();
    for (const name of ['invoice [draft.txt', 'invoice 1.txt', 'invoice 7.txt',
      'invoice 1 [draft.txt', 'invoice 7 [draft.txt', 'invoice 2 final.txt',
      'invoice 1 [7-4].txt', 'invoice 7 [7-4].txt']) {
      fs.writeFileSync(path.join(wsDir, name), '');
    }
    const search = getTool(tools, 'search_files');
    const originalPath = process.env.PATH;
    if (backend === 'fallback') process.env.PATH = tmpDir;
    try {
      for (const [query, expected] of [
        ['[draft', ['invoice [draft.txt', 'invoice 1 [draft.txt', 'invoice 7 [draft.txt']],
        ['*[draft.txt', ['invoice [draft.txt', 'invoice 1 [draft.txt', 'invoice 7 [draft.txt']],
        ['invoice [1-3].txt', ['invoice 1.txt']],
        ['invoice [1-3] [draft.txt', ['invoice 1 [draft.txt']],
        ['invoice [1-3] [d*.txt', ['invoice 1 [draft.txt']],
        ['invoice [1-3] [7-4].txt', ['invoice 1 [7-4].txt']],
      ] as const) {
        const result = await run(search, { root: wsDir, query });
        expect(result.isError, query).toBeFalsy();
        expect(result.content, query).toContain('complete=true');
        if (backend === 'fallback') expect(result.content, query).toContain('backend=walk');
        expect(searchResults(result.content).files.map(file => file.name).sort(), query).toEqual([...expected].sort());
      }
    } finally { process.env.PATH = originalPath; }
  });

  it('reports cancellation as incomplete without scanning or claiming no matches', async () => {
    const { tools, wsDir } = await buildTools();
    fs.writeFileSync(path.join(wsDir, 'present.ts'), 'needle');
    for (const name of ['search_files', 'grep_files']) {
      const result = await getTool(tools, name).execute({ root: wsDir, query: 'present', pattern: 'needle' }, {
        workingDir: wsDir, state: {}, signal: AbortSignal.abort(),
      });
      expect(result.content).toContain('complete=false');
      expect(result.content).toContain('cancelled');
      expect(result.content).not.toContain('No matches');
    }
  });

  it('shares one deadline across roots and reports timeout without a false absence', async () => {
    const { tools, wsDir, attDir } = await buildTools();
    fs.writeFileSync(path.join(wsDir, 'present.ts'), 'needle');
    fs.writeFileSync(path.join(attDir, 'later.ts'), 'needle');
    const repository = await import('../../../../src/main/model/core-agent/repository-search');
    const makeBudget = repository.createRepositorySearchBudget;
    vi.spyOn(repository, 'createRepositorySearchBudget').mockImplementation(signal => makeBudget(signal, 20));
    const waitForAbort = (signal: AbortSignal) => signal.aborted ? Promise.resolve()
      : new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
    const visit = vi.spyOn(repository, 'visitRepositoryFiles').mockImplementation(async (_root, _visit, opts) => {
      await waitForAbort(opts!.signal!);
      return { backend: 'rg', capped: false, interrupted: true };
    });
    const grep = vi.spyOn(repository, 'grepRepository').mockImplementation(async (_root, input) => {
      await waitForAbort(input.signal!);
      return { available: true, hits: [], scannedBackend: 'rg', capped: false, interrupted: true };
    });
    for (const name of ['search_files', 'grep_files']) {
      const result = await run(getTool(tools, name), { query: 'present', pattern: 'needle' });
      expect(result.content).toContain('complete=false reasons=time_budget');
      expect(result.content).not.toContain('No matches');
      expect(result.content).toContain('narrow root');
    }
    expect(visit).toHaveBeenCalledTimes(1);
    expect(grep).toHaveBeenCalledTimes(1);
  });

  it('retains useful filename results when cancellation interrupts enumeration', async () => {
    const { tools, wsDir } = await buildTools();
    const file = path.join(wsDir, 'kept.ts');
    fs.writeFileSync(file, 'needle');
    const controller = new AbortController();
    const repository = await import('../../../../src/main/model/core-agent/repository-search');
    vi.spyOn(repository, 'visitRepositoryFiles').mockImplementation(async (_root, visit) => {
      await visit(file);
      controller.abort();
      return { backend: 'rg', capped: false, interrupted: true };
    });
    const result = await getTool(tools, 'search_files').execute({ root: wsDir }, {
      workingDir: wsDir, state: {}, signal: controller.signal,
    });
    expect(searchResults(result.content).files.map(file => file.name)).toEqual(['kept.ts']);
    expect(result.content).toContain('complete=false reasons=cancelled');
  });

  it('reports an unreadable directory as incomplete instead of complete absence', async () => {
    const { tools, wsDir } = await buildTools();
    const repository = await import('../../../../src/main/model/core-agent/repository-search');
    vi.spyOn(repository, 'visitRepositoryFiles').mockResolvedValue({ backend: 'rg', capped: false, error: 'injected read failure' });
    const result = await run(getTool(tools, 'search_files'), { root: wsDir, query: 'missing' });
    expect(result.content).toContain('complete=false reasons=io_error');
    expect(result.content).not.toContain('No matches');
  });

  it('returns root-qualified paths that read_files can consume across roots', async () => {
    const { tools, wsDir, attDir } = await buildTools();
    const paths = [path.join(wsDir, 'nested', 'report.txt'), path.join(attDir, 'report.txt')];
    for (const [i, file] of paths.entries()) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `distinct report ${i}`);
      fs.utimesSync(file, 1_700_000_000 + i, 1_700_000_000 + i);
    }
    const result = await run(getTool(tools, 'search_files'), { query: 'report.txt' });
    const { roots, files } = searchResults(result.content);
    expect(files.map((f) => path.join(roots[f.root], f.path))).toEqual([...paths].reverse());
    expect(files.map((f) => f.source)).toEqual(['attachment', 'workspace']);
    for (const f of files) {
      const resolved = path.join(roots[f.root], f.path);
      expect(f.size).toBe(fs.statSync(resolved).size);
      expect(f.mtime).toBe(fs.statSync(resolved).mtime.toISOString());
      const read = await run(getTool(tools, 'read_files'), { paths: [{ path: resolved }] });
      expect(read.isError, read.content).toBeFalsy();
      expect(read.content).toContain(fs.readFileSync(resolved, 'utf8'));
    }
  });

  it('preserves newest-first caps and the exact requested subdirectory', async () => {
    const { tools, wsDir } = await buildTools();
    const root = path.join(wsDir, 'selected');
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(wsDir, 'outside.txt'), 'not selected');
    for (let i = 0; i < 2105; i++) {
      const file = path.join(root, `${i}.txt`);
      fs.writeFileSync(file, String(i));
      fs.utimesSync(file, 1_700_000_000 + i, 1_700_000_000 + i);
    }
    for (const max of [2, 200]) {
      const result = await run(getTool(tools, 'search_files'), { root, max_results: max });
      expect(result.content).toContain(`2105 match(es), showing ${max}; backend=`);
      expect(result.content).toContain('complete=false reasons=result_limit');
      const { roots, files } = searchResults(result.content);
      expect(roots).toEqual([root]);
      expect(files.map((f) => f.path)).toEqual(Array.from({ length: max }, (_, i) => `${2104 - i}.txt`));
      expect(result.content.split(JSON.stringify(root))).toHaveLength(2);
      expect(result.content).not.toContain('outside.txt');
    }
    const empty = await run(getTool(tools, 'search_files'), { root, query: 'missing' });
    expect(empty.content).toContain('No matches for "missing" in the searched scope.');
    expect(empty.content).toContain('complete=true');
  });

  it('respects repository ignore files while retaining tracked-style hidden source paths', async () => {
    const { tools, wsDir } = await buildTools();
    fs.mkdirSync(path.join(wsDir, '.git'), { recursive: true });
    fs.mkdirSync(path.join(wsDir, 'ignored'), { recursive: true });
    fs.mkdirSync(path.join(wsDir, '.github', 'workflows'), { recursive: true });
    fs.writeFileSync(path.join(wsDir, '.gitignore'), 'ignored/\n');
    fs.writeFileSync(path.join(wsDir, 'ignored', 'hidden-source.ts'), 'ignored needle\n');
    fs.writeFileSync(path.join(wsDir, '.github', 'workflows', 'check.yml'), 'name: check\n');

    const ignored = await run(getTool(tools, 'search_files'), { query: 'hidden-source' });
    expect(ignored.content).toContain('No matches');
    const hidden = await run(getTool(tools, 'search_files'), { query: 'check.yml' });
    expect(searchResults(hidden.content).files.map(file => file.path))
      .toEqual([path.join('.github', 'workflows', 'check.yml')]);
    const explicit = await run(getTool(tools, 'search_files'), {
      query: 'hidden-source',
      include_ignored: true,
    });
    expect(explicit.content).toContain('hidden-source.ts');
  });

  it('finds by substring across workspace + attachment dir', async () => {
    const { tools, wsDir, attDir } = await buildTools();
    fs.writeFileSync(path.join(wsDir, 'contract_v2.md'), 'x');
    fs.writeFileSync(path.join(wsDir, 'unrelated.md'), 'x');
    fs.writeFileSync(path.join(attDir, 'contract_signed.pdf'), makeMinimalPdf(['p']));
    const r = await run(getTool(tools, 'search_files'), { query: 'contract' });
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain('contract_v2.md');
    expect(r.content).toContain('contract_signed.pdf');
    expect(r.content).not.toContain('unrelated.md');
    // search_files must NOT report pages= anymore, and must NOT trigger
    // extract — a never-stated pdf has no total_chars in the hit.
    expect(r.content).not.toContain('pages=');
    expect(searchResults(r.content).files.find((f) => f.name === 'contract_signed.pdf')).not.toHaveProperty('total_chars');
  });

  it('includes total_chars for files already in cache', async () => {
    const { tools, wsDir } = await buildTools();
    const p = path.join(wsDir, 'cached.pdf');
    fs.writeFileSync(p, makeMinimalPdf(['X']));
    // Pre-stat so the cache exists before the search runs.
    await run(getTool(tools, 'stat_file'), { path: p });

    const r = await run(getTool(tools, 'search_files'), { query: 'cached' });
    expect(searchResults(r.content).files[0].total_chars).toEqual(expect.any(Number));
  });

  it('supports glob patterns', async () => {
    const { tools, wsDir } = await buildTools();
    fs.writeFileSync(path.join(wsDir, 'a.pdf'), makeMinimalPdf(['x']));
    fs.writeFileSync(path.join(wsDir, 'b.md'), 'md');
    const r = await run(getTool(tools, 'search_files'), { query: '*.pdf' });
    expect(r.content).toContain('a.pdf');
    expect(r.content).not.toContain('b.md');
  });

  it.each(['default', 'fallback'])('matches query paths relative to the selected root (%s)', async backend => {
    const { tools, wsDir } = await buildTools();
    const root = path.join(wsDir, 'packages', 'demo');
    for (const relative of ['src/a.ts', 'src/nested/b.ts', 'src/nested/bb.ts', 'src/deep/nested/c.ts',
      'src/a.js', 'src/nested/b.tsx', 'tests/a.ts', 'other/src/a.ts']) {
      const file = path.join(root, relative);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'source');
    }
    const originalPath = process.env.PATH;
    if (backend === 'fallback') process.env.PATH = tmpDir;
    try {
      const cases = [
        { query: 'src/*.ts', expected: ['src/a.ts'] },
        { query: 'src/**/*.ts', expected: ['src/a.ts', 'src/nested/b.ts', 'src/nested/bb.ts', 'src/deep/nested/c.ts'] },
        { query: 'src/**/?.ts', expected: ['src/a.ts', 'src/nested/b.ts', 'src/deep/nested/c.ts'] },
        { query: 'src/a.ts', expected: ['src/a.ts'] },
        { query: '**/a.ts', expected: ['src/a.ts', 'tests/a.ts', 'other/src/a.ts'] },
        { query: 'src/**/*.ts', include_glob: ['**/b*.ts'], exclude_glob: ['**/bb.ts'], expected: ['src/nested/b.ts'] },
      ];
      for (const { expected, ...input } of cases) {
        const result = await getTool(tools, 'search_files').execute({ root: 'packages/demo', ...input }, {
          workingDir: wsDir, signal: undefined,
        });
        expect(result.isError, input.query).toBeFalsy();
        expect(result.content, input.query).toContain('complete=true');
        const listing = searchResults(result.content);
        expect(listing.files.map(file => path.join(listing.roots[file.root], file.path)).sort(), input.query)
          .toEqual(expected.map(relative => path.join(root, relative)).sort());
        if (backend === 'fallback') expect(result.content).toContain('backend=walk');
      }
    } finally { process.env.PATH = originalPath; }
  });

  it('keeps basename queries compatible and anchors path queries separately in each visible root', async () => {
    const { tools, wsDir, attDir } = await buildTools();
    for (const root of [wsDir, attDir]) {
      for (const relative of ['src/a.ts', 'src/nested/b.ts', 'adapter/other.txt', 'docs/Adapter.TS']) {
        const file = path.join(root, relative);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, 'source');
      }
    }
    for (const { query, expected } of [
      { query: 'src/**/*.ts', expected: ['src/a.ts', 'src/nested/b.ts'] },
      { query: '*.ts', expected: ['src/a.ts', 'src/nested/b.ts', 'docs/Adapter.TS'] },
      { query: '[ab].ts', expected: ['src/a.ts', 'src/nested/b.ts'] },
      { query: 'ADAPTER', expected: ['docs/Adapter.TS'] },
    ]) {
      const result = await run(getTool(tools, 'search_files'), { query });
      const listing = searchResults(result.content);
      expect(listing.files.map(file => path.join(listing.roots[file.root], file.path)).sort(), query)
        .toEqual([wsDir, attDir].flatMap(root => expected.map(relative => path.join(root, relative))).sort());
    }
    const missing = await run(getTool(tools, 'search_files'), { query: 'missing/**/*.ts' });
    expect(missing.content).toContain('No matches');
    expect(missing.content).toContain('complete=true');
  });

  it('keeps attachments and grants searchable while reserving catalog roots for explicit lookup', async () => {
    const { wsDir, attDir } = await buildTools();
    const { createFileTools } = await import('../../../../src/main/model/core-agent/file-tools');
    const extra = path.join(tmpDir, 'conflict');
    const reference = path.join(tmpDir, 'referenced');
    const skill = path.join(tmpDir, 'bound-skill');
    for (const dir of [wsDir, attDir, extra, reference, skill]) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'data.txt'), 'body');
    }
    const options = {
      userId: UID, cid: CID, extraRoots: [extra], readOnlyExtraRoots: [reference, skill],
      skillRuntimeBindings: new Map([['guide', { id: 'guide', name: 'guide', root: skill,
        entry: path.join(skill, 'SKILL.md'), source: 'custom' as const }]]),
    };
    const search = getTool(createFileTools({ ...options, explicitSearchRoots: new Set([skill]) }), 'search_files');
    const unscoped = await run(search, { query: '*', max_results: 4 });
    expect(unscoped.content).toContain('complete=true');
    const files = searchResults(unscoped.content);
    expect(files.roots.sort()).toEqual([wsDir, attDir, extra, reference].sort());
    expect(files.files.map(f => f.source).sort()).toEqual(['attachment', 'extra', 'extra', 'workspace']);
    const direct = await run(search, { root: '@skill/guide', query: 'data.txt' });
    expect(direct.content).toContain('@skill/guide/data.txt');
    expect(direct.content).not.toContain(skill);
    const legacy = await run(getTool(createFileTools(options), 'search_files'), { query: 'data.txt' });
    expect(searchResults(legacy.content).files).toHaveLength(5);
  });

  it('scans extraRoots in addition to workspace + attachment dir', async () => {
    const ws = await import('../../../../src/main/features/user_workspace');
    const wsDir = path.join(tmpDir, 'ws');
    fs.mkdirSync(wsDir, { recursive: true });
    const r0 = ws.setWorkspacePath(UID, wsDir);
    if (!r0.ok) throw new Error(`setWorkspacePath failed: ${r0.error}`);
    const extra = path.join(tmpDir, 'sync-conflict-target');
    fs.mkdirSync(extra, { recursive: true });
    fs.writeFileSync(path.join(extra, 'MOCK_SYNC_CONFLICT.md'), 'conflict target');

    const mod = await import('../../../../src/main/model/core-agent/file-tools');
    const tools = mod.createFileTools({ userId: UID, extraRoots: [extra] });
    const r = await run(getTool(tools, 'search_files'), { query: 'MOCK_SYNC_CONFLICT.md' });

    expect(r.isError).toBeFalsy();
    expect(r.content).toContain('MOCK_SYNC_CONFLICT.md');
  });

  it.runIf(process.platform === 'darwin')('keeps a legacy privacy-protected workspace active without recursively scanning it', async () => {
    process.env.ORKAS_TCC_GUARD_FORCE = '1';
    const home = path.join(tmpDir, 'home');
    const downloads = path.join(home, 'Downloads');
    fs.mkdirSync(downloads, { recursive: true });
    fs.writeFileSync(path.join(downloads, 'secret-contract.md'), 'private');
    process.env.HOME = home;
    vi.resetModules();
    const users = await import('../../../../src/main/features/users');
    users.activateUser(UID);
    const paths = await import('../../../../src/main/paths');
    const cfgFile = paths.userWorkspaceConfigFile(UID);
    fs.mkdirSync(path.dirname(cfgFile), { recursive: true });
    fs.writeFileSync(cfgFile, JSON.stringify({
      selectedPath: downloads,
      updatedAt: '2026-07-03T00:00:00.000Z',
      recentPaths: [],
    }), 'utf8');
    const ws = await import('../../../../src/main/features/user_workspace');
    expect(ws.getWorkspacePath(UID)).toBe(downloads);
    fs.mkdirSync(attachmentDir(), { recursive: true });
    const mod = await import('../../../../src/main/model/core-agent/file-tools');
    const tools = mod.createFileTools({ userId: UID, cid: CID });

    const r = await run(getTool(tools, 'search_files'), { query: '' });

    expect(r.isError).toBeFalsy();
    expect(r.content).toContain('No files were scanned in the privacy-protected workspace');
    expect(r.content).not.toContain('secret-contract.md');
  });

  it('lists results most-recently-modified first', async () => {
    const { tools, wsDir } = await buildTools();
    for (const f of ['old.md', 'mid.md', 'new.md']) fs.writeFileSync(path.join(wsDir, f), 'x');
    const base = 1_700_000_000; // seconds
    fs.utimesSync(path.join(wsDir, 'old.md'), base, base);
    fs.utimesSync(path.join(wsDir, 'mid.md'), base + 100, base + 100);
    fs.utimesSync(path.join(wsDir, 'new.md'), base + 200, base + 200);
    const r = await run(getTool(tools, 'search_files'), { query: '*.md' });
    expect(r.isError).toBeFalsy();
    const iNew = r.content.indexOf('new.md');
    const iMid = r.content.indexOf('mid.md');
    const iOld = r.content.indexOf('old.md');
    expect(iNew).toBeGreaterThanOrEqual(0);
    expect(iNew).toBeLessThan(iMid);    // newest first
    expect(iMid).toBeLessThan(iOld);
  });
});

describe('file-tools › overlapping visible search roots', () => {
  it.each(['default', 'fallback'] as const)('counts unique matching files and lines before the result cap (%s)', async backend => {
    const { wsDir } = await buildTools();
    const nested = path.join(wsDir, 'referenced-output');
    const external = path.join(tmpDir, 'other-reference');
    fs.mkdirSync(nested);
    fs.mkdirSync(external);
    const first = path.join(nested, 'report.txt');
    const second = path.join(wsDir, 'report.txt');
    const third = path.join(external, 'report.txt');
    for (const [i, file] of [first, second, third].entries()) {
      fs.writeFileSync(file, i === 0 ? 'overlap needle\noverlap needle again' : 'overlap needle');
      fs.utimesSync(file, 1700000030 - i * 10, 1700000030 - i * 10);
    }
    const mod = await import('../../../../src/main/model/core-agent/file-tools');
    const tools = mod.createFileTools({
      userId: UID, cid: CID, readOnlyExtraRoots: [wsDir, nested, external, nested],
    });
    const originalPath = process.env.PATH;
    if (backend === 'fallback') process.env.PATH = tmpDir;
    try {
      const result = await run(getTool(tools, 'search_files'), { query: 'report.txt', max_results: 2 });
      const { roots, files } = searchResults(result.content);
      expect(result.content).toContain('3 match(es), showing 2');
      expect(files.map(file => path.join(roots[file.root], file.path))).toEqual([first, second]);
      expect(files.every(file => file.source === 'workspace')).toBe(true);
      const full = await run(getTool(tools, 'search_files'), { query: 'report.txt' });
      expect(full.content).toContain('complete=true');
      expect(searchResults(full.content).files).toHaveLength(3);

      const grep = getTool(tools, 'grep_files');
      for (const regex of [false, true]) {
        const count = await run(grep, { pattern: 'overlap needle', regex, output_mode: 'count', max_results: 5 });
        expect(count.content).toContain('3 file(s), 4 match(es)');
        expect(count.content).toContain('complete=true');
        expect(count.content).toContain(`${first}: 2`);
        expect(count.content).toContain(`${second}: 1`);
        expect(count.content).toContain(`${third}: 1`);
        const filesOnly = await run(grep, { pattern: 'overlap needle', regex, output_mode: 'files', max_results: 4 });
        expect(filesOnly.content).toContain('3 file(s) with matches');
        expect(filesOnly.content).toContain('complete=true');
        expect(filesOnly.content).toContain(third);
        const content = await run(grep, { pattern: 'overlap needle', regex, max_results: 5 });
        expect(content.content).toContain('4 match(es)');
        expect(content.content).toContain('complete=true');
        expect(content.content.split('  :1:1  overlap needle')).toHaveLength(4);
        expect(content.content.split('  :2:1  overlap needle again')).toHaveLength(2);
      }
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
    }
  });

  it('keeps files that match relative filters only from the nested root', async () => {
    const { wsDir } = await buildTools();
    const nested = path.join(wsDir, 'reference');
    const first = path.join(wsDir, 'selected', 'first.txt');
    const second = path.join(nested, 'selected', 'second.txt');
    for (const file of [first, second]) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'relative-filter needle');
    }
    const mod = await import('../../../../src/main/model/core-agent/file-tools');
    const tools = mod.createFileTools({ userId: UID, cid: CID, readOnlyExtraRoots: [nested] });
    const result = await run(getTool(tools, 'search_files'), { include_glob: ['selected/*.txt'] });
    const { roots, files } = searchResults(result.content);
    expect(files.map(file => path.join(roots[file.root], file.path)).sort()).toEqual([first, second].sort());
    const grep = await run(getTool(tools, 'grep_files'), {
      pattern: 'relative-filter needle', include_glob: ['selected/*.txt'], output_mode: 'count',
    });
    expect(grep.content).toContain('2 file(s), 2 match(es)');
    expect(grep.content).toContain(first);
    expect(grep.content).toContain(second);
  });

  it('extracts a referenced rich document only once across overlapping roots', async () => {
    const { wsDir } = await buildTools();
    const nested = path.join(wsDir, 'documents');
    fs.mkdirSync(nested);
    fs.writeFileSync(path.join(nested, 'report.pdf'), makeMinimalPdf(['Overlap document sentinel']));
    const mod = await import('../../../../src/main/model/core-agent/file-tools');
    const tools = mod.createFileTools({ userId: UID, cid: CID, readOnlyExtraRoots: [nested] });
    const result = await run(getTool(tools, 'grep_files'), { pattern: 'Overlap document sentinel', regex: true, output_mode: 'count' });
    expect(result.content).toContain('1 file(s), 1 match(es)');
    expect(result.content).toContain('extracted=1');
    expect(result.content).toContain('complete=true');
  });
});

describe('file-tools › search_files root shape', () => {
  it('advertises directory roots and returns usable single-file recovery paths', async () => {
    const { tools, wsDir } = await buildTools();
    const file = path.join(wsDir, 'app.js');
    fs.writeFileSync(file, 'console.log(1)');
    fs.writeFileSync(path.join(wsDir, 'sibling.js'), 'console.log(2)');
    const search = getTool(tools, 'search_files');
    const { toToolDefinition } = await import('../../../../src/core-agent/src/tools');
    expect(toToolDefinition(search).inputSchema.properties!.root.description).toMatch(/optional directory/i);
    const r = await run(search, { query: 'app.js', root: file });
    expect(r.isError).toBe(true);
    expect(r.content).toContain('E_NOT_DIRECTORY');
    expect(r.content).toContain('grep_files');
    expect(r.content).toContain(path.dirname(file));
    expect(r.content).toContain('read_files');
    expect(r.content).toContain('paths[].path');
    expect(r.content).not.toMatch(/\bread_file\b|sibling\.js/);

    const nearby = await run(search, { query: 'app.js', root: wsDir });
    expect(nearby.isError).toBeFalsy();
    expect(nearby.content).toContain('app.js');
    const match = await run(getTool(tools, 'grep_files'), { pattern: 'console.log', root: file });
    expect(match.isError).toBeFalsy();
    expect(match.content).toContain('console.log(1)');
    expect(match.content).not.toContain('console.log(2)');
    const read = await run(getTool(tools, 'read_files'), { paths: [{ path: file }] });
    expect(read.isError).toBeFalsy();
    expect(read.content).toContain('console.log(1)');
  });
});

describe('file-tools › grep_files', () => {
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'returns matches from readable files and later roots when ripgrep cannot read one file',
    async ({ skip }) => {
      const { tools, wsDir, attDir } = await buildTools();
      const { listRepositoryFiles } = await import('../../../../src/main/model/core-agent/repository-search');
      if ((await listRepositoryFiles(wsDir, 1)).backend !== 'rg') return skip();
      const unreadable = path.join(wsDir, 'unreadable.txt');
      fs.writeFileSync(unreadable, 'needle unreadable');
      fs.writeFileSync(path.join(wsDir, 'readable.txt'), 'needle workspace');
      fs.writeFileSync(path.join(attDir, 'later.txt'), 'needle attachment');
      fs.chmodSync(unreadable, 0);
      try {
        const grep = getTool(tools, 'grep_files');
        const result = await run(grep, { pattern: 'needle' });
        expect(result.isError).toBeFalsy();
        expect(result.content).toContain('2 match(es)');
        expect(result.content).toContain('needle workspace');
        expect(result.content).toContain('needle attachment');
        expect(result.content).toContain('complete=false reasons=io_error');
        expect(result.content).not.toContain('needle unreadable');
      } finally {
        fs.chmodSync(unreadable, 0o600);
      }
    },
  );

  it.each(['workspace', 'attachment'] as const)(
    'preserves hits in another root after a native grep error in the %s',
    async (failedRoot) => {
      const { tools, wsDir, attDir } = await buildTools();
      const failureDir = failedRoot === 'workspace' ? wsDir : attDir;
      const goodFile = path.join(failedRoot === 'workspace' ? attDir : wsDir, 'known.txt');
      const repository = await import('../../../../src/main/model/core-agent/repository-search');
      vi.spyOn(repository, 'grepRepository').mockImplementation(async root => ({
        available: true, scannedBackend: 'rg', capped: false,
        ...(root === failureDir
          ? { error: 'injected read failure', hits: [] }
          : { hits: [{ path: goodFile, line: 1, column: 1, snippet: 'needle retained', before: [], after: [] }] }),
      }));
      const result = await run(getTool(tools, 'grep_files'), { pattern: 'needle' });
      expect(result.isError).toBeFalsy();
      expect(result.content).toContain('1 match(es)');
      expect(result.content).toContain('needle retained');
      expect(result.content).toContain('complete=false reasons=io_error');
    },
  );

  it('distinguishes a search error with no usable hits from a complete search with no matches', async () => {
    const { tools, wsDir } = await buildTools();
    const repository = await import('../../../../src/main/model/core-agent/repository-search');
    const response = { available: true, scannedBackend: 'rg', capped: false, hits: [] } as const;
    vi.spyOn(repository, 'grepRepository')
      .mockResolvedValueOnce({ ...response, hits: [], error: 'injected read failure' })
      .mockResolvedValueOnce({ ...response, hits: [] });
    const grep = getTool(tools, 'grep_files');
    const request = { root: wsDir, pattern: 'needle' };
    const failed = await run(grep, request);
    expect(failed.isError).toBe(true);
    expect(failed.content).toContain('E_GREP_FAILED');
    expect(failed.content).toContain('complete=false reasons=io_error');
    expect(failed.content).not.toContain('No matches');
    const empty = await run(grep, request);
    expect(empty.isError).toBeFalsy();
    expect(empty.content).toContain('No matches');
    expect(empty.content).toContain('complete=true');
  });

  it('reports incomplete extraction when the rich-document budget is exhausted', async () => {
    const { tools, wsDir } = await buildTools();
    for (let i = 0; i < 2001; i++) fs.writeFileSync(path.join(wsDir, `doc-${i}.docx`), 'unrelated');
    const indexer = await import('../../../../src/main/features/file_indexer');
    const extract = vi.spyOn(indexer, 'getExtractedText').mockImplementation(async (_uid, file) => ({ text: fs.readFileSync(file, 'utf8') }) as any);
    const result = await run(getTool(tools, 'grep_files'), { root: wsDir, pattern: 'needle' });
    expect(result.content).toContain('complete=false reasons=extraction_limit');
    expect(result.content).not.toContain('No matches');
    expect(extract).toHaveBeenCalledTimes(2000);
  });

  it('searches a later permitted root after a large workspace with no matches', async () => {
    const { tools, wsDir, attDir } = await buildTools();
    for (let i = 0; i < 2000; i++) fs.writeFileSync(path.join(wsDir, `file-${i}.md`), 'unrelated');
    fs.writeFileSync(path.join(attDir, 'later.md'), 'banana beyond scan budget');
    const result = await run(getTool(tools, 'grep_files'), { pattern: 'banana' });
    expect(result.isError).toBeFalsy();
    expect(result.content).toContain('later.md');
    expect(result.content).toContain('complete=true');
  });

  it.each(['native', 'fallback'])('searches a glob target beyond the old enumeration cap (%s)', async (backend) => {
    const { tools, wsDir } = await buildTools();
    for (let i = 0; i < 2100; i++) fs.writeFileSync(path.join(wsDir, `source-${i}.ts`), 'needle\n');
    const repository = await import('../../../../src/main/model/core-agent/repository-search');
    const first = await repository.listRepositoryFiles(wsDir, 2000);
    const target = backend === 'fallback'
      ? fs.readdirSync(wsDir, { withFileTypes: true })[2000].name
      : fs.readdirSync(wsDir).find(name => !first.files.includes(path.join(wsDir, name)))!;
    const originalPath = process.env.PATH;
    if (backend === 'fallback') process.env.PATH = tmpDir;
    try {
      const result = await run(getTool(tools, 'grep_files'), { root: wsDir, glob: target, pattern: 'needle' });
      expect(result.isError).toBeFalsy();
      expect(result.content).toContain(`file: ${JSON.stringify(path.join(wsDir, target))}\n  :1:1  needle`);
      expect(result.content).toContain('complete=true');
    } finally { process.env.PATH = originalPath; }
  });

  it('searches attachments without reopening a privacy-protected workspace', async () => {
    const { tools, wsDir, attDir } = await buildTools();
    fs.writeFileSync(path.join(wsDir, 'private.md'), 'banana private workspace');
    fs.writeFileSync(path.join(attDir, 'attached.md'), 'banana supplied attachment');
    const tcc = await import('../../../../src/main/util/macos-tcc');
    const original = tcc.macosTccSensitivePath;
    vi.spyOn(tcc, 'macosTccSensitivePath').mockImplementation((target, options) => (
      options?.recursive && path.resolve(target) === path.resolve(wsDir)
        ? { blocked: true, reason: 'downloads', protectedRoot: wsDir }
        : original(target, options)
    ));
    const result = await run(getTool(tools, 'grep_files'), { pattern: 'banana' });
    expect(result.isError).toBeFalsy();
    expect(result.content).toContain('attached.md');
    expect(result.content).not.toContain('private.md');
    expect(result.content).not.toContain('private workspace');
  });

  it('matches text files directly on source', async () => {
    const { tools, wsDir } = await buildTools();
    fs.writeFileSync(path.join(wsDir, 'a.md'), 'line with banana\nother line');
    fs.writeFileSync(path.join(wsDir, 'b.md'), 'no match here');
    const r = await run(getTool(tools, 'grep_files'), { pattern: 'banana' });
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain(`file: ${JSON.stringify(path.join(wsDir, 'a.md'))}\n  :1:11  line with banana`);
    expect(r.content).not.toContain('b.md');
  });

  it('extracts pdf/docx on cache-miss then greps', async () => {
    const { tools, wsDir } = await buildTools();
    fs.writeFileSync(path.join(wsDir, 'clause.pdf'), makeMinimalPdf(['Termination of Agreement']));
    const r = await run(getTool(tools, 'grep_files'), { pattern: 'Termination' });
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain('clause.pdf');
    expect(r.content).toContain('Termination');
  });

  it('searches document text rather than raw PDF structure, before applying the result limit', async () => {
    const { tools, wsDir } = await buildTools();
    const file = path.join(wsDir, 'contract.PDF');
    const original = makeMinimalPdf(['Visible contract amount']);
    fs.writeFileSync(file, original);
    const grep = getTool(tools, 'grep_files');
    const sourceBefore = fs.statSync(file);
    for (const root of [file, wsDir]) {
      for (const regex of [false, true]) {
        const visible = await run(grep, { root, regex, pattern: 'Visible contract amount' });
        expect(visible.content).toContain('1 match(es)');
        expect(visible.content).toContain(':2:1  Visible contract amount');
        expect(visible.content).not.toContain('Tj ET');
        expect(visible.content).toContain('complete=true');
        const hiddenStructure = await run(grep, { root, regex, pattern: 'endstream' });
        expect(hiddenStructure.content).toContain('No matches');
        expect(hiddenStructure.content).toContain('complete=true');
        const capped = await run(grep, { root, regex, pattern: 'Visible contract amount', max_results: 1 });
        expect(capped.content).toContain(':2:1  Visible contract amount');
        expect(capped.content).not.toContain('Tj ET');
        expect(capped.content).toContain('extracted=1');
      }
    }
    expect(fs.readFileSync(file)).toEqual(original);
    expect(fs.statSync(file).mtimeMs).toBe(sourceBefore.mtimeMs);
    // A replaced source must use the existing source revision/cache contract.
    const replacement = makeMinimalPdf(['Updated contract amount']);
    fs.writeFileSync(file, replacement);
    const updated = await run(grep, { root: wsDir, pattern: 'Updated contract amount' });
    expect(updated.content).toContain('1 match(es)');
    expect(updated.content).toContain(':2:1  Updated contract amount');
    expect((await run(grep, { root: wsDir, pattern: 'Visible contract amount' })).content).toContain('No matches');
    expect(fs.readFileSync(file)).toEqual(replacement);
  });

  it('keeps text files in document-named directories and filters recognized non-text sources only', async () => {
    const { tools, wsDir } = await buildTools();
    const nested = path.join(wsDir, 'folder.pdf');
    fs.mkdirSync(nested);
    const sources = [path.join(nested, 'code.ts'), path.join(wsDir, '.pdf')];
    for (const file of sources) fs.writeFileSync(file, 'shared visible needle');
    const pdf = path.join(wsDir, 'upper.PDF');
    const word = path.join(wsDir, 'notes.docx');
    const workbook = path.join(wsDir, 'table.xlsx');
    const slides = path.join(wsDir, 'slides.pptx');
    fs.writeFileSync(pdf, makeMinimalPdf(['shared visible needle']));
    fs.writeFileSync(word, makeMinimalDocx({ paragraphs: ['shared visible needle'] }));
    fs.writeFileSync(workbook, makeMinimalXlsx({ rows: [['shared visible needle']] }));
    fs.writeFileSync(slides, makeMinimalPptx({ slides: [['shared visible needle']] }));
    const grep = getTool(tools, 'grep_files');
    // Compare real document extraction results under the literal native and
    // regex walk/extraction paths. Both retain independent ordinary files.
    for (const regex of [false, true]) {
      const result = await run(grep, { root: wsDir, regex, pattern: 'shared visible needle', output_mode: 'count' });
      expect(result.content).toContain('6 file(s), 6 match(es)');
      expect(result.content).toContain('extracted=4');
      for (const file of [...sources, pdf, word, workbook, slides]) expect(result.content).toContain(`${file}: 1`);
      expect(result.content).toContain('complete=true');
    }
  });

  it('extracts xlsx/pptx on cache-miss then greps', async () => {
    const { tools, wsDir } = await buildTools();
    fs.writeFileSync(path.join(wsDir, 'scores.xlsx'), makeMinimalXlsx({ rows: [['Name'], ['Banana KPI']] }));
    fs.writeFileSync(path.join(wsDir, 'slides.pptx'), makeMinimalPptx({ slides: [['Roadmap Banana']] }));
    const r = await run(getTool(tools, 'grep_files'), { pattern: 'Banana' });
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain('scores.xlsx');
    expect(r.content).toContain('slides.pptx');
    expect(r.content).toContain('Banana');
  });

  // The model reaches for `root: <a file>` often enough that refusing it cost a
  // round trip every time, and the two cases in production both retried the
  // same shape before recovering.
  it('records the observed target type without reading a special file', async () => {
    const { tools, wsDir } = await buildTools();
    const target = path.join(wsDir, 'special.txt');
    fs.writeFileSync(target, 'private body');
    const mutableFs = nodeRequire('node:fs') as typeof fs;
    const original = mutableFs.statSync;
    const stat = original(target);
    const spy = vi.spyOn(mutableFs, 'statSync').mockImplementation(((value: any, ...args: any[]) => {
      if (String(value) === target) return Object.assign(Object.create(stat), { isFile: () => false, isDirectory: () => false });
      return (original as any)(value, ...args);
    }) as any);
    syncBuiltinESMExports();
    try {
      const result = await run(getTool(tools, 'grep_files'), { root: target, pattern: 'private' });
      expect(result.isError).toBe(true);
      expect(result.observations?.fileFailure).toEqual({ code: 'E_NOT_DIRECTORY', reason: 'target_type', stage: 'stat', target_type: 'other' });
      expect(result.content).not.toContain('private body');
      expect(JSON.stringify(result.observations)).not.toContain(target);
    } finally { spy.mockRestore(); syncBuiltinESMExports(); }
    expect(fs.readFileSync(target, 'utf8')).toBe('private body');
  });

  it('searches inside a single file when root names one', async () => {
    const { tools, wsDir } = await buildTools();
    fs.writeFileSync(path.join(wsDir, 'a.md'), 'line with banana\nother line');
    fs.writeFileSync(path.join(wsDir, 'b.md'), 'banana lives here too');
    const r = await run(getTool(tools, 'grep_files'), {
      pattern: 'banana',
      root: path.join(wsDir, 'a.md'),
    });
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain(`file: ${JSON.stringify(path.join(wsDir, 'a.md'))}\n  :1:11  line with banana`);
    // Naming a file must narrow the scan, never widen it to the directory.
    expect(r.content).not.toContain('b.md');
  });

  it.each([
    ['ASCII', 'prefix ', 8],
    ['Chinese', '前言 ', 4],
    ['emoji', '前言😀', 5],
    ['a hit beyond the preview limit', '前言😀' + 'a'.repeat(4_200), 4_205],
  ])('reports the same column and preview for a literal match after %s in a file and its directory', async (_label, prefix, column) => {
    const { tools, wsDir } = await buildTools();
    const file = path.join(wsDir, 'columns.txt');
    const suffix = 'near first ' + 'z'.repeat(60) + ' needle near second';
    fs.writeFileSync(file, 'intro\r\n' + prefix + 'needle ' + suffix + '\r\n');
    const grep = getTool(tools, 'grep_files');
    const previews: string[] = [];
    for (const root of [file, wsDir]) {
      const result = await run(grep, { root, pattern: 'needle' });
      expect(result.isError).toBeFalsy();
      expect(result.content).toContain('1 match(es)');
      expect(result.content).toContain('complete=true');
      const hit = result.content.split('\n').find(line => line.startsWith(`  :2:${column}  `));
      expect(hit).toContain('needle near first');
      expect(hit).not.toContain('near second');
      previews.push(hit!);
    }
    expect(previews[1]).toBe(previews[0]);
  });

  it('marks a match that exceeds the preview size and keeps its starting column', async () => {
    const { tools, wsDir } = await buildTools();
    const file = path.join(wsDir, 'long-match.txt');
    const pattern = 'needle' + 'x'.repeat(4_200) + 'end';
    fs.writeFileSync(file, '前言😀' + pattern);
    const grep = getTool(tools, 'grep_files');
    for (const root of [file, wsDir]) {
      const result = await run(grep, { root, pattern });
      expect(result.isError).toBeFalsy();
      expect(result.content).toContain('1 match(es)');
      const preview = /  :1:5  ([^\n]+)/.exec(result.content)?.[1];
      expect(preview).toMatch(/^…needlex+…$/);
      expect(preview!.length).toBeLessThanOrEqual(4_000);
    }
  });

  it('reports no match inside a single file without claiming an error', async () => {
    const { tools, wsDir } = await buildTools();
    fs.writeFileSync(path.join(wsDir, 'a.md'), 'nothing relevant');
    const r = await run(getTool(tools, 'grep_files'), {
      pattern: 'banana',
      root: path.join(wsDir, 'a.md'),
    });
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain('scanned=1 extracted=0');
    expect(r.content).toContain('extracted counts rich documents only');
    expect(r.content).toContain('complete=true');
    expect(r.content).not.toContain(wsDir);
    expect(r.content).not.toContain('E_NOT_DIRECTORY');
  });

  it('explains JavaScript case flags without echoing or rewriting an invalid expression', async () => {
    const { tools, wsDir } = await buildTools();
    const grep = getTool(tools, 'grep_files');
    const root = path.join(wsDir, 'fruit.txt');
    fs.writeFileSync(root, 'Orange');
    expect(JSON.stringify(grep.inputSchema)).toContain('JavaScript');
    const bad = await run(grep, { root, pattern: '(?i)orange', regex: true });
    expect(bad.isError).toBe(true);
    expect(bad.content).toContain('case_sensitive=false');
    expect(bad.content).not.toContain('orange');
    expect((await run(grep, { root, pattern: 'orange', regex: true })).content).toContain('1 match(es)');
    for (const params of [{ pattern: '(?i)orange' }, { pattern: 'orange', regex: true, case_sensitive: true }]) {
      const miss = await run(grep, { root, ...params });
      expect(miss.isError).toBeFalsy();
      expect(miss.content).toContain('scanned=1 extracted=0');
    }
  });

  it('rejects invalid regex under regex=true', async () => {
    const { tools } = await buildTools();
    const r = await run(getTool(tools, 'grep_files'), { pattern: '(', regex: true });
    expect(r.isError).toBe(true);
    expect(r.content).toContain('E_BAD_INPUT');
  });

  it.each([
    ['lookbehind', '(?<=prefix )match', 'prefix match\nother match', ':1:8  prefix match'],
    ['variable-length lookbehind', '(?<=a+)x', 'aaax\nbbbx', ':1:4  aaax'],
    ['JavaScript character classes', '^\\w+$', 'é\nword', ':2:1  word'],
  ])('applies the same %s to a file and its directory', async (_label, pattern, body, expected) => {
    const { tools, wsDir } = await buildTools();
    const file = path.join(wsDir, 'content.txt');
    fs.writeFileSync(file, body);
    const grep = getTool(tools, 'grep_files');
    for (const root of [file, wsDir]) {
      const result = await run(grep, { root, pattern, regex: true, context_lines: 1 });
      expect(result.isError, result.content).toBeFalsy();
      expect(result.content).toContain('1 match(es)');
      expect(result.content).toContain('complete=true');
      expect(result.content).toContain(expected);
      expect(result.content).toMatch(/(?:-1-|\+2\+)/);
    }
  });

  it('honours ignore rules, globs and output modes for directory regex', async () => {
    const { tools, wsDir } = await buildTools();
    fs.writeFileSync(path.join(wsDir, '.gitignore'), 'hidden.txt\n');
    fs.writeFileSync(path.join(wsDir, 'visible.txt'), 'prefix match\nprefix match');
    fs.writeFileSync(path.join(wsDir, 'hidden.txt'), 'prefix match');
    fs.writeFileSync(path.join(wsDir, 'excluded.txt'), 'prefix match');
    fs.writeFileSync(path.join(wsDir, 'notes.md'), 'prefix match');
    const grep = getTool(tools, 'grep_files');
    const request = {
      root: wsDir, pattern: '(?<=prefix )match', regex: true, glob: '*.txt', exclude_glob: ['excluded.txt'],
    };
    const count = await run(grep, { ...request, output_mode: 'count' });
    expect(count.isError).toBeFalsy();
    expect(count.content).toContain('1 file(s), 2 match(es)');
    const files = await run(grep, { ...request, output_mode: 'files', include_ignored: true });
    expect(files.isError).toBeFalsy();
    expect(files.content).toContain('2 file(s) with matches');
    expect(files.content).toContain('visible.txt');
    expect(files.content).toContain('hidden.txt');
    expect(files.content).not.toMatch(/excluded\.txt|notes\.md/);
  });

  it('searches BOM-marked text and skips an unrecognized binary in a regex scan', async () => {
    const { tools, wsDir } = await buildTools();
    fs.writeFileSync(path.join(wsDir, 'utf16.txt'), Buffer.from('\uFEFF前言 needle', 'utf16le'));
    fs.writeFileSync(path.join(wsDir, 'binary.data'), Buffer.from('needle\0hidden tail'));
    const result = await run(getTool(tools, 'grep_files'), { root: wsDir, regex: true, pattern: 'needl[e]' });
    expect(result.isError).toBeFalsy();
    expect(result.content).toContain('1 match(es)');
    expect(result.content).toContain(':1:4  前言 needle');
    expect(result.content).not.toContain('binary.data');
  });

  it('uses BOM decoding and binary detection for literal single-file searches', async () => {
    const { tools, wsDir } = await buildTools();
    const grep = getTool(tools, 'grep_files');
    const text = path.join(wsDir, 'utf16.txt');
    const binary = path.join(wsDir, 'binary.data');
    fs.writeFileSync(text, Buffer.from('\uFEFF前言 needle', 'utf16le'));
    fs.writeFileSync(binary, Buffer.from('needle\0binary'));
    const literal = await run(grep, { root: text, pattern: 'needle' });
    expect(literal.content).toContain(':1:4  前言 needle');
    const skipped = await run(grep, { root: binary, pattern: 'needle' });
    expect(skipped.content).toContain('No matches');
  });

  it('glob without "/" scopes by basename at any depth', async () => {
    const { tools, wsDir } = await buildTools();
    fs.writeFileSync(path.join(wsDir, 'a.md'), 'banana');
    fs.writeFileSync(path.join(wsDir, 'a.txt'), 'banana');
    const r = await run(getTool(tools, 'grep_files'), { pattern: 'banana', glob: '*.md' });
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain('a.md');
    expect(r.content).not.toContain('a.txt');
  });

  it('glob with "/" matches the root-relative path', async () => {
    const { tools, wsDir } = await buildTools();
    fs.mkdirSync(path.join(wsDir, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(wsDir, 'sub', 'x.md'), 'banana');
    fs.writeFileSync(path.join(wsDir, 'top.md'), 'banana');
    const r = await run(getTool(tools, 'grep_files'), { pattern: 'banana', glob: 'sub/**' });
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain(`file: ${JSON.stringify(path.join(wsDir, 'sub', 'x.md'))}`);
    expect(r.content).not.toContain('top.md');
  });

  it.each([
    ['glob', { glob: '*.txt' }, ['NOTES.TXT', 'SKIP.TXT']],
    ['exclude_glob', { exclude_glob: ['skip.txt'] }, ['NOTES.TXT', 'KEEP.DAT']],
    ['combined globs', { glob: '*.txt', include_glob: ['keep.dat'], exclude_glob: ['sKiP.TxT'] }, ['NOTES.TXT', 'KEEP.DAT']],
  ] as const)('matches filenames without regard to case with %s in file and directory searches', async (_label, filters, expected) => {
    const { tools, wsDir } = await buildTools();
    const filenames = ['NOTES.TXT', 'SKIP.TXT', 'KEEP.DAT', 'LOWER.TXT'];
    for (const name of filenames) {
      fs.writeFileSync(path.join(wsDir, name), name === 'LOWER.TXT' ? 'needle lowercase\n' : 'Needle exact case\n');
    }
    const grep = getTool(tools, 'grep_files');
    const request = { ...filters, pattern: 'Needle', case_sensitive: true, output_mode: 'files' };
    for (const regex of [false, true]) {
      const result = await run(grep, { ...request, root: wsDir, regex });
      expect(result.isError, result.content).toBeFalsy();
      expect(result.content).toContain('complete=true');
      const found = filenames.filter(name => result.content.includes(path.join(wsDir, name)));
      expect(found).toEqual(expected);
    }
    for (const name of filenames) {
      const root = path.join(wsDir, name);
      const result = await run(grep, { ...request, root });
      expect(result.isError, result.content).toBeFalsy();
      expect(result.content.includes(root), name).toBe(expected.some(file => file === name));
    }
  });

  it.each([false, true])('applies directory grep include globs after evaluating ignore rules (%s)', async (includeIgnored) => {
    const { tools, wsDir } = await buildTools();
    const visible = ['visible.TXT', 'nested/keep.txt'];
    const ignored = ['hidden.txt', 'generated/output.txt', 'nested/drop.txt', 'dotignored.txt'];
    fs.writeFileSync(path.join(wsDir, '.gitignore'), 'hidden.txt\ngenerated/\n');
    fs.writeFileSync(path.join(wsDir, '.ignore'), 'dotignored.txt\n');
    for (const relative of [...visible, ...ignored, 'excluded.txt', 'other.md']) {
      const file = path.join(wsDir, relative);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'needle present\n');
    }
    fs.writeFileSync(path.join(wsDir, 'nested', '.gitignore'), '*.txt\n!keep.txt\n');
    const expected = (includeIgnored ? [...visible, ...ignored] : visible).sort();
    const grep = getTool(tools, 'grep_files');
    for (const regex of [false, true]) {
      const result = await run(grep, {
        root: wsDir, pattern: 'needle', regex, glob: '*.txt',
        exclude_glob: ['EXCLUDED.TXT'], include_ignored: includeIgnored,
      });
      expect(result.isError, result.content).toBeFalsy();
      expect(result.content).toContain('complete=true');
      const paths = [...result.content.matchAll(/^file: (.+)$/gm)].map(match =>
        path.relative(wsDir, JSON.parse(match[1])).split(path.sep).join('/')).sort();
      expect(paths).toEqual(expected);
    }
  });

  it.for(['rg', 'walk'] as const)('keeps glob results consistent across file names and content searches (%s)', async (backend, { skip }) => {
    const { tools, wsDir } = await buildTools();
    const { listRepositoryFiles } = await import('../../../../src/main/model/core-agent/repository-search');
    fs.writeFileSync(path.join(wsDir, '.gitignore'), 'hidden.md\n');
    const names = ['NOTES.TXT', '.dot.txt', 'visible.md', 'hidden.md', 'skip7.txt', 'other.csv'];
    for (const name of names) {
      fs.writeFileSync(path.join(wsDir, name), 'needle present\n');
    }
    const savedPath = process.env.PATH;
    if (backend === 'walk') process.env.PATH = tmpDir;
    try {
      const listed = await listRepositoryFiles(wsDir, 1);
      if (backend === 'rg' && listed.backend !== 'rg') return skip();
      expect(listed.backend).toBe(backend);
      const filters = { include_glob: ['*.{txt,md}'], exclude_glob: ['skip[0-9].txt'] };
      const expected = ['.dot.txt', 'NOTES.TXT', 'visible.md'];
      const search = getTool(tools, 'search_files');
      const grep = getTool(tools, 'grep_files');
      for (const input of [filters, { query: filters.include_glob[0], exclude_glob: filters.exclude_glob }]) {
        const searchResult = await run(search, { root: wsDir, ...input });
        expect.soft(searchResult.isError, searchResult.content).toBeFalsy();
        expect.soft(searchResult.content).toContain('complete=true');
        const files = searchResult.content.includes('match(es)') ? searchResults(searchResult.content).files : [];
        expect.soft(files.map(file => file.name).sort()).toEqual(expected);
      }
      for (const regex of [false, true]) {
        const result = await run(grep, { root: wsDir, pattern: 'needle', regex, ...filters });
        expect.soft(result.isError, result.content).toBeFalsy();
        expect.soft(result.content).toContain('complete=true');
        expect.soft(names.filter(name => result.content.includes(JSON.stringify(path.join(wsDir, name)))).sort()).toEqual(expected);
      }
      for (const name of ['NOTES.TXT', 'skip7.txt']) {
        const result = await run(grep, { root: path.join(wsDir, name), pattern: 'needle', ...filters });
        expect.soft(result.isError, result.content).toBeFalsy();
        expect.soft(result.content).toContain('complete=true');
        expect.soft(result.content.includes('needle present')).toBe(name === 'NOTES.TXT');
      }
      const excluded = await run(search, { root: wsDir, query: '*.txt', exclude_glob: filters.exclude_glob });
      expect(searchResults(excluded.content).files.map(file => file.name).sort()).toEqual(['.dot.txt', 'NOTES.TXT']);
    } finally {
      process.env.PATH = savedPath;
    }
  });

  it('output_mode "files" returns file paths only (no line snippets)', async () => {
    const { tools, wsDir } = await buildTools();
    // Repeated lines in one file must not consume the other file's slot.
    fs.writeFileSync(path.join(wsDir, 'a.md'), 'banana\n'.repeat(500));
    fs.writeFileSync(path.join(wsDir, 'b.md'), 'banana\n'.repeat(500));
    const r = await run(getTool(tools, 'grep_files'), {
      pattern: 'banana', output_mode: 'files', max_results: 2, context_lines: 3,
    });
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain('a.md');
    expect(r.content).toContain('b.md');
    expect(r.content).toContain('file(s) with matches');
    expect(r.content).not.toMatch(/a\.md:\d/);   // no per-line snippet form
  });

  it.each(['text', 'docx'])('preserves content, file and count results for one %s source', async (kind) => {
    const { tools, wsDir } = await buildTools();
    const root = path.join(wsDir, kind === 'text' ? 'notes.md' : 'notes.docx');
    const paragraphs = ['before', 'Banana first', 'middle', 'Banana second', 'after'];
    fs.writeFileSync(root, kind === 'text'
      ? paragraphs.join('\n')
      : makeMinimalDocx({ paragraphs }));
    const grep = getTool(tools, 'grep_files');
    for (const output_mode of ['content', 'files', 'count']) {
      const result = await run(grep, { root, pattern: 'Banana', output_mode, context_lines: 3 });
      expect(result.isError).toBeFalsy();
      expect(result.content).toContain(output_mode === 'content' ? `file: ${JSON.stringify(root)}` : root);
      if (output_mode === 'content') {
        expect(result.content).toContain('2 match(es)');
        for (const paragraph of paragraphs) expect(result.content).toContain(paragraph);
      } else {
        for (const paragraph of paragraphs) expect(result.content).not.toContain(paragraph);
        expect(result.content).toContain(output_mode === 'files' ? '1 file(s) with matches' : `${root}: 2`);
      }
    }
  });

  it('output_mode "count" reports matches per file', async () => {
    const { tools, wsDir } = await buildTools();
    fs.writeFileSync(path.join(wsDir, 'a.md'), 'banana\nbanana again\nno');
    const r = await run(getTool(tools, 'grep_files'), { pattern: 'banana', output_mode: 'count' });
    expect(r.isError).toBeFalsy();
    expect(r.content).toMatch(/a\.md: 2/);
  });

  it('reports no glob match distinctly', async () => {
    const { tools, wsDir } = await buildTools();
    fs.writeFileSync(path.join(wsDir, 'a.md'), 'banana');
    const r = await run(getTool(tools, 'grep_files'), { pattern: 'banana', glob: '*.nope' });
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain('No files matched glob');
  });

  it('supports include/exclude globs, case sensitivity, line columns, and context', async () => {
    const { tools, wsDir } = await buildTools();
    fs.mkdirSync(path.join(wsDir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(wsDir, 'vendor'), { recursive: true });
    fs.writeFileSync(path.join(wsDir, 'src', 'main.ts'), 'before\nNeedle here\nafter\nneedle lower\n');
    fs.writeFileSync(path.join(wsDir, 'vendor', 'skip.ts'), 'Needle vendor\n');
    const r = await run(getTool(tools, 'grep_files'), {
      pattern: 'Needle',
      case_sensitive: true,
      include_glob: ['**/*.ts'],
      exclude_glob: ['vendor/**'],
      context_lines: 1,
      max_results: 1,
    });
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain(`file: ${JSON.stringify(path.join(wsDir, 'src', 'main.ts'))}\n  -1-  before\n  :2:1  Needle`);
    expect(r.content).toContain('before');
    expect(r.content).toContain('after');
    expect(r.content).not.toContain('needle lower');
    expect(r.content).not.toContain('vendor');
    expect(r.content).toContain('capped at 1');
  });
});
