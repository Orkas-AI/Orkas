import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { editableManifest, parseVideoManifest } from '../../../src/main/features/video_timeline';
import { storyboardView, timelineFromBoard } from '../../../src/main/features/video_storyboard';

function source() {
  const data = {
    title: 'Tea', scope: 'sequence', mode: 'smart', fps: 24, aspect: '16:9', output: 'video', number: 2,
    next: 'review', handoff: true, production: { video: 'off', limit: 10 }, model: 'generic', language: 'en',
    looks: [{ id: 'amber', palette: ['#ffa500', '#ee6622'], light: 'Twilight' }], look: 'amber',
    subjects: [{ id: 'pot', kind: 'product', look: 'green' }], creative: { notes: 'Keep the steam' },
    shots: [
      { id: 'wide', frames: 24, subjects: ['pot'], action: 'Pour', screen: 'Two views', need: 'edit',
        source: 'movie', trim: 12, prompt_override: 'Left to right', retries: 0, locked: true },
      { id: 'end', frames: 48, subjects: [], action: 'Fade', screen: 'Hot', line: 'Enjoy',
        need: 'graphics', cue_in: 3, cue_out: 42, framing: { asset: 'frame2', frame: 2, scene: 'videos/main/index.html' } },
    ],
  };
  return { data, revision: createHash('sha256').update(JSON.stringify(data)).digest('hex') };
}

const old = {
  schema_version: 3, id: 'main', label: 'Cut', canvas: { width: 1280, height: 720, fps: 24 },
  scenes: [
    { id: 'wide', clips: [{ id: 'base', asset: 'movie', in: 0.5, dur: 1 }, { id: 'pip', asset: 'logo', in: 0, dur: 1, at: 0 }],
      text: { left: { value: 'Before' }, right: { value: 'After' } } },
    { id: 'end', duration: 2, text: { title: { value: 'Hot' } }, narration: { text: 'Enjoy', asset: 'take' } },
  ],
  tracks: [{ asset: 'bed', kind: 'music', volume: 0.3 }], art_direction: { theme: 'Nordic' },
};

describe('one editable sequence for storyboard and direct editing', () => {
  it('adopts an existing cut losslessly and derives the board even with no cache', () => {
    const board = source();
    const cut = timelineFromBoard(editableManifest(old), board, 'main');
    expect(cut.storyboard).not.toHaveProperty('shots');
    expect(cut.scenes[0].design).toMatchObject({ screen_summary: 'Two views', retries: 0, prompt_override: 'Left to right' });
    expect(parseVideoManifest(cut).manifest).toEqual(old);
    const reopened = editableManifest(JSON.parse(JSON.stringify(cut)))!;
    expect(storyboardView(reopened, board)).toMatchObject(board);
    expect(storyboardView(reopened)?.data.shots).toMatchObject(board.data.shots);
    reopened.scenes[1].text!.title = { value: 'Iced' };
    const next = storyboardView(reopened, board)!;
    expect(next.revision).not.toEqual(board.revision);
    expect(next.data.shots[1]).toMatchObject({ screen: 'Iced', line: 'Enjoy', cue_out: 42 });
    expect(next.data.next).toEqual('review');
    expect(board.data.shots[1].screen).toBe('Hot');
  });

  it('leaves an ambiguous legacy edit for review instead of overwriting either version', () => {
    for (const change of [{ frames: 47 }, { id: 'moved' }, { screen: 'Stale title' }, { line: 'Other take' }]) {
      const board = source();
      Object.assign(board.data.shots[1], change);
      expect(() => timelineFromBoard(editableManifest(old), board, 'main')).toThrow();
    }
    expect(old.scenes[1].narration?.asset).toBe('take');
  });

  it('limits an intentional revision to the requested shot and keeps a lock in front of it', () => {
    const cut = timelineFromBoard(editableManifest(old), source(), 'main');
    const changes = source();
    changes.data.shots[1].screen = 'Changed';
    const edited = timelineFromBoard(cut, changes, 'main', 'revise');
    expect(edited.scenes[1].text).toEqual({ title: { value: 'Changed' } });
    expect(edited.scenes[1].narration).toEqual({ text: 'Enjoy', asset: 'take' });
    expect(edited.scenes[0]).toEqual(cut.scenes[0]);
    changes.data.shots.reverse();
    expect(() => timelineFromBoard(cut, changes, 'main', 'revise')).toThrow();
  });

  it('keeps unmade storyboard shots pending and never fabricates a cut for text-only work', () => {
    const b = source();
    const draft = timelineFromBoard(null, b, 'main');
    expect(draft.scenes[1]).toMatchObject({ duration: 2, design: { pending: true } });
    expect(parseVideoManifest(draft).issues[0]?.code).toBe('SHOT_PENDING');
    b.data.output = 'script';
    expect(() => timelineFromBoard(null, b, 'main')).toThrow();
  });
});
