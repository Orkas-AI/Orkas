'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const { check, fields, id } = require('./direction-board.cjs');

const digest = data => createHash('sha256').update(data).digest('hex');

// Match the renderer's cumulative rounding. An overlay never lengthens a scene.
function timeline(manifest, board) {
  let time = 0, frame = 0;
  const rows = new Map();
  for (const scene of manifest.scenes) {
    const clips = (scene.clips || []).filter(c => c.at === undefined);
    const duration = clips.length ? clips.reduce((n, c) => n + c.dur, 0) : scene.duration;
    check(Number.isFinite(duration) && duration > 0 && !rows.has(id(scene.id)), 'Resolve duplicate or invalid scenes.', 'TIMELINE');
    time += duration;
    const end = Math.max(frame + 1, Math.round(time * board.fps));
    rows.set(scene.id, { scene, clips, start: frame, frames: end - frame });
    frame = end;
  }
  check(rows.size === board.shots.length && board.shots.every(s => rows.has(s.id)),
    'Resolve added, split or missing scenes by ID before syncing.', 'TIMELINE');
  return rows;
}

function reconcile(io, board, request, video, delivery) {
  fields(request, ['op', 'base', 'direction', 'manifest']);
  check(board?.production && board.output === 'video' && request.base === board.revision, 'Open the current video plan.', 'STALE');
  const { direction = 'compare' } = request;
  check(['compare', 'pull', 'push'].includes(direction), 'Choose compare, pull or push.');
  const file = io.file('videos/' + video + '/manifest.json');
  const bytes = () => {
    check(fs.lstatSync(file).isFile() && fs.statSync(file).size <= 8 * 1024 * 1024, 'Check the local manifest.', 'PATH');
    return fs.readFileSync(file);
  };
  const data = bytes(), version = digest(data);
  const manifest = JSON.parse(data.toString('utf8').replace(/^\uFEFF/, ''));
  check(manifest.id === video && [3, 4].includes(manifest.schema_version) && manifest.canvas?.fps === board.fps
    && Array.isArray(manifest.scenes), 'Use the matching editable timeline and frame rate.', 'TIMELINE');
  if (direction === 'push') {
    check(board.next === 'produce', 'Confirm the current video plan before applying edits.', 'REVIEW');
    check(version === request.manifest, 'The timeline changed. Compare both versions again.', 'STALE');
  }
  const rows = timeline(manifest, board);
  if (delivery) {
    const { width, height } = manifest.canvas;
    const [w, h] = board.aspect.split(':').map(Number);
    const frames = board.shots.reduce((total, s) => total + s.frames, 0);
    // A linked title has no inline value. Compare the same quoted fact that
    // the desktop's delivery hash covers, without changing the product link.
    let facts;
    for (const shot of board.shots) {
      const text = rows.get(shot.id).scene.text;
      const title = text?.screen ?? text?.title;
      if (title?.fact_id === undefined) continue;
      facts ??= new Map(io.json(io.file('product.json')).facts.map(f => [f.id, f.text]));
      check(facts.get(title.fact_id) === (shot.screen || ''), 'Check the on-screen product facts.', 'TIMELINE');
    }
    check(delivery.fps === board.fps && delivery.canvas === width + 'x' + height &&
      Math.abs(width * h - height * w) <= Math.max(w, h) && Math.abs(delivery.duration * board.fps - frames) < 0.5 &&
      board.shots.every(s => !s.source || s.scene3d || rows.get(s.id).clips.length === 1),
      'Check the delivered format, duration and source clips.', 'TIMELINE');
  }
  const order = [...rows.keys()];
  const changes = [], changed = [], narration = [];
  let start = 0;
  for (const [index, shot] of board.shots.entries()) {
    const { scene, clips, frames, start: at } = rows.get(shot.id);
    const edit = { id: shot.id };
    const title = scene.text?.screen ?? scene.text?.title;
    if (title?.value !== undefined && title.value !== (shot.screen || '')) {
      edit.screen = title.value;
      title.value = shot.screen || '';
    }
    if (!shot.dialogue && (scene.narration?.text || '') !== (shot.line || '')) {
      edit.line = scene.narration?.text || '';
      const words = shot.line?.trim();
      if (words) {
        scene.narration = { text: words };
        narration.push(shot.id);
      } else delete scene.narration;
    }
    if (frames !== shot.frames) {
      check(direction !== 'push' || (!manifest.absolute_page && clips.length <= 1
        && !scene.narration?.asset && !(scene.clips || []).some(c => c.at !== undefined)),
      'Retiming this layered or voiced scene requires an explicit edit.', 'TIMELINE');
      edit.frames = frames;
      if (clips.length) clips[0].dur = shot.frames / board.fps;
      else scene.duration = shot.frames / board.fps;
    }
    if (clips.length === 1 && !shot.scene3d && (shot.source || direction === 'pull')) {
      const clip = clips[0];
      if (clip.asset !== shot.source || Math.round(clip.in * board.fps) !== (shot.trim || 0)) {
        edit.source = id(clip.asset);
        edit.trim = Math.round(clip.in * board.fps);
        if (shot.source) {
          clip.asset = shot.source;
          clip.in = (shot.trim || 0) / board.fps;
        }
      }
    }
    const moved = order[index] !== shot.id;
    const edited = Object.keys(edit).length > 1;
    if (edited || moved) changed.push(shot.id);
    if (edited) changes.push(edit);
    if (direction !== 'compare') check(!shot.locked || !(moved || edited || start !== at),
      'The timeline and a locked shot disagree. Resolve it before syncing.', 'LOCKED');
    start += shot.frames;
  }
  const result = { ok: true, revision: board.revision, manifest: version, changed, narration_required: narration };
  if (!changed.length || direction === 'compare') return { result };
  check(manifest.schema_version !== 4, 'Use video.import with the current storyboard receipt for this timeline.', 'TIMELINE');
  if (direction === 'pull') return { patch: { op: 'revise', base: board.revision, changes, order } };
  manifest.scenes = board.shots.map(s => rows.get(s.id).scene);
  const after = timeline(manifest, board);
  check(board.shots.every(s => after.get(s.id).frames === s.frames), 'Resolve fractional timings on the timeline.', 'TIMELINE');
  const next = Buffer.from(JSON.stringify(manifest, null, 2) + '\n');
  const temp = path.join(path.dirname(file), '.sync-' + randomUUID());
  fs.writeFileSync(temp, next, { flag: 'wx' });
  try {
    check(io.current()?.revision === board.revision && digest(bytes()) === version, 'Reopen the changed timeline.', 'STALE');
    fs.renameSync(temp, file);
  } finally { fs.rmSync(temp, { force: true }); }
  return { result: { ...result, manifest: digest(next) } };
}

// Swap a single, validated plate. Leave editorial tracks, artwork, timing and
// the published cut untouched. Never flatten a complex edit to make it fit.
function applyTake(io, board, shot, asset, expected) {
  const name = 'videos/' + io.video + '/manifest.json';
  const file = io.file(name);
  const bytes = () => io.bytes(io.file(name), 8 * 1024 * 1024);
  const before = bytes();
  check(digest(before) === expected, 'Compare against the current timeline again.', 'STALE');
  const manifest = JSON.parse(before.toString('utf8').replace(/^\uFEFF/, ''));
  check([3, 4].includes(manifest.schema_version) && manifest.id === io.video && manifest.canvas?.fps === board.fps
    && Array.isArray(manifest.scenes) && !manifest.absolute_page, 'Open the matching shot timeline.', 'TIMELINE');
  const rows = timeline(manifest, board);
  const order = [...rows.keys()];
  const { scene, clips } = rows.get(shot.id);
  check(board.shots.every((s,i) => s.id === order[i] && s.frames === rows.get(s.id).frames)
    && clips.length === 1 && clips[0].audio !== 'keep', 'Use one silent base clip and matching shot timings.', 'TIMELINE');
  const target = clips[0];
  const previous = target.asset;
  target.asset = asset;
  target.in = 0;
  if (manifest.schema_version === 4) {
    check(!shot.locked && !scene.design?.locked, 'Unlock this shot separately before replacing it.', 'LOCKED');
    if (scene.design) delete scene.design.pending;
  }
  const data = Buffer.from(JSON.stringify(manifest,null,2)+'\n');
  const temp = path.join(path.dirname(file), '.sync-' + randomUUID());
  fs.writeFileSync(temp,data,{flag:'wx'});
  try {
    check(io.current()?.revision === board.revision && digest(bytes()) === expected,
      'Check for newer edits before applying this take.', 'STALE');
    fs.renameSync(temp,file);
  } finally { fs.rmSync(temp,{force:true}); }
  return {ok:true,asset,previous,shot:scene.id,manifest:digest(data)};
}

module.exports = { reconcile, applyTake };
