'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { check, id } = require('./lib/direction-board.cjs');
const { verifyGLB } = require('./lib/direction-render.cjs');
const { build, version } = require('./lib/sculta-engine.cjs');

const stat = file => fs.lstatSync(file, { throwIfNoEntry: false });
const usage = 'Usage: sculta --input production/item.sculta [--video main] [--drawing] [--offline]';

function request(args) {
  const [flag, name, ...options] = args;
  check(flag === '--input' && typeof name === 'string' && !path.isAbsolute(name)
    && !/[:\0]/.test(name) && !name.split(/[\\/]/).includes('..') && /\.sculta$/i.test(name), usage);
  const video = options[0] === '--video' ? id(options.splice(0, 2)[1]) : 'main';
  check(options.every(key => ['--drawing', '--offline'].includes(key)) && new Set(options).size === options.length, usage);
  const cwd = fs.realpathSync(process.cwd());
  const file = path.resolve(cwd, name);
  const info = stat(file);
  check(info?.isFile() && path.relative(file, fs.realpathSync(file)) === '',
    'Use a regular Sculta file directly in the production directory.', 'PATH');
  check(info.size > 0 && info.size <= 64 * 1024, 'Use a Sculta file of at most 64 KiB.', 'LIMIT');
  const bytes = fs.readFileSync(file);
  const source = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  check(source.trim() && !source.includes('\0'), 'Write a UTF-8 Sculta-Pipe model.');
  return { file, root: path.dirname(file), video, source, bytes, drawing: options.includes('--drawing'), offline: options.includes('--offline') };
}

function destination(root, video, create) {
  let dir = root;
  for (const part of ['videos', video, 'assets', 'models']) {
    dir = path.join(dir, part);
    if (create) {
      try { fs.mkdirSync(dir); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
    }
    const info = stat(dir);
    check(!info || info.isDirectory(), 'Keep the video model directory inside this production without links.', 'PATH');
  }
  return dir;
}

// Check the whole set before publishing anything. Never overwrite an approved
// model, even when two calls race. A retry can finish an interrupted set.
function publish(dir, files) {
  function present(name, bytes) {
    const file = path.join(dir, name);
    const info = stat(file);
    if (!info) return false;
    check(info.isFile() && info.size === bytes.length && fs.readFileSync(file).equals(bytes),
      'An existing file differs. Restore the original or save a revised model.', 'CONFLICT');
    return true;
  }
  const missing = files.filter(([name, bytes]) => !present(name, bytes));
  for (const [name, bytes] of missing) {
    const temp = path.join(dir, '.part-' + randomUUID());
    try {
      fs.writeFileSync(temp, bytes, { flag: 'wx' });
      try { fs.linkSync(temp, path.join(dir, name)); }
      catch (error) { if (error.code !== 'EEXIST' || !present(name, bytes)) throw error; }
    } finally { fs.rmSync(temp, { force: true }); }
  }
  return !missing.length;
}

module.exports = async function sculta({ args }) {
  try {
    const job = request(args);
    const { root, video, source, bytes } = job;
    destination(root, video, false);
    const output = await build(source, job);
    if (!output.ok) return output;
    const current = stat(job.file);
    check(current?.isFile() && current.size === bytes.length && path.relative(job.file, fs.realpathSync(job.file)) === ''
      && fs.readFileSync(job.file).equals(bytes), 'The source changed. Build the current version again.', 'STALE');
    const gltf = verifyGLB(output.glb, { camera: 'studio' });
    const parts = gltf.nodes.filter(node => node.mesh !== undefined).map(node => node.name);
    check(parts.length && output.png.subarray(1, 4).toString() === 'PNG'
      && (!job.drawing || output.svg?.subarray(0, 4).toString() === '<svg'), 'Check the model exports.', 'ASSET');
    const model = 'sc-' + createHash('sha256').update(version + '\0').update(bytes).digest('hex').slice(0, 24);
    const dir = destination(root, video, true);
    const files = [[model + '.sculta', bytes], [model + '.png', output.png]];
    if (job.drawing) files.push([model + '.svg', output.svg]);
    files.push([model + '.glb', output.glb]);
    const reused = publish(dir, files);
    const base = 'videos/' + video + '/assets/models/' + model;
    return { ok: true, model, version, reused, source: base + '.sculta', glb: base + '.glb', png: base + '.png',
      ...(job.drawing && { svg: base + '.svg' }), parts: parts.slice(0, 64), part_count: parts.length };
  } catch (error) {
    return { ok: false, errorCode: error.boardCode || 'FILES',
      message: error.boardCode ? error.message : 'Check UTF-8 input, the local runtime cache and production write access.' };
  }
};
