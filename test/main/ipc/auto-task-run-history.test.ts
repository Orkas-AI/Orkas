import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { trustedIpcSender } from '../../helpers/trusted-ipc-sender';

vi.mock('electron', () => ({
  app: { isPackaged: false },
  ipcMain: { handle: vi.fn(), on: vi.fn() },
  dialog: { showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] })) },
  BrowserWindow: { getAllWindows: vi.fn(() => []), getFocusedWindow: vi.fn(() => null) },
  shell: { showItemInFolder: vi.fn(), openPath: vi.fn(async () => '') },
  systemPreferences: {
    getMediaAccessStatus: vi.fn(() => 'granted'),
    askForMediaAccess: vi.fn(async () => true),
  },
}));

vi.mock('../../../src/main/features/kb_indexer', () => ({
  enqueue: vi.fn(),
  kbEvents: { on: vi.fn(), off: vi.fn(), emit: vi.fn() },
}));

vi.mock('../../../src/main/features/search', () => ({
  upsertContext: vi.fn(),
  dropContext: vi.fn(),
  dropChatConversation: vi.fn(),
  invalidateChatDisplayCatalog: vi.fn(),
}));

let tmpDir: string;
let previousWorkspace: string | undefined;
const TEST_UID = 'uAutoTaskRunHistory';

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-auto-run-history-'));
  previousWorkspace = process.env.ORKAS_WORKSPACE_ROOT;
  process.env.ORKAS_WORKSPACE_ROOT = tmpDir;
  vi.resetModules();
  vi.clearAllMocks();
  const users = await import('../../../src/main/features/users');
  users.activateUser(TEST_UID);
});

afterEach(async () => {
  (await import('../../../src/main/features/auto_tasks')).stopScheduler();
  if (previousWorkspace === undefined) delete process.env.ORKAS_WORKSPACE_ROOT;
  else process.env.ORKAS_WORKSPACE_ROOT = previousWorkspace;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function invoke(channel: string, payload: Record<string, unknown>): Promise<any> {
  const electron = await import('electron') as any;
  const { register } = await import('../../../src/main/ipc/index');
  register();
  const call = electron.ipcMain.handle.mock.calls.find(([name]: [string]) => name === 'orkas.invoke');
  expect(call).toBeTruthy();
  return call[1]({ sender: trustedIpcSender() }, { channel, payload });
}

describe('automation list availability', () => {
  it('distinguishes an unreadable task from deletion without hiding readable tasks or affecting another project', async () => {
    const { autoTaskConfigFile } = await import('../../../src/main/paths');
    const projectId = (await invoke('projects.create', { name: 'Reports' })).project.project_id;
    const draft = { content: 'Check reports', enabled: false, schedule: { type: 'daily', hour: 9, minute: 0 } };
    const first = (await invoke('autoTasks.create', draft)).task;
    const second = (await invoke('autoTasks.create', { ...draft, project_id: projectId })).task;
    const config = autoTaskConfigFile(TEST_UID, first.id);
    const bytes = fs.readFileSync(config);
    fs.writeFileSync(config, '{');
    expect(await invoke('autoTasks.list', {})).toMatchObject({ partial: true, tasks: [{ id: second.id }] });
    expect(await invoke('autoTasks.list', { projectId })).toMatchObject({ partial: false, tasks: [{ id: second.id }] });
    expect(await invoke('autoTasks.list', { projectId: null })).toMatchObject({ partial: true, tasks: [] });
    fs.writeFileSync(config, bytes);
    expect(await invoke('autoTasks.list', { projectId: null })).toMatchObject({ partial: false, tasks: [{ id: first.id }] });
  });
});

describe('automation attachment edits', () => {
  it('keeps new inputs local through a failed save and commits only selected files on retry', async () => {
    const auto = await import('../../../src/main/features/auto_tasks');
    const storage = await import('../../../src/main/storage');
    const { autoTaskAttachmentsDir, autoTaskAttachmentEditDir, autoTaskConfigFile } = await import('../../../src/main/paths');
    const { id } = await invoke('autoTasks.allocateDraftId', {});
    const draftId = '21a1088a-919e-4cd1-bf20-e38265b315c5';
    const scratch = autoTaskAttachmentEditDir(TEST_UID, id, draftId);
    const dir = autoTaskAttachmentsDir(TEST_UID, id);
    for (const name of ['keep.txt', 'removed.txt']) {
      await auto.uploadAttachment(TEST_UID, id, name, Buffer.from(name), draftId);
    }
    expect(fs.existsSync(dir)).toBe(false);
    const draft = {
      id, content: 'Read inputs', enabled: false, schedule: { type: 'daily' as const, hour: 9, minute: 0 },
      attachments: ['keep.txt'], attachmentEdit: { draftId, added: ['keep.txt'], removed: [] },
    };
    const original = storage.writeJson;
    const fault = vi.spyOn(storage, 'writeJson').mockImplementation(async (file, value, options) => {
      if (file === autoTaskConfigFile(TEST_UID, id)) throw new Error('record write interrupted');
      return original(file, value, options);
    });
    try { await expect(auto.createTask(TEST_UID, draft)).rejects.toThrow('record write interrupted'); }
    finally { fault.mockRestore(); }
    expect(fs.existsSync(autoTaskConfigFile(TEST_UID, id))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'keep.txt'))).toBe(false);
    expect(fs.readFileSync(path.join(scratch, 'keep.txt'), 'utf8')).toBe('keep.txt');
    const result = await invoke('autoTasks.create', draft);
    expect(result.task).toMatchObject({ id, attachments: ['keep.txt'] });
    expect(result.task).not.toHaveProperty('attachmentEdit');
    expect(fs.readdirSync(dir)).toEqual(['keep.txt']);
    expect(fs.readFileSync(path.join(dir, 'keep.txt'), 'utf8')).toBe('keep.txt');
    expect(fs.existsSync(scratch)).toBe(false);
  });

  it('requires the selected draft and commits new project inputs directly to the project', async () => {
    const { autoTaskAttachmentsDir, projectAutoTaskAttachmentsDir } = await import('../../../src/main/paths');
    const { id } = await invoke('autoTasks.allocateDraftId', {});
    const projectId = (await invoke('projects.create', { name: 'Reports' })).project.project_id;
    const draftId = '62da40c7-96dc-430e-bb61-2f125a0f3c48';
    const draft = {
      id, project_id: projectId, content: 'Inputs', enabled: false, schedule: { type: 'daily', hour: 9, minute: 0 },
      attachments: ['report.txt'], attachmentEdit: { draftId, added: ['report.txt'], removed: [] },
    };
    expect((await invoke('autoTasks.create', draft)).ok).toBe(false);
    expect((await invoke('autoTasks.list', {})).tasks).toEqual([]);
    await invoke('autoTasks.attachments.upload', { taskId: id, draftId, name: 'report.txt', dataBase64: 'QQ==' });
    expect(await invoke('autoTasks.create', draft)).toMatchObject({ task: { id, project_id: projectId } });
    expect(fs.existsSync(autoTaskAttachmentsDir(TEST_UID, id))).toBe(false);
    expect(fs.readFileSync(path.join(projectAutoTaskAttachmentsDir(TEST_UID, projectId, id), 'report.txt'), 'utf8')).toBe('A');
  });

  it('archives only committed removals, including a retry after a failed config write', async () => {
    const auto = await import('../../../src/main/features/auto_tasks');
    const recycle = await import('../../../src/main/features/recycle_bin');
    const storage = await import('../../../src/main/storage');
    const { autoTaskAttachmentsDir, autoTaskConfigFile } = await import('../../../src/main/paths');
    const { id } = await invoke('autoTasks.allocateDraftId', {});
    const attachments = ['old.txt', 'stay.txt'];
    for (const name of attachments) await auto.uploadAttachment(TEST_UID, id, name, Buffer.from('original'));
    await invoke('autoTasks.create', {
      id, content: 'Read inputs', attachments, enabled: false, schedule: { type: 'daily', hour: 9, minute: 0 },
    });
    const dir = autoTaskAttachmentsDir(TEST_UID, id);
    const rel = 'cloud/auto_tasks/' + id + '/attachments/';
    const draftId = '21a1088a-919e-4cd1-bf20-e38265b315c5';
    await auto.uploadAttachment(TEST_UID, id, 'stay.txt', Buffer.from('revised'), draftId);
    const save = () => auto.updateTask(TEST_UID, id, {
      attachments: ['stay.txt'], attachmentEdit: { draftId, added: ['stay.txt'], removed: ['old.txt'] },
    });
    const original = storage.writeJson;
    const fault = vi.spyOn(storage, 'writeJson').mockImplementation(async (file, value, options) => {
      if (file === autoTaskConfigFile(TEST_UID, id)) throw new Error('record write interrupted');
      return original(file, value, options);
    });
    try { await expect(save()).rejects.toThrow('record write interrupted'); }
    finally { fault.mockRestore(); }
    expect(await recycle.listRecycleBatches(TEST_UID)).toEqual([]);
    for (const name of attachments) expect(fs.readFileSync(path.join(dir, name), 'utf8')).toBe('original');
    expect(await save()).toMatchObject({ ok: true, task: { attachments: ['stay.txt'] } });
    expect(fs.existsSync(path.join(dir, 'old.txt'))).toBe(false);
    expect(fs.readFileSync(path.join(dir, 'stay.txt'), 'utf8')).toBe('revised');
    const batches = await recycle.listRecycleBatches(TEST_UID);
    expect(batches).toMatchObject([{ kind: 'attachment', items: [{ path: rel + 'old.txt' }] }]);
    await recycle.restoreRecycleBatch(TEST_UID, batches[0].id);
    expect(fs.readFileSync(path.join(dir, 'old.txt'), 'utf8')).toBe('original');
  });

  it('isolates all input sources, discards only the cancelled edit and saves into the selected project', async () => {
    const { autoTaskAttachmentsDir, projectAutoTaskAttachmentsDir, userLocalRoot } = await import('../../../src/main/paths');
    const { dialog } = await import('electron');
    const contexts = await import('../../../src/main/features/contexts');
    const projectFiles = await import('../../../src/main/features/project_files');
    const { task } = await invoke('autoTasks.create', {
      content: 'Inputs', enabled: false, schedule: { type: 'daily', hour: 9, minute: 0 },
    });
    const project = await invoke('projects.create', { name: 'Reports' });
    const projectId = project.project.project_id;
    const source = (name: string) => {
      const file = path.join(tmpDir, name);
      fs.writeFileSync(file, name);
      return file;
    };
    const draftId = '62da40c7-96dc-430e-bb61-2f125a0f3c48';
    const discard = '6780b083-a9c7-4f3d-97ca-29630779d692';
    const attach = (method: string, data: object) =>
      invoke('autoTasks.attachments.' + method, { taskId: task.id, draftId, ...data });
    const names = ['picked.txt', 'import.txt', 'library.txt', 'project.txt'];
    vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({ canceled: false, filePaths: [source(names[0])] });
    expect(await attach('pickAndUpload', {})).toMatchObject({ items: [names[0]] });
    expect(await attach('import', { path: source(names[1]) })).toMatchObject({ name: names[1] });
    const globalFile = vi.spyOn(contexts, 'resolveContextFileAbsPath').mockReturnValue(source(names[2]));
    const localFile = vi.spyOn(projectFiles, 'resolveProjectFileAbsPath').mockResolvedValue({
      ok: true, absPath: source(names[3]), kind: 'text',
    });
    try {
      expect(await attach('attachContext', { relPath: names[2] })).toMatchObject({ name: names[2] });
      expect(await attach('attachProjectFile', { projectId, name: names[3] })).toMatchObject({ name: names[3] });
    } finally { globalFile.mockRestore(); localFile.mockRestore(); }
    expect(await attach('upload', { draftId: discard, name: names[0], dataBase64: 'QQ==' })).toMatchObject({ name: names[0] });
    expect(await attach('discardDraft', { draftId: discard })).toMatchObject({ ok: true });
    expect(await invoke('autoTasks.attachments.list', { taskId: task.id })).toMatchObject({ items: [] });
    const result = await invoke('autoTasks.update', { taskId: task.id, updates: {
      project_id: projectId, attachments: names, attachmentEdit: { draftId, added: names, removed: [] },
    } });
    expect(result).toMatchObject({ ok: true, task: { attachments: names, project_id: projectId } });
    for (const name of names) {
      expect(fs.readFileSync(path.join(projectAutoTaskAttachmentsDir(TEST_UID, projectId, task.id), name), 'utf8')).toBe(name);
    }
    expect(fs.existsSync(autoTaskAttachmentsDir(TEST_UID, task.id))).toBe(false);
    const paths = fs.readdirSync(userLocalRoot(TEST_UID), { recursive: true }).map(String);
    expect(paths.some(file => file.includes(discard) || file.includes(draftId))).toBe(false);
  });
});

describe('automation run history', () => {
  it('shows the conversation an automation was created from among its runs, counted once', async () => {
    const chats = await import('../../../src/main/features/chats');
    const autoTasks = await import('../../../src/main/features/auto_tasks');
    const { createAutoTasksTool } = await import('../../../src/main/features/auto_tasks_tool');
    const source = await chats.createConversation(TEST_UID, { title: 'Inbox triage' });
    const tool = createAutoTasksTool({ userId: TEST_UID, cid: source.conversation_id });
    const output = await tool.execute({
      action: 'create', content: 'Triage the inbox', schedule: { type: 'daily', hour: 9, minute: 0 }, enabled: false,
    });
    const created = JSON.parse(String(output.content));
    if (!created.ok || !created.taskId) throw new Error(created.error);
    const editor = await autoTasks.createTask(TEST_UID, {
      content: 'Weekly report', schedule: { type: 'weekly', weekday: 1, hour: 9, minute: 0 }, enabled: false,
    });
    if (!editor.ok) throw new Error(editor.error);

    const args = { mode: 'auto_task', task_id: created.taskId, offset: 0 };
    // The task runs where it was created, so that conversation is its run history from the start.
    expect((await invoke('conversations.list', args)).total).toBe(1);
    await autoTasks.recordRunStart(TEST_UID, created.taskId, source.conversation_id, '2026-12-10T01:00:00.000Z');
    await autoTasks.recordRunTerminal(TEST_UID, created.taskId, source.conversation_id, 'completed', '2026-12-10T01:04:00.000Z');

    const counts = await invoke('conversations.autoTaskCounts', { task_ids: [created.taskId, editor.task.id] });
    expect(counts.counts).toEqual({ [created.taskId]: 1, [editor.task.id]: 0 });
    const page = await invoke('conversations.list', args);
    expect(page.total).toBe(1);
    expect(page.conversations.map((conv: { conversation_id: string }) => conv.conversation_id))
      .toEqual([source.conversation_id]);
    expect((await invoke('conversations.list', { mode: 'auto_task', task_id: editor.task.id, offset: 0 })).total).toBe(0);
  });
});
