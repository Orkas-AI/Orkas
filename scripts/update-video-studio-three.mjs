#!/usr/bin/env node
/**
 * Rebuild the three.js kit VideoStudio provides to pages, from one pinned npm release.
 *
 *   node scripts/update-video-studio-three.mjs                 # rebuild the pinned version
 *   node scripts/update-video-studio-three.mjs --version 0.182.0
 *   node scripts/update-video-studio-three.mjs --check         # rebuild elsewhere and compare
 *
 * The tarball must match the registry's sha512 integrity. Files are copied verbatim, so
 * each one can be traced back to that release; `orkas-vendor.json` records the version,
 * the integrity and a sha256 per file. Addons are listed below; whatever they import is
 * added as esbuild resolves it, and an import of anything but "three" or a file in the
 * release fails the build.
 *
 * After a version change: update the version named in the skill's references/three.md,
 * run the VideoStudio vendor tests and the timeline canary, and bump the agent version.
 */
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import esbuild from 'esbuild';

const here = path.dirname(fileURLToPath(import.meta.url));
const pcDir = path.resolve(here, '..');
export const KIT_DIR = path.join(pcDir, 'resources/builtin/marketplace/agents/79df9cc89f5f/skills/video-studio/assets/vendor/three');
const PINNED_VERSION = '0.181.2';
const REGISTRY = 'https://registry.npmjs.org/three';

/** Under examples/jsm. Each is something a video scene uses; editor and VR helpers stay out. */
const ADDONS = [
  'loaders/GLTFLoader.js',
  'libs/meshopt_decoder.module.js',
  'loaders/HDRLoader.js',
  'loaders/SVGLoader.js',
  'environments/RoomEnvironment.js',
  'objects/Sky.js',
  'geometries/RoundedBoxGeometry.js',
  'utils/BufferGeometryUtils.js',
  'utils/SkeletonUtils.js',
  'postprocessing/EffectComposer.js',
  'postprocessing/RenderPass.js',
  'postprocessing/OutputPass.js',
  'postprocessing/UnrealBloomPass.js',
  'postprocessing/BokehPass.js',
  'postprocessing/SMAAPass.js',
  'postprocessing/FXAAPass.js',
];

const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

function args(argv) {
  const out = { version: PINNED_VERSION, check: false };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--version') out.version = argv[++i];
    else if (argv[i] === '--check') out.check = true;
    else throw new Error(`unknown argument: ${argv[i]}`);
  }
  if (!/^\d+\.\d+\.\d+$/.test(out.version || '')) throw new Error('--version must be an exact x.y.z release');
  return out;
}

async function download(version, dir) {
  const meta = await (await fetch(`${REGISTRY}/${version}`)).json();
  const { tarball, integrity } = meta.dist || {};
  if (!tarball || !/^sha512-/.test(integrity || '')) throw new Error(`no sha512 integrity for three@${version}`);
  const bytes = Buffer.from(await (await fetch(tarball)).arrayBuffer());
  const actual = `sha512-${crypto.createHash('sha512').update(bytes).digest('base64')}`;
  if (actual !== integrity) throw new Error(`three@${version} tarball does not match the registry integrity`);
  const file = path.join(dir, 'three.tgz');
  fs.writeFileSync(file, bytes);
  execFileSync('tar', ['-xzf', file, '-C', dir], { stdio: 'pipe' });
  return { tarball, integrity, root: path.join(dir, 'package') };
}

/** Every file an entry pulls in, as esbuild resolves it. Comments and strings that merely
 *  mention an import (upstream doc comments do) are not edges. */
async function importClosure(root, entry) {
  const result = await esbuild.build({
    entryPoints: [path.join(root, entry)],
    absWorkingDir: root,
    bundle: true,
    write: false,
    metafile: true,
    format: 'esm',
    logLevel: 'silent',
    external: ['three'],
  });
  return Object.keys(result.metafile.inputs).map((file) => path.relative(root, path.resolve(root, file)).replace(/\\/g, '/'));
}

async function kitFiles(root) {
  const files = new Map([
    ['three.module.min.js', 'build/three.module.min.js'],
    ['three.core.min.js', 'build/three.core.min.js'],
    ['LICENSE', 'LICENSE'],
  ]);
  const shipped = (source) => [...files.values()].includes(source);
  for (const source of await importClosure(root, 'build/three.module.min.js')) {
    if (!shipped(source)) throw new Error(`build/three.module.min.js needs ${source}, which the kit does not ship`);
  }
  for (const addon of ADDONS) {
    for (const source of await importClosure(root, `examples/jsm/${addon}`)) {
      if (!source.startsWith('examples/jsm/')) throw new Error(`${addon} needs ${source} outside examples/jsm`);
      files.set(`addons/${source.slice('examples/jsm/'.length)}`, source);
    }
  }
  return [...files.entries()].sort(([a], [b]) => a.localeCompare(b));
}

async function build(root, release, version, outDir) {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  if (pkg.version !== version) throw new Error(`tarball is three@${pkg.version}, not ${version}`);
  const core = fs.readFileSync(path.join(root, 'build/three.core.min.js'), 'utf8');
  // The minified core exports a short binding as REVISION.
  const binding = /([\w$]+) as REVISION\b/.exec(core)?.[1];
  const revision = binding ? new RegExp(`\\bconst ${binding.replace(/\$/g, '\\$')}="(\\d+)"`).exec(core)?.[1] : undefined;
  if (!revision || revision !== String(Number(version.split('.')[1]))) throw new Error(`three@${version} core does not declare revision ${version.split('.')[1]}`);
  fs.rmSync(outDir, { recursive: true, force: true });
  const files = {};
  for (const [target, source] of await kitFiles(root)) {
    const bytes = fs.readFileSync(path.join(root, source));
    fs.mkdirSync(path.dirname(path.join(outDir, target)), { recursive: true });
    fs.writeFileSync(path.join(outDir, target), bytes);
    files[target] = sha256(bytes);
  }
  const manifest = {
    name: 'three',
    version,
    revision,
    license: pkg.license,
    source: { tarball: release.tarball, integrity: release.integrity },
    importmap: {
      three: './assets/vendor/three/three.module.min.js',
      'three/addons/': './assets/vendor/three/addons/',
    },
    files,
  };
  fs.writeFileSync(path.join(outDir, 'orkas-vendor.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

function treeOf(dir) {
  const out = {};
  const walk = (rel) => {
    for (const entry of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      const child = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(child);
      else out[child] = sha256(fs.readFileSync(path.join(dir, child)));
    }
  };
  walk('');
  return out;
}

async function main() {
  const opts = args(process.argv.slice(2));
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-three-kit-'));
  try {
    const release = await download(opts.version, work);
    if (opts.check) {
      const fresh = path.join(work, 'kit');
      await build(release.root, release, opts.version, fresh);
      const [expected, actual] = [treeOf(fresh), fs.existsSync(KIT_DIR) ? treeOf(KIT_DIR) : {}];
      const differing = [...new Set([...Object.keys(expected), ...Object.keys(actual)])]
        .filter((file) => expected[file] !== actual[file]).sort();
      if (differing.length) {
        console.error(`[three-kit] differs from three@${opts.version}: ${differing.join(', ')}`);
        process.exitCode = 1;
      } else {
        console.log(`[three-kit] matches three@${opts.version} (${Object.keys(expected).length} files)`);
      }
      return;
    }
    const manifest = await build(release.root, release, opts.version, KIT_DIR);
    const bytes = Object.keys(manifest.files).reduce((sum, file) => sum + fs.statSync(path.join(KIT_DIR, file)).size, 0);
    console.log(`[three-kit] three@${opts.version} r${manifest.revision}: ${Object.keys(manifest.files).length} files, ${bytes} bytes`);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`[three-kit] ${err.message}`);
    process.exitCode = 1;
  });
}
