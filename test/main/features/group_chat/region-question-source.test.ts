import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import sharp from 'sharp';

let root: string;
let active = 'account-a';
let available = true;
let deleted = false;
let project = false;
let projectAvailable = true;
vi.mock('../../../../src/main/features/users', () => ({ getActiveUserId: () => active }));
vi.mock('../../../../src/main/features/chats', () => ({
  getConversationMetadata: async (_uid: string, cid: string) => available && ['chat-a', 'chat-b'].includes(cid)
    ? { conversation_id: cid, ...(project ? { project_id: 'project-a' } : {}) } : null,
  listProducedPaths: async () => [],
}));
vi.mock('../../../../src/main/features/projects', () => ({ projectExists: async () => projectAvailable }));
vi.mock('../../../../src/main/features/conversation_deletions', () => ({
  taskDeletions: async () => deleted ? new Map([['/chat-a', { cid: 'chat-a', deletedAt: '2026-12-03T00:00:00Z' }]]) : new Map(),
}));
vi.mock('../../../../src/main/features/user_workspace', () => ({ getWorkspacePath: () => path.join(root, 'workspace') }));
vi.mock('../../../../src/main/features/group_chat/state', () => ({ readState: async () => ({}) }));
vi.mock(import('../../../../src/main/paths'), async importOriginal => {
  // The image worker still uses the bundled runtime while task data is isolated.
  const { PC_ROOT, runtimeResourcesDir } = await importOriginal();
  return {
    PC_ROOT, runtimeResourcesDir,
    get WS_ROOT() { return root; },
    userRoot: (uid: string) => path.join(root, uid),
    userLocalRoot: (uid: string) => path.join(root, uid, 'local'),
    userRegionQuestionSourcesDir: (uid: string, cid: string) => path.join(root, uid, 'local', 'region-question-sources', cid),
    userRegionQuestionInputsDir: (uid: string, cid: string) => path.join(root, uid, 'local', 'region-question-inputs', cid),
    projectFilesDir: (uid: string, pid: string) => path.join(root, uid, 'projects', pid, 'contexts'),
  };
});
vi.mock('../../../../src/main/util/project-layout', () => ({
  conversationLayout: (uid: string, cid: string) => ({ groupDir: path.join(root, uid, 'groups', cid) }),
  chatAttachmentDirForConversation: (uid: string, cid: string) => path.join(root, uid, 'attachments', cid),
  assertConversationRelocationReady: () => {},
}));

const selection = { x: 0, y: 0, width: .5, height: 1 };
async function api() { return import('../../../../src/main/features/group_chat/region-question-source'); }
async function pdf() {
  const d = await PDFDocument.create();
  const font = await d.embedFont(StandardFonts.Helvetica);
  const p = d.addPage([400, 300]);
  p.drawText('SELECTED_FACT', { x: 20, y: 150, size: 12, font });
  p.drawText('OUTSIDE_CANARY', { x: 220, y: 150, size: 12, font });
  d.addPage([200, 200]).drawText('SECOND_PAGE', { x: 10, y: 100, size: 12, font });
  return Buffer.from(await d.save());
}
let file: string;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'orkas-region-source-'));
  active = 'account-a'; available = true; deleted = false; project = false; projectAvailable = true;
  file = path.join(root, active, 'attachments', 'chat-a', 'source.pdf');
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, await pdf());
});
afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); vi.restoreAllMocks(); });

describe('trusted region source boundary with real PDF and disk (not UI/model)', () => {
  it('can reopen the selected JSON document after its original file disappears', async () => {
    const a = await api();
    const jsonFile = path.join(path.dirname(file), 'settings.json');
    const content = '{"selected":"original value"}';
    await fs.writeFile(jsonFile, content);
    const source = await a.openRegionSource(active, 'chat-a', jsonFile);
    await a.ensureSourceSnapshot(active, source);
    await fs.unlink(jsonFile);
    const pinned = await a.originalRegionSourcePath(active, source);
    expect(await fs.readFile(pinned, 'utf8')).toBe(content);
    expect(await a.isRegionSnapshotPreviewPath(active, 'chat-a', pinned)).toBe(true);
    expect(await a.isRegionSnapshotPreviewPath(active, 'chat-a', path.join(path.dirname(pinned), 'source.json'))).toBe(false);
  });
  it('reopens stable source identity, derives real crop evidence and never trusts caller text or image', async () => {
    const a = await api();
    const source = await a.openRegionSource(active, 'chat-a', file);
    expect(await a.openRegionSource(active, 'chat-a', file)).toEqual(source);
    expect(await a.openRegionSource(active, 'chat-a', await fs.realpath(file))).toEqual(source);
    const page = await a.readRegionSourcePage(active, source, 1);
    expect(page.pageCount).toBe(2);
    expect(JSON.stringify(page)).not.toContain('OUTSIDE_CANARY');
    const draft = await a.saveSourceRegion(active, source, 0, { question: 'Explain the selected fact', page: 1, rect: selection, pageHash: page.pageHash });
    expect(draft.items).toHaveLength(1);
    expect(draft.items[0].evidence.text).toContain('SELECTED_FACT');
    expect(draft.items[0].evidence.text).not.toContain('OUTSIDE_CANARY');
    const prepared = await a.prepareSourceBatch(active, source, draft.revision);
    const evidence = await a.readSourceRegionEvidence(active, prepared, draft.items[0].id);
    expect(evidence.text).toContain('SELECTED_FACT');
    expect(evidence.text).not.toContain('OUTSIDE_CANARY');
    expect(evidence.imagePath).toContain('region-question-inputs');
    expect(await fs.readdir(path.dirname(evidence.imagePath))).toEqual(['selection.png']);
    expect(await fs.readFile(evidence.imagePath)).toEqual(evidence.png);
    expect((await sharp(evidence.png).metadata()).width).toBe(page.width / 2);
    expect((await a.loadSourceDraft(active, source)).sealed?.id).toBe(prepared.id);
    const located = await a.locateSourceRegion(active, 'chat-a', prepared.id, draft.items[0].id);
    expect(located.rect).toEqual(selection);
    expect(located.pageHash).toBe(page.pageHash);
    expect(located.sourceConversationId).toBe('chat-a');
  });
  it('edits/deletes saved questions with stable identities without changing the original bytes', async () => {
    const a = await api(); const bytes = await fs.readFile(file);
    const source = await a.openRegionSource(active, 'chat-a', file);
    const page = await a.readRegionSourcePage(active, source, 1);
    const first = await a.saveSourceRegion(active, source, 0, { question: 'Original?', page: 1, rect: selection, pageHash: page.pageHash });
    const id = first.items[0].id;
    const edited = await a.editSourceRegion(active, source, 1, id, 'Revised?');
    expect(edited.items[0]).toEqual({ ...first.items[0], question: 'Revised?' });
    expect((await a.deleteSourceRegion(active, source, 2, id)).items).toEqual([]);
    expect(await fs.readFile(file)).toEqual(bytes);
  });
  it('keeps one pinned version for a batch, execution and history after original deletion and reopening a replacement', async () => {
    const a = await api(), s = await import('../../../../src/main/features/group_chat/region-question-store');
    const source = await a.openRegionSource(active, 'chat-a', file);
    const original = await fs.readFile(file);
    const page = await a.readRegionSourcePage(active, source, 1);
    const first = await a.saveSourceRegion(active, source, 0, { question: 'First?', page: 1, rect: selection, pageHash: page.pageHash });
    const draft = await a.saveSourceRegion(active, source, 1, { question: 'Second?', page: 1, rect: selection, pageHash: page.pageHash });
    const batch = await a.prepareSourceBatch(active, source, 2);
    await fs.unlink(file);
    const pinnedPath = await a.originalRegionSourcePath(active, source);
    expect(pinnedPath).not.toBe(file);
    expect(await fs.readFile(pinnedPath)).toEqual(original);
    expect(await a.isRegionSnapshotPreviewPath(active, 'chat-a', pinnedPath)).toBe(true);
    const reference = { cid: 'chat-a', batchId: batch.id, regionId: batch.items[0].region.id };
    await expect(a.sourceForRegionReferencePreview(active, 'chat-a', pinnedPath, reference)).resolves.toEqual(source);
    await expect(a.sourceForRegionReferencePreview(active, 'chat-a', file, reference)).rejects.toMatchObject({ code: 'source_changed' });
    await expect(a.sourceForRegionReferencePreview(active, 'chat-a', pinnedPath, { ...reference, cid: 'chat-b' })).rejects.toMatchObject({ code: 'source_changed' });
    await expect(a.sourceForRegionReferencePreview(active, 'chat-a', pinnedPath, { ...reference, regionId: 'missing' })).rejects.toMatchObject({ code: 'region_unlocatable' });
    expect(await a.isRegionSnapshotPreviewPath(active, 'chat-b', pinnedPath)).toBe(false);
    expect(await a.isRegionSnapshotPreviewPath(active, 'chat-a', path.join(path.dirname(pinnedPath), 'source.json'))).toBe(false);
    for (const item of batch.items) {
      const evidence = await a.readSourceRegionEvidence(active, batch, item.region.id);
      expect(evidence.text).toContain('SELECTED_FACT');
      expect(evidence.text).not.toContain('OUTSIDE_CANARY');
      expect(await fs.readdir(path.dirname(evidence.imagePath))).toEqual(['selection.png']);
    }
    await s.updateAcceptance(active, 'chat-a', batch.id, { status: 'accepted', messageId: batch.id });
    await s.claimBatchItem(active, 'chat-a', batch.id, first.items[0].id, 'attempt-one');
    await s.settleBatchItem(active, 'chat-a', batch.id, first.items[0].id, 'attempt-one', { status: 'failed', errorCode: 'provider_error' });
    await s.retryBatchItem(active, 'chat-a', batch.id, first.items[0].id, 'attempt-one');
    await fs.writeFile(file, Buffer.concat([original, Buffer.from('\n%new-version')]));
    const replacement = await a.openRegionSource(active, 'chat-a', file);
    expect(replacement.contentHash).not.toBe(source.contentHash);
    expect((await a.locateSourceRegion(active, 'chat-a', batch.id, draft.items[1].id)).pageHash).toBe(page.pageHash);
    expect((await a.readSourceRegionEvidence(active, await s.loadBatch(active, 'chat-a', batch.id), first.items[0].id)).text).toContain('SELECTED_FACT');
    await fs.writeFile(pinnedPath, 'corrupted snapshot');
    await expect(a.readSourceRegionEvidence(active, batch, first.items[0].id)).rejects.toMatchObject({ code: 'source_changed' });
    expect(await a.isRegionSnapshotPreviewPath(active, 'chat-a', pinnedPath)).toBe(false);
  });
  it('recovers interrupted publications at restart without removing live history, and purges deleted conversations', async () => {
    const a = await api();
    const source = await a.openRegionSource(active, 'chat-a', file);
    const page = await a.readRegionSourcePage(active, source, 1);
    await a.saveSourceRegion(active, source, 0, { question: 'Keep history?', page: 1, rect: selection, pageHash: page.pageHash });
    const batch = await a.prepareSourceBatch(active, source, 1);
    const pinned = await a.originalRegionSourcePath(active, source);
    const pending = path.join(path.dirname(path.dirname(pinned)), 'pending-crashed');
    await fs.mkdir(pending);
    await fs.writeFile(path.join(pending, 'partial'), 'unfinished');
    await fs.unlink(file);
    await a.recoverSourceSnapshots(active);
    await expect(fs.stat(pending)).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await a.locateSourceRegion(active, 'chat-a', batch.id, batch.items[0].region.id)).pageHash).toBe(page.pageHash);
    project = true; projectAvailable = false;
    await expect(a.readSourceRegionEvidence(active, batch, batch.items[0].region.id)).rejects.toMatchObject({ code: 'permission_denied' });
    project = false; available = false;
    await a.recoverSourceSnapshots(active);
    expect(await fs.readFile(pinned)).toBeTruthy();
    deleted = true;
    await a.recoverSourceSnapshots(active);
    await expect(fs.stat(pinned)).rejects.toMatchObject({ code: 'ENOENT' });
  });
  it('rejects another account, source conversation and forged source version without private output', async () => {
    const a = await api(); const source = await a.openRegionSource(active, 'chat-a', file);
    await expect(a.openRegionSource(active, 'chat-b', file)).rejects.toMatchObject({ code: 'permission_denied' });
    await expect(a.readRegionSourcePage(active, { ...source, conversationId: 'chat-b' }, 1)).rejects.toMatchObject({ code: 'source_unavailable' });
    await expect(a.readRegionSourcePage(active, { ...source, contentHash: 'f'.repeat(64) }, 1)).rejects.toMatchObject({ code: 'source_changed' });
    active = 'account-b';
    await expect(a.loadSourceDraft(active, source)).rejects.toMatchObject({ code: 'source_unavailable' });
    await expect(a.loadSourceDraft('account-a', source)).rejects.toMatchObject({ code: 'permission_denied' });
  });
  it('stops before saving or preparing when file bytes are replaced, removed or project access is revoked', async () => {
    const a = await api(); const source = await a.openRegionSource(active, 'chat-a', file);
    const page = await a.readRegionSourcePage(active, source, 1);
    await a.saveSourceRegion(active, source, 0, { question: 'Original?', page: 1, rect: selection, pageHash: page.pageHash });
    await fs.writeFile(file, Buffer.concat([await fs.readFile(file), Buffer.from('\n%changed')]));
    await expect(a.prepareSourceBatch(active, source, 1)).rejects.toMatchObject({ code: 'source_changed' });
    await fs.unlink(file);
    await expect(a.readRegionSourcePage(active, source, 1)).rejects.toMatchObject({ code: 'source_unavailable' });
    project = true; projectAvailable = false;
    await expect(a.openRegionSource(active, 'chat-a', file)).rejects.toMatchObject({ code: 'permission_denied' });
  });
  it('rejects missing sources, unsupported formats and stale page rasters without creating drafts', async () => {
    const a = await api();
    available = false;
    await expect(a.openRegionSource(active, 'chat-a', file)).rejects.toMatchObject({ code: 'source_unavailable' });
    available = true;
    const source = await a.openRegionSource(active, 'chat-a', file);
    await expect(a.saveSourceRegion(active, source, 0, { question: 'Question', page: 1, rect: selection, pageHash: 'f'.repeat(64) })).rejects.toMatchObject({ code: 'region_unlocatable' });
    expect((await a.loadSourceDraft(active, source)).items).toEqual([]);
    const oldDoc = file.replace(/pdf$/, 'doc'); await fs.writeFile(oldDoc, 'legacy Word');
    await expect(a.openRegionSource(active, 'chat-a', oldDoc)).rejects.toMatchObject({ code: 'unsupported_document' });
  });
  it('refuses substituted evidence rather than forwarding it as trusted model input', async () => {
    const a = await api(); const source = await a.openRegionSource(active, 'chat-a', file);
    const page = await a.readRegionSourcePage(active, source, 1);
    const draft = await a.saveSourceRegion(active, source, 0, { question: 'Question?', page: 1, rect: selection, pageHash: page.pageHash });
    const batch = await a.prepareSourceBatch(active, source, 1);
    const evidenceFile = path.join(root, active, 'groups', 'chat-a', 'region-questions', 'evidence', `${draft.items[0].evidence.imageId}.png`);
    await fs.writeFile(evidenceFile, await sharp({ create: { width: 4, height: 4, channels: 3, background: 'red' } }).png().toBuffer());
    await expect(a.readSourceRegionEvidence(active, batch, draft.items[0].id)).rejects.toMatchObject({ code: 'invalid_evidence' });
  });
  it('preserves the entire draft when any selected evidence file is lost before batch preparation', async () => {
    const a = await api(); const source = await a.openRegionSource(active, 'chat-a', file);
    const page = await a.readRegionSourcePage(active, source, 1);
    const first = await a.saveSourceRegion(active, source, 0, { question: 'First?', page: 1, rect: selection, pageHash: page.pageHash });
    const second = await a.saveSourceRegion(active, source, 1, { question: 'Second?', page: 1, rect: selection, pageHash: page.pageHash });
    await fs.unlink(path.join(root, active, 'groups', 'chat-a', 'region-questions', 'evidence', `${first.items[0].evidence.imageId}.png`));
    await expect(a.prepareSourceBatch(active, source, 2).then(() => 'unexpected_batch')).rejects.toMatchObject({ code: 'invalid_evidence' });
    expect((await a.loadSourceDraft(active, source))).toEqual(second);
  });
  it('blocks source disappearance after rendering before persisting a selection', async () => {
    const a = await api(); const source = await a.openRegionSource(active, 'chat-a', file);
    const page = await a.readRegionSourcePage(active, source, 1);
    const document = await import('../../../../src/main/features/group_chat/region-question-document');
    const crop = document.cropRegionPage;
    vi.spyOn(document, 'cropRegionPage').mockImplementation(async (...args) => { const result = await crop(...args); available = false; return result; });
    await expect(a.saveSourceRegion(active, source, 0, { question: 'Question?', page: 1, rect: selection, pageHash: page.pageHash })).rejects.toMatchObject({ code: 'source_unavailable' });
    available = true;
    expect((await a.loadSourceDraft(active, source)).items).toEqual([]);
  });
  it('refuses changed layout pixels for both reference highlights and future execution input', async () => {
    const a = await api(); const source = await a.openRegionSource(active, 'chat-a', file);
    const page = await a.readRegionSourcePage(active, source, 1);
    const draft = await a.saveSourceRegion(active, source, 0, { question: 'Question?', page: 1, rect: selection, pageHash: page.pageHash });
    const batch = await a.prepareSourceBatch(active, source, 1);
    const document = await import('../../../../src/main/features/group_chat/region-question-document');
    const crop = document.cropRegionPage;
    vi.spyOn(document, 'cropRegionPage').mockImplementation(async (...args) => ({ ...await crop(...args), imageHash: 'f'.repeat(64) }));
    await expect(a.readSourceRegionEvidence(active, batch, draft.items[0].id).then(() => 'unexpected_evidence')).rejects.toMatchObject({ code: 'region_unlocatable' });
    await expect(a.locateSourceRegion(active, 'chat-a', batch.id, draft.items[0].id)).rejects.toMatchObject({ code: 'region_unlocatable' });
    const store = await import('../../../../src/main/features/group_chat/region-question-store');
    expect(await store.loadBatch(active, 'chat-a', batch.id)).toEqual(batch);
  });
  it('does not expose a finished page after an account switch during the real render', async () => {
    const a = await api(); const source = await a.openRegionSource(active, 'chat-a', file);
    const document = await import('../../../../src/main/features/group_chat/region-question-document');
    const render = document.renderRegionPdfPage;
    vi.spyOn(document, 'renderRegionPdfPage').mockImplementation(async (...args) => { const page = await render(...args); active = 'account-b'; return page; });
    await expect(a.readRegionSourcePage('account-a', source, 1)).rejects.toMatchObject({ code: 'permission_denied' });
  });
  it('does not use a caller-edited batch to rewrite a sealed question or image', async () => {
    const a = await api(); const source = await a.openRegionSource(active, 'chat-a', file);
    const page = await a.readRegionSourcePage(active, source, 1);
    const draft = await a.saveSourceRegion(active, source, 0, { question: 'Immutable question?', page: 1, rect: selection, pageHash: page.pageHash });
    const batch = await a.prepareSourceBatch(active, source, 1);
    const forged = structuredClone(batch);
    forged.items[0].region.question = 'Injected question';
    forged.items[0].region.evidence.text = 'OUTSIDE_CANARY';
    const result = await a.readSourceRegionEvidence(active, forged, draft.items[0].id);
    expect(result.question).toBe('Immutable question?');
    expect(result.text).not.toContain('OUTSIDE_CANARY');
  });
});

it('binds native preview evidence to the authorized displayed file and never accepts pixels from an ordinary save caller', async () => {
  const a=await api();
  file=path.join(path.dirname(file),'source.md');await fs.writeFile(file,'# Native source\nSELECTED_FACT\n');
  const source=await a.openRegionSource(active,'chat-a',file);
  expect(source.format).toBe('preview');
  const g={format:'preview',rotation:0,pageCount:1,clip:{x:0,y:0,width:200,height:200},pages:[{page:1,x:0,y:0,width:200,height:200}],layout:{width:200,height:200,spans:[{text:'SELECTED_FACT',x:.1,y:.1,width:.2,height:.1},{text:'OUTSIDE_CANARY',x:.8,y:.8,width:.1,height:.1}]}};
  const png=await sharp({create:{width:100,height:100,channels:4,background:'#ddeeff'}}).png().toBuffer();
  let shown=file;
  const sender={executeJavaScript:vi.fn(async script=>script.includes('_viewerCurrentPath')?{path:shown,viewport:{width:400,height:400}}:undefined),mainFrame:{executeJavaScript:vi.fn(async()=>g)},capturePage:vi.fn(async()=>({resize:()=>({toPNG:()=>png})})),isDestroyed:()=>false} as any;
  const page=await a.readSourcePreview(active,source,sender,1);
  const input={page:1,pageHash:page.page.pageHash,question:'Native selected pixels?',rect:{x:0,y:0,width:.5,height:.5}};
  await expect(a.saveSourceRegion(active,source,0,input)).rejects.toMatchObject({code:'region_unlocatable'});
  shown=path.join(path.dirname(file),'other.md');await fs.writeFile(shown,'Other authorized file');
  await expect(a.saveSourceRegion(active,source,0,input,sender)).rejects.toMatchObject({code:'region_unlocatable'});
  expect(sender.capturePage).not.toHaveBeenCalled();
  shown=file;
  const store = await import('../../../../src/main/features/group_chat/region-question-store');
  vi.spyOn(store, 'saveDraftRegion').mockRejectedValueOnce(new Error('draft write unavailable'));
  await expect(a.saveSourceRegion(active,source,0,input,sender)).rejects.toThrow('draft write unavailable');
  const evidenceDir = path.join(root, active, 'groups', 'chat-a', 'region-questions', 'evidence');
  expect(await fs.readdir(evidenceDir)).toEqual([]);
  const draft=await a.saveSourceRegion(active,source,0,input,sender);
  expect(draft.items[0].evidence.text).toBe('SELECTED_FACT');
  const anchorFile=path.join(root,active,'groups','chat-a','region-questions','evidence',draft.items[0].evidence.imageId+'.png.json');
  const anchor=await fs.readFile(anchorFile);await fs.writeFile(anchorFile,'{}');
  await expect(a.prepareSourceBatch(active,source,draft.revision)).rejects.toMatchObject({code:'invalid_evidence'});
  expect((await a.loadSourceDraft(active,source)).items).toEqual(draft.items);
  await fs.writeFile(anchorFile,anchor);
  const batch=await a.prepareSourceBatch(active,source,draft.revision);
  const evidence=await a.readSourceRegionEvidence(active,batch,draft.items[0].id);
  expect(evidence.png).toEqual(png);expect(evidence.text).not.toContain('OUTSIDE_CANARY');
  await fs.writeFile(file,'Replaced source');
  expect((await a.readSourceRegionEvidence(active,batch,draft.items[0].id)).png).toEqual(png);
});
