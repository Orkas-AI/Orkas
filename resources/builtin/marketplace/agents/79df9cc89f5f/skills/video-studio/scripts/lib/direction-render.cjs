'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { check, fields, briefs } = require('./direction-board.cjs');
const { checksum, footage } = require('./direction-continuity.cjs');
const { scenePlan, poses, primitives, drops } = require('./direction-scene.cjs');
const { documents } = require('./direction-export.cjs');
const { page } = require('./direction-view.cjs');

const MiB = 1024 * 1024;
const modelName = (io, key) => 'videos/' + io.video + '/assets/models/' + key + '.glb';
const revision = board => String(board.number).padStart(6, '0');

// A board may precede modelling. Pin any existing design through approval,
// then pin the exact new bytes again at the render boundary.
function bindModels(io, board, previous) {
  const models = Object.create(null);
  let budget = 512 * MiB;
  for (const shot of board.shots) {
    const key = shot.scene3d?.model;
    if (!key || Object.hasOwn(models, key)) continue;
    const name = modelName(io,key);
    const old = previous?.models?.[key];
    let hash = null;
    if (io.exists(path.join(io.root,name))) {
      const file = io.file(name);
      const size = fs.statSync(file).size;
      budget -= size;
      check(size <= 128 * MiB && budget >= 0, 'Use a GLB under 128 MiB and at most 512 MiB of models per board.', 'LIMIT');
      hash = checksum(file);
    }
    check(!old || old === hash, 'Restore the approved GLB or use a new model ID.', 'STALE');
    models[key] = hash;
  }
  return models;
}

function verifyGLB(buf, scene) {
  const fail = 'Use a self-contained GLB 2.0 with embedded textures, one scene and at most one animation.';
  check(buf.length >= 28 && buf.toString('ascii',0,4) === 'glTF' && buf.readUInt32LE(4) === 2
    && buf.readUInt32LE(8) === buf.length && buf.toString('ascii',16,20) === 'JSON', fail, 'ASSET');
  const length = buf.readUInt32LE(12);
  check(length <= 8*MiB && length <= buf.length-20, fail, 'ASSET');
  let data;
  try { data = JSON.parse(buf.toString('utf8',20,20+length)); }
  catch { check(false, fail, 'ASSET'); }
  check(data?.asset?.version === '2.0' && data.scenes?.length === 1 && data.meshes?.length
    && (data.animations?.length || 0) <= 1 && data.nodes?.length <= 10000
    && data.buffers?.length === 1 && !Object.hasOwn(data.buffers[0], 'uri')
    && (!data.images || data.images.every(i => Number.isInteger(i.bufferView) && !Object.hasOwn(i, 'uri')))
    && (data.extensionsUsed || []).every(k => !['KHR_draco_mesh_compression','KHR_texture_basisu','EXT_meshopt_compression'].includes(k)),
  fail, 'ASSET');
  if (scene.camera === 'asset') check(data.cameras?.length === 1 && data.cameras[0].type === 'perspective'
    && data.nodes.filter(n => n.camera === 0).length === 1, 'Select one embedded perspective camera or choose the studio camera.', 'ASSET');
  return data;
}

function atomic(io, dir, name, data, immutable = false) {
  const dest = path.join(dir,name);
  const stat = io.exists(dest);
  if (stat) {
    check(stat.isFile(), 'Restore the local file before continuing.', 'PATH');
    if (immutable) {
      check(checksum(dest) === io.digest(data), 'The staged scene changed. Restore it or stage a new revision.', 'STALE');
      return;
    }
  }
  const tmp = path.join(dir, '.part-' + randomUUID());
  fs.writeFileSync(tmp,data,{flag:'wx'});
  try { fs.renameSync(tmp,dest); }
  finally { fs.rmSync(tmp,{force:true}); }
}

function jobFor(io,board,scene) {
  const { preferred, ...config } = scene;
  let glb;
  if (config.model) {
    const name = modelName(io,config.model);
    check(io.exists(path.join(io.root,name)), 'Place the requested GLB in this video’s assets/models folder.', 'ASSET');
    glb = io.bytes(io.file(name),128*MiB);
    const hash = io.digest(glb);
    check(!config.sha256 || config.sha256 === hash, 'The 3D source changed. Reopen the approved model.', 'STALE');
    config.sha256 = hash;
    verifyGLB(glb,config);
  }
  const template = fs.readFileSync(path.join(__dirname,'../../assets/blender/scene3d.py'), 'utf8');
  const kit = fs.readFileSync(path.join(__dirname,'../../assets/blender/kit/orkas_kit.py'));
  const spec = { ...config, schema:1, parts: primitives(config), poses:poses(config), kit:io.digest(kit),
    lights:[{at:[-3,4,4], power:116, color:config.palette?.[2] ?? '#fff5dc'},
      {at:[3,2,-2], power:96, color:config.palette?.[1] ?? '#8ddaff'},
      {at:[2,0,3], power:36, color:config.palette?.[2] ?? '#ffd2b6'}] };
  return buildJob(io,board,spec,glb,template,preferred);
}

function buildJob(io,board,spec,glb,template,preferred) {
  const html = page(spec,drops);
  if (spec.physics === 'liquid') {
    check(spec.frames <= 600, 'Split liquid simulation into shots of at most 600 frames.', 'LIMIT');
    spec.parcels = spec.poses.map(p => drops(spec,p.time));
  }
  const recipe = JSON.stringify(spec);
  const python = template.replace('__RECIPE_DIGEST__',io.digest(recipe));
  const key = io.digest(JSON.stringify([board.project,io.video,recipe,html,io.digest(python)]));
  const job = 's3-' + key.slice(0,28);
  const preview = 'render/' + job + '.mp4';
  const final = 'media/blender/' + job + '.mp4';
  const [width,height] = spec.size;
  const manifest = {schema_version:4,id:job,label:'3D '+spec.id,canvas:{width,height,fps:spec.fps,language:board.language},
    scenes:[{id:'shot',duration:spec.frames/spec.fps}]};
  return {key,job,glb,recipe,python,html,manifest,preview,final,preferred,spec,template};
}

function writeScene(io,job) {
  const {glb,recipe,python,html,manifest} = job;
  const name = job.job;
  const dir = io.folder(['videos',name]);
  const data = JSON.stringify(manifest);
  const source = 'videos/' + name + '/';
  atomic(io,dir,'scene3d.json',recipe,true);
  if (glb) atomic(io,io.folder(['videos',name,'assets','models']),'shot.glb',glb,true);
  const three = job.spec.engine !== 'blender', blender = job.spec.engine !== 'three';
  if (three) {
    atomic(io,dir,'index.html',html,true);
    // Preserve an existing immutable V3 render job only if it is byte-for-byte
    // the same job. New plates use the same V4 timeline as desktop.
    const legacy = JSON.stringify({ ...manifest, schema_version: 3 });
    const file = path.join(dir, 'manifest.json');
    const old = io.exists(file)?.isFile() && checksum(file) === io.digest(legacy);
    atomic(io,dir,'manifest.json',old ? legacy : data,true);
  }
  if (blender) atomic(io,io.folder(['blender']),name+'.py',python,true);
  return {dir, name, source, three, blender};
}

function selectedEngine(board, job) {
  const saved = board.used3d?.[job.spec.id];
  return job.preferred && job.preferred !== 'auto' ? job.preferred
    : saved?.key === job.key ? saved.engine : job.spec.engine === 'three' ? 'three' : 'blender';
}

// Sample the production clock, including inherited motion and GLB animation.
// The preview has exactly one pose and its own output namespace.
function framingJob(io,board,full,frame) {
  const {spec} = full;
  check(Number.isInteger(frame) && frame >= 0 && frame < spec.frames, 'Pick a frame inside the shot.', 'FRAME');
  const scale = Math.min(1,960 / Math.max(...spec.size));
  const size = spec.size.map(n => 2 * Math.round(n * scale / 2));
  const sample = { ...spec, engine:selectedEngine(board,full), size, frames:1, startFrame:spec.startFrame + frame,
    poses:[spec.poses[frame]], samples:Math.min(spec.samples,4), framingFor:full.key };
  delete sample.parcels;
  return buildJob(io,board,sample,full.glb,full.template);
}

function bindFraming(io,board,request) {
  let scenes;
  for (const shot of board.shots) {
    if (!shot.scene3d || !shot.framing) continue;
    scenes ??= scenePlan(board,check).shots;
    const job = jobFor(io,board,scenes.find(s => s.id === shot.id));
    if (framingJob(io,board,job,shot.framing.frame).key === shot.framing.key) continue;
    // A change upstream can move the camera of a linked shot.
    check(!shot.locked, 'A linked camera would change a locked shot.', 'LOCKED');
    check(request.op === 'revise' && !request.changes?.some(s => s.id === shot.id && s.framing),
      'Render a new frame from the current shot.', 'STALE');
    delete shot.framing;
  }
}

function stage(io,board,scene,job) {
  const {key,recipe,preview,final} = job;
  const {dir,name,source,three,blender} = writeScene(io,job);
  const [w,h] = scene.size;
  const probe = path.join(dir,'estimate.json');
  const read = io.exists(probe)?.isFile() ? io.json(probe,4096) : null;
  const estimate = { pixels:w*h*scene.frames, raw_rgb_bytes:w*h*3*scene.frames,
    seconds:read?.recipe === io.digest(recipe) && Number.isFinite(read.seconds) ? read.seconds : null };
  const takes = {};
  for (const engine of ['three','blender']) {
    const record = stored(io,job,engine);
    if (record && validTake(io,job,record,engine)) takes[engine] = record.asset;
  }
  check(io.current()?.revision === board.revision, 'Reopen the current plan.', 'STALE');
  const selected = selectedEngine(board,job);
  return {ok:true, key, engine:scene.engine, selected, recipe:source+'scene3d.json', estimate, takes,
    ...(three && {video_id:name,preview}), ...(blender && {script:'blender/'+name+'.py', final, blend:'blender/'+name+'.blend'}),
    next: three && !takes.three ? 'three' : takes[selected] ? 'ready' : selected};
}

function stored(io,job,engine) {
  const name = 'videos/'+job.job+'/'+engine+'.json';
  if (!io.exists(path.join(io.root,name))) return null;
  const record = io.json(io.file(name),2*MiB);
  check(record.key === job.key && record.engine === engine && typeof record.asset === 'string'
    && Array.isArray(record.samples) && record.samples.length >= 1 && record.samples.length <= 3
    && record.samples.every(v => typeof v === 'string' && /^data:image\/jpeg;base64,[a-zA-Z0-9+/=]+$/.test(v)),
  'The saved take is invalid. Restore its media record.', 'STALE');
  return record;
}

function validTake(io,job,r,engine) {
  try {
    const output = io.file(engine === 'three' ? job.preview : job.final);
    const {file} = footage(io,r.asset);
    return checksum(file) === r.sha256 && (file === output || checksum(output) === r.sha256);
  } catch { return false; }
}

function verifiedPlate(io,board,shot,asset) {
  const scene = scenePlan(board,check).shots.find(s => s.id === shot);
  const job = jobFor(io,board,scene);
  const allowed = ['three','blender'].filter(engine => !job.preferred || job.preferred === 'auto' || engine === job.preferred);
  const records = allowed.map(engine => stored(io,job,engine))
    .filter(r => r && (!asset || r.asset === asset) && validTake(io,job,r,r.engine));
  check(records.length === 1, 'Select one verified 3D take from the preceding shot before extracting its tail.', 'ASSET');
  return records[0];
}

function samples(file,s) {
  const probe = process.env.ORKAS_BUNDLED_FFPROBE || require('@ffprobe-installer/ffprobe').path;
  const ffmpeg = process.env.ORKAS_BUNDLED_FFMPEG || require('ffmpeg-static');
  const opts = {windowsHide:true,timeout:30000,maxBuffer:512*1024};
  const args = ['-v','error','-protocol_whitelist','file,pipe','-format_whitelist','mov'];
  const info = spawnSync(probe,[...args,'-select_streams','v:0','-show_entries',
    'stream=width,height,avg_frame_rate,nb_frames,duration','-of','json',file],opts);
  const row = info.status === 0 && JSON.parse(info.stdout.toString()).streams?.[0];
  const [num,den] = String(row?.avg_frame_rate).split('/').map(Number);
  check(row && row.width === s.size[0] && row.height === s.size[1] && num / den === s.fps
    && Number(row.nb_frames) === s.frames && Math.abs(Number(row.duration)*s.fps-s.frames) < 0.05,
  'Check the rendered frame count, dimensions and fps before using this take.', 'FRAME');
  const marks = [...new Set([0,Math.floor(s.frames/2),s.frames-1])];
  return marks.map(i => {
    const frame = spawnSync(ffmpeg,[...args,'-nostdin','-ss',String(i/s.fps),'-i',file,
      '-map','0:v:0','-frames:v','1','-vf','scale=384:-2','-c:v','mjpeg','-f','image2pipe','pipe:1'],opts);
    check(frame.status === 0 && frame.stdout?.length, 'Re-render the missing frames.', 'FRAME');
    return 'data:image/jpeg;base64,'+frame.stdout.toString('base64');
  });
}

// Bind each shipped plate to the actual edit. The version keeps a local manifest
// copy. Comparison frames are for the producer only and never enter a client ZIP.
function deliveredTakes(io,board) {
  const name = 'videos/' + io.video + '/manifest.json';
  const manifest = io.bytes(io.file(name),8*MiB);
  const cut = JSON.parse(manifest.toString('utf8').replace(/^\uFEFF/,''));
  check(cut.id === io.video && cut.canvas?.fps === board.fps && Array.isArray(cut.scenes),
    'Reopen the matching timeline before attaching 3D takes.', 'TIMELINE');
  const used = Object.create(null), comparisons = [];
  let remaining = 8*MiB;
  for (const scene of scenePlan(board,check).shots) {
    const job = jobFor(io,board,scene);
    const clips = cut.scenes.find(s => s.id === scene.id)?.clips?.filter(c => c.at === undefined);
    const sample = {id:scene.id};
    for (const engine of ['three','blender']) {
      const record = stored(io,job,engine);
      if (!record || !validTake(io,job,record,engine)) continue;
      sample[engine] = record.samples;
      if (clips?.length === 1 && clips[0].asset === record.asset && clips[0].in === 0
        && Math.round(clips[0].dur*board.fps) === scene.frames) {
        sample.active = engine;
        used[scene.id] = {key:job.key, engine, asset:record.asset};
      }
    }
    check(sample.active, 'Verify the selected 3D plate on the timeline before packaging: ' + scene.id, 'TIMELINE');
    const size = Buffer.byteLength(JSON.stringify(sample));
    if (size <= remaining) { comparisons.push(sample); remaining -= size; }
  }
  return { used, comparisons, manifest };
}

function renderAction(io,board,request,images) {
  const {op,base,shot,key,engine} = request;
  const framing = op === 'frame3d';
  const extra = framing ? ['frame'] : op === 'stage3d' ? [] : ['key','engine', op === 'use3d' ? 'manifest' : 'asset'];
  fields(request,['op','base','shot',...extra]);
  check(board && base === board.revision, 'Reopen the current storyboard.', 'STALE');
  check(board.output === 'video' && board.next === (framing ? 'review' : 'produce') && !board.delivery,
    framing ? 'Choose a pending video storyboard.' : 'Confirm the current video storyboard or request a new revision first.', 'REVIEW');
  const selected = board.shots.find(s => s.id === shot);
  check(selected?.scene3d && board.production, 'Choose a planned 3D shot.');
  check(!selected.locked, 'Unlock this shot separately before rendering.', 'LOCKED');
  const scene = scenePlan(board,check).shots.find(s => s.id === shot);
  const job = jobFor(io,board,scene);
  if (framing) {
    const still = framingJob(io,board,job,request.frame);
    const { name, source, three } = writeScene(io,still);
    check(io.current()?.revision === board.revision, 'Reopen the current plan.', 'STALE');
    return {ok:true, key:still.key, frame:request.frame, engine:still.spec.engine, size:still.spec.size, recipe:source+'scene3d.json',
      ...(three ? {video_id:name} : {script:'blender/'+name+'.py'})};
  }
  if (selected.framing) check(framingJob(io,board,job,selected.framing.frame).key === selected.framing.key,
    'Restore the reviewed scene before rendering.', 'STALE');
  if (op === 'stage3d') return stage(io,board,scene,job);
  check(key === job.key, 'Stage the changed scene again.', 'STALE');
  check(['three','blender'].includes(engine) && (engine === scene.engine || scene.engine === 'hybrid'),
    'Choose an engine from the approved shot.');
  const prior = stored(io,job,engine);
  if (op === 'use3d') {
    check(prior && validTake(io,job,prior,engine), 'Verify and register this take first.', 'STALE');
    if (job.preferred && job.preferred !== 'auto') check(engine === job.preferred, 'Use the selected take.');
    return require('./direction-sync.cjs').applyTake(io,board,selected,prior.asset,request.manifest);
  }
  check(typeof request.asset === 'string', 'Register this exact rendered clip first.', 'ASSET');
  const {file,asset} = footage(io,request.asset);
  const output = io.file(engine === 'three' ? job.preview : job.final);
  const hash = checksum(output);
  check((output === file || checksum(file) === hash) && (!prior || prior.sha256 === hash),
    'Use the original clip for this take. For another render, revise the scene.', 'STALE');
  const capture = samples(output,scene);
  const otherEngine = engine === 'three' ? 'blender' : 'three';
  const other = stored(io,job,otherEngine);
  const matches = other && validTake(io,job,other,otherEngine);
  if (engine === 'blender' && scene.engine === 'hybrid') {
    check(matches, 'Verify the matching Three.js preview before using the refined take.', 'REVIEW');
  }
  const record = {key,engine,asset,sha256:hash,samples:capture};
  const comparison = {id:shot,[engine]:capture,...(matches && {[otherEngine]:other.samples})};
  const name = 'compare-'+job.job+'.html';
  const review = briefs(board);
  const local = documents(board,review,images || new Map(),undefined,undefined,comparison)['storyboard.html'];
  check(io.current()?.revision === board.revision && checksum(output) === hash,
    'The shot changed during verification.', 'STALE');
  atomic(io,io.folder(['videos',job.job]),engine+'.json',JSON.stringify(record));
  atomic(io,io.folder([...io.parts,revision(board)]),name,local);
  return {ok:true,asset,frames:scene.frames,engine,page:name,comparison:!!matches};
}

module.exports = { bindModels, bindFraming, renderAction, deliveredTakes, verifiedPlate, verifyGLB };
