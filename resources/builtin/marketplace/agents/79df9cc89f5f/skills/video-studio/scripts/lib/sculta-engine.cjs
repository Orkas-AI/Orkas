'use strict';

// Isolate a single Sculta-Pipe job. The only input to WebAssembly is text in
// linear memory. No WASI, file loader, npm scripts or native add-ons.
const fs = require('node:fs');
const { createHash, randomUUID } = require('node:crypto');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { serialize, deserialize } = require('node:v8');
const { gunzipSync } = require('node:zlib');

const version = '0.4.7';
const archiveSize = 827314;
const integrity = 'oeWFnEh7Hopje/6h5GTnkAQCjExSiFHFs/9YKz3mlsMg93T00QEtr/w9lucLIJvlmY+zWeDGt5iK+vtElJ0lOg==';
const wasmSize = 1702671;
const wasmHash = '480b64e43733e04c195a6591792a0e42acb9086bc082c122cec5c95818f7b7f9';
const url = 'https://registry.npmjs.org/sculta-3d/-/sculta-3d-' + version + '.tgz';
const valid = data => data.length === wasmSize && createHash('sha256').update(data).digest('hex') === wasmHash;
const failure = (errorCode, message) => ({ ok: false, errorCode, message });

async function download() {
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(20000) });
  if (!response.ok || !response.body) throw Error('Registry unavailable');
  const archive = Buffer.alloc(archiveSize);
  let pos = 0;
  for await (const chunk of response.body) {
    if (pos + chunk.length > archive.length) return null;
    archive.set(chunk, pos);
    pos += chunk.length;
  }
  if (pos !== archiveSize || createHash('sha512').update(archive).digest('base64') !== integrity) return null;
  // Only this exact npm archive is accepted. The known member starts one
  // 512-byte tar header after its name. No archive paths are extracted.
  const tar = gunzipSync(archive, { maxOutputLength: 3 * 1024 * 1024 });
  const header = tar.indexOf('package/wasm/sculta.wasm\0');
  if (header < 0 || header % 512) return null;
  const wasm = tar.subarray(header + 512, header + 512 + wasmSize);
  return valid(wasm) ? wasm : null;
}

async function runtime(offline) {
  const workspace = process.env.ORKAS_WORKSPACE_ROOT || process.env.ORKAS_WS_ROOT;
  const base = process.env.ORKAS_VENV_ROOT || (workspace && path.join(workspace, 'venv'));
  if (!base || !path.isAbsolute(base)) return failure('CACHE', 'Run from the configured desktop workspace.');
  const packageDir = path.join(base, 'sculta');
  const dir = path.join(packageDir, version);
  const linked = () => [packageDir, dir].some(folder => {
    const info = fs.lstatSync(folder, { throwIfNoEntry: false });
    return info && !info.isDirectory();
  });
  const invalidDir = failure('CACHE', 'Use the regular local Sculta cache directories without links.');
  if (linked()) return invalidDir;
  const target = path.join(dir, 'sculta.wasm');
  const stat = fs.lstatSync(target, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) return failure('CACHE', 'Restore a regular Sculta cache file.');
  if (stat?.size === wasmSize) {
    const data = fs.readFileSync(target);
    if (valid(data)) return data;
  }
  const corrupt = failure('INTEGRITY', 'Sculta verification failed. Restore the verified runtime or retry online.');
  if (offline) return stat ? corrupt : failure('CACHE_MISS', 'Sculta needs an initial online download.');
  let bytes;
  try { bytes = await download(); }
  catch { return failure('DOWNLOAD', 'Sculta is unavailable. Check registry access or reuse existing local assets.'); }
  if (!bytes) return corrupt;
  if (linked()) return invalidDir;
  fs.mkdirSync(dir, { recursive: true });
  if (linked()) return invalidDir;
  const temp = path.join(dir, '.part-' + randomUUID());
  try {
    fs.writeFileSync(temp, bytes, { flag: 'wx' });
    fs.renameSync(temp, target);
  } finally { fs.rmSync(temp, { force: true }); }
  return bytes;
}

async function build(source, { offline, drawing }) {
  const wasm = await runtime(offline);
  if (!Buffer.isBuffer(wasm)) return wasm;
  // The desktop runner uses Node. Cap the child at 256 MiB of Wasm memory
  // independently of the JS heap, plus a hard deadline for expensive CSG.
  const job = spawnSync(process.execPath, ['--wasm-max-mem-pages=4096', '--max-old-space-size=128', __filename], {
    input: serialize({ wasm, source, drawing }), timeout: 20000, windowsHide: true, maxBuffer: 40 * 1024 * 1024,
  });
  if (job.status !== 0 || !job.stdout?.length) {
    return failure('LIMIT', 'Sculta could not finish within local limits. Simplify the geometry or split the assembly.');
  }
  return deserialize(job.stdout);
}

// The session ABI and entire scene exports belong to sculta-3d@0.4.7.
// Copy each result before the next call can overwrite it or grow memory.
function evaluate({ wasm, source, drawing }) {
  if (!valid(wasm)) return failure('INTEGRITY', 'Restore the verified Sculta runtime.');
  const api = new WebAssembly.Instance(new WebAssembly.Module(wasm), {}).exports;
  const session = api.sculta_session_new();
  const utf8 = text => {
    const data = Buffer.from(text);
    const ptr = api.sculta_alloc(data.length);
    new Uint8Array(api.memory.buffer, ptr, data.length).set(data);
    return [ptr, data.length];
  };
  const result = () => {
    const length = api.sculta_result_len();
    if (length > 24 * 1024 * 1024) throw Error('Limit');
    const data = Buffer.from(new Uint8Array(api.memory.buffer, api.sculta_result_ptr(), length));
    if (api.sculta_result_is_err()) throw Error(data.toString('utf8', 0, 100));
    return data;
  };
  try {
    api.sculta_session_eval(session, ...utf8(source), 0, 1);
    const observation = JSON.parse(result().toString());
    if (!observation.ok || !Object.keys(observation.parts).length) throw Error('Empty');
    api.sculta_session_export_scene(session);
    const glb = result();
    api.sculta_session_export_view_png_opts(session, ...utf8(''), 720, ...utf8('iso'), 1, 1, 1, 1);
    const png = result();
    if (!drawing) return { ok: true, glb, png };
    api.sculta_session_export_scene_svg(session);
    return { ok: true, glb, png, svg: result() };
  } catch (error) {
    if (error instanceof WebAssembly.RuntimeError || error.message === 'Limit') {
      return failure('LIMIT', 'Simplify this assembly or use fewer segments.');
    }
    const line = /^line (\d+):/.exec(error.message);
    return { ...failure('GEOMETRY', 'Check Sculta-Pipe syntax, units and solid geometry. Name at least one part.'),
      ...(line && { line: Number(line[1]) }) };
  }
}

if (require.main === module) {
  fs.writeFileSync(1, serialize(evaluate(deserialize(fs.readFileSync(0)))));
}
module.exports = { version, build };
