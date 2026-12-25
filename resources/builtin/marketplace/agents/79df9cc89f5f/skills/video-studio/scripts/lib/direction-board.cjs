'use strict';

const { isDeepStrictEqual } = require('node:util');
const { estimateNarrationDuration } = require('./narration-timing.cjs');
const { match, anchors } = require('./direction-match.cjs');
const { validateScene, tuneScene } = require('./direction-scene.cjs');
const { applyStyle } = require('./direction-style.cjs');

function check(condition, message, code = 'INPUT') {
  if (!condition) throw Object.assign(new Error(message), { boardCode: code });
}
function fields(value, names) {
  check(value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).every(key => names.includes(key)), 'Check the request fields and operation.');
}
function list(values, max, min = 0) {
  check(Array.isArray(values) && values.length >= min && values.length <= max,
    `Expected a list of ${min} to ${max} entries.`);
  return values;
}
function one(value, options) {
  check(options.includes(value), `Choose one of ${options.join(', ')}.`);
}
function id(value) {
  check(typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(value),
    'Use a short stable ID with letters, digits, underscores or hyphens.');
  return value;
}
function unique(values) {
  const set = new Set(values.map(id));
  check(set.size === values.length, 'Remove duplicate IDs.');
  return set;
}
function text(value, required = true) {
  check(typeof value === 'string' && value.length <= 1600 && (!required || value.trim())
    && !/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(value), 'Check required text and the 1600-character field limit.');
}

function validateStyle(style) {
  fields(style, ['name', 'palette', 'brief']);
  text(style.brief, style.palette === undefined);
  check(style.brief.length <= 500, 'Shorten the style description.');
  if (style.palette === undefined && style.name === undefined) return;
  text(style.name);
  check(style.name.length <= 60, 'Shorten the style name.');
  check(list(style.palette, 3, 3).every(c => typeof c === 'string' && /^#[a-f0-9]{6}$/i.test(c)),
    'Use three six-digit colours for shadows, midtones and highlights.');
}

// The caller resolves the meaning of the brief. This table only handles facts, never user prose.
const modes = { single: 'quick', sequence: 'smart', 'shot-control': 'director', continuity: 'director' };
function route({ scope, output, mode = 'auto', shots = [] }) {
  one(output, ['script', 'storyboard', 'video']);
  one(scope, Object.keys(modes));
  one(mode, ['auto', 'quick', 'smart', 'director']);
  for (const shot of list(shots, 300)) {
    fields(shot, ['join', 'locked']);
    if (shot.join !== undefined) one(shot.join, joins);
    if (shot.locked !== undefined) check(typeof shot.locked === 'boolean', 'Expected a true or false lock.');
  }
  const directed = shots.some(shot => ['match', 'action'].includes(shot.join) || shot.locked);
  const selected = mode === 'auto' ? (directed ? 'director' : modes[scope]) : mode;
  return { mode: selected, next: output !== 'video' ? 'document' : 'board' };
}

const shotKeys = ['id', 'frames', 'action', 'camera', 'sound', 'line', 'dialogue', 'start', 'end',
  'motion', 'subjects', 'still', 'join', 'bridge', 'locked', 'redo', 'purpose', 'screen', 'focus',
  'anchor', 'end_anchor', 'align', 'transition_frames', 'scene', 'prompt_override', 'feedback', 'voice', 'cue_in', 'cue_out',
  'need', 'source', 'trim', 'carry', 'accept', 'limit', 'retries', 'estimate', 'scene3d', 'framing'];
const boardKeys = ['scope', 'mode', 'output', 'title', 'language', 'fps', 'aspect', 'look', 'looks',
  'subjects', 'shots', 'model', 'creative', 'production'];
const creativeKeys = ['goal', 'audience', 'concept', 'story', 'art', 'music', 'voice', 'materials', 'edit', 'notes'];
const models = ['generic', 'seedance', 'kling', 'veo', 'runway', 'wan', 'minimax', 'vidu', 'omni'];
const joins = ['cut', 'match', 'action', 'sound', 'occlusion', 'reset'];

function validate(board) {
  text(board.title);
  const credits = value => check(value === undefined || (Number.isFinite(value) && value >= 0
    && value <= 1e9 && Math.round(value * 1000) / 1000 === value), 'Use nonnegative credits with up to three decimals.');
  if (board.production !== undefined) {
    fields(board.production, ['video', 'limit']);
    one(board.production.video, ['auto', 'off', 'hybrid']);
    credits(board.production.limit);
  }
  if (board.creative !== undefined) {
    fields(board.creative, creativeKeys);
    for (const value of Object.values(board.creative)) text(value, false);
  }
  check(Number.isInteger(board.fps) && board.fps >= 1 && board.fps <= 120, 'Use an integer fps from 1 to 120.');
  check(typeof board.aspect === 'string' && /^[1-9]\d{0,4}:[1-9]\d{0,4}$/.test(board.aspect),
    'Give the aspect as width:height, for example 16:9 or 4:5.');
  one(board.model, models);
  check(typeof board.language === 'string' && /^[a-z]{2,3}(-[a-zA-Z0-9]{2,8}){0,2}$/.test(board.language),
    'Choose a language code, for example en or zh-CN.');
  const looks = unique(list(board.looks, 4, 1).map(item => {
    fields(item, ['id', 'light', 'palette', 'still', 'name']);
    text(item.light);
    if (item.name !== undefined) text(item.name);
    if (item.still !== undefined) id(item.still);
    check(list(item.palette, 5, 2).every(color => typeof color === 'string' && /^#[a-f0-9]{6}$/i.test(color)),
      'Use six-digit hex colours.');
    return item.id;
  }));
  if (!looks.has(board.look)) {
    throw Object.assign(new Error('Set look to one of the listed looks[].id values.'), {
      boardCode: 'INPUT', field: 'look', allowed: [...looks],
    });
  }
  const subjects = unique(list(board.subjects, 100).map(item => {
    fields(item, ['id', 'kind', 'look', 'asset']);
    one(item.kind, ['character', 'product', 'place']);
    text(item.look);
    if (item.asset !== undefined) id(item.asset);
    return item.id;
  }));
  let frames = 0;
  unique(list(board.shots, 300, 1).map((shot, index) => {
    fields(shot, [...shotKeys, 'style']);
    if (shot.style !== undefined) validateStyle(shot.style);
    if (shot.need !== undefined) one(shot.need, ['edit', 'graphics', 'motion', 'still']);
    if (shot.source !== undefined) id(shot.source);
    if (shot.trim !== undefined) check(Number.isInteger(shot.trim) && shot.trim >= 0 && shot.trim <= board.fps * 86400,
      'Set trim to the first usable source frame.');
    if (shot.accept !== undefined) text(shot.accept, false);
    if (shot.carry !== undefined) one(shot.carry, index && ['match', 'action', 'occlusion'].includes(shot.join)
      ? ['auto', 'none', 'first_frame', 'reference', 'motion'] : ['auto', 'none']);
    credits(shot.limit);
    credits(shot.estimate);
    if (shot.retries !== undefined) check(Number.isInteger(shot.retries) && shot.retries >= 0 && shot.retries <= 2,
      'Set a whole retry limit from 0 to 2.');
    check(board.production || !['need', 'source', 'trim', 'limit', 'estimate', 'retries', 'accept', 'carry'].some(k => k in shot),
      'Choose a production strategy before adding execution settings.');
    check(Number.isSafeInteger(shot.frames) && shot.frames > 0, 'Each shot needs a positive frame count.');
    if (shot.scene3d !== undefined) validateScene(shot, board, index, check);
    if (shot.framing !== undefined) {
      const f = shot.framing;
      fields(f, ['asset', 'frame', shot.scene3d ? 'key' : 'scene']);
      check(board.output === 'video' && !shot.source && (shot.scene3d || shot.need === 'graphics'),
        'Use a local video scene for a framing render.');
      id(f.asset);
      check(Number.isInteger(f.frame) && f.frame >= 0 && f.frame < shot.frames, 'Pick a frame inside the shot.', 'FRAME');
      if (shot.scene3d) check(typeof f.key === 'string' && /^[0-9a-f]{64}$/.test(f.key), 'Use the frame3d key.');
      else text(f.scene);
    }
    frames += shot.frames;
    check(frames <= 600 * board.fps, 'Split boards over ten minutes.');
    text(shot.action);
    for (const key of ['camera', 'sound', 'line', 'start', 'end', 'purpose', 'screen', 'bridge', 'scene', 'prompt_override', 'voice', 'feedback']) {
      if (shot[key] !== undefined) text(shot[key], false);
    }
    const { cue_in: begin = 0, cue_out: end = shot.frames } = shot;
    check(Number.isSafeInteger(begin) && Number.isSafeInteger(end) && begin >= 0 && begin < end && end <= shot.frames,
      'Set caption and voice in/out to ordered frames within the shot.');
    for (const key of ['locked', 'redo', 'dialogue']) {
      if (shot[key] !== undefined) check(typeof shot[key] === 'boolean', 'Expected a true or false flag.');
    }
    check(!shot.locked || !shot.redo, 'Cancel the redo before locking the shot.', 'LOCKED');
    if (shot.still !== undefined) id(shot.still);
    if (shot.align !== undefined) {
      check(shot.join === 'match', 'Use feature alignment on a match join.');
      one(shot.align, ['center', 'top', 'bottom']);
    }
    for (const anchor of [shot.anchor, shot.end_anchor]) {
      if (anchor === undefined) continue;
      fields(anchor, ['asset', 'box']);
      id(anchor.asset === undefined ? shot.still : anchor.asset);
      if (anchor.box === undefined) continue;
      const [x, y, w, h] = list(anchor.box, 4, 4);
      check(anchor.box.every(Number.isFinite) && x >= 0 && y >= 0 && w > 0 && h > 0 && x + w <= 1 && y + h <= 1,
        'Choose an anchor search area inside the image.');
    }
    if (shot.transition_frames !== undefined) {
      const limit = index ? Math.min(shot.frames, board.shots[index - 1].frames) : 0;
      check(Number.isSafeInteger(shot.transition_frames) && shot.transition_frames >= 0 && shot.transition_frames <= limit,
        'Use a whole transition frame count that fits both shots.');
    }
    if (shot.motion !== undefined) one(shot.motion, ['still', 'left', 'right', 'in', 'out', 'up', 'down']);
    if (shot.focus !== undefined) one(shot.focus, ['left', 'center', 'right']);
    if (shot.join !== undefined) one(shot.join, index === 0 ? ['cut'] : joins);
    for (const ref of unique(list(shot.subjects, 12))) {
      check(subjects.has(ref), 'A shot references an unknown subject.');
    }
    return shot.id;
  }));
  return frames;
}

function start(request) {
  fields(request, ['op', ...boardKeys]);
  const { op, ...input } = request;
  const board = { subjects: [], language: 'en', model: 'generic', ...input };
  if (op === 'plan') {
    board.looks ??= [{ id: 'source', light: 'Preserve source lighting', palette: ['#111111', '#ffffff'] }];
    board.look ??= board.looks[0]?.id;
    board.shots = list(board.shots, 300, 1).map(shot => ({ subjects: [], ...shot }));
  }
  // Round cumulative boundaries so fractional frames do not add up across a cut.
  let elapsed = 0;
  board.shots = list(board.shots, 300, 1).map(shot => {
    if (shot?.seconds === undefined) return shot;
    const { seconds, ...rest } = shot;
    check(rest.frames === undefined && Number.isFinite(seconds) && seconds > 0,
      'Specify either positive seconds or a positive frame count for each shot.');
    const start = Math.round(elapsed * board.fps);
    elapsed += seconds;
    return { ...rest, frames: Math.round(elapsed * board.fps) - start };
  });
  validate(board);
  const decision = route({ ...board, shots: board.shots.map(({ join, locked }) => ({ join, locked })) });
  check(op !== 'plan' || board.production, 'Supply a production strategy.');
  return { ...board, mode: decision.mode, next: decision.next === 'board' ? 'review' : decision.next };
}

function change(previous, request) {
  check(previous && request.base === previous.revision, 'Open the current board before editing or confirming.', 'STALE');
  const board = structuredClone(previous);
  if (request.op === 'approve') {
    fields(request, ['op', 'base']);
    check(board.next === 'review' && board.output === 'video', 'Only a waiting video board can be confirmed.');
    board.next = 'produce';
    board.approvedAt = new Date().toISOString();
  } else if (request.op === 'complete') {
    fields(request, ['op', 'base', 'ids']);
    check(board.next === 'produce', 'A redo can be closed only after storyboard review.');
    for (const key of unique(list(request.ids, board.shots.length, 1))) {
      const shot = board.shots.find(item => item.id === key);
      check(shot?.redo, 'Close only outstanding shot requests.');
      shot.redo = false;
    }
  } else {
    one(request.op, ['revise']);
    fields(request, ['op', 'base', 'changes', 'look', 'subjects', 'looks', 'order', 'creative', 'descriptions', 'title', 'production', 'style']);
    if (request.title !== undefined) board.title = request.title;
    if (request.creative !== undefined) {
      fields(request.creative, creativeKeys);
      board.creative = { ...board.creative, ...request.creative };
    }
    if (request.descriptions !== undefined) {
      check(request.subjects === undefined, 'Edit descriptions separately from replacing subjects.');
      const pending = new Map(board.subjects.map(subject => [subject.id, subject]));
      for (const row of list(request.descriptions, pending.size, 1)) {
        fields(row, ['id', 'look']);
        check(pending.has(row.id), 'Use each existing subject ID at most once.');
        pending.get(row.id).look = row.look;
        pending.delete(row.id);
      }
    }
    const edits = new Map();
    for (const item of list(request.changes === undefined ? [] : request.changes, board.shots.length)) {
      fields(item, [...shotKeys, 'tuning']);
      check(!edits.has(id(item.id)), 'Apply at most one edit per shot.');
      edits.set(item.id, item);
    }
    for (const key of ['look', 'looks', 'subjects', 'production']) {
      if (request[key] !== undefined) board[key] = request[key];
    }
    const byId = new Map(board.shots.map(shot => [shot.id, shot]));
    for (const [key, edit] of edits) {
      const shot = byId.get(key);
      check(shot, 'Choose a shot on the current board.');
      if (shot.locked) check(edit.locked === false && Object.keys(edit).length === 2,
        'Unlock this shot separately before changing it.', 'LOCKED');
      if (edit.join !== undefined && edit.join !== 'match' && edit.align === undefined) delete shot.align;
      if (edit.join !== undefined && !['match', 'action', 'occlusion'].includes(edit.join) && edit.carry === undefined) {
        delete shot.carry;
      }
      const { tuning, ...patch } = edit;
      if (tuning !== undefined) {
        check(!Object.hasOwn(patch, 'scene3d'), 'Edit the scene or its settings separately.');
        tuneScene(shot, tuning, check);
      }
      Object.assign(shot, patch);
      if (patch.scene3d === null) delete shot.scene3d;
    }
    if (request.style !== undefined) {
      if (request.style !== null) validateStyle(request.style);
      check(applyStyle(board, previous, request.style) > 0,
        'Unlock a shot in a separate revision before editing the style.', 'LOCKED');
    }
    if (request.order !== undefined) {
      board.shots = [...unique(list(request.order, byId.size, byId.size))].map(key => byId.get(key));
      check(board.shots.every(Boolean), 'Use the current shot IDs exactly once.');
    }
    const selected = b => b.looks.find(item => item.id === b.look);
    const visible = (b, shot) => shot.subjects.map(ref => b.subjects.find(item => item.id === ref));
    // A camera or staging change invalidates the still. Keep it for copy and sound edits.
    const composition = (b, s) => [selected(b), s.style, b.creative?.art, visible(b, s), s.scene3d, s.frames, s.action,
      s.scene, s.camera, s.start, s.end, s.focus, s.motion, s.need, s.source, s.join, s.carry];
    for (const before of previous.shots) {
      const after = byId.get(before.id);
      if (!before.framing || before.locked || edits.get(before.id)?.framing !== undefined) continue;
      if (!isDeepStrictEqual(composition(previous, before), composition(board, after))) delete after.framing;
    }
    validate(board);
    let offset = 0;
    previous.shots.forEach((before, i) => {
      const after = board.shots[i];
      if (before.locked) {
        check(before.id === after.id && offset === 0 && isDeepStrictEqual(selected(previous), selected(board))
          && isDeepStrictEqual(visible(previous, before), visible(board, after)),
        'A locked shot would move or change appearance. Keep its timing and references or unlock it first.', 'LOCKED');
      }
      offset += after.frames - before.frames;
    });
    check(!isDeepStrictEqual(board, previous), 'There are no changes to apply.');
    const creative = b => ({ production: b.production, title: b.title, creative: b.creative, look: selected(b), subjects: b.subjects,
      shots: b.shots.map(({ locked, redo, ...shot }) => shot) });
    if (board.output === 'video' && !isDeepStrictEqual(creative(board), creative(previous))) {
      board.next = 'review';
      delete board.approvedAt;
    }
  }
  delete board.delivery;
  return board;
}

// These are writing treatments. The configured generation service alone determines accepted inputs.
function prompt(board, shot, subjects, light) {
  const style = shot.style;
  const direction = style?.palette
    ? [style.name, style.brief, 'Shadows to highlights ' + style.palette.join(' / ')].filter(Boolean).join('. ')
    : style?.brief;
  if (shot.prompt_override?.trim()) return shot.prompt_override + (direction ? '\n' + direction : '');
  if (style) light = style.palette ? direction : [light, direction].filter(Boolean).join('. ');
  const refs = [...new Set(subjects.map(subject => subject.asset).filter(Boolean))];
  const focus = subjects.map(subject => subject.asset
    ? `Image ${refs.indexOf(subject.asset) + 1} (${subject.kind}) — ${subject.look}`
    : subject.look).join('. ');
  const opening = shot.start && 'Open on ' + shot.start;
  const ending = shot.end && 'Land on ' + shot.end;
  const travel = shot.motion && 'Screen movement ' + shot.motion;
  const motion = [shot.action, travel, shot.camera].filter(Boolean).join('. ');
  const continuity = shot.focus && 'Keep the visual anchor ' + shot.focus + ' in frame';
  const duration = Number((shot.frames / board.fps).toFixed(3));
  const take = `One continuous ${duration}s take`;
  const identity = focus && 'Preserve appearance and materials. ' + focus;
  const movement = shot.camera && 'Camera path — ' + shot.camera;
  const visual = {
    seedance: [focus, take, opening, shot.action, travel, movement, ending, light],
    kling: [opening, ending, identity, 'Between those poses — ' + motion, light],
    veo: [take, movement, light, focus, opening, shot.action, travel, ending],
    runway: [motion, opening, ending, 'Maintain a single smooth movement', focus, light],
    wan: [identity, light, opening, 'Action through the shot — ' + motion, ending],
    minimax: [light, movement, opening, shot.action, travel, identity, ending],
    vidu: [opening, 'Animate through to the closing pose — ' + motion, ending, light, focus],
    omni: [focus, 'Compose one scene using those roles', movement, light, opening, shot.action, travel, ending],
    generic: [opening, focus, motion, light, ending],
  }[board.model];
  return [...visual, continuity, shot.dialogue && shot.line && 'Spoken dialogue ' + JSON.stringify(shot.line),
    'No music', 'No on-screen text or subtitles'].filter(Boolean).join('. ') + '.';
}

// Share the frame clock with the editable sheet. Pre-measurement projects
// keep direct cuts unless the editor explicitly supplies a blend.
function clock(shot, prev, start, fps, automatic) {
  const duration = shot.transition_frames ?? (shot.join === 'match' && automatic
    ? Math.min(prev.frames, shot.frames, Math.max(1, Math.round(fps * 0.4))) : 0);
  const begin = start - Math.floor(duration / 2);
  return { start, end: start + shot.frames, frames: shot.frames, transition_frames: duration,
    window: [begin, begin + duration], inspect_frames: [start - 1, start] };
}

function briefs(board) {
  const findings = [];
  const subjects = new Map(board.subjects.map(item => [item.id, item]));
  const look = board.looks.find(item => item.id === board.look);
  let frame = 0;
  const shots = board.shots.map((shot, index) => {
    const prev = board.shots[index - 1];
    const visible = shot.subjects.map(ref => subjects.get(ref));
    const report = (role, code, fix) => findings.push({ role, code, shot: shot.id, fix,
      ...(role === 'edit' ? { pair: [prev.id, shot.id] } : {}) });
    if (!shot.camera?.trim()) report('camera', 'FRAMING', 'Specify the framing and camera path.');
    if (!shot.start?.trim() || !shot.end?.trim()) report('camera', 'ENDS', 'Describe the opening and closing positions.');
    if (visible.some(item => item.kind !== 'place' && !item.asset)) {
      report('art', 'REFERENCE', 'Match the visible subject to a source or plan a key image before pricing.');
    }
    if (!shot.sound?.trim()) report('sound', 'CUE', 'Specify the cue or intentional silence.');
    const estimated = estimateNarrationDuration(shot.line || '').estimatedSec;
    if (estimated > ((shot.cue_out ?? shot.frames) - (shot.cue_in ?? 0)) / board.fps) report('sound', 'CROWDED', 'Shorten the line or allow more frames.');
    if (prev && shot.join !== 'reset') {
      if (!shot.join || (shot.join !== 'cut' && !shot.bridge?.trim())) {
        report('edit', 'BRIDGE', 'Name the common action, shape or sound across this join.');
      }
      if (['left:right', 'right:left', 'up:down', 'down:up', 'in:out', 'out:in'].includes(prev.motion + ':' + shot.motion)) {
        report('edit', 'AXIS', 'Match travel direction or establish a deliberate reversal.');
      }
      if (shot.join === 'match' && prev.focus && shot.focus && prev.focus !== shot.focus) {
        report('edit', 'POSITION', 'Align the matching feature on both sides of the cut.');
      }
      if (shot.join === 'action' && !prev.subjects.some(ref => shot.subjects.includes(ref))) {
        report('edit', 'SUBJECT', 'Check that the moving subject carries across the cut.');
      }
    }
    const { window, inspect_frames, ...timing } = clock(shot, prev, frame, board.fps, !!board.samples);
    frame = timing.end;
    const alignment = shot.join === 'match' ? match(board, ...anchors(prev, shot), shot.align) : null;
    if (alignment?.status === 'unmeasured') report('edit', 'ANCHOR', 'No clear match. Check the same feature on both frames.');
    if (alignment?.crop) report('edit', 'CROP', 'Check the shifted framing for exposed edges or a cropped subject.');
    return { id: shot.id, ...timing, estimated_sec: estimated, zoom: [alignment?.incoming?.zoom ?? 1, 1],
      image_ids: [...new Set(visible.map(item => item.asset).filter(Boolean))],
      references: visible.filter(item => item.asset).map(({ id, asset }) => ({ id, asset })),
      prompt: prompt(board, shot, visible, look.light), ...(prev ? { join: {
        from: prev.id, outgoing: prev.end, incoming: shot.start, via: shot.join, cue: shot.bridge,
        inspect_frames, window, ...(alignment && { match: alignment }),
      } } : {}) };
  });
  for (const [i, plan] of shots.entries()) {
    if (plan.join?.match?.outgoing) shots[i - 1].zoom[1] = plan.join.match.outgoing.zoom;
  }
  return { model: board.model, frames: frame, shots, findings };
}

// A neighbouring change can reframe a locked shot without touching its source or timing.
function checkLocked(previous, review) {
  if (!previous.shots.some(s => s.locked)) return;
  const before = briefs(previous);
  const settings = ({ shots }, i) => [shots[i].join?.match?.incoming, shots[i + 1]?.join?.match?.outgoing,
    shots[i + 1]?.transition_frames ?? 0];
  previous.shots.forEach((shot, i) => {
    if (shot.locked) check(isDeepStrictEqual(settings(before, i), settings(review, i)),
      'This join would change a locked shot. Unlock it first.', 'LOCKED');
  });
}

module.exports = { check, fields, id, route, validate, start, change, prompt, clock, briefs, checkLocked };
