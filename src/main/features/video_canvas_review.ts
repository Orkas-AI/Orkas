import { getConversation } from './chats';
import { locateProduction, videoDirIn } from './video_canvas';
import { archivedCanvasCut, boardDetails } from './video_canvas_board';
import { conversationUsesVideoStudio } from './video_canvas_jobs';
import { stageCanvasRevision } from './video_revision';

export async function accessCanvasBoard(uid: string, cid: string, dir: unknown, video: string, revision: string,
  active: () => boolean, patch?: string, version?: string) {
  const changed = { ok: false, code: 'changed' };
  try {
    if (!active() || !conversationUsesVideoStudio(await getConversation(uid, cid))) return changed;
    const location = await locateProduction(uid, cid, dir);
    if (!location || !videoDirIn(location.productionAbs, video)) return changed;
    if (version !== undefined) {
      const archived = await archivedCanvasCut(location.productionAbs, video, revision, version);
      return active() && archived ? { ok: true, archived } : changed;
    }
    const details = await boardDetails(location.productionAbs, video, revision);
    if (!details || !active()) return changed;
    if (patch === undefined) return { ok: true, details };
    const file = details.documents['storyboard.html'];
    if (!file) return changed;
    const info = await stageCanvasRevision(uid, cid, file, patch, active);
    return { ok: true, info };
  } catch {
    return changed;
  }
}
