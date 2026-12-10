/**
 * Trusted document boundary for region questions. A broad local-file preview is
 * not model-read authority. Operations revalidate account/conversation access
 * and the original or durably pinned file version; renderer input never supplies text,
 * crop pixels, model paths or an authoritative source descriptor.
 * This owner does not enqueue work or expose a public IPC/tool surface.
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { WS_ROOT, userRoot, userLocalRoot, projectFilesDir, userRegionQuestionSourcesDir, userRegionQuestionInputsDir } from '../../paths';
import { genId12, safeId, writeJson, writeBytesAtomic } from '../../storage';
import { isPathAllowed } from '../../util/path-sandbox';
import { conversationLayout, chatAttachmentDirForConversation, assertConversationRelocationReady } from '../../util/project-layout';
import { getActiveUserId } from '../users';
import { getConversationMetadata, listProducedPaths } from '../chats';
import { taskDeletions } from '../conversation_deletions';
import { projectExists } from '../projects';
import { getWorkspacePath } from '../user_workspace';
import { readState } from './state';
import { RegionStateError, createDraft, canLocateRegion, type RegionSource, type RegionBatch, type RegionDraft, type Region } from './region-question-state';
import * as store from './region-question-store';
import { readPinnedSource, pinAndCommit, withSnapshotAdmission, collectSourceSnapshots, withSnapshotLifetime } from './region-question-snapshots';
import type { WebContents } from 'electron';
import { imageMetadata } from '../../util/sharp-runtime';
import { previewFormat, previewIdentity, readPreviewGeometry, previewLayoutHash, capturePreviewRegion, type PreviewViewportOrigin } from './region-question-preview';
import { sameWordLayout, type ViewerGeometry } from './region-question-viewer';
import {
  REGION_DOCUMENT_MAX_BYTES, REGION_DOCUMENT_RENDERER, RegionDocumentError,
  renderRegionPdfPage, renderRegionOfficePage, cropRegionPage, regionContentHash,
  type RegionDocumentPage, type RegionRect,
} from './region-question-document';

interface SourceDescriptor { version: 1; source: RegionSource; path: string }
export interface SourceRegionInput { question: string; page: number; rect: RegionRect; pageHash: string; textRange?: {start:number;end:number} }
const MAX_EVIDENCE_BYTES = 16 * 1024 * 1024;
const MAX_DESCRIPTOR_BYTES = 32 * 1024;
function fail(code: string): never { throw new RegionStateError(code); }
function digest(value: string): string { return createHash('sha256').update(value).digest('hex'); }
async function physicalRoots(roots: string[]): Promise<string[]> {
  // Windows TEMP may use an 8.3 alias. Resolve both operands through the same
  // async physical-path owner before the existing sandbox compares them.
  const resolved: string[] = [];
  for (const root of roots) {
    try { resolved.push(await fs.realpath(root)); } catch { /* Missing roots grant nothing. */ }
  }
  return resolved;
}
function owner(userId: string, cid: string): void {
  if (!safeId(userId) || !safeId(cid) || userId.length > 128 || cid.length > 128 || getActiveUserId() !== userId) fail('permission_denied');
  assertConversationRelocationReady(userId, cid);
}
async function conversation(userId: string, cid: string) {
  owner(userId, cid);
  const conv = await getConversationMetadata(userId, cid);
  owner(userId, cid);
  if (!conv) fail('source_unavailable');
  if (conv.project_id && !await projectExists(userId, conv.project_id)) fail('permission_denied');
  owner(userId, cid);
  return conv;
}
async function authorizePath(userId: string, cid: string, target: string): Promise<string> {
  const conv = await conversation(userId, cid);
  if (typeof target !== 'string' || !path.isAbsolute(target) || target.includes('\0')) fail('source_unavailable');
  let real: string;
  try { real = await fs.realpath(target); } catch { return fail('source_unavailable'); }
  // Even a misconfigured workspace or a stale produced-file record must not
  // grant access to another account's app-managed storage.
  if (isPathAllowed(real, await physicalRoots([WS_ROOT]))
    && !isPathAllowed(real, await physicalRoots([userRoot(userId)]))) fail('permission_denied');
  const roots = [getWorkspacePath(userId, conv.project_id, cid, true), chatAttachmentDirForConversation(userId, cid)];
  if (conv.project_id) roots.push(projectFilesDir(userId, conv.project_id));
  const state = await readState(userId, cid, conv.project_id);
  if (state.coding_project_dir && path.isAbsolute(state.coding_project_dir)) roots.push(state.coding_project_dir);
  if (!isPathAllowed(real, await physicalRoots(roots))) {
    const recorded = await listProducedPaths(userId, cid, 2000);
    // Match the recorded entry AND its current real target. A replacement
    // symlink does not inherit the original file's explicit read authority.
    const normalized = path.resolve(target);
    const key = (p: string) => process.platform === 'win32' ? p.toLowerCase() : p;
    if (!recorded.some(p => typeof p === 'string' && key(path.resolve(p)) === key(normalized))
      || key(real) !== key(normalized)) fail('permission_denied');
  }
  owner(userId, cid);
  return real;
}
async function boundedRead(file: string, limit: number, code: string): Promise<Buffer> {
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(file, 'r');
    const before = await handle.stat();
    if (!before.isFile()) fail(code);
    if (before.size > limit) fail('document_limit');
    const data = Buffer.alloc(before.size + 1);
    let length = 0;
    while (length < data.length) {
      const result = await handle.read(data, length, data.length - length, length);
      if (!result.bytesRead) break;
      length += result.bytesRead;
    }
    const after = await handle.stat();
    const current = await fs.stat(file);
    if (length !== before.size || before.size !== after.size || before.mtimeMs !== after.mtimeMs
      || before.ctimeMs !== after.ctimeMs || before.ino !== current.ino || before.dev !== current.dev
      || before.size !== current.size || before.mtimeMs !== current.mtimeMs) fail(code);
    return data.subarray(0, length);
  } catch (error) {
    if (error instanceof RegionStateError) throw error;
    return fail(code);
  } finally { await handle?.close(); }
}
function descriptorFile(userId: string, cid: string, fileId: string): string {
  owner(userId, cid);
  if (!/^[a-f0-9]{64}$/.test(fileId)) fail('source_unavailable');
  return path.join(userRegionQuestionSourcesDir(userId, cid), `${fileId}.json`);
}
function evidenceFile(userId: string, cid: string, imageId: string): string {
  owner(userId, cid);
  if (!safeId(imageId) || imageId.length > 128) fail('invalid_evidence');
  return path.join(conversationLayout(userId, cid).groupDir, 'region-questions', 'evidence', `${imageId}.png`);
}
async function evidenceBytes(userId: string, cid: string, region: Region): Promise<Buffer> {
  const file = evidenceFile(userId, cid, region.evidence.imageId);
  if (!isPathAllowed(file, [conversationLayout(userId, cid).groupDir])) fail('permission_denied');
  const png = await boundedRead(file, MAX_EVIDENCE_BYTES, 'invalid_evidence');
  if (regionContentHash(png) !== region.evidence.imageHash) fail('invalid_evidence');
  owner(userId, cid);
  return png;
}
async function descriptor(userId: string, source: RegionSource): Promise<SourceDescriptor> {
  createDraft(source);
  await conversation(userId, source.conversationId);
  const pin = await readPinnedSource(userId, source, async value => value);
  if (pin) return { version: 1, source, path: pin.originalPath };
  const file = descriptorFile(userId, source.conversationId, source.fileId);
  if (!isPathAllowed(file, [userLocalRoot(userId)])) fail('permission_denied');
  const raw = await boundedRead(file, MAX_DESCRIPTOR_BYTES, 'source_unavailable');
  let d: SourceDescriptor;
  try { d = JSON.parse(raw.toString('utf8')); createDraft(d.source); }
  catch { return fail('invalid_record'); }
  if (d.version !== 1 || typeof d.path !== 'string') fail('invalid_record');
  if (!canLocateRegion(source, d.source)) fail('source_changed');
  owner(userId, source.conversationId);
  return d;
}
async function sourceBytes(userId: string, source: RegionSource): Promise<Buffer> {
  createDraft(source);
  await conversation(userId, source.conversationId);
  const snapshot = await readPinnedSource(userId, source, async pin => {
    if (!pin) return undefined;
    const bytes = await boundedRead(pin.path, REGION_DOCUMENT_MAX_BYTES, 'source_unavailable');
    if (regionContentHash(bytes) !== source.contentHash) fail('source_changed');
    return bytes;
  });
  if (snapshot) {
    await conversation(userId, source.conversationId);
    return snapshot;
  }
  const d = await descriptor(userId, source);
  const real = await authorizePath(userId, source.conversationId, d.path);
  if (real !== d.path || digest(process.platform === 'win32' ? real.toLowerCase() : real) !== source.fileId) fail('source_changed');
  const bytes = await boundedRead(real, REGION_DOCUMENT_MAX_BYTES, 'source_unavailable');
  if (regionContentHash(bytes) !== source.contentHash) fail('source_changed');
  if (await authorizePath(userId, source.conversationId, real) !== real) fail('source_changed');
  return bytes;
}
async function render(source: RegionSource, bytes: Buffer, page: number, signal?: AbortSignal): Promise<RegionDocumentPage> {
  if (source.format === 'preview') fail('region_unlocatable');
  return source.format === 'pdf' ? renderRegionPdfPage(bytes, page, signal) : renderRegionOfficePage(bytes, page, source.format, signal);
}
/** Bind a currently authorized source, never a renderer-created file/version ID. */
export async function openRegionSource(userId: string, cid: string, target: string): Promise<RegionSource> {
  const real = await authorizePath(userId, cid, target);
  const ext = path.extname(real).toLowerCase();
  if (!previewFormat(real) && !['.pdf', '.docx', '.docm', '.pptx', '.pptm'].includes(ext)) fail('unsupported_document');
  const bytes = await boundedRead(real, REGION_DOCUMENT_MAX_BYTES, 'source_unavailable');
  const renderer=previewFormat(real)?'region-native-v1':REGION_DOCUMENT_RENDERER;
  const source: RegionSource = {
    conversationId: cid, fileId: digest(process.platform === 'win32' ? real.toLowerCase() : real),
    contentHash: regionContentHash(bytes), layoutHash: digest(renderer),
    rendererVersion: renderer, format: previewFormat(real) ? 'preview' : ext.slice(1) as RegionSource['format'],
  };
  await authorizePath(userId, cid, real);
  const file = descriptorFile(userId, cid, source.fileId);
  if (!isPathAllowed(file, [userLocalRoot(userId)])) fail('permission_denied');
  await writeJson(file, { version: 1, source, path: real } satisfies SourceDescriptor,
    { shouldCommit: () => getActiveUserId() === userId });
  owner(userId, cid);
  return source;
}
export async function readRegionSourcePage(userId: string, source: RegionSource, page: number, signal?: AbortSignal, viewer?: ViewerGeometry) {
  const raster = await render(source, await sourceBytes(userId, source), page, signal);
  const family = source.format === 'docm' ? 'docx' : source.format === 'xlsm' ? 'xlsx'
    : source.format === 'pptm' ? 'pptx' : source.format;
  if (viewer && (viewer.format !== family || viewer.pageCount !== raster.pageCount
    || (source.format !== 'pdf' && !sameWordLayout(viewer.layout, raster)))) fail('region_unlocatable');
  await sourceBytes(userId, source);
  // No full-page text spans cross the renderer boundary. Page pixels are for
  // selection only, not attachment/model input.
  return { page: raster.page, pageCount: raster.pageCount, width: raster.width, height: raster.height,
    pageHash: raster.pageHash, pngBase64: raster.png.toString('base64'), textExtraction: raster.textExtraction };
}
export async function originalRegionSourcePath(userId: string, source: RegionSource) {
  await sourceBytes(userId, source);
  const pin = await readPinnedSource(userId, source, async value => value);
  if (pin) return pin.path;
  return (await descriptor(userId, source)).path;
}
/** Resolve a history preview back to the version already bound to its saved question. */
export async function sourceForRegionReferencePreview(
  userId: string, cid: string, displayedPath: string,
  reference: { cid: string; batchId: string; regionId: string },
): Promise<RegionSource> {
  await conversation(userId, cid);
  if (reference.cid !== cid || !path.isAbsolute(displayedPath)) fail('source_changed');
  const batch = await store.loadBatch(userId, cid, reference.batchId);
  if (!batch.items.some(item => item.region.id === reference.regionId)) fail('region_unlocatable');
  const sourcePath = await originalRegionSourcePath(userId, batch.source);
  if (path.relative(sourcePath, displayedPath) !== '') fail('source_changed');
  owner(userId, cid);
  return batch.source;
}

/** Read-only native preview grant for exactly one validated pinned document,
 * never its metadata, sibling snapshots, another conversation or mutation roots. */
export async function isRegionSnapshotPreviewPath(userId: string, cid: unknown, target: string): Promise<boolean> {
  if (typeof cid !== 'string' || !safeId(cid)) return false;
  const base = path.join(userRegionQuestionSourcesDir(userId, cid), 'snapshots');
  const relative = path.relative(base, target).split(path.sep);
  if (relative.length !== 2 || !/^[a-f0-9]{64}$/.test(relative[0]) || !/^(?:source\.[a-z0-9]{1,12}|document\.json)$/i.test(relative[1])) return false;
  try {
    await conversation(userId, cid);
    const raw = JSON.parse((await boundedRead(path.join(base, relative[0], 'source.json'), MAX_DESCRIPTOR_BYTES, 'source_unavailable')).toString('utf8'));
    createDraft(raw.source);
    if (raw.source.conversationId !== cid) return false;
    await sourceBytes(userId, raw.source);
    const pin = await readPinnedSource(userId, raw.source, async value => value);
    if (!pin) return false;
    const key = (p: string) => process.platform === 'win32' ? p.toLowerCase() : p;
    return key(path.resolve(pin.path)) === key(path.resolve(target));
  } catch { return false; }
}
export async function loadSourceDraft(userId: string, source: RegionSource): Promise<RegionDraft> {
  await sourceBytes(userId, source);
  const draft = await store.loadDraft(userId, source);
  owner(userId, source.conversationId);
  return draft;
}
export async function saveSourceRegion(userId: string, source: RegionSource, revision: number, input: SourceRegionInput, sender?: WebContents): Promise<RegionDraft> {
  const draft = await loadSourceDraft(userId, source);
  if (draft.revision !== revision) fail('stale_draft');
  if (draft.sealed) fail('draft_sealed');
  if (draft.items.length >= 20) fail('batch_limit');
  if (typeof input?.question !== 'string' || !input.question.trim() || Array.from(input.question).length > 1000) fail('invalid_question');
  await sourceBytes(userId, source);
  let crop: {png:Buffer;imageHash:string;text:string;width:number;height:number;viewportOrigin?:PreviewViewportOrigin;imageState?:{scale:number;tx:number;ty:number};viewport?:{width:number;height:number;zoom:number}};
  if (source.format === 'preview') {
    if (!sender) fail('region_unlocatable');
    await validateSourcePreview(userId,source,sender);
    crop = await capturePreviewRegion(sender,input.page,input.rect,input.pageHash,input.textRange);
  } else {
    if(input.textRange) fail('region_unlocatable');
    const raster = await render(source, await sourceBytes(userId, source), input.page);
    if (raster.pageHash !== input.pageHash) fail('region_unlocatable');
    crop = await cropRegionPage(raster, input.rect);
  }
  await sourceBytes(userId, source);
  const imageId = genId12();
  const file = evidenceFile(userId, source.conversationId, imageId);
  if (!isPathAllowed(file, [conversationLayout(userId, source.conversationId).groupDir])) fail('permission_denied');
  const newFiles: string[] = [];
  const guard = { shouldCommit: () => getActiveUserId() === userId };
  try {
    if (source.format === 'preview') {
      const anchorFile = file + '.json';
      await writeJson(anchorFile, { version: 1, layoutHash: input.pageHash,
        viewportOrigin: crop.viewportOrigin, viewport: crop.viewport, imageState: crop.imageState }, guard);
      newFiles.push(anchorFile);
    }
    await writeBytesAtomic(file, crop.png, guard);
    newFiles.push(file);
    owner(userId, source.conversationId);
    return await store.saveDraftRegion(userId, source, revision, { id: genId12(), page: input.page,
      question: input.question, rect: structuredClone(input.rect), evidence: { imageId, imageHash: crop.imageHash, text: crop.text } });
  } catch (error) {
    await Promise.allSettled(newFiles.map(created => fs.unlink(created)));
    throw error;
  }
}
export async function editSourceRegion(userId: string, source: RegionSource, revision: number, regionId: string, question: string): Promise<RegionDraft> {
  const draft = await loadSourceDraft(userId, source);
  const region = draft.items.find(r => r.id === regionId);
  if (!region) fail('region_not_found');
  return store.saveDraftRegion(userId, source, revision, { ...region, question });
}
export async function deleteSourceRegion(userId: string, source: RegionSource, revision: number, regionId: string): Promise<RegionDraft> {
  await sourceBytes(userId, source);
  // Evidence is retained with the conversation rather than eagerly unlinked:
  // a concurrent seal may have acquired an immutable reference to it.
  return store.deleteDraftRegion(userId, source, revision, regionId);
}
export async function prepareSourceBatch(userId: string, source: RegionSource, revision: number): Promise<RegionBatch> {
  return withSnapshotAdmission(() => preparePinnedBatch(userId, source, revision));
}
async function preparePinnedBatch(userId: string, source: RegionSource, revision: number): Promise<RegionBatch> {
  await conversation(userId, source.conversationId);
  await collectSourceSnapshots(userId, source.conversationId, () => owner(userId, source.conversationId));
  const draft = await loadSourceDraft(userId, source);
  if (draft.sealed) {
    await ensureSnapshot(userId, source);
    return draft.sealed;
  }
  if (draft.revision !== revision) fail('stale_draft');
  const bytes = await sourceBytes(userId, source);
  // At most 20 regions. Render each selected page once; no persistent page
  // cache or whole-document text is introduced into conversation/model storage.
  if (source.format === 'preview') {
    for (const region of draft.items) {await evidenceBytes(userId,source.conversationId,region);await readNativeAnchor(userId,source.conversationId,region);}
  } else for (const page of new Set(draft.items.map(r => r.page))) {
    const raster = await render(source, bytes, page);
    for (const region of draft.items.filter(r => r.page === page)) {
      const crop = await cropRegionPage(raster, region.rect);
      if (crop.imageHash !== region.evidence.imageHash || crop.text !== region.evidence.text) fail('region_unlocatable');
      await evidenceBytes(userId, source.conversationId, region);
    }
  }
  await sourceBytes(userId, source);
  const originalPath = (await descriptor(userId, source)).path;
  return pinAndCommit(userId, source, originalPath, bytes,
    () => owner(userId, source.conversationId),
    () => store.prepareBatch(userId, source, revision));
}
/** Pin pre-protection batches only while their original version is available. */
export async function ensureSourceSnapshot(userId: string, source: RegionSource): Promise<void> {
  return withSnapshotAdmission(() => ensureSnapshot(userId, source));
}
async function ensureSnapshot(userId: string, source: RegionSource): Promise<void> {
  await conversation(userId, source.conversationId);
  const bytes = await sourceBytes(userId, source);
  const d = await descriptor(userId, source);
  await pinAndCommit(userId, source, d.path, bytes,
    () => owner(userId, source.conversationId), async () => {});
}
/** Resolve from durable state, not the caller's mutable batch object. Only this
 * cropped image and region text may be added as new file input by dispatch. */
export async function readSourceRegionEvidence(userId: string, requested: RegionBatch, regionId: string) {
  owner(userId, requested.source.conversationId);
  await assertRegionSourceExecution(userId, requested.source.conversationId);
  const batch = await store.loadBatch(userId, requested.source.conversationId, requested.id);
  await sourceBytes(userId, batch.source);
  const item = batch.items.find(i => i.region.id === regionId);
  if (!item) fail('region_not_found');
  const png = await evidenceBytes(userId, batch.source.conversationId, item.region);
  // Byte identity alone does not prove Word layout identity. Revalidate the
  // actual selection before handing an immutable crop to an execution owner.
  await verifiedLocation(userId, batch, regionId);
  owner(userId, batch.source.conversationId);
  // Native CLI attachment adapters may authorize the containing directory.
  // Give them a dedicated one-crop input root, never the conversation/evidence
  // directory containing other regions, drafts, receipts or the full document.
  const imagePath = path.join(userRegionQuestionInputsDir(userId, batch.source.conversationId),
    batch.id, item.region.id, 'selection.png');
  if (!isPathAllowed(imagePath, [userLocalRoot(userId)])) fail('permission_denied');
  await writeBytesAtomic(imagePath, png, { shouldCommit: () => getActiveUserId() === userId });
  owner(userId, batch.source.conversationId);
  return { png, text: item.region.evidence.text || '', question: item.region.question, regionId: item.region.id,
    imagePath };
}
type NativeAnchor = {version:1;layoutHash:string;viewportOrigin?:PreviewViewportOrigin;viewport?:{width:number;height:number;zoom:number};imageState?:{scale:number;tx:number;ty:number}};
async function readNativeAnchor(userId:string,cid:string,region:Region):Promise<NativeAnchor>{
  const file=evidenceFile(userId,cid,region.evidence.imageId)+'.json';
  if(!isPathAllowed(file,[conversationLayout(userId,cid).groupDir]))fail('permission_denied');
  let value:any;
  try{value=JSON.parse((await boundedRead(file,1024,'invalid_evidence')).toString('utf8'));}catch{fail('invalid_evidence');}
  if(!value||value.version!==1||!/^[a-f0-9]{64}$/.test(value.layoutHash)
    ||Object.keys(value).some(k=>!['version','layoutHash','viewportOrigin','viewport','imageState'].includes(k)))fail('invalid_evidence');
  const o=value.viewportOrigin,v=value.viewport,i=value.imageState;
  for(const key of ['viewportOrigin','viewport','imageState'])if(value[key]!==undefined&&(!value[key]||typeof value[key]!=='object'||Array.isArray(value[key])))fail('invalid_evidence');
  if(o&&(![o.x,o.y].every(n=>Number.isFinite(n)&&Math.abs(n)<=100000)||o.width!==0||o.height!==0))fail('invalid_evidence');
  if(v&&(!Number.isInteger(v.width)||!Number.isInteger(v.height)||v.width<240||v.width>7680||v.height<240||v.height>4320||!Number.isFinite(v.zoom)||v.zoom<.25||v.zoom>5))fail('invalid_evidence');
  if (o?.windowSize !== undefined) {
    const size = o.windowSize;
    if (!size || typeof size !== 'object' || Array.isArray(size)
      || Object.keys(size).some(key => key !== 'width' && key !== 'height')
      || !Number.isInteger(size.width) || size.width < 240 || size.width > 7680
      || !Number.isInteger(size.height) || size.height < 240 || size.height > 4320) fail('invalid_evidence');
  }
  if(i&&(![i.scale,i.tx,i.ty].every(Number.isFinite)||i.scale<.5||i.scale>8||Math.abs(i.tx)>100000||Math.abs(i.ty)>100000))fail('invalid_evidence');
  return value;
}
async function verifiedLocation(userId: string, batch: RegionBatch, regionId: string) {
  const item = batch.items.find(i => i.region.id === regionId);
  if (!item) fail('region_not_found');
  const bytes = await sourceBytes(userId, batch.source);
  if (batch.source.format === 'preview') {
    const png=await evidenceBytes(userId,batch.source.conversationId,item.region);
    const meta = await imageMetadata(png);
    const sidecar=await readNativeAnchor(userId,batch.source.conversationId,item.region);
    const windowSize = sidecar.viewportOrigin?.windowSize;
    // Keep the persisted viewport consumable by earlier releases. Only the
    // current reference IPC includes the additional native window dimensions.
    const viewport = sidecar.viewport && windowSize ? { ...sidecar.viewport, windowSize } : sidecar.viewport;
    return {region:item.region,raster:{page:item.region.page,pageCount:item.region.page,width:meta.width!,height:meta.height!,pageHash:sidecar.layoutHash,png,viewportOrigin:sidecar.viewportOrigin,viewport,imageState:sidecar.imageState}};
  }
  const raster = await render(batch.source, bytes, item.region.page);
  const crop = await cropRegionPage(raster, item.region.rect);
  if (crop.imageHash !== item.region.evidence.imageHash || crop.text !== item.region.evidence.text) fail('region_unlocatable');
  await sourceBytes(userId, batch.source);
  return { raster, region: item.region };
}
/** Return a highlight only after exact current-crop equality. Consumers must
 * present region_unlocatable as an invalid reference, never a nearby fallback. */
export async function locateSourceRegion(userId: string, cid: string, batchId: string, regionId: string) {
  await conversation(userId, cid);
  const batch = await store.loadBatch(userId, cid, batchId);
  const { raster, region } = await verifiedLocation(userId, batch, regionId);
  return { sourceConversationId: cid, source: batch.source, regionId: region.id,
    fileName: path.basename((await descriptor(userId, batch.source)).path),
    ...(batch.source.format==='preview'?{previewViewport:(raster as any).viewport,previewImageState:(raster as any).imageState}:{}),
    rect: region.rect, page: raster.page, pageCount: raster.pageCount,
    width: raster.width, height: raster.height, pageHash: raster.pageHash,
    pngBase64: raster.png.toString('base64') };
}
/** IPC callers may expose only closed error codes, never a raw parser/fs error. */
export async function validateRegionSourceConversation(userId: string, cid: string): Promise<void> {
  await conversation(userId, cid);
}
export async function regionSourceExecutionAllowed(userId: string, cid: string): Promise<boolean> {
  await conversation(userId, cid);
  return true;
}
export async function assertRegionSourceExecution(userId: string, cid: string): Promise<void> {
  if (!await regionSourceExecutionAllowed(userId, cid)) fail('unsupported_source');
}
/** Recovery is restricted to the user's own questions. It deliberately does
 * not read/re-emit the unavailable document's crop, text or absolute path. */
export async function hasSavedRegionQuestions(userId: string, cid: string): Promise<boolean> {
  await conversation(userId, cid);
  const hasDrafts = await store.hasQuestionDrafts(userId, cid, () => owner(userId, cid));
  await conversation(userId, cid);
  return hasDrafts;
}
export async function inspectQuestionDrafts(userId: string, cid: string, fileId?: string) {
  const conv = await conversation(userId, cid);
  const drafts = await store.listQuestionDrafts(userId, cid, fileId, () => owner(userId, cid));
  const result = [];
  for (const draft of drafts) {
    let fileName: string | undefined;
    try {
      const file = descriptorFile(userId, cid, draft.source.fileId);
      if (!isPathAllowed(file, [userLocalRoot(userId)])) fail('permission_denied');
      const d = JSON.parse((await boundedRead(file, MAX_DESCRIPTOR_BYTES, 'source_unavailable')).toString('utf8'));
      if (d.version === 1 && d.source?.fileId === draft.source.fileId
        && d.source?.conversationId === cid && typeof d.path === 'string') fileName = path.basename(d.path);
    } catch { /* A lost descriptor cannot hide the user's own questions. */ }
    result.push({ ...draft, ...(fileName ? { fileName } : {}) });
  }
  await conversation(userId, cid);
  return { conversationTitle: String(conv.title || ''), drafts: result };
}
export async function discardQuestionDraft(userId: string, source: RegionSource, revision: number): Promise<void> {
  await conversation(userId, source.conversationId);
  await store.discardQuestionDraft(userId, source, revision);
  owner(userId, source.conversationId);
  await collectSourceSnapshots(userId, source.conversationId, () => owner(userId, source.conversationId));
}
/** Idle boot recovery is local-only and never dispatches/replays a question.
 * A partial publication is removed only after authoritative retention inventory. */
export async function recoverSourceSnapshots(userId: string, signal?: AbortSignal): Promise<void> {
  if (!safeId(userId) || getActiveUserId() !== userId) fail('permission_denied');
  const parent = path.dirname(userRegionQuestionSourcesDir(userId, 'inventory'));
  let dir: import('node:fs').Dir;
  try { dir = await fs.opendir(parent); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
  let count = 0;
  for await (const entry of dir) {
    if (++count > 5000) fail('source_history_limit');
    if (signal?.aborted || getActiveUserId() !== userId) return;
    if (!entry.isDirectory() || !safeId(entry.name)) continue;
    const cid = entry.name;
    owner(userId, cid);
    if (await getConversationMetadata(userId, cid)) {
      await collectSourceSnapshots(userId, cid, () => owner(userId, cid));
    } else {
      const explicitlyDeleted = async () => {
        const rows = [...(await taskDeletions(userId)).values()].filter(row => row.cid === cid);
        return rows.length > 0 && rows.every(row => !!row.deletedAt);
      };
      // Missing/corrupt/incomplete indexes are not deletion authority. Preserve
      // recovery data unless the existing lifecycle owner has a tombstone.
      if (!await explicitlyDeleted()) continue;
      await withSnapshotLifetime(userId, cid, async () => {
        owner(userId, cid);
        // Revalidate after waiting for an actual read/publication to finish.
        if (await getConversationMetadata(userId, cid) || !await explicitlyDeleted()) return;
        const cache = userRegionQuestionSourcesDir(userId, cid);
        const real = await fs.realpath(cache);
        if (!isPathAllowed(real, [await fs.realpath(userLocalRoot(userId))])) fail('permission_denied');
        owner(userId, cid);
        await fs.rm(cache, { recursive: true, force: true });
      });
    }
  }
}
export function regionSourceErrorCode(error: unknown): string {
  return error instanceof RegionStateError || error instanceof RegionDocumentError ? error.code : 'source_unavailable';
}

export async function validateSourcePreview(userId:string, source:RegionSource, sender:WebContents) {
  const original=await originalRegionSourcePath(userId,source);
  const identity=await previewIdentity(sender);
  const pin = await readPinnedSource(userId, source, async value => value);
  if (pin) {
    // Still-open original previews must match the pinned bytes. History opens
    // the private snapshot; original source deletion does not revoke history.
    if (await fs.realpath(identity.path).catch(() => '') === await fs.realpath(pin.path)) return;
    const current = await authorizePath(userId, source.conversationId, identity.path);
    if (current !== pin.originalPath || regionContentHash(await boundedRead(current, REGION_DOCUMENT_MAX_BYTES, 'source_unavailable')) !== source.contentHash) fail('region_unlocatable');
    return;
  }
  const real=await authorizePath(userId,source.conversationId,identity.path);
  if(real!==original)fail('region_unlocatable');
}
export async function readSourcePreview(userId:string, source:RegionSource, sender:WebContents, page:number) {
  await validateSourcePreview(userId,source,sender);
  const geometry=await readPreviewGeometry(sender,page,false,true);
  const p=geometry.pages.find(p=>p.page===page);if(!p)fail('invalid_page');
  return {page:{page,pageCount:geometry.pageCount,width:p.width,height:p.height,pageHash:previewLayoutHash(geometry),textExtraction:'unavailable'},geometry:{...geometry,layout:undefined}};
}
export async function verifySourcePreviewLocation(userId:string,cid:string,batchId:string,regionId:string,sender:WebContents) {
  const batch=await store.loadBatch(userId,cid,batchId);
  await validateSourcePreview(userId,batch.source,sender);
  const {raster,region}=await verifiedLocation(userId,batch,regionId);
  await readPreviewGeometry(sender,region.page,true,false,(raster as any).viewportOrigin||region.rect);
  const crop=await capturePreviewRegion(sender,region.page,region.rect,raster.pageHash);
  if(crop.imageHash!==region.evidence.imageHash)fail('region_unlocatable');
}
