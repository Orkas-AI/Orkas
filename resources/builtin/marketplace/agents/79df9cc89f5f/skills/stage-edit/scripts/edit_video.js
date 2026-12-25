'use strict';

const fs = require('node:fs');
const path = require('node:path');

const OPS = new Set(['probe', 'trim', 'concat', 'burnsubs', 'cutaways', 'captions', 'overlay', 'extract_frame', 'loudness', 'normalize_loudness', 'mix', 'trim_silence', 'remove_fillers', 'reframe']);
const OUTPUT_OPS = new Set(['trim', 'concat', 'burnsubs', 'cutaways', 'captions', 'overlay', 'extract_frame', 'normalize_loudness', 'mix', 'trim_silence', 'remove_fillers', 'reframe']);
// The ops that read --start and --duration; every other op works on the whole input.
const START_OPS = new Set(['trim', 'extract_frame', 'mix']);
const DURATION_OPS = new Set(['trim']);
const REFRAME_MODES = ['pad', 'crop', 'blur'];

function fail(code, message, extra = {}) {
  process.stderr.write(JSON.stringify({ ok: false, code, message, ...extra }) + '\n');
  process.exit(1);
}

function help() {
  return {
    ok: true,
    script: 'edit_video',
    ops: [...OPS],
    usage: 'stage-edit edit_video -- --op <op> --input <media> [--output <path>]',
  };
}

function nextValue(args, i, name) {
  if (i + 1 >= args.length) fail('E_ARGS', `${name} requires a value`);
  return args[i + 1];
}

function parseNumber(raw, label) {
  const n = Number(raw);
  if (!Number.isFinite(n)) fail('E_ARGS', `${label} must be a number`);
  return n;
}

function parseList(raw, label) {
  const text = String(raw || '').trim();
  if (!text) return [];
  if (text.startsWith('[')) {
    try {
      const value = JSON.parse(text);
      if (!Array.isArray(value)) fail('E_ARGS', `${label} JSON must be an array`);
      return value.map(String).map((x) => x.trim()).filter(Boolean);
    } catch (err) {
      fail('E_ARGS', `${label} is not valid JSON: ${err.message}`);
    }
  }
  return text.split(',').map((x) => x.trim()).filter(Boolean);
}

/** Highlight terms: like a list, but a comma between digits (1,000) stays
 *  inside its term, and Chinese commas and 、 separate terms too. */
function parseTerms(raw, label) {
  const text = String(raw || '').trim();
  if (text.startsWith('[')) return parseList(text, label);
  return text.split(/(?<!\d),|,(?!\d)|[，、]/u).map((x) => x.trim()).filter(Boolean);
}

function parseJsonOrFile(raw, label) {
  const text = String(raw || '').trim();
  if (!text) return undefined;
  const jsonText = text.startsWith('@')
    ? fs.readFileSync(path.resolve(process.cwd(), text.slice(1)), 'utf8')
    : text;
  try {
    return JSON.parse(jsonText);
  } catch (err) {
    // A run passed paths here and then reported the edit tool as broken (2026-11-14).
    const example = label === '--audio-segments' ? `, for example '[{"path": "voice/1.mp3", "start": 0}]'` : '';
    fail('E_ARGS', `${label} is not valid JSON (${err.message}). Pass the JSON itself, or @ and a file holding it${example}, and run it again.`);
  }
}

/**
 * The long options this parser accepts, read out of the parser itself.
 *
 * A hand-kept list drifts the first time a branch is added; this one cannot,
 * because it is derived from the code that does the accepting. It runs only on
 * the failure path. 2026-08-08: a caller sent `--time` to extract_frame and got
 * back only "unexpected argument: --time", so it could not see that the option
 * it wanted was `--start`.
 */
function acceptedOptions() {
  const source = String(parseArgs);
  return [...new Set(source.match(/--[a-z][a-z0-9-]+/g) || [])]
    .filter((flag) => flag !== '--help')
    .sort();
}

// Options whose value is a file path, for a path the shell split at its spaces.
const PATH_OPTIONS = new Set(['--input', '--input-path', '-i', '--output', '--output-path', '--audio', '--audio-path',
  '--subtitles', '--subtitles-path', '--cover', '--overlay', '--overlay-path', '--transcript', '--transcript-path']);

/**
 * The path option an unexpected word belongs to, and the existing file its words make together.
 * 2026-11-19: an attachment named "导出带商品图片的 PDF 清单-录屏.mp4" passed unquoted came back as
 * "unexpected argument: PDF", twice, with nothing saying the path had been split.
 */
function splitPath(args, at) {
  let option = at - 1;
  while (option >= 0 && !String(args[option]).startsWith('-')) option -= 1;
  if (option < 0 || !PATH_OPTIONS.has(args[option])) return null;
  for (let end = at; end < args.length && !String(args[end]).startsWith('-'); end += 1) {
    const joined = args.slice(option + 1, end + 1).join(' ');
    if (fs.existsSync(resolvePath(joined))) return { option: args[option], path: joined };
  }
  return null;
}

function unexpectedArgument(args, at) {
  const split = splitPath(args, at);
  if (split) fail('E_ARGS', `unexpected argument: ${args[at]}. The path after ${split.option} has spaces, so the shell split it: quote it, as in ${split.option} '${split.path}', and run it again.`);
  fail('E_ARGS', `unexpected argument: ${args[at]}; accepted options are ${acceptedOptions().join(' ')}`);
}

function parseArgs(args) {
  const out = { op: '', inputPath: '', inputPaths: [], outputPath: '', help: false, fillers: [] };
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === '--help' || a === '-h') out.help = true;
    else if (a === '--op' || a === '-o') { out.op = nextValue(args, i, a); i += 1; }
    else if (a.startsWith('--op=')) out.op = a.slice('--op='.length);
    else if (a === '--input' || a === '--input-path' || a === '-i') { out.inputPath = nextValue(args, i, a); i += 1; }
    else if (a.startsWith('--input=')) out.inputPath = a.slice('--input='.length);
    else if (a.startsWith('--input-path=')) out.inputPath = a.slice('--input-path='.length);
    else if (a === '--inputs' || a === '--input-paths') { out.inputPaths.push(...parseList(nextValue(args, i, a), a)); i += 1; }
    else if (a.startsWith('--inputs=')) out.inputPaths.push(...parseList(a.slice('--inputs='.length), '--inputs'));
    else if (a.startsWith('--input-paths=')) out.inputPaths.push(...parseList(a.slice('--input-paths='.length), '--input-paths'));
    else if (a === '--output' || a === '--output-path') { out.outputPath = nextValue(args, i, a); i += 1; }
    else if (a.startsWith('--output=')) out.outputPath = a.slice('--output='.length);
    else if (a.startsWith('--output-path=')) out.outputPath = a.slice('--output-path='.length);
    else if (a === '--audio' || a === '--audio-path') { out.audioPath = nextValue(args, i, a); i += 1; }
    else if (a.startsWith('--audio=')) out.audioPath = a.slice('--audio='.length);
    else if (a.startsWith('--audio-path=')) out.audioPath = a.slice('--audio-path='.length);
    else if (a === '--inserts') { out.inserts = parseJsonOrFile(nextValue(args, i, a), a); i += 1; }
    else if (a.startsWith('--inserts=')) out.inserts = parseJsonOrFile(a.slice('--inserts='.length), '--inserts');
    else if (a === '--audio-segments') { out.audioSegments = parseJsonOrFile(nextValue(args, i, a), a); i += 1; }
    else if (a.startsWith('--audio-segments=')) out.audioSegments = parseJsonOrFile(a.slice('--audio-segments='.length), '--audio-segments');
    else if (a === '--subtitles' || a === '--subtitles-path') { out.subtitlesPath = nextValue(args, i, a); i += 1; }
    else if (a.startsWith('--subtitles=')) out.subtitlesPath = a.slice('--subtitles='.length);
    else if (a.startsWith('--subtitles-path=')) out.subtitlesPath = a.slice('--subtitles-path='.length);
    else if (a === '--cover') { out.cover = nextValue(args, i, a); i += 1; }
    else if (a.startsWith('--cover=')) out.cover = a.slice('--cover='.length);
    else if (a === '--overlay' || a === '--overlay-path') { out.overlayPath = nextValue(args, i, a); i += 1; }
    else if (a.startsWith('--overlay=')) out.overlayPath = a.slice('--overlay='.length);
    else if (a.startsWith('--overlay-path=')) out.overlayPath = a.slice('--overlay-path='.length);
    else if (a === '--transcript' || a === '--transcript-path') { out.transcriptPath = nextValue(args, i, a); i += 1; }
    else if (a.startsWith('--transcript=')) out.transcriptPath = a.slice('--transcript='.length);
    else if (a.startsWith('--transcript-path=')) out.transcriptPath = a.slice('--transcript-path='.length);
    else if (a === '--on-existing-audio') { out.onExistingAudio = nextValue(args, i, a); i += 1; }
    else if (a === '--duck') out.duck = true;
    else if (a === '--fit-dub') out.fitDub = true;
    else if (a.startsWith('--on-existing-audio=')) out.onExistingAudio = a.slice('--on-existing-audio='.length);
    else if (a === '--start') { out.start = parseNumber(nextValue(args, i, a), a); i += 1; }
    else if (a.startsWith('--start=')) out.start = parseNumber(a.slice('--start='.length), '--start');
    else if (a === '--duration') { out.duration = parseNumber(nextValue(args, i, a), a); i += 1; }
    else if (a.startsWith('--duration=')) out.duration = parseNumber(a.slice('--duration='.length), '--duration');
    else if (a === '--x') { out.x = parseNumber(nextValue(args, i, a), a); i += 1; }
    else if (a.startsWith('--x=')) out.x = parseNumber(a.slice('--x='.length), '--x');
    else if (a === '--y') { out.y = parseNumber(nextValue(args, i, a), a); i += 1; }
    else if (a.startsWith('--y=')) out.y = parseNumber(a.slice('--y='.length), '--y');
    else if (a === '--noise-db') { out.noiseDb = parseNumber(nextValue(args, i, a), a); i += 1; }
    else if (a.startsWith('--noise-db=')) out.noiseDb = parseNumber(a.slice('--noise-db='.length), '--noise-db');
    else if (a === '--min-silence-sec') { out.minSilenceSec = parseNumber(nextValue(args, i, a), a); i += 1; }
    else if (a.startsWith('--min-silence-sec=')) out.minSilenceSec = parseNumber(a.slice('--min-silence-sec='.length), '--min-silence-sec');
    else if (a === '--pad-sec') { out.padSec = parseNumber(nextValue(args, i, a), a); i += 1; }
    else if (a.startsWith('--pad-sec=')) out.padSec = parseNumber(a.slice('--pad-sec='.length), '--pad-sec');
    else if (a === '--min-keep-sec') { out.minKeepSec = parseNumber(nextValue(args, i, a), a); i += 1; }
    else if (a.startsWith('--min-keep-sec=')) out.minKeepSec = parseNumber(a.slice('--min-keep-sec='.length), '--min-keep-sec');
    else if (a === '--fixes') { out.fixes = parseJsonOrFile(nextValue(args, i, a), a); i += 1; }
    else if (a.startsWith('--fixes=')) out.fixes = parseJsonOrFile(a.slice('--fixes='.length), '--fixes');
    else if (a === '--headings') { out.headings = parseJsonOrFile(nextValue(args, i, a), a); i += 1; }
    else if (a.startsWith('--headings=')) out.headings = parseJsonOrFile(a.slice('--headings='.length), '--headings');
    else if (a === '--emphasis') { out.emphasis = parseTerms(nextValue(args, i, a), a); i += 1; }
    else if (a.startsWith('--emphasis=')) out.emphasis = parseTerms(a.slice('--emphasis='.length), '--emphasis');
    else if (a === '--fillers') { out.fillers.push(...parseList(nextValue(args, i, a), a)); i += 1; }
    else if (a.startsWith('--fillers=')) out.fillers.push(...parseList(a.slice('--fillers='.length), '--fillers'));
    else if (a === '--aspect') { out.aspect = nextValue(args, i, a); i += 1; }
    else if (a.startsWith('--aspect=')) out.aspect = a.slice('--aspect='.length);
    else if (a === '--width') { out.width = parseNumber(nextValue(args, i, a), a); i += 1; }
    else if (a.startsWith('--width=')) out.width = parseNumber(a.slice('--width='.length), '--width');
    else if (a === '--height') { out.height = parseNumber(nextValue(args, i, a), a); i += 1; }
    else if (a.startsWith('--height=')) out.height = parseNumber(a.slice('--height='.length), '--height');
    else if (a === '--mode') { out.mode = nextValue(args, i, a); i += 1; }
    else if (a.startsWith('--mode=')) out.mode = a.slice('--mode='.length);
    else if (a === '--plan') { out.focusPlan = parseJsonOrFile(nextValue(args, i, a), a); i += 1; }
    else if (a.startsWith('--plan=')) out.focusPlan = parseJsonOrFile(a.slice('--plan='.length), '--plan');
    else if (a === '--focus-x') { out.focusX = parseNumber(nextValue(args, i, a), a); i += 1; }
    else if (a.startsWith('--focus-x=')) out.focusX = parseNumber(a.slice('--focus-x='.length), '--focus-x');
    else if (a === '--focus-y') { out.focusY = parseNumber(nextValue(args, i, a), a); i += 1; }
    else if (a.startsWith('--focus-y=')) out.focusY = parseNumber(a.slice('--focus-y='.length), '--focus-y');
    else if (a === '--pad-color') { out.padColor = nextValue(args, i, a); i += 1; }
    else if (a.startsWith('--pad-color=')) out.padColor = a.slice('--pad-color='.length);
    else if (!out.op) out.op = a;
    else if (!out.inputPath) out.inputPath = a;
    else unexpectedArgument(args, i);
  }
  return out;
}

function resolvePath(raw) {
  return path.resolve(process.cwd(), String(raw || '').trim());
}

function inputFile(raw, label) {
  const abs = resolvePath(raw);
  const st = fs.existsSync(abs) ? fs.statSync(abs) : null;
  if (!st || !st.isFile()) fail('E_INPUT', `${label} is not a file: ${abs}. Paths are read from ${process.cwd()}; check the name with ls and run it again.`, { path: abs });
  return abs;
}

function uniquifyOutputPath(requested) {
  if (!fs.existsSync(requested)) return { finalPath: requested, renamed: false };

  const { dir, name, ext } = path.parse(requested);
  for (let n = 2; n < 10000; n += 1) {
    const candidate = path.join(dir, `${name}-${n}${ext}`);
    if (!fs.existsSync(candidate)) return { finalPath: candidate, renamed: true };
  }
  fail('E_OUTPUT', `could not find a non-conflicting output path under ${dir}`, { path: requested });
}

async function outputFile(raw) {
  if (!raw) fail('E_ARGS', '--output is required for this op');
  const requested = resolvePath(raw);
  const { finalPath, renamed } = uniquifyOutputPath(requested);
  return { requested, finalPath, renamed };
}

function normalizeAudioSegments(raw) {
  if (!raw) return undefined;
  if (!Array.isArray(raw)) fail('E_ARGS', '--audio-segments must be a JSON array');
  return raw.map((entry, index) => {
    const item = entry && typeof entry === 'object' && !Array.isArray(entry) ? entry : {};
    const rawPath = item.audio_path || item.audioPath || item.path;
    if (!rawPath) fail('E_ARGS', `audio_segments[${index}] requires audio_path`);
    const segment = { audioAbsPath: inputFile(rawPath, `audio_segments[${index}].audio_path`) };
    if (item.caption !== undefined) {
      if (typeof item.caption !== 'string' || !item.caption.trim()) fail('E_ARGS', `audio_segments[${index}].caption must be text`);
      segment.caption = item.caption;
    }
    for (const [key, property] of [['source_start', 'sourceStartSec'], ['source_end', 'sourceEndSec']]) {
      if (item[key] === undefined) continue;
      if (typeof item[key] !== 'number' || !Number.isFinite(item[key])) fail('E_ARGS', `audio_segments[${index}].${key} must be finite seconds`);
      segment[property] = item[key];
    }
    if (typeof item.start === 'number') segment.startSec = item.start;
    if (typeof item.start_sec === 'number') segment.startSec = item.start_sec;
    if (typeof item.startSec === 'number') segment.startSec = item.startSec;
    const end = item.end_sec ?? item.endSec ?? item.end;
    if (end !== undefined) {
      if (typeof end !== 'number' || !Number.isFinite(end)) fail('E_ARGS', `audio_segments[${index}].end must be finite seconds`);
      for (const field of ['start', 'start_sec', 'startSec']) {
        if (item[field] !== undefined && (typeof item[field] !== 'number' || !Number.isFinite(item[field]) || item[field] < 0)) {
          fail('E_ARGS', `audio_segments[${index}].${field} must be nonnegative finite seconds`);
        }
      }
      segment.endSec = end;
    }
    return segment;
  });
}

function normalizeEditFailure(opts, result) {
  const message = String(result && result.message || '');
  if (
    (opts.op === 'burnsubs' || opts.op === 'cutaways' || (opts.op === 'mix' && Array.isArray(opts.audioSegments) && opts.audioSegments.some(line => line?.caption !== undefined)))
    && /No such filter:\s*'subtitles'|No such filter:\s*"subtitles"|not found.*subtitles|subtitles.*not found/i.test(message)
  ) {
    return {
      ...result,
      errorCode: 'E_EDIT_BURNSUBS_UNSUPPORTED',
      message: 'burnsubs is unavailable because the active ffmpeg runtime does not provide the subtitles filter. Do not hand-write a ffmpeg fallback; report this runtime blocker or use a packaged runtime with subtitle filter support.',
    };
  }
  return result;
}

module.exports = async function editVideoScript({ args }) {
  const opts = parseArgs(args || []);
  if (opts.help) return help();
  if (!OPS.has(opts.op)) fail('E_ARGS', `op must be one of: ${[...OPS].join(', ')}`);
  if (opts.fitDub && opts.op !== 'mix') fail('E_ARGS', '--fit-dub is only available for captioned mix');
  const ignoredRange = [
    ...(opts.start !== undefined && !START_OPS.has(opts.op) ? ['--start'] : []),
    ...(opts.duration !== undefined && !DURATION_OPS.has(opts.op) ? ['--duration'] : []),
  ];
  if (ignoredRange.length) {
    if (START_OPS.has(opts.op)) fail('E_ARGS', `${opts.op} takes --start but not --duration.`);
    fail('E_ARGS', `${opts.op} does not take ${ignoredRange.join(' or ')}: it works on the whole input. Cut the part you want with --op trim first, then run ${opts.op} on that file.`);
  }
  // 2026-12-07: a run passed its emphasis, fixes and headings to burnsubs, which ignored them, and
  // shipped captions with none of them.
  const captionOptions = [
    ...(opts.emphasis !== undefined ? ['--emphasis'] : []),
    ...(opts.fixes !== undefined ? ['--fixes'] : []),
    ...(opts.headings !== undefined ? ['--headings'] : []),
  ];
  if (captionOptions.length && opts.op !== 'captions') {
    const many = captionOptions.length > 1;
    const named = many ? `${captionOptions.slice(0, -1).join(', ')} and ${captionOptions[captionOptions.length - 1]}` : captionOptions[0];
    fail('E_ARGS', `${named} ${many ? 'are options' : 'is an option'} of --op captions; --op ${opts.op} would ignore ${many ? 'them' : 'it'}. Pass ${many ? 'them' : 'it'} to the captions call, then burn the .srt it writes.`);
  }

  const params = { op: opts.op };

  if (opts.op === 'concat') {
    if (opts.inputPaths.length < 2) fail('E_ARGS', 'concat requires --inputs with at least 2 files');
    params.inputAbsPaths = opts.inputPaths.map((p) => inputFile(p, 'input_paths entry'));
  } else {
    if (!opts.inputPath) fail('E_ARGS', `${opts.op} requires --input`);
    params.inputAbsPath = inputFile(opts.inputPath, 'input');
  }

  if (opts.op === 'cutaways') {
    if (opts.duck || opts.onExistingAudio !== undefined || opts.audioSegments !== undefined || opts.cover !== undefined || opts.overlayPath !== undefined) {
      fail('E_ARGS', 'cutaways accepts --inserts, optional --subtitles and optional --audio for music under the recording');
    }
    if (!Array.isArray(opts.inserts) || !opts.inserts.length || opts.inserts.length > 12) {
      fail('E_ARGS', 'cutaways needs --inserts as an array of 1 to 12 {path,start,end} pictures in timeline order');
    }
    params.inserts = opts.inserts.map((item, index) => {
      if (typeof item?.path !== 'string' || !/\.(png|jpe?g|webp)$/i.test(item.path)
          || Object.keys(item).some(key => !['path', 'start', 'end'].includes(key))) {
        fail('E_ARGS', `inserts[${index}] needs a PNG, JPEG or WebP path and start and end in seconds`);
      }
      return { path: inputFile(item.path, `inserts[${index}].path`), start: item.start, end: item.end };
    });
    if (opts.subtitlesPath !== undefined) params.subtitlesAbsPath = inputFile(opts.subtitlesPath, 'subtitles');
    if (opts.audioPath !== undefined) params.audioAbsPath = inputFile(opts.audioPath, 'audio');
  } else if (opts.inserts !== undefined) fail('E_ARGS', '--inserts requires --op cutaways');
  if (opts.op === 'burnsubs') {
    if (!opts.subtitlesPath) fail('E_ARGS', 'burnsubs requires --subtitles');
    params.subtitlesAbsPath = inputFile(opts.subtitlesPath, 'subtitles');
    if (opts.cover !== undefined) {
      const [top, bottom] = String(opts.cover).split(',').map((v) => Number(v.trim()));
      params.cover = { top, bottom };
    }
  }
  if (opts.op === 'overlay') {
    if (!opts.overlayPath) fail('E_ARGS', 'overlay requires --overlay');
    params.overlayAbsPath = inputFile(opts.overlayPath, 'overlay');
  }
  if (opts.op === 'captions') {
    if (!opts.transcriptPath) fail('E_ARGS', 'captions requires --transcript: the video_studio speech.transcribe JSON of this --input, made with timestamps "word". Transcribe the finished video and run it again.');
    params.transcriptAbsPath = inputFile(opts.transcriptPath, 'transcript');
    if (!/\.srt$/i.test(String(opts.outputPath || ''))) fail('E_ARGS', 'captions writes an .srt file: give --output a path ending in .srt, such as subs/captions.srt.');
    if (opts.fixes !== undefined) {
      const fixes = opts.fixes;
      if (!fixes || typeof fixes !== 'object' || Array.isArray(fixes) || Object.values(fixes).some((v) => typeof v !== 'string')) {
        fail('E_ARGS', `--fixes takes a JSON object from what the transcript heard to what was said, for example '{"龟背住":"龟背竹"}'.`);
      }
      params.fixes = fixes;
    }
    if (opts.headings !== undefined) {
      const headings = opts.headings;
      if (!headings || typeof headings !== 'object' || Array.isArray(headings) || Object.values(headings).some((v) => typeof v !== 'string')) {
        fail('E_ARGS', `--headings takes a JSON object from the words said to the heading shown from then on, for example '{"再说换盆":"换盆：只大一圈"}'.`);
      }
      params.headings = headings;
    }
    // A Chinese list is often written with full-width commas or 、.
    const emphasis = (opts.emphasis || []).flatMap((term) => term.split(/[，、]/)).map((term) => term.trim()).filter(Boolean);
    if (emphasis.length) params.emphasis = emphasis;
  }
  if (opts.op === 'remove_fillers') {
    if (!opts.transcriptPath) fail('E_ARGS', 'remove_fillers requires --transcript: the video_studio speech.transcribe JSON for this input, made with timestamps "word". Pass its transcript_path and run it again.');
    params.transcriptAbsPath = inputFile(opts.transcriptPath, 'transcript');
  }
  if (opts.op === 'mix') {
    const segments = normalizeAudioSegments(opts.audioSegments);
    if (segments && segments.length) params.audioSegments = segments;
    else {
      if (!opts.audioPath) fail('E_ARGS', 'mix requires --audio or --audio-segments');
      params.audioAbsPath = inputFile(opts.audioPath, 'audio');
    }
    if (['reject', 'mix', 'replace'].includes(opts.onExistingAudio)) params.onExistingAudio = opts.onExistingAudio;
    if (opts.duck) params.duck = true;
    if (opts.fitDub) params.fitDub = true;
    if (segments?.some(segment => segment.caption !== undefined) && opts.cover !== undefined) {
      const [top, bottom] = String(opts.cover).split(',').map((v) => Number(v.trim()));
      params.cover = { top, bottom };
    }
  }
  if (opts.op === 'reframe') {
    const hasSize = typeof opts.width === 'number' && typeof opts.height === 'number';
    if (!opts.aspect && !hasSize) fail('E_ARGS', 'reframe requires --aspect (9:16, 1:1, 4:5, 16:9 or W:H) or both --width and --height');
    if (opts.mode !== undefined && !REFRAME_MODES.includes(opts.mode)) fail('E_ARGS', `reframe --mode must be one of: ${REFRAME_MODES.join(', ')}`);
    for (const [key, label] of [['focusX', '--focus-x'], ['focusY', '--focus-y']]) {
      if (typeof opts[key] === 'number' && (opts[key] < 0 || opts[key] > 1)) fail('E_ARGS', `${label} must be between 0 and 1`);
    }
    if (opts.aspect) params.aspect = opts.aspect;
    if (opts.mode) params.mode = opts.mode;
    if (opts.padColor) params.padColor = opts.padColor;
    if (opts.focusPlan !== undefined) params.focusPlan = opts.focusPlan;
  }

  if (OUTPUT_OPS.has(opts.op)) {
    const out = await outputFile(opts.outputPath);
    params.outputAbsPath = out.finalPath;
    params.requestedOutputAbsPath = out.requested;
    params.outputRenamed = out.renamed;
  }

  for (const [from, to] of [
    ['start', 'start'],
    ['duration', 'duration'],
    ['x', 'x'],
    ['y', 'y'],
    ['noiseDb', 'noiseDb'],
    ['minSilenceSec', 'minSilenceSec'],
    ['padSec', 'padSec'],
    ['minKeepSec', 'minKeepSec'],
    ['width', 'width'],
    ['height', 'height'],
    ['focusX', 'focusX'],
    ['focusY', 'focusY'],
  ]) {
    if (typeof opts[from] === 'number') params[to] = opts[from];
  }
  if (opts.fillers.length) params.fillers = opts.fillers;

  const { requestedOutputAbsPath, outputRenamed, ...editParams } = params;
  const { editVideo } = require('./lib/video_edit_core.cjs');
  const result = normalizeEditFailure(opts, await editVideo(editParams));
  if (result.ok === false) {
    fail(result.errorCode, result.message, result.dub_fit_issues ? { dub_fit_issues: result.dub_fit_issues } : {});
  }

  const payload = { ok: true, op: opts.op, ...result };
  if (result.changed === false) {
    const match = opts.op === 'remove_fillers' ? 'matching filler words in the transcript' : 'silence eligible for trimming';
    payload.text = `No ${match}. No output written. Continue with the current input and verify the cut.`;
    return payload;
  }
  if (editParams.cover) payload.cover = [editParams.cover.top, editParams.cover.bottom].join(',');
  if (opts.op === 'probe') payload.text = 'probe metadata is available in probe.';
  else if (opts.op === 'loudness') payload.text = 'loudness measurement is available in loudness.';
  else if (opts.op === 'normalize_loudness') {
    if (result.path) payload.media = `chat-media://local/${result.path}`;
    payload.text = `normalize_loudness wrote ${result.path}; measured loudness is available in loudness.`;
  }
  else if (opts.op === 'captions') {
    payload.text = `captions wrote ${result.captions} captions to ${result.path}${outputRenamed ? ` (renamed from ${requestedOutputAbsPath})` : ''}.`
      + (result.unmatched_emphasis ? ` Not in the transcript, so not highlighted: ${result.unmatched_emphasis.join(', ')}; use the words as the captions write them.` : '')
      + (result.unmatched_fixes ? ` Not in the transcript, so not corrected: ${result.unmatched_fixes.join(', ')}.` : '')
      + (result.unmatched_headings ? ` Not in the transcript, so not shown: ${result.unmatched_headings.join(', ')}.` : '');
  }
  else if (result.path) {
    payload.media = `chat-media://local/${result.path}`;
    const reframed = result.reframe ? ` at ${result.reframe.canvas} (${result.reframe.mode})` : '';
    const length = typeof result.duration_sec === 'number' ? `, ${result.duration_sec}s long` : '';
    payload.text = `${opts.op} wrote ${result.path}${reframed}${outputRenamed ? ` (renamed from ${requestedOutputAbsPath})` : ''}${length}.`
      + (result.caption_cues ? ` Contains ${result.caption_cues.length} burned captions timed to the placed dub.` : '')
      + (result.warning ? ` ${result.warning}` : '');
  }
  return payload;
};

// Argument parsing is pure; exposed for tests of the accepted forms.
module.exports.parseArgs = parseArgs;
