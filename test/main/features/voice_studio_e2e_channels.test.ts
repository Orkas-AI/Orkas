import { afterEach, beforeEach, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { bundledRuntimeEnv, bundledNodeExecutable } from '../../../src/main/util/bundled-runtime';

const require = createRequire(import.meta.url);
const script = path.resolve(__dirname, '../../../resources/builtin/marketplace/agents/5f890bd72ac4/skills/voice-project/scripts/audio.js');
const audio = require(script);
const seam = require(path.join(path.dirname(script), 'loop-seam.js'));
let root: string, project: string, prior: NodeJS.ProcessEnv;
const rate = 48000;
beforeEach(async () => {
  prior = { ...process.env }; Object.assign(process.env, bundledRuntimeEnv());
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'voice-channels-')));
  project = path.join(root, 'voice-project.json');
});
afterEach(async () => { process.env = prior; await fs.rm(root, { recursive: true, force: true }); });
// Author each channel independently; a stereo source with identical channels
// would miss channel swaps, crosstalk and an inappropriate universal gain fix.
async function source(name: string, seconds: number, signals: Array<(t: number) => number>) {
  const frames = Math.round(seconds * rate), channels = signals.length, stride = channels * 2;
  const b = Buffer.alloc(44 + frames * stride);
  b.write('RIFF'); b.writeUInt32LE(b.length - 8, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20); b.writeUInt16LE(channels, 22); b.writeUInt32LE(rate, 24);
  b.writeUInt32LE(rate * stride, 28); b.writeUInt16LE(stride, 32); b.writeUInt16LE(16, 34);
  b.write('data', 36); b.writeUInt32LE(frames * stride, 40);
  for (let i = 0; i < frames; i++) signals.forEach((s, c) => b.writeInt16LE(Math.round(s(i / rate) * 32767), 44 + i * stride + c * 2));
  await fs.writeFile(path.join(root, name), b); return b;
}
const tone = (hz: number, gain = .2) => (t: number) => gain * Math.sin(2 * Math.PI * hz * t);
async function save(extra: any = {}) {
  await fs.writeFile(project, JSON.stringify({ schema_version: 3, roles: {}, segments: [{ id: 'voice', path: 'voice.wav' }],
    export: { format: 'wav', channels: 1, normalize_loudness: false }, ...extra }));
}
function ff(args: string[]) {
  const r = spawnSync(process.env.ORKAS_BUNDLED_FFMPEG!, ['-v', 'error', '-nostdin', ...args], { timeout: 30000, maxBuffer: 8 * 1024 * 1024 });
  expect(r.status, r.stderr?.toString()).toBe(0); expect(r.stderr?.length).toBe(0); return r.stdout;
}
const pcm = (file: string) => ff(['-i', file, '-c:a', 'pcm_s16le', '-f', 's16le', '-']);
async function render(fields = {}) {
  const r = await audio.execute('render', { project, ...fields });
  return { r, file: path.join(root, r.files[0]), receipt: JSON.parse(await fs.readFile(path.join(root, r.files.find((f: string) => f.endsWith('receipt.json'))), 'utf8')) };
}
function amp(b: Buffer, at: number, hz: number, channel = 0, channels = 1) {
  let re = 0, im = 0; const n = rate / 5, offset = Math.round(at * rate);
  for (let i = 0; i < n; i++) {
    const v = b.readInt16LE(((offset + i) * channels + channel) * 2) / 32768;
    re += v * Math.cos(2 * Math.PI * hz * i / rate); im += v * Math.sin(2 * Math.PI * hz * i / rate);
  }
  return 2 * Math.hypot(re, im) / n;
}
it.each([1, 2, 3])('retains exact mono samples through a schema %i trim and fresh-process re-export', async schema_version => {
  const b = await source('voice.wav', 2, [t => t < 1 ? tone(440)(t) : tone(660)(t)]);
  await save({ schema_version, segments: [{ id: 'cut', path: 'voice.wav', start_sec: .5, end_sec: 1.5 }], export: { format: 'wav' } });
  const plan = await fs.readFile(project), first = await render(), expected = b.subarray(44 + rate, 44 + rate * 3);
  expect(first.r.channels).toBe(1); expect(pcm(first.file).equals(expected), 'Retained mono PCM must match the source samples.').toBe(true);
  await fs.writeFile(path.join(root, 'request.json'), JSON.stringify({ project }));
  const node = bundledNodeExecutable(); expect(node).toBeTruthy();
  const next = spawnSync(node!, [script, 'render', path.join(root, 'request.json')], { env: process.env, encoding: 'utf8', timeout: 30000 });
  expect(next.status, next.stderr).toBe(0); expect(next.stderr).toBe('');
  const reopened = JSON.parse(next.stdout);
  expect(reopened.channels).toBe(1);
  expect(pcm(path.join(root, reopened.files[0])).equals(expected)).toBe(true);
  expect(await fs.readFile(project)).toEqual(plan); expect(await fs.readFile(path.join(root, 'voice.wav'))).toEqual(b);
});
it.each([undefined, 1, 2])('keeps distinct stereo channel levels with export.channels set to %s', async channels => {
  const b = await source('voice.wav', 1, [tone(330, .16), tone(880, .08)]);
  await save({ export: { format: 'wav', channels, normalize_loudness: false } });
  const result = await render(), actual = pcm(result.file); expect(result.r.channels).toBe(channels ?? 2);
  if (channels !== 1) expect(actual).toEqual(b.subarray(44));
  else { expect(amp(actual, .2, 330)).toBeCloseTo(.08, 3); expect(amp(actual, .2, 880)).toBeCloseTo(.04, 3); }
});
it.each([
  { type: 'denoise', strength: 'light' }, { type: 'highpass', frequency_hz: 20 },
  { type: 'deesser', strength: 'light' }, { type: 'compressor', threshold_db: 0, ratio: 1 },
  { type: 'silence', mode: 'edges', min_silence_sec: .2, padding_sec: 0 },
])('preserves mono passband level through $type, cache reuse and undo', async step => {
  const b = await source('voice.wav', 2, [t => t >= .5 && t < 1.5 ? tone(660)(t) : 0]);
  await save({ processing: [step] }); const first = await render(), actual = pcm(first.file);
  expect(first.r.channels).toBe(1); expect(amp(actual, .6, 660)).toBeGreaterThan(.18); expect(amp(actual, .6, 660)).toBeLessThan(.205);
  const reused = await render(); expect(reused.receipt.processing[0].reused).toBe(true); expect(pcm(reused.file)).toEqual(actual);
  await save({ processing: [] }); expect(pcm((await render()).file)).toEqual(b.subarray(44));
  expect(pcm(first.file)).toEqual(actual); expect(await fs.readFile(path.join(root, 'voice.wav'))).toEqual(b);
});
it('switches export channels without changing the saved profile or attenuating a cached mono result', async () => {
  await source('voice.wav', 1, [tone(660)]);
  await save({ processing: [{ type: 'compressor', ratio: 1 }], export: { format: 'wav' } });
  const plan = await fs.readFile(project);
  const mono = await render(), stereo = await render({ export: { channels: 2 } }), restored = await render();
  expect(mono.r.channels).toBe(1); expect(amp(pcm(mono.file), .2, 660)).toBeCloseTo(.2, 3);
  expect(stereo.r.channels).toBe(2);
  expect(mono.receipt.export.channels).toBe(1); expect(stereo.receipt.export.channels).toBe(2);
  for (const channel of [0, 1]) expect(amp(pcm(stereo.file), .2, 660, channel, 2)).toBeCloseTo(.2 / Math.sqrt(2), 3);
  expect(restored.receipt.processing[0].reused).toBe(true); expect(pcm(restored.file)).toEqual(pcm(mono.file));
  expect(await fs.readFile(project)).toEqual(plan);
});
it('retains stereo as the implicit layout for multiple recorded segments', async () => {
  await source('voice.wav', 1, [tone(440)]);
  await source('other.wav', 1, [tone(660)]);
  await save({ segments: [{ id: 'first', path: 'voice.wav' }, { id: 'second', path: 'other.wav' }], export: { format: 'wav' } });
  const result = await render();
  expect(result.r.channels).toBe(2);
  const samples = pcm(result.file);
  expect(samples.length).toBe(2 * rate * 2 * 2);
  for (const channel of [0, 1]) {
    expect(amp(samples, .2, 440, channel, 2)).toBeCloseTo(.2 / Math.sqrt(2), 3);
    expect(amp(samples, 1.2, 660, channel, 2)).toBeCloseTo(.2 / Math.sqrt(2), 3);
  }
});
it.each(['legacy', 'timeline'])('preserves mono speech and stereo music levels in the %s mixer with optional ducking', async mixer => {
  await source('voice.wav', 3, [t => t >= 1 && t < 2 ? tone(660)(t) : 0]);
  await source('music.wav', 3, [tone(220, .04), tone(330, .04)]);
  const mix = (duck: boolean) => mixer === 'legacy' ? { music: { path: 'music.wav', volume: 1, duck } }
    : { tracks: [{ id: 'bg', kind: 'music', path: 'music.wav', volume: 1, duck }] };
  await save(mix(false)); const plain = pcm((await render()).file);
  await save(mix(true)); const ducked = pcm((await render()).file);
  for (const hz of [220, 330]) {
    expect(amp(plain, .2, hz)).toBeCloseTo(.02, 3); expect(amp(plain, 1.4, hz)).toBeCloseTo(.02, 3);
    expect(amp(ducked, 1.4, hz) / amp(plain, 1.4, hz)).toBeLessThan(.4);
    expect(amp(ducked, .2, hz)).toBeCloseTo(.02, 3);
  }
  expect(amp(plain, 1.4, 660)).toBeCloseTo(.2, 3); expect(amp(ducked, 1.4, 660)).toBeCloseTo(.2, 3);
});
it('preserves exact retained mono word samples before the render stage', async () => {
  const b = await source('voice.wav', 2, [t => t < 1 ? tone(440)(t) : tone(660)(t)]);
  await fs.writeFile(path.join(root, 'words.json'), JSON.stringify({ schema_version: 1, granularity: 'word', timing: 'estimated',
    source_sha256: createHash('sha256').update(b).digest('hex'), segments: [{ text: 'first', start_sec: 0, end_sec: 1 }, { text: 'second', start_sec: 1, end_sec: 2 }] }));
  await save({ segments: [{ id: 'words', path: 'voice.wav', word_edit: { transcript_path: 'words.json', mode: 'keep', ranges: [{ first: 1, last: 1 }] } }] });
  const result = await render(); expect(result.r.channels).toBe(1); expect(pcm(result.file).equals(b.subarray(44 + rate * 2))).toBe(true);
});
it('normalizes an overlapping mono mix without clipping its intermediate signal', async () => {
  await source('voice.wav', 2, [tone(660, .2)]);
  await save({ segments: [{ id: 'voice', path: 'voice.wav', volume: 2 }], tracks: [{ id: 'fx', kind: 'effect', path: 'voice.wav', volume: 4 }],
    export: { format: 'wav', channels: 1, normalize_loudness: true } });
  const result = await render(), b = pcm(result.file); expect(result.r.channels).toBe(1);
  expect(amp(b, .5, 660)).toBeGreaterThan(.05); expect(amp(b, .5, 1980) / amp(b, .5, 660)).toBeLessThan(.002);
  let peak = 0; for (let i = 0; i < b.length; i += 2) peak = Math.max(peak, Math.abs(b.readInt16LE(i) / 32768));
  expect(peak).toBeLessThan(10 ** (-1.5 / 20) + .002);
});

it('repairs a wrap impulse without moving the click into adjacent samples or changing the clean channel', async () => {
  const clean = tone(120, .08);
  const original = await source('voice.wav', 2, [
    t => t === 0 ? .6 : t >= 2 - 1 / rate ? -.6 : t === 1 ? .9 : clean(t), tone(330),
  ]);
  const output = { format: 'wav', channels: 2, sample_rate: rate };
  await save({ export: output });
  expect(pcm((await render()).file).equals(original.subarray(44))).toBe(true);
  await save({ export: output, loop_seam_ms: 10 });
  const { file, receipt } = await render(), result = pcm(file);
  expect(result.length).toBe(original.length - 44);
  const at = (i: number) => result.readInt16LE(((i + 2 * rate) % (2 * rate)) * 4);
  for (let i = -481; i <= 480; i++) expect(Math.abs(at(i) - at(i - 1))).toBeLessThan(50);
  expect(result.subarray(4, -4).equals(original.subarray(48, -4))).toBe(true);
  expect(result.readInt16LE(2)).toBe(original.readInt16LE(46));
  expect(result.readInt16LE(result.length - 2)).toBe(original.readInt16LE(original.length - 2));
  expect(receipt.loop_seam.channels.map((c: any) => c.edited_frames_per_edge)).toEqual([1, 0]);
  expect((await fs.readFile(path.join(root, 'voice.wav'))).equals(original)).toBe(true);
});

it('repairs consecutive damaged frames at both ends without touching a knock or the other channel', async () => {
  const frames = rate / 5;
  const clean = tone(240, .15), other = tone(720);
  const original = await source('voice.wav', .2, [
    t => {
      const i = Math.round(t * rate);
      if (i === frames / 2) return .9;
      if (i < 2) return i === 0 ? .55 : -.45;
      if (i >= frames - 2) return i === frames - 2 ? .48 : -.62;
      return clean(t);
    },
    // A real transient near a smooth wrap is not part of the damaged seam.
    t => Math.round(t * rate) === 12 ? .8 : other(t),
  ]);
  await save({ loop_seam_ms: 10, export: { format: 'wav', channels: 2, sample_rate: rate } });
  const { file, receipt } = await render(), result = pcm(file);
  expect(result.length).toBe(frames * 4);
  const changed: number[] = [];
  for (let i = 0; i < frames * 2; i++) {
    if (result.readInt16LE(i * 2) !== original.readInt16LE(44 + i * 2)) changed.push(i);
  }
  expect(changed).toEqual([0, 2, (frames - 2) * 2, (frames - 1) * 2]);
  const at = (i: number) => result.readInt16LE(((i + frames) % frames) * 4);
  let peak = 0;
  for (let i = -480; i <= 480; i++) peak = Math.max(peak, Math.abs(at(i) - at(i - 1)));
  expect(peak).toBeLessThanOrEqual(160);
  expect(receipt.loop_seam.channels[0].after.neighborhood_max).toBe(peak);
  expect(receipt.loop_seam.channels.map((c: any) => c.edited_frames_per_edge)).toEqual([2, 0]);
  expect(await fs.readFile(path.join(root, 'voice.wav'))).toEqual(original);
});

it('restores silence across a burst of bad samples and leaves the repaired loop unchanged on replay', async () => {
  const raw = path.join(root, 'candidate.pcm');
  const clean = Buffer.alloc(1600);
  clean.writeInt16LE(28000, 800); // A deliberate hit outside the edit window.
  for (const burst of [[20000, -17000, 16000], [19000, 19000, 19000, 19000]]) {
    const damaged = Buffer.from(clean);
    burst.forEach((value, i) => {
      damaged.writeInt16LE(value, i * 2);
      damaged.writeInt16LE(value, damaged.length - 2 - i * 2);
    });
    await fs.writeFile(raw, damaged);
    await seam.prepare(raw, 16000, 1, 5);
    expect(await fs.readFile(raw)).toEqual(clean);
    const replay = await seam.prepare(raw, 16000, 1, 5);
    expect(replay.channels[0].edited_frames_per_edge).toBe(0);
    expect(await fs.readFile(raw)).toEqual(clean);
  }
});

it('repairs a short window even when a tone has its steepest slope at the wrap', async () => {
  const raw = path.join(root, 'short.pcm');
  const clean = Buffer.alloc(1600);
  for (let i = 0; i < 800; i++) clean.writeInt16LE(Math.round(3800 * Math.sin(2 * Math.PI * 120 * i / 8000)), i * 2);
  for (const width of [1, 4]) {
    const damaged = Buffer.from(clean);
    for (let i = 0; i < width; i++) {
      const spike = i % 2 ? -21000 : 16400;
      damaged.writeInt16LE(spike, i * 2);
      damaged.writeInt16LE(-spike, damaged.length - 2 - i * 2);
    }
    await fs.writeFile(raw, damaged);
    await seam.prepare(raw, 8000, 1, 1);
    const out = await fs.readFile(raw);
    expect(out.subarray(width * 2, -width * 2)).toEqual(clean.subarray(width * 2, -width * 2));
    // The undamaged sine changes by at most 359 PCM units per sample.
    const at = (j: number) => out.readInt16LE(((j + 800) % 800) * 2);
    for (let i = -8; i <= 8; i++) {
      expect(Math.abs(at(i) - at(i - 1))).toBeLessThanOrEqual(359);
    }
  }
});

it('keeps separate hits on both sides of a silent seam, even at equal distances', async () => {
  const raw = path.join(root, 'hits.pcm');
  for (const [head, tail] of [[6, 12], [9, 9], [1, 12], [1, 1]]) {
    const original = Buffer.alloc(1600);
    original.writeInt16LE(26000, head * 2);
    original.writeInt16LE(18000, original.length - 2 - tail * 2);
    await fs.writeFile(raw, original);
    const result = await seam.prepare(raw, 16000, 1, 5);
    expect(result.channels[0].edited_frames_per_edge).toBe(0);
    expect(await fs.readFile(raw)).toEqual(original);
  }
});

it('preserves hits immediately around a smooth nonzero wrap while repairing the damaged channel', async () => {
  const frames = rate / 10;
  const original = await source('voice.wav', .1, [
    t => {
      const i = Math.round(t * rate);
      if (i === 1) return .8;
      if (i === frames - 2) return -.7;
      return .1 + .1 * Math.sin(2 * Math.PI * 200 * t);
    },
    t => {
      const i = Math.round(t * rate);
      if (i === 1 || i === frames - 2) return -.7;
      return i === 0 || i === frames - 1 ? .8 : 0;
    },
  ]);
  await save({ loop_seam_ms: 5, export: { format: 'wav', channels: 2, sample_rate: rate } });
  const { file, receipt } = await render();
  const expected = Buffer.from(original.subarray(44));
  for (const i of [0, 1, frames - 2, frames - 1]) expected.writeInt16LE(0, i * 4 + 2);
  expect(receipt.loop_seam.channels.map((c: any) => c.edited_frames_per_edge)).toEqual([0, 2]);
  expect(pcm(file).equals(expected)).toBe(true);
  expect(await fs.readFile(path.join(root, 'voice.wav'))).toEqual(original);
});

it('repairs a sustained level step only inside the requested window and rejects incompatible exports', async () => {
  const original = await source('voice.wav', 1, [t => .1 * Math.cos(Math.PI * t)]);
  await save({ loop_seam_ms: 5 });
  const { file } = await render(), result = pcm(file);
  expect(result.subarray(480, -480).equals(original.subarray(44 + 480, -480))).toBe(true);
  const wrap = Buffer.concat([result.subarray(-482), result.subarray(0, 482)]);
  for (let i = 2; i < wrap.length; i += 2)
    expect(Math.abs(wrap.readInt16LE(i) - wrap.readInt16LE(i - 2))).toBeLessThan(40);
  await expect(render({ format: 'mp3' })).rejects.toMatchObject({ code: 'E_LOOP' });
  await save({ loop_seam_ms: -1 });
  await expect(render()).rejects.toMatchObject({ code: 'E_LOOP' });
  expect((await fs.readdir(root)).filter(name => name.startsWith('export-'))).toHaveLength(1);
});

it('checks the two adjacent jumps even when both boundary samples already match', async () => {
  const original = await source('voice.wav', .1, [t => t === 0 || Math.round(t * rate) === rate / 10 - 1 ? .6 : tone(200)(t)]);
  await save({ loop_seam_ms: 1 });
  const { file, receipt } = await render(), result = pcm(file);
  const measured = receipt.loop_seam.channels[0];
  expect(measured.before.wrap).toBe(0);
  expect(measured.before.after_wrap).toBeGreaterThan(18000);
  expect(measured.after.neighborhood_max).toBeLessThan(180);
  expect(result.subarray(2,-2).equals(original.subarray(46,-2))).toBe(true);
  expect(receipt.loop_seam.decoded_pcm_sha256).toBe(createHash('sha256').update(result).digest('hex'));
});
