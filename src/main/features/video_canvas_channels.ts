/** Local desktop handlers for the conversation's VideoStudio canvas.
 *
 * Edit-conflict check (decision I3; on both hosts since 2026-12-22): `read` returns a content
 * revision per production, and a request that carries it as `base_revision` is refused with
 * `changed` when the production moved on.
 */

import * as chats from './chats';
import * as videoCanvas from './video_canvas';
import * as videoCanvasJobs from './video_canvas_jobs';
import { readDirectionSnapshot } from './video_shot_plan';
import { awaitsStoryboard, canvasReviewRoute, updateCanvasReview } from './video_production_budget';
import { safeId } from '../storage';

export interface VideoCanvasChannelHost {
  /** True while the conversation's Agent may still change the work. */
  isBusy(uid: string, cid: string): boolean;
  getConversation?: typeof chats.getConversation;
  getConversationMetadata?: typeof chats.getConversationMetadata;
}

export interface VideoCanvasChannelContext {
  userId: string;
  signal?: AbortSignal;
}

type Payload = Record<string, any>;
export type VideoCanvasChannel = (payload: Payload, ctx: VideoCanvasChannelContext) => Promise<unknown>;

export const VIDEO_CANVAS_CHANNELS = [
  'videoCanvas.read', 'videoCanvas.layout', 'videoCanvas.edit', 'videoCanvas.render',
  'videoCanvas.resolveDelivery', 'videoCanvas.voices', 'videoCanvas.redoOptions', 'videoCanvas.quoteRedo',
  'videoCanvas.redo', 'videoCanvas.draft', 'videoCanvas.draftOptions', 'videoCanvas.quoteDraft',
  'videoCanvas.generateDraft', 'videoCanvas.review',
] as const;

/** Content hash of a production's editable state; changes whenever any of it changes. */
export const productionRevision = videoCanvas.productionRevision;

export function createVideoCanvasChannels(host: VideoCanvasChannelHost): Record<(typeof VIDEO_CANVAS_CHANNELS)[number], VideoCanvasChannel> {
  const getConversation = host.getConversation ?? chats.getConversation;
  const getConversationMetadata = host.getConversationMetadata ?? chats.getConversationMetadata;
  const busy = (uid: string, cid: string) => host.isBusy(uid, cid);
  // Serializes the revision check with the write it guards, per production.
  const writing = new Map<string, Promise<unknown>>();

  async function jobContext(uid: string, cid: string, dir: unknown): Promise<videoCanvasJobs.VideoCanvasJobContext> {
    const conversation = await getConversationMetadata(uid, cid);
    return {
      uid,
      cid,
      dir: String(dir ?? ''),
      ...(conversation?.project_id ? { projectId: conversation.project_id } : {}),
      ...(conversation?.title ? { conversationTitle: conversation.title } : {}),
    };
  }

  function requireCid(cid: unknown): asserts cid is string {
    if (!safeId(cid)) throw new Error('invalid cid');
  }

  async function guarded<T>(uid: string, cid: string, dir: unknown, base: unknown, write: () => Promise<T>): Promise<T | videoCanvas.VideoCanvasRefusal> {
    if (base === undefined) return write();
    if (typeof base !== 'string') return { ok: false, code: 'invalid' } as videoCanvas.VideoCanvasRefusal;
    const located = await videoCanvas.locateProduction(uid, cid, dir);
    if (!located) return { ok: false, code: 'not_found' } as videoCanvas.VideoCanvasRefusal;
    const key = `${uid}\0${located.productionAbs}`;
    const previous = writing.get(key) ?? Promise.resolve();
    const turn = previous.catch(() => undefined).then(async () => {
      if (await productionRevision(located.productionAbs) !== base) {
        return { ok: false, code: 'changed' } as videoCanvas.VideoCanvasRefusal;
      }
      const result = await write();
      // The caller's next request starts from what this one left, without reading everything again.
      return (result as { ok?: boolean } | null)?.ok === true
        ? { ...result, production_revision: await productionRevision(located.productionAbs) } : result;
    });
    writing.set(key, turn);
    try {
      return await turn;
    } finally {
      if (writing.get(key) === turn) writing.delete(key);
    }
  }

  const channels: Record<(typeof VIDEO_CANVAS_CHANNELS)[number], VideoCanvasChannel> = {
    'videoCanvas.review': async ({ cid, dir, video, revision, action, route }, { userId }) => {
      requireCid(cid);
      if (typeof video !== 'string' || typeof revision !== 'string' || !['models', 'select', 'approve'].includes(action)
        || !videoCanvasJobs.conversationUsesVideoStudio(await getConversation(userId, cid))) return { ok: false, code: 'invalid' };
      const located = await videoCanvas.locateProduction(userId, cid, dir);
      if (!located) return { ok: false, code: 'not_found' };
      const root = located.productionAbs;
      const snapshot = await readDirectionSnapshot(root, video).catch(() => undefined);
      if (!snapshot || snapshot.revision !== revision || snapshot.data.next !== 'review' || snapshot.data.output !== 'video') {
        return { ok: false, code: 'changed' };
      }
      const key = { userId, scope: cid, root, video, revision };
      const disabled = snapshot.data.production?.video === 'off';
      const models = disabled ? [] : await videoCanvasJobs.reviewModels();
      if (action === 'models') return { ok: true, models, disabled, route: await canvasReviewRoute(key) ?? '' };
      if (busy(userId, cid)) return { ok: false, code: 'busy' };
      const selected = models.find(entry => entry.id === route);
      if (route !== '' && !selected) return { ok: false, code: 'changed' };
      const ok = await updateCanvasReview({ ...key, route, ...(selected ? { model: selected.name } : {}) }, action);
      return ok ? { ok, route } : { ok, code: 'changed' };
    },
    'videoCanvas.read': async ({ cid }, ctx) => {
      requireCid(cid);
      const isBusy = busy(ctx.userId, cid);
      const videoStudio = videoCanvasJobs.conversationUsesVideoStudio(await getConversation(ctx.userId, cid));
      // Workspace folders are named lazily and can repeat between conversations that have
      // produced nothing yet, so a chat that never used VideoStudio must not list what is in
      // its folder. Nor should opening one take it a folder name.
      // Each production carries the revision of the files its cards were read from.
      const productions = videoStudio
        ? await videoCanvas.readVideoCanvasProductions(ctx.userId, cid) : [];
      for (const production of productions) {
        const waiting = production.videos.filter(video => video.board?.next === 'review' && video.board.output === 'video');
        const located = waiting.length ? await videoCanvas.locateProduction(ctx.userId, cid, production.dir) : null;
        for (const video of waiting) {
          video.board!.confirm = !!located && await awaitsStoryboard({ userId: ctx.userId, scope: cid, root: located.productionAbs, video: video.id });
        }
      }
      return {
        ok: true,
        busy: isBusy,
        productions,
        jobs: videoCanvasJobs.videoCanvasJobs(ctx.userId, cid, { busy: isBusy }),
        video_studio: videoStudio,
      };
    },
    'videoCanvas.layout': async ({ cid, dir, cards, base_revision }, ctx) => {
      requireCid(cid);
      return guarded(ctx.userId, cid, dir, base_revision,
        () => videoCanvas.saveVideoCanvasLayout({ uid: ctx.userId, cid, dir, cards }));
    },
    'videoCanvas.edit': async ({ cid, dir, edit, base_revision }, ctx) => {
      requireCid(cid);
      return guarded(ctx.userId, cid, dir, base_revision, async () => {
        const result = await videoCanvas.applyVideoCanvasEdit({ uid: ctx.userId, cid, dir, busy: busy(ctx.userId, cid), edit });
        // A change waits for the user's Update, and an update in progress no longer matches it.
        if (result.ok === true && result.changed_videos.length) {
          const job = await jobContext(ctx.userId, cid, dir);
          for (const video of result.changed_videos) videoCanvasJobs.stopVideoCanvasRender(job, video);
        }
        return result;
      });
    },
    'videoCanvas.render': async ({ cid, dir, video }, ctx) => {
      requireCid(cid);
      if (busy(ctx.userId, cid)) return { ok: false, code: 'busy' };
      const job = await jobContext(ctx.userId, cid, dir);
      return videoCanvasJobs.updateVideoCanvasVideo(job, String(video), async () => {
        const latest = await getConversation(ctx.userId, cid);
        return videoCanvasJobs.conversationUsesVideoStudio(latest) &&
          (latest?.project_id || undefined) === job.projectId && !busy(ctx.userId, cid);
      });
    },
    'videoCanvas.resolveDelivery': async ({ cid, dir, video, reviewId, decision }, ctx) => {
      requireCid(cid);
      const job = await jobContext(ctx.userId, cid, dir);
      return videoCanvasJobs.resolveVideoCanvasDelivery(job, String(video), reviewId, decision,
        () => busy(ctx.userId, cid));
    },
    'videoCanvas.voices': async ({ cid, dir, video }, ctx) => {
      requireCid(cid);
      return videoCanvas.readVideoCanvasVoices(ctx.userId, cid, dir, video);
    },
    'videoCanvas.redoOptions': async ({ cid, dir, asset, inputs, settings }, ctx) => {
      requireCid(cid);
      return videoCanvasJobs.videoCanvasRedoOptions(await jobContext(ctx.userId, cid, dir), asset, inputs, settings);
    },
    'videoCanvas.quoteRedo': async ({ cid, dir, asset, choice, inputs, settings }, ctx) => {
      requireCid(cid);
      return videoCanvasJobs.quoteVideoCanvasRedo(await jobContext(ctx.userId, cid, dir), asset, choice, inputs, settings);
    },
    'videoCanvas.redo': async ({ cid, dir, asset, prompt, choice, inputs, settings }, ctx) => {
      requireCid(cid);
      return videoCanvasJobs.startVideoCanvasRedo({
        ctx: await jobContext(ctx.userId, cid, dir),
        asset,
        prompt,
        choice,
        inputs,
        settings,
        isBusy: () => busy(ctx.userId, cid),
      });
    },
    // A new shot drawn from footage lives on the canvas until the user generates it (2026-11-10).
    'videoCanvas.draft': async ({ cid, dir, change, base_revision }, ctx) => {
      requireCid(cid);
      return guarded(ctx.userId, cid, dir, base_revision,
        () => videoCanvas.applyVideoCanvasDraftChange({ uid: ctx.userId, cid, dir, change }));
    },
    'videoCanvas.draftOptions': async ({ cid, dir, id }, ctx) => {
      requireCid(cid);
      return videoCanvasJobs.videoCanvasDraftOptions(await jobContext(ctx.userId, cid, dir), id);
    },
    'videoCanvas.quoteDraft': async ({ cid, dir, id }, ctx) => {
      requireCid(cid);
      return videoCanvasJobs.quoteVideoCanvasDraft(await jobContext(ctx.userId, cid, dir), id);
    },
    'videoCanvas.generateDraft': async ({ cid, dir, id }, ctx) => {
      requireCid(cid);
      return videoCanvasJobs.startVideoCanvasDraft({
        ctx: await jobContext(ctx.userId, cid, dir),
        id,
        isBusy: () => busy(ctx.userId, cid),
      });
    },
  };
  // Check the same production before a configured provider call. Legacy clients omit the revision.
  for (const name of ['videoCanvas.quoteRedo', 'videoCanvas.quoteDraft', 'videoCanvas.redo',
    'videoCanvas.generateDraft', 'videoCanvas.render'] as const) {
    const run = channels[name];
    channels[name] = (payload, ctx) => {
      requireCid(payload.cid);
      return guarded(ctx.userId, payload.cid, payload.dir, payload.base_revision, () => run(payload, ctx));
    };
  }
  return channels;
}
