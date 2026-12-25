import { captureMainLogWorkers } from '../../helpers/capture-main-log-workers';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import { drainMainRuntimeForTest } from '../../helpers/drain-main-runtime';

// `saved_apps.ts` → `chats.ts` → `group_chat` pulls in `model/client`; mock it
// so nothing tries a real LLM call (the openForEditing path doesn't dispatch a
// worker, but the mock keeps the import graph inert and matches chats.test.ts).
vi.mock('../../../src/main/model/client', () => ({
  async *streamChatWithModel(_opts: any) { yield { type: 'final', text: '' }; yield { type: 'done' }; },
  async chatWithModel() { return { ok: true, text: '', error: '', aborted: false }; },
}));

const cleanupWarnings = vi.hoisted(() => vi.fn());
vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, rm: vi.fn(actual.rm), rename: vi.fn(actual.rename), cp: vi.fn(actual.cp), copyFile: vi.fn(actual.copyFile) };
});

const UID = 'u-savedapps-001';
const CID = 'conv-sa-1';

let tmpDir: string;
let prevWs: string | undefined;

let closeLogWorkers: () => Promise<void>;
beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-savedapps-'));
  prevWs = process.env.ORKAS_WORKSPACE_ROOT;
  process.env.ORKAS_WORKSPACE_ROOT = tmpDir;
  vi.resetModules();
  cleanupWarnings.mockClear();
  closeLogWorkers = await captureMainLogWorkers();
  const users = await import('../../../src/main/features/users');
  users.activateUser(UID);
});

afterEach(async () => {
  await drainMainRuntimeForTest();
  await closeLogWorkers();
  if (prevWs === undefined) delete process.env.ORKAS_WORKSPACE_ROOT;
  else process.env.ORKAS_WORKSPACE_ROOT = prevWs;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function mods() {
  const savedApps = await import('../../../src/main/features/saved_apps');
  const chatArtifacts = await import('../../../src/main/features/chat_artifacts');
  return { savedApps, chatArtifacts };
}

const APPS_ROOT = () => path.join(tmpDir, UID, 'cloud', 'saved_apps');
const attachDir = (cid: string) => path.join(tmpDir, UID, 'cloud', 'chat_attachments', cid);
const saveJournalFile = (appId: string) => path.join(tmpDir, UID, 'local', 'app-saves', appId + '.json');

function convertToLegacySaveJournal(appId: string, cid: string): string {
  const file = saveJournalFile(appId);
  const { temporary, before, after, dataCandidate } = JSON.parse(fs.readFileSync(file, 'utf8'));
  const legacy = path.join(tmpDir, UID, 'local', 'app-edits', cid, 'save-journal.json');
  fs.writeFileSync(legacy, JSON.stringify({ version: 1, appId, temporary, before, after, dataCandidate }));
  fs.unlinkSync(file);
  return legacy;
}

/** Make a chat artifact and return its id. */
async function makeArtifact(title: string, extra: Array<{ path: string; content: string }> = []) {
  const { chatArtifacts } = await mods();
  const r = (await chatArtifacts.createArtifact(UID, CID, 'helper', {
    title,
    files: [{ path: 'index.html', content: `<!doctype html><h1>${title}</h1>` }, ...extra],
  }));
  if (!r.ok) throw new Error(`createArtifact failed: ${(r as { error: string }).error}`);
  return r.artifactId;
}

describe('saved_apps › saveFromArtifact', () => {
  it('retains the saved non-index entry when updating from a chat artifact', async () => {
    const { savedApps, chatArtifacts } = await mods();
    const folder = path.join(tmpDir, 'app-source'); fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, 'quote.html'), '<h1>Original quote</h1>');
    const saved = await savedApps.saveFromPath(UID, folder, { sourceCid: CID });
    if (!saved.ok) throw new Error(saved.error);
    const edit = await savedApps.openForEditing(UID, saved.id);
    if (!edit.ok) throw new Error(edit.error);
    const cid = (edit.conversation as { conversation_id: string }).conversation_id;
    const index = { path: 'index.html', content: '<h1>Artifact preview</h1>' };
    const withoutEntry = await chatArtifacts.createArtifact(UID, cid, 'helper', { files: [index] });
    if (!withoutEntry.ok) throw new Error(withoutEntry.error);
    expect(await savedApps.saveFromArtifact(UID, cid, withoutEntry.artifactId, 'update'))
      .toEqual({ ok: false, error: 'app_edit_entry_missing' });
    expect(fs.readFileSync(path.join(APPS_ROOT(), saved.id, 'quote.html'), 'utf8')).toBe('<h1>Original quote</h1>');
    const withEntry = await chatArtifacts.createArtifact(UID, cid, 'helper', {
      files: [index, { path: 'quote.html', content: '<h1>Updated quote</h1>' }],
    });
    if (!withEntry.ok) throw new Error(withEntry.error);
    expect(await savedApps.saveFromArtifact(UID, cid, withEntry.artifactId, 'update')).toMatchObject({ ok: true, id: saved.id });
    expect(savedApps.resolveSavedAppIndex(UID, saved.id))
      .toMatchObject({ ok: true, absPath: path.join(APPS_ROOT(), saved.id, 'quote.html') });
    expect(fs.readFileSync(path.join(APPS_ROOT(), saved.id, 'quote.html'), 'utf8')).toBe('<h1>Updated quote</h1>');
  });

  it('rejects a guarded stale update without replacing code or creating a copy', async () => {
    const { savedApps } = await mods();
    const artifact = await makeArtifact('Original');
    const saved = await savedApps.saveFromArtifact(UID, CID, artifact);
    if (!saved.ok) throw new Error(saved.error);
    const entry = path.join(APPS_ROOT(), saved.id, 'index.html');
    const before = fs.readFileSync(entry, 'utf8');
    const result = await savedApps.saveFromArtifact(UID, CID, artifact, 'update', undefined, undefined, {
      isActive: () => true, target: { appId: saved.id, revision: '0'.repeat(64) },
    });
    expect(result).toEqual({ ok: false, error: 'app_edit_conflict' });
    expect(fs.readFileSync(entry, 'utf8')).toBe(before);
    expect(savedApps.listSavedApps(UID).map(row => row.id)).toEqual([saved.id]);
  });

  it('does not turn a guarded update without a destination into a new application', async () => {
    const { savedApps } = await mods();
    const artifact = await makeArtifact('Unsaved');
    expect(await savedApps.saveFromArtifact(UID, CID, artifact, 'update', undefined, undefined, {
      isActive: () => true, target: null,
    })).toEqual({ ok: false, error: 'app_edit_target_missing' });
    expect(savedApps.listSavedApps(UID)).toEqual([]);
  });

  it('does not commit a guarded save after its task has stopped', async () => {
    const { savedApps } = await mods();
    const artifact = await makeArtifact('Stopped');
    expect(await savedApps.saveFromArtifact(UID, CID, artifact, 'auto', undefined, undefined, {
      isActive: () => false, target: null,
    })).toEqual({ ok: false, error: 'app_save_closed' });
    expect(savedApps.listSavedApps(UID)).toEqual([]);
  });

  it('discards a guarded staged copy when its task stops during copying', async () => {
    const { savedApps } = await mods();
    const artifact = await makeArtifact('Stop during copy');
    let active = true;
    const fsp = await import('node:fs/promises');
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    vi.mocked(fsp.cp).mockImplementationOnce(async (...args) => { await actual.cp(...args); active = false; });
    expect(await savedApps.saveFromArtifact(UID, CID, artifact, 'auto', undefined, undefined, {
      isActive: () => active, target: null,
    })).toEqual({ ok: false, error: 'app_save_closed' });
    expect(savedApps.listSavedApps(UID)).toEqual([]);
    expect(fs.readdirSync(APPS_ROOT()).filter(name => !name.startsWith('.'))).toEqual([]);
  });

  it.each(['local','web'])('forks built-in %s edits even for update requests, retains assets and subsequently updates only the custom copy', async appType => {
    const { savedApps, chatArtifacts } = await mods();
    const id = 'builtin-test-seed';
    const root = path.join(tmpDir, UID, 'local', 'builtin_apps', id);
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, '__orkas-meta.json'), JSON.stringify({ title: 'Pomodoro', version: '1.0.0', appType, entry: 'index.html', browserStorage: 'isolated-v1' }));
    fs.writeFileSync(path.join(root, 'index.html'), '<h1>Original timer</h1>');
    fs.writeFileSync(path.join(root, 'timer.png'), Buffer.from([1, 2, 3]));
    const before = fs.readFileSync(path.join(root, 'index.html'));
    expect(savedApps.resolveSavedAppIndex(UID, id).ok).toBe(true);
    expect(savedApps.renameSavedApp(UID, id, 'Changed').ok).toBe(false);
    expect((await savedApps.deleteSavedApp(UID, id)).ok).toBe(false);
    const edit = await savedApps.openForEditing(UID, id);
    if (!edit.ok) throw new Error(edit.error);
    const cid = (edit.conversation as any).conversation_id;
    expect(await savedApps.getEditTarget(UID, cid)).toBeNull();
    const artifact = await chatArtifacts.createArtifact(UID, cid, 'helper', { title: 'My timer', files: [{path:'index.html',content:'<h1>My timer</h1>'}] });
    if (!artifact.ok) throw new Error(artifact.error);
    const copy = await savedApps.saveFromArtifact(UID, cid, artifact.artifactId, 'update');
    if (!copy.ok) throw new Error(copy.error);
    expect(copy.id).not.toBe(id);
    expect(savedApps.declaredSavedAppType(UID,copy.id)).toBe(appType);
    expect(fs.readFileSync(path.join(root, 'index.html'))).toEqual(before);
    expect(fs.readFileSync(path.join(APPS_ROOT(), copy.id, 'timer.png'))).toEqual(Buffer.from([1, 2, 3]));
    expect(await savedApps.saveFromArtifact(UID, cid, artifact.artifactId, 'auto')).toMatchObject({ok:true,id:copy.id});
    expect(JSON.parse(fs.readFileSync(path.join(APPS_ROOT(),copy.id,'__orkas-meta.json'),'utf8')).builtinOrigin).toEqual({id,version:'1.0.0'});
    expect(fs.readFileSync(path.join(root, 'index.html'))).toEqual(before);
  });

  it.each(['artifact','workspace'] as const)('does not turn an unreadable %s save destination into a new app',async source=>{
    const {savedApps}=await mods();
    const artifactId=source==='artifact'?await makeArtifact('Original planner'):'';
    const root=path.join(tmpDir,'workspace','planner');fs.mkdirSync(root,{recursive:true});
    const sourceFile=path.join(root,'index.html');fs.writeFileSync(sourceFile,'<h1>Original planner</h1>');
    const save=()=>source==='artifact'?savedApps.saveFromArtifact(UID,CID,artifactId,'auto')
      :savedApps.saveFromPath(UID,sourceFile,{mode:'auto',fenceRoots:[tmpDir]});
    const saved=await save();if(!saved.ok)throw new Error(saved.error);
    const dir=path.join(APPS_ROOT(),saved.id),before=fs.readFileSync(path.join(dir,'index.html'));
    const target=()=>savedApps.getSaveTarget(UID,CID,source==='artifact'?{artifactId}:{rootDir:root});
    expect(await target()).toMatchObject({appId:saved.id});
    const nodeFs=(await import('node:fs')).default,{syncBuiltinESMExports}=await import('node:module');
    const lstat=nodeFs.lstatSync;
    const fault=vi.spyOn(nodeFs,'lstatSync').mockImplementation(((file:any,...args:any[])=>{
      if(String(file)===dir)throw Object.assign(new Error('PRIVATE target unavailable'),{code:'EIO'});
      return (lstat as any)(file,...args);
    }) as any);
    syncBuiltinESMExports();
    try {
      await expect.soft(target()).rejects.toThrow('app_save_binding_unavailable');
      expect.soft(await save()).toMatchObject({ok:false,error:'app_edit_target_missing'});
    } finally {fault.mockRestore();syncBuiltinESMExports();}
    expect.soft(fs.readdirSync(APPS_ROOT())).toEqual([saved.id]);
    expect(fs.readFileSync(path.join(dir,'index.html'))).toEqual(before);
    expect.soft(await target()).toMatchObject({appId:saved.id});
    expect.soft(await save()).toMatchObject({ok:true,id:saved.id});
  });

  it('rejects an implicit save from a missing legacy edit target and resumes when it returns', async () => {
    const { savedApps, chatArtifacts } = await mods();
    const original = await savedApps.saveFromArtifact(UID, CID, await makeArtifact('Original plan'));
    if (!original.ok) throw new Error(original.error);
    const edit = await savedApps.openForEditing(UID, original.id);
    if (!edit.ok) throw new Error(edit.error);
    const cid = (edit.conversation as { conversation_id: string }).conversation_id;
    const draft = await chatArtifacts.createArtifact(UID, cid, 'helper', {
      title: 'Updated plan', files: [{ path: 'index.html', content: '<h1>Updated plan</h1>' }],
    });
    if (!draft.ok) throw new Error(draft.error);
    const contextPath = path.join(tmpDir, UID, 'local', 'app-edits', cid, 'context.json');
    const { appType, ...legacy } = JSON.parse(fs.readFileSync(contextPath, 'utf8'));
    expect(appType).toBe('local');
    fs.writeFileSync(contextPath, JSON.stringify(legacy));
    const originalDir = path.join(APPS_ROOT(), original.id);
    const parkedDir = path.join(tmpDir, 'temporarily-unavailable-app');
    const source = { artifactId: draft.artifactId };
    const save = () => savedApps.saveFromArtifact(UID, cid, draft.artifactId, 'auto');

    fs.renameSync(originalDir, parkedDir);
    try {
      expect(await savedApps.getSaveTargetForDisplay(UID, cid, source)).toBeNull();
      expect.soft(await save()).toEqual({ ok: false, error: 'app_edit_target_missing' });
      expect.soft(savedApps.listSavedApps(UID)).toEqual([]);
      expect(fs.readFileSync(path.join(parkedDir, 'index.html'), 'utf8')).toContain('Original plan');
    } finally { fs.renameSync(parkedDir, originalDir); }

    expect(await save()).toMatchObject({ ok: true, id: original.id });
    expect(savedApps.listSavedApps(UID).map(app => app.id)).toEqual([original.id]);
    expect(fs.readFileSync(path.join(originalDir, 'index.html'), 'utf8')).toContain('Updated plan');
  });

  it('preserves the editing destination after a short context refresh write and recovers the next update', async () => {
    const { savedApps, chatArtifacts } = await mods();
    const saved = await savedApps.saveFromArtifact(UID, CID, await makeArtifact('Original'));
    if (!saved.ok) throw new Error(saved.error);
    const edit = await savedApps.openForEditing(UID, saved.id);
    if (!edit.ok) throw new Error(edit.error);
    const cid = (edit.conversation as any).conversation_id;
    const root = path.join(tmpDir, UID, 'local/app-edits', cid);
    const contextFile = path.join(root, 'context.json');
    const before = fs.readFileSync(contextFile, 'utf8');
    const revision = await chatArtifacts.createArtifact(UID, cid, 'helper', {
      files: [{ path: 'index.html', content: '<h1>Committed revision</h1>' }],
    });
    if (!revision.ok) throw new Error(revision.error);
    const nodeFs = (await import('node:fs')).default;
    const { syncBuiltinESMExports } = await import('node:module');
    const originalWrite = nodeFs.writeFileSync;
    const canonicalRoot = fs.realpathSync(root);
    let injected = 0;
    const spy = vi.spyOn(nodeFs, 'writeFileSync').mockImplementation(((file: any, data: any, options?: any) => {
      if (typeof file === 'string' && fs.realpathSync(path.dirname(file)) === canonicalRoot
        && path.basename(file).startsWith('context.json')) {
        injected++;
        originalWrite(file, String(data).slice(0, 5), options);
        throw Object.assign(new Error('synthetic context disk full'), { code: 'ENOSPC' });
      }
      return originalWrite(file, data, options);
    }) as any);
    syncBuiltinESMExports();
    try {
      expect(await savedApps.saveFromArtifact(UID, cid, revision.artifactId, 'update'))
        .toMatchObject({ ok: true, id: saved.id });
    } finally { spy.mockRestore(); syncBuiltinESMExports(); }
    expect(injected).toBe(1);
    expect.soft(fs.readFileSync(contextFile, 'utf8')).toBe(before);
    await expect.soft(savedApps.getEditTarget(UID, cid)).resolves.toMatchObject({ appId: saved.id });
    const entry = path.join(APPS_ROOT(), saved.id, 'index.html');
    expect(fs.readFileSync(entry, 'utf8')).toContain('Committed revision');
    expect(fs.existsSync(saveJournalFile(saved.id))).toBe(true);

    // Reopening the list performs the normal journal recovery, without replaying the save.
    expect(savedApps.listSavedApps(UID).map(app => app.id)).toEqual([saved.id]);
    await expect.soft(savedApps.getEditTarget(UID, cid)).resolves.toMatchObject({ appId: saved.id });
    expect(fs.existsSync(saveJournalFile(saved.id))).toBe(false);
    const next = await chatArtifacts.createArtifact(UID, cid, 'helper', {
      files: [{ path: 'index.html', content: '<h1>Next revision</h1>' }],
    });
    if (!next.ok) throw new Error(next.error);
    expect(await savedApps.saveFromArtifact(UID, cid, next.artifactId, 'update'))
      .toMatchObject({ ok: true, id: saved.id });
    expect(savedApps.listSavedApps(UID).map(app => app.id)).toEqual([saved.id]);
    expect(savedApps.resolveSavedAppIndex(UID, saved.id)).toMatchObject({ ok: true });
    expect(fs.readFileSync(entry, 'utf8')).toContain('Next revision');
    expect(fs.readdirSync(APPS_ROOT())).toEqual([saved.id]);
  });

  it.each(['update', 'export'] as const)('preserves committed %s results and releases the data lease when backup cleanup fails', async mode => {
    const logging = await import('../../../src/main/logger');
    const createLogger = logging.createLogger;
    const loggerSpy = vi.spyOn(logging, 'createLogger').mockImplementation(module => {
      const logger = createLogger(module);
      if (module !== 'saved_apps') return logger;
      return { ...logger, warn: (message: string, ...args: unknown[]) => {
        if (message === 'edited app data backup cleanup deferred') cleanupWarnings(message, ...args);
        logger.warn(message, ...args);
      } };
    });
    try {
      const { chatArtifacts, savedApps } = await mods();
      const definition = { version: 1, tables: [{ id: 'notes', name: 'notes', fields: [{ id: 'body', name: 'body', type: 'string' }], access: { read: ['body'], insert: ['body'] } }] };
      const declaration = { sdkVersion: 1, capabilities: ['data'], data: definition };
      const original = await chatArtifacts.createArtifact(UID, CID, 'helper', { files: [
        { path: 'index.html', content: '<h1>Original</h1>' }, { path: 'orkas-app.json', content: JSON.stringify(declaration) },
      ] });
      if (!original.ok) throw new Error(original.error);
      const saved = await savedApps.saveFromArtifact(UID, CID, original.artifactId);
      if (!saved.ok) throw new Error(saved.error);
      const key = crypto.createHash('sha256').update(JSON.stringify(['saved', saved.id])).digest('hex');
      const file = path.join(tmpDir, UID, 'local/web_apps', key, 'data.sqlite');
      const { LocalAppData } = await import('../../../src/main/features/web_apps/data');
      const database = new LocalAppData(file, path.join(tmpDir, UID, 'local'), definition);
      try { await database.call('data.insert', { table: 'notes', values: { body: 'KEEP' } }); }
      finally { await database.close(); }
      const edit = await savedApps.openForEditing(UID, saved.id);
      if (!edit.ok) throw new Error(edit.error);
      const cid = (edit.conversation as any).conversation_id;
      const revised = await chatArtifacts.createArtifact(UID, cid, 'helper', { files: [
        { path: 'index.html', content: '<h1>Revised</h1>' }, { path: 'orkas-app.json', content: JSON.stringify(declaration) },
      ] });
      if (!revised.ok) throw new Error(revised.error);
      const fsp = await import('node:fs/promises');
      const { rm } = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
      let cleanupAttempts = 0;
      const fault = vi.spyOn(fsp, 'rm').mockImplementation(async (target, options) => {
        if (String(target).startsWith(file + '.backup-')) { cleanupAttempts += 1; throw Object.assign(new Error('PRIVATE cleanup path'), { code: 'EACCES' }); }
        return rm(target, options);
      });
      const runtime = await import('../../../src/main/features/web_apps/runtime');
      const destination = path.join(tmpDir, 'records.sqlite');
      try {
        const result = mode === 'update'
          ? await savedApps.saveFromArtifact(UID, cid, revised.artifactId, 'update')
          : await savedApps.exportAppData(UID, cid, revised.artifactId, destination);
        expect(cleanupAttempts).toBe(3);
        expect(cleanupWarnings).toHaveBeenCalledTimes(3);
        expect(JSON.stringify(cleanupWarnings.mock.calls)).not.toContain('PRIVATE cleanup path');
        expect(cleanupWarnings.mock.calls[0][1].error).toMatchObject({ code: 'EACCES', message_chars: 20 });
        expect(result.ok).toBe(true);
        const release = runtime.holdAppData(UID, key);
        release();
        if (mode === 'update') expect(fs.readFileSync(path.join(APPS_ROOT(), saved.id, 'index.html'), 'utf8')).toContain('Revised');
        const retained = new LocalAppData(mode === 'export' ? destination : file, tmpDir, definition);
        try { expect(await retained.call('data.query', { table: 'notes' })).toEqual({ records: [{ body: 'KEEP' }] }); }
        finally { await retained.close(); }
      } finally { fault.mockRestore(); }
    } finally { loggerSpy.mockRestore(); }
  });

  it.each([false,true])('rejects destructive schema replacement and permits explicit recovery (existing edit task: %s)',async useEdit=>{
    const {chatArtifacts,savedApps}=await mods();const definition:any={version:1,tables:[{id:'notes',name:'notes',fields:[{id:'body',name:'body',type:'string'}],access:{read:['body'],insert:['body']}}]};
    const original=await chatArtifacts.createArtifact(UID,CID,'helper',{files:[{path:'index.html',content:'<h1>Original schema</h1>'},{path:'orkas-app.json',content:JSON.stringify({sdkVersion:1,capabilities:['data'],data:definition})}]});if(!original.ok)throw new Error(original.error);
    const saved=await savedApps.saveFromArtifact(UID,CID,original.artifactId);if(!saved.ok)throw new Error(saved.error);
    const {LocalAppData}=await import('../../../src/main/features/web_apps/data');const key=crypto.createHash('sha256').update(JSON.stringify(['saved',saved.id])).digest('hex'),file=path.join(tmpDir,UID,'local/web_apps',key,'data.sqlite');
    const db=new LocalAppData(file,path.join(tmpDir,UID,'local'),definition);await db.call('data.insert',{table:'notes',values:{body:'KEEP'}});await db.close();
    const edit=useEdit?await savedApps.openForEditing(UID,saved.id):null;
    if(edit&&!edit.ok)throw new Error(edit.error);
    const cid=edit?.ok?(edit.conversation as any).conversation_id:CID;
    const destructive={version:1,tables:[{id:'notes',name:'notes',fields:[],access:{read:[],insert:[]}}]};
    const changed=await chatArtifacts.createArtifact(UID,cid,'helper',{files:[{path:'index.html',content:'<h1>Destructive</h1>'},{path:'orkas-app.json',content:JSON.stringify({sdkVersion:1,capabilities:['data'],data:destructive})}]});if(!changed.ok)throw new Error(changed.error);
    if(!useEdit)chatArtifacts.bindSavedApp(UID,cid,changed.artifactId,saved.id);
    expect((await savedApps.saveFromArtifact(UID,cid,changed.artifactId,'update')).ok).toBe(false);
    expect(fs.readFileSync(path.join(APPS_ROOT(),saved.id,'index.html'),'utf8')).toContain('Original schema');
    const reopened=new LocalAppData(file,path.join(tmpDir,UID,'local'),definition);try{expect(await reopened.call('data.query',{table:'notes'})).toEqual({records:[{body:'KEEP'}]});}finally{await reopened.close();}
    const impact=await savedApps.appDataImpact(UID,cid,changed.artifactId);if(!impact.ok)throw new Error(impact.error);expect(impact.records).toBe(1);
    const exported=path.join(tmpDir,'records.sqlite');expect((await savedApps.exportAppData(UID,cid,changed.artifactId,exported)).ok).toBe(true);expect((await savedApps.exportAppData(UID,cid,changed.artifactId,exported)).ok).toBe(false);
    const exportDb=new LocalAppData(exported,tmpDir,definition);try{expect(await exportDb.call('data.query',{table:'notes'})).toEqual({records:[{body:'KEEP'}]});}finally{await exportDb.close();}
    expect((await savedApps.saveFromArtifact(UID,cid,changed.artifactId,'update',{clearVersion:impact.version+1,clearFingerprint:impact.fingerprint})).ok).toBe(false);
    const updated=await savedApps.saveFromArtifact(UID,cid,changed.artifactId,'update',{clearVersion:impact.version,clearFingerprint:impact.fingerprint});expect(updated.ok).toBe(true);expect(fs.readFileSync(path.join(APPS_ROOT(),saved.id,'index.html'),'utf8')).toContain('Destructive');
    const cleared=new LocalAppData(file,path.join(tmpDir,UID,'local'),destructive);try{expect(await cleared.call('internal.inspect',{})).toMatchObject({records:0});}finally{await cleared.close();}
  });
  it('preserves a cloud creation selection when saving a CLI-produced bundle without accepting bundle metadata as authority',async()=>{
    const {savedApps}=await mods();const chats=await import('../../../src/main/features/chats');const creation=await chats.createConversation(UID,{title:'Cloud',assistance:{kind:'app_creation',appType:'web'}});const cid=creation.conversation_id;
    const source=path.join(tmpDir,'cli-cloud');fs.mkdirSync(source);fs.writeFileSync(path.join(source,'index.html'),'<h1>Cloud CLI</h1>');fs.writeFileSync(path.join(source,'__orkas-meta.json'),JSON.stringify({appType:'local'}));
    const saved=await savedApps.saveFromPath(UID,path.join(source,'index.html'),{sourceCid:cid,fenceRoots:[tmpDir]});if(!saved.ok)throw new Error(saved.error);expect(savedApps.listSavedApps(UID).find(app=>app.id===saved.id)?.appType).toBe('web');
    fs.writeFileSync(path.join(source,'orkas-app.json'),JSON.stringify({sdkVersion:1,capabilities:['ai']}));expect((await savedApps.saveFromPath(UID,path.join(source,'index.html'),{sourceCid:cid,fenceRoots:[tmpDir]})).ok).toBe(false);
  });
  it('locks a new app to the structured creation selection without inspecting prompt words',async()=>{
    const {chatArtifacts}=await mods();const chats=await import('../../../src/main/features/chats');
    const assistance=chats.normalizeConversationAssistance({kind:'app_creation',appType:'cloud'});
    expect(assistance).toEqual({kind:'app_creation',appType:'web'});
    const conversation=await chats.createConversation(UID,{title:'Create',assistance});
    const cid=conversation.conversation_id;
    const created=await chatArtifacts.createArtifact(UID,cid,'helper',{files:[{path:'index.html',content:'Local words do not select the type'}]});
    if(!created.ok)throw new Error(created.error);
    expect(chatArtifacts.readArtifactMeta(UID,cid,created.artifactId)?.appType).toBe('web');
    expect((await chatArtifacts.createArtifact(UID,cid,'helper',{appType:'local',files:[{path:'index.html',content:'Blocked'}]})).ok).toBe(false);
  });
  it.each(['web','cloud'])('preserves stored %s type as web across save and editing while refusing host declarations',async storedType=>{
    const {chatArtifacts,savedApps}=await mods();
    const created=await chatArtifacts.createArtifact(UID,CID,'helper',{appType:'web',files:[{path:'index.html',content:'<h1>Cloud</h1>'}]});
    expect(created.ok).toBe(true);if(!created.ok)return;
    const artifactMeta=path.join(tmpDir,UID,'cloud/chat_artifacts',CID,created.artifactId,'__orkas-meta.json');
    fs.writeFileSync(artifactMeta,JSON.stringify({...JSON.parse(fs.readFileSync(artifactMeta,'utf8')),appType:storedType}));
    expect(chatArtifacts.readArtifactMeta(UID,CID,created.artifactId)?.appType).toBe('web');
    const kept=await savedApps.saveFromArtifact(UID,CID,created.artifactId);
    expect(kept.ok).toBe(true);if(!kept.ok)return;
    const savedMeta=path.join(APPS_ROOT(),kept.id,'__orkas-meta.json');
    fs.writeFileSync(savedMeta,JSON.stringify({...JSON.parse(fs.readFileSync(savedMeta,'utf8')),appType:storedType}));
    expect(savedApps.listSavedApps(UID).find(app=>app.id===kept.id)?.appType).toBe('web');
    expect(JSON.parse(fs.readFileSync(savedMeta,'utf8')).appType).toBe(storedType);
    const edited=await savedApps.openForEditing(UID,kept.id);
    expect(edited.ok).toBe(true);if(!edited.ok)return;
    const replacement=await chatArtifacts.createArtifact(UID,(edited.conversation as any).conversation_id,'helper',{files:[{path:'index.html',content:'<h1>Edited</h1>'}]});
    expect(replacement.ok).toBe(true);if(!replacement.ok)return;
    await savedApps.saveFromArtifact(UID,(edited.conversation as any).conversation_id,replacement.artifactId,'update');
    expect(savedApps.listSavedApps(UID).find(app=>app.id===kept.id)?.appType).toBe('web');
    const invalid=await chatArtifacts.createArtifact(UID,CID,'helper',{appType:'web',files:[{path:'index.html',content:'<h1>Invalid</h1>'},{path:'orkas-app.json',content:JSON.stringify({sdkVersion:1,capabilities:['ai']})}]});
    expect(invalid.ok).toBe(false);
  });
  it('recovers an interrupted local replacement to the original and preserves revised binary bytes on later saves',async()=>{
    const {savedApps,chatArtifacts}=await mods();
    const original=await savedApps.saveFromArtifact(UID,CID,await makeArtifact('Original'));
    if(!original.ok)throw new Error(original.error);
    const edit=await savedApps.openForEditing(UID,original.id);if(!edit.ok)throw new Error(edit.error);
    const cid=(edit.conversation as any).conversation_id;
    const edits=path.join(tmpDir,UID,'local','app-edits',cid);
    const context=JSON.parse(fs.readFileSync(path.join(edits,'context.json'),'utf8'));
    const temporary=original.id+'.tmp-12345678';
    fs.writeFileSync(path.join(edits,'save-journal.json'),JSON.stringify({version:1,appId:original.id,temporary,before:context.fingerprint,after:'a'.repeat(64)}));
    fs.renameSync(path.join(APPS_ROOT(),original.id),path.join(APPS_ROOT(),temporary+'.previous'));
    // The previous client wrote this conversation journal before the restart.
    vi.resetModules();
    (await import('../../../src/main/features/users')).activateUser(UID);
    const { savedApps: restarted } = await mods();
    expect(restarted.listSavedApps(UID).map(app=>app.id)).toContain(original.id);
    expect(fs.existsSync(path.join(edits,'save-journal.json'))).toBe(false);
    const revised=await chatArtifacts.createArtifact(UID,cid,'helper',{files:[{path:'index.html',content:'<img src="image.png">'},
      {path:'image.png',encoding:'base64',content:Buffer.from([5,4,3,2]).toString('base64')}]});
    if(!revised.ok)throw new Error(revised.error);
    expect((await restarted.saveFromArtifact(UID,cid,revised.artifactId,'update')).ok).toBe(true);
    const later=await chatArtifacts.createArtifact(UID,cid,'helper',{files:[{path:'index.html',content:'<h1>Later</h1><img src="image.png">'}]});
    if(!later.ok)throw new Error(later.error);
    expect((await restarted.saveFromArtifact(UID,cid,later.artifactId,'update')).ok).toBe(true);
    expect(fs.readFileSync(path.join(APPS_ROOT(),original.id,'image.png'))).toEqual(Buffer.from([5,4,3,2]));
  });
  it('updates an edited original with its stable ID and retained binary bytes, while save-new stays independent', async () => {
    const { savedApps, chatArtifacts } = await mods();
    const artifact = await chatArtifacts.createArtifact(UID,CID,'helper',{title:'Original',files:[
      {path:'index.html',content:'<img src="assets/icon.png"><h1>Original</h1>'},
      {path:'assets/icon.png',content:Buffer.from([0,1,2,255]).toString('base64'),encoding:'base64'},
      {path:'obsolete.css',content:'body{color:red}'},
    ]});
    if (!artifact.ok) throw new Error(artifact.error);
    const original = await savedApps.saveFromArtifact(UID,CID,artifact.artifactId);
    if (!original.ok) throw new Error(original.error);
    const edit = await savedApps.openForEditing(UID,original.id);
    if (!edit.ok) throw new Error(edit.error);
    const cid=(edit.conversation as any).conversation_id;
    const revised=await chatArtifacts.createArtifact(UID,cid,'helper',{title:'Revised',files:[{path:'index.html',content:'<img src="assets/icon.png"><h1>Revised</h1>'}]});
    if (!revised.ok) throw new Error(revised.error);
    expect(await savedApps.getEditTarget(UID,cid)).toEqual({appId:original.id,title:'Original',appType:'local'});
    const copy=await savedApps.saveFromArtifact(UID,cid,revised.artifactId,'new');
    if (!copy.ok) throw new Error(copy.error);
    expect(copy.id).not.toBe(original.id);
    expect(fs.readFileSync(path.join(APPS_ROOT(),original.id,'index.html'),'utf8')).toContain('Original');
    expect(fs.readFileSync(path.join(APPS_ROOT(),copy.id,'assets/icon.png'))).toEqual(Buffer.from([0,1,2,255]));
    vi.resetModules();
    (await import('../../../src/main/features/users')).activateUser(UID);
    const reloaded=await import('../../../src/main/features/saved_apps');
    const updated=await reloaded.saveFromArtifact(UID,cid,revised.artifactId,'update');
    expect(updated).toMatchObject({ok:true,id:copy.id,title:'Revised'});
    expect(fs.readFileSync(path.join(APPS_ROOT(),copy.id,'index.html'),'utf8')).toContain('Revised');
    expect(fs.readFileSync(path.join(APPS_ROOT(),original.id,'assets/icon.png'))).toEqual(Buffer.from([0,1,2,255]));
    expect(fs.existsSync(path.join(APPS_ROOT(),copy.id,'obsolete.css'))).toBe(false);
    expect(fs.readFileSync(path.join(APPS_ROOT(),original.id,'index.html'),'utf8')).toContain('Original');
    expect(await reloaded.getEditTarget('another-account',cid)).toBeNull();
  });
  it('retains the destination binary assets when an earlier artifact updates its independently edited copy', async () => {
    const { savedApps, chatArtifacts } = await mods();
    const originalBytes = Buffer.from([1, 2, 3]);
    const revisedBytes = Buffer.from([9, 8, 7]);
    const originalArtifact = await makeArtifact('Original', [
      { path: 'image.png', content: originalBytes.toString('base64'), encoding: 'base64' } as any,
    ]);
    const original = await savedApps.saveFromArtifact(UID, CID, originalArtifact);
    if (!original.ok) throw new Error(original.error);
    const edit = await savedApps.openForEditing(UID, original.id);
    if (!edit.ok) throw new Error(edit.error);
    const cid = (edit.conversation as any).conversation_id;
    const earlier = await chatArtifacts.createArtifact(UID, cid, 'helper', {
      files: [{ path: 'index.html', content: '<h1>Copy</h1><img src="image.png">' }],
    });
    if (!earlier.ok) throw new Error(earlier.error);
    const copy = await savedApps.saveFromArtifact(UID, cid, earlier.artifactId, 'new');
    if (!copy.ok) throw new Error(copy.error);
    const otherEdit = await savedApps.openForEditing(UID, copy.id);
    if (!otherEdit.ok) throw new Error(otherEdit.error);
    const otherCid = (otherEdit.conversation as any).conversation_id;
    const replacement = await chatArtifacts.createArtifact(UID, otherCid, 'helper', {
      files: [
        { path: 'index.html', content: '<h1>Revised copy</h1><img src="image.png">' },
        { path: 'image.png', content: revisedBytes.toString('base64'), encoding: 'base64' },
      ],
    });
    if (!replacement.ok) throw new Error(replacement.error);
    expect(await savedApps.saveFromArtifact(UID, otherCid, replacement.artifactId, 'auto'))
      .toMatchObject({ ok: true, id: copy.id });
    expect(fs.readFileSync(path.join(APPS_ROOT(), copy.id, 'image.png'))).toEqual(revisedBytes);
    // The earlier card has no replacement image bytes. Its remembered copy,
    // rather than the original task snapshot, owns the assets to retain.
    expect(await savedApps.saveFromArtifact(UID, cid, earlier.artifactId, 'auto'))
      .toMatchObject({ ok: true, id: copy.id });
    expect(fs.readFileSync(path.join(APPS_ROOT(), copy.id, 'image.png'))).toEqual(revisedBytes);
    expect(fs.readFileSync(path.join(APPS_ROOT(), original.id, 'image.png'))).toEqual(originalBytes);
    expect(savedApps.listSavedApps(UID).map(app => app.id).sort()).toEqual([original.id, copy.id].sort());
  });

  it('overwrites the original code after another edit and saves independently after deletion', async () => {
    const {savedApps,chatArtifacts}=await mods();
    const original=await savedApps.saveFromArtifact(UID,CID,await makeArtifact('Original'));
    if(!original.ok)throw new Error(original.error);
    const edit=await savedApps.openForEditing(UID,original.id);
    if(!edit.ok)throw new Error(edit.error);
    const cid=(edit.conversation as any).conversation_id;
    const revised=await chatArtifacts.createArtifact(UID,cid,'helper',{files:[{path:'index.html',content:'Changed'}]});
    if(!revised.ok)throw new Error(revised.error);
    savedApps.renameSavedApp(UID,original.id,'Newer name');
    expect(await savedApps.saveFromArtifact(UID,cid,revised.artifactId,'update')).toMatchObject({ok:true,id:original.id});
    expect(fs.readFileSync(path.join(APPS_ROOT(),original.id,'index.html'),'utf8')).toContain('Changed');
    await savedApps.deleteSavedApp(UID,original.id);
    const recreated = await savedApps.saveFromArtifact(UID,cid,revised.artifactId,'update');
    expect(recreated.ok).toBe(true);
    if (recreated.ok) expect(recreated.id).not.toBe(original.id);
    expect(savedApps.listSavedApps(UID)).toHaveLength(1);
  });

  it.each(['artifact', 'directory', 'html-entry'] as const)(
    'keeps the current app name when the %s from an older draft updates its code',
    async source => {
      const { savedApps, chatArtifacts } = await mods();
      const original = await savedApps.saveFromArtifact(UID, CID, await makeArtifact('Equipment checkout'));
      if (!original.ok) throw new Error(original.error);
      const edit = await savedApps.openForEditing(UID, original.id);
      if (!edit.ok) throw new Error(edit.error);
      const cid = (edit.conversation as { conversation_id: string }).conversation_id;
      const workspace = path.join(tmpDir, 'edit-workspace');
      fs.mkdirSync(workspace);
      const revisedHtml = '<!doctype html><title>Equipment checkout</title><h1>Revised checkout</h1>';
      let input: { artifact_id: string } | { path: string };
      let expectedEntry = revisedHtml;
      if (source === 'artifact') {
        const revised = await chatArtifacts.createArtifact(UID, cid, 'helper', {
          title: 'Equipment checkout', files: [{ path: 'index.html', content: revisedHtml }],
        });
        if (!revised.ok) throw new Error(revised.error);
        input = { artifact_id: revised.artifactId };
        const artifact = chatArtifacts.resolveArtifactDir(UID, cid, revised.artifactId);
        if (!artifact.ok) throw new Error(artifact.error);
        expectedEntry = fs.readFileSync(path.join(artifact.dirPath, 'index.html'), 'utf8');
      } else {
        const folder = path.join(workspace, 'checkout');
        fs.mkdirSync(folder);
        fs.writeFileSync(path.join(folder, 'index.html'), revisedHtml);
        input = { path: source === 'directory' ? folder : path.join(folder, 'index.html') };
      }

      expect(savedApps.renameSavedApp(UID, original.id, 'Volunteer equipment'))
        .toEqual({ ok: true, title: 'Volunteer equipment' });
      const { saveApplication } = await import('../../../src/main/features/app_save');
      const scope = { userId: UID, cid, workspace, roots: [workspace], isActive: () => true };
      const inspection = await saveApplication(scope, { action: 'inspect', ...input });
      if (!inspection.ok || inspection.status !== 'ready' || !inspection.target) throw new Error('Update target unavailable');
      expect(inspection.target.title).toBe('Volunteer equipment');
      const { app_id, revision } = inspection.target;
      const result = await saveApplication(scope, {
        ...input, mode: 'update', app_id, expected_revision: revision,
      });
      const existing = savedApps.listSavedApps(UID);
      expect(result).toMatchObject({ ok: true, action: 'updated', app: { id: original.id, title: 'Volunteer equipment' } });
      expect(existing).toMatchObject([{ id: original.id, title: 'Volunteer equipment' }]);
      expect(expectedEntry).toContain('<h1>Revised checkout</h1>');
      expect(fs.readFileSync(path.join(APPS_ROOT(), original.id, 'index.html'), 'utf8')).toBe(expectedEntry);

      const copy = await saveApplication(scope, { ...input, mode: 'new' });
      expect(copy).toMatchObject({ ok: true, action: 'created', app: { title: 'Equipment checkout' } });
      if (!copy.ok || copy.status !== 'saved') throw new Error('New copy unavailable');
      expect(copy.app.id).not.toBe(original.id);
    },
  );

  it('saves a legacy artifact without host metadata and remembers its destination', async () => {
    const {savedApps}=await mods();
    const artifactId=await makeArtifact('Legacy');
    fs.unlinkSync(path.join(tmpDir,UID,'cloud/chat_artifacts',CID,artifactId,'__orkas-meta.json'));
    const saved=await savedApps.saveFromArtifact(UID,CID,artifactId,'auto');
    expect(saved.ok).toBe(true);if(!saved.ok)return;
    expect(await savedApps.saveFromArtifact(UID,CID,artifactId,'auto')).toMatchObject({ok:true,id:saved.id});
    expect(savedApps.listSavedApps(UID)).toHaveLength(1);
  });

  it('remembers each artifact save across reopening and moves only that artifact to its explicit copy', async () => {
    const {savedApps} = await mods();
    const a = await makeArtifact('First'), b = await makeArtifact('Second');
    const first = await savedApps.saveFromArtifact(UID,CID,a,'auto');
    const second = await savedApps.saveFromArtifact(UID,CID,b,'auto');
    if (!first.ok || !second.ok) throw new Error('save failed');
    expect(first.id).not.toBe(second.id);
    vi.resetModules();
    (await import('../../../src/main/features/users')).activateUser(UID);
    const reopened = await import('../../../src/main/features/saved_apps');
    expect(await reopened.saveFromArtifact(UID,CID,a,'auto')).toMatchObject({ok:true,id:first.id});
    const copy = await reopened.saveFromArtifact(UID,CID,a,'new');
    if (!copy.ok) throw new Error(copy.error);
    expect(copy.id).not.toBe(first.id);
    expect(await reopened.saveFromArtifact(UID,CID,a,'auto')).toMatchObject({ok:true,id:copy.id});
    expect(await reopened.saveFromArtifact(UID,CID,b,'auto')).toMatchObject({ok:true,id:second.id});
    expect(reopened.listSavedApps(UID)).toHaveLength(3);
  });

  it('updates a saved workspace bundle through sibling files and preserves an independent copy', async () => {
    const {savedApps} = await mods();
    const root = path.join(tmpDir,'workspace','app');fs.mkdirSync(root,{recursive:true});
    fs.writeFileSync(path.join(root,'index.html'),'<h1>First</h1>');fs.writeFileSync(path.join(root,'app.js'),'// first');
    const opts = {sourceCid:CID,fenceRoots:[path.join(tmpDir,'workspace')],mode:'auto' as const};
    const first = await savedApps.saveFromPath(UID,path.join(root,'index.html'),opts);
    if (!first.ok) throw new Error(first.error);
    fs.writeFileSync(path.join(root,'index.html'),'<h1>Second</h1>');
    expect(await savedApps.saveFromPath(UID,path.join(root,'app.js'),opts)).toMatchObject({ok:true,id:first.id});
    expect(fs.readFileSync(path.join(APPS_ROOT(),first.id,'index.html'),'utf8')).toContain('Second');
    const copy = await savedApps.saveFromPath(UID,path.join(root,'app.js'),{...opts,mode:'new'});
    if (!copy.ok) throw new Error(copy.error);
    expect(copy.id).not.toBe(first.id);
    expect(await savedApps.saveFromPath(UID,path.join(root,'index.html'),opts)).toMatchObject({ok:true,id:copy.id});
  });

  it.each(['local', 'web'] as const)(
    'retains the saved %s identity when another task updates the same workspace source', async originalType => {
      const { savedApps } = await mods();
      const chats = await import('../../../src/main/features/chats');
      const otherType = originalType === 'web' ? 'local' : 'web';
      const originalTask = await chats.createConversation(UID, {
        assistance: { kind: 'app_creation', appType: originalType },
      });
      const otherTask = await chats.createConversation(UID, {
        assistance: { kind: 'app_creation', appType: otherType },
      });
      const root = path.join(tmpDir, 'workspace', 'shared-identity');
      fs.mkdirSync(root, { recursive: true });
      const entry = path.join(root, 'index.html');
      fs.writeFileSync(entry, '<h1>Original</h1>');
      const options = { mode: 'auto' as const, fenceRoots: [path.dirname(root)] };
      const original = await savedApps.saveFromPath(UID, entry, {
        ...options, sourceCid: originalTask.conversation_id,
      });
      if (!original.ok) throw new Error(original.error);
      expect(await savedApps.resolveSavedAppType(UID, original.id)).toBe(originalType);
      fs.writeFileSync(entry, '<h1>Updated from another task</h1>');
      expect(await savedApps.saveFromPath(UID, entry, {
        ...options, sourceCid: otherTask.conversation_id,
      })).toMatchObject({ ok: true, id: original.id });
      expect(savedApps.listSavedApps(UID)).toMatchObject([{ id: original.id, appType: originalType }]);
      const served = savedApps.resolveSavedAppFilePath(UID, original.id, 'index.html');
      if (!served.ok) throw new Error(served.error);
      expect(served.appType).toBe(originalType);
      expect(fs.readFileSync(served.absPath, 'utf8')).toBe('<h1>Updated from another task</h1>');
      vi.resetModules();
      (await import('../../../src/main/features/users')).activateUser(UID);
      const reopened = await import('../../../src/main/features/saved_apps');
      expect(await reopened.getSaveTarget(UID, otherTask.conversation_id, { rootDir: root }))
        .toMatchObject({ appId: original.id, appType: originalType });
      expect(await reopened.resolveSavedAppType(UID, original.id)).toBe(originalType);
      // An explicit new copy still belongs to its new creation context.
      const copy = await reopened.saveFromPath(UID, entry, {
        ...options, mode: 'new', sourceCid: otherTask.conversation_id,
      });
      if (!copy.ok) throw new Error(copy.error);
      expect(copy.id).not.toBe(original.id);
      expect(await reopened.resolveSavedAppType(UID, copy.id)).toBe(otherType);
      expect(await reopened.resolveSavedAppType(UID, original.id)).toBe(originalType);
      expect(reopened.listSavedApps(UID)).toHaveLength(2);
    },
  );

  it.each(['artifact', 'workspace', 'workspace across tasks'] as const)(
    'coalesces simultaneous automatic saves of one %s into one durable app', async source => {
      const { savedApps } = await mods();
      const artifactId = await makeArtifact('Shared source');
      const root = path.join(tmpDir, 'workspace', 'shared-app');
      fs.mkdirSync(root, { recursive: true });
      fs.writeFileSync(path.join(root, 'index.html'), '<h1>Shared source</h1>');
      fs.writeFileSync(path.join(root, 'app.js'), 'window.shared = true;');
      const save = (second: boolean) => source === 'artifact'
        ? savedApps.saveFromArtifact(UID, CID, artifactId, 'auto')
        : savedApps.saveFromPath(UID, path.join(root, second ? 'app.js' : 'index.html'), {
          mode: 'auto', fenceRoots: [path.dirname(root)],
          sourceCid: second && source === 'workspace across tasks' ? 'other-task' : CID,
        });
      const results = await Promise.all([save(false), save(true)]);
      expect(results.every(result => result.ok)).toBe(true);
      if (!results[0].ok || !results[1].ok) throw new Error('save failed');
      expect(results[1].id).toBe(results[0].id);
      expect(savedApps.listSavedApps(UID).map(app => app.id)).toEqual([results[0].id]);
      expect(fs.readFileSync(path.join(APPS_ROOT(), results[0].id, 'index.html'), 'utf8')).toContain('Shared source');
      expect(fs.readdirSync(APPS_ROOT())).toEqual([results[0].id]);
      expect(await save(true)).toMatchObject({ ok: true, id: results[0].id });
    },
  );

  it.each(['artifact', 'workspace'] as const)(
    'rolls back a new %s copy when its association cannot persist, then retries without losing the original', async source => {
      const { savedApps } = await mods();
      const artifactId = await makeArtifact('Original');
      const root = path.join(tmpDir, 'workspace', 'binding-app');
      fs.mkdirSync(root, { recursive: true });
      const entry = path.join(root, 'index.html');
      fs.writeFileSync(entry, '<h1>Original</h1>');
      const save = (mode: 'auto' | 'new') => source === 'artifact'
        ? savedApps.saveFromArtifact(UID, CID, artifactId, mode)
        : savedApps.saveFromPath(UID, entry, { mode, sourceCid: CID, fenceRoots: [path.dirname(root)] });
      const original = await save('auto');
      if (!original.ok) throw new Error(original.error);
      const target = () => savedApps.getSaveTarget(UID, CID, source === 'artifact' ? { artifactId } : { rootDir: root });
      const storage = await import('../../../src/main/storage');
      const write = storage.writeTextAtomicSync;
      const fault = vi.spyOn(storage, 'writeTextAtomicSync').mockImplementation((file, ...args) => {
        const association = source === 'artifact'
          ? file === path.join(tmpDir, UID, 'cloud/chat_artifacts', CID, artifactId, '__orkas-meta.json')
          : path.basename(file).startsWith('source-');
        if (association) throw Object.assign(new Error('synthetic association disk full'), { code: 'ENOSPC' });
        return write(file, ...args);
      });
      try { expect(await save('new')).toMatchObject({ ok: false, error: 'app_save_failed' }); }
      finally { fault.mockRestore(); }
      expect(fs.readdirSync(APPS_ROOT())).toEqual([original.id]);
      expect(await target()).toMatchObject({ appId: original.id });
      expect(fs.readFileSync(path.join(APPS_ROOT(), original.id, 'index.html'), 'utf8')).toContain('Original');
      const retry = await save('new');
      if (!retry.ok) throw new Error(retry.error);
      expect(retry.id).not.toBe(original.id);
      expect(await save('auto')).toMatchObject({ ok: true, id: retry.id });
      expect(savedApps.listSavedApps(UID)).toHaveLength(2);
    },
  );

  it.each(['missing-id', 'empty-id', 'array', 'unknown-version'] as const)(
    'refuses a damaged workspace destination binding (%s) without overwriting an edit original', async shape => {
      const { savedApps } = await mods();
      const original = await savedApps.saveFromArtifact(UID, CID, await makeArtifact('Original'));
      if (!original.ok) throw new Error(original.error);
      const edit = await savedApps.openForEditing(UID, original.id);
      if (!edit.ok) throw new Error(edit.error);
      const cid = (edit.conversation as any).conversation_id;
      const root = path.join(tmpDir, 'workspace', 'independent-copy');
      fs.mkdirSync(root, { recursive: true });
      const entry = path.join(root, 'index.html');
      fs.writeFileSync(entry, '<h1>Independent copy</h1>');
      const opts = { sourceCid: cid, fenceRoots: [path.dirname(root)] };
      const copy = await savedApps.saveFromPath(UID, entry, { ...opts, mode: 'new' });
      if (!copy.ok) throw new Error(copy.error);
      const edits = path.join(tmpDir, UID, 'local', 'app-edits');
      const bindings = fs.readdirSync(edits).filter(name => name.startsWith('source-') && name.endsWith('.json'));
      expect(bindings).toHaveLength(1);
      const file = path.join(edits, bindings[0]);
      const valid = fs.readFileSync(file, 'utf8');
      const invalid = shape === 'array' ? [] : shape === 'empty-id' ? { version: 1, appId: '' }
        : shape === 'unknown-version' ? { version: 999, appId: copy.id } : { version: 1 };
      fs.writeFileSync(file, JSON.stringify(invalid));
      fs.writeFileSync(entry, '<h1>New revision</h1>');
      expect(await savedApps.saveFromPath(UID, entry, { ...opts, mode: 'auto' }))
        .toMatchObject({ ok: false, error: 'app_edit_target_missing' });
      await expect(savedApps.getSaveTarget(UID, cid, { rootDir: root })).rejects.toThrow('app_save_binding_unavailable');
      expect(fs.readFileSync(path.join(APPS_ROOT(), original.id, 'index.html'), 'utf8')).toContain('Original');
      expect(fs.readFileSync(path.join(APPS_ROOT(), copy.id, 'index.html'), 'utf8')).toContain('Independent copy');
      expect(savedApps.listSavedApps(UID)).toHaveLength(2);
      fs.writeFileSync(file, valid);
      expect(await savedApps.saveFromPath(UID, entry, { ...opts, mode: 'auto' }))
        .toMatchObject({ ok: true, id: copy.id });
      expect(fs.readFileSync(path.join(APPS_ROOT(), copy.id, 'index.html'), 'utf8')).toContain('New revision');
      expect(fs.readFileSync(path.join(APPS_ROOT(), original.id, 'index.html'), 'utf8')).toContain('Original');
    },
  );

  it.each(['empty-id', 'invalid-id', 'invalid-json'] as const)(
    'refuses a damaged artifact destination binding (%s) without overwriting an edit original', async shape => {
      const { savedApps, chatArtifacts } = await mods();
      const original = await savedApps.saveFromArtifact(UID, CID, await makeArtifact('Original'));
      if (!original.ok) throw new Error(original.error);
      const edit = await savedApps.openForEditing(UID, original.id);
      if (!edit.ok) throw new Error(edit.error);
      const cid = (edit.conversation as any).conversation_id;
      const artifact = await chatArtifacts.createArtifact(UID, cid, 'helper', {
        files: [{ path: 'index.html', content: '<h1>Independent copy</h1>' }],
      });
      if (!artifact.ok) throw new Error(artifact.error);
      const copy = await savedApps.saveFromArtifact(UID, cid, artifact.artifactId, 'new');
      if (!copy.ok) throw new Error(copy.error);
      const file = path.join(tmpDir, UID, 'cloud', 'chat_artifacts', cid, artifact.artifactId, '__orkas-meta.json');
      const valid = fs.readFileSync(file, 'utf8');
      fs.writeFileSync(file, shape === 'invalid-json' ? '{ damaged'
        : JSON.stringify({ ...JSON.parse(valid), savedAppId: shape === 'empty-id' ? '' : '../wrong' }));
      expect(await savedApps.saveFromArtifact(UID, cid, artifact.artifactId, 'auto'))
        .toMatchObject({ ok: false, error: 'app_edit_target_missing' });
      await expect(savedApps.getSaveTarget(UID, cid, { artifactId: artifact.artifactId }))
        .rejects.toThrow('app_save_binding_unavailable');
      expect(fs.readFileSync(path.join(APPS_ROOT(), original.id, 'index.html'), 'utf8')).toContain('Original');
      expect(fs.readFileSync(path.join(APPS_ROOT(), copy.id, 'index.html'), 'utf8')).toContain('Independent copy');
      expect(savedApps.listSavedApps(UID)).toHaveLength(2);
      fs.writeFileSync(file, valid);
      expect(await savedApps.saveFromArtifact(UID, cid, artifact.artifactId, 'auto'))
        .toMatchObject({ ok: true, id: copy.id });
    },
  );

  it('creates a fresh destination after deleting an explicit copy without falling back to the edit original', async () => {
    const { savedApps, chatArtifacts } = await mods();
    const original = await savedApps.saveFromArtifact(UID, CID, await makeArtifact('Original'));
    if (!original.ok) throw new Error(original.error);
    const edit = await savedApps.openForEditing(UID, original.id);
    if (!edit.ok) throw new Error(edit.error);
    const cid = (edit.conversation as any).conversation_id;
    const revised = await chatArtifacts.createArtifact(UID, cid, 'helper', {
      files: [{ path: 'index.html', content: '<h1>Independent edit</h1>' }],
    });
    if (!revised.ok) throw new Error(revised.error);
    const copy = await savedApps.saveFromArtifact(UID, cid, revised.artifactId, 'new');
    if (!copy.ok) throw new Error(copy.error);
    expect((await savedApps.deleteSavedApp(UID, copy.id)).ok).toBe(true);
    expect(await savedApps.getSaveTarget(UID, cid, { artifactId: revised.artifactId })).toBeNull();
    const recreated = await savedApps.saveFromArtifact(UID, cid, revised.artifactId, 'auto');
    if (!recreated.ok) throw new Error(recreated.error);
    expect([original.id, copy.id]).not.toContain(recreated.id);
    expect(fs.readFileSync(path.join(APPS_ROOT(), original.id, 'index.html'), 'utf8')).toContain('Original');
    expect(fs.readFileSync(path.join(APPS_ROOT(), recreated.id, 'index.html'), 'utf8')).toContain('Independent edit');
    expect(await savedApps.saveFromArtifact(UID, cid, revised.artifactId, 'auto')).toMatchObject({ ok: true, id: recreated.id });
    expect(savedApps.listSavedApps(UID)).toHaveLength(2);
  });

  it.each([1, 2])('recovers legacy provenance only with a unique destination (%s existing copies)', async copies => {
    const { savedApps } = await mods();
    const artifactId = await makeArtifact('Legacy source');
    const ids: string[] = [];
    for (let i = 0; i < copies; i++) {
      const saved = await savedApps.saveFromArtifact(UID, CID, artifactId, 'new');
      if (!saved.ok) throw new Error(saved.error);
      ids.push(saved.id);
    }
    const metaFile = path.join(tmpDir, UID, 'cloud/chat_artifacts', CID, artifactId, '__orkas-meta.json');
    const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
    delete meta.savedAppId;
    fs.writeFileSync(metaFile, JSON.stringify(meta));
    const entry = path.join(path.dirname(metaFile), 'index.html');
    fs.writeFileSync(entry, '<h1>Recovered revision</h1>');
    const target = await savedApps.getSaveTarget(UID, CID, { artifactId });
    if (copies === 1) expect(target).toMatchObject({ appId: ids[0] });
    else expect(target).toBeNull();
    const result = await savedApps.saveFromArtifact(UID, CID, artifactId, 'auto');
    if (!result.ok) throw new Error(result.error);
    if (copies === 1) expect(result.id).toBe(ids[0]);
    else {
      expect(ids).not.toContain(result.id);
      for (const id of ids) expect(fs.readFileSync(path.join(APPS_ROOT(), id, 'index.html'), 'utf8')).toContain('Legacy source');
    }
    expect(await savedApps.saveFromArtifact(UID, CID, artifactId, 'auto')).toMatchObject({ ok: true, id: result.id });
    expect(savedApps.listSavedApps(UID)).toHaveLength(copies === 1 ? 1 : 3);
  });
  it('finds a deeply nested source inside its workspace without crossing the workspace fence', async () => {
    const workspace = path.join(tmpDir, 'workspace', 'deep-app');
    const entry = path.join(workspace, 'index.html');
    const script = path.join(workspace, ...Array.from({ length: 12 }, (_, i) => `level-${i}`), 'app.js');
    fs.mkdirSync(path.dirname(script), { recursive: true });
    fs.writeFileSync(entry, '<!doctype html><h1>Deep app</h1>');
    fs.writeFileSync(script, 'window.deepApp = true;');
    const { savedApps } = await mods();
    const saved = await savedApps.saveFromPath(UID, script, { fenceRoots: [path.dirname(workspace)] });
    if (!saved.ok) throw new Error(saved.error);
    const resource = savedApps.resolveSavedAppFilePath(UID, saved.id, path.relative(workspace, script).split(path.sep).join('/'));
    if (!resource.ok) throw new Error(resource.error);
    expect(fs.readFileSync(resource.absPath, 'utf8')).toBe('window.deepApp = true;');
    fs.unlinkSync(entry);
    fs.writeFileSync(path.join(path.dirname(workspace), 'index.html'), '<h1>Outside the permitted workspace</h1>');
    expect(await savedApps.inspectBundleFromPath(script, { fenceRoots: [workspace] })).toMatchObject({ canSave: false });
    expect(fs.readdirSync(APPS_ROOT())).toEqual([saved.id]);
  });
  it('preserves built output and nested resources when saving and reopening either creation path', async () => {
    const files = [
      { path: 'index.html', content: '<!doctype html><script src="dist/app.js"></script><link rel="stylesheet" href="build/theme.css">' },
      { path: 'dist/app.js', content: 'window.builtApp = true;' },
      { path: 'build/theme.css', content: 'body { color: blue; }' },
      { path: 'dist/nested/model.gltf', content: '{"asset":{"version":"2.0"}}' },
    ];
    const { savedApps, chatArtifacts } = await mods();
    const created = await chatArtifacts.createArtifact(UID, CID, 'helper', { files });
    if (!created.ok) throw new Error(created.error);
    const local = path.join(tmpDir, 'workspace', 'built-app');
    for (const file of files) {
      const target = path.join(local, file.path);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, file.content);
    }
    for (const saved of [await savedApps.saveFromArtifact(UID, CID, created.artifactId), await savedApps.saveFromPath(UID, path.join(local, 'index.html'))]) {
      if (!saved.ok) throw new Error(saved.error);
      expect(savedApps.resolveSavedAppIndex(UID, saved.id).ok).toBe(true);
      for (const file of files) {
        const resolved = savedApps.resolveSavedAppFilePath(UID, saved.id, file.path);
        if (!resolved.ok) throw new Error(resolved.error);
        expect(fs.readFileSync(resolved.absPath, 'utf8')).toContain(file.content);
      }
    }
  });
  it('copies the bundle (sans source meta) + stamps a provenance meta', async () => {
    const aid = await makeArtifact('Tip calc', [{ path: 'assets/app.js', content: 'console.log(1)' }]);
    const { savedApps } = await mods();
    const r = (await savedApps.saveFromArtifact(UID, CID, aid));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.id).toMatch(/^[A-Za-z0-9_-]{8,}$/);
    expect(r.title).toBe('Tip calc');
    const dir = path.join(APPS_ROOT(), r.id);
    expect(fs.readFileSync(path.join(dir, 'index.html'), 'utf8')).toContain('<h1>Tip calc</h1>');
    expect(fs.existsSync(path.join(dir, 'assets', 'app.js'))).toBe(true);
    const meta = JSON.parse(fs.readFileSync(path.join(dir, '__orkas-meta.json'), 'utf8'));
    expect(meta.title).toBe('Tip calc');
    expect(meta.sourceCid).toBe(CID);
    expect(meta.sourceArtifactId).toBe(aid);
    expect(typeof meta.savedAt).toBe('string');
    // The source artifact's own meta name must not have been carried over verbatim
    // (it is, but rewritten) — agentId from the artifact meta should be gone.
    expect('agentId' in meta).toBe(false);
    // No leftover temp dir.
    expect(fs.readdirSync(APPS_ROOT()).some((n) => n.includes('.tmp-'))).toBe(false);
  });

  it('rejects a bad cid, a bad artifactId, and a missing artifact', async () => {
    const { savedApps } = await mods();
    expect((await savedApps.saveFromArtifact(UID, '../evil', 'whatever')).ok).toBe(false);
    expect((await savedApps.saveFromArtifact(UID, CID, 'has/slash')).ok).toBe(false);
    expect((await savedApps.saveFromArtifact(UID, CID, 'Zm9vYmFyAA')).ok).toBe(false); // well-formed id, no such dir
  });
});

describe('saved_apps › interrupted code and data replacement', () => {
  const notes: any = { version: 1, tables: [{ id: 'notes', name: 'notes', fields: [{ id: 'body', name: 'body', type: 'string' }], access: { read: ['body'], insert: ['body'] } }] };
  const grown: any = structuredClone(notes);
  grown.tables[0].fields.push({ id: 'tag', name: 'tag', type: 'string', default: 'new' }); grown.tables[0].access.read.push('tag');
  const declaration = (data: any, title: string) => [{ path: 'index.html', content: `<h1>${title}</h1>` }, { path: 'orkas-app.json', content: JSON.stringify({ sdkVersion: 1, capabilities: ['data'], data }) }];

  it.each(['legacy journal', 'missing receipt', 'different receipt'])('preserves both databases from an interrupted migration with a %s', async scenario => {
    const { chatArtifacts, savedApps } = await mods();
    const original = await chatArtifacts.createArtifact(UID, CID, 'helper', { files: declaration(notes, 'Original') });
    if (!original.ok) throw new Error(original.error);
    const app = await savedApps.saveFromArtifact(UID, CID, original.artifactId);
    if (!app.ok) throw new Error(app.error);
    const key = crypto.createHash('sha256').update(JSON.stringify(['saved', app.id])).digest('hex');
    const localRoot = path.join(tmpDir, UID, 'local');
    const database = path.join(localRoot, 'web_apps', key, 'data.sqlite');
    const previous = database + '.previous';
    const { LocalAppData } = await import('../../../src/main/features/web_apps/data');
    const originalData = new LocalAppData(database, localRoot, notes);
    try { await originalData.call('data.insert', { table: 'notes', values: { body: 'Existing note' } }); }
    finally { await originalData.close(); }

    const edit = await savedApps.openForEditing(UID, app.id);
    if (!edit.ok) throw new Error(edit.error);
    const cid = (edit.conversation as { conversation_id: string }).conversation_id;
    const changed = await chatArtifacts.createArtifact(UID, cid, 'helper', { files: declaration(grown, 'Revised') });
    if (!changed.ok) throw new Error(changed.error);
    const nodeFs = (await import('node:fs')).default;
    const { syncBuiltinESMExports } = await import('node:module');
    const { renameSync, rmSync } = nodeFs;
    const destination = path.join(APPS_ROOT(), app.id);
    const unavailable = () => Object.assign(new Error('synthetic interrupted save'), { code: 'EIO' });
    const rename = vi.spyOn(nodeFs, 'renameSync').mockImplementation((from, to) => {
      if (String(to) === database) throw unavailable();
      renameSync(from, to);
    });
    const remove = vi.spyOn(nodeFs, 'rmSync').mockImplementation((file, options) => {
      if (String(file) === destination) throw unavailable();
      rmSync(file, options);
    });
    syncBuiltinESMExports();
    try { expect(await savedApps.saveFromArtifact(UID, cid, changed.artifactId, 'update')).toMatchObject({ ok: false }); }
    finally { rename.mockRestore(); remove.mockRestore(); syncBuiltinESMExports(); }
    expect(fs.existsSync(database)).toBe(false);
    expect(fs.existsSync(previous)).toBe(true);
    const backupBytes = fs.readFileSync(previous);
    expect(fs.readFileSync(path.join(destination, 'index.html'), 'utf8')).toContain('Revised');
    const staged = fs.readdirSync(path.dirname(database)).filter(name => /^data\.sqlite\.backup-[a-f0-9]{16}$/.test(name));
    expect(staged).toHaveLength(1);
    const keyed = saveJournalFile(app.id);
    const transaction = JSON.parse(fs.readFileSync(keyed, 'utf8'));
    const journal = scenario === 'legacy journal' ? convertToLegacySaveJournal(app.id, cid) : keyed;
    const codeBackup = path.join(APPS_ROOT(), transaction.temporary + '.previous', 'index.html');
    const originalCode = fs.readFileSync(codeBackup);
    // Match the old failed-save cleanup and the old direct-open data owner,
    // which opened the target as SQLite before journal recovery ran.
    fs.unlinkSync(path.join(path.dirname(database), staged[0]));
    const legacyOpen = new LocalAppData(database, localRoot, grown);
    try { expect(await legacyOpen.call('data.query', { table: 'notes' })).toEqual({ records: [] }); }
    finally { await legacyOpen.close(); }
    if (scenario === 'different receipt') {
      const other = new LocalAppData(database, localRoot, grown, 200 * 1024 * 1024, true);
      try {
        const id = transaction.migrationId === 'a'.repeat(32) ? 'b'.repeat(32) : 'a'.repeat(32);
        await other.call('internal.sealMigration', { id });
      } finally { await other.close(); }
    }
    expect(fs.readFileSync(previous)).toEqual(backupBytes);
    const liveBytes = fs.readFileSync(database);

    vi.resetModules();
    const { activateUser } = await import('../../../src/main/features/users');
    activateUser(UID);
    const { openApp, runtime } = await import('../../../src/main/features/web_apps/host');
    const restarted = await mods();
    await expect(openApp(UID, 1, { appId: app.id })).rejects.toHaveProperty('code', 'E_BUSY');
    expect(restarted.savedApps.listSavedApps(UID).map(item => item.id)).toEqual([app.id]);
    expect(fs.existsSync(journal)).toBe(true);
    expect(fs.readFileSync(codeBackup)).toEqual(originalCode);
    expect(fs.readFileSync(database)).toEqual(liveBytes);
    expect(fs.readFileSync(previous)).toEqual(backupBytes);
    const originalRecords = new LocalAppData(previous, localRoot, notes);
    try { expect(await originalRecords.call('data.query', { table: 'notes' })).toEqual({ records: [{ body: 'Existing note' }] }); }
    finally { await originalRecords.close(); }
    if (scenario === 'legacy journal') {
      // An identical app ID in another account has its own recovery inventory.
      const otherUid = 'u-savedapps-002';
      activateUser(otherUid);
      const { savedAppDir } = await import('../../../src/main/paths');
      fs.cpSync(destination, savedAppDir(otherUid, app.id), { recursive: true });
      const other = await openApp(otherUid, 1, { appId: app.id });
      expect(other.url).toMatch(/^chat-app:\/\//);
      if ('token' in other) runtime.close(otherUid, 1, other.token);
      activateUser(UID);
      await expect(openApp(UID, 1, { appId: app.id })).rejects.toHaveProperty('code', 'E_BUSY');
      expect(fs.readFileSync(previous)).toEqual(backupBytes);
    }
  });

  it('indexes 1000 old edit folders asynchronously on first native open and does no history I/O on later opens', async () => {
    const { savedApps } = await mods();
    const app = await savedApps.saveFromArtifact(UID, CID, await makeArtifact('History timing fixture'));
    if (!app.ok) throw new Error(app.error);
    const root = path.join(tmpDir, UID, 'local', 'app-edits');
    const nodeFs = (await import('node:fs')).default;
    const fsp = await import('node:fs/promises');
    const { syncBuiltinESMExports } = await import('node:module');
    for (let i = 0; i < 1000; i++) {
      fs.mkdirSync(path.join(root, 'retained-edit-' + i), { recursive: true });
    }
    vi.resetModules();
    (await import('../../../src/main/features/users')).activateUser(UID);
    const { openApp, runtime } = await import('../../../src/main/features/web_apps/host');
    const inHistory = (file: unknown) => String(file) === root || String(file).startsWith(root + path.sep);
    const { lstatSync, readdirSync } = nodeFs;
    const { lstat } = fsp;
    let synchronous = 0, asynchronous = 0;
    const probes = [
      vi.spyOn(nodeFs, 'lstatSync').mockImplementation(((file: any, ...args: any[]) => {
        if (inHistory(file)) synchronous++;
        return (lstatSync as any)(file, ...args);
      }) as typeof lstatSync),
      vi.spyOn(nodeFs, 'readdirSync').mockImplementation(((file: any, ...args: any[]) => {
        if (inHistory(file)) synchronous++;
        return (readdirSync as any)(file, ...args);
      }) as typeof readdirSync),
      vi.spyOn(fsp, 'lstat').mockImplementation(((file: any, ...args: any[]) => {
        if (inHistory(file)) asynchronous++;
        return (lstat as any)(file, ...args);
      }) as typeof lstat),
    ];
    syncBuiltinESMExports();
    const open = async () => {
      const result = await openApp(UID, 1, { appId: app.id });
      expect(result.url).toMatch(/^chat-app:\/\//);
      if ('token' in result) runtime.close(UID, 1, result.token);
    };
    try {
      await Promise.all([open(), open()]);
      expect(synchronous).toBe(0);
      expect(asynchronous).toBe(1001);
      for (let i = 0; i < 5; i++) await open();
      expect(synchronous).toBe(0);
      expect(asynchronous).toBe(1001);
    } finally { for (const probe of probes) probe.mockRestore(); syncBuiltinESMExports(); }
  });

  it.each(['list', 'direct open', 'code rollback blocked'] as const)('keeps original records after an interrupted database save (%s)', async scenario => {
    const { chatArtifacts, savedApps } = await mods();
    const create = (cid: string, data: unknown, title: string) =>
      chatArtifacts.createArtifact(UID, cid, 'helper', { files: declaration(data, title) });
    const original = await create(CID, notes, 'Original');
    if (!original.ok) throw new Error(original.error);
    const kept = await savedApps.saveFromArtifact(UID, CID, original.artifactId);
    if (!kept.ok) throw new Error(kept.error);
    const unrelated = scenario === 'direct open'
      ? await savedApps.saveFromArtifact(UID, CID, await makeArtifact('Unrelated app')) : undefined;
    if (unrelated?.ok === false) throw new Error(unrelated.error);
    const key = crypto.createHash('sha256').update(JSON.stringify(['saved', kept.id])).digest('hex');
    const localRoot = path.join(tmpDir, UID, 'local');
    const file = path.join(localRoot, 'web_apps', key, 'data.sqlite');
    const previous = file + '.previous';
    const { LocalAppData } = await import('../../../src/main/features/web_apps/data');
    const writer = new LocalAppData(file, localRoot, notes);
    try { await writer.call('data.insert', { table: 'notes', values: { body: 'Keep this note' } }); }
    finally { await writer.close(); }
    const edit = await savedApps.openForEditing(UID, kept.id);
    if (!edit.ok) throw new Error(edit.error);
    const cid = (edit.conversation as { conversation_id: string }).conversation_id;
    let journal = saveJournalFile(kept.id);
    const revised = await create(cid, grown, 'Revised');
    if (!revised.ok) throw new Error(revised.error);

    const nodeFs = (await import('node:fs')).default;
    const { syncBuiltinESMExports } = await import('node:module');
    const { renameSync: rename, rmSync: remove } = nodeFs;
    // The file's final location is temporarily unavailable while the journal and
    // both source files remain readable. Only the final install and rollback fail.
    let refused = 0;
    const fault = vi.spyOn(nodeFs, 'renameSync').mockImplementation((from, to) => {
      const failedDetach = scenario === 'code rollback blocked' && String(from) === file && String(to) === previous;
      const failedInstall = String(to) === file && (String(from) === previous || String(from).startsWith(file + '.backup-'));
      if (failedDetach || failedInstall) {
        refused++;
        throw Object.assign(new Error('synthetic database destination unavailable'), { code: 'EIO' });
      }
      rename(from, to);
    });
    const codeRemoval = vi.spyOn(nodeFs, 'rmSync').mockImplementation((target, options) => {
      if (scenario === 'code rollback blocked' && String(target) === path.join(APPS_ROOT(), kept.id)) {
        refused++;
        throw Object.assign(new Error('synthetic code rollback unavailable'), { code: 'EIO' });
      }
      remove(target, options);
    });
    syncBuiltinESMExports();
    try {
      expect(await savedApps.saveFromArtifact(UID, cid, revised.artifactId, 'update')).toEqual({
        ok: false, error: 'app_save_failed',
      });
    } finally { fault.mockRestore(); codeRemoval.mockRestore(); syncBuiltinESMExports(); }
    expect(refused).toBe(2);
    expect(fs.existsSync(file)).toBe(scenario === 'code rollback blocked');
    expect(fs.existsSync(previous)).toBe(scenario !== 'code rollback blocked');
    const candidates = fs.readdirSync(path.dirname(file)).filter(name => /^data\.sqlite\.backup-[a-f0-9]{16}$/.test(name));
    expect(candidates).toHaveLength(1);
    // Earlier releases discarded the uninstalled candidate before restart.
    // Keep both legacy on-disk states, and exercise the new path on direct open.
    if (scenario !== 'direct open') {
      fs.unlinkSync(path.join(path.dirname(file), candidates[0]));
      journal = convertToLegacySaveJournal(kept.id, cid);
    }

    vi.resetModules();
    (await import('../../../src/main/features/users')).activateUser(UID);
    const restarted = await mods();
    const app = { appId: kept.id };
    const { openApp, runtime } = await import('../../../src/main/features/web_apps/host');
    if (scenario !== 'direct open') {
      expect(restarted.savedApps.listSavedApps(UID).map(app => app.id)).toEqual([kept.id]);
    } else {
      const retryFault = vi.spyOn(nodeFs, 'renameSync').mockImplementation((from, to) => {
        if (String(from) === previous && String(to) === file) {
          throw Object.assign(new Error('synthetic database destination still unavailable'), { code: 'EIO' });
        }
        rename(from, to);
      });
      syncBuiltinESMExports();
      try {
        await expect(openApp(UID, 1, app)).rejects.toHaveProperty('code', 'E_BUSY');
        expect(fs.existsSync(file)).toBe(false);
        expect(fs.existsSync(previous)).toBe(true);
        expect(fs.existsSync(journal)).toBe(true);
        expect(fs.existsSync(path.join(path.dirname(file), candidates[0]))).toBe(true);
        expect(await restarted.savedApps.appDataImpact(UID, cid, revised.artifactId))
          .toEqual({ ok: false, error: 'app_edit_conflict' });
        const exportFile = path.join(tmpDir, 'export.sqlite');
        expect(await restarted.savedApps.exportAppData(UID, cid, revised.artifactId, exportFile, kept.id))
          .toEqual({ ok: false, error: 'app_edit_data_export_failed' });
        expect(fs.existsSync(exportFile)).toBe(false);
        expect(await restarted.savedApps.saveFromArtifact(UID, cid, revised.artifactId, 'update'))
          .toEqual({ ok: false, error: 'app_edit_conflict' });
        expect(restarted.savedApps.renameSavedApp(UID, kept.id, 'Renamed')).toEqual({ ok: false, error: 'app_rename_failed' });
        expect(await restarted.savedApps.deleteSavedApp(UID, kept.id)).toEqual({ ok: false, error: 'app_delete_failed', recoveryPending: true });
        if (!unrelated?.ok) throw new Error('Unrelated app fixture unavailable');
        const otherOpen = await openApp(UID, 1, { appId: unrelated.id });
        expect(otherOpen.url).toMatch(/^chat-app:\/\//);
        if ('token' in otherOpen) runtime.close(UID, 1, otherOpen.token);
        expect(fs.existsSync(file)).toBe(false);
        expect(fs.existsSync(previous)).toBe(true);
      } finally { retryFault.mockRestore(); syncBuiltinESMExports(); }
    }
    const entry = restarted.savedApps.resolveSavedAppIndex(UID, kept.id);
    expect(entry.ok && fs.readFileSync(entry.absPath, 'utf8')).toContain('Original');
    expect.soft(fs.existsSync(file) || fs.existsSync(previous), 'Recovery must retain the original database before the app opens').toBe(true);
    const opened = await openApp(UID, 1, app);
    if (!('token' in opened)) throw new Error('Saved app has no SDK session');
    try {
      expect(await runtime.call(UID, 1, opened.token, 'query-after-reopen', 'data.query', { table: 'notes' }))
        .toEqual({ records: [{ body: 'Keep this note' }] });
    } finally { runtime.close(UID, 1, opened.token); await runtime.drainData(); }
    expect(fs.existsSync(journal)).toBe(false);
    expect(fs.existsSync(previous)).toBe(false);
    expect(fs.existsSync(path.join(path.dirname(file), candidates[0]))).toBe(false);
  });

  // Renames 1-4 are: original code -> backup, new code -> original, records ->
  // .previous, migrated candidate -> records. A crash leaves later steps undone.
  it.each([1, 2, 3, 4])('recovers a consistent code and records pair after the process stops at swap rename %i', async crashAt => {
    const { chatArtifacts, savedApps } = await mods();
    const original = await chatArtifacts.createArtifact(UID, CID, 'helper', { files: declaration(notes, 'Original') });
    if (!original.ok) throw new Error(original.error);
    const kept = await savedApps.saveFromArtifact(UID, CID, original.artifactId);
    if (!kept.ok) throw new Error(kept.error);
    const key = crypto.createHash('sha256').update(JSON.stringify(['saved', kept.id])).digest('hex');
    const userRoot = path.join(tmpDir, UID), dataDir = path.join(userRoot, 'local/web_apps', key), file = path.join(dataDir, 'data.sqlite');
    const { LocalAppData } = await import('../../../src/main/features/web_apps/data');
    const seed = new LocalAppData(file, path.join(userRoot, 'local'), notes);
    try { await seed.call('data.insert', { table: 'notes', values: { body: 'KEEP' } }); } finally { await seed.close(); }
    const edit = await savedApps.openForEditing(UID, kept.id);
    if (!edit.ok) throw new Error(edit.error);
    const cid = (edit.conversation as any).conversation_id;
    const journal = saveJournalFile(kept.id);
    const revised = await chatArtifacts.createArtifact(UID, cid, 'helper', { files: declaration(grown, 'Revised') });
    if (!revised.ok) throw new Error(revised.error);

    const nodeFs = (await import('node:fs')).default, { syncBuiltinESMExports } = await import('node:module');
    const fsp = await import('node:fs/promises');
    const real = { renameSync: nodeFs.renameSync, rmSync: nodeFs.rmSync, existsSync: nodeFs.existsSync };
    const { rm } = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    let renames = 0, stopped = false;
    const owned = (target: unknown) => String(target).startsWith(userRoot + path.sep);
    const halt = () => Object.assign(new Error('process stopped'), { code: 'EIO' });
    // After the crash point nothing else in this process may touch the user's files.
    const spies = [
      vi.spyOn(nodeFs, 'renameSync').mockImplementation((from: any, to: any) => {
        if (stopped && owned(from)) throw halt();
        real.renameSync(from, to);
        if (owned(from) && String(to) !== journal && real.existsSync(journal) && ++renames === crashAt) { stopped = true; throw halt(); }
      }),
      vi.spyOn(nodeFs, 'rmSync').mockImplementation((target: any, options?: any) => { if (stopped && owned(target)) throw halt(); return real.rmSync(target, options); }),
      vi.spyOn(nodeFs, 'existsSync').mockImplementation((target: any) => { if (stopped && owned(target)) throw halt(); return real.existsSync(target); }),
      vi.spyOn(fsp, 'rm').mockImplementation(async (target: any, options?: any) => { if (stopped && owned(target)) throw halt(); return rm(target, options); }),
    ];
    syncBuiltinESMExports();
    try { expect((await savedApps.saveFromArtifact(UID, cid, revised.artifactId, 'update')).ok).toBe(false); }
    finally { for (const spy of spies) spy.mockRestore(); syncBuiltinESMExports(); }
    expect(stopped).toBe(true);
    // The interruption left a pending journal and a mixed on-disk state.
    expect(fs.existsSync(journal)).toBe(true);
    const receipt = JSON.parse(fs.readFileSync(journal, 'utf8'));
    expect(receipt).toMatchObject({ version: 2, appId: kept.id, cid, migrationId: expect.stringMatching(/^[a-f0-9]{32}$/) });
    const stagedOrLive = crashAt === 4 ? file : path.join(dataDir, receipt.dataCandidate);
    const { readAppDataMigrationId } = await import('../../../src/main/features/web_apps/data');
    expect(readAppDataMigrationId(stagedOrLive, path.join(userRoot, 'local'))).toBe(receipt.migrationId);
    const entry = path.join(APPS_ROOT(), kept.id, 'index.html');
    expect(fs.existsSync(entry) ? fs.readFileSync(entry, 'utf8') : '').not.toContain('Original');

    // Restart: a fresh module graph runs journal recovery on the next listing.
    vi.resetModules(); (await import('../../../src/main/features/users')).activateUser(UID);
    const restarted = await mods();
    expect(restarted.savedApps.listSavedApps(UID).map(app => app.id)).toContain(kept.id);
    const committed = crashAt === 4;
    expect(fs.readFileSync(path.join(APPS_ROOT(), kept.id, 'index.html'), 'utf8')).toContain(committed ? 'Revised' : 'Original');
    const Database = (await import('better-sqlite3')).default, raw = new Database(file, { readonly: true });
    try { expect(JSON.parse(raw.prepare("SELECT value FROM _meta WHERE key='definition'").get().value)).toEqual(committed ? grown : notes); }
    finally { raw.close(); }
    const reader = new LocalAppData(file, path.join(userRoot, 'local'), committed ? grown : notes);
    try { expect(await reader.call('data.query', { table: 'notes' })).toEqual({ records: [committed ? { body: 'KEEP', tag: 'new' } : { body: 'KEEP' }] }); }
    finally { await reader.close(); }
    expect(fs.readdirSync(APPS_ROOT()).filter(name => name !== kept.id)).toEqual([]);
    expect(fs.readdirSync(dataDir).filter(name => name.includes('.previous') || name.includes('.backup-'))).toEqual([]);
    expect(fs.existsSync(journal)).toBe(false);
    if (!committed) {
      // The user's retry completes the interrupted update.
      expect((await restarted.savedApps.saveFromArtifact(UID, cid, revised.artifactId, 'update')).ok).toBe(true);
      expect(fs.readFileSync(path.join(APPS_ROOT(), kept.id, 'index.html'), 'utf8')).toContain('Revised');
    }
  });
});

describe('saved_apps › saveFromPath', () => {
  it('refuses the workspace bundle before copying unrelated files and recovers after moving the app into its own folder', async () => {
    const { savedApps } = await mods();
    const root=path.join(tmpDir,'workspace');fs.mkdirSync(root);
    fs.writeFileSync(path.join(root,'index.html'),'<h1>Tool</h1>');
    fs.writeFileSync(path.join(root,'style.css'),'body { color: blue; }');
    fs.writeFileSync(path.join(root,'customers.csv'),'private customer data');
    fs.mkdirSync(path.join(root,'assets'));fs.writeFileSync(path.join(root,'assets','app.js'),'window.tool=true;');
    const opts={fenceRoots:[root]};
    for(const target of [root,path.join(root,'index.html'),path.join(root,'assets','app.js')]){
      expect(await savedApps.inspectBundleFromPath(target,opts)).toMatchObject({ok:true,canSave:false,reason:'app_bundle_root'});
      expect(await savedApps.saveFromPath(UID,target,opts)).toEqual({ok:false,error:'app_bundle_root'});
    }
    const alias=path.join(root,'alias');fs.symlinkSync(root,alias,'dir');
    expect(await savedApps.saveFromPath(UID,path.join(alias,'index.html'),opts)).toEqual({ok:false,error:'app_bundle_root'});
    expect(savedApps.listSavedApps(UID)).toEqual([]);
    expect(fs.existsSync(APPS_ROOT())?fs.readdirSync(APPS_ROOT()):[]).toEqual([]);
    expect(fs.readFileSync(path.join(root,'customers.csv'),'utf8')).toBe('private customer data');
    const app=path.join(root,'tool');fs.mkdirSync(app);
    for(const name of ['index.html','style.css','assets'])fs.renameSync(path.join(root,name),path.join(app,name));
    const saved=await savedApps.saveFromPath(UID,path.join(app,'index.html'),opts);
    if(!saved.ok)throw new Error(saved.error);
    expect(saved.fileCount).toBe(3);
    expect(fs.readdirSync(path.join(APPS_ROOT(),saved.id)).sort()).toEqual(['__orkas-meta.json','assets','index.html','style.css']);
    expect(savedApps.resolveSavedAppIndex(UID,saved.id).ok).toBe(true);
  });

  it('keeps the HTML description across saving, renaming and listing without requiring it on legacy apps', async () => {
    const root = path.join(tmpDir, 'described-app');
    fs.mkdirSync(root);
    const entry = path.join(root, 'index.html');
    fs.writeFileSync(entry, '<head><meta content="Track orders &amp; stock" name="description"><title>Inventory</title></head>');
    const { savedApps } = await mods();
    const saved = await savedApps.saveFromPath(UID, entry, { fenceRoots: [path.dirname(root)] });
    if (!saved.ok) throw new Error(saved.error);
    expect(savedApps.listSavedApps(UID).find(app => app.id === saved.id)).toMatchObject({ description: 'Track orders & stock' });
    expect(savedApps.renameSavedApp(UID, saved.id, 'Orders').ok).toBe(true);
    expect(savedApps.listSavedApps(UID).find(app => app.id === saved.id)).toMatchObject({ title: 'Orders', description: 'Track orders & stock' });
    const legacy = await makeArtifact('Legacy app');
    const kept = await savedApps.saveFromArtifact(UID, CID, legacy);
    if (!kept.ok) throw new Error(kept.error);
    expect(savedApps.listSavedApps(UID).find(app => app.id === kept.id)?.description).toBe('');
  });

  it('uses real HTML metadata rather than commented or scripted look-alikes for artifact descriptions', async () => {
    const { savedApps, chatArtifacts } = await mods();
    const artifact = await chatArtifacts.createArtifact(UID, CID, 'helper', { files: [{ path: 'index.html', content:
      '<head><!-- <meta name="description" content="Wrong comment"> --><script>const sample = `<meta name="description" content="Wrong script">`;</script>'
      + '<META NAME=description CONTENT="Review &#x41; &lt;img src=x onerror=alert(1)&gt;"></head><h1>Review</h1>',
    }] });
    if (!artifact.ok) throw new Error(artifact.error);
    const saved = await savedApps.saveFromArtifact(UID, CID, artifact.artifactId);
    if (!saved.ok) throw new Error(saved.error);
    expect(savedApps.listSavedApps(UID).find(app => app.id === saved.id)?.description).toBe('Review A <img src=x onerror=alert(1)>');
  });

  it('saves the whole app bundle when given a nested resource file', async () => {
    const root = path.join(tmpDir, 'workspace', 'snake');
    fs.mkdirSync(path.join(root, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(root, 'index.html'), '<!doctype html><title>Snake</title><script src="assets/app.js"></script>');
    fs.writeFileSync(path.join(root, 'styles.css'), 'body{}');
    fs.writeFileSync(path.join(root, 'assets', 'app.js'), 'console.log(1)');
    fs.mkdirSync(path.join(root, 'node_modules', 'skip'), { recursive: true });
    fs.writeFileSync(path.join(root, 'node_modules', 'skip', 'big.js'), 'nope');

    const { savedApps } = await mods();
    const inspected = (await savedApps.inspectBundleFromPath(path.join(root, 'assets', 'app.js'), { fenceRoots: [path.join(tmpDir, 'workspace')] }));
    expect(inspected).toMatchObject({ ok: true, canSave: true, rootDir: root, entry: 'index.html', title: 'Snake' });
    const r = (await savedApps.saveFromPath(UID, path.join(root, 'assets', 'app.js'), { fenceRoots: [path.join(tmpDir, 'workspace')] }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const dir = path.join(APPS_ROOT(), r.id);
    expect(fs.existsSync(path.join(dir, 'index.html'))).toBe(true);
    expect(fs.existsSync(path.join(dir, 'styles.css'))).toBe(true);
    expect(fs.existsSync(path.join(dir, 'assets', 'app.js'))).toBe(true);
    expect(fs.existsSync(path.join(dir, 'node_modules', 'skip', 'big.js'))).toBe(false);
    const meta = JSON.parse(fs.readFileSync(path.join(dir, '__orkas-meta.json'), 'utf8'));
    expect(meta.title).toBe('Snake');
    expect(meta).not.toHaveProperty('sourcePath');
  });

  it('copies supported static resources and skips hidden, symlinked, excluded, and unsupported files', async () => {
    const root = path.join(tmpDir, 'workspace', 'assets-app');
    const outside = path.join(tmpDir, 'outside');
    fs.mkdirSync(path.join(root, 'assets'), { recursive: true });
    fs.mkdirSync(path.join(root, 'node_modules', 'pkg'), { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(root, 'index.html'), '<!doctype html><title>Assets</title>');
    fs.writeFileSync(path.join(root, 'styles.css'), 'body{}');
    fs.writeFileSync(path.join(root, 'site.webmanifest'), '{"name":"Assets"}');
    fs.writeFileSync(path.join(root, 'sound.mp3'), 'fake mp3');
    fs.writeFileSync(path.join(root, 'model.glb'), 'fake glb');
    fs.writeFileSync(path.join(root, 'assets', 'logo.png'), 'fake png');
    fs.writeFileSync(path.join(root, 'archive.zip'), 'skip zip');
    fs.writeFileSync(path.join(root, '.env'), 'skip hidden');
    fs.writeFileSync(path.join(root, 'node_modules', 'pkg', 'index.js'), 'skip package');
    fs.writeFileSync(path.join(outside, 'linked.txt'), 'skip symlink');
    fs.symlinkSync(path.join(outside, 'linked.txt'), path.join(root, 'linked.txt'));

    const { savedApps } = await mods();
    const r = (await savedApps.saveFromPath(UID, path.join(root, 'styles.css'), { fenceRoots: [path.join(tmpDir, 'workspace')] }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const dir = path.join(APPS_ROOT(), r.id);
    expect(fs.existsSync(path.join(dir, 'index.html'))).toBe(true);
    expect(fs.existsSync(path.join(dir, 'styles.css'))).toBe(true);
    expect(fs.existsSync(path.join(dir, 'site.webmanifest'))).toBe(true);
    expect(fs.existsSync(path.join(dir, 'sound.mp3'))).toBe(true);
    expect(fs.existsSync(path.join(dir, 'model.glb'))).toBe(true);
    expect(fs.existsSync(path.join(dir, 'assets', 'logo.png'))).toBe(true);
    expect(fs.existsSync(path.join(dir, 'archive.zip'))).toBe(false);
    expect(fs.existsSync(path.join(dir, '.env'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'node_modules', 'pkg', 'index.js'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'linked.txt'))).toBe(false);
  });

  it('keeps images as bundle resources but never treats an image as a save trigger', async () => {
    const root = path.join(tmpDir, 'workspace', 'image-assets');
    fs.mkdirSync(path.join(root, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(root, 'index.html'), '<!doctype html><title>Image assets</title>');
    fs.writeFileSync(path.join(root, 'styles.css'), 'body{}');
    const imageNames = [
      'logo.svg', 'frame.png', 'photo.jpg', 'photo.jpeg', 'cover.webp',
      'animation.gif', 'poster.avif', 'bitmap.bmp', 'favicon.ico',
    ];
    for (const name of imageNames) fs.writeFileSync(path.join(root, 'assets', name), 'fake image');

    const { savedApps } = await mods();
    for (const name of imageNames) {
      expect((await savedApps.inspectBundleFromPath(path.join(root, 'assets', name), { fenceRoots: [path.join(tmpDir, 'workspace')] })))
        .toMatchObject({ ok: true, canSave: false });
    }
    expect((await savedApps.saveFromPath(UID, path.join(root, 'assets', 'frame.png'), { fenceRoots: [path.join(tmpDir, 'workspace')] })).ok)
      .toBe(false);

    const saved = (await savedApps.saveFromPath(UID, path.join(root, 'styles.css'), { fenceRoots: [path.join(tmpDir, 'workspace')] }));
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;
    for (const name of imageNames) {
      expect(fs.existsSync(path.join(APPS_ROOT(), saved.id, 'assets', name))).toBe(true);
    }
  });

  it('keeps non-source assets in the bundle without treating them as save triggers', async () => {
    const root = path.join(tmpDir, 'workspace', 'resource-assets');
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, 'index.html'), '<!doctype html><title>Resource assets</title>');
    fs.writeFileSync(path.join(root, 'styles.css'), 'body{}');
    const resourceNames = [
      'data.json', 'site.webmanifest', 'font.woff', 'font.woff2', 'font.ttf',
      'module.wasm', 'sound.mp3', 'sound.wav', 'sound.ogg', 'clip.mp4', 'clip.webm',
      'model.glb', 'model.gltf', 'notes.txt', 'readme.md', 'table.csv', 'feed.xml',
    ];
    for (const name of resourceNames) fs.writeFileSync(path.join(root, name), `fake ${name}`);

    const { savedApps } = await mods();
    for (const name of resourceNames) {
      expect((await savedApps.inspectBundleFromPath(path.join(root, name), { fenceRoots: [path.join(tmpDir, 'workspace')] })))
        .toMatchObject({ ok: true, canSave: false });
    }

    const saved = (await savedApps.saveFromPath(UID, path.join(root, 'styles.css'), { fenceRoots: [path.join(tmpDir, 'workspace')] }));
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;
    for (const name of resourceNames) {
      expect(fs.existsSync(path.join(APPS_ROOT(), saved.id, name))).toBe(true);
    }
  });

  it('supports non-index HTML entries', async () => {
    const root = path.join(tmpDir, 'workspace', 'arcade');
    fs.mkdirSync(path.join(root, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(root, 'game.html'), '<!doctype html><title>Arcade Game</title><link rel="stylesheet" href="styles.css">');
    fs.writeFileSync(path.join(root, 'styles.css'), 'body{}');
    fs.writeFileSync(path.join(root, 'assets', 'game.js'), 'console.log(1)');
    fs.writeFileSync(path.join(root, 'assets', 'logo.png'), 'fake png');

    const { savedApps } = await mods();
    const inspectedFromResource = (await savedApps.inspectBundleFromPath(path.join(root, 'assets', 'game.js'), { fenceRoots: [path.join(tmpDir, 'workspace')] }));
    expect(inspectedFromResource).toMatchObject({ ok: true, canSave: true, rootDir: root, entry: 'game.html', title: 'Arcade Game' });
    const inspectedFromDir = (await savedApps.inspectBundleFromPath(root, { fenceRoots: [path.join(tmpDir, 'workspace')] }));
    expect(inspectedFromDir).toMatchObject({ ok: true, canSave: true, rootDir: root, entry: 'game.html' });

    const r = (await savedApps.saveFromPath(UID, path.join(root, 'styles.css'), { fenceRoots: [path.join(tmpDir, 'workspace')] }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const dir = path.join(APPS_ROOT(), r.id);
    expect(fs.existsSync(path.join(dir, 'game.html'))).toBe(true);
    expect(fs.existsSync(path.join(dir, 'index.html'))).toBe(false);
    const meta = JSON.parse(fs.readFileSync(path.join(dir, '__orkas-meta.json'), 'utf8'));
    expect(meta.entry).toBe('game.html');
    const resolved = savedApps.resolveSavedAppIndex(UID, r.id);
    expect(resolved.ok).toBe(true);
    if (resolved.ok) expect(resolved.absPath).toBe(path.join(dir, 'game.html'));
    const edit = await savedApps.openForEditing(UID, r.id);
    expect(edit.ok).toBe(true);
    if (!edit.ok) return;
    const conv = edit.conversation as { conversation_id: string };
    const bundlePath = path.join(attachDir(conv.conversation_id), edit.sourceFileName);
    const bundle = fs.readFileSync(bundlePath, 'utf8');
    expect(bundle).toContain('current entry HTML is `game.html`');
    expect(bundle).toContain('========== FILE: game.html ==========');
    expect(bundle).toContain('========== FILE: assets/game.js ==========');
    expect(bundle).toContain('[binary asset: assets/logo.png');
  });

  it('prefers index.html for a directory but uses the clicked HTML file as the entry', async () => {
    const root = path.join(tmpDir, 'workspace', 'multi-html');
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, 'index.html'), '<!doctype html><title>Main</title>');
    fs.writeFileSync(path.join(root, 'game.html'), '<!doctype html><title>Game</title>');

    const { savedApps } = await mods();
    expect((await savedApps.inspectBundleFromPath(root, { fenceRoots: [path.join(tmpDir, 'workspace')] })))
      .toMatchObject({ ok: true, canSave: true, entry: 'index.html', title: 'Main' });
    const inspectedGame = (await savedApps.inspectBundleFromPath(path.join(root, 'game.html'), { fenceRoots: [path.join(tmpDir, 'workspace')] }));
    expect(inspectedGame).toMatchObject({ ok: true, canSave: true, entry: 'game.html', title: 'Game' });
    const saved = (await savedApps.saveFromPath(UID, path.join(root, 'game.html'), { fenceRoots: [path.join(tmpDir, 'workspace')] }));
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;
    const resolved = savedApps.resolveSavedAppIndex(UID, saved.id);
    expect(resolved.ok).toBe(true);
    if (resolved.ok) expect(resolved.absPath).toBe(path.join(APPS_ROOT(), saved.id, 'game.html'));
  });

  it('refuses unsupported files and folders without an HTML entry', async () => {
    const root = path.join(tmpDir, 'workspace', 'docs');
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, 'report.pdf'), 'fake');
    fs.writeFileSync(path.join(root, 'notes.md'), '# notes');

    const { savedApps } = await mods();
    expect((await savedApps.inspectBundleFromPath(path.join(root, 'report.pdf'), { fenceRoots: [path.join(tmpDir, 'workspace')] })))
      .toMatchObject({ ok: true, canSave: false });
    expect((await savedApps.inspectBundleFromPath(root, { fenceRoots: [path.join(tmpDir, 'workspace')] })))
      .toMatchObject({ ok: true, canSave: false });
    expect((await savedApps.saveFromPath(UID, path.join(root, 'report.pdf'), { fenceRoots: [path.join(tmpDir, 'workspace')] })).ok)
      .toBe(false);
  });

  it('does not cross the allowed fence while looking for an HTML entry', async () => {
    const workspace = path.join(tmpDir, 'workspace');
    const app = path.join(workspace, 'app');
    fs.mkdirSync(path.join(app, 'src'), { recursive: true });
    fs.writeFileSync(path.join(workspace, 'index.html'), '<!doctype html><title>Outside</title>');
    fs.writeFileSync(path.join(app, 'src', 'app.js'), 'console.log(1)');

    const { savedApps } = await mods();
    expect((await savedApps.inspectBundleFromPath(path.join(app, 'src', 'app.js'), { fenceRoots: [app] })))
      .toMatchObject({ ok: true, canSave: false });
  });

  it('saves and opens a large app beyond former file, byte and inventory quotas', async () => {
    const root = path.join(tmpDir, 'workspace', 'large-app');
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, 'index.html'), '<!doctype html><title>Large app</title>');
    fs.writeFileSync(path.join(root, 'orkas-app.json'), '{"sdkVersion":1,"capabilities":["storage"]}');
    for (let i = 0; i < 2050; i++) fs.writeFileSync(path.join(root, `f${i}.css`), `/* ${i} */`);
    const large = path.join(root, 'large.wasm');
    fs.writeFileSync(large, ''); fs.truncateSync(large, 31 * 1024 * 1024);
    const nested = Array(34).fill('d').join('/') + '/deep.js';
    fs.mkdirSync(path.dirname(path.join(root, nested)), { recursive: true });
    fs.writeFileSync(path.join(root, nested), 'window.deep = 42');
    const { savedApps } = await mods();
    let ticks = 0;
    const timer = setInterval(() => { ticks++; }, 0);
    const r = await savedApps.saveFromPath(UID, root, { fenceRoots: [path.dirname(root)] });
    clearInterval(timer);
    expect(r.ok).toBe(true);
    if (!r.ok) throw new Error(r.error);
    expect(ticks).toBeGreaterThan(0);
    expect(r.fileCount).toBe(2054);
    expect(fs.statSync(path.join(APPS_ROOT(), r.id, 'large.wasm')).size).toBe(31 * 1024 * 1024);
    expect(fs.readFileSync(path.join(APPS_ROOT(), r.id, 'f2049.css'), 'utf8')).toBe('/* 2049 */');
    const { openApp, runtime } = await import('../../../src/main/features/web_apps/host');
    const app = await openApp(UID, 17, { appId: r.id });
    expect(app).toHaveProperty('token');
    if (!('token' in app)) throw new Error('SDK app was not opened');
    expect(await runtime.call(UID, 17, app.token, 'q1', 'host.getContext', {})).toMatchObject({ sdkVersion: 1 });
    const resource = await runtime.resource(new URL(app.url).host, nested, null);
    expect(resource?.resolved).toHaveProperty('absPath');
    expect(fs.readFileSync(resource!.resolved!.absPath, 'utf8')).toBe('window.deep = 42');
    runtime.closeOwner(17);
    expect(fs.readdirSync(APPS_ROOT())).toEqual([r.id]);
  });
});

describe('saved_apps › resolveSavedAppIndex', () => {
  it('resolves a real app and rejects bad / missing ids', async () => {
    const aid = await makeArtifact('Game');
    const { savedApps } = await mods();
    const saved = (await savedApps.saveFromArtifact(UID, CID, aid));
    if (!saved.ok) throw new Error('save failed');

    const ok = savedApps.resolveSavedAppIndex(UID, saved.id);
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(fs.readFileSync(ok.absPath, 'utf8')).toContain('<h1>Game</h1>');

    const bad = savedApps.resolveSavedAppIndex(UID, '../etc');
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.code).toBe('bad_input');

    const missing = savedApps.resolveSavedAppIndex(UID, 'Zm9vYmFyAA');
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.code).toBe('not_found');
  });

  it('falls back to index.html for legacy or corrupt meta', async () => {
    const aid = await makeArtifact('Legacy');
    const { savedApps } = await mods();
    const saved = (await savedApps.saveFromArtifact(UID, CID, aid));
    if (!saved.ok) throw new Error('save failed');
    const dir = path.join(APPS_ROOT(), saved.id);
    fs.writeFileSync(path.join(dir, '__orkas-meta.json'), '{ not json');

    const resolved = savedApps.resolveSavedAppIndex(UID, saved.id);
    expect(resolved.ok).toBe(true);
    if (resolved.ok) expect(resolved.absPath).toBe(path.join(dir, 'index.html'));
    const edit = await savedApps.openForEditing(UID, saved.id);
    expect(edit.ok).toBe(false);
    fs.unlinkSync(path.join(dir, '__orkas-meta.json'));
    expect(await savedApps.openForEditing(UID, saved.id)).toMatchObject({ ok: true });
  });
});

describe('saved_apps › resolveSavedAppFilePath', () => {
  it('resolves the configured entry and sibling assets for chat-app://saved', async () => {
    const { savedApps } = await mods();
    const root = path.join(tmpDir, 'workspace', 'calculator');
    fs.mkdirSync(path.join(root, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(root, 'calculator.html'), '<!doctype html><title>Calc</title><script src="assets/app.js"></script>');
    fs.writeFileSync(path.join(root, 'assets', 'app.js'), 'console.log("calc")');
    const saved = (await savedApps.saveFromPath(UID, path.join(root, 'calculator.html'), { fenceRoots: [path.join(tmpDir, 'workspace')] }));
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;

    const entry = savedApps.resolveSavedAppFilePath(UID, saved.id, '');
    expect(entry.ok).toBe(true);
    if (entry.ok) {
      expect(entry.absPath).toBe(path.join(APPS_ROOT(), saved.id, 'calculator.html'));
      expect(entry.entry).toBe('calculator.html');
      expect(entry.mime).toMatch(/text\/html/);
    }

    const js = savedApps.resolveSavedAppFilePath(UID, saved.id, 'assets/app.js');
    expect(js.ok).toBe(true);
    if (js.ok) {
      expect(js.absPath).toBe(path.join(APPS_ROOT(), saved.id, 'assets', 'app.js'));
      expect(js.mime).toMatch(/javascript/);
    }
  });

  it('rejects traversal, metadata, and unsupported extensions', async () => {
    const aid = await makeArtifact('Guard');
    const { savedApps } = await mods();
    const saved = (await savedApps.saveFromArtifact(UID, CID, aid));
    if (!saved.ok) throw new Error('save failed');
    fs.writeFileSync(path.join(APPS_ROOT(), saved.id, 'shell.exe'), 'nope');

    const traversal = savedApps.resolveSavedAppFilePath(UID, saved.id, '../index.html');
    expect(traversal.ok).toBe(false);
    if (!traversal.ok) expect(traversal.code).toBe('bad_input');

    const meta = savedApps.resolveSavedAppFilePath(UID, saved.id, '__orkas-meta.json');
    expect(meta.ok).toBe(false);
    if (!meta.ok) expect(meta.code).toBe('not_found');

    const exe = savedApps.resolveSavedAppFilePath(UID, saved.id, 'shell.exe');
    expect(exe.ok).toBe(false);
    if (!exe.ok) expect(exe.code).toBe('forbidden');
  });

  it('rejects an app resource symlink that escapes the saved bundle', async () => {
    const aid = await makeArtifact('Symlink guard', [{ path: 'assets/app.js', content: 'safe' }]);
    const { savedApps } = await mods();
    const saved = (await savedApps.saveFromArtifact(UID, CID, aid));
    if (!saved.ok) throw new Error('save failed');
    const outside = path.join(tmpDir, 'outside.js');
    const linked = path.join(APPS_ROOT(), saved.id, 'assets', 'app.js');
    fs.writeFileSync(outside, 'secret');
    fs.rmSync(linked);
    fs.symlinkSync(outside, linked);

    const resolved = savedApps.resolveSavedAppFilePath(UID, saved.id, 'assets/app.js');
    expect(resolved.ok).toBe(false);
    if (!resolved.ok) expect(resolved.code).toBe('forbidden');
  });
});

describe('saved_apps › rename / delete', () => {
  it('renameSavedApp rewrites the meta title; empty title is refused', async () => {
    const aid = await makeArtifact('Old');
    const { savedApps } = await mods();
    const saved = (await savedApps.saveFromArtifact(UID, CID, aid));
    if (!saved.ok) throw new Error('save failed');

    expect(savedApps.renameSavedApp(UID, saved.id, '   ').ok).toBe(false);
    const r = savedApps.renameSavedApp(UID, saved.id, 'New name');
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.title).toBe('New name');
    const meta = JSON.parse(fs.readFileSync(path.join(APPS_ROOT(), saved.id, '__orkas-meta.json'), 'utf8'));
    expect(meta.title).toBe('New name');
  });

  it('deleting an open saved app closes its database and removes private data without deleting another app',async()=>{
    const {savedApps}=await mods();const artifact=await makeArtifact('Delete data');const saved=await savedApps.saveFromArtifact(UID,CID,artifact);if(!saved.ok)throw new Error(saved.error);
    const key=crypto.createHash('sha256').update(JSON.stringify(['saved',saved.id])).digest('hex'),definition:any={version:1,tables:[{id:'notes',name:'notes',fields:[{id:'body',name:'body',type:'string'}],access:{read:['body'],insert:['body']}}]};
    const {WebAppRuntime}=await import('../../../src/main/features/web_apps/runtime');const runtime=new WebAppRuntime({activeUser:()=>UID,language:()=> 'en',modelAvailable:()=>false} as any);
    const app=runtime.open(UID,123,{key,title:'Delete data',entry:'index.html',appType:'web',manifest:{sdkVersion:1,capabilities:['data'],data:definition},resolve:()=>null});
    await runtime.call(UID,123,app.token,'insert','data.insert',{table:'notes',values:{body:'private'}});
    const local=path.join(tmpDir,UID,'local/web_apps',key),cloud=path.join(tmpDir,UID,'cloud/web_apps',key);fs.mkdirSync(cloud,{recursive:true});fs.writeFileSync(path.join(cloud,'private.txt'),'private');
    const other=path.join(tmpDir,UID,'local/web_apps','d'.repeat(64));fs.mkdirSync(other,{recursive:true});fs.writeFileSync(path.join(other,'keep'),'keep');
    let entered!:()=>void,release!:()=>void;const draining=new Promise<void>(resolve=>entered=resolve),resume=new Promise<void>(resolve=>release=resolve);
    const realDrain=runtime.drainData.bind(runtime);vi.spyOn(runtime,'drainData').mockImplementationOnce(async()=>{entered();await resume;await realDrain();});
    const deleting=savedApps.deleteSavedApp(UID,saved.id);let result;
    try{await draining;expect(()=>runtime.open(UID,124,{key,title:'Concurrent opening',entry:'index.html',appType:'web',manifest:{sdkVersion:1,capabilities:['data'],data:definition},resolve:()=>null})).toThrowError('E_BUSY');
      const unrelated=runtime.open(UID,125,{key:'d'.repeat(64),title:'Other app',entry:'index.html',appType:'local',manifest:{sdkVersion:1,capabilities:[]},resolve:()=>null});expect(unrelated.token).toBeTruthy();runtime.close(UID,125,unrelated.token);
    }finally{release();result=await deleting;}
    expect(result.ok).toBe(true);await runtime.drainData();expect(fs.existsSync(local)).toBe(false);expect(fs.existsSync(cloud)).toBe(false);expect(fs.readFileSync(path.join(other,'keep'),'utf8')).toBe('keep');
    await expect(runtime.call(UID,123,app.token,'query','data.query',{table:'notes'})).rejects.toBeInstanceOf(Error);
  });
  it('deleteSavedApp removes the directory', async () => {
    const aid = await makeArtifact('Doomed');
    const { savedApps } = await mods();
    const saved = (await savedApps.saveFromArtifact(UID, CID, aid));
    if (!saved.ok) throw new Error('save failed');
    const dir = path.join(APPS_ROOT(), saved.id);
    expect(fs.existsSync(dir)).toBe(true);
    expect((await savedApps.deleteSavedApp(UID, saved.id)).ok).toBe(true);
    expect(fs.existsSync(dir)).toBe(false);
    // Idempotent — deleting again is still ok.
    expect((await savedApps.deleteSavedApp(UID, saved.id)).ok).toBe(true);
    // Bad id is refused.
    expect((await savedApps.deleteSavedApp(UID, '../boom')).ok).toBe(false);
  });

  it('does not rename metadata through a symlinked saved-app directory', async () => {
    const outside = path.join(tmpDir, 'outside-rename-app');
    fs.mkdirSync(outside, { recursive: true });
    const outsideMeta = path.join(outside, '__orkas-meta.json');
    fs.writeFileSync(outsideMeta, JSON.stringify({
      title: 'Outside original',
      sourceCid: '',
      sourceArtifactId: '',
      savedAt: new Date().toISOString(),
    }));
    fs.writeFileSync(path.join(outside, 'index.html'), '<!doctype html>');
    const linkedId = 'SymlinkRename01';
    fs.symlinkSync(
      outside,
      path.join(APPS_ROOT(), linkedId),
      process.platform === 'win32' ? 'junction' : 'dir',
    );

    const { savedApps } = await mods();
    expect(savedApps.renameSavedApp(UID, linkedId, 'Changed outside').ok).toBe(false);
    expect(JSON.parse(fs.readFileSync(outsideMeta, 'utf8')).title).toBe('Outside original');
  });
});

describe('saved_apps › listSavedApps', () => {
  it.each(['unreadable','missing','malformed'] as const)('refuses unknown historical provenance when saved metadata is %s',async failure=>{
    const {savedApps,chatArtifacts}=await mods(),artifactId=await makeArtifact('Legacy planner');
    const saved=await savedApps.saveFromArtifact(UID,CID,artifactId);if(!saved.ok)throw new Error(saved.error);
    const artifact=chatArtifacts.resolveArtifactDir(UID,CID,artifactId);if(!artifact.ok)throw new Error(artifact.error);
    const sourceMeta=path.join(artifact.dirPath,'__orkas-meta.json'),meta=JSON.parse(fs.readFileSync(sourceMeta,'utf8'));
    delete meta.savedAppId;fs.writeFileSync(sourceMeta,JSON.stringify(meta));
    const savedMeta=path.join(APPS_ROOT(),saved.id,'__orkas-meta.json'),before=fs.readFileSync(savedMeta);
    expect(await savedApps.getSaveTarget(UID,CID,{artifactId})).toMatchObject({appId:saved.id});
    const nodeFs=(await import('node:fs')).default,{syncBuiltinESMExports}=await import('node:module'),read=nodeFs.readFileSync;
    const fault=vi.spyOn(nodeFs,'readFileSync').mockImplementation(((file:any,...args:any[])=>{
      if(String(file)===savedMeta){
        if(failure==='malformed')return 'PRIVATE malformed metadata';
        throw Object.assign(new Error('PRIVATE metadata read unavailable'),{code:failure==='missing'?'ENOENT':'EIO'});
      }
      return (read as any)(file,...args);
    }) as any);syncBuiltinESMExports();
    try {
      await expect.soft(savedApps.getSaveTarget(UID,CID,{artifactId})).rejects.toThrow('app_save_binding_unavailable');
      expect.soft(await savedApps.saveFromArtifact(UID,CID,artifactId,'auto')).toMatchObject({ok:false,error:'app_edit_target_missing'});
    }finally{fault.mockRestore();syncBuiltinESMExports();}
    expect.soft(fs.readdirSync(APPS_ROOT())).toEqual([saved.id]);
    expect(fs.readFileSync(savedMeta)).toEqual(before);
    expect.soft(await savedApps.getSaveTarget(UID,CID,{artifactId})).toMatchObject({appId:saved.id});
  });

  it('rejects an unreadable app entry instead of returning an incomplete successful list', async () => {
    const {savedApps}=await mods();
    const saved=await savedApps.saveFromArtifact(UID,CID,await makeArtifact('Kept planner'));
    if(!saved.ok)throw new Error(saved.error);
    const before=savedApps.listSavedApps(UID),dir=path.join(APPS_ROOT(),saved.id);
    const nodeFs=(await import('node:fs')).default,{syncBuiltinESMExports}=await import('node:module');
    const lstat=nodeFs.lstatSync;
    const fault=vi.spyOn(nodeFs,'lstatSync').mockImplementation(((target:any,...args:any[])=>{
      if(String(target)===dir)throw Object.assign(new Error('PRIVATE entry unavailable'),{code:'EACCES'});
      return (lstat as any)(target,...args);
    }) as any);
    syncBuiltinESMExports();
    try {expect(()=>savedApps.listSavedApps(UID)).toThrow('app_list_failed');}
    finally {fault.mockRestore();syncBuiltinESMExports();}
    expect(savedApps.listSavedApps(UID)).toEqual(before);
    expect(fs.readFileSync(path.join(dir,'index.html'),'utf8')).toContain('Kept planner');
  });

  it.each(['EACCES', 'EIO', 'ENOTDIR'])('rejects an unavailable %s inventory without erasing apps or historical save destinations', async code => {
    const { savedApps, chatArtifacts } = await mods();
    const artifactId = await makeArtifact('Retained planner');
    const saved = await savedApps.saveFromArtifact(UID, CID, artifactId);
    if (!saved.ok) throw new Error(saved.error);
    // Legacy provenance has no explicit binding, so enumeration is necessary.
    const artifactDir = chatArtifacts.resolveArtifactDir(UID, CID, artifactId);
    if (!artifactDir.ok) throw new Error(artifactDir.error);
    const artifactMeta = path.join(artifactDir.dirPath, '__orkas-meta.json');
    const meta = JSON.parse(fs.readFileSync(artifactMeta, 'utf8')); delete meta.savedAppId;
    fs.writeFileSync(artifactMeta, JSON.stringify(meta));
    const before = savedApps.listSavedApps(UID);
    expect(await savedApps.getSaveTarget(UID, CID, {artifactId})).toMatchObject({appId:saved.id});
    const entry = path.join(APPS_ROOT(), saved.id, 'index.html');
    const bytes = fs.readFileSync(entry);
    const nodeFs = (await import('node:fs')).default;
    const {syncBuiltinESMExports} = await import('node:module');
    const readdir = nodeFs.readdirSync;
    const fault = vi.spyOn(nodeFs, 'readdirSync').mockImplementation(((target:any, ...args:any[]) => {
      if (String(target) === APPS_ROOT()) throw Object.assign(new Error('PRIVATE inventory path'), {code});
      return (readdir as any)(target, ...args);
    }) as any);
    syncBuiltinESMExports();
    try {
      expect.soft(() => savedApps.listSavedApps(UID)).toThrow('app_list_failed');
      await expect.soft(savedApps.listResolvedSavedApps(UID)).rejects.toThrow('app_list_failed');
      await expect.soft(savedApps.getSaveTarget(UID, CID, {artifactId})).rejects.toThrow('app_list_failed');
      expect(fs.readFileSync(entry)).toEqual(bytes);
    } finally {fault.mockRestore();syncBuiltinESMExports();}
    expect(savedApps.listSavedApps(UID)).toEqual(before);
    expect(await savedApps.getSaveTarget(UID, CID, {artifactId})).toMatchObject({appId:saved.id});
  });

  it('retains the recorded title for an active edit when the current metadata becomes malformed', async () => {
    const { savedApps } = await mods();
    const saved = await savedApps.saveFromArtifact(UID, CID, await makeArtifact('Active planner'));
    if (!saved.ok) throw new Error(saved.error);
    const edit = await savedApps.openForEditing(UID, saved.id);
    if (!edit.ok) throw new Error(edit.error);

    const source = { rootDir: path.join(tmpDir, 'workspace', 'planner') };
    fs.mkdirSync(source.rootDir, { recursive: true });
    const editCid = edit.conversation.conversation_id;
    const metadata = path.join(APPS_ROOT(), saved.id, '__orkas-meta.json');
    const before = await savedApps.getSaveTargetForDisplay(UID, editCid, source);
    expect(before).toMatchObject({ appId: saved.id, title: 'Active planner' });

    fs.writeFileSync(metadata, '{ malformed JSON');
    await expect(savedApps.getSaveTargetForDisplay(UID, editCid, source)).resolves.toEqual(before);
    await expect(savedApps.getSaveTarget(UID, editCid, source)).rejects.toBeInstanceOf(SyntaxError);
    expect(fs.readFileSync(metadata, 'utf8')).toBe('{ malformed JSON');
  });

  it('keeps private malformed metadata excerpts out of diagnostics and retains the recoverable app', async () => {
    const logging = await import('../../../src/main/logger');
    const createLogger = logging.createLogger;
    const warnings: unknown[][] = [];
    const loggerSpy = vi.spyOn(logging, 'createLogger').mockImplementation(module => {
      const logger = createLogger(module);
      if (module !== 'saved_apps') return logger;
      return { ...logger, warn: (message: string, ...args: unknown[]) => {
        warnings.push([message, ...args]);
        logger.warn(message, ...args);
      } };
    });
    try {
      const { savedApps, chatArtifacts } = await mods();
      const artifact = await chatArtifacts.createArtifact(UID, CID, 'helper', { appType: 'web',
        files: [{ path: 'index.html', content: '<h1>Recoverable web app</h1>' }] });
      if (!artifact.ok) throw new Error(artifact.error);
      const saved = await savedApps.saveFromArtifact(UID, CID, artifact.artifactId);
      if (!saved.ok) throw new Error(saved.error);
      expect(savedApps.listSavedApps(UID)[0].appType).toBe('web');
      fs.writeFileSync(path.join(APPS_ROOT(), saved.id, '__orkas-meta.json'), 'PRIVATE123 customer metadata');
      const recovered = savedApps.listSavedApps(UID);
      expect(recovered).toEqual([expect.objectContaining({ id: saved.id, title: 'Interactive app' })]);
      expect(warnings).toHaveLength(1);
      expect(warnings[0][0]).toBe('listSavedApps bad meta skipped');
      expect(JSON.stringify(warnings)).not.toContain('PRIVATE');
      expect((warnings[0][1] as any).error).toMatchObject({ name: 'SyntaxError', message_hash: expect.any(String) });
      expect(fs.readFileSync(path.join(APPS_ROOT(), saved.id, '__orkas-meta.json'), 'utf8')).toBe('PRIVATE123 customer metadata');
    } finally { loggerSpy.mockRestore(); }
  });

  it('lists newest saves first, uses a stable tie-break, and puts missing times last', async () => {
    const { savedApps } = await mods();
    const saves = await Promise.all(['Older alpha', 'Newest Zebra', 'Tie gamma', 'Tie beta', 'Corrupt'].map(async (title) => {
      const artifactId = await makeArtifact(title);
      return (await savedApps.saveFromArtifact(UID, CID, artifactId));
    }));
    if (saves.some((saved) => !saved.ok)) throw new Error('save failed');
    const [older, newest, tieGamma, tieBeta, corrupt] = saves as Array<{ ok: true; id: string; title: string }>;
    const setSavedAt = (appId: string, savedAt: string) => {
      const metaPath = path.join(APPS_ROOT(), appId, '__orkas-meta.json');
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      fs.writeFileSync(metaPath, JSON.stringify({ ...meta, savedAt }));
    };
    setSavedAt(older.id, '2026-06-02T10:00:00.000Z');
    setSavedAt(newest.id, '2026-07-27T10:00:00.000Z');
    setSavedAt(tieGamma.id, '2026-06-01T10:00:00.000Z');
    setSavedAt(tieBeta.id, '2026-06-01T10:00:00.000Z');
    // A damaged legacy record has no trustworthy save time, but remains recoverable.
    fs.writeFileSync(path.join(APPS_ROOT(), corrupt.id, '__orkas-meta.json'), '{ not json');
    // A non-conforming directory name must be ignored.
    fs.mkdirSync(path.join(APPS_ROOT(), 'has space'), { recursive: true });

    const list = savedApps.listSavedApps(UID);
    expect(list.map((x) => x.id)).toEqual([
      newest.id,
      older.id,
      tieBeta.id,
      tieGamma.id,
      corrupt.id,
    ]);
    expect(list.at(-1)).toMatchObject({ id: corrupt.id, title: 'Interactive app', savedAt: '' });
  });

  it('returns [] when the pool dir does not exist', async () => {
    const { savedApps } = await mods();
    // No save has happened, but activateUser mkdir's the skeleton including
    // saved_apps/ — remove it to exercise the missing-dir branch.
    fs.rmSync(APPS_ROOT(), { recursive: true, force: true });
    expect(savedApps.listSavedApps(UID)).toEqual([]);
  });

  it('does not list a symlinked app directory outside the saved-app pool', async () => {
    const outside = path.join(tmpDir, 'outside-app');
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, 'index.html'), '<!doctype html><title>Outside secret</title>');
    fs.writeFileSync(path.join(outside, '__orkas-meta.json'), JSON.stringify({
      title: 'Outside secret',
      sourceCid: '',
      sourceArtifactId: '',
      savedAt: new Date().toISOString(),
    }));
    const linkedId = 'SymlinkApp01';
    fs.symlinkSync(
      outside,
      path.join(APPS_ROOT(), linkedId),
      process.platform === 'win32' ? 'junction' : 'dir',
    );

    const { savedApps } = await mods();
    expect(savedApps.listSavedApps(UID).map((app) => app.id)).not.toContain(linkedId);
  });

  it('does not read or rewrite metadata through a symlinked meta file', async () => {
    const aid = await makeArtifact('Local app');
    const { savedApps } = await mods();
    const saved = (await savedApps.saveFromArtifact(UID, CID, aid));
    if (!saved.ok) throw new Error('save failed');

    const outsideMeta = path.join(tmpDir, 'outside-meta.json');
    fs.writeFileSync(outsideMeta, JSON.stringify({
      title: 'Private outside title',
      sourceCid: 'outside-conversation',
      sourceArtifactId: '',
      savedAt: new Date().toISOString(),
    }));
    const metaPath = path.join(APPS_ROOT(), saved.id, '__orkas-meta.json');
    fs.rmSync(metaPath);
    fs.symlinkSync(outsideMeta, metaPath, 'file');

    const listed = savedApps.listSavedApps(UID).find((app) => app.id === saved.id);
    expect(listed?.title).toBe('Interactive app');
    expect(listed?.sourceCid).toBe('');
    expect(savedApps.renameSavedApp(UID, saved.id, 'Changed outside').ok).toBe(false);
    expect(JSON.parse(fs.readFileSync(outsideMeta, 'utf8')).title).toBe('Private outside title');
  });
});

describe('saved_apps › openForEditing', () => {
  it.each([
    ['zh', '内容工作台', '修改「内容工作台」', '修改「My own workspace」'],
    ['zh-tw', '內容工作台', '修改「內容工作台」', '修改「My own workspace」'],
    ['en', 'Content workspace', 'Edit "Content workspace"', 'Edit "My own workspace"'],
  ] as const)('keeps the built-in display name throughout a %s edit and preserves custom names', async (lang, title, conversationTitle, customConversationTitle) => {
    const { savedApps } = await mods();
    const i18n = await import('../../../src/main/i18n');
    const previousLang = i18n.getCurrentLang();
    i18n.setCurrentLang(lang);
    try {
      const id = 'builtin-test-content';
      const root = path.join(tmpDir, UID, 'local', 'builtin_apps', id);
      fs.mkdirSync(root, { recursive: true });
      const metadata = JSON.stringify({ title: 'Content workspace', titleKey: 'apps.builtin_content_title', version: '1.0.0', appType: 'local', entry: 'index.html' });
      fs.writeFileSync(path.join(root, '__orkas-meta.json'), metadata);
      fs.writeFileSync(path.join(root, 'index.html'), '<h1>Content</h1>');
      const edit = await savedApps.openForEditing(UID, id);
      if (!edit.ok) throw new Error(edit.error);
      expect(edit.title).toBe(title);
      const conversation = edit.conversation as any;
      expect(conversation.title).toBe(conversationTitle);
      expect(conversation.assistance).toMatchObject({ kind: 'app_editing', title });
      expect(fs.readFileSync(path.join(attachDir(conversation.conversation_id), edit.sourceFileName), 'utf8'))
        .toContain(`# Interactive app source — "${title}"`);
      expect(fs.readFileSync(path.join(root, '__orkas-meta.json'), 'utf8')).toBe(metadata);

      const custom = await savedApps.saveFromArtifact(UID, CID, await makeArtifact('My own workspace'));
      if (!custom.ok) throw new Error(custom.error);
      const metaPath = path.join(APPS_ROOT(), custom.id, '__orkas-meta.json');
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      fs.writeFileSync(metaPath, JSON.stringify({ ...meta, titleKey: 'apps.builtin_content_title' }));
      expect(await savedApps.openForEditing(UID, custom.id)).toMatchObject({
        ok: true, title: 'My own workspace', conversation: { title: customConversationTitle },
      });
    } finally { i18n.setCurrentLang(previousLang); }
  });


  it.each(['source', 'bundle'] as const)('rejects an unreadable nested %s inventory and retries with all source files', async stage => {
    const { savedApps } = await mods();
    const script = 'window.preservedNestedSource = 42;';
    const saved = await savedApps.saveFromArtifact(UID, CID, await makeArtifact('Nested source', [
      { path: 'assets/app.js', content: script },
    ]));
    if (!saved.ok) throw new Error(saved.error);
    const chats = await import('../../../src/main/features/chats');
    const before = (await chats.listConversations(UID)).map(item => item.conversation_id);
    const nodeFs = (await import('node:fs')).default;
    const { syncBuiltinESMExports } = await import('node:module');
    const readdir = nodeFs.readdirSync;
    let snapshotReads = 0;
    let failures = 0;
    const fault = vi.spyOn(nodeFs, 'readdirSync').mockImplementation(((target: any, ...args: any[]) => {
      const dir = String(target);
      if (path.basename(dir) === 'assets') {
        const snapshot = dir.includes(`${path.sep}snapshot${path.sep}`);
        if (snapshot) snapshotReads++;
        if (stage === 'source' || (snapshot && snapshotReads === 2)) {
          failures++;
          throw Object.assign(new Error('PRIVATE nested directory unavailable'), { code: 'EIO' });
        }
      }
      return (readdir as any)(target, ...args);
    }) as any);
    syncBuiltinESMExports();
    try {
      expect.soft(await savedApps.openForEditing(UID, saved.id)).toEqual({ ok: false, error: 'app_edit_snapshot_failed' });
      expect.soft((await chats.listConversations(UID)).map(item => item.conversation_id)).toEqual(before);
      const edits = path.join(tmpDir, UID, 'local/app-edits');
      expect.soft(fs.existsSync(edits) ? fs.readdirSync(edits) : []).toEqual([]);
      expect(failures).toBeGreaterThan(0);
    } finally { fault.mockRestore(); syncBuiltinESMExports(); }
    expect(fs.readFileSync(path.join(APPS_ROOT(), saved.id, 'assets/app.js'), 'utf8')).toBe(script);
    const retry = await savedApps.openForEditing(UID, saved.id);
    if (!retry.ok) throw new Error(retry.error);
    const cid = (retry.conversation as any).conversation_id;
    expect(fs.readFileSync(path.join(attachDir(cid), retry.sourceFileName), 'utf8')).toContain(script);
  });

  it('does not deliver an incomplete source bundle as a successful edit after a text read fails', async () => {
    const { savedApps } = await mods();
    const saved = await savedApps.saveFromArtifact(UID, CID, await makeArtifact('Complete source', [
      { path: 'style.css', content: 'body { color: navy; }' },
    ]));
    if (!saved.ok) throw new Error(saved.error);
    const chats = await import('../../../src/main/features/chats');
    const before = (await chats.listConversations(UID)).length;
    const fsp = await import('node:fs/promises');
    const { readFile } = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    const fault = vi.spyOn(fsp, 'readFile').mockImplementation(((file: any, ...args: any[]) => {
      if (String(file).includes(`${path.sep}snapshot${path.sep}`) && path.basename(String(file)) === 'style.css') {
        return Promise.reject(Object.assign(new Error('PRIVATE source text read failure'), { code: 'EIO' }));
      }
      return (readFile as any)(file, ...args);
    }) as any);
    try {
      expect.soft(await savedApps.openForEditing(UID, saved.id)).toEqual({ ok: false, error: 'app_edit_snapshot_failed' });
      expect.soft((await chats.listConversations(UID)).length).toBe(before);
      const edits = path.join(tmpDir, UID, 'local/app-edits');
      expect.soft(fs.existsSync(edits) ? fs.readdirSync(edits) : []).toEqual([]);
    } finally { fault.mockRestore(); }
    expect(fs.readFileSync(path.join(APPS_ROOT(), saved.id, 'style.css'), 'utf8')).toBe('body { color: navy; }');
    const retry = await savedApps.openForEditing(UID, saved.id);
    if (!retry.ok) throw new Error(retry.error);
    const bundle = fs.readFileSync(path.join(attachDir((retry.conversation as any).conversation_id), retry.sourceFileName), 'utf8');
    expect(bundle).toContain('body { color: navy; }');
  });

  it('returns a recoverable failure when the initial source stream fails, preserving the app for retry', async () => {
    const { savedApps } = await mods();
    const saved = await savedApps.saveFromArtifact(UID, CID, await makeArtifact('Retry source', [
      { path: 'style.css', content: 'body { color: navy; }' },
    ]));
    if (!saved.ok) throw new Error(saved.error);
    const chats = await import('../../../src/main/features/chats');
    const before = (await chats.listConversations(UID)).map(c => c.conversation_id);
    const dir = path.join(APPS_ROOT(), saved.id);
    const source = Object.fromEntries(fs.readdirSync(dir).map(rel => [rel, fs.readFileSync(path.join(dir, rel))]));
    const nodeFs = (await import('node:fs')).default;
    const { syncBuiltinESMExports } = await import('node:module');
    const { Readable } = await import('node:stream');
    const read = nodeFs.createReadStream;
    const spy = vi.spyOn(nodeFs, 'createReadStream').mockImplementation(((file: any, ...args: any[]) => {
      if (String(file) === path.join(dir, 'index.html')) return Readable.from((async function* () {
        throw Object.assign(new Error('PRIVATE source read failure'), { code: 'EIO' });
      })());
      return (read as any)(file, ...args);
    }) as any);
    syncBuiltinESMExports();
    try {
      await expect(savedApps.openForEditing(UID, saved.id)).resolves.toEqual({ ok: false, error: 'app_edit_snapshot_failed' });
    } finally { spy.mockRestore(); syncBuiltinESMExports(); }
    expect((await chats.listConversations(UID)).map(c => c.conversation_id)).toEqual(before);
    expect(savedApps.listSavedApps(UID).map(app => app.id)).toEqual([saved.id]);
    for (const [rel, bytes] of Object.entries(source)) expect(fs.readFileSync(path.join(dir, rel))).toEqual(bytes);
    const edits = path.join(tmpDir, UID, 'local/app-edits');
    expect(fs.existsSync(edits) ? fs.readdirSync(edits) : []).toEqual([]);
    const retry = await savedApps.openForEditing(UID, saved.id);
    if (!retry.ok) throw new Error(retry.error);
    const cid = (retry.conversation as any).conversation_id;
    const bundle = fs.readFileSync(path.join(attachDir(cid), retry.sourceFileName), 'utf8');
    expect(bundle).toContain('<h1>Retry source</h1>');
    expect(bundle).toContain('body { color: navy; }');
  });

  it('opens complete large source without synchronous whole-file reads and retains the source fingerprint', async () => {
    const { savedApps } = await mods();
    const saved = await savedApps.saveFromArtifact(UID, CID, await makeArtifact('Large source'));
    if (!saved.ok) throw new Error(saved.error);
    const source = '/* preserved source */\n'.repeat(200_000);
    fs.writeFileSync(path.join(APPS_ROOT(), saved.id, 'large.js'), source);
    const nodeFs = (await import('node:fs')).default;
    const { syncBuiltinESMExports } = await import('node:module');
    const read = nodeFs.readFileSync;
    let synchronousSourceReads = 0;
    const spy = vi.spyOn(nodeFs, 'readFileSync').mockImplementation(((file: any, ...args: any[]) => {
      if (path.basename(String(file)) === 'large.js') synchronousSourceReads += 1;
      return (read as any)(file, ...args);
    }) as any);
    syncBuiltinESMExports();
    let result: Awaited<ReturnType<typeof savedApps.openForEditing>>;
    try { result = await savedApps.openForEditing(UID, saved.id); }
    finally { spy.mockRestore(); syncBuiltinESMExports(); }
    expect(result.ok).toBe(true);
    expect(synchronousSourceReads).toBe(0);
    if (!result.ok) throw new Error(result.error);
    const cid = (result.conversation as any).conversation_id;
    const bundle = fs.readFileSync(path.join(attachDir(cid), result.sourceFileName), 'utf8');
    expect(bundle).toContain(source);
    const context = JSON.parse(fs.readFileSync(path.join(tmpDir, UID, 'local/app-edits', cid, 'context.json'), 'utf8'));
    const hash = crypto.createHash('sha256');
    for (const rel of fs.readdirSync(path.join(APPS_ROOT(), saved.id)).sort()) {
      hash.update(JSON.stringify(rel)).update('\0').update(fs.readFileSync(path.join(APPS_ROOT(), saved.id, rel))).update('\0');
    }
    expect(context.fingerprint).toBe(hash.digest('hex'));
  });
  it('creates a conversation and bundles every source file into app-source.md', async () => {
    const { savedApps, chatArtifacts } = await mods();
    const chats = await import('../../../src/main/features/chats');
    const aid = await makeArtifact('Snake', [
      { path: 'assets/app.js', content: 'const SPEED = 7; // tweak me' },
      { path: 'style.css', content: 'body { background: #000 }' },
    ]);
    const saved = (await savedApps.saveFromArtifact(UID, CID, aid));
    if (!saved.ok) throw new Error('save failed');

    const before = (await chats.listConversations(UID)).length;
    const r = await savedApps.openForEditing(UID, saved.id);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const conv = r.conversation as { conversation_id: string };
    expect(typeof conv.conversation_id).toBe('string');
    expect(r.sourceFileName).toBe('app-source.md');
    expect((await chats.listConversations(UID)).length).toBe(before + 1);

    const bundlePath = path.join(attachDir(conv.conversation_id), r.sourceFileName);
    const bundle = fs.readFileSync(bundlePath, 'utf8');
    expect(bundle).toContain('========== FILE: index.html ==========');
    expect(bundle).toContain('<h1>Snake</h1>');
    expect(bundle).toContain('========== FILE: assets/app.js ==========');
    expect(bundle).toContain('const SPEED = 7; // tweak me');
    expect(bundle).toContain('========== FILE: style.css ==========');
    expect(bundle).toContain('body { background: #000 }');
    // The source meta file must not be dumped into the bundle.
    expect(bundle).not.toContain('__orkas-meta.json');
    void chatArtifacts;
  });

  it('rejects a bad / missing appId and leaves no conversation behind', async () => {
    const { savedApps } = await mods();
    const chats = await import('../../../src/main/features/chats');
    const before = (await chats.listConversations(UID)).length;
    expect((await savedApps.openForEditing(UID, '../evil')).ok).toBe(false);
    expect((await savedApps.openForEditing(UID, 'Zm9vYmFyAA')).ok).toBe(false); // well-formed id, no such app
    expect((await chats.listConversations(UID)).length).toBe(before);
  });

  it.each(['returned', 'thrown'] as const)('rolls back the new conversation when the source attachment cannot be created (%s)', async failure => {
    const { savedApps } = await mods();
    const chats = await import('../../../src/main/features/chats');
    const chatAttachments = await import('../../../src/main/features/chat_attachments');
    const aid = await makeArtifact('Attachment failure');
    const saved = (await savedApps.saveFromArtifact(UID, CID, aid));
    if (!saved.ok) throw new Error('save failed');
    const upload = vi.spyOn(chatAttachments, 'uploadAttachment');
    if (failure === 'thrown') upload.mockRejectedValue(Object.assign(new Error('PRIVATE attachment failure'), { code: 'EACCES' }));
    else upload.mockResolvedValue({ ok: false, error: 'injected attachment failure' });

    const before = (await chats.listConversations(UID)).length;
    let result: unknown;
    try { result = await savedApps.openForEditing(UID, saved.id); }
    catch { result = { rejected: true }; }
    expect.soft(result).toEqual({ ok: false, error: failure === 'thrown' ? 'app_edit_snapshot_failed' : 'injected attachment failure' });
    expect.soft((await chats.listConversations(UID)).length).toBe(before);
    expect(savedApps.listSavedApps(UID).map(app => app.id)).toEqual([saved.id]);
    const edits = path.join(tmpDir, UID, 'local/app-edits');
    expect.soft(fs.existsSync(edits) ? fs.readdirSync(edits) : []).toEqual([]);
    upload.mockRestore();
    expect((await savedApps.openForEditing(UID, saved.id)).ok).toBe(true);
  });

  it('does not bundle files through a symlinked saved-app directory', async () => {
    const outside = path.join(tmpDir, 'outside-edit-app');
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, 'index.html'), '<!doctype html><h1>private outside content</h1>');
    fs.writeFileSync(path.join(outside, '__orkas-meta.json'), JSON.stringify({
      title: 'Outside edit',
      sourceCid: '',
      sourceArtifactId: '',
      savedAt: new Date().toISOString(),
    }));
    const linkedId = 'SymlinkEdit01';
    fs.symlinkSync(
      outside,
      path.join(APPS_ROOT(), linkedId),
      process.platform === 'win32' ? 'junction' : 'dir',
    );

    const { savedApps } = await mods();
    const chats = await import('../../../src/main/features/chats');
    const before = (await chats.listConversations(UID)).length;
    expect((await savedApps.openForEditing(UID, linkedId)).ok).toBe(false);
    expect((await chats.listConversations(UID)).length).toBe(before);
  });
});

describe('saved_apps › failure consistency and redacted errors', () => {
  const PRIVATE = '/Users/test/secret-folder';
  const fault = (code: string) => Object.assign(new Error(`${code}: operation failed, '${PRIVATE}/x'`), { code });

  it('reports a failed save with a stable code and no private path, leaving no card or staging folder', async () => {
    const { savedApps } = await mods();
    const aid = await makeArtifact('Disk full');
    const fsp = await import('node:fs/promises');
    const { rename } = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    const spy = vi.spyOn(fsp, 'rename').mockImplementation(async (from, to) => {
      if (String(from).includes('.tmp-')) throw fault('ENOSPC');
      return rename(from, to);
    });
    try {
      const result = await savedApps.saveFromArtifact(UID, CID, aid);
      expect(result).toEqual({ ok: false, error: 'app_save_failed' });
    } finally { spy.mockRestore(); }
    expect(savedApps.listSavedApps(UID)).toEqual([]);
    expect(fs.existsSync(APPS_ROOT()) ? fs.readdirSync(APPS_ROOT()) : []).toEqual([]);
  });

  it('keeps metadata intact when a rename write fails midway', async () => {
    const { savedApps } = await mods();
    const saved = await savedApps.saveFromArtifact(UID, CID, await makeArtifact('Stable title'));
    if (!saved.ok) throw new Error(saved.error);
    const dir = path.join(APPS_ROOT(), saved.id), metaFile = path.join(dir, '__orkas-meta.json'), before = fs.readFileSync(metaFile, 'utf8');
    const nodeFs = (await import('node:fs')).default, { syncBuiltinESMExports } = await import('node:module');
    const writeFileSync = nodeFs.writeFileSync;
    const spy = vi.spyOn(nodeFs, 'writeFileSync').mockImplementation(((file: any, data: any, options?: any) => {
      // A full disk truncates the destination, writes a prefix, then fails.
      if (String(file).startsWith(path.join(dir, '__orkas-meta.json'))) { writeFileSync(file, String(data).slice(0, 5), options); throw fault('ENOSPC'); }
      return writeFileSync(file, data, options);
    }) as any);
    syncBuiltinESMExports();
    let result: any;
    try { result = savedApps.renameSavedApp(UID, saved.id, 'Renamed'); } finally { spy.mockRestore(); syncBuiltinESMExports(); }
    expect(result).toEqual({ ok: false, error: 'app_rename_failed' });
    expect(fs.readFileSync(metaFile, 'utf8')).toBe(before);
    expect(fs.readdirSync(dir).sort()).toEqual(['__orkas-meta.json', 'index.html']);
    expect(savedApps.listSavedApps(UID).find(app => app.id === saved.id)?.title).toBe('Stable title');
  });

  it('sweeps interrupted staging folders without following links or touching a save in progress', async () => {
    const { savedApps } = await mods();
    const saved = await savedApps.saveFromArtifact(UID, CID, await makeArtifact('Kept'));
    if (!saved.ok) throw new Error(saved.error);
    const leftover = path.join(APPS_ROOT(), `${saved.id}.tmp-deadbeef`), outside = path.join(tmpDir, 'outside-staging');
    fs.mkdirSync(leftover); fs.writeFileSync(path.join(leftover, 'index.html'), '<h1>partial</h1>');
    fs.mkdirSync(outside); fs.writeFileSync(path.join(outside, 'keep.txt'), 'keep');
    const linked = path.join(APPS_ROOT(), 'Linked.tmp-cafebabe'); fs.symlinkSync(outside, linked, 'dir');
    const unrelated = path.join(APPS_ROOT(), 'notes.tmp-backup'); fs.mkdirSync(unrelated);
    const fsp = await import('node:fs/promises');
    const { cp } = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    let entered!: (target: string) => void, release!: () => void;
    const copying = new Promise<string>(resolve => { entered = resolve; }), resume = new Promise<void>(resolve => { release = resolve; });
    const spy = vi.spyOn(fsp, 'cp').mockImplementation(async (from: any, to: any, options?: any) => {
      await cp(from, to, options);
      if (String(to).includes('.tmp-')) { entered(String(to)); await resume; }
    });
    const pending = savedApps.saveFromArtifact(UID, CID, await makeArtifact('In progress'));
    const inProgress = await copying;
    try {
      expect(savedApps.listSavedApps(UID).map(app => app.id)).toEqual([saved.id]);
      await vi.waitFor(() => expect(fs.existsSync(leftover)).toBe(false));
      expect(fs.existsSync(inProgress)).toBe(true);
    } finally { release(); spy.mockRestore(); }
    const second = await pending;
    if (!second.ok) throw new Error(second.error);
    expect(savedApps.listSavedApps(UID).map(app => app.id).sort()).toEqual([saved.id, second.id].sort());
    expect(fs.lstatSync(linked).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(path.join(outside, 'keep.txt'), 'utf8')).toBe('keep');
    expect(fs.existsSync(unrelated)).toBe(true);
  });

  it('leaves the app intact when its data cannot be removed, then completes the delete on retry', async () => {
    const { savedApps } = await mods();
    const saved = await savedApps.saveFromArtifact(UID, CID, await makeArtifact('Delete later'));
    if (!saved.ok) throw new Error(saved.error);
    const key = crypto.createHash('sha256').update(JSON.stringify(['saved', saved.id])).digest('hex');
    const local = path.join(tmpDir, UID, 'local/web_apps', key);
    fs.mkdirSync(local, { recursive: true }); fs.writeFileSync(path.join(local, 'data.sqlite'), 'records');
    const nodeFs = (await import('node:fs')).default;
    const { syncBuiltinESMExports } = await import('node:module');
    const rename = nodeFs.renameSync;
    const spy = vi.spyOn(nodeFs, 'renameSync').mockImplementation((from, to) => {
      if (String(from) === local) throw fault('EIO');
      return rename(from,to);
    });
    syncBuiltinESMExports();
    let failed: any;
    try { failed = await savedApps.deleteSavedApp(UID, saved.id); } finally { spy.mockRestore(); syncBuiltinESMExports(); }
    expect(failed).toEqual({ ok: false, error: 'app_delete_failed' });
    expect(savedApps.listSavedApps(UID).map(app => app.id)).toEqual([saved.id]);
    expect(fs.readFileSync(path.join(APPS_ROOT(), saved.id, 'index.html'), 'utf8')).toContain('Delete later');
    expect(fs.readdirSync(APPS_ROOT())).toEqual([saved.id]);
    expect(await savedApps.deleteSavedApp(UID, saved.id)).toEqual({ ok: true });
    expect(fs.existsSync(path.join(APPS_ROOT(), saved.id))).toBe(false);
    expect(fs.existsSync(local)).toBe(false);
    expect(fs.readdirSync(APPS_ROOT())).toEqual([]);
  });

  // Regression doc 数据边界 4 / 联动 5: an interrupted workspace copy leaves no card, staging folder or
  // source change, and a completed save is an independent copy that survives source removal.
  const tree = (root: string) => Object.fromEntries(fs.readdirSync(root, { recursive: true }).map(String).sort()
    .filter(rel => fs.statSync(path.join(root, rel)).isFile())
    .map(rel => [rel, crypto.createHash('sha256').update(fs.readFileSync(path.join(root, rel))).digest('hex')]));
  const workspaceApp = (name: string) => {
    const root = path.join(tmpDir, 'workspace', name);
    fs.mkdirSync(path.join(root, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(root, 'game.html'), '<!doctype html><title>Copy game</title><link rel="stylesheet" href="style.css"><script src="assets/app.js"></script>');
    fs.writeFileSync(path.join(root, 'style.css'), 'body { color: teal; }');
    fs.writeFileSync(path.join(root, 'assets', 'app.js'), 'window.copyGame = 1;');
    fs.writeFileSync(path.join(root, 'assets', 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 255]));
    return root;
  };

  it('fails a workspace save cleanly when copying the second file fails', async () => {
    const { savedApps } = await mods();
    const existing = await savedApps.saveFromArtifact(UID, CID, await makeArtifact('Existing app'));
    if (!existing.ok) throw new Error(existing.error);
    const before = savedApps.listSavedApps(UID);
    const root = workspaceApp('copy-fault'), sourceBefore = tree(root);
    const fsp = await import('node:fs/promises');
    const { copyFile } = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    let copies = 0;
    const spy = vi.spyOn(fsp, 'copyFile').mockImplementation(async (from, to, mode) => {
      if (++copies === 2) throw fault('ENOSPC');
      return copyFile(from, to, mode);
    });
    let result: any;
    try { result = await savedApps.saveFromPath(UID, path.join(root, 'game.html'), { fenceRoots: [path.join(tmpDir, 'workspace')] }); }
    finally { spy.mockRestore(); }
    expect(copies).toBe(2);
    expect(result).toEqual({ ok: false, error: 'app_save_failed' });
    expect(JSON.stringify(result)).not.toContain(PRIVATE);
    expect(fs.readdirSync(APPS_ROOT())).toEqual([existing.id]);
    expect(savedApps.listSavedApps(UID)).toEqual(before);
    expect(tree(root)).toEqual(sourceBefore);
  });

  it('keeps a workspace-saved app openable with its assets after the source folder is deleted', async () => {
    const { savedApps } = await mods();
    const root = workspaceApp('removed-source'), source = Object.fromEntries(
      ['game.html', 'style.css', 'assets/app.js', 'assets/logo.png'].map(rel => [rel, fs.readFileSync(path.join(root, rel))]));
    const saved = await savedApps.saveFromPath(UID, path.join(root, 'style.css'), { fenceRoots: [path.join(tmpDir, 'workspace')] });
    if (!saved.ok) throw new Error(saved.error);
    fs.rmSync(root, { recursive: true, force: true });
    expect(savedApps.listSavedApps(UID).map(app => [app.id, app.title])).toEqual([[saved.id, 'Copy game']]);
    const entry = savedApps.resolveSavedAppIndex(UID, saved.id);
    if (!entry.ok) throw new Error(entry.error);
    expect(fs.readFileSync(entry.absPath)).toEqual(source['game.html']);
    for (const [rel, bytes] of Object.entries(source)) {
      const resolved = savedApps.resolveSavedAppFilePath(UID, saved.id, rel);
      if (!resolved.ok) throw new Error(resolved.error);
      expect(resolved.absPath.startsWith(path.join(APPS_ROOT(), saved.id) + path.sep)).toBe(true);
      expect(fs.readFileSync(resolved.absPath)).toEqual(bytes);
    }
  });

  it('returns a redacted edit failure when rollback of the new conversation also fails', async () => {
    const { savedApps } = await mods();
    const saved = await savedApps.saveFromArtifact(UID, CID, await makeArtifact('Rollback'));
    if (!saved.ok) throw new Error(saved.error);
    const chats = await import('../../../src/main/features/chats');
    const fsp = await import('node:fs/promises');
    const copy = vi.spyOn(fsp, 'cp').mockRejectedValue(fault('ENOSPC'));
    const removal = vi.spyOn(chats, 'deleteConversation').mockRejectedValue(fault('EACCES'));
    try {
      expect(await savedApps.openForEditing(UID, saved.id)).toEqual({ ok: false, error: 'app_edit_snapshot_failed' });
      expect(removal).toHaveBeenCalledOnce();
    } finally { copy.mockRestore(); removal.mockRestore(); }
  });
});

// A crash while deleting a saved app must not strand its private data forever,
// and recovery must never delete data that merely lacks a local app folder
// (an app still arriving through personal sync, or data of another device).
describe('saved_apps › delete interrupted by a process stop', () => {
  const dataKey = (appId: string) => crypto.createHash('sha256').update(JSON.stringify(['saved', appId])).digest('hex');
  const dataRoots = (key: string) => ({ local: path.join(tmpDir, UID, 'local/web_apps', key), cloud: path.join(tmpDir, UID, 'cloud/web_apps', key) });
  const seed = (key: string) => {
    const roots = dataRoots(key);
    fs.mkdirSync(roots.local, { recursive: true }); fs.writeFileSync(path.join(roots.local, 'data.sqlite'), 'records');
    fs.mkdirSync(path.join(roots.cloud, 'files'), { recursive: true }); fs.writeFileSync(path.join(roots.cloud, 'state.json'), '{}');
    fs.writeFileSync(path.join(roots.cloud, 'files', 'note.txt'), 'note');
    return roots;
  };
  async function restart() {
    vi.resetModules();
    (await import('../../../src/main/features/users')).activateUser(UID);
    return (await import('../../../src/main/features/saved_apps'));
  }

  it('keeps a committed update successful without tombstoning files when later inventory reads fail', async () => {

      const { savedApps, chatArtifacts } = await mods();
      const saved = await savedApps.saveFromArtifact(UID, CID, await makeArtifact('Keep committed source', [
        { path: 'assets/app.js', content: 'window.version = 1;' },
      ]));
      if (!saved.ok) throw new Error(saved.error);
      const edit = await savedApps.openForEditing(UID, saved.id);
      if (!edit.ok) throw new Error(edit.error);
      const cid = (edit.conversation as any).conversation_id;
      const revised = await chatArtifacts.createArtifact(UID, cid, 'helper', { files: [
        { path: 'index.html', content: '<h1>Committed update</h1>' },
        { path: 'assets/app.js', content: 'window.version = 2;' },
      ] });
      if (!revised.ok) throw new Error(revised.error);
      const app = path.join(APPS_ROOT(), saved.id);
      const nodeFs = (await import('node:fs')).default;
      const { syncBuiltinESMExports } = await import('node:module');
      const rename = nodeFs.renameSync, readdir = nodeFs.readdirSync;
      let committed = false;
      const swap = vi.spyOn(nodeFs, 'renameSync').mockImplementation((from, to) => {
        rename(from, to);
        if (String(to) === app) committed = true;
      });
      const fault = vi.spyOn(nodeFs, 'readdirSync').mockImplementation(((target: any, ...args: any[]) => {
        if (committed && String(target) === app) throw Object.assign(new Error('PRIVATE post-save inventory unavailable'), { code: 'EIO' });
        return (readdir as any)(target, ...args);
      }) as any);
      syncBuiltinESMExports();
      try {
        expect.soft(await savedApps.saveFromArtifact(UID, cid, revised.artifactId, 'update')).toMatchObject({ ok: true, id: saved.id });
        expect(committed).toBe(true);
      } finally { swap.mockRestore(); fault.mockRestore(); syncBuiltinESMExports(); }
      expect(fs.readFileSync(path.join(app, 'assets/app.js'), 'utf8')).toBe('window.version = 2;');
      expect(fs.readFileSync(path.join(app, 'index.html'), 'utf8')).toContain('Committed update');

  });

  it.each(['EIO', 'EACCES'])('retains saved records when the app directory lookup fails with %s, then deletes on explicit retry', async code => {
      const { savedApps } = await mods();
      const saved = await savedApps.saveFromArtifact(UID, CID, await makeArtifact('Receiving log'));
      const kept = await savedApps.saveFromArtifact(UID, CID, await makeArtifact('Unrelated log'));
      if (!saved.ok || !kept.ok) throw new Error('save failed');
      const data = seed(dataKey(saved.id)), other = seed(dataKey(kept.id));
      const app = path.join(APPS_ROOT(), saved.id), entry = path.join(app, 'index.html');
      const before = fs.readFileSync(entry);
      expect(savedApps.listSavedApps(UID).map(a => a.id).sort()).toEqual([saved.id, kept.id].sort());
      const nodeFs = (await import('node:fs')).default;
      const { syncBuiltinESMExports } = await import('node:module');
      const lstat = nodeFs.lstatSync;
      const fault = vi.spyOn(nodeFs, 'lstatSync').mockImplementation(((target: any, ...args: any[]) => {
        if (String(target) === app) throw Object.assign(new Error('PRIVATE app lookup unavailable'), { code });
        return (lstat as any)(target, ...args);
      }) as any);
      syncBuiltinESMExports();
      try {
        expect.soft(await savedApps.deleteSavedApp(UID, saved.id)).toEqual({ ok: false, error: 'app_delete_failed' });
      } finally { fault.mockRestore(); syncBuiltinESMExports(); }
      expect.soft(fs.readFileSync(entry)).toEqual(before);
      for (const roots of [data, other]) {
        expect.soft(fs.existsSync(path.join(roots.local, 'data.sqlite'))).toBe(true);
        expect.soft(fs.existsSync(path.join(roots.cloud, 'files/note.txt'))).toBe(true);
      }
      if (fs.existsSync(path.join(data.local, 'data.sqlite'))) expect(fs.readFileSync(path.join(data.local, 'data.sqlite'), 'utf8')).toBe('records');
      if (fs.existsSync(path.join(data.cloud, 'files/note.txt'))) expect(fs.readFileSync(path.join(data.cloud, 'files/note.txt'), 'utf8')).toBe('note');
      const intents = (await import('../../../src/main/paths')).userAppDeletesDir(UID);
      expect(fs.existsSync(intents) ? fs.readdirSync(intents) : []).toEqual([]);
      expect(savedApps.listSavedApps(UID).map(a => a.id).sort()).toEqual([saved.id, kept.id].sort());
      expect(await savedApps.deleteSavedApp(UID, saved.id)).toEqual({ ok: true });
      expect(await savedApps.deleteSavedApp(UID, saved.id)).toEqual({ ok: true });
      expect(fs.existsSync(app)).toBe(false);
      expect(fs.existsSync(data.local)).toBe(false);
      expect(fs.existsSync(data.cloud)).toBe(false);
      expect(savedApps.listSavedApps(UID).map(a => a.id)).toEqual([kept.id]);
      expect(fs.readFileSync(path.join(other.local, 'data.sqlite'), 'utf8')).toBe('records');
      expect(fs.readFileSync(path.join(other.cloud, 'files/note.txt'), 'utf8')).toBe('note');
  });

  it.each(['app', 'cloud'] as const)('retains the app and private data when the %s deletion inventory cannot be read', async source => {

      const { savedApps } = await mods();
      const saved = await savedApps.saveFromArtifact(UID, CID, await makeArtifact('Delete after retry', [
        { path: 'assets/app.js', content: 'window.keepUntilDelete = true;' },
      ]));
      if (!saved.ok) throw new Error(saved.error);
      const data = seed(dataKey(saved.id));
      const app = path.join(APPS_ROOT(), saved.id);
      const blocked = source === 'app' ? path.join(app, 'assets') : path.join(data.cloud, 'files');
      const nodeFs = (await import('node:fs')).default;
      const { syncBuiltinESMExports } = await import('node:module');
      const readdir = nodeFs.readdirSync;
      const fault = vi.spyOn(nodeFs, 'readdirSync').mockImplementation(((target: any, ...args: any[]) => {
        if (String(target) === blocked) throw Object.assign(new Error('PRIVATE delete inventory unavailable'), { code: 'EIO' });
        return (readdir as any)(target, ...args);
      }) as any);
      syncBuiltinESMExports();
      try {
        expect.soft(await savedApps.deleteSavedApp(UID, saved.id)).toEqual({ ok: false, error: 'app_delete_failed' });
      } finally { fault.mockRestore(); syncBuiltinESMExports(); }
      expect.soft(fs.existsSync(path.join(app, 'assets/app.js'))).toBe(true);
      expect.soft(fs.existsSync(path.join(data.cloud, 'files/note.txt'))).toBe(true);
      expect.soft(fs.existsSync(path.join(data.local, 'data.sqlite'))).toBe(true);
      expect(await savedApps.deleteSavedApp(UID, saved.id)).toEqual({ ok: true });
      expect(fs.existsSync(app)).toBe(false);
      expect(fs.existsSync(data.cloud)).toBe(false);

  });

  it.each(['after detaching both data roots', 'after removing the first staged domain'] as const)(
    'completes a delete that stopped %s on the next listing, keeping unrelated data', async stage => {

        const { savedApps } = await mods();
        const saved = await savedApps.saveFromArtifact(UID, CID, await makeArtifact('Interrupted delete'));
        const kept = await savedApps.saveFromArtifact(UID, CID, await makeArtifact('Kept app'));
        if (!saved.ok || !kept.ok) throw new Error('save failed');
        const doomed = seed(dataKey(saved.id)), keptData = seed(dataKey(kept.id));
        // Data with no local app folder and no recorded delete: possibly an app still syncing in.
        const orphanKey = dataKey('ArrivingFromSync'), orphan = seed(orphanKey);
        const fsp = await import('node:fs/promises');
        const { rm } = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
        const stopAt = stage === 'after detaching both data roots' ? doomed.local : doomed.cloud;
        let stopped!: () => void; const reached = new Promise<void>(resolve => { stopped = resolve; });
        const halt = vi.spyOn(fsp, 'rm').mockImplementation(async (target, options) => {
          if (String(target).startsWith(stopAt+'.') && String(target).endsWith('.tmp')) { stopped(); return new Promise<void>(() => {}); } // the process stops here
          return rm(target, options);
        });
        void savedApps.deleteSavedApp(UID, saved.id);
        await reached; halt.mockRestore();
        expect(fs.existsSync(path.join(APPS_ROOT(), saved.id))).toBe(false);
        expect(fs.existsSync(doomed.cloud)).toBe(false);
        const pending = JSON.parse(fs.readFileSync(path.join((await import('../../../src/main/paths')).userAppDeletesDir(UID), saved.id+'.json'),'utf8'));
        expect(fs.existsSync(path.join(path.dirname(doomed.cloud),pending.dataStaging.cloud))).toBe(true);

        const next = await restart();
        expect(next.listSavedApps(UID).map(app => app.id)).toEqual([kept.id]);
        await vi.waitFor(() => { expect(fs.existsSync(doomed.local)).toBe(false); expect(fs.existsSync(doomed.cloud)).toBe(false); });
        for (const root of [keptData.local, keptData.cloud, orphan.local, orphan.cloud]) expect(fs.readdirSync(root).length).toBeGreaterThan(0);
        await vi.waitFor(() => expect(fs.readdirSync(APPS_ROOT()).sort()).toEqual([kept.id]));
        const later = await restart();
        expect(later.listSavedApps(UID).map(app => app.id)).toEqual([kept.id]);
        await new Promise(resolve => setTimeout(resolve, 50));
        for (const root of [keptData.local, keptData.cloud, orphan.local, orphan.cloud]) expect(fs.existsSync(root)).toBe(true);

    });

  it('defers interrupted deletion while the original app is unreadable, then voids its uncommitted intent', async () => {
      const { savedApps } = await mods();
      const saved = await savedApps.saveFromArtifact(UID, CID, await makeArtifact('Retain receiving records'));
      if (!saved.ok) throw new Error(saved.error);
      const data = seed(dataKey(saved.id)), app = path.join(APPS_ROOT(), saved.id);
      const intents = (await import('../../../src/main/paths')).userAppDeletesDir(UID);
      fs.mkdirSync(intents, { recursive: true });
      const intent = path.join(intents, saved.id + '.json');
      // Durable state after the intent is flushed but before the app folder moves.
      const journal = JSON.stringify({ version: 1, appId: saved.id, files: ['index.html', '__orkas-meta.json'], cloudFiles: ['state.json', 'files/note.txt'] });
      fs.writeFileSync(intent, journal);
      const next = await restart();
      const nodeFs = (await import('node:fs')).default;
      const { syncBuiltinESMExports } = await import('node:module');
      const lstat = nodeFs.lstatSync, exists = nodeFs.existsSync;
      const faults = [
        vi.spyOn(nodeFs, 'existsSync').mockImplementation(target => String(target) === app ? false : exists(target)),
        vi.spyOn(nodeFs, 'lstatSync').mockImplementation(((target: any, ...args: any[]) => {
          if (String(target) === app) throw Object.assign(new Error('PRIVATE recovery lookup unavailable'), { code: 'EACCES' });
          return (lstat as any)(target, ...args);
        }) as any),
      ];
      syncBuiltinESMExports();
      try {
        expect(() => next.listSavedApps(UID)).toThrow('app_list_failed');
        // This public entry waits for the pending recovery before handling an absent ID.
        expect(await next.deleteSavedApp(UID, 'MissingControl')).toEqual({ ok: true });
      } finally { for (const fault of faults) fault.mockRestore(); syncBuiltinESMExports(); }
      expect.soft(fs.existsSync(intent)).toBe(true);
      expect.soft(fs.existsSync(path.join(data.local, 'data.sqlite'))).toBe(true);
      expect.soft(fs.existsSync(path.join(data.cloud, 'files/note.txt'))).toBe(true);
      if (fs.existsSync(intent)) expect(fs.readFileSync(intent, 'utf8')).toBe(journal);
      expect(next.listSavedApps(UID).map(a => a.id)).toEqual([saved.id]);
      expect(fs.existsSync(intent)).toBe(false);
      expect(fs.readFileSync(path.join(app, 'index.html'), 'utf8')).toContain('Retain receiving records');
      if (fs.existsSync(path.join(data.local, 'data.sqlite'))) expect(fs.readFileSync(path.join(data.local, 'data.sqlite'), 'utf8')).toBe('records');
  });

  it('leaves no delete intent after a completed or a failed delete', async () => {

      const { savedApps } = await mods();
      const done = await savedApps.saveFromArtifact(UID, CID, await makeArtifact('Deleted normally'));
      const failed = await savedApps.saveFromArtifact(UID, CID, await makeArtifact('Delete fails'));
      if (!done.ok || !failed.ok) throw new Error('save failed');
      seed(dataKey(done.id)); const failedData = seed(dataKey(failed.id));
      expect(await savedApps.deleteSavedApp(UID, done.id)).toEqual({ ok: true });
      const nodeFs = (await import('node:fs')).default;
      const { syncBuiltinESMExports } = await import('node:module');
      const rename = nodeFs.renameSync;
      const spy = vi.spyOn(nodeFs, 'renameSync').mockImplementation((from,to) => {
        if (String(from) === failedData.cloud) throw Object.assign(new Error('fixture cloud detachment failure'), { code:'EIO' });
        return rename(from,to);
      });
      syncBuiltinESMExports();
      try { expect(await savedApps.deleteSavedApp(UID, failed.id)).toEqual({ ok: false, error: 'app_delete_failed' }); }
      finally { spy.mockRestore(); syncBuiltinESMExports(); }
      // A later start neither re-deletes the completed app nor finishes the refused one.
      const next = await restart();
      expect(next.listSavedApps(UID).map(app => app.id)).toEqual([failed.id]);
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(fs.readFileSync(path.join(failedData.cloud, 'state.json'), 'utf8')).toBe('{}');
      expect(fs.readFileSync(path.join(failedData.local, 'data.sqlite'), 'utf8')).toBe('records');
      expect(fs.readFileSync(path.join(APPS_ROOT(), failed.id, 'index.html'), 'utf8')).toContain('Delete fails');

  });
});


it.each([false, true])('keeps browser isolation identity on update and gives save-as-new its own identity (legacy=%s)', async legacy => {
  const { savedApps, chatArtifacts } = await mods();
  const artifactId = await makeArtifact('Original');
  const saved = await savedApps.saveFromArtifact(UID, CID, artifactId);
  if (!saved.ok) throw new Error(saved.error);
  const metaFile = path.join(APPS_ROOT(), saved.id, '__orkas-meta.json');
  expect(JSON.parse(fs.readFileSync(metaFile, 'utf8')).browserStorage).toBe('isolated-v1');
  if (legacy) {
    const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8')); delete meta.browserStorage;
    fs.writeFileSync(metaFile, JSON.stringify(meta));
  }
  const edit = await savedApps.openForEditing(UID, saved.id);
  if (!edit.ok) throw new Error(edit.error);
  const cid = (edit.conversation as any).conversation_id;
  const changed = await chatArtifacts.createArtifact(UID, cid, 'agent', { files: [{ path: 'index.html', content: '<h1>Updated</h1>' }] });
  if (!changed.ok) throw new Error(changed.error);
  expect(chatArtifacts.readArtifactMeta(UID, cid, changed.artifactId)).toMatchObject({ browserStorage: 'isolated-v1' });
  expect(await savedApps.saveFromArtifact(UID, cid, changed.artifactId, 'update')).toMatchObject({ ok: true, id: saved.id });
  expect(JSON.parse(fs.readFileSync(metaFile, 'utf8')).browserStorage).toBe(legacy ? undefined : 'isolated-v1');
  const another = await savedApps.saveFromArtifact(UID, cid, changed.artifactId, 'new');
  if (!another.ok) throw new Error(another.error);
  expect(another.id).not.toBe(saved.id);
  expect(JSON.parse(fs.readFileSync(path.join(APPS_ROOT(), another.id, '__orkas-meta.json'), 'utf8')).browserStorage).toBe('isolated-v1');
});

describe('editing snapshot retention', () => {
  it('keeps a restorable edit, keeps a restored live edit, and purges only after the final archive is deleted', async () => {
    const { savedApps } = await mods();
    const chats = await import('../../../src/main/features/chats');
    const recycle = await import('../../../src/main/features/recycle_bin');
    const id = await makeArtifact('Retained edit');
    const saved = await savedApps.saveFromArtifact(UID, CID, id);
    if (!saved.ok) throw new Error(saved.error);
    const edit = await savedApps.openForEditing(UID, saved.id);
    if (!edit.ok) throw new Error(edit.error);
    const cid = (edit.conversation as any).conversation_id;
    const snapshot = path.join(tmpDir, UID, 'local/app-edits', cid, 'snapshot/index.html');
    const contents = fs.readFileSync(snapshot, 'utf8');
    expect((await savedApps.deleteSavedApp(UID, saved.id)).ok).toBe(true);
    await savedApps.cleanupEditSnapshots(UID);
    expect(fs.readFileSync(snapshot, 'utf8')).toBe(contents);
    const first = await recycle.createAppRecycleBatchForConversation(UID, cid);
    const second = await recycle.createAppRecycleBatchForConversation(UID, cid);
    expect(first).toBeTruthy(); expect(second).toBeTruthy();
    await chats.deleteConversation(UID, cid);
    expect(fs.readFileSync(snapshot, 'utf8')).toBe(contents);
    await recycle.deleteRecycleBatch(UID, first!.id);
    expect(fs.existsSync(snapshot)).toBe(true);
    await recycle.restoreRecycleBatch(UID, second!.id);
    await recycle.deleteRecycleBatch(UID, second!.id);
    expect(fs.readFileSync(snapshot, 'utf8')).toBe(contents);
    await chats.deleteConversation(UID, cid);
    expect(fs.existsSync(path.dirname(snapshot))).toBe(false);
    expect(fs.existsSync(path.join(APPS_ROOT(), saved.id, 'index.html'))).toBe(false);
  });

  it('sweeps historical orphans only after readable ownership evidence, retaining journals and other accounts', async () => {
    const { savedApps } = await mods();
    const paths = await import('../../../src/main/paths');
    const orphan = path.join(paths.userAppEditsDir(UID), 'orphan');
    const journal = path.join(paths.userAppEditsDir(UID), 'unfinished');
    const keyedOwner = path.join(paths.userAppEditsDir(UID), 'keyed-owner');
    const other = path.join(paths.userAppEditsDir('other-user'), 'orphan');
    for (const dir of [orphan, journal, keyedOwner, other, paths.userAppSaveJournalsDir(UID)]) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(journal, 'save-journal.json'), '{}');
    const keyed = saveJournalFile('saved-app');
    fs.writeFileSync(keyed, JSON.stringify({
      version: 2, appId: 'saved-app', cid: 'keyed-owner', temporary: 'saved-app.tmp-12345678',
      before: '0'.repeat(64), after: '1'.repeat(64),
    }));
    const recycleDir = paths.userRecycleDir(UID);
    fs.mkdirSync(path.join(recycleDir, 'incomplete'), { recursive: true });
    await savedApps.cleanupEditSnapshots(UID);
    expect(fs.existsSync(orphan)).toBe(true);
    fs.rmSync(path.join(recycleDir, 'incomplete'), { recursive: true });
    const index = path.join(paths.userChatsDir(UID), '_index.json');
    fs.mkdirSync(path.dirname(index), { recursive: true });
    fs.writeFileSync(index, '{');
    await savedApps.cleanupEditSnapshots(UID);
    expect(fs.existsSync(orphan)).toBe(true);
    fs.writeFileSync(index, '[]');
    const fsp = await import('node:fs/promises');
    vi.mocked(fsp.rm).mockRejectedValueOnce(Object.assign(new Error('Injected cleanup failure'), { code: 'EACCES' }));
    await savedApps.cleanupEditSnapshots(UID);
    expect(fs.existsSync(orphan)).toBe(true);
    await savedApps.cleanupEditSnapshots(UID);
    expect(fs.existsSync(orphan)).toBe(false);
    expect(fs.existsSync(journal)).toBe(true);
    expect(fs.existsSync(keyedOwner)).toBe(true);
    expect(fs.existsSync(other)).toBe(true);
    fs.rmSync(keyed);
    await savedApps.cleanupEditSnapshots(UID);
    expect(fs.existsSync(keyedOwner)).toBe(false);
  });
});

describe('workspace save identity and recovery', () => {
  it('identifies one physical workspace through a symlink alias', async () => {
    const { savedApps } = await mods();
    const workspace = path.join(tmpDir, 'workspace');
    const root = path.join(workspace, 'app');
    const alias = path.join(workspace, 'alias');
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, 'index.html'), '<h1>Original</h1>');
    fs.symlinkSync(root, alias, 'dir');
    const options = { mode: 'auto' as const, sourceCid: CID, fenceRoots: [workspace] };
    const first = await savedApps.saveFromPath(UID, path.join(root, 'index.html'), options);
    if (!first.ok) throw new Error(first.error);
    fs.writeFileSync(path.join(root, 'index.html'), '<h1>Updated</h1>');
    const second = await savedApps.saveFromPath(UID, path.join(alias, 'index.html'), options);
    if (!second.ok) throw new Error(second.error);
    expect(second.id).toBe(first.id);
    expect(savedApps.listSavedApps(UID)).toHaveLength(1);
  });
  it.each(['app.js', 'style.css', '.'])('keeps the chosen entry when updating through %s', async sibling => {
    const { savedApps } = await mods();
    const workspace = path.join(tmpDir, 'workspace');
    const root = path.join(workspace, 'app');
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, 'game.html'), '<h1>Game main entry</h1>');
    fs.writeFileSync(path.join(root, 'about.html'), '<h1>About this game</h1>');
    fs.writeFileSync(path.join(root, 'app.js'), '// shared logic');
    fs.writeFileSync(path.join(root, 'style.css'), 'body{}');
    const options = { mode: 'auto' as const, sourceCid: CID, fenceRoots: [workspace] };
    const first = await savedApps.saveFromPath(UID, path.join(root, 'game.html'), options);
    if (!first.ok) throw new Error(first.error);
    expect(savedApps.resolveSavedAppIndex(UID, first.id)).toMatchObject({ok:true,absPath:path.join(APPS_ROOT(),first.id,'game.html')});
    const second = await savedApps.saveFromPath(UID, path.join(root, sibling), options);
    expect(second).toMatchObject({ok:true,id:first.id});
    expect(savedApps.resolveSavedAppIndex(UID, first.id)).toMatchObject({ok:true,absPath:path.join(APPS_ROOT(),first.id,'game.html')});
  });
  it('exports and explicitly recovers incompatible workspace data without accepting stale consent', async () => {
    const { savedApps } = await mods();
    const workspace = path.join(tmpDir, 'workspace');
    const root = path.join(workspace, 'app');
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, 'index.html'), '<h1>Original</h1>');
    const definition:any = {version:1,tables:[{id:'notes',name:'notes',fields:[{id:'body',name:'body',type:'string'}],access:{read:['body'],insert:['body']}}]};
    const manifest = path.join(root, 'orkas-app.json');
    fs.writeFileSync(manifest, JSON.stringify({sdkVersion:1,capabilities:['data'],data:definition}));
    const options = { mode: 'auto' as const, sourceCid: CID, fenceRoots: [workspace] };
    const first = await savedApps.saveFromPath(UID, path.join(root, 'index.html'), options);
    if (!first.ok) throw new Error(first.error);
    const key = crypto.createHash('sha256').update(JSON.stringify(['saved',first.id])).digest('hex');
    const file = path.join(tmpDir,UID,'local/web_apps',key,'data.sqlite');
    const {LocalAppData} = await import('../../../src/main/features/web_apps/data');
    const db = new LocalAppData(file,path.join(tmpDir,UID,'local'),definition);
    try { await db.call('data.insert',{table:'notes',values:{body:'KEEP'}}); } finally { await db.close(); }
    const changed = {version:1,tables:[{id:'notes',name:'notes',fields:[],access:{read:[],insert:[]}}]};
    fs.writeFileSync(manifest, JSON.stringify({sdkVersion:1,capabilities:['data'],data:changed}));
    const result = await savedApps.saveFromPath(UID,path.join(root,'index.html'),options);
    expect(result).toEqual({ok:false,error:'app_edit_data_migration'});
    const again = new LocalAppData(file,path.join(tmpDir,UID,'local'),definition);
    try { expect(await again.call('data.query',{table:'notes'})).toEqual({records:[{body:'KEEP'}]}); } finally { await again.close(); }
    const impact = await savedApps.appDataImpact(UID,CID,{rootDir:root});
    if (!impact.ok) throw new Error(impact.error);
    expect(impact).toMatchObject({appId:first.id,records:1});
    const exported = path.join(tmpDir,'export.sqlite');
    expect(await savedApps.exportAppData(UID,CID,{rootDir:root},exported,first.id)).toEqual({ok:true});
    const backup = new LocalAppData(exported,tmpDir,definition);
    try { expect(await backup.call('data.query',{table:'notes'})).toEqual({records:[{body:'KEEP'}]}); } finally { await backup.close(); }
    const recovery = {appId:first.id,clearVersion:impact.version,clearFingerprint:impact.fingerprint};
    for (const invalid of [{...recovery,appId:'different-app'}, {...recovery,clearVersion:impact.version+1}, {...recovery,clearFingerprint:'outdated'}]) {
      expect(await savedApps.saveFromPath(UID,path.join(root,'index.html'),{...options,recovery:invalid})).toMatchObject({ok:false,error:'app_edit_conflict'});
    }
    expect(await savedApps.saveFromPath(UID,path.join(root,'index.html'),{...options,recovery})).toMatchObject({ok:true,id:first.id});
    const cleared = new LocalAppData(file,path.join(tmpDir,UID,'local'),changed);
    try { expect(await cleared.call('internal.inspect',{})).toMatchObject({records:0}); } finally { await cleared.close(); }
    fs.rmSync(path.join(APPS_ROOT(),first.id),{recursive:true});
    expect(await savedApps.saveFromPath(UID,path.join(root,'index.html'),{...options,recovery})).toMatchObject({ok:false,error:'app_edit_conflict'});
    expect(savedApps.listSavedApps(UID)).toHaveLength(0);

  });
});

describe('workspace alias binding compatibility', () => {
  async function fixture() {
    const {savedApps}=await mods();
    const workspace=path.join(tmpDir,'workspace'),root=path.join(workspace,'app'),alias=path.join(workspace,'alias');
    fs.mkdirSync(root,{recursive:true});fs.writeFileSync(path.join(root,'index.html'),'<h1>Original</h1>');
    fs.symlinkSync(root,alias,process.platform==='win32'?'junction':'dir');
    const options={mode:'auto' as const,fenceRoots:[workspace]};
    const save=(dir:string,mode:'auto'|'new'='auto',sourceCid=CID)=>savedApps.saveFromPath(UID,path.join(dir,'index.html'),{...options,mode,sourceCid});
    const binding=(dir:string)=>path.join(tmpDir,UID,'local/app-edits',`source-${crypto.createHash('sha256').update(path.resolve(dir)).digest('hex')}.json`);
    return {savedApps,root,alias,save,binding};
  }
  it('serializes concurrent aliases across tasks and retargets both after an explicit copy',async()=>{
    const {savedApps,root,alias,save}=await fixture();
    const [first,second]=await Promise.all([save(alias),save(root,'auto','another-task')]);
    if(!first.ok||!second.ok)throw new Error('save failed');
    expect(second.id).toBe(first.id);expect(savedApps.listSavedApps(UID)).toHaveLength(1);
    const copy=await save(alias,'new');if(!copy.ok)throw new Error(copy.error);
    fs.writeFileSync(path.join(root,'index.html'),'<h1>Copy revision</h1>');
    expect(await save(root)).toMatchObject({ok:true,id:copy.id});
    expect(fs.readFileSync(path.join(APPS_ROOT(),first.id,'index.html'),'utf8')).toContain('Original');
    expect(fs.readFileSync(path.join(APPS_ROOT(),copy.id,'index.html'),'utf8')).toContain('Copy revision');
    fs.rmSync(path.join(APPS_ROOT(),copy.id),{recursive:true});
    const recreated=await save(alias);if(!recreated.ok)throw new Error(recreated.error);
    expect(recreated.id).not.toBe(first.id);expect(recreated.id).not.toBe(copy.id);
    expect(await save(root)).toMatchObject({ok:true,id:recreated.id});
  });
  it.each(['binding','provenance'])('recovers a legacy alias %s without losing its destination',async evidence=>{
    const {savedApps,root,alias,save,binding}=await fixture();
    const original=await save(alias);if(!original.ok)throw new Error(original.error);
    fs.unlinkSync(binding(fs.realpathSync(root)));
    const metaFile=path.join(APPS_ROOT(),original.id,'__orkas-meta.json');
    const meta=JSON.parse(fs.readFileSync(metaFile,'utf8'));
    meta.sourcePathKey=crypto.createHash('sha256').update(path.resolve(alias)).digest('hex');
    fs.writeFileSync(metaFile,JSON.stringify(meta));
    if(evidence==='binding')fs.writeFileSync(binding(alias),JSON.stringify({version:1,appId:original.id}));
    expect(await save(alias)).toMatchObject({ok:true,id:original.id});
    expect(await save(root)).toMatchObject({ok:true,id:original.id});
    expect(savedApps.listSavedApps(UID)).toHaveLength(1);
  });
  it('refuses conflicting legacy aliases until an explicit copy establishes one destination',async()=>{
    const {savedApps,root,alias,save,binding}=await fixture();
    const a=await save(root),b=await save(alias,'new');if(!a.ok||!b.ok)throw new Error('save failed');
    fs.writeFileSync(binding(fs.realpathSync(root)),JSON.stringify({version:1,appId:a.id}));
    fs.writeFileSync(binding(alias),JSON.stringify({version:1,appId:b.id}));
    expect(await save(alias)).toMatchObject({ok:false,error:'app_edit_target_missing'});
    expect(savedApps.listSavedApps(UID)).toHaveLength(2);
    const chosen=await save(alias,'new');if(!chosen.ok)throw new Error(chosen.error);
    expect(await save(root)).toMatchObject({ok:true,id:chosen.id});
    expect(await save(alias)).toMatchObject({ok:true,id:chosen.id});
  });
  it('rejects a missing or different entry on update and permits a new entry for a copy',async()=>{
    const {savedApps,root}=await fixture();
    fs.writeFileSync(path.join(root,'game.html'),'<title>Game</title>');fs.writeFileSync(path.join(root,'app.js'),'// code');
    const options={mode:'auto' as const,fenceRoots:[path.dirname(root)]};
    const app=await savedApps.saveFromPath(UID,path.join(root,'game.html'),options);if(!app.ok)throw new Error(app.error);
    fs.unlinkSync(path.join(root,'game.html'));
    expect(await savedApps.saveFromPath(UID,path.join(root,'app.js'),options)).toEqual({ok:false,error:'app_edit_entry_missing'});
    expect(savedApps.resolveSavedAppIndex(UID,app.id)).toMatchObject({ok:true,absPath:path.join(APPS_ROOT(),app.id,'game.html')});
    expect(await savedApps.saveFromPath(UID,path.join(root,'index.html'),options)).toEqual({ok:false,error:'app_edit_entry_mismatch'});
    const copy=await savedApps.saveFromPath(UID,root,{...options,mode:'new'});if(!copy.ok)throw new Error(copy.error);
    expect(copy.id).not.toBe(app.id);expect(copy.entry).toBe('index.html');
  });
});
