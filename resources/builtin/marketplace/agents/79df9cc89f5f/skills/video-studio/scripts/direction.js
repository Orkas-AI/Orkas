'use strict';

// Local creative revisions and verified timeline changes. No provider or payment calls.
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { check, fields, id, route, validate, start, change, briefs, checkLocked } = require('./lib/direction-board.cjs');
const { anchors, measure } = require('./lib/direction-match.cjs');
const { documents } = require('./lib/direction-export.cjs');

const { reconcile } = require('./lib/direction-sync.cjs');
const { revisionOf, storyboardView } = require('./lib/direction-timeline.cjs');
const { execution } = require('./lib/direction-plan.cjs');
const { scenePlan } = require('./lib/direction-scene.cjs');
const { bindModels, bindFraming, renderAction, deliveredTakes, verifiedPlate } = require('./lib/direction-render.cjs');
const { sources, continuity, inspect, checksum } = require('./lib/direction-continuity.cjs');

const MiB = 1024 * 1024;
const digest = data => createHash('sha256').update(data).digest('hex');
const exists = file => fs.lstatSync(file, { throwIfNoEntry: false });
const version = n => String(n).padStart(6, '0');

function inside(root, target) {
  const rel = path.relative(root, target);
  return rel && !rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel);
}

function fileUnder(root, name) {
  check(typeof name === 'string' && name && !name.includes('\0'), 'Supply a file in the production.');
  const file = path.resolve(root, name);
  check(inside(root, file) && inside(root, fs.realpathSync(file)) && exists(file)?.isFile(),
    'Use an existing local file inside its project.', 'PATH');
  return file;
}

function bytes(file, limit) {
  const fd = fs.openSync(file, 'r');
  try {
    const stat = fs.fstatSync(fd);
    check(stat.isFile() && stat.size <= limit, 'Reduce the input size or prepare smaller stills.', 'LIMIT');
    const data = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < data.length) {
      const n = fs.readSync(fd, data, offset, data.length - offset, null);
      check(n, 'The file changed while being read. Verify it and try again.', 'STALE');
      offset += n;
    }
    return data;
  } finally { fs.closeSync(fd); }
}

function json(file, limit = MiB) {
  try { return JSON.parse(bytes(file, limit).toString('utf8').replace(/^\uFEFF/, '')); }
  catch (error) {
    if (error.boardCode) throw error;
    check(false, 'Use a readable UTF-8 JSON file.', 'INPUT');
  }
}

// Only explicitly selected preview stills travel in the HTML. Identity images stay local.
async function references(root, board, prior, embed = true, scan = false) {
  const stills = new Set([...board.looks, ...board.shots].map(row => row.still).filter(Boolean));
  // A custom scene can drive several shots. Pin its entry file once, including on resume.
  const sceneHashes = Object.create(null);
  for (const { framing } of board.shots) {
    if (!framing) continue;
    stills.add(framing.asset);
    const file = framing.scene;
    if (!file || Object.hasOwn(sceneHashes, file)) continue;
    sceneHashes[file] = checksum(fileUnder(root, file));
    check(!Object.hasOwn(prior?.sceneHashes || {}, file) || prior.sceneHashes[file] === sceneHashes[file],
      'Restore the reviewed scene or use a new source file for the revised framing.', 'STALE');
  }
  const ids = new Set([...stills, ...board.subjects.map(row => row.asset).filter(Boolean)]);
  const targets = new Map();
  board.shots.forEach((shot, i) => {
    if (shot.join !== 'match') return;
    for (const target of anchors(board.shots[i - 1], shot)) {
      if (!target.asset) continue;
      ids.add(target.asset);
      if (!targets.has(target.asset)) targets.set(target.asset, new Map());
      targets.get(target.asset).set(target.key, target.box);
    }
  });
  const images = new Map();
  const hashes = {};
  const samples = {};
  const budget = { pixels: 128e6, searches: 128 };
  if (ids.size) {
    const ledger = json(fileUnder(root, 'assets.json'), 4 * MiB);
    check(Array.isArray(ledger?.assets), 'Restore the production asset list.', 'ASSET');
    const rows = new Map();
    for (const row of ledger.assets) {
      if (!ids.has(row?.id)) continue;
      check(row.kind === 'image' && !rows.has(row.id), 'Choose unambiguous image IDs from the asset list.', 'ASSET');
      rows.set(row.id, row);
    }
    let remaining = 64 * MiB;
    let previews = 8 * MiB;
    for (const key of ids) {
      const row = rows.get(key);
      check(row, 'An image is missing from the asset list. Reconnect it first.', 'ASSET');
      const data = bytes(fileUnder(root, row.path), Math.min(remaining, stills.has(key) ? MiB : 16 * MiB));
      remaining -= data.length;
      hashes[key] = digest(data);
      check(!Object.hasOwn(prior?.hashes || {}, key) || prior.hashes[key] === hashes[key],
        'An image changed under the same ID. Restore the original or revise with a new asset ID.', 'STALE');
      const mime = data.subarray(0, 8).toString('hex') === '89504e470d0a1a0a' ? 'png'
        : data.subarray(0, 3).toString('hex') === 'ffd8ff' ? 'jpeg' : '';
      const pending = targets.get(key);
      if (scan && pending) {
        for (const name of pending.keys()) {
          if (Object.hasOwn(prior?.samples || {}, name)) {
            samples[name] = prior.samples[name];
            pending.delete(name);
          }
        }
        if (mime && pending.size) Object.assign(samples, await measure(data, pending, budget));
      }
      if (!stills.has(key)) continue;
      previews -= data.length;
      check(previews >= 0, 'Use at most 8 MiB of preview stills per board.', 'LIMIT');
      check(mime, 'Pick a JPEG or PNG preview from the production.', 'ASSET');
      if (embed) images.set(key, 'data:image/' + mime + ';base64,' + data.toString('base64'));
    }
  }
  return { images, hashes, samples, sceneHashes };
}

function folder(root, parts, create) {
  let current = root;
  for (const part of parts) {
    current = path.join(current, part);
    if (create && !exists(current)) {
      try { fs.mkdirSync(current); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    }
    const stat = exists(current);
    if (!stat) return null;
    check(stat.isDirectory() && !stat.isSymbolicLink() && inside(root, fs.realpathSync(current)),
      'Use real directories inside this production.', 'PATH');
  }
  return current;
}

function savedCut(root, parts) {
  const name = path.join(parts[0], parts[1], 'manifest.json');
  if (!exists(path.join(root, name))) return null;
  return json(fileUnder(root, name), 8 * MiB);
}

function current(root, parts) {
  const dir = folder(root, parts, false);
  const names = dir ? fs.readdirSync(dir).filter(name => /^\d{6}$/.test(name)) : [];
  const saved = names.length ? readBoard(root, parts, Number(names.sort().at(-1))) : null;
  if (saved && saved.output !== 'video') return saved;
  const cut = savedCut(root, parts);
  if (cut?.schema_version !== 4) return saved;
  check(cut.id === parts[1], 'Open the matching video timeline.', 'TIMELINE');
  // A staged edit is visible to the author until the host adopts it. Once the
  // underlying cut changes, a stale staging file cannot win over that cut.
  if (saved?.number > (cut.storyboard?.number ?? 0) && saved.timeline_base === revisionOf(cut)) return saved;
  const { revision, ...data } = saved || {};
  const view = storyboardView(cut, saved ? { data, revision } : undefined);
  if (!view) return null;
  validate(view.data);
  const result = { ...view.data, revision: view.revision };
  // Keep this read-time annotation out of the next signed document.
  if (view.revision !== revision) Object.defineProperty(result, 'projected', { value: true });
  return result;
}

function readBoard(root, parts, n) {
  const src = folder(root, [...parts, version(n)], false);
  const { revision, ...board } = json(fileUnder(src, 'board.json'), 2 * MiB);
  check(board.number === n && revision === digest(JSON.stringify(board)),
    'The saved board changed. Restore its original revision before continuing.', 'STALE');
  validate(board);
  return { ...board, revision };
}

function writeOutput(tmp, output) {
  for (const [name, content] of Object.entries(output)) {
    if (name === 'delivery.zip') {
      const fd = fs.openSync(path.join(tmp, name), 'wx');
      try { for (const chunk of content) fs.writeFileSync(fd, chunk); }
      finally { fs.closeSync(fd); }
    } else fs.writeFileSync(path.join(tmp, name), content, { flag: 'wx' });
  }
}
function publish(root, parts, board, output) {
  const dir = folder(root, parts, true);
  const dest = path.join(dir, version(board.number));
  const tmp = fs.mkdtempSync(path.join(dir, '.draft-'));
  try {
    writeOutput(tmp, output);
    // Rename a complete directory into the single next slot. A racing writer cannot
    // replace a nonempty directory, even if it read the same revision we did.
    try { fs.renameSync(tmp, dest); }
    catch (error) {
      check(!exists(dest), 'Another edit won this revision. Reopen the latest board.', 'STALE');
      throw error;
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// Only ship publishes media. Stream and hash the exact archived bytes from its
// latest version for this cut. A direct edit has no timeline ID in the ledger.
function shipped(root, video, previous, request) {
  fields(request, ['op', 'base', 'version', 'direct']);
  check(previous && previous.revision === request.base, 'Reopen the current board.', 'STALE');
  check(previous.output === 'video' && previous.next === 'produce' && !previous.shots.some(s => s.redo),
    'Resolve storyboard review and pending redos first.');
  check(request.direct === undefined || (typeof request.direct === 'string' && /^[a-f0-9]{64}$/.test(request.direct)),
    'For a direct edit supply the SHA-256 from the ship receipt.');
  let ledger;
  const latest = () => {
    const { versions } = json(fileUnder(root, 'versions.json'), 8 * MiB);
    check(Array.isArray(versions), 'Check the delivery history.');
    ledger = versions;
    return versions.findLast(row => row && row.video_id === (request.direct ? undefined : video));
  };
  const row = latest();
  check(row && row.id === request.version && /^v[1-9]\d*$/.test(id(row.id))
    && (!request.direct || request.direct === row.sha256)
    && row.id !== previous.delivery?.id && Date.parse(row.shipped_at) >= Date.parse(previous.approvedAt)
    && typeof row.path === 'string' && /^versions\/[^/\\:]+\.mp4$/i.test(row.path)
    && /^[a-f0-9]{64}$/.test(row.sha256) && Number.isFinite(row.duration_sec) && row.duration_sec > 0,
  'Choose the current shipped MP4 for this approved cut. Keep older exports separate.', 'STALE');
  const dir = folder(root, ['versions'], false);
  check(dir, 'Restore the delivered version.', 'PATH');
  const file = fileUnder(dir, row.path.slice('versions/'.length));
  const codes = values => (Array.isArray(values) ? values : [])
    .filter(value => typeof value === 'string' && /^[A-Z0-9_]{1,96}$/.test(value)).slice(0, 100);
  const delivery = { id: row.id, sha256: row.sha256, duration: row.duration_sec,
    canvas: /^\d+x\d+$/.test(row.canvas) ? row.canvas : null, fps: Number.isFinite(row.fps) ? row.fps : null,
    lufs: Number.isFinite(row.integrated_lufs) ? row.integrated_lufs : null,
    visual: ['has_findings', 'no_findings', 'stale'].includes(row.visual_review?.status)
      ? row.visual_review.status : 'not_checked',
    warnings: codes(row.warnings), accepted: codes(row.override?.codes) };
  function* stream() {
    const fd = fs.openSync(file, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      check(size <= 3 * 1024 * MiB, 'Deliver files over 3 GiB alongside the creative archive.', 'LIMIT');
      const hash = createHash('sha256');
      const buffer = Buffer.alloc(MiB);
      let total = 0;
      while (total < size) {
        const n = fs.readSync(fd, buffer, 0, Math.min(size - total, MiB), null);
        check(n > 0 && (total || buffer.toString('ascii', 4, 8) === 'ftyp'), 'Check the shipped MP4.', 'STALE');
        total += n;
        const chunk = buffer.subarray(0, n);
        hash.update(chunk);
        yield chunk;
      }
      const current = latest();
      check(size && fs.fstatSync(fd).size === total && hash.digest('hex') === row.sha256
        && current?.id === row.id && current.sha256 === row.sha256,
      'The selected movie changed. Verify the latest delivered file.', 'STALE');
    } finally { fs.closeSync(fd); }
  }
  // Only earlier packages for this exact board lineage are comparison candidates.
  // Never infer ownership from a shared direct-edit ledger or a filename.
  // Lock edits can repackage an unchanged film. Keep the latest board for each
  // shipped ID, including when an older project already has duplicate entries.
  const byVersion = new Map();
  for (const entry of previous.history || []) byVersion.set(entry.id, entry);
  byVersion.delete(row.id);
  const history = [...byVersion.values()].slice(-99);
  const playback = [{ id: row.id, file: path.basename(file), duration: delivery.duration }];
  for (const entry of history.slice().reverse()) {
    const item = ledger.findLast(v => v && v.id === entry.id && (v.video_id ?? null) === entry.video);
    if (!item || item.sha256 !== entry.sha256
      || !/^versions\/[^/\\:]+\.mp4$/i.test(item.path) || !Number.isFinite(item.duration_sec)) continue;
    const name = item.path.slice('versions/'.length);
    if (exists(path.join(dir, name))?.isFile()) playback.push({ id: entry.id, file: name, duration: item.duration_sec });
  }
  history.push({ id: row.id, video: row.video_id ?? null, sha256: row.sha256, number: previous.number + 1 });
  return { file, delivery, movie: stream(), history, playback };
}

// Restoring creates a review draft from the earlier approved shot plan. It never
// rewrites a delivery, approves production or silently discards locked edits.
function restoreBoard(root, parts, previous, request) {
  fields(request, ['op', 'changes', 'base', 'restore']);
  check(request.op === 'revise' && previous?.delivery && request.base === previous.revision,
    'Reopen the current delivered board.', 'STALE');
  check(Array.isArray(request.changes) && !request.changes.length, 'Restore separately from other edits.');
  check(!previous.shots.some(shot => shot.locked), 'Unlock shots before restoring an earlier cut.', 'LOCKED');
  const entry = previous.history?.findLast(item => item.id === request.restore);
  check(entry && entry.number < previous.number && entry.id !== previous.delivery.id, 'Choose an earlier delivered cut.');
  const board = readBoard(root, parts, entry.number);
  check(board.project === previous.project && board.delivery?.id === entry.id && board.delivery.sha256 === entry.sha256,
    'The earlier cut has changed. Reopen the original package.', 'STALE');
  board.history = previous.history;
  board.next = 'review';
  delete board.delivery;
  delete board.approvedAt;
  return board;
}

function receipt(board, parts, review, staged = false) {
  const pending = board.next === 'review' ? board.shots.filter(s => !s.locked && !s.framing && !s.source
    && (s.scene3d || s.need === 'graphics')).map(s => s.id) : [];
  return { ok: true, mode: board.mode, next: board.next, revision: board.revision, number: board.number,
    ...(board.timeline_base && staged && {
      timeline_path: 'direction/' + version(board.number) + '/board.json', base_revision: board.timeline_base,
    }),
    ...(pending.length && { needs_framing: pending }),
    ...(board.production && { video: board.production.video }),
    ...(board.production && !board.projected && { plan: 'execution.json',
      affected: board.affected, check_locked: board.check_locked }),
    ...(board.projected ? { projected: true } : board.handoff && { page: 'storyboard.html', archive: 'delivery.zip' }),
    ...(board.delivery && { delivered: board.delivery.id }),
    ...(!board.projected && { directory: [...parts, version(board.number)].join('/') }), frames: review.frames,
    redo: board.shots.filter(s => s.redo).map(s => s.id),
    locked: board.shots.filter(s => s.locked).map(s => s.id),
    findings: review.findings.slice(0, 10), finding_count: review.findings.length };
}

// A downloaded patch is always untrusted input. Do not accept workflow commands
// or new asset bindings from it, even if it has a valid revision.
function importedPatch(request) {
  const allowed = (row, keys) => row && typeof row === 'object' && !Array.isArray(row)
    && Object.keys(row).every(key => keys.includes(key));
  const editable = ['id', 'action', 'camera', 'line', 'screen', 'sound', 'bridge', 'locked', 'redo',
    'purpose', 'start', 'end', 'scene', 'prompt_override', 'join', 'feedback', 'voice', 'cue_in', 'cue_out', 'need', 'carry', 'accept', 'tuning'];
  check(request?.op === 'revise' && allowed(request, ['op', 'changes', 'base', 'look', 'creative', 'descriptions', 'timings', 'title', 'restore', 'style'])
    && Array.isArray(request.changes) && request.changes.every(row => allowed(row, editable)),
  'Use a change file exported from the storyboard. Confirm the current board in chat.', 'IMPORT');
  if (request.timings === undefined) return;
  // The technical sheet has a separate, narrow numeric contract. Send the result
  // through the same timing, lock and reapproval checks as an in-project edit.
  const { timings, changes } = request;
  check(Array.isArray(timings) && timings.length <= 300 && changes.length <= 300, 'Check sheet size.', 'IMPORT');
  const rows = new Map(changes.map(row => [row.id, row]));
  const seen = new Set();
  for (const timing of timings) {
    check(allowed(timing, ['id', 'frames', 'transition_frames']) && !seen.has(timing.id)
      && (timing.frames !== undefined || timing.transition_frames !== undefined), 'Check the sheet changes.', 'IMPORT');
    seen.add(timing.id);
    if (rows.has(timing.id)) Object.assign(rows.get(timing.id), timing);
    else changes.push(timing);
  }
  delete request.timings;
}

function input(args) {
  check((args.length === 2 || (args.length === 4 && args[2] === '--video')) && ['--input', '--changes'].includes(args[0]),
    'Usage: direction (--input production/request.json | --changes production/changes.json) [--video main]');
  const video = id(args[3] ?? 'main');
  const cwd = fs.realpathSync(process.cwd());
  const file = fileUnder(cwd, args[1]);
  const root = path.dirname(fs.realpathSync(file));
  let request = json(file);
  if (args[0] === '--changes') importedPatch(request);
  return { root, video, request };
}

module.exports = ({ args }) => run(() => input(args));

// Internal desktop worker only. No action, output path or command comes from
// the project. Only the host may commit the staged directory after rechecking.
module.exports.prepareCanvasDelivery = ({ root, video, base, version, stage, sha256 }) =>
  run(() => ({ root: fs.realpathSync(root), video: id(video), request: { op: 'package', base, version } }), { stage, sha256 });

async function run(load, canvas) {
  try {
    const { root, video, request: initial } = load();
    let request = initial;
    check(typeof request?.op === 'string', 'Choose route, plan, start, status, revise, approve, handoff, inspect, complete or package.');
    const parts = ['videos', video, 'direction'];
    const previous = current(root, parts);
    const cutBefore = savedCut(root, parts);
    const staged = previous?.timeline_base === (cutBefore ? revisionOf(cutBefore) : 'new');
    if (request.op === 'route') {
      fields(request, ['op', 'scope', 'output', 'mode', 'shots']);
      const decision = route(request);
      if (request.output !== 'video' || previous?.output !== 'video') return { ok: true, ...decision };
      await references(root, previous, previous, false);
      return receipt(previous, parts, briefs(previous), staged);
    }
    if (request.op === 'status') {
      fields(request, ['op']);
      if (previous) await references(root, previous, previous, false);
      return previous ? receipt(previous, parts, briefs(previous), staged) : { ok: true, next: 'no-board' };
    }
    const io = { json, current: () => current(root, parts), file: name => fileUnder(root, name),
      folder: (names, create = true) => folder(root, names, create),
      root, video, bytes, digest, exists, parts, publish, verifiedPlate,
      cache: () => folder(root, [...parts, version(previous.number), 'continuity'], true),
      relative: file => path.relative(root, file).split(path.sep).join('/') };
    if (['frame3d', 'stage3d', 'take3d', 'use3d'].includes(request.op)) {
      const refs = previous && request.op === 'take3d' ? await references(root, previous, previous) : null;
      return renderAction(io, previous, request, refs?.images);
    }
    if (request.op === 'sync') {
      const sync = reconcile(io, previous, request, video);
      if (sync.result) return sync.result;
      request = sync.patch;
    }
    if (['handoff', 'inspect'].includes(request.op)) return continuity(io, previous, request);
    const starting = request.op === 'start' || request.op === 'plan';
    if (starting) check(!previous || (previous.projected && !cutBefore?.storyboard), 'This video already has a board. Reopen it with status.', 'STALE');
    const release = request.op === 'package' ? shipped(root, video, previous, request) : null;
    if (canvas) {
      check(release?.delivery.sha256 === canvas.sha256 && /^\.draft-[a-zA-Z0-9]{6}$/.test(canvas.stage),
        'Reopen the current delivery.', 'STALE');
      const { result } = reconcile(io, previous, { op: 'sync', base: request.base }, video, release.delivery);
      check(!result.changed.length, 'Compare the board with the latest timeline.', 'TIMELINE');
    }
    const restoring = request.restore !== undefined;
    const board = release ? { ...previous, delivery: release.delivery, history: release.history }
      : restoring ? restoreBoard(root, parts, previous, request)
      : starting ? start(request) : change(previous, request);
    if (board.output === 'video' && (starting || request.op === 'revise')) {
      // Fail before publishing a proposal the V4 video writer cannot adopt.
      // Standalone documents and archived reviews retain their own time base.
      check(board.fps <= 60, 'Use a video timeline rate from 1 to 60 fps. Keep the source timing in seconds.', 'TIMELINE');
      board.timeline_base = cutBefore ? revisionOf(cutBefore) : 'new';
    }
    board.handoff = true;
    board.project = previous?.project || randomUUID();
    if (board.production) {
      board.sources = sources(io, board, previous);
      if (board.shots.some(s => s.scene3d)) board.models = bindModels(io, board, restoring ? board : previous);
      else delete board.models;
      if (board.models) bindFraming(io, board, request);
      const previewsOnly = request.op === 'revise' && Object.keys(request).every(k => ['op', 'base', 'changes'].includes(k))
        && request.changes?.length && request.changes.every(s => s.framing && Object.keys(s).length === 2);
      if (starting || (request.op === 'revise' && !previewsOnly)) {
        delete board.affected;
        delete board.check_locked;
        delete board.tasks;
        const { affected, check_locked, shots } = execution(board, briefs(board), previous);
        Object.assign(board, { affected, check_locked, tasks: Object.fromEntries(shots.map(s => [s.id, s.task])) });
        delete board.inspection;
      }
      if (release) {
        try {
          board.inspection = inspect(release.file, board);
          delete board.inspection.revision;
        } catch {
          board.inspection = { ok: false, reason: 'FRAME' };
        }
      }
    }
    if (board.production && board.next === 'produce' && !board.approvedAt) board.approvedAt = new Date().toISOString();
    // Leave pre-measurement projects on their original cuts through approvals,
    // lock changes and copy edits. Only a new visual instruction opts them in.
    const changesVisual = row => ['still', 'anchor', 'end_anchor', 'join', 'align', 'transition_frames']
      .some(key => Object.hasOwn(row, key));
    const scan = starting || (request.op === 'revise' && board.next !== 'produce'
      && (request.order !== undefined || request.changes?.some(changesVisual)));
    const { images, hashes, samples, sceneHashes } = await references(root, board, restoring ? board : previous, true, scan);
    if (scan) board.samples = samples;
    board.hashes = hashes;
    if (Object.keys(sceneHashes).length) board.sceneHashes = sceneHashes;
    else delete board.sceneHashes;
    board.number = (previous?.number || 0) + 1;
    check(board.number < 1000000, 'Start a new version of the video.', 'LIMIT');
    const cut = release && board.models && !request.direct ? deliveredTakes(io, board) : null;
    if (cut) board.used3d = cut.used;
    else if (!board.models || release) delete board.used3d;
    delete board.revision;
    board.revision = digest(JSON.stringify(board));
    const saved = JSON.stringify(board, null, 2);
    check(Buffer.byteLength(saved) <= 2 * MiB, 'Reduce board size before saving.', 'LIMIT');
    const review = briefs(board);
    if (request.op === 'revise') checkLocked(previous, review);
    const extra = board.production ? { 'execution.json': JSON.stringify(execution(board, review, previous), null, 2) } : {};
    if (cut) extra['cut3d.json'] = cut.manifest;
    if (board.models) {
      const plan = scenePlan(board, check);
      extra['scene3d.json'] = JSON.stringify(plan, null, 2);
      if (request.op === 'revise' && previous.models && previous.shots.some(s => s.locked && s.scene3d)) {
        const before = scenePlan(previous, check);
        for (const s of previous.shots.filter(s => s.locked && s.scene3d)) {
          check(JSON.stringify(before.shots.find(r => r.id === s.id)) === JSON.stringify(plan.shots.find(r => r.id === s.id)),
            'A linked 3D pose would change a locked shot. Unlock it first.', 'LOCKED');
        }
      }
    }
    const output = { ...extra, 'board.json': saved, 'briefs.json': JSON.stringify(review, null, 2),
      ...(board.handoff && documents(board, review, images, release?.movie, release?.playback, undefined, cut?.comparisons)) };
    if (canvas) {
      const tmp = folder(root, [...parts, canvas.stage], false);
      check(tmp, 'Reopen the current delivery.', 'PATH');
      writeOutput(tmp, output);
      return { ok: true, revision: board.revision };
    }
    if (board.output === 'video') check(revisionOf(cutBefore) === revisionOf(savedCut(root, parts)),
      'The timeline changed. Reopen the current edit.', 'STALE');
    publish(root, parts, board, output);
    return receipt(board, parts, review, starting || request.op === 'revise');
  } catch (error) {
    return { ok: false, errorCode: error.boardCode || 'FILES',
      ...(error.boardCode === 'INPUT' && error.field === 'look' ? { field: 'look', allowed: error.allowed } : {}),
      message: error.boardCode ? error.message : 'Check the input, local production files and write access.' };
  }
};
