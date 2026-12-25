import { createRequire } from 'node:module';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import sharp from 'sharp';
import { inspectPsdBytes } from '../../../eval/model-eval/regression/psd-inspection';

const require = createRequire(import.meta.url);
const structuredVisual = require('../../../resources/builtin/marketplace/agents/814b61b027f0/skills/image-compose/scripts/structured_visual.js') as
  ((input: { args: string[] }) => Promise<Record<string, unknown>>);
const imageAsset = require('../../../resources/builtin/marketplace/agents/814b61b027f0/skills/image-compose/scripts/image_asset.js') as
  ((input: { args: string[] }) => Promise<Record<string, unknown>>);
const layeredDocument = require('../../../resources/builtin/marketplace/agents/814b61b027f0/skills/image-compose/scripts/layered_document.js') as
  ((input: { args: string[] }) => Promise<Record<string, unknown>>);

let root = '';

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-image-skill-scripts-'));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function writeJson(name: string, value: unknown): void {
  fs.writeFileSync(path.join(root, name), JSON.stringify(value));
}

describe('ImageStudio private skill scripts', () => {
  it('describes nearest sampling and reports the rejected kernel before writing', async () => {
    const docs = fs.readFileSync(path.resolve('resources/builtin/marketplace/agents/814b61b027f0/skills/image-compose/references/photo-processing.md'), 'utf8');
    const run = (request: object) => {
      writeJson('sample.json', request);
      return imageAsset({ args: ['--project', root, '--request', 'sample.json'] });
    };
    expect(docs).toMatch(/\x60resize\x60.*\x60kernel\x60.*\x60nearest\x60/);
    await expect(run({ op: 'capabilities' })).resolves.toMatchObject({
      photo_processing: { operations: { resize: { kernel: expect.arrayContaining(['nearest', 'lanczos3']) } } },
    });
    fs.writeFileSync(path.join(root, 'tile.png'), await sharp({ create: { width: 1, height: 1, channels: 4, background: 'red' } }).png().toBuffer());
    await expect(run({ op: 'process', input_path: 'tile.png', output_path: 'edge.png',
      operations: [{ type: 'resize', width: 4, kernel: 'point' }] }))
      .rejects.toThrow(/operations\[0\]\.kernel.*point.*nearest/);
    expect(fs.existsSync(path.join(root, 'edge.png'))).toBe(false);
  });

  it.each(['process', 'batch'])('copies translucent samples without rounding through nearest resize via %s', async op => {
    const rgba = Buffer.from([13, 200, 0, 128, 0, 25, 60, 255, 62, 9, 15, 7, 98, 104, 135, 255]);
    const input = await sharp(rgba, { raw: { width: 2, height: 2, channels: 4 } }).png().toBuffer();
    fs.writeFileSync(path.join(root, 'tile.png'), input);
    const job = { input_path: 'tile.png', output_path: 'edge.png', operations: [
      { type: 'extract', left: 0, top: 0, width: 1, height: 2 },
      { type: 'resize', width: 4, height: 2, fit: 'fill', kernel: 'nearest' },
    ] };
    writeJson('edge.json', op === 'batch' ? { op, items: [job] } : { op, ...job });
    await imageAsset({ args: ['--project', root, '--request', 'edge.json'] });
    const expected = Buffer.concat([0, 8].flatMap(start => Array(4).fill(rgba.subarray(start, start + 4))));
    const pixels = await sharp(path.join(root, 'edge.png')).raw().toBuffer();
    expect(pixels).toEqual(expected);
    expect(fs.readFileSync(path.join(root, 'tile.png'))).toEqual(input);
  });

  it('runs the documented mirror and padding requests and locates unsupported operations', async () => {
    const reference = path.resolve('resources/builtin/marketplace/agents/814b61b027f0/skills/image-compose/references/photo-processing.md');
    const docs = fs.readFileSync(reference, 'utf8');
    const requests = [...docs.matchAll(/```json\s*\n([\s\S]*?)\n```/g)].map(match => JSON.parse(match[1]));
    const mirror = requests.find(request => request.output_path === 'out/mirrored.png');
    const pad = requests.find(request => request.output_path === 'out/padded.png');
    const pixels = Buffer.from([20, 40, 60, 255, 90, 30, 10, 128, 17, 36, 55, 112, 76, 126, 2, 90]);
    const source = await sharp(pixels, { raw: { width: 2, height: 2, channels: 4 } }).png().toBuffer();
    fs.mkdirSync(path.join(root, 'photos'));
    fs.writeFileSync(path.join(root, 'photos/a.png'), source);
    const run = (request: object) => {
      writeJson('mirror.json', request);
      return imageAsset({ args: ['--project', root, '--request', 'mirror.json'] });
    };
    const readPixels = (name: string) => sharp(path.join(root, name)).ensureAlpha().raw().toBuffer();

    await expect(run({ op: 'capabilities' })).resolves.toMatchObject({
      photo_processing: { operations: { flip: { direction: expect.stringContaining('vertical') }, flop: { direction: expect.stringContaining('horizontal') } } },
    });
    await expect(run({ op: 'process', input_path: 'photos/a.png', output_path: 'out/invalid.png', operations: [{ type: 'mirror' }] }))
      .rejects.toThrow(/operations\[0\]\.type.*"mirror".*flip.*vertical.*flop.*horizontal/);
    expect(fs.existsSync(path.join(root, 'out/invalid.png'))).toBe(false);
    expect(mirror).toBeDefined();
    await run(mirror);
    expect(await readPixels(mirror.output_path)).toEqual(Buffer.concat([
      pixels.subarray(4, 8), pixels.subarray(0, 4), pixels.subarray(12, 16), pixels.subarray(8, 12),
    ]));
    await run({ ...mirror, output_path: 'out/vertical.png', operations: [{ type: 'flip' }] });
    expect(await readPixels('out/vertical.png')).toEqual(Buffer.concat([pixels.subarray(8), pixels.subarray(0, 8)]));
    expect(pad).toBeDefined();
    await expect(run(pad)).resolves.toMatchObject({ width: 4, height: 4 });
    const padded = Buffer.alloc(4 * 4 * 4);
    pixels.copy(padded, 20, 0, 8);
    pixels.copy(padded, 36, 8);
    expect(await readPixels(pad.output_path)).toEqual(padded);
    expect(fs.readFileSync(path.join(root, 'photos/a.png'))).toEqual(source);
  });

  it.each(['process', 'batch'])('preserves full-color PNG pixels through geometry and conversion via %s', async mode => {
    const width = 96, height = 64;
    const pixels = Buffer.alloc(width * height * 3);
    for (let i = 0; i < width * height; i++) pixels.set([i % width, Math.floor(i / width), i % 251], i * 3);
    const input = await sharp(pixels, { raw: { width, height, channels: 3 } })
      .extend({ top: 5, bottom: 5, left: 5, right: 5, background: '#ffffff' }).png().toBuffer();
    fs.writeFileSync(path.join(root, 'padded.png'), input);
    const region = { type: 'extract', left: 5, top: 5, width, height };
    const jobs = [
      { output_path: 'trim.png', operations: [{ type: 'trim', background: '#ffffff' }] },
      { output_path: 'flip.png', operations: [{ type: 'flip' }] },
      { output_path: 'turn.png', operations: [{ type: 'rotate', angle: 90 }] },
      { output_path: 'both.png', operations: [region, { type: 'flip' }] },
      { output_path: 'copy.PNG', operations: [] },
    ].map(job => ({ input_path: 'padded.png', ...job }));
    const run = (request: object) => {
      writeJson('geometry.json', request);
      return imageAsset({ args: ['--project', root, '--request', 'geometry.json'] });
    };
    if (mode === 'batch') {
      expect(await run({ op: mode, items: jobs })).toMatchObject({ completed: jobs.length, failed: 0 });
      expect(await run({ op: mode, items: jobs })).toMatchObject({ reused: jobs.length, failed: 0 });
      expect(await run({ op: mode, items: [{ ...jobs[0], quality: 92 }] })).toMatchObject({
        reused: 0, items: [{ error_code: 'E_IMAGE_ASSET_EXISTS' }],
      });
    } else {
      for (const job of jobs) expect(await run({ op: mode, ...job })).toMatchObject({ ok: true });
    }
    const read = (name: string) => sharp(path.join(root, name));
    // Reverse only the requested geometry. A palette conversion cannot be undone this way.
    const original = await sharp(input).raw().toBuffer();
    expect((await read('trim.png').raw().toBuffer()).equals(pixels)).toBe(true);
    expect((await read('flip.png').flip().raw().toBuffer()).equals(original)).toBe(true);
    expect((await read('turn.png').rotate(270).raw().toBuffer()).equals(original)).toBe(true);
    expect((await read('both.png').flip().raw().toBuffer()).equals(pixels)).toBe(true);
    expect((await read('copy.PNG').raw().toBuffer()).equals(original)).toBe(true);
    expect(fs.readFileSync(path.join(root, 'padded.png')).equals(input)).toBe(true);
  });

  it.each(['process', 'batch'])('keeps all crop pixels in default PNG output via %s', async mode => {
    const width = 36, height = 30;
    const pixels = Buffer.alloc(width * height * 4);
    for (let index = 0; index < width * height; index += 1) {
      const offset = index * 4;
      pixels[offset] = index % 256;
      pixels[offset + 1] = Math.floor(index / 4) % 256;
      pixels[offset + 2] = (index * 17) % 256;
      pixels[offset + 3] = index % 9 === 0 ? 128 : 255;
    }
    const source = await sharp(pixels, { raw: { width, height, channels: 4 } }).png().toBuffer();
    fs.writeFileSync(path.join(root, 'source.png'), source);
    const region = { left: 3, top: 5, width: 29, height: 22 };
    const operations = [{ type: 'extract', ...region }];
    const job = { input_path: 'source.png', output_path: 'crop.png' };
    const request = mode === 'batch' ? { op: 'batch', items: [job], operations } : { op: 'process', ...job, operations };
    writeJson('asset-request.json', request);
    await expect(imageAsset({ args: ['--project', root, '--request', 'asset-request.json'] })).resolves.toMatchObject({ ok: true });

    const expected = Buffer.concat(Array.from({ length: region.height }, (_, row) => {
      const offset = ((region.top + row) * width + region.left) * 4;
      return pixels.subarray(offset, offset + region.width * 4);
    }));
    const crop = await sharp(path.join(root, job.output_path)).raw().toBuffer({ resolveWithObject: true });
    expect(crop.info).toMatchObject({ width: region.width, height: region.height, channels: 4 });
    expect(crop.data.equals(expected)).toBe(true);
    expect(fs.readFileSync(path.join(root, 'source.png'))).toEqual(source);

    const explicit = { ...job, output_path: 'palette.png' };
    writeJson('asset-request.json', mode === 'batch' ? { op: 'batch', items: [explicit], operations, quality: 92 }
      : { op: 'process', ...explicit, operations, quality: 92 });
    await expect(imageAsset({ args: ['--project', root, '--request', 'asset-request.json'] })).resolves.toMatchObject({ ok: true });
    await expect(sharp(path.join(root, explicit.output_path)).metadata()).resolves.toMatchObject({
      width: region.width, height: region.height, isPalette: true,
    });

    if (mode === 'batch') {
      const existing = fs.readFileSync(path.join(root, explicit.output_path));
      writeJson('asset-request.json', { ...request, items: [explicit] });
      await expect(imageAsset({ args: ['--project', root, '--request', 'asset-request.json'] })).resolves.toMatchObject({
        ok: false, reused: 0, items: [{ status: 'failed', error_code: 'E_IMAGE_ASSET_EXISTS' }],
      });
      expect(fs.readFileSync(path.join(root, explicit.output_path))).toEqual(existing);
      writeJson('asset-request.json', request);
      await expect(imageAsset({ args: ['--project', root, '--request', 'asset-request.json'] })).resolves.toMatchObject({
        ok: true, completed: 0, reused: 1,
      });
    }
  });

  it('recovers from an out-of-project request using a project-local capability file', async () => {
    const run = (request: string) => imageAsset({ args: ['--project', root, '--request', request] });
    await expect(run(path.resolve(root, '..', 'outside-request.json'))).rejects.toThrow(
      /E_IMAGE_ASSET_PATH: request must stay inside the project.*Create.*JSON.*--request.*relative to --project.*asset-capabilities\.json.*\{"op":"capabilities"\}/,
    );
    expect(fs.readdirSync(root)).toEqual([]);
    writeJson('asset-capabilities.json', { op: 'capabilities' });
    await expect(run('asset-capabilities.json')).resolves.toMatchObject({ ok: true, op: 'capabilities' });
  });

  it('diagnoses request-file failures without writing a partial output or changing the error codes', async () => {
    const run = (request: string) => imageAsset({ args: ['--project', root, '--request', request] });
    await expect(run(`${path.basename(root)}/request.json`)).rejects.toThrow(
      /E_IMAGE_ASSET_READ: Request file not found.*--request.*--project/,
    );
    fs.writeFileSync(path.join(root, 'request.json'), '{"input_path":"a.png"');
    await expect(run('request.json')).rejects.toThrow(/E_IMAGE_ASSET_READ: Request file contains invalid JSON/);
    writeJson('request.json', []);
    await expect(run('request.json')).rejects.toThrow(/E_IMAGE_ASSET_ARGUMENT: Request JSON must contain a single object/);
    writeJson('request.json', { op: 'process' });
    await expect(run('request.json')).rejects.toThrow(/E_IMAGE_ASSET_PATH: input_path is required/);
    expect(fs.readdirSync(root)).toEqual(['request.json']);
  });

  it('provides a reference manifest fragment usable without a separate visual-plan skill', async () => {
    const router = fs.readFileSync(path.resolve(process.cwd(), 'resources/builtin/marketplace/agents/814b61b027f0/skills/image-router/SKILL.md'), 'utf8');
    const examples = [...router.matchAll(/```json\s*\n([\s\S]*?)\n```/g)].map(match => JSON.parse(match[1]));
    const base = examples.find(example => example.schema_version === 1);
    const reference = examples.find(example => example.reference_intent && example.references);
    expect(reference).toBeDefined();
    const { visual_plan: _visualPlan, ...baseWithoutVisualPlan } = base;
    const manifest = { ...baseWithoutVisualPlan, ...reference, raster_source: 'out/edited.png' };
    const { validateImageStudioManifest } = await import('../../../src/main/features/image_studio');
    expect(validateImageStudioManifest(manifest).issues).toEqual([]);
    const malformed = { ...manifest, reference_intent: { ...reference.reference_intent, instructions: reference.reference_intent.instructions[0] } };
    expect(validateImageStudioManifest(malformed).issues.map(issue => issue.code)).toContain('E_MANIFEST_REFERENCE_INTENT_INSTRUCTIONS');
  });

  it('converts a supplied SVG with the documented request and retains canvas, alpha and original bytes', async () => {
    const skill = fs.readFileSync(path.resolve(process.cwd(), 'resources/builtin/marketplace/agents/814b61b027f0/skills/image-compose/SKILL.md'), 'utf8');
    expect(skill).toMatch(/SVG[\s\S]*PNG-only[\s\S]*save `asset-request\.json`/i);
    const vectorGuidance = skill.split('\n').find(line => line.startsWith('- For vector PDF from a standalone SVG'));
    expect(vectorGuidance).toMatch(/SVG[\s\S]*snapshot[\s\S]*review[\s\S]*requested PNG first[\s\S]*PDF from the same reviewed source/i);
    const examples = [...skill.matchAll(/```json\s*\n([\s\S]*?)\n```/g)].map(match => JSON.parse(match[1]));
    const request = examples.find(example => example.op === 'process' && example.input_path?.endsWith('.svg') && example.output_path?.endsWith('.png'));
    expect(request).toBeDefined();

    const source = '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="4"><rect x="2" width="2" height="4" fill="#db4c23"/><rect x="4" width="2" height="4" fill="#ff0000" opacity="0.5"/></svg>';
    const sourcePath = path.join(root, request.input_path);
    fs.mkdirSync(path.dirname(sourcePath), { recursive: true });
    fs.writeFileSync(sourcePath, source);
    writeJson('asset-request.json', request);

    const result = await imageAsset({ args: ['--project', root, '--request', 'asset-request.json'] });
    expect(result).toMatchObject({ ok: true, format: 'png', width: 8, height: 4, model_calls: 0 });
    const { data, info } = await sharp(path.join(root, request.output_path)).raw().toBuffer({ resolveWithObject: true });
    expect(info).toMatchObject({ width: 8, height: 4, channels: 4 });
    expect(data[3]).toBe(0);
    expect([...data.subarray(8, 12)]).toEqual([219, 76, 35, 255]);
    expect(Math.abs(data[19] - 128)).toBeLessThanOrEqual(1);
    expect(fs.readFileSync(sourcePath, 'utf8')).toBe(source);
  });

  it.each(['compose', 'edit'])('prepares the layered-source reference and native %s manifest without flattening', async route => {
    const skillsDir = path.resolve(process.cwd(), 'resources/builtin/marketplace/agents/814b61b027f0/skills');
    const compose = fs.readFileSync(path.join(skillsDir, 'image-compose/SKILL.md'), 'utf8');
    const router = fs.readFileSync(path.join(skillsDir, 'image-router/SKILL.md'), 'utf8');
    const composeHandoff = router.split('\n').find(line => line.startsWith('- Add `image-compose`'));
    expect(composeHandoff).toContain('layered source');
    expect(composeHandoff).toContain('PSD delivery');
    expect(compose).toContain('](references/layered-documents.md)');
    expect(compose).toContain('a flattened image stays a single layer');
    expect(compose).toMatch(/After PNG export succeeds[^\n]*requested PSD[^\n]*same verified layered source/);
    const reference = fs.readFileSync(path.join(skillsDir, 'image-compose/references/layered-documents.md'), 'utf8');
    const examples = [...reference.matchAll(/```json\s*\n([\s\S]*?)\n```/g)].map(match => JSON.parse(match[1]));
    const document = examples.find(value => value.layers);
    const requests = examples.filter(value => value.op);
    expect(requests.map(value => value.op)).toEqual(['capabilities', 'render', 'export_psd']);
    fs.mkdirSync(path.join(root, 'assets'));
    const sources = new Map<string, Buffer>([
      ['assets/base.png', await sharp({ create: { width: 320, height: 240, channels: 4, background: '#f2ede4' } }).png().toBuffer()],
      ['assets/badge.png', await sharp({ create: { width: 64, height: 32, channels: 4, background: '#326496' } }).png().toBuffer()],
      ['assets/badge-mask.png', await sharp(Buffer.alloc(64 * 32, 128), { raw: { width: 64, height: 32, channels: 1 } }).png().toBuffer()],
    ]);
    for (const [file, bytes] of sources) fs.writeFileSync(path.join(root, file), bytes);
    writeJson('design.json', document);
    const native = await import('../../../src/main/features/image_studio');
    const original = structuredClone(document);
    original.layers[1].children[1].text = 'Draft notes';
    writeJson('original-design.json', original);
    if (route === 'edit') {
      writeJson('original-request.json', { op: 'render', document_path: 'original-design.json', output_path: 'out/original.png' });
      await layeredDocument({ args: ['--project', root, '--request', 'original-request.json'] });
    }
    for (const request of requests) {
      if (request.op === 'export_psd') {
        const manifest = JSON.parse(router.match(/```json\s*([\s\S]*?)\s*```/)![1]);
        manifest.canvas = document.canvas; manifest.route = route;
        manifest.raster_source = 'out/preview.png';
        manifest.brief.required_copy = ['Field notes'];
        if (route === 'edit') Object.assign(manifest, examples.find(value => value.reference_intent));
        expect(native.validateImageStudioManifest(manifest).issues).toEqual([]);
        writeJson('image-manifest.json', manifest);
        expect(fs.existsSync(path.resolve(root, manifest.raster_source))).toBe(true);
        for (const ref of manifest.references || []) expect(fs.existsSync(path.resolve(root, ref.path))).toBe(true);
      }
      writeJson('layered-request.json', request);
      const result = await layeredDocument({ args: ['--project', root, '--request', 'layered-request.json'] });
      expect(result).toMatchObject({ ok: true, model_calls: 0 });
      if (request.op === 'export_psd') expect(result).toMatchObject({
        delivery_state: 'candidate', structure_verified: true, external_editor_verified: false,
        final_export: { tool: 'image_studio', op: 'project.export', format: 'psd', input_path: fs.realpathSync(path.join(root, 'out/candidate.psd')) },
      });
    }
    const exported = inspectPsdBytes(fs.readFileSync(path.join(root, 'out/candidate.psd')));
    expect(exported.layers.find(layer => layer.name === 'Headline')?.text).toBe('Field notes');
    expect(exported.layers.find(layer => layer.name === 'Badge')?.channels.get(-2)).toEqual(Buffer.alloc(64 * 32, 128));
    expect(exported.rgba).toEqual(await sharp(path.join(root, 'out/preview.png')).ensureAlpha().raw().toBuffer());
    for (const [file, bytes] of sources) expect(fs.readFileSync(path.join(root, file))).toEqual(bytes);
    expect(JSON.parse(fs.readFileSync(path.join(root, 'design.json'), 'utf8'))).toEqual(document);
  });

  it('executes the discoverable photo-processing examples with exact pixels, preserved sources and verified resume', async () => {
    const skillDir = path.resolve(process.cwd(), 'resources/builtin/marketplace/agents/814b61b027f0/skills/image-compose');
    const skill = fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8');
    const reference = 'references/photo-processing.md';
    expect(skill).toContain(`](${reference})`);
    const docs = fs.readFileSync(path.join(skillDir, reference), 'utf8');
    const requests = [...docs.matchAll(/```json\s*\n([\s\S]*?)\n```/g)].map(match => JSON.parse(match[1]));
    const capabilityRequest = requests.find(request => request.op === 'capabilities');
    const probeFile = /\bimage-compose image_asset -- --project \. --request ([\w-]+\.json)\s*\n```/.exec(docs)?.[1];
    expect(capabilityRequest).toEqual({ op: 'capabilities' });
    expect(probeFile).toBeDefined();
    expect(docs).toContain(`\`${probeFile}\``);
    writeJson(probeFile!, capabilityRequest);
    expect(await imageAsset({ args: ['--project', root, '--request', probeFile!] })).toMatchObject({
      ok: true, op: 'capabilities', sharp: { available: true },
      sample: { available: true, writes_files: false },
      locate_text: { available: true, ocr: false },
      photo_processing: {
        raw: { available: expect.any(Boolean) },
        composite_layers: { op: 'process', item_fields: ['path', 'left', 'top', 'blend'] },
      },
    });
    expect(fs.readdirSync(root)).toEqual([probeFile]);
    await expect(imageAsset({ args: ['--project', root, '--request', `../${probeFile}`] }))
      .rejects.toThrow('E_IMAGE_ASSET_PATH: request must stay inside the project');
    const batch = requests.find(request => request.op === 'batch');
    const mask = requests.find(request => request.op === 'masked_composite');
    expect(batch).toBeDefined();
    expect(mask).toBeDefined();
    // The documented sampling request runs as written and leaves no file.
    const sampleRequest = requests.find(request => request.op === 'sample');
    fs.mkdirSync(path.join(root, path.dirname(sampleRequest.input_path)), { recursive: true });
    await sharp({ create: { width: 400, height: 300, channels: 3, background: '#2468ae' } }).png().toFile(path.join(root, sampleRequest.input_path));
    writeJson('documented-sample.json', sampleRequest);
    const sampleBefore = fs.readdirSync(root).sort();
    expect(await imageAsset({ args: ['--project', root, '--request', 'documented-sample.json'] })).toMatchObject({
      ok: true, op: 'sample', points: [{ hex: '#2468ae' }], regions: [{ id: 'background', median_rgb: [36, 104, 174] }],
    });
    expect(fs.readdirSync(root).sort()).toEqual(sampleBefore);
    // The documented text-location requests run as written, in order: the
    // overlay first, then the mask of a line chosen from it.
    const [locateRequest, maskRequest] = requests.filter(request => request.op === 'locate_text');
    expect(locateRequest.input_path).toBe(sampleRequest.input_path);
    expect(maskRequest).toMatchObject({ input_path: locateRequest.input_path, select: [expect.any(Number)], mask_path: expect.any(String) });
    await sharp(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300"><rect width="400" height="300" fill="#f5f5f2"/>'
      + '<text x="30" y="80" font-family="sans-serif" font-size="40" fill="#1b2438">TITLE</text><text x="200" y="250" font-family="sans-serif" font-size="40" fill="#1b2438">$99</text></svg>'))
      .png().toFile(path.join(root, locateRequest.input_path.replace(/\.png$/, '.text.png')));
    fs.renameSync(path.join(root, locateRequest.input_path.replace(/\.png$/, '.text.png')), path.join(root, locateRequest.input_path));
    writeJson('documented-locate.json', locateRequest);
    const located = await imageAsset({ args: ['--project', root, '--request', 'documented-locate.json'] }) as Record<string, any>;
    expect(located).toMatchObject({ ok: true, op: 'locate_text', line_count: 2, overlay_path: path.join(fs.realpathSync(root), locateRequest.overlay_path) });
    writeJson('documented-mask.json', maskRequest);
    expect(await imageAsset({ args: ['--project', root, '--request', 'documented-mask.json'] }))
      .toMatchObject({ ok: true, selected: maskRequest.select, mask_path: path.join(fs.realpathSync(root), maskRequest.mask_path) });
    fs.rmSync(path.join(root, sampleRequest.input_path.split('/')[0]), { recursive: true });
    fs.rmSync(path.join(root, locateRequest.overlay_path.split('/')[0]), { recursive: true });
    for (const file of ['documented-sample.json', 'documented-locate.json', 'documented-mask.json']) fs.rmSync(path.join(root, file));
    fs.mkdirSync(path.join(root, 'photos'));
    fs.mkdirSync(path.join(root, 'artwork'));
    const photo = await sharp(Buffer.from([20, 40, 60, 255]), { raw: { width: 1, height: 1, channels: 4 } }).png().toBuffer();
    const originals = new Map<string, Buffer>();
    for (const name of ['a', 'b', 'c']) originals.set(`photos/${name}.png`, photo);
    const source = Buffer.from([20, 40, 60, 128, 10, 20, 30, 255]);
    for (const [name, pixels] of Object.entries({
      source,
      background: Buffer.from([100, 110, 120, 255, 130, 140, 150, 200]),
      mask: Buffer.from([0, 0, 0, 255, 255, 255, 255, 255]),
    })) originals.set(`artwork/${name}.png`, await sharp(pixels, { raw: { width: 2, height: 1, channels: 4 } }).png().toBuffer());
    for (const [file, bytes] of originals) fs.writeFileSync(path.join(root, file), bytes);
    writeJson('batch.json', batch);
    const run = (request: string) => imageAsset({ args: ['--project', root, '--request', request] });
    expect(await run('batch.json')).toMatchObject({ ok: true, completed: 3, reused: 0, failed: 0, model_calls: 0 });
    for (const [name, expected] of [['a', [27, 51, 75, 255]], ['b', [27, 51, 75, 255]], ['c', [20, 40, 30, 255]]] as const) {
      expect([...(await sharp(path.join(root, `out/${name}.png`)).ensureAlpha().raw().toBuffer())]).toEqual(expected);
    }
    expect(await run('batch.json')).toMatchObject({ completed: 0, reused: 3, failed: 0 });
    writeJson('mask.json', mask);
    expect(await run('mask.json')).toMatchObject({ ok: true, protected_pixels_verified: true, model_calls: 0 });
    expect([...(await sharp(path.join(root, 'out/masked.png')).ensureAlpha().raw().toBuffer())])
      .toEqual([20, 40, 60, 128, 130, 140, 150, 200]);
    for (const [file, bytes] of originals) expect(fs.readFileSync(path.join(root, file))).toEqual(bytes);
  });

  it.each(['diagram', 'bar', 'line', 'donut'] as const)('renders a deterministic zero-call %s SVG', async (kind) => {
    const common = {
      schema_version: 1,
      kind,
      canvas: { width: 800, height: 500 },
      title: 'Structured visual',
      theme: { accents: ['#5b4bdb', '#159f79', '#e6a23c'] },
    };
    const spec = kind === 'diagram'
      ? {
          ...common,
          diagram: {
            direction: 'LR',
            nodes: [{ id: 'brief', label: 'Lock brief' }, { id: 'review', label: 'Review evidence' }],
            edges: [{ from: 'brief', to: 'review', label: 'pixels' }],
          },
        }
      : {
          ...common,
          chart: {
            labels: ['Compose', 'Hybrid', 'Generate'],
            series: [{ name: 'Calls', values: kind === 'donut' ? [5, 3, 2] : [0, 1, 2] }],
          },
        };
    writeJson('visual.json', spec);
    const result = await structuredVisual({ args: ['--project', root, '--input', 'visual.json', '--output', `${kind}.svg`] });
    const svg = fs.readFileSync(path.join(root, `${kind}.svg`), 'utf8');

    expect(result).toMatchObject({ ok: true, kind, width: 800, height: 500, model_calls: 0 });
    expect(svg).toContain('<svg');
    expect(svg).toContain('Structured visual');
    expect(svg).not.toMatch(/<script|(?:href|src)=["']https?:\/\//i);
  });

  it('processes a raster through the skill-owned Sharp pipeline', async () => {
    fs.writeFileSync(path.join(root, 'source.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20"><rect width="40" height="20" fill="#6558d3"/></svg>');
    writeJson('asset.json', {
      op: 'process',
      input_path: 'source.svg',
      output_path: 'processed.webp',
      operations: [{ type: 'resize', width: 160, height: 80, fit: 'fill' }, { type: 'sharpen' }],
      quality: 90,
    });
    const result = await imageAsset({ args: ['--project', root, '--request', 'asset.json'] });

    expect(result).toMatchObject({ ok: true, op: 'process', engine: 'image-compose-skill-sharp', width: 160, height: 80, model_calls: 0 });
    expect(fs.statSync(path.join(root, 'processed.webp')).size).toBeGreaterThan(0);
  });

  it('executes the documented crop, edge-trim and resize requests without changing their source', async () => {
    const docs = fs.readFileSync(path.resolve('resources/builtin/marketplace/agents/814b61b027f0/skills/image-compose/references/photo-processing.md'), 'utf8');
    const section = /^## Crop, edge trim and resize\n([\s\S]*?)(?=^## )/m.exec(docs)?.[1] ?? '';
    const requests = [...section.matchAll(/```json\s*\n([\s\S]*?)\n```/g)].map(match => JSON.parse(match[1]));
    expect(requests.map(request => request.operations[0].type).sort()).toEqual(['extract', 'resize', 'trim']);
    fs.mkdirSync(path.join(root, 'photos'));
    const source = await sharp({ create: { width: 640, height: 480, channels: 4, background: '#ffffff' } })
      .composite([{ input: await sharp({ create: { width: 320, height: 240, channels: 4, background: '#1a6699' } }).png().toBuffer(), left: 160, top: 120 }])
      .png().toBuffer();
    fs.writeFileSync(path.join(root, 'photos/source.png'), source);
    for (const request of requests) {
      writeJson('asset.json', request);
      expect(await imageAsset({ args: ['--project', root, '--request', 'asset.json'] }))
        .toMatchObject({ ok: true, width: 320, height: 240, model_calls: 0 });
      const decoded = await sharp(path.join(root, request.output_path)).ensureAlpha().raw().toBuffer();
      const center = (120 * 320 + 160) * 4;
      expect([...decoded.subarray(center, center + 4)]).toEqual([26, 102, 153, 255]);
      if (request.operations[0].type === 'resize') {
        expect([...decoded.subarray(0, 4)]).toEqual([255, 255, 255, 255]);
      } else {
        expect(decoded).toEqual(Buffer.alloc(320 * 240 * 4).fill(Buffer.from([26, 102, 153, 255])));
      }
      expect(fs.readFileSync(path.join(root, 'photos/source.png'))).toEqual(source);
    }
    const crop = requests.find(request => request.operations[0].type === 'extract');
    writeJson('invalid-crop.json', { ...crop, output_path: 'out/invalid.png',
      operations: [{ type: 'extract', left: 639, top: 0, width: 2, height: 1 }] });
    await expect(imageAsset({ args: ['--project', root, '--request', 'invalid-crop.json'] })).rejects.toThrow();
    expect(fs.existsSync(path.join(root, 'out/invalid.png'))).toBe(false);
    expect(fs.readFileSync(path.join(root, 'photos/source.png'))).toEqual(source);
  });

  it('overlays a PNG at the requested position without quantizing the base unless quality is explicitly set', async () => {
    const width = 24;
    const height = 16;
    const basePixels = Buffer.alloc(width * height * 4);
    for (let pixel = 0; pixel < width * height; pixel += 1) {
      basePixels.set([pixel % 256, Math.floor(pixel / 256), (pixel * 13) % 256, 255], pixel * 4);
    }
    const marker = [247, 200, 37, 255];
    const base = await sharp(basePixels, { raw: { width, height, channels: 4 } }).png().toBuffer();
    const overlay = await sharp(Buffer.from([...marker, 0, 0, 0, 0]), {
      raw: { width: 2, height: 1, channels: 4 },
    }).png().toBuffer();
    fs.writeFileSync(path.join(root, 'base.png'), base);
    fs.writeFileSync(path.join(root, 'overlay.png'), overlay);

    const docs = fs.readFileSync(path.resolve('resources/builtin/marketplace/agents/814b61b027f0/skills/image-compose/references/photo-processing.md'), 'utf8');
    const composite = [...docs.matchAll(/```json\s*\n([\s\S]*?)\n```/g)]
      .map(match => JSON.parse(match[1])).find(request => request.op === 'process' && request.composite_layers);
    expect(composite).toBeDefined();
    const request = { op: 'process', input_path: 'base.png', output_path: 'composed.png' };
    const run = (options: typeof request) => {
      writeJson('asset.json', options);
      return imageAsset({ args: ['--project', root, '--request', 'asset.json'] });
    };
    const wrongShape = { ...request, output_path: 'invalid.png', operations: [{ type: 'composite' }] };
    await expect(run(wrongShape)).rejects.toMatchObject({ code: 'E_IMAGE_ASSET_ARGUMENT' });
    expect(fs.existsSync(path.join(root, 'invalid.png'))).toBe(false);
    await expect(run(composite)).resolves.toMatchObject({ ok: true, format: 'png', width, height, model_calls: 0 });
    const expected = Buffer.from(basePixels);
    expected.set(marker, (5 * width + 7) * 4);
    const decoded = await sharp(path.join(root, 'composed.png')).ensureAlpha().raw().toBuffer();
    expect(decoded.equals(expected), 'only the opaque overlay pixel should change').toBe(true);

    const compact = { ...composite, output_path: 'compact.png', quality: 25 };
    await expect(run(compact)).resolves.toMatchObject({ ok: true, format: 'png', width, height });
    expect((await sharp(path.join(root, 'compact.png')).metadata()).isPalette).toBe(true);

    await expect(run({ ...request, output_path: 'single.png' })).resolves.toMatchObject({ ok: true, format: 'png', width, height });
    const single = await sharp(path.join(root, 'single.png')).ensureAlpha().raw().toBuffer();
    expect(single.equals(basePixels), 'omitting the overlay must preserve all original pixels').toBe(true);
    expect(fs.readFileSync(path.join(root, 'base.png'))).toEqual(base);
    expect(fs.readFileSync(path.join(root, 'overlay.png'))).toEqual(overlay);
  });

  it('recovers a rejected resize request into the delivery size without changing source or provider pixels', async () => {
    const source = await sharp({ create: { width: 900, height: 900, channels: 4, background: '#112233' } }).png().toBuffer();
    const provider = await sharp({ create: { width: 2048, height: 2048, channels: 4, background: '#bb6622' } }).png().toBuffer();
    fs.writeFileSync(path.join(root, 'original.png'), source);
    fs.writeFileSync(path.join(root, 'provider.png'), provider);
    const request = {
      op: 'process', input_path: 'provider.png', output_path: 'delivery.png',
      operations: [{ type: 'resize', width: 900, height: 900, fit: 'invalid-fit' }],
    };
    writeJson('resize.json', request);
    await expect(imageAsset({ args: ['--project', root, '--request', 'resize.json'] }))
      .rejects.toThrow('fit is invalid');
    expect(fs.existsSync(path.join(root, 'delivery.png'))).toBe(false);

    // A corrected request may use the same helper; the earlier failure does
    // not impose a retry cutoff or require touching the original/reference.
    request.operations[0].fit = 'contain';
    writeJson('resize.json', request);
    const result = await imageAsset({ args: ['--project', root, '--request', 'resize.json'] });
    expect(result).toMatchObject({ ok: true, width: 900, height: 900, model_calls: 0 });
    const decoded = await sharp(path.join(root, 'delivery.png')).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    expect(decoded.info).toMatchObject({ width: 900, height: 900, channels: 4 });
    expect([...decoded.data.subarray(0, 4)]).toEqual([187, 102, 34, 255]);
    expect(fs.readFileSync(path.join(root, 'original.png'))).toEqual(source);
    expect(fs.readFileSync(path.join(root, 'provider.png'))).toEqual(provider);
    expect(fs.readdirSync(root).sort()).toEqual(['delivery.png', 'delivery.png.image-normalization.json', 'original.png', 'provider.png', 'resize.json']);
  });

  it('keeps script requests project-local', async () => {
    fs.writeFileSync(path.join(root, 'source.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20"/>');
    writeJson('outside.json', { op: 'process', input_path: 'source.svg', output_path: '../outside.png' });
    await expect(imageAsset({ args: ['--project', root, '--request', 'outside.json'] })).rejects.toThrow('must stay inside the project');
  });

  it.each(['remove_background', 'upscale'])('rejects saved %s requests without replacing files', async (op) => {
    const source = await sharp({ create: { width: 8, height: 8, channels: 4, background: '#112233' } }).png().toBuffer();
    fs.writeFileSync(path.join(root, 'source.png'), source);
    writeJson('removed.json', { op, input_path: 'source.png', output_path: 'source.png', overwrite: true });

    await expect(imageAsset({ args: ['--project', root, '--request', 'removed.json'] })).rejects.toMatchObject({ code: 'E_IMAGE_ASSET_ARGUMENT' });
    expect(fs.readFileSync(path.join(root, 'source.png'))).toEqual(source);
    expect(fs.readdirSync(root).sort()).toEqual(['removed.json', 'source.png']);
  });

  it('reports available local processing without advertising optional host programs', async () => {
    writeJson('capabilities.json', { op: 'capabilities' });
    const capabilities = await imageAsset({ args: ['--project', root, '--request', 'capabilities.json'] });
    expect(capabilities).toMatchObject({ ok: true, sharp: { available: true }, masked_composite: { available: true } });
    expect(capabilities).not.toHaveProperty('background_removal');
    expect(capabilities).not.toHaveProperty('upscale');
  });

  it('samples exact pixels, rectangles and whole-image balance without writing a file', async () => {
    // Left half #f2efe6 background with one dark glyph pixel; right half #18233b.
    const pixels = Buffer.alloc(20 * 10 * 4);
    for (let y = 0; y < 10; y += 1) for (let x = 0; x < 20; x += 1) {
      const color = x < 10 ? (x === 4 && y === 4 ? [24, 35, 59, 255] : [242, 239, 230, 255]) : [24, 35, 59, 128];
      pixels.set(color, (y * 20 + x) * 4);
    }
    fs.writeFileSync(path.join(root, 'source.png'), await sharp(pixels, { raw: { width: 20, height: 10, channels: 4 } }).png().toBuffer());
    writeJson('sample.json', { op: 'sample', input_path: 'source.png', points: [[0, 0], { x: 4, y: 4 }, [19, 9]],
      regions: [{ id: 'background', left: 0, top: 0, width: 10, height: 10 }, { left: 10, top: 0, width: 10, height: 10 }] });
    const before = fs.readdirSync(root).sort();
    const sample = await imageAsset({ args: ['--project', root, '--request', 'sample.json'] }) as Record<string, any>;
    expect(fs.readdirSync(root).sort()).toEqual(before);
    expect(sample).toMatchObject({ ok: true, op: 'sample', model_calls: 0, width: 20, height: 10 });
    expect(sample.points).toEqual([
      { x: 0, y: 0, rgba: [242, 239, 230, 255], hex: '#f2efe6' },
      { x: 4, y: 4, rgba: [24, 35, 59, 255], hex: '#18233b' },
      { x: 19, y: 9, rgba: [24, 35, 59, 128], hex: '#18233b' },
    ]);
    // The median ignores the glyph pixel that pulls the mean down.
    expect(sample.regions[0]).toMatchObject({ id: 'background', pixels: 100, median_rgb: [242, 239, 230], mean_hex: '#f0ede4', mean_alpha: 255 });
    expect(sample.regions[0].mean_rgb).toEqual([239.82, 236.96, 228.29]);
    expect(sample.regions[1]).toMatchObject({ median_rgb: [24, 35, 59], stdev_rgb: [0, 0, 0], mean_alpha: 128 });
    expect(sample.image).toMatchObject({ pixels: 200, mean_rgb: [131.91, 135.98, 143.65] });
    expect(sample.image.luma).toBeCloseTo(0.2126 * 131.91 + 0.7152 * 135.98 + 0.0722 * 143.65, 1);
    // Whole-image balance alone needs no points or regions.
    writeJson('whole.json', { op: 'sample', input_path: 'source.png' });
    expect(await imageAsset({ args: ['--project', root, '--request', 'whole.json'] })).toMatchObject({ points: [], regions: [], image: { pixels: 200 } });
    for (const [request, code] of [
      [{ points: [[20, 0]] }, 'E_IMAGE_ASSET_ARGUMENT'],
      [{ points: [[0]] }, 'E_IMAGE_ASSET_ARGUMENT'],
      [{ regions: [{ left: 5, top: 0, width: 16, height: 1 }] }, 'E_IMAGE_ASSET_ARGUMENT'],
      [{ points: Array.from({ length: 65 }, () => [0, 0]) }, 'E_IMAGE_ASSET_ARGUMENT'],
      [{ input_path: '../outside.png' }, 'E_IMAGE_ASSET_PATH'],
      [{ input_path: 'missing.png' }, 'E_IMAGE_ASSET_MISSING'],
    ] as const) {
      writeJson('bad.json', { op: 'sample', input_path: 'source.png', ...request });
      await expect(imageAsset({ args: ['--project', root, '--request', 'bad.json'] }), JSON.stringify(request)).rejects.toMatchObject({ code });
    }
    writeJson('capabilities.json', { op: 'capabilities' });
    expect(await imageAsset({ args: ['--project', root, '--request', 'capabilities.json'] }))
      .toMatchObject({ sample: { available: true, max_points: 64, max_regions: 16, writes_files: false } });
  });

  describe('locate_text', () => {
    // Independent oracle: the same text rendered alone on a blank canvas; its
    // non-background pixels give the true ink box whatever font the OS uses.
    const textSvg = (width: number, height: number, items: string) =>
      Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${items}</svg>`);
    async function inkBox(width: number, height: number, text: string, background = '#ffffff') {
      const { data } = await sharp(textSvg(width, height, `<rect width="${width}" height="${height}" fill="${background}"/>${text}`))
        .removeAlpha().raw().toBuffer({ resolveWithObject: true });
      const [br, bg, bb] = [1, 3, 5].map(index => parseInt(background.slice(index, index + 2), 16));
      let left = width, top = height, right = -1, bottom = -1;
      for (let y = 0; y < height; y += 1) for (let x = 0; x < width; x += 1) {
        const offset = (y * width + x) * 3;
        if (Math.abs(data[offset] - br) + Math.abs(data[offset + 1] - bg) + Math.abs(data[offset + 2] - bb) > 60) {
          left = Math.min(left, x); top = Math.min(top, y); right = Math.max(right, x); bottom = Math.max(bottom, y);
        }
      }
      return { left, top, width: right - left + 1, height: bottom - top + 1 };
    }
    const near = (box: Record<string, number>, expected: Record<string, number>, tolerance = 3) => {
      for (const key of ['left', 'top', 'width', 'height']) expect(Math.abs(box[key] - expected[key]), `${key} ${JSON.stringify(box)} vs ${JSON.stringify(expected)}`).toBeLessThanOrEqual(tolerance);
    };
    const run = async (request: Record<string, unknown>) => {
      writeJson('locate.json', { op: 'locate_text', ...request });
      return await imageAsset({ args: ['--project', root, '--request', 'locate.json'] }) as Record<string, any>;
    };
    const PRICE = '<text x="800" y="1010" font-family="sans-serif" font-size="64" fill="#1b2438">¥99</text>';
    const TITLE = '<text x="60" y="100" font-family="sans-serif" font-size="64" fill="#1b2438">LUMA 500</text>';
    const LABEL = '<text x="510" y="512" font-family="sans-serif" font-size="22" fill="#1b2438">LUMA</text>';
    async function productImage() {
      const svg = textSvg(1080, 1080, `<rect width="1080" height="1080" fill="#f5f5f2"/>${TITLE}${PRICE}`
        + '<circle cx="880" cy="320" r="120" fill="#e8604c"/><rect x="465" y="304" width="150" height="423" rx="48" fill="#2669b0"/><rect x="480" y="469" width="120" height="131" rx="4" fill="#ffffff"/>' + LABEL);
      fs.writeFileSync(path.join(root, 'product.png'), await sharp(svg).png().toBuffer());
    }

    it('finds each text line with its box, colours and size, and leaves shapes out', async () => {
      await productImage();
      const before = fs.readdirSync(root).sort();
      const result = await run({ input_path: 'product.png', overlay_path: 'work/text.png' });
      expect(result).toMatchObject({ ok: true, op: 'locate_text', model_calls: 0, width: 1080, height: 1080, truncated: false });
      expect(fs.readdirSync(root).sort()).toEqual([...before, 'locate.json', 'work'].sort());
      const overlay = await sharp(path.join(root, 'work/text.png')).metadata();
      expect([overlay.width, overlay.height, overlay.format]).toEqual([1080, 1080, 'png']);
      // Reading order: title, label on the bottle, price. The bottle and the
      // circle are shapes, not lines.
      expect(result.lines.map((line: any) => line.id)).toEqual([1, 2, 3]);
      const [title, label, price] = result.lines;
      near(title.box, await inkBox(1080, 1080, TITLE, '#f5f5f2'));
      near(label.box, await inkBox(1080, 1080, LABEL));
      near(price.box, await inkBox(1080, 1080, PRICE, '#f5f5f2'));
      expect(price).toMatchObject({ polarity: 'dark_text', background: { uniform: true } });
      expect(price.ink.hex).toBe('#1b2438');
      expect(price.background.hex).toBe('#f5f5f2');
      expect(label.background.hex).toBe('#ffffff');
      expect(price.glyph_height).toBeGreaterThan(30);
      expect(price.glyph_height).toBeLessThanOrEqual(price.box.height);
      expect(price.baseline_y).toBeGreaterThan(price.box.top);
      expect(price.baseline_y).toBeLessThanOrEqual(price.box.top + price.box.height);
    });

    it('keeps stacked lines apart, reads both polarities and ignores a shadow on a textured background', async () => {
      const lines = '<text x="80" y="260" font-family="sans-serif" font-size="110" font-weight="700" fill="#18233b">WORK AS ONE</text>'
        + '<text x="80" y="380" font-family="sans-serif" font-size="110" font-weight="700" fill="#18233b">SHIP AS ONE</text>';
      const band = '<text x="90" y="590" font-family="sans-serif" font-size="42" fill="#f2efe6">ONE SHARED RHYTHM</text>';
      fs.writeFileSync(path.join(root, 'poster.png'), await sharp(textSvg(1200, 760, '<rect width="1200" height="760" fill="#f2efe6"/>'
        + `${lines}<rect x="40" y="480" width="1120" height="220" fill="#18233b"/>${band}`)).png().toBuffer());
      const poster = await run({ input_path: 'poster.png' });
      expect(poster.lines.map((line: any) => line.polarity)).toEqual(['dark_text', 'dark_text', 'light_text']);
      near(poster.lines[0].box, await inkBox(1200, 760, lines.split('</text>')[0] + '</text>', '#f2efe6'));
      near(poster.lines[2].box, await inkBox(1200, 760, band, '#18233b'));
      expect(poster.lines[2].ink.hex).toBe('#f2efe6');

      // Noise plus a soft wave behind light text with a dark drop shadow.
      const width = 900, height = 400, raw = Buffer.alloc(width * height * 3);
      let seed = 7;
      for (let index = 0; index < width * height; index += 1) {
        seed = (seed * 1103515245 + 12345) & 0x7fffffff;
        const x = index % width, y = Math.floor(index / width);
        raw.fill(Math.max(0, Math.min(255, Math.round(120 + 60 * Math.sin(x / 90) * Math.cos(y / 70) + (seed / 0x7fffffff - 0.5) * 40))), index * 3, index * 3 + 3);
      }
      const title = '<text x="50" y="150" font-family="serif" font-size="90" fill="#fffaf0">Autumn Market</text>';
      fs.writeFileSync(path.join(root, 'photo.png'), await sharp(raw, { raw: { width, height, channels: 3 } })
        .composite([{ input: textSvg(width, height, `<text x="54" y="154" font-family="serif" font-size="90" fill="#000000" opacity=".45">Autumn Market</text>${title}`) }]).png().toBuffer());
      const photo = await run({ input_path: 'photo.png' });
      expect(photo.lines).toHaveLength(1);
      expect(photo.lines[0]).toMatchObject({ polarity: 'light_text', background: { uniform: false } });
      near(photo.lines[0].box, await inkBox(width, height, title, '#000000'), 6);
    });

    it.each([
      { ink: 245, shadow: 65, background: 117, polarity: 'light_text' },
      { ink: 10, shadow: 190, background: 138, polarity: 'dark_text' },
    ])('measures the foreground ink of $polarity when the shadow samples adjacent strokes', async ({ ink, shadow, background, polarity }) => {
      // Draw the H glyphs directly so their strokes and offsets are independent of installed fonts.
      const width = 240, height = 140, pixels = Buffer.alloc(width * height, background);
      function draw(left: number, top: number, value: number) {
        for (let i = 0; i < 6; i++) {
          for (let y = 0; y < 25; y++) {
            const start = (top + y) * width + left + i * 29;
            pixels.fill(value, start, start + 4);
            pixels.fill(value, start + 11, start + 15);
            if (y >= 11 && y <= 13) pixels.fill(value, start + 4, start + 11);
          }
        }
      }
      draw(23, 47, shadow);
      draw(20, 45, ink);
      await sharp(pixels, { raw: { width, height, channels: 1 } }).png().toFile(path.join(root, 'shadow.png'));
      const result = await run({ input_path: 'shadow.png' });
      expect(result.lines).toHaveLength(1);
      expect(result.lines[0]).toMatchObject({
        polarity, ink: { rgb: [ink, ink, ink] },
        box: { left: 20, top: 45, width: 160, height: 25 },
      });
    });

    it('searches a region in image coordinates and selects lines into a mask that masked_composite accepts', async () => {
      await productImage();
      const region = { left: 700, top: 900, width: 380, height: 180 };
      const found = await run({ input_path: 'product.png', region });
      expect(found.lines).toHaveLength(1);
      const price = found.lines[0];
      near(price.box, await inkBox(1080, 1080, PRICE, '#f5f5f2'));
      const masked = await run({ input_path: 'product.png', region, select: [1], padding: 5, mask_path: 'work/price-mask.png' });
      expect(masked).toMatchObject({ ok: true, selected: [1], mask_path: path.join(fs.realpathSync(root), 'work/price-mask.png') });
      const { data, info } = await sharp(path.join(root, 'work/price-mask.png')).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
      expect([info.width, info.height]).toEqual([1080, 1080]);
      const inside = (x: number, y: number) => x >= price.box.left - 5 && x < price.box.left + price.box.width + 5
        && y >= price.box.top - 5 && y < price.box.top + price.box.height + 5;
      let mismatches = 0;
      for (let y = 0; y < 1080; y += 1) for (let x = 0; x < 1080; x += 1) {
        const offset = (y * 1080 + x) * 4;
        const expected = inside(x, y) ? 255 : 0;
        if (data[offset] !== expected || data[offset + 1] !== expected || data[offset + 2] !== expected || data[offset + 3] !== 255) mismatches += 1;
      }
      expect(mismatches).toBe(0);
      fs.writeFileSync(path.join(root, 'replacement.png'), await sharp({ create: { width: 1080, height: 1080, channels: 4, background: '#f5f5f2' } }).png().toBuffer());
      writeJson('composite.json', { op: 'masked_composite', input_path: 'product.png', background_path: 'replacement.png', mask_path: 'work/price-mask.png', output_path: 'work/out.png' });
      const composite = await imageAsset({ args: ['--project', root, '--request', 'composite.json'] }) as Record<string, any>;
      expect(composite).toMatchObject({ ok: true, protected_pixels_verified: true });
      // The price is gone; the title is untouched.
      const again = await run({ input_path: 'work/out.png' });
      expect(again.lines.map((line: any) => line.box.top < 900)).toEqual([true, true]);
    });

    it('scales a large image for analysis and still reports image coordinates', async () => {
      const text = '<text x="3600" y="2700" font-family="sans-serif" font-size="180" fill="#202020">SALE 50%</text>';
      fs.writeFileSync(path.join(root, 'large.png'), await sharp(textSvg(5000, 3000, `<rect width="5000" height="3000" fill="#fafafa"/>${text}`)).png().toBuffer());
      const result = await run({ input_path: 'large.png', overlay_path: 'large-text.png' });
      expect(result.analysis_scale).toBeLessThan(1);
      expect(result.lines).toHaveLength(1);
      near(result.lines[0].box, await inkBox(5000, 3000, text, '#fafafa'), Math.ceil(2 / result.analysis_scale) + 2);
      // The overlay is for viewing and is drawn at most at 4 MP.
      const overlay = await sharp(path.join(root, 'large-text.png')).metadata();
      expect(result.overlay_scale).toBeLessThan(1);
      expect(overlay.width! * overlay.height!).toBeLessThanOrEqual(4_000_000);
      expect(overlay.width).toBe(Math.round(5000 * result.overlay_scale));
      // A mask must fit masked_composite (16,777,216 pixels): refused before decoding.
      fs.writeFileSync(path.join(root, 'huge.png'), await sharp({ create: { width: 4200, height: 4100, channels: 3, background: '#ffffff' } }).png().toBuffer());
      await expect(run({ input_path: 'huge.png', select: [1], mask_path: 'huge-mask.png' })).rejects.toMatchObject({ code: 'E_IMAGE_ASSET_LIMIT' });
      expect(fs.existsSync(path.join(root, 'huge-mask.png'))).toBe(false);
    });

    it('reports stored-pixel coordinates for an orientation-tagged photo and draws transparent areas on white', async () => {
      // Stored pixels hold the text; EXIF says to rotate for display. Boxes
      // must match the stored pixels that sample, extract and masks use.
      const text = '<text x="40" y="120" font-family="sans-serif" font-size="70" fill="#111111">HELLO</text>';
      const stored = await sharp(textSvg(600, 300, `<rect width="600" height="300" fill="#eeeeee"/>${text}`)).jpeg({ quality: 95 }).toBuffer();
      fs.writeFileSync(path.join(root, 'tagged.jpg'), await sharp(stored).withMetadata({ orientation: 6 }).jpeg({ quality: 95 }).toBuffer());
      expect((await sharp(path.join(root, 'tagged.jpg')).metadata()).orientation).toBe(6);
      const tagged = await run({ input_path: 'tagged.jpg' });
      expect(tagged).toMatchObject({ width: 600, height: 300 });
      expect(tagged.lines).toHaveLength(1);
      near(tagged.lines[0].box, await inkBox(600, 300, text, '#eeeeee'), 4);
      fs.writeFileSync(path.join(root, 'clear.png'), await sharp(textSvg(400, 200, '<text x="20" y="120" font-family="sans-serif" font-size="60" fill="#202020">CLEAR</text>')).png().toBuffer());
      const clear = await run({ input_path: 'clear.png', overlay_path: 'clear-text.png' });
      expect(clear.lines).toHaveLength(1);
      const corner = await sharp(path.join(root, 'clear-text.png')).extract({ left: 390, top: 190, width: 1, height: 1 }).raw().toBuffer();
      expect([...corner]).toEqual([255, 255, 255]);
    });

    it('returns no lines for an image without text and refuses unsafe or inconsistent requests', async () => {
      fs.writeFileSync(path.join(root, 'blank.png'), await sharp({ create: { width: 300, height: 200, channels: 3, background: '#808080' } }).png().toBuffer());
      expect(await run({ input_path: 'blank.png', overlay_path: 'blank-text.png' })).toMatchObject({ ok: true, lines: [], line_count: 0 });
      await productImage();
      for (const [request, code] of [
        [{ input_path: 'missing.png' }, 'E_IMAGE_ASSET_MISSING'],
        [{ input_path: '../outside.png' }, 'E_IMAGE_ASSET_PATH'],
        [{ input_path: 'product.png', overlay_path: 'blank-text.png' }, 'E_IMAGE_ASSET_EXISTS'],
        [{ input_path: 'product.png', overlay_path: 'product.png' }, 'E_IMAGE_ASSET_PATH'],
        [{ input_path: 'product.png', overlay_path: 'text.jpg' }, 'E_IMAGE_ASSET_FORMAT'],
        [{ input_path: 'product.png', overlay_path: '../outside.png' }, 'E_IMAGE_ASSET_PATH'],
        [{ input_path: 'product.png', mask_path: 'mask.png' }, 'E_IMAGE_ASSET_ARGUMENT'],
        [{ input_path: 'product.png', select: [1] }, 'E_IMAGE_ASSET_ARGUMENT'],
        [{ input_path: 'product.png', select: [9], mask_path: 'mask.png' }, 'E_IMAGE_ASSET_ARGUMENT'],
        [{ input_path: 'product.png', select: [1, 1], mask_path: 'mask.png' }, 'E_IMAGE_ASSET_ARGUMENT'],
        [{ input_path: 'product.png', region: { left: 1000, top: 0, width: 100, height: 10 } }, 'E_IMAGE_ASSET_ARGUMENT'],
        [{ input_path: 'product.png', padding: -1, select: [1], mask_path: 'mask.png' }, 'E_IMAGE_ASSET_ARGUMENT'],
      ] as const) {
        await expect(run(request as Record<string, unknown>), JSON.stringify(request)).rejects.toMatchObject({ code });
      }
      expect(fs.existsSync(path.join(root, 'mask.png'))).toBe(false);
      writeJson('capabilities.json', { op: 'capabilities' });
      expect(await imageAsset({ args: ['--project', root, '--request', 'capabilities.json'] }))
        .toMatchObject({ locate_text: { available: true, ocr: false, max_lines: 60 } });
    });

    it('finds headline-sized bold text whole, without reporting letter counters as lines', async () => {
      // Strokes wider than the local window used to read as flat shapes.
      const price = '<text x="60" y="800" font-family="sans-serif" font-size="240" font-weight="700" fill="#111111">¥99</text>';
      fs.writeFileSync(path.join(root, 'big-price.png'), await sharp(textSvg(1080, 1080, `<rect width="1080" height="1080" fill="#f5f5f2"/>${price}`)).png().toBuffer());
      const big = await run({ input_path: 'big-price.png' });
      expect(big.lines.map((line: any) => line.polarity)).toEqual(['dark_text']);
      near(big.lines[0].box, await inkBox(1080, 1080, price, '#f5f5f2'), 4);
      expect(big.lines[0].ink.hex).toBe('#111111');

      const sale = '<text x="50" y="500" font-family="sans-serif" font-size="280" font-weight="700" fill="#111111">SALE 50</text>';
      const small = '<text x="60" y="900" font-family="sans-serif" font-size="36" fill="#111111">Ends Sunday at midnight</text>';
      fs.writeFileSync(path.join(root, 'sale.png'), await sharp(textSvg(1080, 1350, `<rect width="1080" height="1350" fill="#f5f5f2"/>${sale}${small}`)).png().toBuffer());
      const poster = await run({ input_path: 'sale.png' });
      expect(poster.lines.map((line: any) => line.polarity)).toEqual(['dark_text', 'dark_text']);
      near(poster.lines[0].box, await inkBox(1080, 1350, sale, '#f5f5f2'), 4);
      // Small text beside it keeps its full-resolution box.
      near(poster.lines[1].box, await inkBox(1080, 1350, small, '#f5f5f2'));
    });

    it('returns the same line for a tight region as for the whole image', async () => {
      await productImage();
      const whole = (await run({ input_path: 'product.png' })).lines[2];
      for (const region of [{ left: 760, top: 950, width: 300, height: 90 }, { left: 780, top: 940, width: 280, height: 110 }]) {
        const tight = await run({ input_path: 'product.png', region });
        expect(tight.lines.map((line: any) => line.polarity), JSON.stringify(region)).toEqual(['dark_text']);
        expect(tight.lines[0].box, JSON.stringify(region)).toEqual(whole.box);
        expect(tight.lines[0].glyph_height).toBe(whole.glyph_height);
      }
      // A line that only brushes the region is not returned.
      expect((await run({ input_path: 'product.png', region: { left: 600, top: 940, width: 170, height: 110 } })).lines).toEqual([]);
    });

    it('measures glyph height and baseline on whole characters, not on their strokes', async () => {
      const lines: Array<[string, number]> = [
        ['<text x="80" y="300" font-family="sans-serif" font-size="48" fill="#111111">新品上市 买二送一</text>', 48],
        ['<text x="60" y="500" font-family="sans-serif" font-size="140" font-weight="700" fill="#111111">让协作更简单</text>', 140],
        ['<text x="60" y="760" font-family="sans-serif" font-size="96" font-weight="700" fill="#111111">限时特惠 立减三十元</text>', 96],
      ];
      for (const [text, size] of lines) {
        fs.rmSync(path.join(root, 'cjk.png'), { force: true });
        fs.writeFileSync(path.join(root, 'cjk.png'), await sharp(textSvg(1080, 1080, `<rect width="1080" height="1080" fill="#f5f5f2"/>${text}`)).png().toBuffer());
        const truth = await inkBox(1080, 1080, text, '#f5f5f2');
        const found = await run({ input_path: 'cjk.png' });
        expect(found.lines, text).toHaveLength(1);
        const [line] = found.lines;
        near(line.box, truth, size > 100 ? 4 : 3);
        // A full-height character is about as tall as the line's ink.
        expect(line.glyph_height, text).toBeGreaterThanOrEqual(Math.round(truth.height * 0.8));
        expect(line.glyph_height, text).toBeLessThanOrEqual(truth.height + 2);
        expect(Math.abs(line.baseline_y - (truth.top + truth.height)), text).toBeLessThanOrEqual(Math.max(3, Math.round(truth.height * 0.08)));
      }
      // Latin words report the height of capitals and ascenders, not the x-height.
      const latin = '<text x="60" y="400" font-family="sans-serif" font-size="80" fill="#111111">Spring Price Drop</text>';
      fs.writeFileSync(path.join(root, 'latin.png'), await sharp(textSvg(1080, 1080, `<rect width="1080" height="1080" fill="#f5f5f2"/>${latin}`)).png().toBuffer());
      const capital = await inkBox(1080, 1080, '<text x="60" y="400" font-family="sans-serif" font-size="80" fill="#111111">S</text>', '#f5f5f2');
      const [words] = (await run({ input_path: 'latin.png' })).lines;
      expect(Math.abs(words.glyph_height - capital.height)).toBeLessThanOrEqual(Math.round(capital.height * 0.15));
      expect(Math.abs(words.baseline_y - (capital.top + capital.height))).toBeLessThanOrEqual(3);
    });

    it('reports shadowed text as the text and covers the shadow with its box', async () => {
      const shadow = '<text x="66" y="206" font-family="sans-serif" font-size="100" font-weight="700" fill="#000000" opacity="0.5">Autumn</text>';
      const text = '<text x="60" y="200" font-family="sans-serif" font-size="100" font-weight="700" fill="#ffffff">Autumn</text>';
      fs.writeFileSync(path.join(root, 'shadow.png'), await sharp(textSvg(900, 400, `<rect width="900" height="400" fill="#8a8a8a"/>${shadow}${text}`)).png().toBuffer());
      const found = await run({ input_path: 'shadow.png' });
      expect(found.lines).toHaveLength(1);
      expect(found.lines[0].polarity).toBe('light_text');
      expect(found.lines[0].ink.hex).toBe('#ffffff');
      const both = await inkBox(900, 400, `${shadow}${text}`, '#8a8a8a');
      near(found.lines[0].box, both, 4);
    });
  });

  it('rejects symlink escapes and remote SVG paint references', async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-image-skill-outside-'));
    const escape = path.join(root, 'escape');
    try {
      fs.symlinkSync(outside, escape, process.platform === 'win32' ? 'junction' : 'dir');
      writeJson('visual.json', {
        schema_version: 1,
        kind: 'bar',
        canvas: { width: 800, height: 500 },
        theme: { accents: ['url(https://example.com/paint.svg)'] },
        chart: { labels: ['A'], series: [{ name: 'Series', values: [1] }] },
      });
      await expect(structuredVisual({ args: ['--project', root, '--input', 'visual.json', '--output', 'blocked.svg'] }))
        .rejects.toThrow('static CSS colors');

      writeJson('safe-visual.json', {
        schema_version: 1,
        kind: 'bar',
        canvas: { width: 800, height: 500 },
        chart: { labels: ['A'], series: [{ name: 'Series', values: [1] }] },
      });
      await expect(structuredVisual({ args: ['--project', root, '--input', 'safe-visual.json', '--output', 'escape/out.svg'] }))
        .rejects.toThrow('must stay inside the project');

      fs.writeFileSync(path.join(root, 'source.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20"/>');
      writeJson('escape-asset.json', { op: 'process', input_path: 'source.svg', output_path: 'escape/out.png' });
      await expect(imageAsset({ args: ['--project', root, '--request', 'escape-asset.json'] }))
        .rejects.toThrow('must stay inside the project');
    } finally {
      fs.rmSync(escape, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });
});


describe('ImageStudio shipped resource handoffs', () => {
  it('hands authored revisions from current evidence to the on-demand review skill before submitting a verdict', () => {
    const compose = fs.readFileSync(new URL(
      '../../../resources/builtin/marketplace/agents/814b61b027f0/skills/image-compose/SKILL.md', import.meta.url,
    ), 'utf8');
    const reviewStep = compose.split('## Native workflow')[1]?.split('\n').find(line => line.startsWith('4.')) || '';
    // Protect the handoff at the production step the Agent is following, rather
    // than accepting a reviewer name elsewhere in a startup catalog.
    expect(reviewStep).toMatch(/non-generation[\s\S]*current visual evidence[\s\S]*read `image-design-review`[\s\S]*already loaded[\s\S]*project\.submit_design_review/i);
    expect(compose).toMatch(/skipping the scored-review steps only for `is_generation:true`/);
    expect(compose).toMatch(/changed manifest, HTML file, or local resource invalidates the prior review/i);
  });

  it('reviews the requested outcome rather than accepting a narrowed self-authored plan', () => {
    const review = fs.readFileSync(new URL(
      '../../../resources/builtin/marketplace/agents/814b61b027f0/skills/image-design-review/SKILL.md', import.meta.url,
    ), 'utf8');
    const intent = review.split('1. Intent:')[1].split('\n2. ')[0];
    expect(intent).toMatch(/user.*current requirements.*approved brief/i);
    expect(intent).toMatch(/self-authored manifest.*not narrow/i);
    expect(intent).toMatch(/missing requested message.*candidate matches.*plan/i);
    expect(intent).toMatch(/strict.*exact-only.*no-added-copy[\s\S]*blocker/i);
  });

  it('hands permitted product reframing to the existing photo owner before placement', () => {
    const root = '../../../resources/builtin/marketplace/agents/814b61b027f0/skills/';
    const compose = fs.readFileSync(new URL(root + 'image-compose/SKILL.md', import.meta.url), 'utf8');
    const photo = fs.readFileSync(new URL(root + 'image-compose/references/photo-processing.md', import.meta.url), 'utf8');
    const commerce = fs.readFileSync(new URL(root + 'image-craft/references/ecommerce.md', import.meta.url), 'utf8');
    const authoring = compose.split('## Authoring contract')[1].split('\n## ')[0];
    expect(authoring).toContain('references/photo-processing.md#source-region-before-placement');
    expect(photo).toMatch(/## Source region before placement[\s\S]*original framing[\s\S]*scoped edits/i);
    expect(photo).toMatch(/new asset[\s\S]*before choosing.*frame scale/i);
    expect(photo).toMatch(/cover[\s\S]*crop[\s\S]*contain[\s\S]*inside/i);
    expect(commerce).toContain('@skill/image-compose/references/photo-processing.md#source-region-before-placement');
    // Commerce owns the communication criterion; the photo reference owns processing.
    expect(commerce).not.toContain('trim unused surroundings or frame a verified subject region');
  });

});


describe('portable local trimming request boundary', () => {
  it('executes a real trim while rejecting an external request file without changing source pixels', async () => {
    const source = await sharp({ create: { width: 720, height: 1280, channels: 3, background: '#f5f5f2' } })
      .composite([{ input: await sharp({ create: { width: 200, height: 565, channels: 3, background: '#2468ae' } }).png().toBuffer(), left: 260, top: 325 }]).png().toBuffer();
    fs.writeFileSync(path.join(root, 'source.png'), source);
    const external = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-external-image-request-'));
    try {
      const request = { op: 'process', input_path: 'source.png', output_path: 'trimmed.png', operations: [{ type: 'trim', background: '#f5f5f2' }] };
      const outside = path.join(external, 'request.json');
      fs.writeFileSync(outside, JSON.stringify(request));
      await expect(imageAsset({ args: ['--project', root, '--request', outside] })).rejects.toThrow('E_IMAGE_ASSET_PATH');
      expect(fs.existsSync(path.join(root, 'trimmed.png'))).toBe(false);
      writeJson('trim.json', request);
      expect(await imageAsset({ args: ['--project', root, '--request', 'trim.json'] })).toMatchObject({ ok: true, width: 200, height: 565, model_calls: 0 });
      const pixels = await sharp(path.join(root, 'trimmed.png')).metadata();
      expect([pixels.width, pixels.height]).toEqual([200, 565]);
      expect(fs.readFileSync(path.join(root, 'source.png'))).toEqual(source);
    } finally { fs.rmSync(external, { recursive: true, force: true }); }
  });
});

describe('shipped ImageStudio assembly inputs', () => {
  const readPackage = (file: string) => fs.readFileSync(path.resolve(process.cwd(),
    'resources/builtin/marketplace/agents/814b61b027f0', file), 'utf8');
  it('connects a localized raster copy edit to native review and export before publication', () => {
    const prompt = readPackage('skills/image-compose/SKILL.md');
    const copyEdit = prompt.split('\n').find(line => line.startsWith('- For copy revisions limited to one area'));
    expect(copyEdit).toMatch(/`locate_text`.*background colours.*`mask_path`/i);
    expect(copyEdit).toMatch(/preserve the original title area, alignment, visible type size, weight and color/i);
    expect(copyEdit).toMatch(/name installed fonts in `font-family`.*convert the SVG to PNG with `image_asset` `process`/i);
    expect(copyEdit).toMatch(/source-sized SVG that does not include the source image/i);
    expect(copyEdit).toMatch(/`raster_source`.*`project\.inspect`/);
    expect(copyEdit).toMatch(/if the wording, typography, and protected area meet the brief.*current evidence.*`project\.submit_design_review`.*\(#native-workflow\)/i);
    expect(copyEdit).toMatch(/revise again only to fix a concrete defect/i);
    expect(copyEdit).toMatch(/\(#native-workflow\).*review passes.*`project\.export`.*before.*`publish_outputs`/);
  });

  it('keeps approved candidate-path guidance and lists the local asset capabilities', () => {
    const router = readPackage('skills/image-router/SKILL.md');
    const compose = readPackage('skills/image-compose/SKILL.md');
    const capabilityLine = compose.split('\n').find(line => line.startsWith('- `capabilities`:'));
    expect(router).toMatch(/Write every candidate[^\n]*`project\.export`[^\n]*never replaces an existing one/);
    expect(router).not.toMatch(/For a delivery made with `project\.export`, write every candidate/);
    expect(capabilityLine).toMatch(/pixel sampling.*text location/);
    expect(compose).not.toMatch(/(?:verify|import)[^.!\n]*Pillow/);
    const photo = readPackage('skills/image-compose/references/photo-processing.md');
    expect(photo).toMatch(/Read [^.]*`sample`[^.]*`locate_text`[^.]*from the returned JSON/);
  });

  it('explains the limits of a raster fallback when RAW development is unavailable', () => {
    const prompt = readPackage('skills/image-compose/SKILL.md');
    expect(prompt).toMatch(/RAW development is unavailable.*originals.*requested development settings.*pending/i);
    expect(prompt).toMatch(/TIFF or JPEG.*RAW sensor data.*editable RAW development.*user's agreement before changing the deliverable/i);
  });

  it('carries recovery through fresh review and explains the remaining quality or cost decision', () => {
    const plan = readPackage('skills/image-router/SKILL.md');
    expect(plan).toMatch(/When asked only for a recovery plan[^\n]*fresh evidence[^\n]*review[^\n]*export only after the review passes/i);
    const handoff = readPackage('skills/image-compose/SKILL.md');
    expect(handoff).toMatch(/show the current candidate image, name the repairs tried and the remaining defects/i);
    const deliveryWorkflow = JSON.parse(readPackage('agent.json')).workflow.split('### 4. Deliver')[1];
    expect(deliveryWorkflow).toMatch(/When offering paid regeneration, say that it costs credits or money.*user's approval before dispatch/i);
  });
});
