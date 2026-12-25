/**
 * Poly Haven skies (HDRIs) and surface textures for VideoStudio's Blender shots.
 *
 * Poly Haven's assets are CC0. Its live API is free for any use, commercial included, on two
 * conditions (Terms of Service 2.4 and 2.5, read 2026-12-12): every request names the app in
 * its User-Agent, and the user is told the content comes from Poly Haven. Search reads the
 * public asset list here, with no Orkas account; files come only from Poly Haven's own hosts
 * and must match the md5 the API lists. An import takes only an id from a search saved in this
 * production, as stock does, and lands in media/polyhaven/<asset>/ for a scene script to use.
 * These are Blender inputs, not timeline media, so assets.json does not list them.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import { createLogger } from '../logger';
import { writeBytesAtomic } from '../storage';
import { composeAbortSignal } from '../util/abort';
import { logErrorSummary } from '../util/log-redact';
import { isPathAllowed } from '../util/path-sandbox';
import { AssetDownloadLimitError, downloadBinaryWithProxyPolicy } from '../util/proxy-dispatcher';
import { encodeImage } from '../util/sharp-runtime';
import { writeFrameContactSheet } from './video_studio_qa';

const log = createLogger('video-polyhaven');

export const POLYHAVEN_KINDS = ['hdri', 'texture'] as const;
export const POLYHAVEN_RESOLUTIONS = ['1k', '2k', '4k', '8k'] as const;
export type PolyHavenKind = typeof POLYHAVEN_KINDS[number];
export type PolyHavenResolution = typeof POLYHAVEN_RESOLUTIONS[number];
/** 4k lights a shot and reflects well; a sky seen behind the subject wants 8k. */
export const POLYHAVEN_DEFAULT_RESOLUTION: Record<PolyHavenKind, PolyHavenResolution> = { hdri: '4k', texture: '2k' };
export const POLYHAVEN_SOURCE = 'Poly Haven';
export const POLYHAVEN_LICENSE = 'CC0';

const USER_AGENT = 'OrkasVideoStudio/1.0 (https://orkas.ai/)';
const API_HOST = 'api.polyhaven.com';
const FILE_HOST = 'dl.polyhaven.org';
const PREVIEW_HOST = 'cdn.polyhaven.com';
const LIST_TYPE: Record<PolyHavenKind, string> = { hdri: 'hdris', texture: 'textures' };
const LIST_TTL_MS = 6 * 60 * 60_000;
const MAX_LIST_BYTES = 8 * 1024 * 1024;
const MAX_FILES_BYTES = 1024 * 1024;
const MAX_FILE_BYTES = 150 * 1024 * 1024;
const MAX_PREVIEW_BYTES = 2 * 1024 * 1024;
const PREVIEW_BUDGET_MS = 45_000;
const PREVIEW_CONCURRENCY = 4;
const IMPORT_BUDGET_MS = 15 * 60_000;
/** Each API call and each file transfer also has its own limit inside the import budget. */
const API_TIMEOUT_MS = 60_000;
const FILE_TIMEOUT_MS = 10 * 60_000;
const MAX_SAVED = 120;
const KEPT_SHEETS = 5;
const SLUG = /^[a-z0-9][a-z0-9_-]{0,95}$/;
const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,159}$/;

export type PolyHavenErrorCode = 'E_STOCK_UNAVAILABLE' | 'E_STOCK_UNKNOWN_ID' | 'E_STOCK_IMPORT_FAILED' | 'E_STOCK_CANCELLED';

export class PolyHavenError extends Error {
  constructor(readonly code: PolyHavenErrorCode, message: string, readonly imported: PolyHavenImported[] = []) {
    super(message);
    this.name = 'PolyHavenError';
  }
}

const UNAVAILABLE = 'Poly Haven is unavailable right now. Light the shot with kit.studio or the world colour instead.';

export type PolyHavenCandidate = {
  id: string;
  kind: PolyHavenKind;
  name: string;
  description?: string;
  categories: string[];
  /** A texture's real width and height in metres. */
  size_m?: [number, number];
  preview_url?: string;
};

export type PolyHavenImported = {
  id: string;
  kind: PolyHavenKind;
  folder: string;
  files: string[];
  resolution: PolyHavenResolution;
  /** The kit call that uses it in a scene script. */
  use: string;
  size_m?: [number, number];
  source: typeof POLYHAVEN_SOURCE;
  license: typeof POLYHAVEN_LICENSE;
};

type ListEntry = {
  name?: unknown;
  categories?: unknown;
  tags?: unknown;
  description?: unknown;
  category?: unknown;
  attributes?: unknown;
  dimensions?: unknown;
  download_count?: unknown;
  thumbnail_url?: unknown;
};

const lists = new Map<PolyHavenKind, { at: number; entries: Record<string, ListEntry> }>();

/** Forget the cached asset lists. Tests only. */
export function resetPolyHavenCache(): void {
  lists.clear();
}

function onHost(raw: unknown, host: string): string | undefined {
  if (typeof raw !== 'string') return undefined;
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' && url.hostname === host && !url.username && !url.password ? url.href : undefined;
  } catch {
    return undefined;
  }
}

async function fetchJson(url: string, maxBytes: number, signal: AbortSignal | undefined): Promise<unknown> {
  const call = composeAbortSignal(signal, API_TIMEOUT_MS, 'Poly Haven API call timed out.');
  try {
    const { body } = await downloadBinaryWithProxyPolicy(url, {
      label: 'poly haven api',
      headers: { 'User-Agent': USER_AGENT },
      maxBytes,
      retries: 1,
      signal: call.signal,
      validateRedirectUrl: (next) => next.protocol === 'https:' && next.hostname === API_HOST,
    });
    return JSON.parse(body.toString('utf8')) as unknown;
  } finally {
    call.cleanup();
  }
}

async function assetList(kind: PolyHavenKind, signal?: AbortSignal): Promise<Record<string, ListEntry>> {
  const cached = lists.get(kind);
  if (cached && Date.now() - cached.at < LIST_TTL_MS) return cached.entries;
  const raw = await fetchJson(`https://${API_HOST}/assets?t=${LIST_TYPE[kind]}`, MAX_LIST_BYTES, signal);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('poly haven list is not an object');
  const entries: Record<string, ListEntry> = {};
  for (const [slug, entry] of Object.entries(raw as Record<string, unknown>)) {
    if (SLUG.test(slug) && entry && typeof entry === 'object') entries[slug] = entry as ListEntry;
  }
  lists.set(kind, { at: Date.now(), entries });
  return entries;
}

const FILLER = new Set(('a an the and or of in on at to for with by from into over under near is are this that these '
  + 'some any very free hdri hdris texture textures material materials map maps image images photo photos').split(' '));

/** The plain English words of a query or a field, plurals folded. */
export function polyHavenWords(text: string): string[] {
  const out: string[] = [];
  for (const raw of String(text || '').toLowerCase().match(/[a-z0-9]+/g) ?? []) {
    if (raw.length < 2 || FILLER.has(raw)) continue;
    const word = raw.length > 4 && raw.endsWith('ies') ? `${raw.slice(0, -3)}y`
      : raw.length > 3 && raw.endsWith('s') && !raw.endsWith('ss') ? raw.slice(0, -1) : raw;
    if (!out.includes(word)) out.push(word);
  }
  return out;
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function attributeText(value: unknown): string {
  if (!value || typeof value !== 'object') return '';
  return Object.values(value as Record<string, unknown>)
    .flatMap((item) => (Array.isArray(item) ? item : [item]))
    .filter((item): item is string => typeof item === 'string')
    .join(' ');
}

/** Tags and categories count most, then the name, then the description and attributes. */
function score(asked: readonly string[], slug: string, entry: ListEntry): number {
  const strong = new Set(polyHavenWords([...strings(entry.tags), ...strings(entry.categories)].join(' ')));
  const name = new Set(polyHavenWords(`${typeof entry.name === 'string' ? entry.name : ''} ${slug.replace(/_/g, ' ')}`));
  const weak = new Set(polyHavenWords([
    typeof entry.description === 'string' ? entry.description : '',
    typeof entry.category === 'string' ? entry.category : '',
    attributeText(entry.attributes),
  ].join(' ')));
  let total = 0;
  for (const word of asked) total += strong.has(word) ? 3 : name.has(word) ? 2 : weak.has(word) ? 1 : 0;
  return total;
}

function sizeMetres(value: unknown): [number, number] | undefined {
  if (!Array.isArray(value) || value.length < 2) return undefined;
  const [w, h] = value.map(Number);
  if (!(w > 0 && h > 0 && w < 1e7 && h < 1e7)) return undefined;
  return [Math.round(w / 10) / 100, Math.round(h / 10) / 100];
}

function candidateId(kind: PolyHavenKind, slug: string): string {
  return `polyhaven-${kind}-${slug}`;
}

export function isPolyHavenId(id: string): boolean {
  return /^polyhaven-(?:hdri|texture)-/.test(id);
}

/** Search Poly Haven's skies or textures for the words of `query`, best matches first. */
export async function searchPolyHaven(input: { kind: PolyHavenKind; query: string; count: number; signal?: AbortSignal }): Promise<PolyHavenCandidate[]> {
  let entries: Record<string, ListEntry>;
  try {
    entries = await assetList(input.kind, input.signal);
  } catch (err) {
    if (input.signal?.aborted) throw new PolyHavenError('E_STOCK_CANCELLED', 'The Poly Haven search was cancelled.');
    log.warn('poly haven list unavailable', { error: logErrorSummary(err) });
    throw new PolyHavenError('E_STOCK_UNAVAILABLE', UNAVAILABLE);
  }
  const asked = polyHavenWords(input.query);
  if (!asked.length) return [];
  return Object.entries(entries)
    .map(([slug, entry]) => ({ slug, entry, score: score(asked, slug, entry), popular: Number(entry.download_count) || 0 }))
    .filter((row) => row.score > 0)
    .sort((a, b) => b.score - a.score || b.popular - a.popular || a.slug.localeCompare(b.slug))
    .slice(0, input.count)
    .map(({ slug, entry }) => {
      const description = typeof entry.description === 'string' ? entry.description.trim().slice(0, 200) : '';
      const size = input.kind === 'texture' ? sizeMetres(entry.dimensions) : undefined;
      const preview = onHost(entry.thumbnail_url, PREVIEW_HOST);
      return {
        id: candidateId(input.kind, slug),
        kind: input.kind,
        name: typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim().slice(0, 80) : slug,
        ...(description ? { description } : {}),
        categories: strings(entry.categories).slice(0, 4),
        ...(size ? { size_m: size } : {}),
        ...(preview ? { preview_url: preview } : {}),
      };
    });
}

function cacheDir(productionDirAbs: string): string {
  return path.join(productionDirAbs, '.stock');
}

function savedPath(productionDirAbs: string): string {
  return path.join(cacheDir(productionDirAbs), 'polyhaven.json');
}

function requireInside(productionDirAbs: string, fileAbs: string): void {
  if (!isPathAllowed(fileAbs, [productionDirAbs])) throw new Error('poly haven path escapes the production');
}

function savedCandidate(raw: unknown): PolyHavenCandidate | null {
  if (!raw || typeof raw !== 'object') return null;
  const row = raw as Record<string, unknown>;
  if (row.kind !== 'hdri' && row.kind !== 'texture') return null;
  if (typeof row.id !== 'string' || typeof row.name !== 'string') return null;
  const slug = row.id.slice(`polyhaven-${row.kind}-`.length);
  if (row.id !== candidateId(row.kind, slug) || !SLUG.test(slug)) return null;
  const size = Array.isArray(row.size_m) && row.size_m.length === 2 && row.size_m.every((n) => typeof n === 'number' && n > 0)
    ? row.size_m as [number, number] : undefined;
  return { id: row.id, kind: row.kind, name: row.name, categories: strings(row.categories), ...(size ? { size_m: size } : {}) };
}

async function readSaved(productionDirAbs: string): Promise<PolyHavenCandidate[]> {
  requireInside(productionDirAbs, savedPath(productionDirAbs));
  const raw = await fs.readFile(savedPath(productionDirAbs), 'utf8').catch(() => '');
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as { results?: unknown };
    return Array.isArray(parsed.results) ? parsed.results.map(savedCandidate).filter((row): row is PolyHavenCandidate => !!row) : [];
  } catch {
    return [];
  }
}

/** Remember what a search found, so an import can take its ids. */
export async function savePolyHavenCandidates(productionDirAbs: string, results: readonly PolyHavenCandidate[]): Promise<void> {
  const fresh = new Set(results.map((row) => row.id));
  const kept = [...results, ...(await readSaved(productionDirAbs)).filter((row) => !fresh.has(row.id))].slice(0, MAX_SAVED);
  const target = savedPath(productionDirAbs);
  requireInside(productionDirAbs, target);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await writeBytesAtomic(target, Buffer.from(JSON.stringify({ results: kept }, null, 2)));
}

function isImageBytes(body: Buffer): boolean {
  return (body.length > 3 && body[0] === 0xff && body[1] === 0xd8 && body[2] === 0xff)
    || (body.length > 8 && body.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])))
    || (body.length > 12 && body.subarray(0, 4).toString('latin1') === 'RIFF' && body.subarray(8, 12).toString('latin1') === 'WEBP');
}

function isRadiance(body: Buffer): boolean {
  const head = body.subarray(0, 16).toString('latin1');
  return head.startsWith('#?RADIANCE') || head.startsWith('#?RGBE');
}

/** "3. Kloofendal 48d Partly Cloudy…": the result's place in the list and as much of its name as
 *  fits under a cell. */
function sheetLabel(position: number, name: string, cellWidth: number): string {
  const room = Math.floor(cellWidth / 8.5);
  const label = `${position}. ${name}`;
  return label.length <= room ? label : `${label.slice(0, room - 1).trimEnd()}…`;
}

/** One sheet of the results' thumbnails, labelled with their place in the list and name, for the
 *  model to choose from; null when none came. */
export async function writePolyHavenPreviewSheet(input: {
  productionDirAbs: string;
  kind: PolyHavenKind;
  results: readonly PolyHavenCandidate[];
  signal?: AbortSignal;
}): Promise<string | null> {
  const pictures = input.results.filter((row) => row.preview_url);
  if (!pictures.length) return null;
  const cell = input.kind === 'hdri' ? { thumbWidth: 320, thumbHeight: 240, columns: 4 } : { thumbWidth: 260, thumbHeight: 260, columns: 4 };
  const previews = path.join(cacheDir(input.productionDirAbs), 'previews');
  requireInside(input.productionDirAbs, previews);
  await fs.mkdir(previews, { recursive: true });
  const composed = composeAbortSignal(input.signal, PREVIEW_BUDGET_MS, 'Poly Haven previews timed out.');
  const samples: Array<{ label: string; time_seconds: number; path: string } | null> = new Array(pictures.length).fill(null);
  try {
    let next = 0;
    const worker = async () => {
      while (next < pictures.length && !composed.signal.aborted) {
        const index = next++;
        const row = pictures[index];
        const target = path.join(previews, `${row.id}.png`);
        try {
          requireInside(input.productionDirAbs, target);
          const stat = await fs.lstat(target).catch(() => null);
          if (stat && !stat.isFile()) await fs.rm(target, { force: true });
          if (!stat?.isFile() || stat.size === 0) {
            const { body } = await downloadBinaryWithProxyPolicy(row.preview_url!, {
              label: 'poly haven preview',
              publicAsset: true,
              signal: composed.signal,
              headers: { 'User-Agent': USER_AGENT },
              maxBytes: MAX_PREVIEW_BYTES,
              retries: 1,
              validateRedirectUrl: (url) => url.protocol === 'https:' && url.hostname === PREVIEW_HOST,
              validate: (bytes) => { if (!isImageBytes(bytes)) throw new Error('poly haven preview is not an image'); },
            });
            const { data } = await encodeImage(body, { format: 'png', resize: { width: 512, height: 512, fit: 'inside', withoutEnlargement: true }, failOn: 'error' });
            await writeBytesAtomic(target, data);
          }
          samples[index] = { label: sheetLabel(input.results.indexOf(row) + 1, row.name, cell.thumbWidth), time_seconds: 0, path: target };
        } catch (err) {
          if (!composed.signal.aborted) log.warn('poly haven preview unavailable', { error: logErrorSummary(err) });
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(PREVIEW_CONCURRENCY, pictures.length) }, worker));
  } finally {
    composed.cleanup();
  }
  const kept = samples.filter((sample): sample is NonNullable<typeof sample> => !!sample);
  if (!kept.length) return null;
  const sheets = path.join(cacheDir(input.productionDirAbs), 'sheets');
  requireInside(input.productionDirAbs, sheets);
  await fs.mkdir(sheets, { recursive: true });
  const dir = await fs.mkdtemp(path.join(sheets, `${Date.now()}-`));
  const sheet = await writeFrameContactSheet(dir, kept, { labelOnly: true, ...cell });
  const entries = await fs.readdir(sheets, { withFileTypes: true }).catch(() => []);
  const owned = entries.filter((entry) => entry.isDirectory() && /^\d+(?:-[A-Za-z0-9]{6})?$/.test(entry.name))
    .map((entry) => entry.name).sort((a, b) => Number(b.split('-')[0]) - Number(a.split('-')[0]) || b.localeCompare(a));
  for (const name of owned.slice(KEPT_SHEETS)) await fs.rm(path.join(sheets, name), { recursive: true, force: true }).catch(() => {});
  return sheet;
}

type ListedFile = { url: string; size?: number; md5: string };

function listedFile(raw: unknown): ListedFile | null {
  if (!raw || typeof raw !== 'object') return null;
  const row = raw as Record<string, unknown>;
  const url = onHost(row.url, FILE_HOST);
  if (!url || typeof row.md5 !== 'string' || !/^[0-9a-f]{32}$/.test(row.md5)) return null;
  const size = typeof row.size === 'number' && row.size > 0 ? row.size : undefined;
  return { url, md5: row.md5, ...(size ? { size } : {}) };
}

/** The file at `resolution`, or at the largest size below it the asset has. */
function pick(map: unknown, resolution: PolyHavenResolution, formats: readonly string[]): { file: ListedFile; resolution: PolyHavenResolution } | null {
  if (!map || typeof map !== 'object') return null;
  const sizes = POLYHAVEN_RESOLUTIONS.slice(0, POLYHAVEN_RESOLUTIONS.indexOf(resolution) + 1).reverse();
  for (const size of sizes) {
    const at = (map as Record<string, unknown>)[size];
    if (!at || typeof at !== 'object') continue;
    for (const format of formats) {
      const file = listedFile((at as Record<string, unknown>)[format]);
      if (file) return { file, resolution: size };
    }
  }
  return null;
}

/** Texture maps the kit reads, by the role it gives each. Normal maps are left out: the kit
 *  projects textures along the object's axes, which has no tangents for them, and bumps with
 *  the height map instead. */
const TEXTURE_MAPS: ReadonlyArray<{ role: string; key: string; formats: readonly string[]; required?: boolean }> = [
  { role: 'color', key: 'Diffuse', formats: ['jpg', 'png'], required: true },
  { role: 'roughness', key: 'Rough', formats: ['jpg', 'png'] },
  { role: 'height', key: 'Displacement', formats: ['png', 'jpg'] },
  { role: 'metallic', key: 'Metal', formats: ['jpg', 'png'] },
  { role: 'alpha', key: 'Mask', formats: ['png', 'jpg'] },
];

async function md5OfFile(fileAbs: string): Promise<string | null> {
  try {
    return createHash('md5').update(await fs.readFile(fileAbs)).digest('hex');
  } catch {
    return null;
  }
}

async function fetchFile(file: ListedFile, targetAbs: string, kind: 'radiance' | 'image', signal: AbortSignal): Promise<void> {
  if (await md5OfFile(targetAbs) === file.md5) return;
  if (file.size && file.size > MAX_FILE_BYTES) throw new Error('poly haven file is larger than the import limit');
  const transfer = composeAbortSignal(signal, FILE_TIMEOUT_MS, 'Poly Haven download timed out.');
  let body: Buffer;
  try {
    ({ body } = await downloadBinaryWithProxyPolicy(file.url, {
      label: 'poly haven download',
      publicAsset: true,
      knownBytes: file.size,
      signal: transfer.signal,
      headers: { 'User-Agent': USER_AGENT },
      maxBytes: MAX_FILE_BYTES,
      validateRedirectUrl: (url) => url.protocol === 'https:' && url.hostname === FILE_HOST,
      validate: (bytes) => {
        if (createHash('md5').update(bytes).digest('hex') !== file.md5) throw new Error('poly haven file does not match its md5');
        if (kind === 'radiance' ? !isRadiance(bytes) : !isImageBytes(bytes)) throw new Error(`poly haven file is not ${kind}`);
      },
    }));
  } finally {
    transfer.cleanup();
  }
  signal.throwIfAborted();
  await fs.mkdir(path.dirname(targetAbs), { recursive: true });
  await writeBytesAtomic(targetAbs, body);
}

function fileName(url: string): string {
  const name = decodeURIComponent(new URL(url).pathname.split('/').pop() ?? '');
  if (!FILE_NAME.test(name)) throw new Error('poly haven file name is not plain');
  return name;
}

/**
 * Download chosen skies and textures into media/polyhaven/<asset>/ with a polyhaven.json the
 * kit reads. Every id is checked before anything is downloaded; a file already there with the
 * listed md5 is kept. A failure keeps what was imported before it.
 */
export async function importPolyHaven(input: {
  productionDirAbs: string;
  ids: readonly string[];
  resolution?: PolyHavenResolution;
  signal?: AbortSignal;
}): Promise<PolyHavenImported[]> {
  const saved = new Map((await readSaved(input.productionDirAbs)).map((row) => [row.id, row]));
  const unknown = input.ids.filter((id) => !saved.has(id));
  if (unknown.length) {
    throw new PolyHavenError('E_STOCK_UNKNOWN_ID', `These ids are not from a stock.search in this production: ${unknown.join(', ')}. Import ids from a search result.`);
  }
  const composed = composeAbortSignal(input.signal, IMPORT_BUDGET_MS, 'Poly Haven import timed out.');
  const imported: PolyHavenImported[] = [];
  try {
    for (const id of [...new Set(input.ids)]) {
      const row = saved.get(id)!;
      const slug = id.slice(`polyhaven-${row.kind}-`.length);
      const asked = input.resolution ?? POLYHAVEN_DEFAULT_RESOLUTION[row.kind];
      const folderAbs = path.join(input.productionDirAbs, 'media', 'polyhaven', slug);
      requireInside(input.productionDirAbs, folderAbs);
      try {
        composed.signal.throwIfAborted();
        const listing = await fetchJson(`https://${API_HOST}/files/${slug}`, MAX_FILES_BYTES, composed.signal) as Record<string, unknown>;
        const chosen: Array<{ role: string; file: ListedFile; resolution: PolyHavenResolution }> = [];
        if (row.kind === 'hdri') {
          const sky = pick(listing?.hdri, asked, ['hdr']);
          if (!sky) throw new Error('poly haven lists no hdr file');
          chosen.push({ role: 'sky', ...sky });
        } else {
          for (const map of TEXTURE_MAPS) {
            const found = pick(listing?.[map.key], asked, map.formats);
            if (found) chosen.push({ role: map.role, ...found });
            else if (map.required) throw new Error('poly haven lists no colour map');
          }
        }
        const maps: Record<string, string> = {};
        for (const item of chosen) {
          const name = fileName(item.file.url);
          const target = path.join(folderAbs, name);
          requireInside(input.productionDirAbs, target);
          await fetchFile(item.file, target, item.role === 'sky' ? 'radiance' : 'image', composed.signal);
          maps[item.role] = name;
        }
        const resolution = chosen[0].resolution;
        const record = {
          id: slug,
          kind: row.kind,
          name: row.name,
          resolution,
          ...(row.size_m ? { size_m: row.size_m } : {}),
          maps,
          source: POLYHAVEN_SOURCE,
          license: POLYHAVEN_LICENSE,
          page_url: `https://polyhaven.com/a/${slug}`,
        };
        await writeBytesAtomic(path.join(folderAbs, 'polyhaven.json'), Buffer.from(JSON.stringify(record, null, 2)));
        const folder = path.relative(input.productionDirAbs, folderAbs).split(path.sep).join('/');
        imported.push({
          id,
          kind: row.kind,
          folder,
          files: Object.values(maps).map((name) => `${folder}/${name}`),
          resolution,
          use: row.kind === 'hdri' ? `kit.sky("${folder}/${maps.sky}")` : `kit.surface("${folder}")`,
          ...(row.size_m ? { size_m: row.size_m } : {}),
          source: POLYHAVEN_SOURCE,
          license: POLYHAVEN_LICENSE,
        });
      } catch (err) {
        if (input.signal?.aborted) {
          throw new PolyHavenError('E_STOCK_CANCELLED', 'The Poly Haven import was cancelled. Files already imported remain.', imported);
        }
        if (err instanceof AssetDownloadLimitError) throw new PolyHavenError('E_STOCK_IMPORT_FAILED', err.message, imported);
        log.warn('poly haven import failed', { error: logErrorSummary(err) });
        throw new PolyHavenError('E_STOCK_IMPORT_FAILED', 'A Poly Haven file could not be downloaded. Files already imported remain; import it again, pick another result, or carry on without it.', imported);
      }
    }
  } finally {
    composed.cleanup();
  }
  return imported;
}
