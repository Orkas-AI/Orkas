import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import AdmZip from 'adm-zip';

import { auditPptxPictureAspect } from '../../../../src/main/model/core-agent/pptx-picture-aspect';

// Requester decision 2026-12-06: in every chart-and-photo retest run the photo
// was stretched into its frame, twice after the model had read its 1600x1200
// size. office_review's check now reports a stretched picture as a warning with
// the crop that fills the frame and the size that keeps the image whole.
// Expected numbers below are worked by hand from the pixel and frame sizes.

function png(width: number, height: number): Buffer {
  const header = Buffer.alloc(33);
  Buffer.from('89504e470d0a1a0a', 'hex').copy(header, 0);
  header.writeUInt32BE(13, 8);
  header.write('IHDR', 12, 'ascii');
  header.writeUInt32BE(width, 16);
  header.writeUInt32BE(height, 20);
  return header;
}

/** Baseline JPEG header: optional EXIF orientation in APP1, then SOF0. */
function jpeg(width: number, height: number, orientation?: number): Buffer {
  const parts = [Buffer.from([0xff, 0xd8])];
  if (orientation !== undefined) {
    const tiff = Buffer.alloc(26);
    tiff.write('MM', 0, 'latin1');
    tiff.writeUInt16BE(42, 2);
    tiff.writeUInt32BE(8, 4);
    tiff.writeUInt16BE(1, 8);
    tiff.writeUInt16BE(0x0112, 10);
    tiff.writeUInt16BE(3, 12);
    tiff.writeUInt32BE(1, 14);
    tiff.writeUInt16BE(orientation, 18);
    const body = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff]);
    const length = Buffer.alloc(2);
    length.writeUInt16BE(body.length + 2);
    parts.push(Buffer.from([0xff, 0xe1]), length, body);
  }
  const sof = Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, 0, 0, 0, 0, 0x03, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]);
  sof.writeUInt16BE(height, 5);
  sof.writeUInt16BE(width, 7);
  parts.push(sof, Buffer.from([0xff, 0xd9]));
  return Buffer.concat(parts);
}

const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="1200"/>');

interface SlidePart {
  file: string;
  media: Record<string, Buffer | null>;
  external?: string[];
}

/** A package whose presentation lists `slides` in order; media is keyed by relationship id. */
function pptx(slides: SlidePart[]): AdmZip {
  const zip = new AdmZip();
  zip.addFile('ppt/presentation.xml', Buffer.from('<p:presentation xmlns:p="p" xmlns:r="r"><p:sldIdLst>'
    + slides.map((_, index) => `<p:sldId id="${256 + index}" r:id="rIdSlide${index}"/>`).join('')
    + '</p:sldIdLst></p:presentation>'));
  zip.addFile('ppt/_rels/presentation.xml.rels', Buffer.from('<Relationships>'
    + slides.map((slide, index) => `<Relationship Id="rIdSlide${index}" Type="slide" Target="slides/${slide.file}"/>`).join('')
    + '</Relationships>'));
  for (const slide of slides) {
    zip.addFile(`ppt/slides/${slide.file}`, Buffer.from('<p:sld/>'));
    const rels = Object.entries(slide.media).map(([id, bytes]) => {
      const target = `/ppt/media/${slide.file}-${id}.bin`;
      if (bytes) zip.addFile(target.slice(1), bytes);
      return `<Relationship Target="${target}" Id="${id}" Type="image"/>`;
    });
    for (const id of slide.external ?? []) {
      rels.push(`<Relationship Id="${id}" Type="image" Target="https://example.com/${id}.png" TargetMode="External"/>`);
    }
    zip.addFile(`ppt/slides/_rels/${slide.file}.rels`, Buffer.from(`<Relationships>${rels.join('')}</Relationships>`));
  }
  return zip;
}

function picture(slide: number, id: number, relId: string, width: string, height: string, crop?: string) {
  return { path: `/slide[${slide}]/picture[@id=${id}]`, type: 'picture',
    format: { relId, x: '2.54cm', y: '2.54cm', width, height, ...(crop ? { crop } : {}) } };
}

function tree(...slides: Array<Array<Record<string, unknown>>>) {
  return { success: true, data: { matches: 1, results: [{ path: '/', type: 'presentation', format: {},
    children: slides.map((children, index) => ({ path: `/slide[${index + 1}]`, type: 'slide', format: {}, children })) }] } };
}

describe('PPTX stretched picture audit', () => {
  it('reports a landscape photo stretched into a portrait frame with the crop and height that fix it', () => {
    const pkg = pptx([{ file: 'slide1.xml', media: { rIdPhoto: png(1600, 1200) } }]);
    const audit = auditPptxPictureAspect(tree([picture(1, 100000, 'rIdPhoto', '7.62cm', '12.7cm')]), pkg);
    expect(audit).toEqual({ complete: true, issues: [{
      id: 'ORKAS_PICTURE_ASPECT_1', type: 'format', subtype: 'picture_stretched', severity: 'warning',
      path: '/slide[1]/picture[@id=100000]',
      message: 'The picture is stretched: the visible image is 1600x1200 px (1.33:1) but the frame is 7.62cm x 12.7cm '
        + '(0.60:1). To fill the frame without distortion, set its crop to "27.5,0,27.5,0" (left, top, right, bottom %); '
        + 'to keep the visible image whole, set its height to 5.72cm instead.',
      image_pixels: '1600x1200',
      suggested_crop: '27.5,0,27.5,0',
    }] });
  });

  it('crops top and bottom of a portrait photo in a landscape frame and keeps the frame height', () => {
    // 1200x1600 (0.75) in 10.16cm x 7.62cm (1.33): keep 1200 / (1.333 x 1600) = 56.25% of the
    // height, 21.875% off each edge; the whole image fits at 7.62cm x 0.75 = 5.715cm wide.
    const pkg = pptx([{ file: 'slide1.xml', media: { rId2: jpeg(1200, 1600) } }]);
    const [issue] = auditPptxPictureAspect(tree([picture(1, 7, 'rId2', '10.16cm', '7.62cm')]), pkg).issues;
    expect(issue).toMatchObject({
      message: 'The picture is stretched: the visible image is 1200x1600 px (0.75:1) but the frame is 10.16cm x 7.62cm '
        + '(1.33:1). To fill the frame without distortion, set its crop to "0,21.9,0,21.9" (left, top, right, bottom %); '
        + 'to keep the visible image whole, set its width to 5.72cm instead.',
      image_pixels: '1200x1600',
      suggested_crop: '0,21.9,0,21.9',
    });
  });

  it('reports incomplete coverage when an embedded image exceeds the per-image scan limit', () => {
    const pkg = pptx([{ file: 'slide1.xml', media: { rId2: png(1600, 1200), rId3: png(1600, 1200) } }]);
    pkg.getEntry('ppt/media/slide1.xml-rId2.bin')!.header.size = 64 * 1024 * 1024 + 1;
    const audit = auditPptxPictureAspect(tree([picture(1, 1, 'rId2', '3cm', '4cm'),
      picture(1, 2, 'rId3', '3cm', '4cm')]), pkg);
    expect(audit.complete).toBe(false);
    expect(audit.issues.map(issue => issue.path)).toEqual(['/slide[1]/picture[@id=2]']);
  });

  it('extends an existing crop on the stretched axis only', () => {
    // Top 10% already cropped: 1600x1080 visible (1.48). The 0.60 frame keeps
    // 0.6 x 1080 / 1600 = 40.5% of the width, 29.75% more off each side; the
    // visible image fits at 7.62cm x 1080 / 1600 = 5.1435cm high.
    const pkg = pptx([{ file: 'slide1.xml', media: { rId2: png(1600, 1200) } }]);
    const [issue] = auditPptxPictureAspect(tree([picture(1, 7, 'rId2', '7.62cm', '12.7cm', '0,10,0,0')]), pkg).issues;
    expect(issue).toMatchObject({
      message: expect.stringContaining('the visible image is 1600x1080 px (1.48:1)'),
      suggested_crop: '29.8,10,29.8,0',
    });
    expect(issue.message).toContain('set its height to 5.14cm instead.');
  });

  it.each([
    ['2.6% off the image ratio', '10.16cm', '7.82cm', undefined, 0],
    ['3.7% off the image ratio', '10.16cm', '7.9cm', undefined, 1],
    ['the suggested crop applied', '7.62cm', '12.7cm', '27.5,0,27.5,0', 0],
    ['the ratio matched by size', '10.16cm', '7.62cm', undefined, 0],
  ])('accepts small differences and reports larger ones: %s', (_label, width, height, crop, count) => {
    const pkg = pptx([{ file: 'slide1.xml', media: { rId2: png(1600, 1200) } }]);
    expect(auditPptxPictureAspect(tree([picture(1, 7, 'rId2', width, height, crop)]), pkg).issues).toHaveLength(count);
  });

  it('finds each slide part by presentation order, not by part name', () => {
    // The first slide is slide2.xml. Its rId2 is a portrait image in a portrait
    // frame; slide1.xml's rId2 is landscape. A name-ordered lookup would
    // report the first slide's picture as stretched.
    const pkg = pptx([
      { file: 'slide2.xml', media: { rId2: png(1200, 1600) } },
      { file: 'slide1.xml', media: { rId2: png(1600, 1200) } },
    ]);
    const audit = auditPptxPictureAspect(tree(
      [picture(1, 7, 'rId2', '7.62cm', '10.16cm')],
      [picture(2, 7, 'rId2', '10.16cm', '7.62cm')],
    ), pkg);
    expect(audit).toEqual({ complete: true, issues: [] });
  });

  it('measures JPEG pictures and leaves pictures it cannot measure alone', () => {
    const pkg = pptx([{ file: 'slide1.xml', external: ['rIdLinked'], media: {
      rIdPlain: jpeg(1600, 1200, 1), rIdRotated: jpeg(1600, 1200, 6), rIdSvg: SVG, rIdMissing: null,
    } }]);
    const portrait = ['7.62cm', '12.7cm'] as const;
    const audit = auditPptxPictureAspect(tree([
      picture(1, 1, 'rIdPlain', ...portrait),
      // EXIF orientation 6 displays the image turned by 90 degrees.
      picture(1, 2, 'rIdRotated', ...portrait),
      picture(1, 3, 'rIdSvg', ...portrait),
      picture(1, 4, 'rIdMissing', ...portrait),
      picture(1, 5, 'rIdLinked', ...portrait),
      picture(1, 6, 'rIdPlain', ...portrait, '-5,0,-5,0'),
      picture(1, 8, 'rIdUnknown', ...portrait),
      { path: '/slide[1]/group[1]', type: 'group', format: {}, children: [picture(1, 9, 'rIdPlain', ...portrait)] },
      { path: '/slide[1]/shape[@id=10]', type: 'shape', format: { relId: 'rIdPlain', width: '7.62cm', height: '12.7cm' } },
    ]), pkg);
    expect(audit.complete).toBe(true);
    expect(audit.issues.map(issue => issue.path)).toEqual(['/slide[1]/picture[@id=1]']);
  });

  it('reads a JPEG size that follows more metadata than the first inflated part', () => {
    // Twelve full APP2 segments of incompressible bytes (about 786 KB) put SOF0
    // past the start the check inflates first.
    const plain = jpeg(1600, 1200);
    const metadata = Array.from({ length: 12 }, () => Buffer.concat([Buffer.from([0xff, 0xe2, 0xff, 0xff]), crypto.randomBytes(0xfffd)]));
    const long = Buffer.concat([plain.subarray(0, 2), ...metadata, plain.subarray(2)]);
    const pkg = pptx([{ file: 'slide1.xml', media: { rId2: long } }]);
    const audit = auditPptxPictureAspect(tree([picture(1, 7, 'rId2', '7.62cm', '12.7cm')]), pkg);
    expect(audit).toMatchObject({ complete: true, issues: [{ image_pixels: '1600x1200', suggested_crop: '27.5,0,27.5,0' }] });
  });

  it('reports an incomplete scan when the package or its slide list cannot be matched', () => {
    const deck = tree([picture(1, 7, 'rId2', '7.62cm', '12.7cm')]);
    expect(auditPptxPictureAspect(deck, null)).toEqual({ complete: false, issues: [] });
    const extraSlide = pptx([
      { file: 'slide1.xml', media: { rId2: png(1600, 1200) } },
      { file: 'slide2.xml', media: {} },
    ]);
    expect(auditPptxPictureAspect(deck, extraSlide)).toEqual({ complete: false, issues: [] });
    expect(auditPptxPictureAspect({ success: false }, extraSlide)).toEqual({ complete: false, issues: [] });
  });
});
