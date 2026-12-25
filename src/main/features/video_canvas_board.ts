/** Desktop projection of a published direction revision. The renderer never loads
 * project HTML as app code or receives model files and production commands. */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { z } from 'zod';
import { isPathAllowed } from '../util/path-sandbox';
import { readDirectionSnapshot } from './video_shot_plan';
import { aspectPattern } from './video_storyboard_view';
import type { VideoCanvasScene } from './video_canvas';
import type { EditableVideoManifest } from './video_timeline';
import { deliveredFromCurrentText } from './video_timeline_render';
import type { VideoVersion } from './video_timeline_ship';

const id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/);
const words = z.string().max(1600);
const color = z.string().regex(/^#[0-9a-f]{6}$/i);
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const cut = z.string().regex(/^v[1-9]\d{0,15}$/);
const frame = z.number().int().min(0).max(72000);
const style = z.object({ name: words.optional(), brief: words, palette: z.array(color).length(3).optional() });
const summary = z.object({
  title: words, number: z.number().int().positive(), next: z.enum(['review','produce','document']),
  output: z.enum(['video','script','storyboard']), aspect: z.string().regex(aspectPattern),
  fps: z.number().int().min(1).max(120), look: id,
  looks: z.array(z.object({ id, name: words.optional(), palette: z.array(color).min(2).max(5), light: words })).max(4),
  subjects: z.array(z.object({ id, asset: id.optional(), look: words, kind: z.enum(['character','place','product']) })).max(100),
  shots: z.array(z.object({
    id, frames: frame.positive(), action: words, purpose: words.optional(), subjects: z.array(id).max(100),
    locked: z.boolean().optional(), redo: z.boolean().optional(), style: style.optional(),
    source: id.optional(), still: id.optional(), framing: z.object({ asset: id, frame }).optional(),
  })).min(1).max(300),
  delivery: z.object({ id: cut, sha256: digest, duration: z.number().positive() }).optional(),
  history: z.array(z.object({ id: cut, number: z.number().int(), video: id.nullable(), sha256: digest })).max(100).optional(),
});
const lens = z.object({
  engine: id, preferred: id, light: z.number(), roughness: z.number().nullable(), metal: z.number().nullable(),
  samples: z.number(), fov: z.number(), pitch: z.number(), distance: z.number(), orbit: z.number(), spin: z.number(),
}).partial();
const fields = z.object({
  id, camera: words, start: words, end: words, line: words, screen: words, sound: words, scene: words,
  bridge: words, feedback: words, voice: words, prompt_override: words, accept: words, join: id, need: id,
  carry: id, cue_in: frame, cue_out: frame, transition_frames: frame, scene3d: lens,
}).partial();
const creative = z.object({
  goal: words, audience: words, concept: words, story: words, art: words, music: words,
  voice: words, materials: words, edit: words, notes: words,
}).partial();
const review = z.object({
  shots: z.array(z.object({
    id, prompt: z.string().max(32000).optional(), transition_frames: frame.optional(), zoom: z.array(z.number()).max(2).optional(),
  })).max(300),
  findings: z.array(z.object({ message: words.optional(), fix: words.optional(), shot: id.optional() })).max(900).optional(),
});
type TimelineDifference = {
  at?: number; field: 'fps' | 'aspect' | 'id' | 'frames' | 'screen' | 'line' | 'source'; plan: string; timeline: string;
};
export type CanvasBoard = z.infer<typeof summary> & {
  revision: string; page: string; timeline: boolean; drift: boolean; outdated: boolean; direct: boolean;
  packageVersion?: string;
  /** The user has to confirm this storyboard before the video is first made. */
  confirm?: boolean;
  previewVersion?: string;
  differences?: TimelineDifference[];
};

const packaged = summary.extend({ production: z.object({}), approvedAt: z.string(), handoff: z.literal(true) });

// Pin an approved plan before rendering. Direct edits have no timeline owner.
export function canvasDeliveryPlan(data: unknown, video: string) {
  const parsed = packaged.safeParse(data);
  if (!parsed.success) return;
  const { delivery, history, shots, output, next, approvedAt, number } = parsed.data;
  if (output !== 'video' || next !== 'produce' || shots.some(s => s.redo) || !Number.isFinite(Date.parse(approvedAt))) return;
  const last = history?.at(-1);
  if (last && last.video !== video) return;
  if (delivery ? !last || delivery.id !== last.id || delivery.sha256 !== last.sha256 : last && last.number >= number) return;
  return parsed.data;
}

export function canvasDeliveryTarget(data: unknown, video: string, versions: VideoVersion[]) {
  const plan = canvasDeliveryPlan(data, video);
  if (!plan) return;
  const last = plan.history?.at(-1);
  const latest = [...versions].reverse().find(row => row.video_id === video);
  if (!latest || !cut.safeParse(latest.id).success || !digest.safeParse(latest.sha256).success ||
      plan.history?.some(item => item.id === latest.id) || !(Date.parse(latest.shipped_at) >= Date.parse(plan.approvedAt)) ||
      (last && !versions.some(row => row.id === last.id && row.video_id === video && row.sha256 === last.sha256))) return;
  return latest;
}

// Upgraded projects can be shown as up to date without a receipt. Only an
// actual render and shipment of these bytes can justify a new binding.
export async function canvasDeliveryReceipt(root: string, video: string, target: VideoVersion) {
  const receipt = path.join(root, 'videos', video, '.last-render.json');
  if (!isPathAllowed(receipt, [root])) return;
  try {
    const stat = await fs.lstat(receipt);
    if (!stat.isFile() || stat.size > 256 * 1024) return;
    const record = JSON.parse(await fs.readFile(receipt, 'utf8'));
    if (record?.delivered_version_id !== target.id || !record.delivered_source_sha256 ||
        record.visual_render?.output_sha256 !== (target.source_sha256 ?? target.sha256)) return;
    return [record.delivered_source_sha256, record.delivered_linked_page_sha256, record.delivered_audio_sources_sha256];
  } catch { return; }
}

export async function canvasBoard(root: string, video: string, scenes: VideoCanvasScene[] | undefined,
  versions: VideoVersion[], manifest?: EditableVideoManifest) {
  const snapshot = await readDirectionSnapshot(root, video, undefined, manifest);
  if (!snapshot || snapshot.data.handoff === false) return;
  const board = summary.parse(snapshot.data);
  if (new Set(board.shots.map(s => s.id)).size !== board.shots.length ||
    !board.looks.some(l => l.id === board.look) || (board.output === 'video') === (board.next === 'document')) return;
  const last = board.history?.at(-1);
  const direct = last?.video === null;
  const latest = [...versions].reverse().find(row => row.video_id === (direct ? undefined : video));
  const source = board.delivery ?? last;
  const previousCut = !!source && (source.id !== latest?.id || source.sha256 !== latest?.sha256);
  if (board.history) board.history = board.history.filter(item => (item.video === null || item.video === video) &&
    versions.some(row => row.id === item.id && row.sha256 === item.sha256 && (row.video_id ?? null) === item.video));
  const details = z.array(z.object({ line: words.optional(), screen: words.optional(), dialogue: z.unknown().optional(),
    trim: z.number().optional(), scene3d: z.unknown().optional() })).parse(snapshot.data.shots);
  const page = path.join(snapshot.folder, 'storyboard.html');
  // Use the same comparison to disable the bundle and explain each difference.
  // Compare clips in frames. Overlays and unrelated graphics never move the cut.
  const differences: TimelineDifference[] = [];
  if (scenes && manifest) {
    const { fps, width, height } = manifest.canvas;
    const [w,h] = board.aspect.split(':').map(Number);
    if (fps !== board.fps) differences.push({ field: 'fps', plan: String(board.fps), timeline: String(fps) });
    if (Math.abs(width*h - height*w) > Math.max(w,h))
      differences.push({ field: 'aspect', plan: board.aspect, timeline: width+'×'+height });
    for (let at = 0; at < Math.max(scenes.length, board.shots.length); at++) {
      const s = scenes[at], row = board.shots[at], shot = details[at];
      if (s?.id !== row?.id) {
        differences.push({ at, field: 'id', plan: row?.id ?? '', timeline: s?.id ?? '' });
        continue;
      }
      const compare = (field: TimelineDifference['field'], plan = '', timeline = '') => {
        if (plan !== timeline) differences.push({ at, field, plan, timeline });
      };
      compare('frames', String(row.frames), String(Math.round(s.duration_sec * fps)));
      const screen = s.texts.find(t => t.slot === 'screen') ?? s.texts.find(t => t.slot === 'title');
      if (screen) compare('screen', shot.screen, screen.value);
      if (!shot.dialogue) compare('line', shot.line, s.narration);
      if (row.source && !shot.scene3d) {
        const clips = manifest.scenes[at].clips?.filter(c => c.at === undefined) ?? [];
        const source = (id: string, frames: number) => id+' @ '+Number((frames / board.fps).toFixed(3))+'s';
        compare('source', source(row.source, shot.trim ?? 0), clips.map(c => source(c.asset, Math.round(c.in * board.fps))).join(' + '));
      }
    }
  }
  const drift = differences.length > 0;
  const candidate = scenes && latest && (!source || previousCut) ? canvasDeliveryTarget(snapshot.data, video, versions) : undefined;
  const matched = candidate && await canvasDeliveryReceipt(root, video, candidate);
  // A saved edit is the live cut, not an old package of it. It stays open to further edits.
  const outdated = !('projected' in snapshot) && (previousCut || !!matched);
  const target = matched && !drift ? candidate : undefined;
  // Text changes leave shot positions intact. A thumbnail never authorizes
  // packaging or seeking. Later cuts still need a receipt or a matching binding.
  const textOnly = drift && differences.every(d => d.field === 'screen' || d.field === 'line');
  const previewCut = !source || (textOnly && matched) ? candidate
    : textOnly && board.delivery && !previousCut ? latest : undefined;
  const fits = (row?: VideoVersion) => row?.duration_sec != null &&
    Math.abs(row.duration_sec * board.fps - board.shots.reduce((sum, s) => sum + s.frames, 0)) <= 1;
  // A review board shows today's cut, and a page-drawn shot has no picture of its own. Borrow
  // the frames of the last delivery only when it was made from this cut and page.
  const reviewCut = board.next === 'review' && !drift && !direct && manifest && scenes && latest && fits(latest) &&
    await deliveredFromCurrentText({ productionDirAbs: root, videoDirAbs: path.join(root, 'videos', video) }, latest.id)
    ? latest : undefined;
  const preview = (((!drift || textOnly) && fits(previewCut) && previewCut) || reviewCut)?.id;
  return { updated: snapshot.updated, board: { ...board, revision: snapshot.revision, page, timeline: !!scenes, drift, direct, outdated,
    ...(preview ? { previewVersion: preview } : {}),
    ...(drift ? { differences } : {}), ...(target ? { packageVersion: target.id } : {}) } satisfies CanvasBoard };
}

// A historic time map belongs to the cut that was actually shipped. It can
// drive playback, never edits to today's plan.
export async function archivedCanvasCut(root: string, video: string, revision: string, version: string) {
  if (!cut.safeParse(version).success) return;
  const latest = await readDirectionSnapshot(root, video);
  if (!latest || latest.revision !== revision || latest.data.handoff === false) return;
  const current = summary.parse(latest.data);
  const entry = current.history?.find(item => item.id === version);
  if (!entry || entry.number >= current.number || (entry.video !== null && entry.video !== video)) return;
  const saved = await readDirectionSnapshot(root, video, entry.number);
  if (!saved || saved.data.project !== latest.data.project) return;
  const previous = summary.parse(saved.data);
  if (previous.delivery?.id !== version || previous.delivery.sha256 !== entry.sha256) return;
  return { fps: previous.fps, shots: previous.shots };
}

// Only read the larger briefs and export inventory on explicit expansion.
export async function boardDetails(root: string, video: string, revision: unknown) {
  const snap = await readDirectionSnapshot(root, video);
  if (!snap || snap.revision !== revision || snap.data.handoff === false) return;
  const board = summary.parse(snap.data);
  const { folder } = snap;
  // A projected edit has no matching export yet. Do not present the old prompts or documents.
  const contents = 'projected' in snap ? [] : await fs.readdir(folder, { withFileTypes: true });
  const names = new Set(contents.filter(e => e.isFile()).map(e => e.name));
  const documents: Record<string, string> = {};
  for (const name of ['storyboard.html','delivery.zip','brief.md','screenplay.md','art.md','script.md','shots.xlsx',
    'shots.csv','sound.md','prompts.md','references.md','edit.md','checks.md','handoff.md']) {
    if (names.has(name)) documents[name] = path.join(snap.folder, name);
  }
  async function text(name: string, limit = 512 * 1024) {
    const file = path.join(folder, name);
    if (!names.has(name) || !isPathAllowed(file, [root])) return;
    const stat = await fs.lstat(file).catch(() => null);
    if (stat?.isFile() && stat.size <= limit) return fs.readFile(file, 'utf8').catch(() => undefined);
  }
  let notes: z.infer<typeof review> | undefined;
  const raw = await text('briefs.json', 8 * 1024 * 1024);
  if (raw) {
    try {
      const parsed = review.safeParse(JSON.parse(raw));
      if (parsed.success && parsed.data.shots.length === board.shots.length &&
        parsed.data.shots.every((s,i) => s.id === board.shots[i].id)) notes = parsed.data;
    } catch { /* The optional report may be missing or incomplete. Keep the verified plan. */ }
  }
  const shots = z.array(fields).parse(snap.data.shots);
  return { revision, documents, creative: creative.parse(snap.data.creative ?? {}), production: !!snap.data.production,
    checks: await text('checks.md'), handoff: await text('handoff.md', 2 * 1024 * 1024),
    findings: (notes?.findings ?? []).map(f => [f.shot, f.message || f.fix].filter(Boolean).join(' · ')), shots: shots.map((s,i) => ({ ...notes?.shots[i], ...s })) };
}
