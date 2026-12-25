import { describe, expect, it } from 'vitest';
import { deriveVideoTimeline, editableManifest, parseVideoManifest } from '../../../src/main/features/video_timeline';

const old = {
  schema_version: 3, id: 'main', label: 'Two takes', canvas: { width: 1080, height: 1920, fps: 30 },
  scenes: [
    { id: 'intro', clips: [{ id: 'original', asset: 'source', in: 1.5, dur: 1.42, audio: 'keep' },
      { id: 'logo', asset: 'mark', in: 0, dur: 0.5, at: 0.1 }], text: { left: { value: 'A' }, right: { value: 'B' } } },
    { id: 'outro', duration: 0.58, narration: { text: 'Stop', asset: 'voice' } },
  ],
  tracks: [{ kind: 'music', asset: 'track', volume: 0.3 }],
};
const design = {
  action: 'Tilt up', camera: '35 mm', subject: 'cup', subjects: ['hero'], purpose: 'Show the handle',
  prompt_override: 'Show a red cup', framing: { asset: 'frame', frame: 8, scene: 'videos/main/index.html' },
  sound: 'clink', screen_summary: 'Two options', cue_in: 4, cue_out: 30, transition_frames: 0,
  still: 'reference', motion: 'in', focus: 'left', accept: 'Handle stays in frame',
};
const draft = (notes: object) => ({ ...old, schema_version: 4,
  scenes: [{ ...old.scenes[0], design: notes }, old.scenes[1]] });

describe('VideoStudio shared cut', () => {
  it('keeps all design and editorial data through editing without changing render input', () => {
    const cut = draft(design);
    const decoded = editableManifest(JSON.parse(JSON.stringify(cut)));
    expect(decoded).toEqual(cut);
    const flat = parseVideoManifest(cut);
    expect(flat.issues).toEqual([]);
    expect(flat.manifest).toEqual(old);
    expect(deriveVideoTimeline(decoded!).scenes.map(s => [s.startFrame, s.frameCount])).toEqual([[0, 43], [43, 17]]);
    expect(editableManifest(old)).toEqual(old);
    expect(editableManifest(draft({ action: 'Legacy design' }))).toEqual(draft({ action: 'Legacy design' }));
  });

  it('opens an unfinished shot for editing without sending it to the renderer', () => {
    const cut = draft({ action: 'Plate pending', pending: true });
    expect(parseVideoManifest(cut)).toMatchObject({ manifest: null, issues: [{ code: 'SHOT_PENDING' }] });
    expect(editableManifest(cut)).toEqual(cut);
  });

  it('rejects duplicate IDs, unknown fields, invalid timing, or attempted spending authority', () => {
    expect(parseVideoManifest({ ...draft(design), scenes: [old.scenes[0], old.scenes[0]] }).manifest).toBeNull();
    for (const invalid of [{ confirmed: true }, { unknown_key: 'drop me' }, { cue_in: -1 },
      { framing: { asset: '../other', frame: 1 } }, { prompt_override: 1 }]) {
      expect(editableManifest(draft(invalid))).toBeNull();
    }
    expect(editableManifest({ ...old, schema_version: 5 })).toBeNull();
  });
});
