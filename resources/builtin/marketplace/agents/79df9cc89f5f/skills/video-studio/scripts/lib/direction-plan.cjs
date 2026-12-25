'use strict';

const { isDeepStrictEqual } = require('node:util');

// This decision is also embedded in the offline editor. It only sees structured
// intent and the confirmed source binding. A style reference is not footage.
function strategy(board, shot) {
  const video = board.production.video;
  const scene = shot.scene3d;
  const method = shot.source ? 'edit' : scene || shot.need === 'graphics' ? 'code'
    : shot.need === 'motion' && video !== 'off' ? 'video'
      : shot.still ? 'animate' : shot.need === 'edit' ? 'edit' : 'code';
  const carry = shot.carry && shot.carry !== 'auto' ? shot.carry
    : shot.join === 'action' ? (method === 'video' ? 'first_frame' : 'motion')
      : shot.join === 'match' ? 'reference' : 'none';
  let physics = scene?.physics;
  if (scene && carry === 'motion' && !physics) {
    // An inherited elastic or liquid action still needs its physics renderer.
    for (let i = board.shots.indexOf(shot)-1; i >= 0; i--) {
      const prior = board.shots[i];
      physics = prior.scene3d?.physics;
      if (physics || !prior.scene3d || (prior.carry && prior.carry !== 'auto'
        ? prior.carry !== 'motion' : prior.join !== 'action')) break;
    }
  }
  const engine = scene && (scene.engine && scene.engine !== 'auto' ? scene.engine
    : physics && physics !== 'none' ? 'blender' : scene.style === 'realistic' ? 'hybrid' : 'three');
  return { method, carry, ...(engine && { engine }) };
}

function execution(board, review, previous) {
  const affected = new Set();
  const checkLocked = new Set();
  const before = new Map(previous?.shots.map((s, i) => [s.id, { shot: s, prior: previous.shots[i - 1] }]));
  const design = b => b && [b.looks.find(l => l.id === b.look), b.aspect, b.fps, b.model, b.creative?.art, b.production?.video];
  const redesign = !isDeepStrictEqual(design(board), design(previous));
  const subjects = (b, s) => s.subjects.map(id => b.subjects.find(row => row.id === id));
  const visual = ({ locked, redo, feedback, line, voice, screen, sound, cue_in, cue_out, limit, retries, estimate, accept, framing,
    ...s }) => ({ ...s, ...(s.dialogue && { line }) });
  const upstream = new Set();
  const shots = board.shots.map((s, i) => {
    const { start, end, transition_frames, zoom, image_ids, join } = review.shots[i];
    const { method, carry, engine } = strategy(board, s);
    const from = carry !== 'none' && board.shots[i - 1]?.id;
    const old = before.get(s.id);
    const changed = !old || redesign || !isDeepStrictEqual(visual(old.shot), visual(s))
      || !isDeepStrictEqual(subjects(board, s), subjects(previous, old.shot))
      || (from && (old.prior?.id !== from || upstream.has(from))) || s.redo;
    const mix = !old || old.prior?.id !== board.shots[i - 1]?.id || ['line', 'voice', 'screen', 'sound', 'cue_in', 'cue_out', 'feedback'].some(k => s[k] !== old.shot[k])
      || board.creative?.voice !== previous?.creative?.voice;
    if (s.locked) {
      if (old && (changed || mix)) checkLocked.add(s.id);
    } else {
      if (changed || mix) affected.add(s.id);
      if (changed) upstream.add(s.id);
    }
    const checks = review.findings.filter(f => f.shot === s.id).map(f => f.code);
    if (method === 'edit' && !s.source) checks.push('SOURCE_REQUIRED');
    if (s.need === 'motion' && board.production.video === 'off' && !s.source) checks.push('LOCAL_MOTION');
    if (s.estimate > s.limit) checks.push('OVER_LIMIT');
    return { id: s.id, start, end, method, carry, ...(engine && { engine }), ...(from && { from }), locked: !!s.locked,
      task: s.locked ? 'locked' : changed ? 'visual' : mix ? 'edit' : 'reuse',
      source: s.source, trim: s.trim ?? 0, still: s.still, references: image_ids, style: s.style,
      transition_frames, zoom, alignment: join?.match, inspect_frames: join?.inspect_frames,
      audio: { voice: s.voice || board.creative?.voice, line: s.line, sound: s.sound,
        in: start + (s.cue_in ?? 0), out: start + (s.cue_out ?? s.frames), caption: s.screen },
      acceptance: s.accept || s.end || s.action, checks, estimate: s.estimate, limit: s.limit, retries: s.retries };
  });
  for (const s of shots) {
    if (board.delivery) s.task = s.locked ? 'locked' : 'delivered';
    else if (board.tasks && Object.hasOwn(board.tasks, s.id)) s.task = board.tasks[s.id];
  }
  const estimate = shots.reduce((sum, s) => sum + (s.estimate || 0), 0);
  return { revision: board.revision, mode: board.mode, next: board.next, ...board.production,
    fps: board.fps, frames: review.frames, aspect: board.aspect, look: board.looks.find(l => l.id === board.look),
    subjects: board.subjects, music: board.creative?.music, known_credits: Math.round(estimate * 1000) / 1000,
    unpriced: shots.filter(s => s.method === 'video' && s.estimate === undefined).map(s => s.id),
    over_limit: estimate > board.production.limit, affected: board.affected || [...affected],
    check_locked: board.check_locked || [...checkLocked], inspection: board.inspection, shots };
}

module.exports = { strategy, execution };
