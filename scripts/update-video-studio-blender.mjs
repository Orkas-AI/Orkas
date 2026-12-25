#!/usr/bin/env node
/**
 * Write the Blender builds VideoStudio downloads on demand, from blender.org's own checksums.
 *
 *   node scripts/update-video-studio-blender.mjs            # rewrite the record for the pinned versions
 *   node scripts/update-video-studio-blender.mjs --check    # fetch again and compare with the record
 *
 * Each build's sha256 comes from blender.org's `blender-<version>.sha256`, never from a mirror,
 * and its size from blender.org's own response. A mirror is listed only when it serves the
 * same size at the same path, so the record can refuse anything else before downloading it.
 *
 * Intel Macs stay on the 4.5 LTS line: Blender 5.0 dropped them.
 *
 * After a version change: run the video_blender tests, run the kit test against the new
 * Blender (ORKAS_TEST_BLENDER=<executable>), and bump the VideoStudio agent version.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const pcDir = path.resolve(here, '..');
export const RECORD_FILE = path.join(pcDir, 'src/main/features/video_blender_release.ts');

const OFFICIAL = 'https://download.blender.org/release';
const MIRRORS = [
  'https://mirrors.tuna.tsinghua.edu.cn/blender/release',
  'https://mirrors.nju.edu.cn/blender/release',
  'https://mirrors.aliyun.com/blender/release',
];

/** platform-arch → [version, file name pattern]. */
const PINNED = {
  'darwin-arm64': ['5.3.1', (v) => `blender-${v}-macos-arm64.dmg`],
  'darwin-x64': ['4.5.17', (v) => `blender-${v}-macos-x64.dmg`],
  'win32-x64': ['5.3.1', (v) => `blender-${v}-windows-x64.zip`],
  'win32-arm64': ['5.3.1', (v) => `blender-${v}-windows-arm64.zip`],
};

const series = (version) => `Blender${version.split('.').slice(0, 2).join('.')}`;

async function text(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`${url} returned HTTP ${res.status}`);
  return res.text();
}

async function size(url) {
  const res = await fetch(url, { method: 'HEAD', redirect: 'follow', signal: AbortSignal.timeout(30_000) });
  if (!res.ok) return null;
  const length = Number(res.headers.get('content-length'));
  return Number.isSafeInteger(length) && length > 0 ? length : null;
}

async function build() {
  const sums = new Map();
  const builds = {};
  for (const [target, [version, name]] of Object.entries(PINNED)) {
    if (!sums.has(version)) {
      const listing = await text(`${OFFICIAL}/${series(version)}/blender-${version}.sha256`);
      sums.set(version, new Map(listing.trim().split(/\r?\n/).map((line) => {
        const [digest, file] = line.trim().split(/\s+/);
        return [file, digest.toLowerCase()];
      })));
    }
    const file = name(version);
    const sha256 = sums.get(version).get(file);
    if (!/^[0-9a-f]{64}$/.test(sha256 || '')) throw new Error(`blender.org lists no sha256 for ${file}`);
    const bytes = await size(`${OFFICIAL}/${series(version)}/${file}`);
    if (!bytes) throw new Error(`blender.org gives no size for ${file}`);
    const mirrors = [];
    for (const mirror of MIRRORS) {
      if (await size(`${mirror}/${series(version)}/${file}`) === bytes) mirrors.push(mirror);
    }
    builds[target] = { version, file, bytes, sha256, mirrors };
  }
  return builds;
}

function render(builds) {
  return `/**
 * Blender builds VideoStudio downloads when a production first asks for Blender.
 * Written by scripts/update-video-studio-blender.mjs from blender.org's own sha256 lists;
 * edit the pinned versions there, not here. A download from any source must match the
 * size and sha256 below.
 */

export interface BlenderBuild {
  version: string;
  file: string;
  bytes: number;
  sha256: string;
  /** Mirrors that served the same size at the same path when this was written. */
  mirrors: readonly string[];
}

export const BLENDER_OFFICIAL_SOURCE = ${JSON.stringify(OFFICIAL)};

export const BLENDER_BUILDS: Readonly<Record<string, BlenderBuild>> = ${JSON.stringify(builds, null, 2).replace(/"([a-z0-9]+)":/g, '$1:').replace(/"(darwin|win32)-(arm64|x64)":/g, "'$1-$2':").replace(/"/g, "'")};

/** blender.org/<series>/<file> and the same path on each mirror, official first. */
export function blenderBuildUrls(build: BlenderBuild): string[] {
  const series = \`Blender\${build.version.split('.').slice(0, 2).join('.')}\`;
  return [BLENDER_OFFICIAL_SOURCE, ...build.mirrors].map((root) => \`\${root}/\${series}/\${build.file}\`);
}
`;
}

const check = process.argv.includes('--check');
const unknown = process.argv.slice(2).filter((arg) => arg !== '--check');
if (unknown.length) throw new Error(`unknown argument: ${unknown[0]}`);
const next = render(await build());
if (check) {
  const current = fs.readFileSync(RECORD_FILE, 'utf8');
  if (current !== next) {
    console.error(`[blender] ${path.relative(pcDir, RECORD_FILE)} differs from blender.org; run without --check.`);
    process.exit(1);
  }
  console.log('[blender] record matches blender.org');
} else {
  fs.writeFileSync(RECORD_FILE, next);
  console.log(`[blender] wrote ${path.relative(pcDir, RECORD_FILE)}`);
}
