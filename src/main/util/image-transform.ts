/**
 * Shared image preprocessing utilities for main/.
 *
 * Preserve color in model inputs while bounding image dimensions and JPEG
 * quality. User feedback only compresses upload payloads when useful.
 */
import { encodeImagePreview } from './sharp-runtime';

export interface ImageTransformOpts {
  /** Long-edge pixel cap. Default 1024. */
  maxDim?: number;
  /** JPEG quality 1-100. Default 70. */
  quality?: number;
}

export interface ImageTransformResult {
  buf: Buffer;
  mimeType: 'image/jpeg';
  width: number;
  height: number;
}

export interface ImagePreviewResult extends ImageTransformResult {
  /** Source pixel dimensions after applying image orientation, before scaling. */
  sourceWidth: number;
  sourceHeight: number;
}

/** Canonical Library/KB image-indexing transform. Production extraction and
 * its live model regression share this object so fidelity cannot drift. */
export const LIBRARY_IMAGE_TRANSFORM_OPTIONS: Readonly<Required<ImageTransformOpts>> = Object.freeze({
  maxDim: 1024,
  quality: 70,
});

export interface FeedbackImageTransformOpts {
  fileName?: string;
  mimeType?: string;
  maxBytes?: number;
  maxDim?: number;
  /** Default 0: attempt compression even for small feedback images. */
  compressTriggerBytes?: number;
}

export type FeedbackImageMimeType = 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp';

export interface FeedbackImageTransformResult {
  buf: Buffer;
  mimeType: FeedbackImageMimeType;
  fileName: string;
  width?: number;
  height?: number;
  compressed: boolean;
}

const FEEDBACK_DEFAULT_MAX_BYTES = 5 * 1024 * 1024;
const FEEDBACK_DEFAULT_MAX_DIM = 1920;
const FEEDBACK_JPEG_CONFIGS = [
  { maxDim: 1920, quality: 82 },
  { maxDim: 1920, quality: 72 },
  { maxDim: 1600, quality: 72 },
  { maxDim: 1600, quality: 62 },
  { maxDim: 1280, quality: 62 },
  { maxDim: 1280, quality: 52 },
  { maxDim: 1024, quality: 48 },
  { maxDim: 800, quality: 42 },
];

let _jimpPromise: Promise<any> | null = null;
function loadJimp(): Promise<any> {
  if (!_jimpPromise) _jimpPromise = import('jimp' as any).then((m: any) => m.Jimp ?? m.default?.Jimp ?? m.default);
  return _jimpPromise;
}

function hasAvifBrand(buf: Buffer): boolean {
  if (buf.length < 16 || buf.toString('ascii', 4, 8) !== 'ftyp') return false;
  // Inspect only the bounded file-type box, never search compressed image data.
  const end = Math.min(buf.readUInt32BE(0), buf.length, 256);
  for (let offset = 8; offset + 4 <= end; offset += 4) {
    if (offset === 12) continue; // minor version, not a compatible brand
    const brand = buf.toString('ascii', offset, offset + 4);
    if (brand === 'avif' || brand === 'avis') return true;
  }
  return false;
}

function flattenAlphaOnWhite(Jimp: any, img: any): { image: any; flattened: boolean } {
  if (typeof img.hasAlpha !== 'function' || !img.hasAlpha()) {
    return { image: img, flattened: false };
  }
  const background: any = new Jimp({
    width: img.bitmap.width,
    height: img.bitmap.height,
    color: 0xFFFFFFFF,
  });
  background.composite(img, 0, 0);
  return { image: background, flattened: true };
}

export async function toCompressedJpeg(
  buf: Buffer,
  opts: ImageTransformOpts = {},
): Promise<ImagePreviewResult> {
  if (!buf || !(buf instanceof Buffer) || buf.length === 0) {
    throw new Error('toCompressedJpeg: empty or invalid buffer');
  }
  const maxDim = Math.max(64, opts.maxDim ?? 1024);
  const quality = Math.min(100, Math.max(1, opts.quality ?? 70));

  // Jimp cannot decode WebP/AVIF. Route by content, including mislabeled files,
  // through the existing isolated worker for a single bounded JPEG conversion.
  if ((buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') || hasAvifBrand(buf)) {
    const { data, info, sourceWidth, sourceHeight } = await encodeImagePreview(buf, {
      maxDim: Math.trunc(maxDim), quality: Math.round(quality),
    });
    return { buf: data, mimeType: 'image/jpeg', sourceWidth, sourceHeight, width: info.width, height: info.height };
  }

  const Jimp: any = await loadJimp();
  let img: any = await Jimp.read(buf);
  const { width: sourceWidth, height: sourceHeight } = img.bitmap;

  // JPEG has no alpha channel. Encoding a transparent PNG/WebP directly lets
  // the codec replace transparent pixels with black, which can hide the common
  // case of black text drawn on a transparent canvas. Flatten onto white first
  // so the model sees the same document-like image users see in the UI.
  img = flattenAlphaOnWhite(Jimp, img).image;

  // Only downscale if either dim exceeds maxDim. scaleToFit preserves aspect.
  if (img.bitmap.width > maxDim || img.bitmap.height > maxDim) {
    img.scaleToFit({ w: maxDim, h: maxDim });
  }

  const out: Buffer = await img.getBuffer('image/jpeg', { quality });
  return {
    buf: out,
    mimeType: 'image/jpeg',
    sourceWidth,
    sourceHeight,
    width: img.bitmap.width,
    height: img.bitmap.height,
  };
}

/**
 * OCR engines commonly discard an alpha channel without compositing it,
 * turning transparent black-text documents into solid black images. Return a
 * white-backed JPEG only when the source actually contains transparency;
 * opaque inputs return null so callers avoid an unnecessary re-encode.
 */
export async function flattenTransparentImageToJpeg(
  buf: Buffer,
  opts: Pick<ImageTransformOpts, 'quality'> = {},
): Promise<ImageTransformResult | null> {
  if (!buf || !(buf instanceof Buffer) || buf.length === 0) {
    throw new Error('flattenTransparentImageToJpeg: empty or invalid buffer');
  }
  const quality = Math.min(100, Math.max(1, opts.quality ?? 90));
  const Jimp: any = await loadJimp();
  const source: any = await Jimp.read(buf);
  const flattened = flattenAlphaOnWhite(Jimp, source);
  if (!flattened.flattened) return null;
  const out: Buffer = await flattened.image.getBuffer('image/jpeg', { quality });
  return {
    buf: out,
    mimeType: 'image/jpeg',
    width: flattened.image.bitmap.width,
    height: flattened.image.bitmap.height,
  };
}

export async function prepareFeedbackUploadImage(
  buf: Buffer,
  opts: FeedbackImageTransformOpts = {},
): Promise<FeedbackImageTransformResult> {
  if (!buf || !(buf instanceof Buffer) || buf.length === 0) {
    throw new Error('prepareFeedbackUploadImage: empty or invalid buffer');
  }

  const maxBytes = Math.max(1, opts.maxBytes ?? FEEDBACK_DEFAULT_MAX_BYTES);
  const maxDim = Math.max(64, opts.maxDim ?? FEEDBACK_DEFAULT_MAX_DIM);
  const compressTriggerBytes = Math.max(0, opts.compressTriggerBytes ?? 0);
  const originalMime = feedbackImageMime(opts.mimeType, opts.fileName);
  const originalName = normalizeFileName(opts.fileName || `image${extForMime(originalMime)}`);

  if (originalMime === 'image/gif') {
    if (buf.length > maxBytes) throw imageTooLargeError();
    return {
      buf,
      mimeType: originalMime,
      fileName: ensureFileExt(originalName, extForMime(originalMime)),
      compressed: false,
    };
  }

  const Jimp: any = await loadJimp();
  let img: any;
  try {
    img = await Jimp.read(buf);
  } catch {
    if (buf.length <= maxBytes) {
      return {
        buf,
        mimeType: originalMime,
        fileName: ensureFileExt(originalName, extForMime(originalMime)),
        compressed: false,
      };
    }
    throw imageTooLargeError();
  }

  const originalWidth = img.bitmap.width;
  const originalHeight = img.bitmap.height;
  const shouldCompress = buf.length > compressTriggerBytes || Math.max(originalWidth, originalHeight) > maxDim;
  if (!shouldCompress) {
    if (buf.length > maxBytes) throw imageTooLargeError();
    return {
      buf,
      mimeType: originalMime,
      fileName: ensureFileExt(originalName, extForMime(originalMime)),
      width: originalWidth,
      height: originalHeight,
      compressed: false,
    };
  }

  // JPEG cannot preserve alpha; keep transparent screenshots readable.
  img = flattenAlphaOnWhite(Jimp, img).image;

  let best: ImageTransformResult | null = null;
  for (const cfg of FEEDBACK_JPEG_CONFIGS) {
    const candidateMaxDim = Math.min(maxDim, cfg.maxDim);
    const work = img.clone();
    if (work.bitmap.width > candidateMaxDim || work.bitmap.height > candidateMaxDim) {
      work.scaleToFit({ w: candidateMaxDim, h: candidateMaxDim });
    }
    const out: Buffer = await work.getBuffer('image/jpeg', { quality: cfg.quality });
    const candidate: ImageTransformResult = {
      buf: out,
      mimeType: 'image/jpeg',
      width: work.bitmap.width,
      height: work.bitmap.height,
    };
    if (!best || candidate.buf.length < best.buf.length) best = candidate;
    if (candidate.buf.length <= maxBytes && (buf.length > maxBytes || candidate.buf.length < buf.length)) {
      return feedbackJpegResult(candidate, originalName);
    }
  }

  if (buf.length <= maxBytes) {
    return {
      buf,
      mimeType: originalMime,
      fileName: ensureFileExt(originalName, extForMime(originalMime)),
      width: originalWidth,
      height: originalHeight,
      compressed: false,
    };
  }
  if (best && best.buf.length <= maxBytes) {
    return feedbackJpegResult(best, originalName);
  }
  throw imageTooLargeError();
}

function feedbackJpegResult(result: ImageTransformResult, originalName: string): FeedbackImageTransformResult {
  return {
    ...result,
    fileName: replaceFileExt(originalName, '.jpg'),
    compressed: true,
  };
}

function feedbackImageMime(mimeType?: string, fileName?: string): FeedbackImageMimeType {
  const mt = String(mimeType || '').split(';')[0].trim().toLowerCase();
  if (mt === 'image/jpg' || mt === 'image/jpeg') return 'image/jpeg';
  if (mt === 'image/png') return 'image/png';
  if (mt === 'image/gif') return 'image/gif';
  if (mt === 'image/webp') return 'image/webp';

  const name = String(fileName || '').toLowerCase();
  if (name.endsWith('.png')) return 'image/png';
  if (name.endsWith('.gif')) return 'image/gif';
  if (name.endsWith('.webp')) return 'image/webp';
  return 'image/jpeg';
}

function extForMime(mimeType: FeedbackImageMimeType): string {
  if (mimeType === 'image/png') return '.png';
  if (mimeType === 'image/gif') return '.gif';
  if (mimeType === 'image/webp') return '.webp';
  return '.jpg';
}

function normalizeFileName(fileName: string): string {
  const clean = String(fileName || 'image').replace(/[\\/]/g, '_').trim();
  return clean || 'image';
}

function replaceFileExt(fileName: string, ext: string): string {
  const clean = normalizeFileName(fileName);
  const base = clean.replace(/\.[^.]*$/, '') || 'image';
  return `${base}${ext}`;
}

function ensureFileExt(fileName: string, ext: string): string {
  return /\.[^.]+$/.test(fileName) ? fileName : `${fileName}${ext}`;
}

function imageTooLargeError(): Error & { code: string } {
  const err = new Error('image too large') as Error & { code: string };
  err.code = 'image_too_large';
  return err;
}
