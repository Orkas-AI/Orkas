import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as crypto from 'node:crypto';

const embedMocks = vi.hoisted(() => ({
  embedTexts: vi.fn(async (texts: string[]) => texts.map(() => new Array(512).fill(0))),
  embedQuery: vi.fn(async () => new Array(512).fill(0)),
}));

vi.mock('electron', () => ({
  app: { isPackaged: false },
  ipcMain: { handle: vi.fn(), on: vi.fn() },
  dialog: { showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] })) },
  BrowserWindow: { getAllWindows: vi.fn(() => []), getFocusedWindow: vi.fn(() => null) },
  shell: { showItemInFolder: vi.fn(), openPath: vi.fn(async () => '') },
}));

vi.mock('../../../src/main/features/kb_embed', () => ({
  embedTexts: embedMocks.embedTexts,
  embedQuery: embedMocks.embedQuery,
  closeEmbedder: () => {},
}));

let tmpDir: string;
let prevWs: string | undefined;
const TEST_UID = 'uLibraryWrite';

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-library-write-'));
  prevWs = process.env.ORKAS_WORKSPACE_ROOT;
  process.env.ORKAS_WORKSPACE_ROOT = tmpDir;
  vi.resetModules();
  embedMocks.embedTexts.mockReset();
  embedMocks.embedTexts.mockImplementation(async (texts: string[]) => (
    texts.map(() => new Array(512).fill(0))
  ));
  embedMocks.embedQuery.mockReset();
  embedMocks.embedQuery.mockResolvedValue(new Array(512).fill(0));
  const users = await import('../../../src/main/features/users');
  users.activateUser(TEST_UID);
});

afterEach(async () => {
  try {
    const vec = await import('../../../src/main/features/vec_store');
    vec.closeAllVecStores();
  } catch { /* ignore */ }
  process.env.ORKAS_WORKSPACE_ROOT = prevWs;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function ctx(userId = TEST_UID): any {
  return {
    userId,
    user: { user_id: userId, created_at: new Date(0).toISOString() },
    sender: {},
  };
}

describe('library.writeText', () => {
  it('does not recreate a deleted project vector store when in-flight embedding settles late', async () => {
    const projects = await import('../../../src/main/features/projects');
    const projectLibrary = await import('../../../src/main/features/project_library_indexer');
    const { projectFilesDir, projectLocalDir } = await import('../../../src/main/paths');
    const project = await projects.createProject(TEST_UID, 'Delete During Index');
    if (!project.ok) throw new Error('project precondition failed');
    const projectId = project.project.project_id;
    const source = path.join(projectFilesDir(TEST_UID, projectId), 'late.md');
    fs.mkdirSync(path.dirname(source), { recursive: true });
    fs.writeFileSync(source, 'content whose embedding finishes after deletion', 'utf8');

    let releaseEmbedding: ((vectors: number[][]) => void) | null = null;
    embedMocks.embedTexts.mockImplementationOnce(() => new Promise<number[][]>((resolve) => {
      releaseEmbedding = resolve;
    }));
    projectLibrary.enqueue(TEST_UID, projectId, 'late.md');
    await vi.waitFor(() => expect(embedMocks.embedTexts).toHaveBeenCalledOnce());

    const deleted = await projects.deleteProject(TEST_UID, projectId);
    expect(deleted.ok).toBe(true);
    releaseEmbedding?.([new Array(512).fill(0)]);
    await projectLibrary.drain(TEST_UID);

    expect(fs.existsSync(projectLocalDir(TEST_UID, projectId))).toBe(false);
    expect(await projects.projectExists(TEST_UID, projectId)).toBe(false);
  });

  it('recovers an orphaned project processing row and completes it', async () => {
    const projects = await import('../../../src/main/features/projects');
    const projectLibrary = await import('../../../src/main/features/project_library_indexer');
    const vec = await import('../../../src/main/features/vec_store');
    const { projectFilesDir, projectLibraryVectorDbPath } = await import('../../../src/main/paths');
    const project = await projects.createProject(TEST_UID, 'Recovery Project');
    if (!project.ok) throw new Error('project precondition failed');
    const projectId = project.project.project_id;
    const name = 'orphan.md';
    const body = 'project crash recovery';
    const source = path.join(projectFilesDir(TEST_UID, projectId), name);
    fs.mkdirSync(path.dirname(source), { recursive: true });
    fs.writeFileSync(source, body, 'utf8');
    const stat = fs.statSync(source);
    const store = vec.openVecStore(path.dirname(projectLibraryVectorDbPath(TEST_UID, projectId)));
    await store.setFileStatus(name, 'processing', {
      kind: 'text',
      bytes: stat.size,
      mtime: stat.mtimeMs / 1000,
      sha1: crypto.createHash('sha1').update(body).digest('hex'),
    });

    const result = await projectLibrary.reconcile(TEST_UID, projectId);
    expect(result.recoveredProcessing).toBe(1);
    await projectLibrary.drain(TEST_UID);
    expect(projectLibrary.getFileByPath(TEST_UID, projectId, name)?.status).toBe('ready');
  });

  it('keeps project vectors when a reconcile snapshot is temporarily unreadable', async () => {
    const projects = await import('../../../src/main/features/projects');
    const projectLibrary = await import('../../../src/main/features/project_library_indexer');
    const { projectFilesDir } = await import('../../../src/main/paths');
    const project = await projects.createProject(TEST_UID, 'Incomplete Snapshot');
    if (!project.ok) throw new Error('project precondition failed');
    const projectId = project.project.project_id;
    const root = projectFilesDir(TEST_UID, projectId);
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, 'keep.md'), 'keep indexed data', 'utf8');
    await projectLibrary.reconcile(TEST_UID, projectId);
    await projectLibrary.drain(TEST_UID);
    expect(projectLibrary.getFileByPath(TEST_UID, projectId, 'keep.md')?.status).toBe('ready');

    const backup = `${root}.backup`;
    fs.renameSync(root, backup);
    fs.writeFileSync(root, 'not a directory', 'utf8');
    try {
      const result = await projectLibrary.reconcile(TEST_UID, projectId);
      expect(result).toMatchObject({ incomplete: true, enqueuedDelete: 0 });
      expect(projectLibrary.getFileByPath(TEST_UID, projectId, 'keep.md')?.status).toBe('ready');
    } finally {
      fs.rmSync(root, { force: true });
      fs.renameSync(backup, root);
    }
  });

  it('writes archived chat text into the owning project Library when cid is project-scoped', async () => {
    const projects = await import('../../../src/main/features/projects');
    const chats = await import('../../../src/main/features/chats');
    const projectLibrary = await import('../../../src/main/features/project_library_indexer');
    const { projectFilesDir, userContextsDir } = await import('../../../src/main/paths');
    const { _libraryWriteTextForTest } = await import('../../../src/main/ipc/index');

    const project = await projects.createProject(TEST_UID, 'Project Library');
    if (!project.ok) throw new Error('project precondition failed');
    const projectId = project.project.project_id;
    const conv = await chats.createConversation(TEST_UID, { projectId });

    const res = await _libraryWriteTextForTest({
      cid: conv.conversation_id,
      targetPath: 'notes/message.md',
      content: 'project-scoped message',
    }, ctx());

    expect(res.ok).toBe(true);
    expect(res.scope).toBe('project');
    expect(res.projectId).toBe(projectId);
    const projectFile = path.join(projectFilesDir(TEST_UID, projectId), 'notes', 'message.md');
    expect(fs.readFileSync(projectFile, 'utf8')).toBe('project-scoped message');
    expect(fs.existsSync(path.join(userContextsDir(TEST_UID), 'notes', 'message.md'))).toBe(false);

    await projectLibrary.drain(TEST_UID);
  });

  it('keeps archived chat text in the global Library when no project scope exists', async () => {
    const chats = await import('../../../src/main/features/chats');
    const { userContextsDir } = await import('../../../src/main/paths');
    const { _libraryWriteTextForTest } = await import('../../../src/main/ipc/index');

    const conv = await chats.createConversation(TEST_UID);
    const res = await _libraryWriteTextForTest({
      cid: conv.conversation_id,
      targetPath: 'messages/global.md',
      content: 'global message',
    }, ctx());

    expect(res.ok).toBe(true);
    expect(res.scope).toBe('global');
    expect(fs.readFileSync(path.join(userContextsDir(TEST_UID), 'messages', 'global.md'), 'utf8')).toBe('global message');
  });

  it('keeps simultaneous archives distinct from the occupied path in either Library', async () => {
    const { _libraryWriteTextForTest } = await import('../../../src/main/ipc/index');
    const { projectFilesDir, userContextsDir } = await import('../../../src/main/paths');
    const { createProject } = await import('../../../src/main/features/projects');
    const project = await createProject(TEST_UID, 'Concurrent archives');
    if (!project.ok) throw new Error('project precondition failed');
    const projectId = project.project.project_id;
    const destinations = [
      { root: userContextsDir(TEST_UID), targetScope: { type: 'global' } },
      { root: projectFilesDir(TEST_UID, projectId), targetScope: { type: 'project', projectId } },
    ];
    for (const { root, targetScope } of destinations) {
      const targetPath = 'notes/update.md';
      const first = { targetScope, targetPath, content: 'Original archive' };
      expect(await _libraryWriteTextForTest(first, ctx())).toMatchObject({ ok: true, path: targetPath });
      const conflict = await _libraryWriteTextForTest({ ...first, content: 'Other archive' }, ctx());
      expect(conflict).toMatchObject({ ok: false, collision: { editRevision: expect.any(String) } });
      const results = await Promise.all(['Amber report', 'Blue report'].map(content => (
        _libraryWriteTextForTest({ ...first, content, archiveAction: 'keep_both' }, ctx())
      )));
      expect(results.every(result => result.ok)).toBe(true);
      expect(results.map(result => result.path).sort()).toEqual(['notes/update-2.md', 'notes/update-3.md']);
      expect(fs.readFileSync(path.join(root, targetPath), 'utf8')).toBe(first.content);
      expect(results.map(result => fs.readFileSync(path.join(root, result.path), 'utf8')).sort())
        .toEqual(['Amber report', 'Blue report']);
      expect(await _libraryWriteTextForTest({ ...first, targetPath: 'other-account.md', expectedUserId: 'different-user' }, ctx()))
        .toMatchObject({ ok: false, error: 'account_changed' });
      expect(fs.existsSync(path.join(root, 'other-account.md'))).toBe(false);
    }
    const indexer = await import('../../../src/main/features/project_library_indexer');
    await indexer.drain(TEST_UID);
  });
});

describe('library.importProduced', () => {
  it('preserves target folders when importing a produced file into a project Library', async () => {
    const projects = await import('../../../src/main/features/projects');
    const chats = await import('../../../src/main/features/chats');
    const userWorkspace = await import('../../../src/main/features/user_workspace');
    const projectLibrary = await import('../../../src/main/features/project_library_indexer');
    const { projectFilesDir } = await import('../../../src/main/paths');
    const { _libraryImportProducedForTest } = await import('../../../src/main/ipc/index');

    const project = await projects.createProject(TEST_UID, 'Produced Import');
    if (!project.ok) throw new Error('project precondition failed');
    const projectId = project.project.project_id;
    const conv = await chats.createConversation(TEST_UID, { projectId });

    const ws = userWorkspace.getWorkspacePath(TEST_UID, projectId);
    fs.mkdirSync(ws, { recursive: true });
    const source = path.join(ws, 'result.txt');
    fs.writeFileSync(source, 'produced body', 'utf8');

    const res = await _libraryImportProducedForTest({
      cid: conv.conversation_id,
      path: source,
      targetPath: 'reports/result.txt',
    }, ctx());

    expect(res.ok).toBe(true);
    expect(res.scope).toBe('project');
    expect(fs.readFileSync(path.join(projectFilesDir(TEST_UID, projectId), 'reports', 'result.txt'), 'utf8')).toBe('produced body');

    await projectLibrary.drain(TEST_UID);
  });

  it('keeps repeated produced-file imports as distinct project Library entries without leaking to global Library', async () => {
    const projects = await import('../../../src/main/features/projects');
    const chats = await import('../../../src/main/features/chats');
    const userWorkspace = await import('../../../src/main/features/user_workspace');
    const projectLibrary = await import('../../../src/main/features/project_library_indexer');
    const { projectFilesDir, userContextsDir } = await import('../../../src/main/paths');
    const { _libraryImportProducedForTest } = await import('../../../src/main/ipc/index');

    const project = await projects.createProject(TEST_UID, 'Repeated Produced Import');
    if (!project.ok) throw new Error('project precondition failed');
    const projectId = project.project.project_id;
    const conv = await chats.createConversation(TEST_UID, { projectId });
    const workspace = userWorkspace.getWorkspacePath(TEST_UID, projectId);
    fs.mkdirSync(workspace, { recursive: true });
    const source = path.join(workspace, 'poster.md');
    fs.writeFileSync(source, '# reusable project output', 'utf8');

    const first = await _libraryImportProducedForTest({
      cid: conv.conversation_id,
      path: source,
    }, ctx());
    const second = await _libraryImportProducedForTest({
      cid: conv.conversation_id,
      path: source,
    }, ctx());

    expect(first).toMatchObject({ ok: true, scope: 'project', projectId });
    expect(second).toMatchObject({ ok: true, scope: 'project', projectId });
    expect(first.info.relPath).not.toBe(second.info.relPath);
    expect(fs.readFileSync(path.join(projectFilesDir(TEST_UID, projectId), first.info.relPath), 'utf8'))
      .toBe('# reusable project output');
    expect(fs.readFileSync(path.join(projectFilesDir(TEST_UID, projectId), second.info.relPath), 'utf8'))
      .toBe('# reusable project output');
    expect(fs.existsSync(path.join(userContextsDir(TEST_UID), 'poster.md'))).toBe(false);

    await projectLibrary.drain(TEST_UID);
  });

  it('imports a produced video into a project Library but not the global Library', async () => {
    const projects = await import('../../../src/main/features/projects');
    const chats = await import('../../../src/main/features/chats');
    const userWorkspace = await import('../../../src/main/features/user_workspace');
    const projectLibrary = await import('../../../src/main/features/project_library_indexer');
    const { projectFilesDir, userContextsDir } = await import('../../../src/main/paths');
    const { _libraryImportProducedForTest } = await import('../../../src/main/ipc/index');

    const project = await projects.createProject(TEST_UID, 'Produced Video Import');
    if (!project.ok) throw new Error('project precondition failed');
    const projectId = project.project.project_id;
    const projectConversation = await chats.createConversation(TEST_UID, { projectId });
    const projectWorkspace = userWorkspace.getWorkspacePath(TEST_UID, projectId);
    fs.mkdirSync(projectWorkspace, { recursive: true });
    const projectVideo = path.join(projectWorkspace, 'demo.mp4');
    fs.writeFileSync(projectVideo, 'fake video bytes');

    const projectResult = await _libraryImportProducedForTest({
      cid: projectConversation.conversation_id,
      path: projectVideo,
    }, ctx());
    expect(projectResult).toMatchObject({ ok: true, scope: 'project', projectId });
    expect(fs.readFileSync(path.join(projectFilesDir(TEST_UID, projectId), 'demo.mp4'), 'utf8')).toBe('fake video bytes');

    const globalConversation = await chats.createConversation(TEST_UID);
    const globalWorkspace = userWorkspace.getWorkspacePath(TEST_UID);
    fs.mkdirSync(globalWorkspace, { recursive: true });
    const globalVideo = path.join(globalWorkspace, 'global.mp4');
    fs.writeFileSync(globalVideo, 'global video bytes');
    const globalResult = await _libraryImportProducedForTest({
      cid: globalConversation.conversation_id,
      path: globalVideo,
    }, ctx());
    expect(globalResult.ok).toBe(false);
    expect(fs.existsSync(path.join(userContextsDir(TEST_UID), 'global.mp4'))).toBe(false);

    await projectLibrary.drain(TEST_UID);
  });

  it('rejects unsupported produced files before importing into a project Library', async () => {
    const projects = await import('../../../src/main/features/projects');
    const chats = await import('../../../src/main/features/chats');
    const userWorkspace = await import('../../../src/main/features/user_workspace');
    const { projectFilesDir } = await import('../../../src/main/paths');
    const { _libraryImportProducedForTest } = await import('../../../src/main/ipc/index');

    const project = await projects.createProject(TEST_UID, 'Produced Import Filter');
    if (!project.ok) throw new Error('project precondition failed');
    const projectId = project.project.project_id;
    const conv = await chats.createConversation(TEST_UID, { projectId });

    const ws = userWorkspace.getWorkspacePath(TEST_UID, projectId);
    fs.mkdirSync(ws, { recursive: true });
    const source = path.join(ws, 'archive.zip');
    fs.writeFileSync(source, 'zip-ish bytes', 'utf8');

    const res = await _libraryImportProducedForTest({
      cid: conv.conversation_id,
      path: source,
    }, ctx());

    expect(res.ok).toBe(false);
    expect(String(res.error)).toMatch(/Unsupported file type|不支持的文件类型|未対応/);
    expect(fs.existsSync(path.join(projectFilesDir(TEST_UID, projectId), 'archive.zip'))).toBe(false);
  });
});
