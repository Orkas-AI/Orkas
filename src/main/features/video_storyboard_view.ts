import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { EditableVideoManifest } from './video_timeline';

// The snapshot owns review receipts, exports and measured evidence. Editable words, footage,
// framing and order always come from the cut. This pure view also runs in the offline editor.
export type BoardRecord = { data: Record<string, any>; revision: string };

export function revisionOf(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export const creativeFields = [
  'scope', 'mode', 'title', 'language', 'aspect', 'look', 'looks', 'subjects', 'model', 'creative', 'production',
] as const;

// Common formats keep their usual names. Any other canvas keeps its exact shape.
export const aspectPattern = /^[1-9]\d{0,4}:[1-9]\d{0,4}$/;

export function aspectOf(width: number, height: number): string {
  const named = ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'].find(ratio => {
    const [w, h] = ratio.split(':').map(Number);
    return Math.abs(width * h - height * w) <= Math.max(w, h);
  });
  if (named) return named;
  let a = width, b = height;
  while (b) [a, b] = [b, a % b];
  return `${width / a}:${height / a}`;
}

export function creativeContext(data: Record<string, any>) {
  return Object.fromEntries(creativeFields.filter(key => data[key] !== undefined).map(key => [key, data[key]]));
}

// A direct desktop edit needs no previous storyboard. Use its own shots and
// the same neutral presentation defaults as the editor for a first review.
export function directContext(cut: EditableVideoManifest): NonNullable<EditableVideoManifest['storyboard']> {
  const { width, height, language } = cut.canvas;
  return {
    title: cut.label, aspect: aspectOf(width, height), language: language || 'en', number: 1, revision: revisionOf(cut),
    scope: cut.scenes.length === 1 ? 'single' : 'sequence',
    mode: cut.scenes.length === 1 ? 'quick' : 'smart',
    subjects: [], model: 'generic', production: { video: 'auto' },
    look: 'source', looks: [{ id: 'source', light: 'Preserve source lighting', palette: ['#111111', '#ffffff'] }],
  };
}

export function storyboardView(cut: EditableVideoManifest, archive?: BoardRecord): BoardRecord | undefined {
  if (cut.schema_version !== 4 || !cut.scenes.length) return;
  const context = cut.storyboard ?? directContext(cut);
  const { revision: reference, number, ...creative } = context;
  const prior = archive?.data;
  const fps = cut.canvas.fps;
  let time = 0;
  let end = 0;
  let previousFrames = 0;
  const rows = new Map<string, Record<string, any>>((prior?.shots ?? []).map((s: { id: string }) => [s.id, s]));
  const shots = cut.scenes.map(scene => {
    const base = scene.clips?.filter(clip => clip.at === undefined) ?? [];
    const previous = rows.get(scene.id);
    const start = end;
    time += base.length ? base.reduce((n, c) => n + c.dur, 0) : (scene.duration ?? 0);
    end = Math.max(start + 1, Math.round(time * fps));
    const { use_source, screen_summary, dialogue_line, subject, pending, ...notes } = scene.design ?? {};
    const shot: Record<string, any> = {
      ...notes, id: scene.id, frames: end - start, subjects: notes.subjects ?? [], action: notes.action || subject || scene.id,
    };
    // A native reorder can move a transition to the first frame. A trim
    // can also cut through a cue. Bound only the view, never the saved edit.
    if (typeof shot.scene3d === 'boolean') delete shot.scene3d;
    if (!start) {
      if (shot.join !== 'cut') delete shot.join;
      if (shot.carry !== 'none' && shot.carry !== 'auto') delete shot.carry;
      delete shot.align;
      if (shot.transition_frames) delete shot.transition_frames;
    } else if (shot.transition_frames !== undefined) {
      shot.transition_frames = Math.min(shot.transition_frames, previousFrames, shot.frames);
    }
    previousFrames = shot.frames;
    if (shot.cue_in >= shot.frames) {
      delete shot.cue_in;
      delete shot.cue_out;
    } else if (shot.cue_out > shot.frames) shot.cue_out = shot.frames;
    if (shot.framing?.frame >= shot.frames) delete shot.framing;
    const title = scene.text?.screen ?? scene.text?.title;
    const screen = title && 'value' in title ? title.value : screen_summary;
    if (screen !== undefined || previous?.screen === '') shot.screen = screen ?? '';
    const line = notes.dialogue ? dialogue_line : scene.narration?.text;
    if (line !== undefined || previous?.line === '') shot.line = line ?? '';
    // A completed retake is lifecycle evidence, not a new creative change.
    if (previous?.redo !== undefined) shot.redo = previous.redo;
    if (use_source && base.length === 1) {
      shot.source = base[0].asset;
      const trim = Math.round(base[0].in * fps);
      if (trim || previous?.trim !== undefined) shot.trim = trim;
    }
    return shot;
  });
  const view = { ...creative, shots, fps };
  if (archive && prior?.output === 'video' && prior.number >= number &&
      (prior.number > number || archive.revision === reference) &&
      isDeepStrictEqual(view, { ...creativeContext(prior), shots: prior.shots, fps: prior.fps })) {
    return archive;
  }
  // No receipt belonging to an older edit is allowed to approve, price or package this one.
  const data: Record<string, any> = { ...view, number: prior?.number ?? number, output: 'video', next: 'review', handoff: true };
  if (prior) {
    for (const key of ['project', 'history', 'sources', 'models', 'hashes', 'sceneHashes', 'samples']) {
      if (prior[key] !== undefined) data[key] = prior[key];
    }
  }
  data.project ??= 'timeline-' + cut.id;
  data.hashes ??= {};
  if (data.production) data.sources ??= {};
  // The offline editor sees source key order. Schema validation in the host
  // may reorder fields. Canonicalize only the generated view, never an
  // existing signed export or the arrays defining shot and clip order.
  const stable = JSON.stringify(data, (_key, value) => !value || typeof value !== 'object' || Array.isArray(value)
    ? value : Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])));
  return { data: JSON.parse(stable), revision: createHash('sha256').update(stable).digest('hex') };
}
