'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { check, fields, id, briefs } = require('./direction-board.cjs');
const { strategy } = require('./direction-plan.cjs');

function checksum(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const hash = createHash('sha256');
    const buffer = Buffer.alloc(1024 * 1024);
    for (let n; (n = fs.readSync(fd, buffer, 0, buffer.length, null));) hash.update(buffer.subarray(0, n));
    return hash.digest('hex');
  } finally { fs.closeSync(fd); }
}

function footage(io, key, shot) {
  const rows = io.json(io.file('assets.json'), 4 * 1024 * 1024).assets;
  const matches = rows.filter(r => r.kind === 'video' && (key ? r.id === id(key) : r.shot === shot && r.origin === 'generated'));
  check(matches.length === 1, 'Bind one clean video asset to the preceding shot. Never use a composite as its source.', 'ASSET');
  const row = matches[0];
  if (shot && row.shot) check(row.shot === shot, 'The selected take belongs to another shot.', 'ASSET');
  const file = io.file(row.path);
  check(/\.(mp4|mov|m4v|webm|mkv|avi)$/i.test(file), 'Choose a local video clip.', 'ASSET');
  return { file, asset: id(row.id), origin: row.origin, credits: row.credits, model: row.model };
}

// A revision pins its raw inputs. A delivered composite is never substituted
// for an uncaptioned original, even when the two have the same duration.
function sources(io, board, previous) {
  const pinned = {};
  for (const s of board.shots) {
    if (!s.source || Object.hasOwn(pinned, s.source)) continue;
    const { file, ...info } = footage(io, s.source);
    const hash = checksum(file);
    if (previous?.sources && Object.hasOwn(previous.sources, s.source)) {
      check(previous.sources[s.source].sha256 === hash, 'The clip changed. Bind a new asset ID.', 'STALE');
    }
    pinned[s.source] = { ...info, sha256: hash };
  }
  return pinned;
}

const size = 64;
const area = size * size;
function decode(file, fps, first, count, png = false) {
  const ffmpeg = process.env.ORKAS_BUNDLED_FFMPEG || require('ffmpeg-static');
  const args = ['-v', 'error', '-nostdin', '-protocol_whitelist', 'file,pipe',
    '-format_whitelist', 'mov,matroska,avi', '-ss', String(first / fps), '-i', file,
    '-map', '0:v:0', '-an', '-sn', '-dn', '-frames:v', String(count),
    '-vf', 'fps=' + fps + (png ? '' : ',scale=64:64:flags=area,format=gray'),
    ...(png ? ['-c:v', 'png', '-f', 'image2pipe'] : ['-f', 'rawvideo']), 'pipe:1'];
  const out = spawnSync(ffmpeg, args, { windowsHide: true, maxBuffer: 24 * 1024 * 1024, timeout: 20000 });
  check(out.status === 0 && out.stdout?.length && (png || out.stdout.length === count * area),
    'The requested frame range is unavailable. Check the trim, duration and local decoder.', 'FRAME');
  return png ? out.stdout : Array.from({ length: count }, (_, i) => out.stdout.subarray(i * area, (i + 1) * area));
}

// A contrast centroid is a motion hint, not a claim of object recognition.
function sample(bytes) {
  const mean = bytes.reduce((a, b) => a + b, 0) / area;
  let x = 0, y = 0, weight = 0, spread = 0, moment = 0;
  for (let i = 0; i < area; i++) {
    const d = Math.abs(bytes[i] - mean);
    const w = Math.max(0, d - 15);
    weight += w;
    spread += d * d;
    const px = i % size + 0.5, py = Math.floor(i / size) + 0.5;
    x += px * w;
    y += py * w;
    moment += (px * px + py * py) * w;
  }
  const round = n => Math.round(n * 1000) / 1000;
  return { luma: Math.round(mean), x: weight ? round(x / weight / size) : null,
    radius: weight ? round(Math.sqrt(Math.max(0, moment / weight - (x*x + y*y) / (weight*weight))) / size) : null,
    y: weight ? round(y / weight / size) : null, contrast: Math.round(Math.sqrt(spread / area)),
    usable: mean > 9 && mean < 246 && spread / area > 49 && weight > area * 0.25 };
}

const delta = (a, b) => Math.round(a.reduce((sum, value, i) => sum + Math.abs(value - b[i]), 0) / area * 10) / 10;

function handoff(io, board, request) {
  fields(request, ['op', 'base', 'shot', 'asset']);
  const i = board.shots.findIndex(s => s.id === id(request.shot));
  check(i >= 0, 'Choose an existing receiving shot.');
  const shot = board.shots[i], before = board.shots[i - 1];
  const { carry } = strategy(board, shot);
  const result = { ok: true, shot: shot.id, carry, revision: board.revision };
  if (!before || carry === 'none') return result;
  const timing = briefs(board).shots[i];
  Object.assign(result, { from: before.id, end: before.end, start: shot.start, motion: before.motion,
    camera: before.camera, bridge: shot.bridge, alignment: timing.join?.match, zoom: timing.zoom });
  if (carry === 'motion' && !before.source && !request.asset) return result;
  check(!request.asset || !before.source || request.asset === before.source, 'Use the approved source.', 'STALE');
  const plate = before.scene3d && io.verifiedPlate(io, board, before.id, request.asset);
  const { file, asset } = footage(io, before.source || plate?.asset || request.asset, before.source ? undefined : before.id);
  const hash = checksum(file);
  if (plate) check(plate.sha256 === hash, 'The verified 3D footage changed. Reopen the take.', 'STALE');
  if (before.source) check(board.sources[asset].sha256 === hash, 'The footage changed. Reopen the source.', 'STALE');
  const count = Math.min(6, before.frames);
  const first = (before.trim ?? 0) + before.frames - count;
  const frames = decode(file, board.fps, first, count);
  const stats = frames.map(sample);
  let n = stats.findLastIndex(f => f.usable);
  check(n >= 0, 'No reliable tail. Review the trim or choose a different transition.', 'REVIEW');
  // A single flash or an unexpected hard cut at the very end cannot establish continuity.
  if (n && stats[n-1].usable && delta(frames[n-1], frames[n]) > 55) {
    check(n > 1 && delta(frames[n-2], frames[n-1]) < 28, 'Review the abrupt tail before continuing.', 'REVIEW');
    n--;
  }
  const frame = first + n;
  const png = decode(file, board.fps, frame, 1, true);
  check(checksum(file) === hash, 'The source changed during extraction.', 'STALE');
  const sha256 = createHash('sha256').update(png).digest('hex');
  const name = shot.id + '-' + sha256 + '.png';
  const location = path.join(io.cache(), name);
  try { fs.writeFileSync(location, png, { flag: 'wx' }); }
  catch (e) {
    check(e.code === 'EEXIST' && fs.lstatSync(location).isFile() && checksum(location) === sha256,
      'A different frame occupies this cache entry. Verify the local files.', 'STALE');
  }
  const receipt = Buffer.from(JSON.stringify({ from: before.id, revision: board.revision, asset, frame, source_sha256: hash, sha256 }));
  const link = location + '.json';
  try { fs.writeFileSync(link, receipt, { flag: 'wx' }); }
  catch (e) {
    check(e.code === 'EEXIST' && fs.lstatSync(link).isFile() && fs.statSync(link).size === receipt.length
      && fs.readFileSync(link).equals(receipt), 'Verify the source of this frame before reuse.', 'STALE');
  }
  const relative = io.relative(location);
  const earlier = stats.findIndex((s, j) => j < n && s.usable);
  const velocity = earlier < 0 ? null : ['x', 'y'].map(k =>
    Math.round((stats[n][k] - stats[earlier][k]) * board.fps / (n - earlier) * 1000) / 1000);
  return { ...result, asset, frame, skipped: count - 1 - n, sha256, source_sha256: hash,
    preview: relative, sample: stats[n], velocity_per_second: velocity,
    scale_ratio: earlier < 0 || !stats[earlier].radius ? null : Math.round(stats[n].radius / stats[earlier].radius * 1000) / 1000,
    ...(carry === 'first_frame' ? { first_frame: relative } : carry === 'reference' ? { reference_image_paths: [relative] } : {}) };
}

function inspect(file, board, start = 1) {
  const joins = [];
  const plan = briefs(board);
  // Keep work and result size bounded even on a 300-shot board.
  const stop = Math.min(board.shots.length, start + 20);
  for (let i = start; i < stop; i++) {
    const shot = board.shots[i], at = plan.shots[i].start;
    const count = Math.min(3, board.shots[i - 1].frames, shot.frames);
    const pixels = decode(file, board.fps, at - count, count * 2);
    const stats = pixels.map(sample);
    const a = stats[count - 1], b = stats[count];
    const difference = delta(pixels[count - 1], pixels[count]);
    const flags = [];
    if (!a.usable || !b.usable) flags.push('LOW_DETAIL');
    if (['action', 'match'].includes(shot.join)) {
      if (Math.abs(a.luma - b.luma) > 36) flags.push('LIGHT');
      if (a.usable && b.usable && Math.hypot(a.x - b.x, a.y - b.y) > 0.17) flags.push('POSITION');
      if (a.usable && b.usable && Math.max(a.radius, b.radius) > 1.45 * Math.min(a.radius, b.radius)) flags.push('SCALE');
      if (difference > 44) flags.push('JUMP');
      if (count >= 2 && difference < 1 && delta(pixels[count - 2], pixels[count - 1]) > 4) flags.push('DUPLICATE');
      if (count >= 2 && stats.every(s => s.usable) && ['x', 'y'].some(k =>
        (a[k] - stats[0][k]) * (stats.at(-1)[k] - b[k]) < -0.0016)) flags.push('REVERSAL');
    }
    joins.push({ shot: shot.id, frame: at, difference, outgoing: a, incoming: b, flags, review: !!flags.length });
  }
  return { ok: true, revision: board.revision, joins, ...(stop < board.shots.length && { next_index: stop }) };
}

function continuity(io, board, request) {
  check(board?.revision && request.base === board.revision, 'Open the latest plan.', 'STALE');
  check(board.production && board.next === 'produce' && board.output === 'video', 'Confirm the video board first.', 'REVIEW');
  if (request.op === 'handoff') return handoff(io, board, request);
  fields(request, ['op', 'base', 'asset', 'index']);
  const start = request.index ?? 1;
  check(Number.isInteger(start) && start > 0 && start <= board.shots.length, 'Choose an existing cut.');
  const { file, asset } = footage(io, request.asset);
  return { ...inspect(file, board, start), asset, sha256: checksum(file) };
}

module.exports = { sources, continuity, inspect, checksum, footage };
