// What the film is made of, where it stands and what comes next, tested on the view model. The
// panel's DOM behaviour is covered with the real renderer in test/e2e/video_canvas_e2e_*.spec.ts.

import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';

import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const VM = require('../../src/renderer/modules/video-canvas-model.js');
const {
  EDGE,
  FOOTAGE,
  NOTE_WIDTH,
  acceptsResponse,
  agentShots,
  agentUpdateMessage,
  changedScenes,
  cleanPending,
  cleanRemake,
  dropPlace,
  filmChanges,
  filmLayout,
  filmRecord,
  filmShots,
  filmSlotKey,
  filmView,
  footageOf,
  headingRoom,
  inputCandidates,
  inputRole,
  jobKey,
  leftToAgent,
  linkRoute,
  mergeComposerInstruction,
  moveInOrder,
  nextStep,
  notePlace,
  partOf,
  pastedUrl,
  pendingInputs,
  pendingSettings,
  placedByPage,
  roundedPath,
  shotSeconds,
  shotUses,
  showsProduct,
  spareShots,
  takeMethod,
  takeOf,
  takeRefs,
  generationCheck,
  versionMaterials,
  versionToShow,
  zoomAround,
} = VM;

type Row = Record<string, any>;
const asset = (id: string, extra: Row = {}) => ({ key: `asset:${id}`, id, kind: 'image', label: id, media_path: `/${id}.png`, ...extra });
const take = (id: string, extra: Row = {}) => ({ asset_id: id, kind: 'video', media_path: `/${id}.mp4`, prompt: id, refs: [], used_in: 0, ...extra });
const shot = (id: string, uses: string[] = [], results: Row[] = []) => ({ key: `shot:${id}`, shot: id, label: id, results, uses });
/** A scene that shows a take of a shot, or footage, or nothing yet. */
const scene = (id: string, source = '', assetId = '', extra: Row = {}) => ({
  id, source, asset_id: assetId, media_path: assetId ? `/${assetId}` : '', duration_sec: 3, texts: [], ...extra,
});
const draft = (id: string, extra: Row = {}) => ({ key: `draft:${id}`, id, kind: 'video', prompt: '', method: 'references', inputs: [], uses: [], ...extra });
const video = (id: string, extra: Row = {}) => ({ key: `video:${id}`, id, label: id, scenes: [], versions: [], ...extra });
const production = (overrides: Row = {}) => ({ dir: 'ad', layout: {}, assets: [], shots: [], drafts: [], videos: [], ...overrides });
const keys = (rows: Row[]) => rows.map((row) => row.key);

describe('video canvas › async conversation ownership', () => {
  it('rejects a late response after navigation switches conversations', () => {
    expect(acceptsResponse('conversation-b', 'conversation-a')).toBe(false);
  });

  it('accepts only a response for the still-active conversation', () => {
    expect(acceptsResponse('conversation-a', 'conversation-a')).toBe(true);
    expect(acceptsResponse('', '')).toBe(false);
  });
});

// Decided 2026-12-22: the canvas shows one film as its shots in order, with its footage beside it.
describe('video canvas › what the film is made of', () => {
  const film = video('main', { scenes: [scene('open', 'shot:open', 'open-1'), scene('home', 'asset:phone', 'phone'), scene('end')] });

  it('runs through its scenes, with a new shot where the user put it', () => {
    const work = production({
      videos: [film],
      drafts: [draft('n1'), draft('n2'), draft('loose'), draft('still', { kind: 'image' })],
      layout: { [filmSlotKey('main', 'n1')]: { x: 1, y: 0 }, [filmSlotKey('main', 'n2')]: { x: 99, y: 0 }, [filmSlotKey('main', 'still')]: { x: 0, y: 0 } },
    });
    expect(keys(filmShots(work, film))).toEqual(['scene:open', 'draft:n1', 'scene:home', 'scene:end', 'draft:n2']);
    expect(filmShots(work, null)).toEqual([]);
    // A still is never a shot of its own, and one placed nowhere waits beside the film.
    expect(keys(spareShots(work, film))).toEqual(['draft:loose', 'draft:still']);
  });

  it('shows the storyboard before there is a timeline, under the keys its scenes will have', () => {
    const planned = video('main', { board: { fps: 25, shots: [{ id: 'open', frames: 50 }, { id: 'end', frames: 25 }] } });
    const shots = filmShots(production({ videos: [planned] }), planned);
    expect(shots.map((item: Row) => [item.key, item.kind, shotSeconds(item, planned)])).toEqual([['scene:open', 'plan', 2], ['scene:end', 'plan', 1]]);
    expect(shots.every(VM.isPaper)).toBe(true);
  });

  it('knows a shot that has a picture from one that is still words', () => {
    const shots = filmShots(production({ videos: [film], drafts: [draft('n1')], layout: { [filmSlotKey('main', 'n1')]: { x: 3, y: 0 } } }), film);
    expect(shots.map(VM.isPaper)).toEqual([false, false, true, true]);
    expect(shotSeconds(shots[3], film)).toBe(5);
    expect(shotSeconds({ ...shots[3], draft: draft('n1', { duration: 8 }) }, film)).toBe(8);
  });

  it('counts a made still as footage until a film shows it as a shot of its own', () => {
    const still = shot('character', [], [take('character', { kind: 'image' })]);
    const work = production({ assets: [asset('photo')], shots: [still, shot('open', [], [take('open-1')])], videos: [film] });
    expect(keys(footageOf(work, film))).toEqual(['asset:photo', 'shot:character']);
    const shown = video('main', { scenes: [scene('open', 'shot:character', 'character')] });
    expect(keys(footageOf({ ...work, videos: [shown] }, shown))).toEqual(['asset:photo']);
    // Shown and used by another shot, it is still there to use.
    expect(keys(footageOf({ ...work, shots: [still, shot('open', ['shot:character'], [take('open-1')])], videos: [shown] }, shown))).toEqual(['asset:photo', 'shot:character']);
  });

  it('keeps beside the film what no film shows, each once', () => {
    const removed = { key: 'r1', source: 'shot:cut', words: 'Taken out' };
    const work = production({
      shots: [shot('open', [], [take('open-1')]), shot('spare', [], [take('spare-1')]), shot('cut', [], [take('cut-1')]), shot('empty')],
      videos: [video('main', { ...film, removed_scenes: [removed] }), video('tall', { scenes: [scene('a', 'shot:other', 'x')] })],
      drafts: [draft('theirs')],
      layout: { [filmSlotKey('tall', 'theirs')]: { x: 0, y: 0 } },
    });
    expect(keys(spareShots(work, work.videos[0]))).toEqual(['removed:r1', 'shot:spare']);
  });

  it('shows the product once there is something on it to read', () => {
    expect(showsProduct(production())).toBe(false);
    expect(showsProduct(production({ product: { facts: [] } }))).toBe(false);
    expect(showsProduct(production({ product: { facts: [{ id: 'price' }] } }))).toBe(true);
  });

  it('knows before a file is picked that a page places a picture, so it is not swapped', () => {
    const placed = production({ assets: [asset('site'), asset('photo')], videos: [video('a', { placed_by_page: ['site'] }), video('b')] });
    expect(placedByPage(placed, 'site')).toBe(true);
    expect(placedByPage(placed, 'photo')).toBe(false);
    // A canvas read before the field existed swaps as before.
    expect(placedByPage(production({ videos: [video('a')] }), 'site')).toBe(false);
    expect(placedByPage(null, 'site')).toBe(false);
  });
});

describe('video canvas › what a shot is made from', () => {
  it('shows what a take was made from, among the cards on the canvas, in the order it was asked', () => {
    const canvas = production({ assets: [asset('photo'), asset('logo')], shots: [shot('bg')] });
    const made = take('pour-1', { refs: [
      { card: 'shot:bg', role: 'first_frame' },
      { card: 'asset:gone', role: 'reference' },
      { card: 'asset:photo', role: 'reference' },
    ] });
    expect(takeRefs(canvas, made).map((ref: { card: { key: string }; role: string }) => [ref.card.key, ref.role]))
      .toEqual([['shot:bg', 'first_frame'], ['asset:photo', 'reference']]);
    expect(takeRefs(canvas, take('plain'))).toEqual([]);
  });

  it('gives inputs their part by order: frames open and close, everything else is a reference', () => {
    expect([0, 1, 2].map((index) => inputRole('frames', index))).toEqual(['first_frame', 'last_frame', 'reference']);
    expect([0, 1].map((index) => inputRole('references', index))).toEqual(['reference', 'reference']);
  });

  it('offers what is on the canvas and not yet an input, and only images where only images go', () => {
    const cards = [
      { key: 'asset:photo', asset_id: 'photo', kind: 'image' },
      { key: 'asset:clip', asset_id: 'clip', kind: 'video' },
      { key: 'shot:pour', asset_id: 'pour-2', kind: 'video' },
    ];
    expect(inputCandidates(cards, { imagesOnly: false, exclude: ['shot:pour'] }).map((card: { key: string }) => card.key))
      .toEqual(['asset:photo', 'asset:clip']);
    expect(inputCandidates(cards, { imagesOnly: true, exclude: [] }).map((card: { key: string }) => card.key)).toEqual(['asset:photo']);
  });

  const work = production({
    assets: [asset('photo'), asset('logo')],
    shots: [shot('open', ['asset:photo'], [take('open-1', { refs: [{ card: 'asset:photo', role: 'first_frame' }] })])],
  });
  const item = { key: 'scene:open', kind: 'scene', id: 'open', scene: scene('open', 'shot:open', 'open-1') };

  it('lists a take\'s own pictures without what was taken out, then what was added, each in its part', () => {
    const uses = (pending?: Row) => shotUses(work, null, item, pending).map((use: Row) => [use.key, use.role]);
    expect(uses()).toEqual([['asset:photo', 'first_frame']]);
    expect(uses({ added: ['logo', 'missing'] })).toEqual([['asset:photo', 'first_frame'], ['asset:logo', 'last_frame']]);
    expect(uses({ added: ['logo'], removed: ['asset:photo'] })).toEqual([['asset:logo', 'first_frame']]);
    expect(uses({ method: 'references', added: ['logo'] })).toEqual([['asset:photo', 'reference'], ['asset:logo', 'reference']]);
  });

  it('knows footage shown as it is, and what a storyboard asks for', () => {
    expect(shotUses(work, null, { kind: 'scene', scene: scene('home', 'asset:photo', 'photo') })).toEqual([{ key: 'asset:photo', asset_id: 'photo', role: 'picture' }]);
    // A picture its page places is footage of the shot too.
    const drawn = { kind: 'scene', scene: scene('drawn', 'asset:photo', 'photo', { placed: ['photo', 'logo', 'gone'] }) };
    const uses = (pending: Row | null) => shotUses(work, null, drawn, pending).map((use: Row) => use.key);
    expect(uses(null)).toEqual(['asset:photo', 'asset:logo']);
    expect(uses({ removed: ['asset:photo', 'asset:logo'] })).toEqual([]);
    expect(uses({ removed: ['asset:photo'], added: ['open-1'] })).toEqual(['asset:logo', 'shot:open']);
    const planned = video('main', { board: { subjects: [{ id: 'lamp', asset: 'photo' }, { id: 'other', asset: 'logo' }] } });
    const plan = { kind: 'plan', plan: { id: 'open', still: 'logo', subjects: ['lamp'] } };
    expect(shotUses(work, planned, plan).map((use: Row) => use.key)).toEqual(['asset:logo', 'asset:photo']);
  });

  it('finds the take a scene shows, and none for footage', () => {
    expect(takeOf(work, item).take.asset_id).toBe('open-1');
    expect(takeOf(work, { kind: 'scene', scene: scene('home', 'asset:photo', 'photo') })).toBeNull();
    expect(takeMethod(takeOf(work, item).take)).toBe('frames');
  });
});

// Nothing is made or paid for until the user updates the film (decided 2026-12-22).
describe('video canvas › what waits for the next update', () => {
  const work = production({ assets: [asset('photo'), asset('logo')], shots: [shot('bg', [], [take('bg-1')])] });
  const made = take('open-1', {
    prompt: 'rain at the stop', refs: [{ card: 'asset:photo', role: 'reference' }], params: { ratio: '16:9', resolution: '480p', duration: 4, audio: true },
  });
  const clean = (pending: Row | null) => cleanPending(work, made, pending, 'h3');

  it('holds the footage and the earlier words of a shot no model made, until they are back', () => {
    const shown = (design: Row) => ({ key: 'scene:end', kind: 'scene', id: 'end', scene: scene('end', 'asset:photo', 'photo', { design }) });
    const remake = (design: Row, pending: Row) => cleanRemake(work, video('main'), shown(design), pending);
    expect(remake({ action: 'It waves' }, { was: { action: '', camera: '' }, added: ['logo', 'logo', 'photo', 'gone'], removed: ['asset:photo', 'asset:bg'] }))
      .toEqual({ was: { action: '' }, added: ['logo'], removed: ['asset:photo'] });
    expect(remake({ action: 'It waves ' }, { was: { action: 'It waves' }, added: ['photo'], removed: [] })).toBeNull();
    expect(remake({}, { was: { action: '' } })).toBeNull();
  });

  // 2026-11-12: with nothing changed, the same request was made and paid for again.
  it('holds only what differs from how the shot was made, so putting it back clears it', () => {
    expect(clean(null)).toBeNull();
    expect(clean({ prompt: '  rain at the stop\n', choice: 'h3', resolution: '480p', audio: true, method: 'references', added: [], removed: [] })).toBeNull();
    // A picture the shot has already, one that is gone, and one taken out that was never in it.
    expect(clean({ added: ['photo', 'missing'], removed: ['asset:logo'] })).toBeNull();
    expect(clean({ prompt: 'rain, closer' })).toEqual({ prompt: 'rain, closer' });
    expect(clean({ prompt: '' })).toEqual({ prompt: '' });
    expect(clean({ added: ['logo', 'logo', 'bg-1'], removed: ['asset:photo'] })).toEqual({ added: ['logo', 'bg-1'], removed: ['asset:photo'] });
    expect(clean({ method: 'frames', choice: 'doubao', resolution: '720p', audio: false })).toEqual({ method: 'frames', choice: 'doubao', resolution: '720p', audio: false });
    expect(clean({ again: true })).toEqual({ again: true });
    expect(clean({ length: 6.5 })).toEqual({ length: 6.5 });
  });

  it('asks for the change as the redo takes it, at a length the service offers', () => {
    expect(pendingInputs({ prompt: 'x' })).toBeUndefined();
    expect(pendingInputs({ removed: ['asset:photo'] })).toEqual({ added: [], removed: ['asset:photo'] });
    expect(pendingInputs({ method: 'frames', added: ['logo'] })).toEqual({ method: 'frames', added: ['logo'] });
    expect(pendingSettings({ prompt: 'x' }, [5, 10])).toBeUndefined();
    expect(pendingSettings({ length: 6.5, audio: false }, [10, 5, 8])).toEqual({ audio: false, duration: 8 });
    expect(pendingSettings({ length: 6.5 }, [])).toEqual({ duration: 7 });
  });

  it('counts what changed since the last version, each scene for what happened to it', () => {
    const before = video('main', { versions: [{ id: 'v1' }], scenes: [scene('a', '', 'x'), scene('b', '', 'y'), scene('c')] });
    const record = filmRecord(before);
    const now = (scenes: Row[], extra: Row = {}) => ({ ...before, current: false, scenes, ...extra });
    const [a, b, c] = before.scenes;
    expect(changedScenes(record, before)).toEqual([]);
    expect(changedScenes(record, now([{ ...a, asset_id: 'z', duration_sec: 2 }, { ...b, duration_sec: 2 }, { ...c, texts: [{ slot: 'h', value: 'New' }] }])))
      .toEqual([{ id: 'a', what: 'picture' }, { id: 'b', what: 'length' }, { id: 'c', what: 'words' }]);
    expect(changedScenes(record, now([c, a, scene('d')]))).toEqual([{ id: 'd', what: 'in' }, { id: 'b', what: 'out' }, { id: '', what: 'order' }]);
    expect(filmChanges(now([b, a, c]), record, 2)).toEqual({ any: true, count: 3 });
    expect(filmChanges({ ...before, current: true, product_changes: [{}], voice_wanted: {} }, record, 0)).toEqual({ any: true, count: 2 });
    expect(filmChanges({ ...before, current: true }, record, 0)).toEqual({ any: false, count: 0 });
    // The words of a shot to be made again are in the film already, and are the one change with it.
    expect(filmChanges({ ...before, current: false }, record, 1)).toEqual({ any: true, count: 1 });
    expect(filmChanges({ ...before, current: false }, record, 0)).toEqual({ any: true, count: 1 });
    // Known to be behind, but not by what: a film changed before this app saw it.
    expect(filmChanges(now([a]), null, 1)).toEqual({ any: true, count: null });
    expect(filmChanges(now([a], { versions: [{ id: 'v1' }, { id: 'v2' }] }), record, 0)).toEqual({ any: true, count: null });
  });

  it('finds a shot in the version by its place there, not by where it stands now', () => {
    const shot = (id: string, sec: number) => ({ id, duration_sec: sec });
    const record = filmRecord({ versions: [{ id: 'v1' }], scenes: [shot('a', 1.5), shot('b', 3), shot('c', 2)] });
    expect(partOf(record, 'a')).toEqual({ from: 0.04, to: 1.5 });
    expect(partOf(record, 'c')).toEqual({ from: 4.54, to: 6.5 });
    expect(partOf(record, 'new')).toBeNull();
    // Changed before this app saw it, so where its shots are is not known.
    expect(partOf(null, 'a')).toBeNull();
  });

  it('checks every configured service and counts fresh requests separately from resumed ones', () => {
    const quote = (extra: Row = {}) => ({ ok: true, sufficient: true, own_key: true, ...extra });
    expect(generationCheck([quote(), undefined])).toBeUndefined();
    expect(generationCheck([quote(), { ok: false, code: 'unsupported' }])).toEqual({ ok: false, code: 'unsupported' });
    expect(generationCheck([quote(), quote({ sufficient: false })])).toEqual({ ok: false, code: 'route_unavailable' });
    expect(generationCheck([quote(), quote({ resume: true })])).toEqual({ ok: true, newRequests: 1 });
    expect(generationCheck([])).toEqual({ ok: true, newRequests: 0 });
  });
});

describe('video canvas › the next step', () => {
  const made = video('main', { scenes: [scene('a', '', 'x')], versions: [{ id: 'v1' }] });
  const none = { any: false, count: 0 };
  const step = (state: Row) => {
    const film = 'video' in state ? state.video : made;
    return nextStep({ changes: none, waiting: 0, items: film ? filmShots(production({ videos: [film] }), film) : [], ...state, video: film });
  };

  it.each([
    ['nothing here yet', { video: null }, { kind: 'none' }],
    ['an Agent at work on nothing to show yet', { video: null, busy: true }, { kind: 'working' }],
    ['a film that is up to date', {}, { kind: 'ready', packing: false }],
    ['one whose files are being packed can be watched and changed', { job: { status: 'running', phase: 'package' } }, { kind: 'ready', packing: true }],
    ['changes', { changes: { any: true, count: 2 }, waiting: 1 }, { kind: 'changed', count: 2, waiting: 1 }],
    ['a film never made', { video: { ...made, versions: [] }, waiting: 1 }, { kind: 'first', waiting: 1 }],
    ['one with a shot only planned, which VideoStudio makes', { video: { ...made, versions: [], scenes: [scene('a', '', '', { design: { pending: true } })] } }, { kind: 'talk' }],
    ['a video made with ffmpeg alone', { video: { ...made, id: '', scenes: [] }, changes: { any: true, count: 1 } }, { kind: 'ready', packing: false }],
    ['shots being made', { run: { done: 1, total: 3 } }, { kind: 'making', done: 1, total: 3, stopping: false }],
    ['all made, before the render says so', { run: { done: 3, total: 3, putting: true } }, { kind: 'rendering', phase: 'queue', progress: null }],
    ['a render', { job: { status: 'running', phase: 'render', progress: 0.4 } }, { kind: 'rendering', phase: 'render', progress: 0.4 }],
    ['a render that failed', { job: { status: 'failed', code: 'E_X' }, changes: { any: true, count: 1 } }, { kind: 'failed', code: 'E_X' }],
    ['stills to look at', { job: { status: 'review', review: {} } }, { kind: 'held' }],
    ['a storyboard that waits for the user', { video: { ...made, board: { next: 'review' } } }, { kind: 'confirm' }],
    ['one nobody has to confirm', { video: { ...made, board: { next: 'review', confirm: false } } }, { kind: 'ready', packing: false }],
    ['storyboard edits not saved, before anything they would change', { video: { ...made, board: { next: 'review' } }, unsaved: true }, { kind: 'unsaved' }],
    ['the same edits once they are in the chat', { video: { ...made, board: { next: 'review' } }, unsaved: true, staged: true }, { kind: 'staged' }],
    ['a storyboard with no edits, whatever waits in the chat', { staged: true }, { kind: 'ready', packing: false }],
    ['a storyboard that cannot be read', { video: { ...made, boardUnavailable: true } }, { kind: 'stale' }],
  ])('is one thing for %s', (_label, state, expected) => {
    expect(step(state)).toEqual(expected);
  });

  it('counts the shots an Agent has made so far', () => {
    const planned = (id: string) => ({ ...scene(id), design: { pending: true } });
    const film = { ...made, scenes: [scene('a', '', 'x'), planned('b'), planned('c')] };
    expect(step({ video: film, busy: true })).toEqual({ kind: 'working', done: 1, total: 3 });
    // The page draws a shot with no clip, and a new shot is the user's own: neither is on the way.
    expect(step({ video: { ...made, scenes: [scene('a', '', 'x'), scene('b')] }, busy: true })).toEqual({ kind: 'working' });
    const draft = { key: 'draft:x', kind: 'draft' };
    const items = [...filmShots(production({ videos: [film] }), film), draft];
    expect(step({ video: film, items, busy: true })).toEqual({ kind: 'working', done: 1, total: 3 });
    expect(step({ busy: true })).toEqual({ kind: 'working' });
  });
});

describe('video canvas › where everything stands', () => {
  type Rect = { x: number; y: number; width: number; height: number };
  const apart = (a: Rect, b: Rect) => a.x >= b.x + b.width || b.x >= a.x + a.width || a.y >= b.y + b.height || b.y >= a.y + a.height;
  const placesOf = (layout: Row, shots: number, spare: number): Record<string, Rect> => ({
    ...Object.fromEntries(Array.from({ length: shots }, (_, index) => [`shot ${index}`, { ...layout.slot(index), ...layout.size }])),
    ...Object.fromEntries(Array.from({ length: spare }, (_, index) => [`spare ${index}`, { ...layout.spareAt(index), ...layout.size }])),
    ...Object.fromEntries(Array.from({ length: layout.shown + 1 }, (_, index) => [`footage ${index}`, { ...layout.footageAt(index), width: FOOTAGE.width, height: FOOTAGE.height }])),
    ...(layout.screen ? { screen: layout.screen } : {}),
  });

  const panels = [['wide', 1400, 860], ['small laptop', 980, 640], ['stacked', 760, 860], ['narrow', 420, 800]] as const;
  const shapes = [['landscape', 16 / 9], ['square', 1], ['portrait', 9 / 16], ['extreme', 5]] as const;
  const cases = panels.flatMap(([panel, width, height]) => shapes.flatMap(([shape, ratio]) => [1, 6, 14].flatMap((shots) => [true, false]
    .map((monitor) => [`${panel}, ${shape}, ${shots} shots${monitor ? ' and the film' : ''}`, { width, height, ratio, shots, monitor, footage: 9, spare: 3 }] as const))));

  it.each(cases)('keeps everything apart and the film in view: %s', (_label, given) => {
    const layout = filmLayout(given);
    const places = Object.entries(placesOf(layout, given.shots, given.spare));
    for (const [index, [name, rect]] of places.entries()) {
      for (const [other, second] of places.slice(index + 1)) expect(apart(rect, second), `${name} and ${other}`).toBe(true);
    }
    const viewport = { width: given.width, height: given.height };
    for (const everything of [false, true]) {
      const view = filmView(layout, viewport, everything);
      layout.room = headingRoom(layout, view.zoom);
      const box = everything ? layout.bounds.all : layout.bounds.film;
      // The film's heading stands 38 px over it whatever the scale, clear of the footage.
      if (layout.mode !== 'wide') {
        const last = layout.footageAt(layout.shown + (layout.shown < given.footage ? 1 : 0));
        expect(-(last.y + FOOTAGE.height) * view.zoom).toBeGreaterThanOrEqual(59.9);
      }
      expect(view.x + box.left * view.zoom).toBeGreaterThanOrEqual(-0.5);
      expect(view.x + box.right * view.zoom).toBeLessThanOrEqual(viewport.width + 0.5);
      // A stacked board starts at its top and runs on down.
      expect(view.y + box.top * view.zoom).toBeGreaterThanOrEqual(0);
      if (view.zoom > 0.2 && (everything || layout.mode === 'wide')) expect(view.y + box.bottom * view.zoom).toBeLessThanOrEqual(viewport.height - EDGE.bottom + 0.5);
    }
  });

  it('shows more footage once asked, and says there is more until then', () => {
    const given = { width: 1400, height: 860, ratio: 16 / 9, shots: 6, monitor: true, footage: 40 };
    const some = filmLayout(given);
    expect(some.shown).toBeLessThan(40);
    expect(filmLayout({ ...given, expanded: true }).shown).toBe(40);
    expect(filmLayout({ ...given, footage: 3 }).shown).toBe(3);
  });

  // Asked for 2026-12-23: nothing is drawn around the film, so its pictures are its edges.
  it.each(['wide', 'stacked'])('starts and ends the film at its pictures, under both ends of its heading (%s)', (mode) => {
    for (const ratio of [16 / 9, 9 / 16]) {
      const layout = filmLayout({ width: mode === 'wide' ? 1400 : 760, height: 860, ratio, shots: 6, monitor: true, spare: 1 });
      expect(layout.mode).toBe(mode);
      expect(Math.min(layout.screen.x, layout.slot(0).x)).toBeGreaterThanOrEqual(0);
      if (layout.beside) expect(layout.screen).toMatchObject({ x: 0, y: 0 });
      else expect(layout.slot(0).x).toBe(0);
      expect(layout.slot(layout.columns - 1).x + layout.size.width).toBeCloseTo(layout.area.width);
      // What is not in the film stands well further off than one shot from the next.
      if (mode === 'wide') expect(layout.spareAt(0).x - layout.area.width).toBeGreaterThan(48);
    }
  });

  it('has only a screen for a video without shots', () => {
    const layout = filmLayout({ width: 1200, height: 800, ratio: 16 / 9, shots: 0, monitor: true });
    expect(layout.screen.width / layout.screen.height).toBeCloseTo(16 / 9, 1);
    expect(layout.area.height).toBe(layout.screen.height);
  });

  const layout = filmLayout({ width: 1400, height: 860, ratio: 16 / 9, shots: 5, monitor: true, footage: 4, spare: 2 });
  const middle = (index: number) => ({ x: layout.slot(index).x + layout.size.width / 2, y: layout.slot(index).y + layout.size.height / 2 });

  it('drops a shot before or after the one under it, or takes it out of the film', () => {
    const { x, y } = middle(1);
    expect(dropPlace(layout, x - 40, y).index).toBe(1);
    expect(dropPlace(layout, x + 40, y).index).toBe(2);
    // Past the last shot of the last row is the end, and below the film is out.
    expect(dropPlace(layout, layout.area.width - 4, middle(4).y).index).toBe(5);
    expect(dropPlace(layout, x, layout.area.height + 60)).toEqual({ outside: true });
    expect(dropPlace(layout, layout.area.width + 60, y)).toEqual({ outside: true });
  });

  it('runs a line in the gaps, never over a picture', () => {
    for (const given of [{ width: 1400, height: 860 }, { width: 760, height: 860 }]) {
      const board = filmLayout({ ...given, ratio: 9 / 16, shots: 8, monitor: true, footage: 5, spare: 5 });
      const pictures = Object.entries(placesOf(board, 8, 5)).filter(([name]) => !name.startsWith('footage'));
      const targets = [
        ...Array.from({ length: 8 }, (_, index) => ({ name: `shot ${index}`, ...board.slot(index), row: Math.floor(index / board.columns) })),
        ...[0, 1, 2, 3, 4].map((index) => ({ name: `spare ${index}`, ...board.spareAt(index), spare: true })),
      ];
      for (const target of targets) {
        const route = linkRoute(board, 2, target) as Array<[number, number]>;
        for (let index = 1; index < route.length; index += 1) {
          const [[x1, y1], [x2, y2]] = [route[index - 1], route[index]];
          for (const [name, rect] of pictures) {
            const crosses = Math.max(x1, x2) > rect.x + 1 && Math.min(x1, x2) < rect.x + rect.width - 1
              && Math.max(y1, y2) > rect.y + 1 && Math.min(y1, y2) < rect.y + rect.height - 1;
            expect(crosses, `${given.width}: line to ${target.name} over ${name}`).toBe(false);
          }
        }
        const [endX, endY] = route[route.length - 1];
        expect(endX >= target.x && endX <= target.x + board.size.width && endY >= target.y && endY <= target.y + board.size.height).toBe(true);
      }
    }
    expect(roundedPath([[0, 0], [100, 0], [100, 50]])).toBe('M0 0L91 0Q100 0 100 9L100 50');
  });

  it('puts a note beside its shot and inside the board, or as a sheet where there is no room beside', () => {
    const viewport = { width: 1400, height: 860 };
    const view = filmView(layout, viewport);
    for (let index = 0; index < 5; index += 1) {
      const card = { ...layout.slot(index), ...layout.size };
      const at = notePlace({ layout, view, viewport, card, height: 420 });
      expect(at.x).toBeGreaterThanOrEqual(view.x + (card.x + card.width) * view.zoom);
      expect(at.x + NOTE_WIDTH).toBeLessThanOrEqual(viewport.width);
      expect(at.y).toBeGreaterThanOrEqual(0);
      expect(at.y + 420).toBeLessThanOrEqual(viewport.height);
    }
    const narrow = filmLayout({ width: 420, height: 800, ratio: 16 / 9, shots: 5 });
    expect(notePlace({ layout: narrow, view, viewport: { width: 420, height: 800 }, card: { ...narrow.slot(0), ...narrow.size }, height: 300 })).toEqual({ sheet: true });
  });

  // 2026-12-23: a film of one shot keeps the width of three, and its note opened two empty columns away.
  it.each([1, 2])('opens the note of a film of %i right beside its last shot, at the scale of a longer one', (shots) => {
    for (const viewport of [{ width: 1060, height: 800 }, { width: 1700, height: 960 }]) {
      for (const [ratio, monitor] of [[9 / 16, false], [9 / 16, true], [16 / 9, false]] as const) {
        const board = filmLayout({ ...viewport, ratio, shots, monitor });
        const view = filmView(board, viewport);
        const card = { ...board.slot(shots - 1), ...board.size };
        const at = notePlace({ layout: board, view, viewport, card, height: 380 });
        expect(Math.abs(at.x - (view.x + (card.x + card.width) * view.zoom) - 14), `${viewport.width}, ${ratio}, ${monitor}`).toBeLessThanOrEqual(1);
        // Shots taken out and put back do not zoom the board.
        if (ratio < 1) expect(view).toEqual(filmView(filmLayout({ ...viewport, ratio, shots: 3, monitor }), viewport));
      }
    }
    // The film's screen stands over its shots here, and the note does not cover it.
    const viewport = { width: 1400, height: 860 };
    const under = filmLayout({ ...viewport, ratio: 16 / 9, shots, monitor: true });
    const view = filmView(under, viewport);
    const at = notePlace({ layout: under, view, viewport, card: { ...under.slot(0), ...under.size }, height: 380 });
    expect(at.x).toBeGreaterThan(view.x + (under.screen.x + under.screen.width) * view.zoom);
  });

  it('keeps the point under the cursor still while zooming, within limits', () => {
    const before = { x: 30, y: -20, zoom: 0.8 };
    const after = zoomAround(before, 1.3, 200, 150);
    const world = (view: typeof before, screen: number, offset: number) => (screen - offset) / view.zoom;
    expect(world(after, 200, after.x)).toBeCloseTo(world(before, 200, before.x), 6);
    expect(world(after, 150, after.y)).toBeCloseTo(world(before, 150, before.y), 6);
    expect(zoomAround({ x: 0, y: 0, zoom: 1 }, 100, 0, 0).zoom).toBe(2.5);
    expect(zoomAround({ x: 0, y: 0, zoom: 1 }, 0.01, 0, 0).zoom).toBe(0.2);
  });

  it('moves a scene one place either way', () => {
    expect(moveInOrder(['a', 'b', 'c'], 'b', -1)).toEqual(['b', 'a', 'c']);
    expect(moveInOrder(['a', 'b', 'c'], 'b', 1)).toEqual(['a', 'c', 'b']);
  });

  it('has nowhere to go past either end, or for a scene that is not there', () => {
    expect(moveInOrder(['a', 'b'], 'a', -1)).toBeNull();
    expect(moveInOrder(['a', 'b'], 'b', 1)).toBeNull();
    expect(moveInOrder(['a', 'b'], 'z', 1)).toBeNull();
  });
});

describe('video canvas › a pasted link', () => {
  it.each([
    'https://shop.example.com/item/42',
    'http://example.com',
    '  https://example.com/a?b=c#d  \n',
    'HTTPS://EXAMPLE.COM/x',
  ])('takes %j as a product link', (text) => {
    expect(pastedUrl(text)).toBe(text.trim());
  });

  it.each([
    '',
    'example.com',
    'look at https://example.com/item',
    'https://example.com/item and more',
    'https://a.example\nhttps://b.example',
    'ftp://example.com/file',
    'javascript:alert(1)',
    'file:///etc/passwd',
    'https://',
  ])('does not take %j as one', (text) => {
    expect(pastedUrl(text)).toBe('');
  });
});

describe('video canvas › versions and jobs', () => {
  const versions = [{ id: 'v1' }, { id: 'v2' }];

  it('plays the newest version, or the one the user picked while it exists', () => {
    expect(versionToShow(versions, undefined)).toEqual({ id: 'v2' });
    expect(versionToShow(versions, 'v1')).toEqual({ id: 'v1' });
    expect(versionToShow(versions, 'gone')).toEqual({ id: 'v2' });
    expect(versionToShow([], undefined)).toBeNull();
  });

  it('keeps one job per video and kind, and per shot for a new take', () => {
    const render = { dir: 'ad', video_id: 'v', kind: 'render' };
    expect(jobKey(render)).toBe(jobKey({ ...render, phase: 'queue' }));
    expect(jobKey(render)).not.toBe(jobKey({ ...render, dir: 'other' }));
    const take = { dir: 'ad', kind: 'redo', shot: 'shot:a' };
    expect(jobKey(take)).toBe(jobKey({ ...take, phase: 'generate' }));
    expect(jobKey(take)).not.toBe(jobKey({ ...take, shot: 'shot:b' }));
    expect(jobKey(take)).not.toBe(jobKey(render));
  });
  it('keeps one job per new shot', () => {
    const made = { dir: 'ad', kind: 'new_shot', shot: 'draft:n1' };
    expect(jobKey(made)).toBe(jobKey({ ...made, phase: 'generate' }));
    expect(jobKey(made)).not.toBe(jobKey({ dir: 'ad', kind: 'redo', shot: 'draft:n1' }));
  });
});

describe('video canvas › composer instructions', () => {
  const VISUAL_S3 = { full: '修改视频「vids/social」场景 s3 的画面：', short: '场景 s3 的画面：' };
  const COPY_S5 = { full: '修改视频「vids/social」场景 s5 的文案：', short: '场景 s5 的文案：' };
  const PRODUCTION = 'vids/social';

  it('fills an empty composer with the full instruction, caret at the end', () => {
    const merged = mergeComposerInstruction({ current: '', ...VISUAL_S3, production: PRODUCTION });
    expect(merged.value).toBe(VISUAL_S3.full);
    expect(merged.selectionStart).toBe(VISUAL_S3.full.length);
  });

  it('appends a second scene without touching what the user already wrote', () => {
    const current = `${VISUAL_S3.full}背景改成深蓝`;
    const merged = mergeComposerInstruction({ current, ...COPY_S5, production: PRODUCTION });
    expect(merged.value).toBe(`${current}\n${COPY_S5.short}`);
    expect(merged.selectionStart).toBe(merged.value.length);
  });

  it('names the production again when another video was named more recently', () => {
    // Dropping the name here would aim the instruction at whichever video the
    // previous line named — a silent edit to the wrong production.
    const current = `${VISUAL_S3.full}背景改成深蓝\n修改视频「vids/launch」场景 s1 的画面：换个开场`;
    const merged = mergeComposerInstruction({
      current,
      ...COPY_S5,
      production: PRODUCTION,
      otherProductions: ['vids/launch'],
    });
    expect(merged.value).toBe(`${current}\n${COPY_S5.full}`);
  });

  it('keeps the short form once this video is the one named most recently', () => {
    // Negative control for the rule above: the other production appears in the
    // message, but this one was named after it, so the list can stay compact.
    const current = `修改视频「vids/launch」场景 s1 的画面：换个开场\n${VISUAL_S3.full}背景改成深蓝`;
    const merged = mergeComposerInstruction({
      current,
      ...COPY_S5,
      production: PRODUCTION,
      otherProductions: ['vids/launch'],
    });
    expect(merged.value).toBe(`${current}\n${COPY_S5.short}`);
  });

  it('stays compact across a run of edits to the same video', () => {
    // The user's own wording between clicks must not push later entries back
    // to the long form; only another production may do that.
    const current = `${VISUAL_S3.full}背景改成深蓝\n${COPY_S5.short}字太小\n再整体亮一点`;
    const merged = mergeComposerInstruction({
      current,
      full: '修改视频「vids/social」场景 s7 的画面：',
      short: '场景 s7 的画面：',
      production: PRODUCTION,
      otherProductions: [],
    });
    expect(merged.value).toBe(`${current}\n场景 s7 的画面：`);
  });

  it('names the production when the user opened with their own words', () => {
    const current = '这个视频整体节奏偏快';
    const merged = mergeComposerInstruction({ current, ...VISUAL_S3, production: PRODUCTION });
    expect(merged.value).toBe(`${current}\n${VISUAL_S3.full}`);
  });

  it('moves the caret to an entry already written instead of repeating it', () => {
    const current = `${VISUAL_S3.full}背景改成深蓝\n${COPY_S5.short}`;
    const merged = mergeComposerInstruction({ current, ...VISUAL_S3, production: PRODUCTION });
    expect(merged.value).toBe(current);
    expect(merged.selectionStart).toBe(`${VISUAL_S3.full}背景改成深蓝`.length);
  });

  it('recognizes a repeated entry through the short form too', () => {
    const current = `${VISUAL_S3.full}背景改成深蓝\n${COPY_S5.short}字太小`;
    const merged = mergeComposerInstruction({ current, ...COPY_S5, production: PRODUCTION });
    expect(merged.value).toBe(current);
    expect(merged.selectionStart).toBe(current.length);
  });

  it('does not leave a blank line behind trailing whitespace', () => {
    const merged = mergeComposerInstruction({
      current: `${VISUAL_S3.full}背景改成深蓝\n\n  `,
      ...COPY_S5,
      production: PRODUCTION,
    });
    expect(merged.value).toBe(`${VISUAL_S3.full}背景改成深蓝\n${COPY_S5.short}`);
  });

  it('leaves the composer untouched when there is no instruction to add', () => {
    const merged = mergeComposerInstruction({ current: '已经写好的内容', full: '' });
    expect(merged.value).toBe('已经写好的内容');
    expect(merged.selectionStart).toBe('已经写好的内容'.length);
  });

  // Decided 2026-11-11: another version lists the canvas's footage and shots under the ask, one
  // per line, for the user to delete what should not be used, and the caret waits on the ask.
  const ANOTHER = { full: '再做一版「暖光台灯」：', production: '暖光台灯' };
  const LIST = ['用这些素材和镜头：', '- 素材「台灯正面.png」', '- 镜头「台灯亮起」'];

  it('lists the materials under the ask, with the caret at the end of the ask', () => {
    const merged = mergeComposerInstruction({ current: '', ...ANOTHER, lines: LIST });
    expect(merged.value).toBe(['再做一版「暖光台灯」：', ...LIST].join('\n'));
    expect(merged.selectionStart).toBe('再做一版「暖光台灯」：'.length);
  });

  it('adds the ask and its list after what the user wrote, caret on the ask', () => {
    const current = '这个视频整体节奏偏快';
    const merged = mergeComposerInstruction({ current, ...ANOTHER, lines: LIST });
    expect(merged.value).toBe([current, '再做一版「暖光台灯」：', ...LIST].join('\n'));
    expect(merged.selectionStart).toBe(`${current}\n再做一版「暖光台灯」：`.length);
  });

  it('does not list the materials twice when the ask is already there', () => {
    const current = ['再做一版「暖光台灯」：短一点', '用这些素材和镜头：', '- 镜头「台灯亮起」'].join('\n');
    const merged = mergeComposerInstruction({ current, ...ANOTHER, lines: LIST });
    expect(merged.value).toBe(current);
    expect(merged.selectionStart).toBe('再做一版「暖光台灯」：短一点'.length);
  });
});

describe('video canvas › what another version is made from', () => {
  it('lists the footage, then the shots, by the names their cards show', () => {
    const materials = versionMaterials(production({
      assets: [asset('front.png'), { ...asset('nameless'), label: '' }, asset('side.png')],
      shots: [shot('Lamp turning on'), shot('Close-up')],
      drafts: [{ key: 'draft:n1', id: 'n1', kind: 'video', prompt: 'not made yet' }],
      product: { key: 'product', label: 'Desk lamp', facts: [] },
      videos: [video('main')],
    }));

    expect(materials).toEqual([
      { kind: 'footage', name: 'front.png' },
      { kind: 'footage', name: 'side.png' },
      { kind: 'shot', name: 'Lamp turning on' },
      { kind: 'shot', name: 'Close-up' },
    ]);
  });

  it('lists nothing for a canvas without footage or shots, or none at all', () => {
    expect(versionMaterials(production())).toEqual([]);
    expect(versionMaterials(null)).toEqual([]);
  });
});

// Decided 2026-11-11, with the words the product owner confirmed: narration changed on the canvas,
// or the video's voice, goes to VideoStudio as the user's message; product facts keep theirs.
describe('video canvas › what Update asks of VideoStudio', () => {
  const zh = JSON.parse(fs.readFileSync(path.join(__dirname, '../../src/renderer/locales/zh.json'), 'utf8')) as Record<string, string>;
  const tr = (key: string, params: Record<string, unknown> = {}) => String(zh[key] ?? key)
    .replace(/\{(\w+)\}/g, (_match, name: string) => String(params[name] ?? ''));
  const card = (extra: Record<string, unknown> = {}) => ({
    id: 'main',
    label: '暖光台灯带货短视频',
    product_changes: [],
    narration_changes: [],
    voice_wanted: null,
    ...extra,
  });
  const LINE = { position: 2, scene: 'light', text: '暖光不刺眼，看书一整晚也不累' };
  const VOICE = { route_ref: 'orkas-voice', voice_ref: 'zh_female_warm', name: '温暖女声' };
  const PRODUCT = [
    '商品信息改了，请更新视频「暖光台灯带货短视频」：',
    '- 「¥179」改成「¥159」',
    '画面文字和旁白里说到这些的地方，用视频原来的说法和格式改，只补上或改掉变了的部分；其他不动。',
  ];

  it('asks nothing when the app renders the change itself', () => {
    expect(agentUpdateMessage(card(), tr)).toBe('');
  });

  it('asks for narration voiced again in the voice it has', () => {
    expect(agentUpdateMessage(card({ narration_changes: [LINE] }), tr)).toBe([
      '旁白改了，请更新视频「暖光台灯带货短视频」：',
      '- 分镜 2（light）的旁白改成「暖光不刺眼，看书一整晚也不累」',
      '用原来的音色重新配这几句，配出来放不进哪个分镜，就调整那个分镜的时长，其他不动。',
    ].join('\n'));
  });

  it('asks for all narration voiced again in a new voice', () => {
    expect(agentUpdateMessage(card({ narration_changes: [LINE], voice_wanted: VOICE }), tr)).toBe([
      '旁白改了，请更新视频「暖光台灯带货短视频」：',
      '- 分镜 2（light）的旁白改成「暖光不刺眼，看书一整晚也不累」',
      '- 音色换成「温暖女声」（route_ref orkas-voice，voice_ref zh_female_warm）',
      '整条视频的旁白都用新音色重新配，配出来放不进哪个分镜，就调整那个分镜的时长，其他不动。',
    ].join('\n'));
  });

  it('puts a product change first and the narration after it', () => {
    expect(agentUpdateMessage(card({ product_changes: [{ before: '¥179', after: '¥159' }], voice_wanted: VOICE }), tr)).toBe([
      ...PRODUCT,
      '旁白也改了：',
      '- 音色换成「温暖女声」（route_ref orkas-voice，voice_ref zh_female_warm）',
      '整条视频的旁白都用新音色重新配，配出来放不进哪个分镜，就调整那个分镜的时长，其他不动。',
    ].join('\n'));
  });

  it('keeps the product message as it was when only the product changed', () => {
    expect(agentUpdateMessage(card({ product_changes: [{ before: '¥179', after: '¥159' }] }), tr)).toBe(PRODUCT.join('\n'));
  });

  // Decided 2026-12-23: Auto is not a model. VideoStudio draws such a shot in code or generates it.
  const added = (id: string, extra: Row = {}) => ({ key: `draft:${id}`, id, kind: 'video', prompt: `Shot ${id}`, method: 'references', inputs: [], choice: '', ...extra });

  it('leaves a new shot to VideoStudio unless a model was picked by name', () => {
    for (const choice of ['', undefined]) {
      expect(leftToAgent(added('a', { choice }))).toBe(true);
    }
    for (const choice of ['configured-seedance', 'omni']) expect(leftToAgent(added('a', { choice }))).toBe(false);
    expect(leftToAgent(added('a', { kind: 'image' }))).toBe(false);
  });

  it('says where each new shot goes, how long it is, what it shows and what it uses', () => {
    const order = [{ key: 'scene:open', id: 'open' }, { key: 'draft:a', id: '' }, { key: 'draft:failed', id: '' }, { key: 'scene:end', id: 'end' }, { key: 'draft:b', id: '' }];
    const shots = agentShots([
      { draft: added('a', { prompt: '鹈鹕冲过\n终点线' }) },
      { draft: added('b', { prompt: '鹈鹕挥翅膀', duration: 8, method: 'frames', inputs: [{ label: '起跑', asset_id: 'start' }, { label: '领奖', asset_id: 'finish' }] }) },
    ], order);
    expect(agentUpdateMessage(card(), tr, shots)).toBe([
      '请给视频「暖光台灯带货短视频」加上新镜头，再更新视频：',
      '- 第 2 个镜头（id 用 a），约 5 秒：鹈鹕冲过 终点线',
      '- 第 4 个镜头（id 用 b），约 8 秒：鹈鹕挥翅膀',
      '  用上素材「起跑 · 首帧」（start）',
      '  用上素材「领奖 · 尾帧」（finish）',
      '怎么做由你决定，可以用代码画，也可以生成画面；其他不动。',
    ].join('\n'));
  });

  it('puts new shots after the other changes, in one message', () => {
    const text = agentUpdateMessage(card({ product_changes: [{ before: '¥179', after: '¥159' }] }), tr, agentShots([{ draft: added('a') }], [{ key: 'draft:a', id: '' }]));
    expect(text.startsWith(PRODUCT.join('\n'))).toBe(true);
    expect(text).toContain('- 第 1 个镜头（id 用 a）');
  });

  // Reported 2026-12-23: the words and footage given to a shot no model made never reached the
  // Agent, and the update rendered the same still picture again.
  it('says how a shot no model made is to be made again, before the new ones', () => {
    const work = production({ assets: [asset('whale'), asset('sketch')] });
    const end = { key: 'scene:end', kind: 'scene', id: 'end', scene: scene('end', 'asset:whale', 'whale', { duration_sec: 2.96, design: { action: '说明这个视频是\nOrkas 创作的', camera: '缓慢推近' } }) };
    const shots = agentShots([{ draft: added('a') }, { item: end, remake: { added: ['sketch'], removed: ['asset:whale'] } }],
      [{ key: 'scene:open', id: 'open' }, { key: 'draft:a', id: '' }, { key: 'scene:end', id: 'end' }], work, video('main'));
    expect(agentUpdateMessage(card(), tr, shots)).toBe([
      '请按下面写的重做视频「暖光台灯带货短视频」里的这些镜头，再更新视频：',
      '- 第 3 个镜头（id 用 end），约 3 秒：说明这个视频是 Orkas 创作的',
      '  运镜：缓慢推近',
      '  用上素材「sketch」（sketch）',
      '  不再用素材「whale」（whale）',
      '怎么做由你决定，可以用代码画，也可以生成画面；其他不动。',
      '请给视频「暖光台灯带货短视频」加上新镜头，再更新视频：',
      '- 第 2 个镜头（id 用 a），约 5 秒：Shot a',
      '怎么做由你决定，可以用代码画，也可以生成画面；其他不动。',
    ].join('\n'));
  });
});
