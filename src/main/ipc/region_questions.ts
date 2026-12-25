import { z } from 'zod';
import type { WebContents } from 'electron';
import * as source from '../features/group_chat/region-question-source';
import * as session from '../features/group_chat/region-question-session';
import * as store from '../features/group_chat/region-question-store';
import { createLogger } from '../logger';
import { getActiveUserId } from '../features/users';
import { readViewerGeometry } from '../features/group_chat/region-question-viewer';

const log = createLogger('region-questions');
const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const boundSource = z.object({ conversationId: id, fileId: id, contentHash: hash,
  layoutHash: hash, format: z.enum(['pdf', 'docx', 'docm', 'xlsx', 'xlsm', 'pptx', 'pptm', 'preview']), rendererVersion: id }).strict();
const rect = z.object({ x: z.number().finite(), y: z.number().finite(), width: z.number().finite(), height: z.number().finite() }).strict();
const request = z.object({ action: z.enum(['open', 'page', 'draft', 'save', 'edit', 'delete', 'submit', 'batch', 'batch_status', 'resume', 'retry', 'locate', 'return', 'has_drafts', 'manage', 'discard', 'abandon', 'view_geometry', 'view_page', 'view_scroll', 'view_source', 'view_wheel', 'view_verify']),
  cid: id.optional(), path: z.string().min(1).max(8192).optional(), source: boundSource.optional(),
  page: z.number().int().min(1).max(250).optional(), revision: z.number().int().nonnegative().optional(),
  regionId: id.optional(), batchId: id.optional(), failedAttemptId: id.optional(), question: z.string().max(4000).optional(),
  pageHash: hash.optional(), rect: rect.optional(),
  textRange: z.object({ start: z.number().int().min(0).max(500000), end: z.number().int().min(1).max(500000) }).strict().optional(),
  dx: z.number().finite().min(-10000).max(10000).optional(), dy: z.number().finite().min(-10000).max(10000).optional(),
  ctrl: z.boolean().optional(), meta: z.boolean().optional() }).strict();
function required<T>(value: T | undefined): T { if (value === undefined) throw new Error('Invalid region request'); return value; }
async function executeRequest(payload: unknown, ctx: { userId: string; sender: WebContents }) {
    let action: z.infer<typeof request>['action'] | 'invalid' = 'invalid';
    try {
      const p = request.parse(payload), uid = ctx.userId;
      action = p.action;
      switch (p.action) {
        case 'view_wheel': {
          const zoom = !!(p.ctrl || p.meta);
          const geometry = await readViewerGeometry(ctx.sender, undefined, false, false,
            { dx: required(p.dx), dy: required(p.dy), zoom });
          if (geometry.format !== 'pdf' && zoom) ctx.sender.setZoomFactor(Math.max(.25,
            Math.min(5, ctx.sender.getZoomFactor() * Math.exp(-required(p.dy)/300))));
          return {};
        }
        case 'view_source': return { path: await source.originalRegionSourcePath(uid, required(p.source)) };
        case 'view_geometry':
        case 'view_scroll': {
          // Geometry grants no document/model authority. Save and locate still
          // revalidate through the source owner.
          const geometry = await readViewerGeometry(ctx.sender, p.page, p.action === 'view_scroll');
          return { geometry: { ...geometry, layout: undefined } };
        }
        case 'view_verify': {
          await source.verifySourcePreviewLocation(uid,required(p.cid),required(p.batchId),required(p.regionId),ctx.sender);return {};
        }
        case 'view_page': {
          const s = required(p.source), n = required(p.page);
          if(s.format==='preview')return await source.readSourcePreview(uid,s,ctx.sender,n);
          const geometry = await readViewerGeometry(ctx.sender, n, false, s.format !== 'pdf', undefined, true);
          const page = await source.readRegionSourcePage(uid, s, n, undefined, geometry);
          return { page: { ...page, pngBase64: undefined }, geometry: { ...geometry, layout: undefined } };
        }
        case 'has_drafts': return { hasDrafts: await source.hasSavedRegionQuestions(uid, required(p.cid)) };
        case 'manage': {
          const cid = p.source?.conversationId || required(p.cid);
          if (p.cid && p.cid !== cid) throw new Error('Invalid region source');
          const info = await source.inspectQuestionDrafts(uid, cid, p.source?.fileId);
          return { ...info, drafts: info.drafts.map(d => ({ ...d,
            canAbandon: !!d.batchId && !d.cancelled && session.canAbandonSourceBatch(uid, cid, d.batchId),
            canResume: !!d.batchId && d.resumable && session.canAbandonSourceBatch(uid, cid, d.batchId) })) };
        }
        case 'discard':
          await source.discardQuestionDraft(uid, required(p.source), required(p.revision));
          return {};
        case 'abandon': {
          const cid = required(p.cid);
          await source.validateRegionSourceConversation(uid, cid);
          const batch = await store.loadBatch(uid, cid, required(p.batchId));
          await session.abandonSourceBatch(uid, batch.source, batch.id);
          return { cancelled: true };
        }
        case 'return': await source.validateRegionSourceConversation(uid, required(p.cid)); return {};
        case 'open': {
          const s = await source.openRegionSource(uid, required(p.cid), required(p.path));
          if(s.format==='preview')await source.validateSourcePreview(uid,s,ctx.sender);
          return { source: s, draft: await source.loadSourceDraft(uid, s),
            executionAllowed: await source.regionSourceExecutionAllowed(uid, s.conversationId) };
        }
        case 'page': {
          const page = await source.readRegionSourcePage(uid, required(p.source), required(p.page));
          return { page, state: await session.sourceSessionState(uid, required(p.source), p.page, page) };
        }
        case 'draft': return { draft: await source.loadSourceDraft(uid, required(p.source)),
          state: await session.sourceSessionState(uid, required(p.source), p.page),
          executionAllowed: await source.regionSourceExecutionAllowed(uid, required(p.source).conversationId) };
        case 'save': return { draft: await source.saveSourceRegion(uid, required(p.source), required(p.revision), {
          page: required(p.page), pageHash: required(p.pageHash), question: required(p.question), rect: required(p.rect),
          ...(p.textRange ? { textRange:p.textRange } : {}) }, ctx.sender) };
        case 'edit': return { draft: await source.editSourceRegion(uid, required(p.source), required(p.revision), required(p.regionId), required(p.question)) };
        case 'delete': return { draft: await source.deleteSourceRegion(uid, required(p.source), required(p.revision), required(p.regionId)) };
        case 'submit': return { batch: await session.submitSourceRegions(uid, required(p.source), required(p.revision)) };
        case 'batch':
        case 'batch_status':
        case 'resume':
        case 'retry': {
          // Derive the source from durable state, never from caller-provided
          // questions, hashes, rectangles, result text or recipients.
          await source.validateRegionSourceConversation(uid, required(p.cid));
          const batch = await store.loadBatch(uid, required(p.cid), required(p.batchId));
          if (p.action === 'batch') return await session.inspectSourceBatchView(uid, batch.source, batch.id);
          if (p.action === 'batch_status') return await session.inspectSourceBatchStatus(uid, batch.source, batch.id);
          return { batch: p.action === 'resume' ? await session.resumeSourceBatch(uid, batch.source, batch.id)
              : await session.retrySourceBatchItem(uid, batch.source, batch.id, required(p.regionId), required(p.failedAttemptId)) };
        }
        case 'locate': return { location: await source.locateSourceRegion(uid, required(p.cid), required(p.batchId), required(p.regionId)) };
      }
    } catch (error) {
      const code = source.regionSourceErrorCode(error);
      const native = (error as { code?: unknown })?.code;
      const nativeCode = typeof native === 'string' && ['EPERM','EACCES','EBUSY','ENOENT','ENOTEMPTY'].includes(native) ? native : undefined;
      log.info('region request unavailable', { action, code, ...(nativeCode ? { native_code: nativeCode } : {}) });
      return { ok: false, code };
    }
}
export const invokeHandlers = {
  'regionQuestions.call': async (payload: unknown, ctx: { userId: string; sender: WebContents }) => {
    if (getActiveUserId() !== ctx.userId) return { ok: false, code: 'permission_denied' };
    const result = await executeRequest(payload, ctx);
    // Account changes can race any awaited owner call. Never deliver the old
    // account's private result into the new account's renderer.
    if (getActiveUserId() !== ctx.userId) return { ok: false, code: 'permission_denied' };
    return result;
  },
};
