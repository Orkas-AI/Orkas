// Portable edits have one wire format. Keep field order aligned with the Web canvas serializer.
import { z } from 'zod';

export const id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/);
export const version = z.string().regex(/^v[1-9]\d{0,15}$/);
const words = z.string().max(1600);
const styleText = z.string().regex(/^[^\x00-\x08\x0b\x0c\x0e-\x1f]*$/);
const style = z.object({
  name: styleText.max(60).refine(value => !!value.trim()), brief: styleText.max(500),
  palette: z.array(z.string().regex(/^#[a-f0-9]{6}$/i)).length(3),
}).strict().or(z.object({ brief: styleText.max(500).refine(value => !!value.trim()) }).strict());
const frames = z.number().int().min(0).max(72000);
const unit = z.number().min(0).max(1);
// Interactive controls only. Model identity, rig, physics and files never come from the frame.
const tuning = z.object({
  engine: z.enum(['auto', 'three', 'hybrid', 'blender']), preferred: z.enum(['auto', 'three', 'blender']),
  light: z.number().min(0).max(8), roughness: unit.nullable(), metal: unit.nullable(),
  samples: z.number().int().min(1).max(256), fov: z.number().min(5).max(130),
  pitch: z.number().min(-85).max(85), distance: z.number().min(0.1).max(500),
  orbit: z.number().min(-720).max(720), spin: z.number().min(-1440).max(1440),
}).partial().strict().refine(row => Object.keys(row).length > 0);
const edit = z.object({
  action: words, camera: words, line: words, screen: words, sound: words, bridge: words,
  purpose: words, start: words, end: words, scene: words, prompt_override: words, feedback: words, voice: words,
  cue_in: frames, cue_out: frames, join: z.enum(['cut', 'match', 'action', 'sound', 'occlusion', 'reset']),
  need: z.enum(['edit', 'graphics', 'motion', 'still']), accept: words,
  carry: z.enum(['auto', 'first_frame', 'reference', 'motion', 'none']),
  locked: z.boolean(), redo: z.boolean(), tuning,
}).partial().extend({ id }).strict();
export const changes = z.object({
  op: z.literal('revise'), base: z.string().regex(/^[a-f0-9]{64}$/),
  changes: z.array(edit).max(300),
  timings: z.array(z.object({ id, frames: frames.optional(), transition_frames: frames.optional() }).strict()).max(300).optional(),
  title: words.optional(), look: id.optional(), restore: version.optional(), style: style.nullable().optional(),
  descriptions: z.array(z.object({ id, look: words }).strict()).max(300).optional(),
  creative: z.object({ goal: words, audience: words, concept: words, story: words, art: words, music: words,
    voice: words, materials: words, edit: words, notes: words }).partial().strict().optional(),
}).strict();
export type BoardPatch = z.infer<typeof changes>;
