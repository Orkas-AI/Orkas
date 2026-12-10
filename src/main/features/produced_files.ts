/**
 * Order user-facing files for a completed assistant message. Explicit
 * declarations own membership and order. Without a declaration, format
 * priority orders the eligible files, which may include editable sources.
 */

import * as path from 'node:path';

const PROCESS_DIR_NAMES = new Set([
  '.cache', '.tmp', '.temp',
  'cache', 'caches',
  'intermediate', 'intermediates',
  'logs',
  'scratch',
  'temp', 'tmp',
  'thumbs', 'thumbnails',
  'work', 'working',
]);

const PROCESS_EXTS = new Set([
  'bak', 'log', 'map', 'pyc', 'temp', 'tmp',
]);

const PROCESS_EXACT_NAMES = new Set([
  '.ds_store',
  '.orkas-output-types.json',
  'debug.log',
  'manifest.json',
  'metadata.json',
]);

const EXPORTED_DOCUMENT_EXTS = new Set([
  'csv', 'doc', 'docx', 'key', 'numbers', 'pages', 'pdf',
  'ppt', 'pptx', 'xls', 'xlsx', 'zip',
]);
const VIDEO_EXTS = new Set(['m4v', 'mov', 'mp4', 'webm']);
const VIDEO_COMPANION_EXTS = new Set(['srt', 'vtt']);
const AUDIO_EXTS = new Set(['aac', 'flac', 'm4a', 'mp3', 'ogg', 'wav']);
const HTML_EXTS = new Set(['htm', 'html']);
const IMAGE_EXTS = new Set(['gif', 'jpeg', 'jpg', 'png', 'svg', 'webp']);
const FORMAT_ORDER = [EXPORTED_DOCUMENT_EXTS, VIDEO_EXTS, HTML_EXTS, AUDIO_EXTS, IMAGE_EXTS];

type ProducedCandidate = {
  path: string;
  ext: string;
};

function pathSegments(input: string): string[] {
  return String(input || '').split(/[\\/]/).filter(Boolean);
}

function extensionOf(input: string): string {
  return path.extname(input).slice(1).toLowerCase();
}

function isObviousProcessFile(input: string): boolean {
  const segments = pathSegments(input);
  if (!segments.length) return true;
  const base = segments[segments.length - 1].toLowerCase();
  // Only inspect the immediate parent. Absolute paths may legitimately live
  // below a user folder named `work` or `temp`; treating every ancestor as a
  // process hint would hide all outputs in that workspace.
  const parent = (segments[segments.length - 2] || '').toLowerCase();
  if (PROCESS_DIR_NAMES.has(parent)) return true;
  if (PROCESS_EXACT_NAMES.has(base)) return true;
  if (PROCESS_EXTS.has(extensionOf(base))) return true;
  return /(?:^|[-_.])(?:debug|preview|thumb|thumbnail|trace)(?=[-_.]|$)/i.test(base);
}

function uniqueCandidates(paths: Iterable<string>): ProducedCandidate[] {
  const out: ProducedCandidate[] = [];
  const seen = new Set<string>();
  for (const raw of paths) {
    const value = typeof raw === 'string' ? raw.trim() : '';
    if (!value || seen.has(value) || isObviousProcessFile(value)) continue;
    seen.add(value);
    out.push({ path: value, ext: extensionOf(value) });
  }
  return out;
}

/**
 * Keep the first format group for output finalization. Showing a file in the
 * footer also makes it reachable through task files without declaring that
 * its bytes may be rewritten by a finalizer.
 */
export function selectProducedFilePresentation(
  paths: Iterable<string>,
  explicitlyPublished?: Iterable<string>,
): { files: string[]; primary: string[] } {
  const allPaths: string[] = [];
  const available = new Set<string>();
  for (const raw of paths) {
    const value = typeof raw === 'string' ? raw.trim() : '';
    if (!value || available.has(value)) continue;
    available.add(value);
    allPaths.push(value);
  }
  if (explicitlyPublished !== undefined) {
    const explicit: string[] = [];
    const explicitSeen = new Set<string>();
    for (const raw of explicitlyPublished) {
      const value = typeof raw === 'string' ? raw.trim() : '';
      if (!value || explicitSeen.has(value) || !available.has(value)) continue;
      explicitSeen.add(value);
      explicit.push(value);
    }
    // An explicit empty declaration is meaningful: the turn created working
    // files but has no file deliverable that belongs in the message footer.
    return { files: explicit, primary: explicit };
  }

  const candidates = uniqueCandidates(allPaths);
  const hasVideo = candidates.some(item => VIDEO_EXTS.has(item.ext));
  const buckets = Array.from({ length: FORMAT_ORDER.length + 1 }, (): string[] => []);
  for (const item of candidates) {
    const formats = hasVideo && VIDEO_COMPANION_EXTS.has(item.ext) ? VIDEO_EXTS
      : FORMAT_ORDER.find(exts => exts.has(item.ext));
    buckets[formats ? FORMAT_ORDER.indexOf(formats) : FORMAT_ORDER.length].push(item.path);
  }
  return { files: buckets.flat(), primary: buckets.find(bucket => bucket.length) ?? [] };
}

export function selectVisibleProducedFiles(paths: Iterable<string>, explicitlyPublished?: Iterable<string>): string[] {
  return selectProducedFilePresentation(paths, explicitlyPublished).files;
}
