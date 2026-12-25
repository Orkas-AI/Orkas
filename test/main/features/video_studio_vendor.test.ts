import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { loadCompositionMeta } from '../../../src/main/features/video_studio';

const VENDOR_DIR = path.join(
  __dirname, '../../../resources/builtin/marketplace/agents/79df9cc89f5f',
  'skills/video-studio/assets/vendor',
);

const page = (scripts: string[]) => `<!doctype html><html><head>${scripts.map((src) => `<script src="${src}"></script>`).join('')}</head>
<body><main data-composition-id="main" data-width="1080" data-height="1920" data-duration="2"><section data-scene-id="a"></section></main></body></html>`;

let dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.map((dir) => fs.rm(dir, { recursive: true, force: true })));
  dirs = [];
});

async function composition(html: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orkas-video-vendor-'));
  dirs.push(dir);
  await fs.writeFile(path.join(dir, 'index.html'), html, 'utf8');
  return dir;
}

describe('page scripts VideoStudio provides', () => {
  it('prepares the screen demo helper next to GSAP when a page references it', async () => {
    const dir = await composition(page(['./assets/vendor/gsap.min.js', './assets/vendor/screen-demo.js']));
    const { issues } = await loadCompositionMeta(dir);
    expect(issues.filter((issue) => /RESOURCE|VENDOR/.test(issue.code))).toEqual([]);
    const copied = await fs.readFile(path.join(dir, 'assets/vendor/screen-demo.js'), 'utf8');
    expect(copied).toBe(await fs.readFile(path.join(VENDOR_DIR, 'screen-demo.js'), 'utf8'));
    await expect(fs.stat(path.join(dir, 'assets/vendor/gsap.min.js'))).resolves.toBeTruthy();
  });

  it('keeps an edited copy and does not hold it to the GSAP API check', async () => {
    const dir = await composition(page(['./assets/vendor/screen-demo.js']));
    await fs.mkdir(path.join(dir, 'assets/vendor'), { recursive: true });
    await fs.writeFile(path.join(dir, 'assets/vendor/screen-demo.js'), '/* edited */', 'utf8');
    const { issues } = await loadCompositionMeta(dir);
    expect(issues.filter((issue) => /RESOURCE|VENDOR/.test(issue.code))).toEqual([]);
    expect(await fs.readFile(path.join(dir, 'assets/vendor/screen-demo.js'), 'utf8')).toBe('/* edited */');
  });

  it('still reports a vendor script it does not provide', async () => {
    const dir = await composition(page(['./assets/vendor/other-helper.js']));
    const { issues } = await loadCompositionMeta(dir);
    expect(issues.map((issue) => issue.code)).toContain('LOCAL_RESOURCE_MISSING');
    await expect(fs.stat(path.join(dir, 'assets/vendor/other-helper.js'))).rejects.toThrow();
  });
});

describe('what product.capture said its pictures are', () => {
  it('keeps it by the bytes, so a crop copied out of the capture folder is still known', async () => {
    const { capturedPictureKinds } = await import('../../../src/main/features/video_timeline_render');
    const { sha256OfFileStream } = await import('../../../src/main/util/sha256');
    const production = await fs.mkdtemp(path.join(os.tmpdir(), 'orkas-video-capture-kinds-'));
    dirs.push(production);
    const capture = path.join(production, 'videos', 'main', 'assets', 'product', 'shop-1');
    await fs.mkdir(capture, { recursive: true });
    const files: Record<string, string> = { 'page-01.jpg': 'tile', 'image-r01.png': 'photo', 'image-r02.png': 'ui', 'image-r03.png': 'words' };
    for (const [name, body] of Object.entries(files)) await fs.writeFile(path.join(capture, name), body);
    await fs.writeFile(path.join(capture, 'capture.json'), JSON.stringify({
      tiles: [{ path: 'assets/product/shop-1/page-01.jpg' }],
      images: [
        { path: 'assets/product/shop-1/image-r01.png', content: 'media' },
        { path: 'assets/product/shop-1/image-r02.png', content: 'panel_ui' },
        { path: 'assets/product/shop-1/image-r03.png', content: 'text' },
      ],
    }));
    const kinds = await capturedPictureKinds(production);
    const sha = (name: string) => sha256OfFileStream(path.join(capture, name));
    expect(kinds.get(await sha('page-01.jpg'))).toBe(true);
    expect(kinds.get(await sha('image-r01.png'))).toBe(false);
    expect(kinds.get(await sha('image-r02.png'))).toBe(true);
    // A card of words is neither: the picture itself decides.
    expect(kinds.has(await sha('image-r03.png'))).toBe(false);
  });

  it('says what looks like a screen when pictures arrive, as a question', async () => {
    const { importedScreensMessage } = await import('../../../src/main/model/core-agent/video-timeline-tool');
    expect(importedScreensMessage(['01'])).toMatch(/^01 looks like a screen of a site or app\. .*screen-demo\.js .*A photograph needs none of this\.$/);
    expect(importedScreensMessage(['01', '02'])).toMatch(/^01, 02 look like screens of a site or app\./);
  });
});

// three.js: VideoStudio ships one pinned release with its skill and copies it into a
// video the first time a page maps it, so a video keeps rendering with the version it
// was made with after the app moves on.
const THREE_KIT = path.join(VENDOR_DIR, 'three');

type ThreeRecord = { version: string; revision: string; license: string; source: { integrity: string }; importmap: Record<string, string>; files: Record<string, string> };

async function threeRecord(dir = THREE_KIT): Promise<ThreeRecord> {
  return JSON.parse(await fs.readFile(path.join(dir, 'orkas-vendor.json'), 'utf8'));
}

async function sha256(file: string): Promise<string> {
  const crypto = await import('node:crypto');
  return crypto.createHash('sha256').update(await fs.readFile(file)).digest('hex');
}

async function filesUnder(dir: string): Promise<string[]> {
  const entries = await fs.readdir(dir, { recursive: true, withFileTypes: true });
  return entries.filter((entry) => entry.isFile())
    .map((entry) => path.relative(dir, path.join(String(entry.parentPath ?? (entry as { path?: string }).path), entry.name)).replace(/\\/g, '/'))
    .sort();
}

const threePage = (head: string, module: string) => `<!doctype html><html><head>${head}</head>
<body><main data-composition-id="main" data-width="1080" data-height="1920" data-duration="2"><section data-scene-id="a"><canvas></canvas></section></main>
<script type="module">${module}</script></body></html>`;
const THREE_IMPORTMAP = '<script type="importmap">{"imports":{"three":"./assets/vendor/three/three.module.min.js","three/addons/":"./assets/vendor/three/addons/"}}</script>';
const THREE_MODULE = `import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
window.__sceneFrames = { a: (t) => {} };`;
const resourceIssues = (issues: Array<{ code: string }>) => issues.filter((issue) => /RESOURCE|VENDOR|MODULE|IMPORTMAP/.test(issue.code));

describe('the three.js kit VideoStudio provides', () => {
  it('is one pinned release whose files are exactly what its record lists', async () => {
    const record = await threeRecord();
    expect(record.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(record.license).toBe('MIT');
    expect(record.source.integrity).toMatch(/^sha512-/);
    expect(await filesUnder(THREE_KIT)).toEqual([...Object.keys(record.files), 'orkas-vendor.json'].sort());
    for (const [file, digest] of Object.entries(record.files)) {
      expect(await sha256(path.join(THREE_KIT, file)), file).toBe(digest);
    }
    expect(await fs.readFile(path.join(THREE_KIT, 'LICENSE'), 'utf8')).toMatch(/^The MIT License/);
    // The library itself says which release it is.
    const { pathToFileURL } = await import('node:url');
    const core = await import(pathToFileURL(path.join(THREE_KIT, 'three.core.min.js')).href);
    expect(core.REVISION).toBe(record.revision);
    expect(record.revision).toBe(String(Number(record.version.split('.')[1])));
  });

  it('resolves every module it ships through the import map pages use, and nothing else', async () => {
    const record = await threeRecord();
    const esbuild = await import('esbuild');
    const modules = Object.keys(record.files).filter((file) => file.endsWith('.js'));
    expect(modules).toContain('three.module.min.js');
    for (const file of modules) {
      const result = await esbuild.build({
        entryPoints: [path.join(THREE_KIT, file)],
        bundle: true,
        write: false,
        metafile: true,
        format: 'esm',
        logLevel: 'silent',
        alias: { three: path.join(THREE_KIT, record.importmap.three.replace('./assets/vendor/three/', '')) },
      });
      for (const input of Object.keys(result.metafile.inputs)) {
        expect(path.resolve(input).startsWith(THREE_KIT + path.sep), `${file} pulls in ${input}`).toBe(true);
      }
    }
  });

  it('copies the whole kit into a video the first time its page maps three', async () => {
    const dir = await composition(threePage(THREE_IMPORTMAP, THREE_MODULE));
    const { issues } = await loadCompositionMeta(dir);
    expect(resourceIssues(issues)).toEqual([]);
    const record = await threeRecord();
    const copied = path.join(dir, 'assets/vendor/three');
    expect(await filesUnder(copied)).toEqual(await filesUnder(THREE_KIT));
    for (const [file, digest] of Object.entries(record.files)) expect(await sha256(path.join(copied, file)), file).toBe(digest);
    expect((await fs.readdir(path.join(dir, 'assets/vendor'))).sort()).toEqual(['three']);
  });

  it('keeps the release a video already has, and says how to move it when an addon is missing there', async () => {
    const dir = await composition(threePage(THREE_IMPORTMAP, `${THREE_MODULE}\nimport { Sky } from 'three/addons/objects/Sky.js';`));
    const pinned = path.join(dir, 'assets/vendor/three');
    await fs.mkdir(path.join(pinned, 'addons/loaders'), { recursive: true });
    await fs.writeFile(path.join(pinned, 'orkas-vendor.json'), JSON.stringify({ name: 'three', version: '0.170.0', revision: '170', files: {} }));
    await fs.writeFile(path.join(pinned, 'three.module.min.js'), '/* r170 */');
    await fs.writeFile(path.join(pinned, 'addons/loaders/GLTFLoader.js'), '/* r170 loader */');
    const { issues } = await loadCompositionMeta(dir);
    expect(await fs.readFile(path.join(pinned, 'three.module.min.js'), 'utf8')).toBe('/* r170 */');
    await expect(fs.stat(path.join(pinned, 'three.core.min.js'))).rejects.toThrow();
    const missing = resourceIssues(issues);
    expect(missing.map((issue) => issue.code)).toEqual(['LOCAL_RESOURCE_MISSING']);
    expect(JSON.stringify(missing)).toMatch(/objects\/Sky\.js/);
    expect((missing[0] as { fixHint?: string }).fixHint).toMatch(/0\.170\.0.*Delete assets\/vendor\/three/);
  });

  it('puts back a file deleted from the same release and leaves an edited one alone', async () => {
    const dir = await composition(threePage(THREE_IMPORTMAP, THREE_MODULE));
    await loadCompositionMeta(dir);
    const copied = path.join(dir, 'assets/vendor/three');
    await fs.rm(path.join(copied, 'addons/loaders/GLTFLoader.js'));
    await fs.writeFile(path.join(copied, 'addons/objects/Sky.js'), '/* edited */');
    const { issues } = await loadCompositionMeta(dir);
    expect(resourceIssues(issues)).toEqual([]);
    const record = await threeRecord();
    expect(await sha256(path.join(copied, 'addons/loaders/GLTFLoader.js'))).toBe(record.files['addons/loaders/GLTFLoader.js']);
    expect(await fs.readFile(path.join(copied, 'addons/objects/Sky.js'), 'utf8')).toBe('/* edited */');
  });

  it('refuses three.js from a CDN, naming the bundled path, and copies nothing', async () => {
    const dir = await composition(threePage(
      '<script type="importmap">{"imports":{"three":"https://unpkg.com/three@0.160.0/build/three.module.js"}}</script>',
      `import * as THREE from 'three';\nimport { OrbitControls } from 'https://cdn.jsdelivr.net/npm/three@0.160.0/examples/jsm/controls/OrbitControls.js';`,
    ));
    const { issues } = await loadCompositionMeta(dir);
    const blocked = issues.filter((issue) => issue.code === 'REMOTE_RESOURCE_BLOCKED');
    expect(blocked).toHaveLength(2);
    for (const issue of blocked) expect(issue.fixHint).toContain('./assets/vendor/three/three.module.min.js');
    await expect(fs.stat(path.join(dir, 'assets/vendor/three'))).rejects.toThrow();
  });

  it('names a bare import that no import map resolves, and a broken import map', async () => {
    const unmapped = await composition(threePage('', THREE_MODULE));
    const first = resourceIssues((await loadCompositionMeta(unmapped)).issues);
    expect(first.map((issue) => issue.code)).toEqual(['MODULE_SPECIFIER_UNRESOLVED', 'MODULE_SPECIFIER_UNRESOLVED']);
    expect((first[0] as { fixHint?: string }).fixHint).toMatch(/importmap/);
    const broken = await composition(threePage('<script type="importmap">{"imports":{"three":}}</script>', THREE_MODULE));
    expect(resourceIssues((await loadCompositionMeta(broken)).issues).map((issue) => issue.code)).toContain('IMPORTMAP_INVALID');
  });

  it('checks a local module a page imports, and an import map entry with no file', async () => {
    const dir = await composition(threePage(
      '<script type="importmap">{"imports":{"lib":"./lib/missing.js"}}</script>',
      `import 'lib';\nimport { build } from './scenes/a.js';`,
    ));
    const codes = resourceIssues((await loadCompositionMeta(dir)).issues).map((issue) => `${issue.code} ${JSON.stringify(issue)}`);
    expect(codes.filter((line) => line.startsWith('LOCAL_RESOURCE_MISSING'))).toHaveLength(2);
    await fs.mkdir(path.join(dir, 'lib'));
    await fs.mkdir(path.join(dir, 'scenes'));
    await fs.writeFile(path.join(dir, 'lib/missing.js'), '');
    await fs.writeFile(path.join(dir, 'scenes/a.js'), 'export const build = 1;');
    expect(resourceIssues((await loadCompositionMeta(dir)).issues)).toEqual([]);
  });
});

describe('reading a page module\'s imports the way the browser does', () => {
  it('finds every import form a scene script uses', async () => {
    const { moduleImportSpecifiers } = await import('../../../src/main/features/video_studio_html_check');
    expect(moduleImportSpecifiers(`
import * as THREE from 'three';
import {
  GLTFLoader,
} from "three/addons/loaders/GLTFLoader.js";
import './side-effect.js';
import def, { named as alias } from './lib/def.js';
export { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
export * from './all.js';
const lazy = await import('./scenes/lazy.js');
`).sort()).toEqual([
      './all.js', './lib/def.js', './scenes/lazy.js', './side-effect.js',
      'three', 'three/addons/loaders/GLTFLoader.js', 'three/addons/utils/BufferGeometryUtils.js',
    ]);
  });

  it('ignores imports that are only mentioned: comments, strings, templates, regexes and import.meta', async () => {
    const { moduleImportSpecifiers } = await import('../../../src/main/features/video_studio_html_check');
    expect(moduleImportSpecifiers(`
// import x from 'https://cdn.example.com/x.js';
/* import 'missing-lib';
   import y from "also-missing"; */
/**
 * import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
 */
const quoted = "import y from 'zzz'";
const single = 'export * from "nope"';
const tpl = \`import a from 'in-template' \${'import b from "nested"'}\`;
const re = /import ['"]regex['"]/g;
const ratio = 4 / 2; const other = 'x' / 1;
const url = new URL('./model.glb', import.meta.url);
const name = 'scene'; const dynamic = import(name);
const mod = import(\`./\${name}.js\`);
`)).toEqual([]);
  });
});

describe('what a scene\'s cache key sees of the files its script loads', () => {
  it('changes when a model or texture the script loads changes, and only then', async () => {
    const { videoStudioReferencedVisualAssetSignature } = await import('../../../src/main/features/video_studio');
    const dir = await composition('<!doctype html><html><body></body></html>');
    await fs.mkdir(path.join(dir, 'assets/models'), { recursive: true });
    await fs.mkdir(path.join(dir, 'assets/tex'), { recursive: true });
    await fs.writeFile(path.join(dir, 'assets/models/panda.glb'), 'glb-1');
    await fs.writeFile(path.join(dir, 'assets/tex/wood.jpg'), 'jpg-1');
    await fs.writeFile(path.join(dir, 'assets/other.png'), 'png-1');
    const motion = `<section data-scene-id="a"><canvas></canvas></section>
const gltf = new GLTFLoader().loadAsync('./assets/models/panda.glb');
const wood = new THREE.TextureLoader().load("assets/tex/wood.jpg");
const skipped = [\`./assets/\${name}.glb\`, 'https://cdn.example.com/x.glb', './assets/never-made.png', '../outside.png'];`;
    const sign = () => videoStudioReferencedVisualAssetSignature(dir, motion);
    const first = await sign();
    await fs.writeFile(path.join(dir, 'assets/other.png'), 'png-2');
    expect(await sign()).toBe(first);
    await fs.writeFile(path.join(dir, 'assets/models/panda.glb'), 'glb-2');
    const second = await sign();
    expect(second).not.toBe(first);
    await fs.writeFile(path.join(dir, 'assets/tex/wood.jpg'), 'jpg-2');
    expect(await sign()).not.toBe(second);
  });

  it('changes for every scene when the three.js release the page maps changes', async () => {
    const { videoStudioReferencedVisualAssetSignature } = await import('../../../src/main/features/video_studio');
    const dir = await composition(threePage(THREE_IMPORTMAP, THREE_MODULE));
    await loadCompositionMeta(dir);
    const shared = `<head>${THREE_IMPORTMAP}</head>`;
    const before = await videoStudioReferencedVisualAssetSignature(dir, shared);
    await fs.appendFile(path.join(dir, 'assets/vendor/three/three.module.min.js'), '\n// another release');
    expect(await videoStudioReferencedVisualAssetSignature(dir, shared)).not.toBe(before);
  });
});
