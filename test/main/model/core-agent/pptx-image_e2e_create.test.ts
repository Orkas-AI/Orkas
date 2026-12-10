import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import AdmZip from 'adm-zip';
import * as engine from '../../../../src/main/features/office/office_engine';
import { createOfficeTools } from '../../../../src/main/model/core-agent/office-tools';

// A valid 64x64 baseline JPEG (the same bytes office-tools.test.ts uses).
const JPEG = Buffer.from(
  '/9j/4AAQSkZJRgABAgAAAQABAAD//gAPTGF2YzYwLjMuMTAwAP/bAEMACAQEBAQEBQUFBQUFBgYGBgYGBgYGBgYGBgcHBwgICAcHBwYGBwcICAgICQkJCAgICAkJCgoKDAwLCw4ODhERFP/EAE0AAQEAAAAAAAAAAAAAAAAAAAAHAQEBAQAAAAAAAAAAAAAAAAAABQcQAQAAAAAAAAAAAAAAAAAAAAARAQAAAAAAAAAAAAAAAAAAAAD/wAARCABAAEADASIAAhEAAxEA/9oADAMBAAIRAxEAPwCOAN/SwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAH/2Q==',
  'base64',
);

/** A solid-color RGB PNG of the given pixel size. */
function solidPng(width: number, height: number): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 3, 0x9c)]);
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('IDAT', zlib.deflateSync(Buffer.concat(Array.from({ length: height }, () => row)))), chunk('IEND', Buffer.alloc(0))]);
}

// 2026-12-05 (requester decision, production H20261119-14): users supply
// photos whose extension does not match their bytes. The bundled OfficeCLI
// (desktop macOS and Windows only) refuses them by name, so create_pptx embeds
// a private correctly named copy and never touches the user's file.
describe.skipIf(!['darwin', 'win32'].includes(process.platform))('PowerPoint creation with user photos', () => {
  let workspace = '';
  let dispatched: string[] = [];

  beforeEach(() => {
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'orkas-pptx-image-'));
    dispatched = [];
    const native = engine.runOfficeCli;
    vi.spyOn(engine, 'runOfficeCli').mockImplementation(async (args, opts) => {
      if (args[0] === 'batch' && typeof opts?.stdin === 'string') {
        for (const op of JSON.parse(opts.stdin) as Array<{ props?: { src?: string } }>) {
          if (op.props?.src) dispatched.push(op.props.src);
        }
      }
      return native(args, opts);
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
  });

  it('embeds the JPEG bytes of a .png-named photo and removes its private copy', async () => {
    const source = path.join(workspace, 'kettle-hero.png');
    fs.writeFileSync(source, JPEG);
    const tool = createOfficeTools({ userId: 'pptx-image-fixture', extraRoots: [workspace],
      creationStateDir: path.join(workspace, '.creation-state') }).find(candidate => candidate.name === 'create_pptx')!;
    const result = await tool.execute({ path: 'launch.pptx', preview: false,
      slides: [{ title: 'Product', images: [{ src: 'kettle-hero.png', x: '1in', y: '1in', width: '3in', height: '3in' }] }],
    }, { workingDir: workspace, state: {} });

    expect(result.isError, result.content).toBeUndefined();
    expect(fs.readFileSync(source)).toEqual(JPEG);
    expect(dispatched).toHaveLength(1);
    expect(path.extname(dispatched[0])).toBe('.jpg');
    expect(fs.existsSync(path.dirname(dispatched[0]))).toBe(false);
    const media = new AdmZip(path.join(workspace, 'launch.pptx')).getEntries()
      .filter(entry => entry.entryName.startsWith('ppt/media/'));
    expect(media.map(entry => path.extname(entry.entryName).toLowerCase())).toEqual(expect.arrayContaining(['.jpg']));
    expect(media.some(entry => entry.getData().equals(JPEG))).toBe(true);
    expect(fs.readdirSync(workspace).filter(name => name.endsWith('.pptx'))).toEqual(['launch.pptx']);
  }, 90_000);

  // 2026-12-05: the images description states crop values as percents of the
  // image ("N", "V,H" or "L,T,R,B"; cropLeft 12 = 12%). The engine must apply
  // exactly that, or the description misleads.
  it('crops by the percents the images description states', async () => {
    fs.writeFileSync(path.join(workspace, 'photo.jpg'), JPEG);
    const tool = createOfficeTools({ userId: 'pptx-image-fixture', extraRoots: [workspace],
      creationStateDir: path.join(workspace, '.creation-state') }).find(candidate => candidate.name === 'create_pptx')!;
    const box = { x: '1in', y: '1in', width: '2in', height: '2in' };
    const result = await tool.execute({ path: 'crops.pptx', preview: false, slides: [{ images: [
      { src: 'photo.jpg', ...box, crop: '10' },
      { src: 'photo.jpg', ...box, crop: '10,20' },
      { src: 'photo.jpg', ...box, crop: '1,2,3,4' },
      { src: 'photo.jpg', ...box, cropLeft: 12, cropRight: 10 },
    ] }] }, { workingDir: workspace, state: {} });

    expect(result.isError, result.content).toBeUndefined();
    const xml = new AdmZip(path.join(workspace, 'crops.pptx')).readAsText('ppt/slides/slide1.xml');
    const rects = [...xml.matchAll(/<a:srcRect\b([^>]*)\/?>/g)].map(([, attributes]) => Object.fromEntries(
      [...attributes.matchAll(/\b([ltrb])="(\d+)"/g)].map(([, edge, value]) => [edge, Number(value) / 1000])));
    expect(rects).toEqual([
      { l: 10, t: 10, r: 10, b: 10 },
      { l: 20, t: 10, r: 20, b: 10 },
      { l: 1, t: 2, r: 3, b: 4 },
      { l: 12, r: 10 },
    ]);
  }, 90_000);

  it('corrects geometry and image path together before the first real creation with a cropped mislabeled photo', async () => {
    const source = path.join(workspace, 'photo.png');
    fs.writeFileSync(source, JPEG);
    const tool = createOfficeTools({ userId: 'pptx-image-fixture', extraRoots: [workspace],
      creationStateDir: path.join(workspace, '.creation-state') }).find(candidate => candidate.name === 'create_pptx')!;
    const context = { workingDir: workspace, state: {} };
    const first = await tool.execute({ path: 'launch.pptx', preview: false, slides: [{
      shapes: [{ text: 'Product', x: '0.8' }],
      images: [{ src: 'missing.png', width: '1.6', height: '2in', crop: '0,0,20,0' }],
    }] }, context);
    expect(first.content).toContain('slides[0].shapes[0].x');
    expect(first.content).toContain('slides[0].images[0].width');
    expect(first.content).toContain('slides[0].images[0].src');
    expect(dispatched).toEqual([]);
    expect(fs.existsSync(path.join(workspace, 'launch.pptx'))).toBe(false);
    const receipt = JSON.parse(/<office-creation>(.+)<\/office-creation>/.exec(first.content)![1]);
    const corrected = await tool.execute({ path: 'launch.pptx', preview: false, retry_of: receipt.operation_id, slides: [{
      shapes: [{ text: 'Product', x: '0.8in' }],
      images: [{ src: 'photo.png', width: '1.6in', height: '2in', crop: '0,0,20,0' }],
    }] }, context);
    expect(corrected.isError, corrected.content).toBeUndefined();
    expect(JSON.parse(/<office-creation>(.+)<\/office-creation>/.exec(corrected.content)![1]))
      .toMatchObject({ operation_id: receipt.operation_id, publication: 'published', attempt: 1 });
    const zip = new AdmZip(path.join(workspace, 'launch.pptx'));
    expect(zip.readAsText('ppt/slides/slide1.xml')).toMatch(/<a:srcRect[^>]*r="20000"/);
    expect(zip.getEntries().some(entry => entry.entryName.startsWith('ppt/media/') && entry.getData().equals(JPEG))).toBe(true);
    expect(fs.readFileSync(source)).toEqual(JPEG);
  }, 90_000);

  // Requester decision 2026-12-05: a retyped image path that does not exist
  // used to end the deck (no receipt, so no retry). It now spends the creation's
  // first attempt and the corrected call publishes the deck.
  it('recovers from a mistyped image path with the one corrected retry', async () => {
    fs.writeFileSync(path.join(workspace, 'kettle-hero.jpg'), JPEG);
    const tool = createOfficeTools({ userId: 'pptx-image-fixture', extraRoots: [workspace],
      creationStateDir: path.join(workspace, '.creation-state') }).find(candidate => candidate.name === 'create_pptx')!;
    const deck = (src: string) => ({ path: 'launch.pptx', preview: false,
      slides: [{ title: 'Product', images: [{ src, x: '1in', y: '1in', width: '3in', height: '3in' }] }] });
    const mistyped = await tool.execute(deck(path.join(workspace, 'nested', 'kettle-hero.jpg')), { workingDir: workspace, state: {} });

    expect(mistyped.isError).toBe(true);
    expect(mistyped.content).toContain('E_OFFICE_IMAGE');
    const receipt = JSON.parse(/<office-creation>(.+)<\/office-creation>/.exec(mistyped.content)![1]);
    expect(receipt).toMatchObject({ publication: 'not_published', retry_available: true, attempt: 1 });
    expect(dispatched).toEqual([]);
    expect(fs.existsSync(path.join(workspace, 'launch.pptx'))).toBe(false);

    const corrected = await tool.execute({ ...deck('kettle-hero.jpg'), retry_of: receipt.operation_id }, { workingDir: workspace, state: {} });
    expect(corrected.isError, corrected.content).toBeUndefined();
    const media = new AdmZip(path.join(workspace, 'launch.pptx')).getEntries().filter(entry => entry.entryName.startsWith('ppt/media/'));
    expect(media.some(entry => entry.getData().equals(JPEG))).toBe(true);
  }, 90_000);

  // Requester decision 2026-12-06: every chart-and-photo retest photo was
  // stretched into its frame. The check names the stretched picture and the
  // crop that fills its frame; applying that crop must leave the visible image
  // in the frame's proportions, judged here from the saved slide XML.
  it('offers both a non-distorting crop and a whole-image frame fit without changing the source', async () => {
    fs.writeFileSync(path.join(workspace, 'landscape.png'), solidPng(1600, 1200));
    const tools = createOfficeTools({ userId: 'pptx-image-fixture', extraRoots: [workspace],
      creationStateDir: path.join(workspace, '.creation-state') });
    const tool = (name: string) => tools.find(candidate => candidate.name === name)!;
    const context = { workingDir: workspace, state: {} };
    const created = await tool('create_pptx').execute({ path: 'photo.pptx', preview: false, slides: [{ images: [
      { src: 'landscape.png', x: '1in', y: '1in', width: '3in', height: '5in' },
      { src: 'landscape.png', x: '5in', y: '1in', width: '4in', height: '3in' },
    ] }] }, context);
    expect(created.isError, created.content).toBeUndefined();

    const check = async (file: string) => {
      const result = await tool('office_review').execute({ action: 'check', path: file }, context);
      expect(result.isError, result.content).toBeUndefined();
      return JSON.parse(result.content);
    };
    const first = await check('photo.pptx');
    expect(first.picture_scan_ok).toBe(true);
    expect(first.issue_severity_counts.blocker).toBe(0);
    const stretched = first.issues.data.issues.filter((issue: { subtype?: string }) => issue.subtype === 'picture_stretched');
    expect(stretched).toEqual([expect.objectContaining({ severity: 'warning', path: expect.stringMatching(/^\/slide\[1\]\/picture\[/),
      image_pixels: '1600x1200', suggested_crop: '27.5,0,27.5,0' })]);

    const edited = await tool('edit_office').execute({ path: 'photo.pptx', output_path: 'photo-fixed.pptx', preview: false,
      operations: [{ action: 'set', path: stretched[0].path, props: { crop: stretched[0].suggested_crop } }] }, context);
    expect(edited.isError, edited.content).toBeUndefined();
    const second = await check('photo-fixed.pptx');
    expect(second.picture_scan_ok).toBe(true);
    expect(second.issues.data.issues.filter((issue: { subtype?: string }) => issue.subtype === 'picture_stretched')).toEqual([]);

    const xml = new AdmZip(path.join(workspace, 'photo-fixed.pptx')).readAsText('ppt/slides/slide1.xml');
    const pictures = [...xml.matchAll(/<p:pic>([\s\S]*?)<\/p:pic>/g)].map(([, body]) => {
      const edge = (name: string) => Number(new RegExp(`<a:srcRect\\b[^>]*\\b${name}="(\\d+)"`).exec(body)?.[1] ?? 0) / 100_000;
      const [, cx, cy] = /<a:ext cx="(\d+)" cy="(\d+)"/.exec(body)!;
      const visible = (1600 * (1 - edge('l') - edge('r'))) / (1200 * (1 - edge('t') - edge('b')));
      return visible / (Number(cx) / Number(cy));
    });
    expect(pictures).toHaveLength(2);
    for (const ratio of pictures) expect(Math.abs(ratio - 1)).toBeLessThan(0.01);
    const croppedPicture = /<p:pic>([\s\S]*?)<\/p:pic>/.exec(xml)![1];
    expect(croppedPicture).toMatch(/<a:srcRect[^>]*\bl="27500"/);
    expect(croppedPicture).toMatch(/<a:srcRect[^>]*\br="27500"/);

    // The user who needs the entire original image may use the other repair
    // from the same warning. It must not silently introduce crop.
    expect(stretched[0].message).toContain('height to 5.72cm instead');
    const fitted = await tool('edit_office').execute({ path: 'photo.pptx', output_path: 'photo-full.pptx', preview: false,
      operations: [{ action: 'set', path: stretched[0].path, props: { height: '5.72cm' } }] }, context);
    expect(fitted.isError, fitted.content).toBeUndefined();
    const fullCheck = await check('photo-full.pptx');
    expect(fullCheck.picture_scan_ok).toBe(true);
    expect(fullCheck.issues.data.issues.filter((issue: { subtype?: string }) => issue.subtype === 'picture_stretched')).toEqual([]);
    const fullXml = new AdmZip(path.join(workspace, 'photo-full.pptx')).readAsText('ppt/slides/slide1.xml');
    const fullPicture = /<p:pic>([\s\S]*?)<\/p:pic>/.exec(fullXml)![1];
    const cropAttributes = /<a:srcRect\b([^>]*)>/.exec(fullPicture)?.[1] ?? '';
    expect([...cropAttributes.matchAll(/\b[ltrb]="(-?\d+)"/g)].every(([, value]) => Number(value) === 0)).toBe(true);
    const [, fullWidth, fullHeight] = /<a:ext cx="(\d+)" cy="(\d+)"/.exec(fullPicture)!;
    expect(Math.abs((Number(fullWidth) / Number(fullHeight)) / (1600 / 1200) - 1)).toBeLessThan(0.01);
    expect(fs.readFileSync(path.join(workspace, 'landscape.png'))).toEqual(solidPng(1600, 1200));
  }, 90_000);
});
