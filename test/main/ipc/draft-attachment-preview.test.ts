import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import nativeFs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { trustedIpcSender } from '../../helpers/trusted-ipc-sender';
import { makeMinimalDocx } from '../../fixtures/make-minimal-docx';

type InvokeFn = (
  event: unknown,
  request: { channel: string; payload?: unknown },
) => Promise<{ ok: boolean; error?: string } & Record<string, unknown>>;

let invokeHandler: InvokeFn | null = null;
let tempRoot: string;
let previousWorkspaceRoot: string | undefined;
const TEST_UID = 'draft-preview-user';
let attachments: typeof import('../../../src/main/features/chat_attachments');
const { ipcWarnings } = vi.hoisted(() => ({ ipcWarnings: vi.fn() }));
vi.mock('../../../src/main/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/main/logger')>();
  return { ...actual, createLogger: (scope: string) => {
    const logger = actual.createLogger(scope);
    if (scope !== 'ipc') return logger;
    return { ...logger, warn: (...args: Parameters<typeof logger.warn>) => {
      ipcWarnings(...args);
      logger.warn(...args);
    } };
  } };
});

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getVersion: vi.fn(() => '1.6.5'),
    on: vi.fn(),
    off: vi.fn(),
  },
  ipcMain: {
    handle: (channel: string, handler: InvokeFn) => {
      if (channel === 'orkas.invoke') invokeHandler = handler;
    },
    on: vi.fn(),
  },
  shell: {
    openExternal: vi.fn(async () => undefined),
    openPath: vi.fn(async () => ''),
    showItemInFolder: vi.fn(),
  },
  BrowserWindow: { getAllWindows: vi.fn(() => []), getFocusedWindow: vi.fn(() => null) },
  dialog: { showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] })) },
  systemPreferences: {
    getMediaAccessStatus: vi.fn(() => 'granted'),
    askForMediaAccess: vi.fn(async () => true),
  },
}));

beforeAll(async () => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-draft-preview-'));
  previousWorkspaceRoot = process.env.ORKAS_WORKSPACE_ROOT;
  process.env.ORKAS_WORKSPACE_ROOT = tempRoot;
  invokeHandler = null;
  vi.resetModules();

  const users = await import('../../../src/main/features/users');
  users.activateUser(TEST_UID);
  attachments = await import('../../../src/main/features/chat_attachments');
  const ipc = await import('../../../src/main/ipc/index');
  ipc.register();
});

afterAll(() => {
  if (previousWorkspaceRoot === undefined) delete process.env.ORKAS_WORKSPACE_ROOT;
  else process.env.ORKAS_WORKSPACE_ROOT = previousWorkspaceRoot;
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

function call(channel: string, payload: unknown): ReturnType<InvokeFn> {
  if (!invokeHandler) throw new Error('invoke handler not registered');
  return invokeHandler({ sender: trustedIpcSender() }, { channel, payload });
}

describe('IPC draft attachment preview scope', () => {
  it('lists the whole task attachment pool without restoring sent files into the composer', async () => {
    const cid = 'attachment-inventory';
    await uploadAndResolve(cid, 'sent.txt', 'sent');
    await uploadAndResolve(cid, 'pending.txt', 'pending');
    await uploadAndResolve('other-attachment-task', 'foreign.txt', 'foreign');
    const chatsDir = path.join(tempRoot, TEST_UID, 'cloud', 'chats');
    fs.mkdirSync(chatsDir, { recursive: true });
    fs.writeFileSync(path.join(chatsDir, `${cid}.jsonl`), JSON.stringify({
      role: 'user', attachments: ['sent.txt'], text: 'Earlier upload',
    }) + '\n');
    const pending = await call('conversations.attachments.list', { cid });
    expect(pending.ok).toBe(true);
    expect((pending.items as any[]).map(item => item.name)).toEqual(['pending.txt']);
    const all = await call('conversations.attachments.list', { cid, scope: 'all' });
    expect(all.ok).toBe(true);
    expect((all.items as any[]).map(item => item.name)).toEqual(['pending.txt', 'sent.txt']);
    expect((all.items as any[]).every(item => item.bytes > 0)).toBe(true);
    const again = await call('conversations.attachments.list', { cid });
    expect((again.items as any[]).map(item => item.name)).toEqual(['pending.txt']);
  });

  it('rejects relative or malformed preview paths and preview requests from child frames', async () => {
    for (const channel of ['workspace.statPath', 'produced.readText', 'produced.officePreviewHtml', 'produced.grantHtmlPreviewAssets']) {
      for (const path of ['relative.md', 'file:///tmp/report.md', '/tmp/bad\0.md']) {
        expect(await call(channel, { path })).toMatchObject({ ok: false });
      }
      const sender = trustedIpcSender({ mainFrame: {} });
      expect(await invokeHandler!({ sender, senderFrame: {} }, { channel, payload: { path: '/tmp/report.md' } }))
        .toMatchObject({ ok: false, code: 'E_IPC_SENDER' });
    }
  });

  it('reads an unregistered external Unicode file without granting writes or deletion', async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-external-preview-'));
    try {
      const file = path.join(outside, '交接 100% #1.md');
      const body = '# External preview\r\n完整内容\r\n';
      fs.writeFileSync(file, body);
      expect(await call('workspace.statPath', { path: file })).toMatchObject({ ok: true, exists: true, isFile: true, readOnly: true });
      expect(await call('produced.readText', { path: file })).toMatchObject({ ok: true, text: body });
      for (const [channel, extra] of [
        ['produced.writeText', { content: 'overwrite' }], ['workspace.deletePath', {}],
      ] as const) {
        expect(await call(channel, { path: file, ...extra })).toMatchObject({ ok: false });
        expect(fs.readFileSync(file, 'utf8')).toBe(body);
      }
      const workspace = (await import('../../../src/main/features/user_workspace')).getWorkspacePath(TEST_UID);
      fs.mkdirSync(workspace, { recursive: true });
      const editable = path.join(workspace, 'editable.txt');
      fs.writeFileSync(editable, 'before');
      expect(await call('workspace.statPath', { path: editable })).toMatchObject({ ok: true, readOnly: false });
      const { editRevision } = await call('produced.readText', { path: editable });
      expect(await call('produced.writeText', { path: editable, content: 'after', editRevision })).toMatchObject({ ok: true });
      expect(fs.readFileSync(editable, 'utf8')).toBe('after');
    } finally { fs.rmSync(outside, { recursive: true, force: true }); }
  });

  it('keeps external Office previews, missing files and text size limits on their existing result paths', async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-external-formats-'));
    try {
      const doc = path.join(outside, 'brief.docx');
      fs.writeFileSync(doc, makeMinimalDocx({ paragraphs: ['External document evidence'] }));
      const result = await call('produced.officePreviewHtml', { path: doc });
      expect(result).toMatchObject({ ok: true, kind: 'word' });
      expect(result.html).toContain('External document evidence');
      const missing = path.join(outside, 'missing.md');
      expect(await call('workspace.statPath', { path: missing })).toMatchObject({ ok: true, exists: false });
      expect(await call('produced.readText', { path: missing })).toMatchObject({ ok: false, error: 'not_found' });
      const large = path.join(outside, 'large.txt');
      fs.writeFileSync(large, Buffer.alloc(2 * 1024 * 1024 + 1, 65));
      expect(await call('produced.readText', { path: large })).toMatchObject({ ok: false, error: 'too_large', cap: 2 * 1024 * 1024 });
      expect(fs.statSync(large).size).toBe(2 * 1024 * 1024 + 1);
    } finally { fs.rmSync(outside, { recursive: true, force: true }); }
  });

  it.each(['global', 'project', 'draft'] as const)('previews a %s todo attachment through the real read-only IPC chain', async (scope) => {
    const pt = await import('../../../src/main/features/project_tasks');
    const project = scope === 'global' ? null : await call('projects.create', { name: `Todo preview ${scope}` });
    const projectId = project ? (project.project as { project_id: string }).project_id : '';
    const taskId = scope === 'draft' ? 't_aabbccddeeff'
      : (await pt.createTask(TEST_UID, projectId, { content: 'Read document' }) as any).task.id;
    await expect(call('projects.tasks.attachments.upload', {
      projectId, taskId, name: 'brief.txt', dataBase64: Buffer.from('Todo document bytes').toString('base64'),
    })).resolves.toMatchObject({ ok: true, name: 'brief.txt' });
    const resolved = await call('projects.tasks.attachments.absPath', { projectId, taskId, name: 'brief.txt' });
    expect(resolved.ok).toBe(true);
    await expect(call('workspace.statPath', { projectId, path: resolved.path })).resolves.toMatchObject({ ok: true, isFile: true });
    await expect(call('produced.readText', { projectId, path: resolved.path })).resolves.toMatchObject({ ok: true, text: 'Todo document bytes' });
    await expect(call('savedApps.inspectBundleFromPath', { projectId, path: resolved.path })).resolves.toMatchObject({ ok: true, canSave: false });
    // Preview permission must not also authorize editing the file through the viewer.
    await expect(call('produced.writeText', { projectId, path: resolved.path, content: 'Changed' })).resolves.toMatchObject({ ok: false });
    expect(fs.readFileSync(String(resolved.path), 'utf8')).toBe('Todo document bytes');
    for (const name of ['../brief.txt', 'missing.txt', 'folder/brief.txt']) {
      await expect(call('projects.tasks.attachments.absPath', { projectId, taskId, name })).resolves.toMatchObject({ ok: false });
    }
    if (projectId) {
      await expect(call('produced.readText', { path: resolved.path })).resolves.toMatchObject({ ok: false });
    }
  });

  it('denies attachment symlinks, foreign accounts and foreign project paths', async () => {
    const pt = await import('../../../src/main/features/project_tasks');
    const paths = await import('../../../src/main/paths');
    const a = await call('projects.create', { name: 'Scope A' });
    const b = await call('projects.create', { name: 'Scope B' });
    const pid = (a.project as any).project_id;
    const otherPid = (b.project as any).project_id;
    const tid = 't_123456abcdef';
    await pt.uploadTaskAttachment(TEST_UID, pid, tid, 'safe.txt', Buffer.from('Own bytes'));
    const own = await call('projects.tasks.attachments.absPath', { projectId: pid, taskId: tid, name: 'safe.txt' });
    await expect(call('produced.readText', { projectId: otherPid, path: own.path })).resolves.toMatchObject({ ok: false });
    const foreign = paths.userTaskAttachmentsDir('foreign-preview-user', tid);
    fs.mkdirSync(foreign, { recursive: true });
    fs.writeFileSync(path.join(foreign, 'safe.txt'), 'Foreign bytes');
    await expect(call('produced.readText', { path: path.join(foreign, 'safe.txt') })).resolves.toMatchObject({ ok: false });
    const link = path.join(paths.projectTaskAttachmentsDir(TEST_UID, pid, tid), 'link.txt');
    fs.symlinkSync(path.join(foreign, 'safe.txt'), link);
    await expect(call('projects.tasks.attachments.absPath', { projectId: pid, taskId: tid, name: 'link.txt' })).resolves.toMatchObject({ ok: false });
    await expect(call('produced.readText', { projectId: pid, path: link })).resolves.toMatchObject({ ok: false });
  });

  async function uploadAndResolve(cid: string, name: string, body: string): Promise<string> {
    await expect(attachments.uploadAttachment(
      TEST_UID,
      cid,
      name,
      Buffer.from(body),
    )).resolves.toMatchObject({ ok: true });
    const resolved = attachments.resolveAttachmentAbsPath(TEST_UID, cid, name);
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) throw new Error(resolved.error);
    return resolved.absPath;
  }

  it.each([
    ['contexts.attachToDraft', { cid: '', relPath: 'private-marker.md' }, 'input_validation'],
    ['contexts.attachToDraft', { cid: 'main_chat', relPath: 'private-marker.md' }, 'source_resolve'],
    ['projects.files.attachToDraft', { cid: 'main_chat', projectId: '', name: 'private-marker.md' }, 'input_validation'],
  ])('returns bounded stage information for %s failures without creating draft files', async (channel, payload, stage) => {
    const result = await call(channel, payload);
    expect(result).toMatchObject({ ok: false, failure_stage: stage,
      failure_kind: stage === 'source_resolve' ? 'not_found' : 'operation_failed' });
    expect(result.error).toBeTypeOf('string');
    expect(fs.existsSync(path.join(tempRoot, TEST_UID, 'local/chat_attachment_drafts/main_chat'))).toBe(false);
  });

  async function libraryFixture(scope: 'global' | 'project', tag: string, ext = 'pdf') {
    const paths = await import('../../../src/main/paths');
    const name = `private-${tag}.${ext}`;
    let root: string;
    let channel: string;
    let payload: Record<string, unknown>;
    if (scope === 'global') {
      root = paths.userContextsDir(TEST_UID);
      channel = 'contexts.attachToDraft';
      payload = { cid: 'main_chat', relPath: name };
    } else {
      const created = await call('projects.create', { name: `Diagnostic fixture ${tag}` });
      expect(created.ok).toBe(true);
      const projectId = (created.project as { project_id: string }).project_id;
      root = paths.projectFilesDir(TEST_UID, projectId);
      channel = 'projects.files.attachToDraft';
      payload = { cid: `projchat-${projectId}`, projectId, name };
    }
    fs.mkdirSync(root, { recursive: true });
    const source = path.join(root, name);
    fs.writeFileSync(source, `unique bytes ${scope} ${tag}`);
    return { source, channel, payload };
  }

  it.each(['global', 'project'] as const)('isolates %s Library selections in a queued edit', async scope => {
    const fixture = await libraryFixture(scope, 'queue', 'txt');
    const cid = 'library-edit-' + scope;
    const content = fs.readFileSync(fixture.source, 'utf8');
    const original = await uploadAndResolve(cid, 'draft.txt', content);
    const payload = { ...fixture.payload, cid, displacedNames: ['draft.txt'] };
    const name = path.basename(fixture.source);
    expect(await call(fixture.channel, payload)).toMatchObject({ ok: true, info: { name } });
    expect(await call(fixture.channel, payload)).toMatchObject({ ok: true, info: { name } });
    expect(await call('conversations.attachments.delete', { cid, name })).toMatchObject({ ok: true });
    expect(fs.readFileSync(original, 'utf8')).toBe(content);
    expect(attachments.listPendingAttachments(TEST_UID, cid).map(item => item.name)).toEqual(['draft.txt']);
  });

  it.each(['global', 'project'] as const)('preserves %s Library copy errors and permits a clean deduplicated retry', async (scope) => {
    const fixture = await libraryFixture(scope, 'copy');
    const cid = String(fixture.payload.cid);
    const existingPath = await uploadAndResolve(cid, `existing-${scope}.txt`, 'keep existing attachment');
    const before = attachments.listPendingAttachments(TEST_UID, cid);
    for (const [errno, expected] of [['ENOSPC', 'disk_full'], ['EACCES', 'permission_denied'], ['EPERM', 'permission_denied'], ['ENOENT', 'not_found'], ['ENOTDIR', 'not_found'], ['EIO', 'operation_failed']]) {
      // An opaque message proves the diagnostic comes from errno, not text guessing.
      const copy = vi.spyOn(fs.promises, 'copyFile').mockRejectedValueOnce(Object.assign(new Error('opaque failure'), { code: errno }));
      try {
        const result = await call(fixture.channel, fixture.payload);
        expect(copy).toHaveBeenCalledTimes(1);
        expect(result).toMatchObject({ ok: false, code: 'E_UNKNOWN', error: 'opaque failure', failure_stage: 'attachment_import', failure_kind: expected });
        expect(attachments.listPendingAttachments(TEST_UID, cid)).toEqual(before);
        expect(fs.readFileSync(existingPath, 'utf8')).toBe('keep existing attachment');
        expect(fs.readFileSync(fixture.source, 'utf8')).toBe(`unique bytes ${scope} copy`);
      } finally { copy.mockRestore(); }
    }
    const first = await call(fixture.channel, fixture.payload);
    const repeat = await call(fixture.channel, fixture.payload);
    expect(first.ok).toBe(true);
    expect(repeat).toEqual(first);
    expect(attachments.listPendingAttachments(TEST_UID, String(fixture.payload.cid)).filter((file) => file.name === path.basename(fixture.source))).toHaveLength(1);
  });

  it.each(['global', 'project'] as const)('reports %s disk-full once in the main log without private error text', async (scope) => {
    const fixture = await libraryFixture(scope, 'log');
    const cid = String(fixture.payload.cid);
    const before = attachments.listPendingAttachments(TEST_UID, cid);
    const start = ipcWarnings.mock.calls.length;
    const copy = vi.spyOn(fs.promises, 'copyFile').mockRejectedValue(
      Object.assign(new Error('ENOSPC: PRIVATE_FILE_PATH'), { code: 'ENOSPC' }),
    );
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        expect(await call(fixture.channel, fixture.payload)).toMatchObject({
          ok: false, code: 'E_STORAGE_FULL', error: 'ENOSPC: PRIVATE_FILE_PATH',
          failure_stage: 'attachment_import', failure_kind: 'disk_full',
        });
        expect(attachments.listPendingAttachments(TEST_UID, cid)).toEqual(before);
      }
      const records = ipcWarnings.mock.calls.slice(start);
      expect(records).toEqual([['invoke returned failure', {
        channel: fixture.channel, code: 'E_STORAGE_FULL',
        failure_stage: 'attachment_import', failure_kind: 'disk_full',
      }]]);
      expect(JSON.stringify(records)).not.toContain('PRIVATE_FILE_PATH');
    } finally { copy.mockRestore(); }
    expect((await call(fixture.channel, fixture.payload)).ok).toBe(true);
  });

  it.each(['global', 'project'] as const)('recovers when a %s source disappears between resolution and import', async (scope) => {
    const fixture = await libraryFixture(scope, 'disappeared');
    const cid = String(fixture.payload.cid);
    const before = attachments.listPendingAttachments(TEST_UID, cid);
    const bytes = fs.readFileSync(fixture.source);
    const stat = nativeFs.statSync;
    let sourceStats = 0;
    const spy = vi.spyOn(nativeFs, 'statSync').mockImplementation(((target: fs.PathLike, ...args: any[]) => {
      // Global resolution stats once; project resolution uses lstat. Delete at
      // the import boundary and let the real filesystem produce ENOENT.
      if (String(target) === fixture.source && ++sourceStats === (scope === 'global' ? 2 : 1)) fs.unlinkSync(fixture.source);
      return (stat as any)(target, ...args);
    }) as any);
    syncBuiltinESMExports();
    try {
      expect(await call(fixture.channel, fixture.payload)).toMatchObject({
        ok: false, error: 'file not found', failure_stage: 'attachment_import', failure_kind: 'not_found',
      });
      expect(fs.existsSync(fixture.source)).toBe(false);
      expect(attachments.listPendingAttachments(TEST_UID, cid)).toEqual(before);
    } finally { spy.mockRestore(); syncBuiltinESMExports(); }
    fs.writeFileSync(fixture.source, bytes);
    const first = await call(fixture.channel, fixture.payload);
    expect(first.ok).toBe(true);
    expect(await call(fixture.channel, fixture.payload)).toEqual(first);
    const resolved = attachments.resolveAttachmentAbsPath(TEST_UID, cid, (first.info as { name: string }).name);
    if (!resolved.ok) throw new Error('restored attachment missing');
    expect(fs.readFileSync(resolved.absPath)).toEqual(bytes);
    expect(attachments.listPendingAttachments(TEST_UID, cid)).toHaveLength(before.length + 1);
  });

  it.each(['pdf', 'txt'])('retains %s read failures during hashing or UTF-8 validation', async (ext) => {
    const fixture = await libraryFixture('global', `read-${ext}`, ext);
    const read = nativeFs.createReadStream;
    const spy = vi.spyOn(nativeFs, 'createReadStream').mockImplementation((target, options) => {
      const stream = read(target, options);
      if (String(target) === fixture.source) stream.destroy(Object.assign(new Error('opaque read failure'), { code: 'EACCES' }));
      return stream;
    });
    syncBuiltinESMExports();
    try {
      expect(await call(fixture.channel, fixture.payload)).toMatchObject({
        ok: false, code: 'E_UNKNOWN', error: 'opaque read failure',
        failure_stage: 'attachment_import', failure_kind: 'permission_denied',
      });
    } finally { spy.mockRestore(); syncBuiltinESMExports(); }
    expect((await call(fixture.channel, fixture.payload)).ok).toBe(true);
  });

  it.each(['global', 'project'] as const)('retains %s source access failure while preserving its existing caller error', async (scope) => {
    const fixture = await libraryFixture(scope, 'source');
    const method = scope === 'global' ? 'statSync' : 'lstatSync';
    const original = nativeFs[method];
    const spy = vi.spyOn(nativeFs, method).mockImplementation(((target: fs.PathLike, ...args: any[]) => {
      if (String(target) === fixture.source) throw Object.assign(new Error('PRIVATE_PATH'), { code: 'EACCES' });
      return (original as any)(target, ...args);
    }) as any);
    const exists = nativeFs.existsSync;
    const existsSpy = scope === 'global' ? vi.spyOn(nativeFs, 'existsSync').mockImplementation((target) => String(target) === fixture.source ? false : exists(target)) : null;
    syncBuiltinESMExports();
    try {
      const result = await call(fixture.channel, fixture.payload);
      expect(result).toMatchObject({ ok: false, failure_stage: 'source_resolve', failure_kind: 'permission_denied', code: scope === 'global' ? 'ENOENT' : 'E_UNKNOWN' });
      expect(result.error).not.toContain('PRIVATE_PATH');
    } finally { spy.mockRestore(); existsSpy?.mockRestore(); syncBuiltinESMExports(); }
  });

  it('stats and reads a completed Commander composer attachment', async () => {
    const absPath = await uploadAndResolve(
      'main_chat',
      'commander-draft.md',
      '# Commander draft\n',
    );

    await expect(call('workspace.statPath', {
      path: absPath,
      cid: 'main_chat',
    })).resolves.toMatchObject({ ok: true, exists: true, isFile: true });
    await expect(call('produced.readText', {
      path: absPath,
      cid: 'main_chat',
    })).resolves.toMatchObject({ ok: true, text: '# Commander draft\n' });
  });

  it('stats and reads a completed Project composer attachment', async () => {
    const cid = 'projchat-project-preview';
    const absPath = await uploadAndResolve(cid, 'project-draft.md', '# Project draft\n');

    await expect(call('workspace.statPath', {
      path: absPath,
      cid,
    })).resolves.toMatchObject({ ok: true, exists: true, isFile: true });
    await expect(call('produced.readText', {
      path: absPath,
      cid,
    })).resolves.toMatchObject({ ok: true, text: '# Project draft\n' });
  });

  it('preserves preview access for a sent conversation attachment', async () => {
    const cid = 'conversation-preview';
    const absPath = await uploadAndResolve(cid, 'sent-note.md', '# Sent note\n');

    await expect(call('workspace.statPath', {
      path: absPath,
      cid,
    })).resolves.toMatchObject({ ok: true, exists: true, isFile: true });
    await expect(call('produced.readText', {
      path: absPath,
      cid,
    })).resolves.toMatchObject({ ok: true, text: '# Sent note\n' });
  });

  it('rejects cross-draft preview even when both files exist', async () => {
    const commanderPath = await uploadAndResolve('main_chat', 'isolated-main.md', 'main');
    const projectCid = 'projchat-isolated-project';
    const projectPath = await uploadAndResolve(projectCid, 'isolated-project.md', 'project');

    await expect(call('workspace.statPath', {
      path: projectPath,
      cid: 'main_chat',
    })).resolves.toMatchObject({ ok: false, error: 'path is outside the user workspace' });
    await expect(call('workspace.statPath', {
      path: commanderPath,
      cid: projectCid,
    })).resolves.toMatchObject({ ok: false, error: 'path is outside the user workspace' });
  });

  it('rejects a draft path when cid is omitted', async () => {
    const absPath = await uploadAndResolve(
      'main_chat',
      'missing-cid.md',
      'must stay scoped',
    );

    await expect(call('workspace.statPath', {
      path: absPath,
    })).resolves.toMatchObject({ ok: false, error: 'path is outside the user workspace' });
  });
});
