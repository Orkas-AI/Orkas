import * as fs from 'node:fs';
import * as zlib from 'node:zlib';
import AdmZip from 'adm-zip';

import { packagePartRelationships, pptxSlidePartNames } from '../../util/extract-office';
import { rasterImageSize, type RasterImageSize } from '../../util/raster-image-size';
import { childrenOf, formatOf, geometryLength, unwrapTree } from './pptx-contrast';

/**
 * Requester decision 2026-12-06: in every chart-and-photo retest run a photo
 * was stretched into a frame of another shape, including after the model had
 * read its pixel size. The OfficeCLI tree gives each picture's frame, crop and
 * relationship id but not its pixel size, so the check reads the image header
 * from the package and reports a stretched picture as a warning with the crop
 * that fills the frame and the size that keeps the visible image whole.
 */

// A visible image more than 3% wider or narrower than its frame.
const STRETCH_TOLERANCE = 0.03;
// The package is read into memory; larger decks keep the scan incomplete.
const MAX_PACKAGE_BYTES = 128 * 1024 * 1024;
const MAX_MEDIA_BYTES = 64 * 1024 * 1024;
const MAX_MEDIA_PARTS = 64;
// Image headers sit at the start of the file; only this much is inflated first.
const HEADER_BYTES = 512 * 1024;
const EMU_PER_CM = 360_000;

export interface PptxPictureAspectAudit {
  issues: Array<Record<string, unknown>>;
  /** False when the package, its slide list or some media could not be checked. */
  complete: boolean;
}

/** The package for the picture audit, or null when it is too large or unreadable. */
export async function readPptxPackage(file: string): Promise<AdmZip | null> {
  try {
    const stat = await fs.promises.stat(file);
    if (!stat.isFile() || stat.size > MAX_PACKAGE_BYTES) return null;
    return new AdmZip(await fs.promises.readFile(file));
  } catch {
    return null;
  }
}

/** Pixel size from the start of a media part, inflating the whole part only
 *  when its header lies beyond that start or it uses another compression. */
function mediaSize(entry: NonNullable<ReturnType<AdmZip['getEntry']>>): RasterImageSize | null {
  if (entry.isDirectory) return null;
  const method = entry.header.method;
  if (method === 0 || method === 8) {
    const start = entry.getCompressedData().subarray(0, HEADER_BYTES);
    const head = method === 0 ? start : zlib.inflateRawSync(start, { finishFlush: zlib.constants.Z_SYNC_FLUSH });
    const size = rasterImageSize(head);
    if (size || head.length >= entry.header.size) return size;
  }
  return rasterImageSize(entry.getData());
}

function cropEdges(value: unknown): [number, number, number, number] | null {
  if (value === undefined || value === null || value === '') return [0, 0, 0, 0];
  const edges = String(value).split(',').map((edge) => Number(edge.trim()));
  return edges.length === 4 && edges.every((edge) => Number.isFinite(edge) && edge >= 0)
    ? edges as [number, number, number, number] : null;
}

// Half-up rounding that floating-point noise cannot move off a .5 boundary.
const halfUp = (value: number, scale: number) => Math.round(value * scale + 1e-9) / scale;
const percent = (value: number) => String(halfUp(value, 10));
const centimeters = (emu: number) => `${halfUp(emu / EMU_PER_CM, 100)}cm`;
const proportion = (ratio: number) => halfUp(ratio, 100).toFixed(2);

export function auditPptxPictureAspect(rawTree: unknown, pkg: AdmZip | null): PptxPictureAspectAudit {
  const root = unwrapTree(rawTree);
  if (!root || !pkg) return { issues: [], complete: false };
  const slides = childrenOf(root).filter((node) => /^\/slide\[\d+\]$/.test(String(node.path ?? '')));
  let parts: string[];
  try {
    parts = pptxSlidePartNames(pkg);
  } catch {
    return { issues: [], complete: false };
  }
  // The tree numbers slides in presentation order; any other count means the
  // package list cannot be matched to the tree.
  if (parts.length !== slides.length) return { issues: [], complete: false };

  const sizes = new Map<string, RasterImageSize | null>();
  const issues: Array<Record<string, unknown>> = [];
  let complete = true;
  for (const slide of slides) {
    const pictures = childrenOf(slide).filter((node) => String(node.type ?? '').toLowerCase() === 'picture');
    if (!pictures.length) continue;
    const part = parts[Number(/^\/slide\[(\d+)\]$/.exec(String(slide.path))![1]) - 1];
    let rels: Map<string, string>;
    try {
      rels = part ? packagePartRelationships(pkg, part) : new Map();
    } catch {
      complete = false;
      continue;
    }
    for (const picture of pictures) {
      const format = formatOf(picture);
      const target = rels.get(String(format.relId ?? ''));
      if (!target) continue;
      let size = sizes.get(target);
      if (size === undefined) {
        if (sizes.size >= MAX_MEDIA_PARTS) { complete = false; continue; }
        try {
          const entry = pkg.getEntry(target);
          if (entry && entry.header.size > MAX_MEDIA_BYTES) {
            complete = false;
            size = null;
          } else {
            size = entry ? mediaSize(entry) : null;
          }
        } catch {
          size = null;
          complete = false;
        }
        sizes.set(target, size);
      }
      // Orientations 5-8 display the image turned by 90 degrees; leave those alone.
      if (!size || (size.orientation ?? 1) >= 5) continue;
      const crop = cropEdges(format.crop);
      const width = geometryLength(format.width);
      const height = geometryLength(format.height);
      if (!crop || !(width > 0) || !(height > 0)) continue;
      const [left, top, right, bottom] = crop;
      const keptWidth = 1 - (left + right) / 100;
      const keptHeight = 1 - (top + bottom) / 100;
      if (!(keptWidth > 0) || !(keptHeight > 0)) continue;
      const visibleWidth = size.width * keptWidth;
      const visibleHeight = size.height * keptHeight;
      const imageRatio = visibleWidth / visibleHeight;
      const frameRatio = width / height;
      const stretch = imageRatio / frameRatio;
      if (Math.max(stretch, 1 / stretch) - 1 <= STRETCH_TOLERANCE) continue;

      let suggested: number[];
      let resize: string;
      if (imageRatio > frameRatio) {
        const extra = (keptWidth - (frameRatio * size.height * keptHeight) / size.width) * 50;
        suggested = [left + extra, top, right + extra, bottom];
        resize = `height to ${centimeters(width / imageRatio)}`;
      } else {
        const extra = (keptHeight - (size.width * keptWidth) / (frameRatio * size.height)) * 50;
        suggested = [left, top + extra, right, bottom + extra];
        resize = `width to ${centimeters(height * imageRatio)}`;
      }
      const suggestedCrop = suggested.map(percent).join(',');
      issues.push({
        id: `ORKAS_PICTURE_ASPECT_${issues.length + 1}`,
        type: 'format',
        subtype: 'picture_stretched',
        severity: 'warning',
        path: String(picture.path),
        message: `The picture is stretched: the visible image is ${Math.round(visibleWidth)}x${Math.round(visibleHeight)} px `
          + `(${proportion(imageRatio)}:1) but the frame is ${centimeters(width)} x ${centimeters(height)} `
          + `(${proportion(frameRatio)}:1). To fill the frame without distortion, set its crop to "${suggestedCrop}" `
          + `(left, top, right, bottom %); to keep the visible image whole, set its ${resize} instead.`,
        image_pixels: `${size.width}x${size.height}`,
        suggested_crop: suggestedCrop,
      });
    }
  }
  return { issues, complete };
}
