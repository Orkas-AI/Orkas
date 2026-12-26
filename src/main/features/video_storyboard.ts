import { isDeepStrictEqual } from 'node:util';
import { deriveVideoTimeline, editableManifest, type EditableVideoManifest, type VideoScene } from './video_timeline';
import { creativeContext, revisionOf, storyboardView, type BoardRecord } from './video_storyboard_view';
import type { BoardPatch } from './video_revision_schema';

export { storyboardView };

function requireCut(value: unknown): asserts value {
  if (!value) throw new Error('Review the conflicting storyboard and timeline before saving.');
}

function canvas(aspect: string, fps: number) {
  const [x, y] = aspect.split(':').map(Number);
  const scale = Math.max(1, Math.floor(1920 / (2 * Math.max(x, y)))) * 2;
  return { width: x * scale, height: y * scale, fps };
}

// The host, never the proposal or an exported page, validates the snapshot and the current
// revision before invoking this transform. Reject ambiguous migrations instead of flattening a cut.
export function timelineFromBoard(before: EditableVideoManifest | null, snapshot: BoardRecord, video: string,
  mode: 'upgrade' | 'revise' = 'upgrade'): EditableVideoManifest {
  const { data, revision } = snapshot;
  requireCut(data.output === 'video' && Array.isArray(data.shots) && data.shots.length && data.shots.length <= 300);
  const fps = data.fps;
  requireCut(Number.isInteger(fps) && fps > 0 && fps <= 60 && typeof data.aspect === 'string');
  const [x, y] = data.aspect.split(':').map(Number);
  const revise = mode === 'revise';
  const times = before ? deriveVideoTimeline(before).scenes : [];
  const old = new Map(before?.scenes.map((scene, index) => [scene.id, { scene, index }]));
  if (before) {
    const { width, height } = before.canvas;
    requireCut(before.id === video && before.canvas.fps === fps && before.scenes.length === data.shots.length
      && Math.abs(width * y - height * x) <= Math.max(x, y));
  }
  const shots = data.shots as Array<Record<string, any>>;
  // Do not write presentation defaults (such as the ID as the action)
  // back onto an unchanged desktop shot, especially a locked one.
  const projected = new Map<string, Record<string, any>>(revise && before?.schema_version === 4
    ? storyboardView(before)?.data.shots.map((s: Record<string, any>) => [s.id, s]) : []);
  let cursor = 0;
  const scenes = shots.map((shot, index) => {
    const { id, frames, source, trim, line, screen, redo, ...notes } = shot;
    requireCut(typeof id === 'string' && Number.isInteger(frames) && frames > 0 && cursor + frames <= fps * 600);
    const prior = old.get(id);
    const at = cursor;
    cursor += frames;
    requireCut(!before || (prior && (prior.index === index || (revise && !before.absolute_page))));
    const scene: VideoScene = prior ? structuredClone(prior.scene) : { id, duration: frames / fps };
    const original = scene.design;
    if (prior && isDeepStrictEqual(projected.get(id), shot)) {
      requireCut(!original?.locked || (prior.index === index && times[index].startFrame === at));
      return scene;
    }
    const shown = projected.get(id);
    if (prior && shown && isDeepStrictEqual({ ...shown, locked: shot.locked }, shot)) {
      // Only the lock changed. What the view fills in for display is not part of the edit.
      requireCut(prior.index === index && times[index].startFrame === at);
      scene.design = { ...original, locked: shot.locked };
      return scene;
    }
    const clips = scene.clips?.filter(c => c.at === undefined) ?? [];
    if (prior && times[prior.index].frameCount !== frames) {
      requireCut(revise && !before?.absolute_page && !scene.narration?.asset &&
        clips.length <= 1 && !scene.clips?.some(c => c.at !== undefined));
      if (clips.length) clips[0].dur = frames / fps;
      else scene.duration = frames / fps;
    }
    if (source !== undefined) {
      const first = trim ?? 0;
      requireCut(Number.isSafeInteger(first) && first >= 0 && typeof source === 'string');
      if (!prior || (revise && !clips.length && !scene.clips?.length)) {
        scene.clips = [{ id, asset: source, in: first / fps, dur: frames / fps }];
        delete scene.duration;
      } else {
        requireCut(clips.length === 1);
        if (clips[0].asset !== source || Math.round(clips[0].in * fps) !== first) {
          requireCut(revise);
          clips[0].asset = source;
          clips[0].in = first / fps;
        }
      }
      notes.use_source = true;
    } else requireCut(!trim);
    const title = scene.text?.screen ?? scene.text?.title;
    if (title && 'value' in title) {
      if (title.value !== (screen ?? '')) {
        requireCut(revise);
        title.value = screen ?? '';
      }
    } else if (screen !== undefined) {
      if (!prior && !scene.text) scene.text = { screen: { value: screen } };
      else notes.screen_summary = screen;
    }
    if (shot.dialogue) {
      if (line !== undefined) notes.dialogue_line = line;
    } else if ((scene.narration?.text ?? '') !== (line ?? '')) {
      requireCut(!prior || revise);
      if (line) scene.narration = { text: line };
      else delete scene.narration;
    }
    if (original?.subject !== undefined) notes.subject = original.subject;
    // Desktop local-render flags are not Web 3D recipes.
    if (typeof original?.scene3d === 'boolean' && notes.scene3d === undefined) notes.scene3d = original.scene3d;
    if (original?.use_source && clips.length !== 1) notes.use_source = true;
    if (!source && (original?.pending || !prior)) notes.pending = true;
    scene.design = notes;
    if (prior && original?.locked) {
      const unlocked = revise && notes.locked === false;
      const expected = unlocked ? { ...prior.scene, design: { ...original, locked: false } } : prior.scene;
      requireCut(prior.index === index && times[index].startFrame === at && isDeepStrictEqual(expected, scene));
    }
    return scene;
  });
  const result = editableManifest({
    ...(before ?? { id: video, label: data.title, canvas: canvas(data.aspect, fps) }),
    schema_version: 4, scenes, storyboard: { ...creativeContext(data), number: data.number, revision },
  });
  requireCut(result?.storyboard);
  const derived = deriveVideoTimeline(result);
  requireCut(derived.scenes.every((s, i) => s.frameCount === shots[i].frames));
  requireCut(storyboardView(result, snapshot)?.revision === revision);
  return result;
}

/** A canvas edit of the storyboard, written straight into the cut it is a view of. The caller has
 *  checked the rows and locks. Fields the user did not touch keep exactly what the cut says. */
export function reviseCut(before: EditableVideoManifest, snapshot: BoardRecord, patch: BoardPatch): EditableVideoManifest {
  const data = structuredClone(snapshot.data);
  const rows = new Map<string, Record<string, any>>(data.shots.map((s: { id: string }) => [s.id, s]));
  const cut = structuredClone(before);
  const fps = cut.canvas.fps;
  for (const { id, frames, transition_frames } of patch.timings ?? []) {
    const shot = rows.get(id)!;
    if (transition_frames !== undefined) shot.transition_frames = transition_frames;
    if (frames === undefined || frames === shot.frames) continue;
    const scene = cut.scenes.find(s => s.id === id)!;
    // A shot made of several clips, or drawn by an absolute page, has no single length to set.
    requireCut(!cut.absolute_page && (scene.clips?.length ?? 0) <= 1 && scene.clips?.[0]?.at === undefined);
    if (scene.clips?.length) scene.clips[0].dur = frames / fps;
    else scene.duration = frames / fps;
  }
  // A cut can run between frames, so one new length can move a later shot by one.
  if (patch.timings?.length) deriveVideoTimeline(cut).scenes.forEach((scene, i) => { data.shots[i].frames = scene.frameCount; });
  for (const { id, ...edit } of patch.changes) {
    const shot = rows.get(id)!;
    if (edit.join !== undefined && !['match', 'action', 'occlusion'].includes(edit.join) && edit.carry === undefined) delete shot.carry;
    if (edit.join !== undefined && edit.join !== 'match') delete shot.align;
    Object.assign(shot, edit);
    if (!shot.action) shot.action = id;
    // A still was composed for the picture it shows. New words or sound leave it alone.
    if (['action', 'camera', 'start', 'end', 'scene', 'need', 'join', 'carry'].some(key => key in edit)) delete shot.framing;
  }
  if (patch.title !== undefined) data.title = patch.title;
  if (patch.look !== undefined) data.look = patch.look;
  if (patch.creative) data.creative = { ...data.creative, ...patch.creative };
  for (const { id, look } of patch.descriptions ?? []) data.subjects.find((s: { id: string }) => s.id === id).look = look;
  // Compare against the retimed cut, so only the rest of each shot is still a change.
  const next = timelineFromBoard(cut, { data, revision: revisionOf(data) }, before.id, 'revise');
  const edits = new Map(patch.changes.map(row => [row.id, row]));
  next.scenes.forEach((scene, i) => {
    const old = before.scenes[i];
    // The voice stays with the narration it was made with. New words are voiced again at Update.
    if (old.narration && scene.narration && scene.narration.text !== old.narration.text) {
      scene.narration = { ...old.narration, text: scene.narration.text };
    }
    const design = scene.design;
    if (!design || isDeepStrictEqual(design, old.design)) return;
    // The view fills these in for display. They are not something the user wrote.
    if (!design.subjects?.length && !old.design?.subjects) delete design.subjects;
    if (design.action === scene.id && old.design?.action === undefined && edits.get(scene.id)?.action === undefined) delete design.action;
  });
  if (before.storyboard) {
    // It stays an edit of that numbered document. Only a new document gets a new number.
    next.storyboard = { ...next.storyboard!, number: before.storyboard.number, revision: before.storyboard.revision };
  } else if (!patch.title && !patch.look && !patch.creative && !patch.descriptions?.length) delete next.storyboard;
  return next;
}
