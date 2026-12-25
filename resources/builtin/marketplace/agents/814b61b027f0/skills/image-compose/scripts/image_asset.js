'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const rawPhoto = require('./raw_photo');

const MAX_AREA = 100_000_000;
const MAX_DIMENSION = 16_384;
const RESIZE_KERNELS = Object.freeze(['nearest', 'cubic', 'mitchell', 'lanczos2', 'lanczos3']);
const MAX_OPERATIONS = 16;
const MAX_LAYERS = 16;
const MAX_BATCH_ITEMS = 128;
// Sampling decodes once into memory: 40 MP of 8-bit RGBA is 160 MB.
const MAX_SAMPLE_AREA = 40_000_000;
const MAX_SAMPLE_POINTS = 64;
const MAX_SAMPLE_REGIONS = 16;
// Text location analyses at most 4 MP (about 100 MB of working buffers); a
// larger image or region is scaled down and boxes are mapped back.
const MAX_LOCATE_ANALYSIS = 4_000_000;
const MAX_LOCATE_LINES = 60;
const UNIFORM_LUMA_SPREAD = 6;
const MAX_LOCATE_GLYPHS = 20_000;
const MASKED_COMPOSITE_MAX_PIXELS = 16_777_216;
const OUTPUT_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.avif', '.tif', '.tiff']);
const MIRROR_DIRECTIONS = { flip: 'vertical (top to bottom)', flop: 'horizontal (left to right)' };

function fail(code, message) {
  const error = new Error(`${code}: ${message}`);
  error.code = code;
  throw error;
}

function record(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function parseArgs(args) {
  const out = { project: '', request: '' };
  for (let index = 0; index < args.length; index += 1) {
    const current = args[index];
    const next = () => {
      if (index + 1 >= args.length) fail('E_IMAGE_ASSET_ARGS', `${current} requires a value`);
      index += 1;
      return args[index];
    };
    if (current === '--project' || current === '--project-dir') out.project = next();
    else if (current === '--request' || current === '-r') out.request = next();
    else fail('E_IMAGE_ASSET_ARGS', `unknown argument: ${current}`);
  }
  if (!out.project || !out.request) fail('E_IMAGE_ASSET_ARGS', '--project and --request are required');
  return out;
}

function realOrResolve(candidate) {
  try { return fs.realpathSync(candidate); }
  catch {
    let existing = path.resolve(candidate);
    const missing = [];
    while (existing !== path.dirname(existing)) {
      try { existing = fs.realpathSync(existing); break; }
      catch { missing.unshift(path.basename(existing)); existing = path.dirname(existing); }
    }
    return missing.length ? path.join(existing, ...missing) : existing;
  }
}

function inside(root, candidate) {
  const rel = path.relative(realOrResolve(root), realOrResolve(candidate));
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}

function projectPath(root, raw, label) {
  const value = String(raw || '').trim();
  if (!value) fail('E_IMAGE_ASSET_PATH', `${label} is required`);
  const candidate = realOrResolve(path.resolve(root, value));
  if (!inside(root, candidate)) {
    const recovery = label === 'request'
      ? '. Create the operation JSON inside --project and pass its path to --request relative to --project.'
        + ' For a capability check, create asset-capabilities.json containing {"op":"capabilities"}.'
      : '';
    fail('E_IMAGE_ASSET_PATH', `${label} must stay inside the project${recovery}`);
  }
  return candidate;
}

function integer(value, label, min = 0, max = MAX_DIMENSION) {
  const result = Number(value);
  if (!Number.isInteger(result) || result < min || result > max) fail('E_IMAGE_ASSET_ARGUMENT', `${label} must be an integer from ${min} to ${max}`);
  return result;
}

function optionalInteger(value, label, min = 0, max = MAX_DIMENSION) {
  return value === undefined ? undefined : integer(value, label, min, max);
}

async function sharpFactory() {
  try {
    const sharp = require('sharp');
    // libvips' file cache can keep completed inputs/outputs locked for the
    // lifetime of an Electron worker on Windows. Preserve memory/item caching,
    // but release filesystem handles as soon as each pipeline completes.
    if (process.platform === 'win32') sharp.cache({ files: 0 });
    return sharp;
  }
  catch (error) { fail('E_SHARP_UNAVAILABLE', `Sharp is unavailable: ${error.message}`); }
}

async function inspectImage(file) {
  const sharp = await sharpFactory();
  let metadata;
  try { metadata = await sharp(file, { failOn: 'error', limitInputPixels: MAX_AREA }).metadata(); }
  catch (error) { fail('E_IMAGE_ASSET_INVALID', `image is unreadable: ${error.message}`); }
  if (!metadata.format || !metadata.width || !metadata.height) fail('E_IMAGE_ASSET_INVALID', 'image has no dimensions');
  if (metadata.width > MAX_DIMENSION || metadata.height > MAX_DIMENSION || metadata.width * metadata.height > MAX_AREA) fail('E_IMAGE_ASSET_LIMIT', 'image exceeds the dimension limit');
  return { format: metadata.format, width: metadata.width, height: metadata.height, channels: metadata.channels || 0, bytes: fs.statSync(file).size };
}

function normalizeOperation(raw, index) {
  if (!record(raw)) fail('E_IMAGE_ASSET_ARGUMENT', `operations[${index}] must be an object`);
  const type = String(raw.type || '').trim();
  if (type === 'auto_orient' || type === 'grayscale' || Object.hasOwn(MIRROR_DIRECTIONS, type)) return { type };
  if (type === 'modulate') {
    const result = { type };
    for (const [key, min, max] of [['brightness', 0, 4], ['saturation', 0, 4], ['hue', -180, 180], ['lightness', -100, 100]]) {
      if (raw[key] === undefined) continue;
      if (typeof raw[key] !== 'number' || !Number.isFinite(raw[key]) || raw[key] < min || raw[key] > max) {
        fail('E_IMAGE_ASSET_ARGUMENT', `operations[${index}].${key} must be a number from ${min} to ${max}`);
      }
      result[key] = raw[key];
    }
    return result;
  }
  if (type === 'linear') {
    const coefficient = (value, fallback, key, min, max) => {
      if (value === undefined) return fallback;
      const values = Array.isArray(value) ? value : [value];
      if ((Array.isArray(value) && values.length !== 3) || values.some(v => typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max)) {
        fail('E_IMAGE_ASSET_ARGUMENT', `operations[${index}].${key} must be a number or three RGB numbers from ${min} to ${max}`);
      }
      return value;
    };
    let a = coefficient(raw.a, 1, 'a', 0, 16);
    let b = coefficient(raw.b, 0, 'b', -255, 255);
    if (Array.isArray(a) && !Array.isArray(b)) b = [b, b, b];
    if (Array.isArray(b) && !Array.isArray(a)) a = [a, a, a];
    return { type, a, b };
  }
  if (type === 'resize') {
    const width = optionalInteger(raw.width, `operations[${index}].width`, 1);
    const height = optionalInteger(raw.height, `operations[${index}].height`, 1);
    if (!width && !height) fail('E_IMAGE_ASSET_ARGUMENT', `operations[${index}] resize requires width or height`);
    if (width && height && width * height > MAX_AREA) fail('E_IMAGE_ASSET_LIMIT', 'resize output exceeds the area limit');
    const fit = raw.fit === undefined ? undefined : String(raw.fit);
    if (fit && !['cover', 'contain', 'fill', 'inside', 'outside'].includes(fit)) fail('E_IMAGE_ASSET_ARGUMENT', `operations[${index}].fit is invalid`);
    const kernel = raw.kernel === undefined ? undefined : String(raw.kernel);
    if (kernel && !RESIZE_KERNELS.includes(kernel)) {
      fail('E_IMAGE_ASSET_ARGUMENT', `operations[${index}].kernel ${JSON.stringify(kernel.slice(0, 80))} is invalid. Supported values: ${RESIZE_KERNELS.join(', ')}`);
    }
    return { type, width, height, fit, kernel, position: raw.position === undefined ? undefined : String(raw.position), without_enlargement: raw.without_enlargement === true };
  }
  if (type === 'extract') return {
    type,
    left: integer(raw.left, `operations[${index}].left`),
    top: integer(raw.top, `operations[${index}].top`),
    width: integer(raw.width, `operations[${index}].width`, 1),
    height: integer(raw.height, `operations[${index}].height`, 1),
  };
  if (type === 'extend') return {
    type,
    top: optionalInteger(raw.top, `operations[${index}].top`) || 0,
    bottom: optionalInteger(raw.bottom, `operations[${index}].bottom`) || 0,
    left: optionalInteger(raw.left, `operations[${index}].left`) || 0,
    right: optionalInteger(raw.right, `operations[${index}].right`) || 0,
    background: String(raw.background || '#00000000'),
  };
  if (type === 'rotate') {
    const angle = Number(raw.angle);
    if (!Number.isFinite(angle) || Math.abs(angle) > 3600) fail('E_IMAGE_ASSET_ARGUMENT', `operations[${index}].angle is invalid`);
    return { type, angle, background: String(raw.background || '#00000000') };
  }
  if (type === 'blur' || type === 'sharpen') {
    const sigma = raw.sigma === undefined ? undefined : Number(raw.sigma);
    if (sigma !== undefined && (!Number.isFinite(sigma) || sigma < 0.3 || sigma > 1000)) fail('E_IMAGE_ASSET_ARGUMENT', `operations[${index}].sigma is invalid`);
    return { type, sigma };
  }
  if (type === 'flatten' || type === 'trim') return { type, background: String(raw.background || (type === 'flatten' ? '#ffffff' : '#00000000')) };
  const mirrorTypes = Object.entries(MIRROR_DIRECTIONS).map(([name, direction]) => `"${name}": ${direction}`).join(', ');
  fail('E_IMAGE_ASSET_ARGUMENT', `operations[${index}].type ${JSON.stringify(type)} is unsupported. Mirror operations: ${mirrorTypes}.`);
}

function applyOperation(pipeline, operation) {
  if (operation.type === 'modulate') {
    const { type, ...parameters } = operation;
    return pipeline.modulate(parameters);
  }
  if (operation.type === 'linear') return pipeline.linear(operation.a, operation.b);
  if (operation.type === 'auto_orient') return pipeline.autoOrient();
  if (operation.type === 'resize') return pipeline.resize({
    width: operation.width, height: operation.height, fit: operation.fit, position: operation.position,
    kernel: operation.kernel, withoutEnlargement: operation.without_enlargement,
  });
  if (operation.type === 'extract') return pipeline.extract(operation);
  if (operation.type === 'extend') return pipeline.extend(operation);
  if (operation.type === 'rotate') return pipeline.rotate(operation.angle, { background: operation.background });
  if (operation.type === 'flip') return pipeline.flip();
  if (operation.type === 'flop') return pipeline.flop();
  if (operation.type === 'grayscale') return pipeline.grayscale();
  if (operation.type === 'blur') return operation.sigma === undefined ? pipeline.blur() : pipeline.blur(operation.sigma);
  if (operation.type === 'sharpen') return operation.sigma === undefined ? pipeline.sharpen() : pipeline.sharpen({ sigma: operation.sigma });
  if (operation.type === 'flatten') return pipeline.flatten({ background: operation.background });
  return pipeline.trim({ background: operation.background });
}

// Sharp's PNG quality option enables palette quantization, even at 92.
function usesDefaultPng(extension, quality) {
  return extension === '.png' && quality === undefined;
}

async function formatPipeline(pipeline, extension, quality, preserveColors = false) {
  if (extension === '.png') return preserveColors ? pipeline.png() : pipeline.png({ quality });
  if (extension === '.webp') return pipeline.webp({ quality });
  if (extension === '.avif') return pipeline.avif({ quality });
  if (extension === '.jpg' || extension === '.jpeg') return pipeline.jpeg({ quality });
  return pipeline.tiff({ quality });
}

async function processAsset(root, request, exclusivePublish = false, signal) {
  const input = projectPath(root, request.input_path, 'input_path');
  const output = projectPath(root, request.output_path, 'output_path');
  const receiptRaw = `${output}.image-normalization.json`;
  if (fs.existsSync(receiptRaw) && fs.lstatSync(receiptRaw).isSymbolicLink()) fail('E_IMAGE_ASSET_PATH', 'normalization receipt must not be a symlink');
  const receiptPath = projectPath(root, receiptRaw, 'normalization receipt');
  if (!fs.existsSync(input) || !fs.statSync(input).isFile()) fail('E_IMAGE_ASSET_MISSING', 'input_path is not a file');
  const raw = request.raw === undefined ? undefined : rawPhoto.settings(request.raw);
  const color = normalizeColor(request.color, !!raw);
  if (raw && input === output) fail('E_RAW_ARGUMENT', 'RAW development must preserve the original');
  const extension = path.extname(output).toLowerCase();
  if (!OUTPUT_EXTENSIONS.has(extension)) fail('E_IMAGE_ASSET_FORMAT', 'output_path extension is unsupported');
  if (fs.existsSync(output) && request.overwrite !== true) fail('E_IMAGE_ASSET_EXISTS', 'output_path already exists; choose a new path or explicitly set overwrite=true');
  const operations = Array.isArray(request.operations) ? request.operations : [];
  if (operations.length > MAX_OPERATIONS) fail('E_IMAGE_ASSET_LIMIT', `at most ${MAX_OPERATIONS} operations are allowed`);
  const layers = Array.isArray(request.composite_layers) ? request.composite_layers : [];
  if (layers.length > MAX_LAYERS) fail('E_IMAGE_ASSET_LIMIT', `at most ${MAX_LAYERS} composite layers are allowed`);
  const quality = request.quality === undefined ? 92 : integer(request.quality, 'quality', 1, 100);
  const sharp = await sharpFactory();
  const normalized = operations.map(normalizeOperation);
  const canNormalize = !raw && !color && input !== output && !layers.length && normalized.length <= 1
    && normalized.every(op => op.type === 'resize' && (!op.kernel || op.kernel === 'lanczos3') && !op.without_enlargement);
  const inputHash = canNormalize ? crypto.createHash('sha256').update(fs.readFileSync(input)).digest('hex') : '';
  const rawInputHash = raw ? await fileHash(input) : undefined;
  let rawDir;
  try {
    let processedInput = input;
    if (raw) {
      rawDir = await fs.promises.mkdtemp(path.join(root, '.raw-'));
      processedInput = path.join(rawDir, 'developed.tiff');
      const timeout = request.timeout_ms === undefined ? 600_000 : integer(request.timeout_ms, 'timeout_ms', 1000, 1_800_000);
      await rawPhoto.develop(input, processedInput, raw, timeout, signal);
    }
    let colorWarning = false;
    let pipeline = sharp(processedInput, { failOn: color ? 'warning' : 'error', limitInputPixels: MAX_AREA });
    if (color) pipeline.on('warning', () => { colorWarning = true; });
    if (color) {
      const metadata = await pipeline.metadata();
      validateProfile(metadata.icc);
      pipeline = pipeline.withIccProfile('srgb');
    }
    // Sharp premultiplies alpha for resizing. With 8-bit intermediates even
    // nearest sampling drops color bits, especially at low opacity. Stay in
    // floating point for unprofiled sRGB PNG sampling with no other effects.
    if (!color && !raw && !layers.length && usesDefaultPng(extension, request.quality)
      && normalized.some(op => op.type === 'resize' && op.kernel === 'nearest')
      && normalized.every(op => op.type === 'extract' || (op.type === 'resize' && op.kernel === 'nearest'))) {
      const meta = await pipeline.metadata();
      if (meta.format === 'png' && meta.space === 'srgb' && meta.depth === 'uchar' && meta.hasAlpha && !meta.hasProfile) {
        pipeline = pipeline.pipelineColourspace('scrgb');
      }
    }
    normalized.forEach((operation) => { pipeline = applyOperation(pipeline, operation); });
    if (layers.length) {
      pipeline = pipeline.composite(layers.map((layer, index) => {
        if (!record(layer)) fail('E_IMAGE_ASSET_ARGUMENT', `composite_layers[${index}] must be an object`);
        return {
          input: projectPath(root, layer.path, `composite_layers[${index}].path`),
          left: optionalInteger(layer.left, `composite_layers[${index}].left`),
          top: optionalInteger(layer.top, `composite_layers[${index}].top`),
          blend: layer.blend === undefined ? undefined : String(layer.blend),
        };
      }));
    }
    const preservePngColors = Boolean(color) || usesDefaultPng(extension, request.quality);
    pipeline = await formatPipeline(pipeline, extension, quality, preservePngColors);
    fs.mkdirSync(path.dirname(output), { recursive: true });
    const temporary = `${output}.${crypto.randomUUID()}.tmp${extension}`;
    try {
      await pipeline.toFile(temporary);
      if (colorWarning) fail('E_IMAGE_ASSET_COLOR', 'color conversion emitted a diagnostic; inspect the source profile before delivery');
      const info = await inspectImage(temporary);
      if (signal?.aborted) fail('E_RAW_CANCELLED', 'RAW processing was cancelled; preserve the originals and resume unfinished photos');
      if (color) {
        const metadata = await sharp(temporary).metadata();
        if (!metadata.icc) fail('E_IMAGE_ASSET_COLOR', 'output color profile is missing');
      }
      if (rawInputHash && await fileHash(input) !== rawInputHash) fail('E_RAW_SOURCE_CHANGED', 'RAW changed during processing; preserve it and rerun with a new output');
      // Replace directly: deleting the destination first loses it if rename fails.
      if (!exclusivePublish) fs.renameSync(temporary, output);
      else {
        // A concurrent worker must not replace a delivery that appeared after
        // the preflight. A same-directory hard link publishes without clobbering.
        fs.linkSync(temporary, output);
        fs.unlinkSync(temporary);
      }
      // The host replays this hint against a recorded provider ancestor. It is
      // never an authority to mark a composite or arbitrary output as generated.
      fs.rmSync(receiptPath, { force: true });
      const format = extension === '.jpg' || extension === '.jpeg' ? 'jpeg' : extension.slice(1);
      if (canNormalize && ['png', 'jpeg', 'webp'].includes(format)) {
        const before = await inspectImage(input);
        if (before.width * info.height === before.height * info.width) {
          fs.writeFileSync(receiptPath, JSON.stringify({
            schema_version: 1, input_path: path.relative(root, input), input_sha256: inputHash,
            output_sha256: crypto.createHash('sha256').update(fs.readFileSync(output)).digest('hex'),
            format, quality, resize: normalized.length === 1,
          }));
        }
      }
      return { ok: true, op: 'process', output_path: output, ...info, engine: 'image-compose-skill-sharp', model_calls: 0,
        ...(raw ? { raw_developed: true, raw_engine: { name: 'libraw', version: rawPhoto.VERSION }, raw } : {}),
        ...(color ? { color: { output: 'srgb', icc_embedded: true } } : {}) };
    } catch (error) {
      try { fs.unlinkSync(temporary); } catch { /* ignore */ }
      throw error;
    }
  } finally { if (rawDir) await fs.promises.rm(rawDir, { recursive: true, force: true }); }
}

function normalizeColor(value, raw = false) {
  if (value === undefined) return raw ? { output: 'srgb' } : undefined;
  if (!record(value) || Object.keys(value).some(key => key !== 'output') || value.output !== 'srgb') {
    fail('E_IMAGE_ASSET_COLOR', 'color.output must be srgb');
  }
  return { output: 'srgb' };
}

function validateProfile(icc) {
  if (!icc) return;
  if (icc.length < 132 || icc.length > 4_194_304 || icc.readUInt32BE(0) !== icc.length
    || icc.toString('ascii', 36, 40) !== 'acsp') fail('E_IMAGE_ASSET_COLOR', 'input color profile is invalid');
  const count = icc.readUInt32BE(128);
  if (count > 1024 || 132 + count * 12 > icc.length) fail('E_IMAGE_ASSET_COLOR', 'input color profile is invalid');
  for (let i = 0; i < count; i++) {
    const offset = icc.readUInt32BE(136 + i * 12), bytes = icc.readUInt32BE(140 + i * 12);
    if (offset < 132 + count * 12 || offset + bytes > icc.length) fail('E_IMAGE_ASSET_COLOR', 'input color profile is invalid');
  }
}

async function fileHash(file) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

async function maskedComposite(root, request) {
  const input = projectPath(root, request.input_path, 'input_path');
  const background = projectPath(root, request.background_path, 'background_path');
  const mask = projectPath(root, request.mask_path, 'mask_path');
  const output = projectPath(root, request.output_path, 'output_path');
  if ([input, background, mask].includes(output)) fail('E_IMAGE_ASSET_PATH', 'masked output must not replace any source');
  if (path.extname(output).toLowerCase() !== '.png') fail('E_IMAGE_ASSET_FORMAT', 'exact masked composition requires PNG output');
  if (fs.existsSync(output)) fail('E_IMAGE_ASSET_EXISTS', 'output_path already exists; choose a new path');
  const sharp = await sharpFactory();
  const metadata = [];
  for (const file of [input, background, mask]) metadata.push(await sharp(file, { failOn: 'error', limitInputPixels: 16_777_216 }).metadata());
  const [sourceInfo, replacementInfo, maskInfo] = metadata;
  if (metadata.some(info => info.width !== sourceInfo.width || info.height !== sourceInfo.height)) fail('E_IMAGE_ASSET_MASK', 'source, background and mask dimensions must match');
  if ([sourceInfo, replacementInfo].some(info => info.depth !== 'uchar' || info.space !== 'srgb')) fail('E_IMAGE_ASSET_MASK', 'exact masked composition supports only 8-bit sRGB inputs');
  if (maskInfo.depth !== 'uchar') fail('E_IMAGE_ASSET_MASK', 'mask must contain 8-bit opaque black and white pixels');
  const source = await sharp(input, { limitInputPixels: 16_777_216 }).ensureAlpha().raw().toBuffer();
  const replacement = await sharp(background, { limitInputPixels: 16_777_216 }).ensureAlpha().raw().toBuffer();
  const selection = await sharp(mask, { limitInputPixels: 16_777_216 }).ensureAlpha().raw().toBuffer();
  const pixels = sourceInfo.width * sourceInfo.height;
  if ([source, replacement, selection].some(buffer => buffer.length !== pixels * 4)) fail('E_IMAGE_ASSET_MASK', 'decoded inputs must be RGBA');
  const result = Buffer.from(source);
  let protectedPixels = 0;
  for (let offset = 0; offset < result.length; offset += 4) {
    const value = selection[offset];
    if ((value !== 0 && value !== 255) || selection[offset + 1] !== value || selection[offset + 2] !== value || selection[offset + 3] !== 255) {
      fail('E_IMAGE_ASSET_MASK', 'mask must be opaque black (preserve) or white (replace); feathered masks are unsupported');
    }
    if (value === 255) replacement.copy(result, offset, offset, offset + 4);
    else protectedPixels += 1;
  }
  fs.mkdirSync(path.dirname(output), { recursive: true });
  const temporary = `${output}.${crypto.randomUUID()}.tmp.png`;
  try {
    await sharp(result, { raw: { width: sourceInfo.width, height: sourceInfo.height, channels: 4 } }).png().toFile(temporary);
    const decoded = await sharp(temporary).ensureAlpha().raw().toBuffer();
    if (!decoded.equals(result)) fail('E_IMAGE_ASSET_MASK', 'lossless output verification failed');
    fs.linkSync(temporary, output);
    return { ok: true, op: 'masked_composite', output_path: output, width: sourceInfo.width, height: sourceInfo.height,
      format: 'png', protected_pixels: protectedPixels, protected_pixels_verified: true, model_calls: 0 };
  } finally {
    await fs.promises.rm(temporary, { force: true });
  }
}

// A completed item's receipt binds source bytes, effective parameters and output
// bytes. Missing/stale receipts never grant permission to replace a delivery.
async function batchAssets(root, request, signal) {
  if (!Array.isArray(request.items) || request.items.length < 1 || request.items.length > MAX_BATCH_ITEMS) {
    fail('E_IMAGE_ASSET_LIMIT', `batch requires 1-${MAX_BATCH_ITEMS} items`);
  }
  const jobs = request.items.map((item, index) => {
    if (!record(item)) fail('E_IMAGE_ASSET_ARGUMENT', `items[${index}] must be an object`);
    const effective = {
      ...item, op: 'process', overwrite: false,
      operations: item.operations === undefined ? (request.operations === undefined ? [] : request.operations) : item.operations,
      quality: item.quality === undefined ? request.quality : item.quality,
      raw: item.raw === undefined ? request.raw : item.raw,
      color: item.color === undefined ? request.color : item.color,
    };
    if (!Array.isArray(effective.operations) || effective.operations.length > MAX_OPERATIONS) fail('E_IMAGE_ASSET_ARGUMENT', 'operations must be an array of at most 16 operations');
    if (item.composite_layers !== undefined) fail('E_IMAGE_ASSET_ARGUMENT', 'batch photo adjustments do not accept composite_layers');
    const operations = effective.operations.map(normalizeOperation);
    const quality = effective.quality === undefined ? 92 : integer(effective.quality, 'quality', 1, 100);
    const raw = effective.raw === undefined ? undefined : rawPhoto.settings(effective.raw);
    const color = normalizeColor(effective.color, !!raw);
    const input = projectPath(root, item.input_path, 'input_path');
    const output = projectPath(root, item.output_path, 'output_path');
    if (!OUTPUT_EXTENSIONS.has(path.extname(output).toLowerCase())) fail('E_IMAGE_ASSET_FORMAT', 'output_path extension is unsupported');
    const receiptRaw = `${output}.image-batch.json`;
    if (fs.existsSync(receiptRaw) && fs.lstatSync(receiptRaw).isSymbolicLink()) fail('E_IMAGE_ASSET_PATH', 'batch receipt must not be a symlink');
    const receipt = projectPath(root, receiptRaw, 'batch receipt');
    const normalizationReceipt = projectPath(root, `${output}.image-normalization.json`, 'normalization receipt');
    return { effective, input, output, receipt, normalizationReceipt, operations, quality, raw, color };
  });
  const sources = new Set(jobs.map(job => job.input));
  const destinations = new Set();
  for (const job of jobs) {
    for (const destination of [job.output, job.receipt, job.normalizationReceipt]) {
      if (sources.has(destination) || destinations.has(destination)) fail('E_IMAGE_ASSET_PATH', 'batch outputs must be unique and must not replace any source');
      destinations.add(destination);
    }
  }
  const results = [];
  const sharp = await sharpFactory();
  for (const job of jobs) {
    if (signal?.aborted) {
      results.push({ status: 'pending', output_path: job.output });
      continue;
    }
    let temporary;
    try {
      // Decode before processing so a corrupt input has a stable recoverable
      // signal and cannot prevent later independent photos from completing.
      if (!job.raw) await inspectImage(job.input);
      const inputHash = await fileHash(job.input);
      const fingerprint = crypto.createHash('sha256').update(JSON.stringify({
        schema_version: 1, engine_versions: { sharp: sharp.versions.sharp, vips: sharp.versions.vips },
        input_path: path.relative(root, job.input), input_sha256: inputHash,
        output_path: path.relative(root, job.output), operations: job.operations, quality: job.quality,
        ...(!job.color && usesDefaultPng(path.extname(job.output).toLowerCase(), job.effective.quality)
          ? { png_encoding: 'true-color' } : {}),
        ...(job.raw ? { raw: job.raw, raw_engine: rawPhoto.engine().identity, raw_version: rawPhoto.VERSION, raw_recipe: rawPhoto.RECIPE_VERSION } : {}),
        ...(job.color ? { color: job.color } : {}),
      })).digest('hex');
      if (fs.existsSync(job.output)) {
        let prior;
        try { prior = JSON.parse(await fs.promises.readFile(job.receipt, 'utf8')); } catch { /* unverified output stays protected */ }
        if (prior?.schema_version === 1 && prior.request_sha256 === fingerprint && prior.output_sha256 === await fileHash(job.output)) {
          results.push({ status: 'reused', output_path: job.output });
          continue;
        }
        fail('E_IMAGE_ASSET_EXISTS', 'output differs from this request or has no valid receipt; choose a new output path');
      }
      const result = await processAsset(root, job.effective, true, signal);
      if (await fileHash(job.input) !== inputHash) fail('E_IMAGE_ASSET_SOURCE_CHANGED', 'source changed during processing; inspect the candidate before continuing');
      const receipt = {
        schema_version: 1, request_sha256: fingerprint,
        engine_versions: { sharp: sharp.versions.sharp, vips: sharp.versions.vips },
        input_path: path.relative(root, job.input), input_sha256: inputHash,
        operations: job.operations, quality: job.quality,
        ...(job.raw ? { raw: job.raw, raw_engine: { name: 'libraw', version: rawPhoto.VERSION, identity: rawPhoto.engine().identity } } : {}),
        ...(job.color ? { color: job.color } : {}),
        output_path: path.relative(root, job.output), output_sha256: await fileHash(job.output),
      };
      temporary = `${job.receipt}.${crypto.randomUUID()}.tmp`;
      await fs.promises.writeFile(temporary, JSON.stringify(receipt));
      await fs.promises.rename(temporary, job.receipt);
      results.push({ ...result, status: 'completed', receipt_path: job.receipt });
    } catch (error) {
      results.push({ status: 'failed', input_path: job.input, output_path: job.output, error_code: error.code || 'E_IMAGE_ASSET_PROCESS', message: 'Photo was not completed. Preserve existing files, repair the input or choose a new output path, then resume the batch.' });
    } finally {
      if (temporary) await fs.promises.rm(temporary, { force: true });
    }
  }
  const count = status => results.filter(item => item.status === status).length;
  return { ok: count('failed') === 0 && count('pending') === 0, op: 'batch', model_calls: 0, completed: count('completed'), reused: count('reused'), failed: count('failed'),
    ...(count('pending') ? { pending: count('pending') } : {}), items: results };
}

function regionStats(data, width, left, top, regionWidth, regionHeight) {
  const histograms = [new Uint32Array(256), new Uint32Array(256), new Uint32Array(256)];
  const sums = [0, 0, 0];
  const squares = [0, 0, 0];
  let alpha = 0;
  for (let y = top; y < top + regionHeight; y += 1) {
    for (let x = left; x < left + regionWidth; x += 1) {
      const index = (y * width + x) * 4;
      for (let channel = 0; channel < 3; channel += 1) {
        const value = data[index + channel];
        histograms[channel][value] += 1;
        sums[channel] += value;
        squares[channel] += value * value;
      }
      alpha += data[index + 3];
    }
  }
  const count = regionWidth * regionHeight;
  const median = (histogram) => {
    let seen = 0;
    for (let value = 0; value < 256; value += 1) {
      seen += histogram[value];
      if (seen * 2 >= count) return value;
    }
    return 255;
  };
  const round = value => Math.round(value * 100) / 100;
  const mean = sums.map(sum => sum / count);
  return {
    pixels: count,
    mean_rgb: mean.map(round),
    median_rgb: histograms.map(median),
    stdev_rgb: squares.map((square, channel) => round(Math.sqrt(Math.max(0, square / count - mean[channel] ** 2)))),
    mean_alpha: round(alpha / count),
    mean_hex: `#${mean.map(value => Math.round(value).toString(16).padStart(2, '0')).join('')}`,
    luma: round(0.2126 * mean[0] + 0.7152 * mean[1] + 0.0722 * mean[2]),
  };
}

// Read-only measurement for exact colour sampling and set matching. Pixel
// coordinates are as stored, the same space as an `extract` crop.
async function sampleImage(root, request) {
  const input = projectPath(root, request.input_path, 'input_path');
  if (!fs.existsSync(input) || !fs.statSync(input).isFile()) fail('E_IMAGE_ASSET_MISSING', 'input_path is not a file');
  const points = request.points === undefined ? [] : request.points;
  const regions = request.regions === undefined ? [] : request.regions;
  if (!Array.isArray(points) || points.length > MAX_SAMPLE_POINTS) fail('E_IMAGE_ASSET_ARGUMENT', `points must be an array of at most ${MAX_SAMPLE_POINTS} [x, y] pairs`);
  if (!Array.isArray(regions) || regions.length > MAX_SAMPLE_REGIONS) fail('E_IMAGE_ASSET_ARGUMENT', `regions must be an array of at most ${MAX_SAMPLE_REGIONS} rectangles`);
  const sharp = await sharpFactory();
  const metadata = await sharp(input, { failOn: 'error', limitInputPixels: MAX_AREA }).metadata();
  if (!metadata.width || !metadata.height) fail('E_IMAGE_ASSET_FORMAT', 'input_path is not a decodable image');
  if (metadata.width * metadata.height > MAX_SAMPLE_AREA) fail('E_IMAGE_ASSET_LIMIT', `sampling accepts at most ${MAX_SAMPLE_AREA} pixels; crop a region with process first`);
  const { data, info } = await sharp(input, { failOn: 'error', limitInputPixels: MAX_SAMPLE_AREA })
    .toColourspace('srgb').ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const { width, height } = info;
  const sampledPoints = points.map((point, index) => {
    const pair = Array.isArray(point) ? point : record(point) ? [point.x, point.y] : [];
    if (pair.length !== 2) fail('E_IMAGE_ASSET_ARGUMENT', `points[${index}] must be [x, y]`);
    const x = integer(pair[0], `points[${index}].x`, 0, width - 1);
    const y = integer(pair[1], `points[${index}].y`, 0, height - 1);
    const offset = (y * width + x) * 4;
    const rgba = [data[offset], data[offset + 1], data[offset + 2], data[offset + 3]];
    return { x, y, rgba, hex: `#${rgba.slice(0, 3).map(value => value.toString(16).padStart(2, '0')).join('')}` };
  });
  const sampledRegions = regions.map((region, index) => {
    if (!record(region)) fail('E_IMAGE_ASSET_ARGUMENT', `regions[${index}] must be an object`);
    const left = integer(region.left, `regions[${index}].left`, 0, width - 1);
    const top = integer(region.top, `regions[${index}].top`, 0, height - 1);
    const regionWidth = integer(region.width, `regions[${index}].width`, 1, width - left);
    const regionHeight = integer(region.height, `regions[${index}].height`, 1, height - top);
    return { ...(region.id === undefined ? {} : { id: String(region.id).slice(0, 64) }), left, top, width: regionWidth, height: regionHeight,
      ...regionStats(data, width, left, top, regionWidth, regionHeight) };
  });
  return { ok: true, op: 'sample', model_calls: 0, input_path: path.relative(root, input), width, height,
    image: regionStats(data, width, 0, 0, width, height), points: sampledPoints, regions: sampledRegions };
}

const LOCATE_CONTRAST = 28;

// Stroke groups at one resolution: pixels darker (or lighter) than their local
// surroundings, kept when they contrast with the ring around them, then
// grouped into glyphs and lines by size and spacing. The rims of large shapes
// are dropped because their inside has the stroke's colour but no local
// contrast. `limits` are in this resolution's pixels and come from the whole
// image, so a small search region is judged like the full picture.
function detectStrokeLines(luma, W, H, limits) {
  const { radius } = limits;
  const integral = new Float64Array((W + 1) * (H + 1));
  for (let y = 0; y < H; y += 1) {
    let row = 0;
    for (let x = 0; x < W; x += 1) { row += luma[y * W + x]; integral[(y + 1) * (W + 1) + x + 1] = integral[y * (W + 1) + x + 1] + row; }
  }
  const means = new Float32Array(W * H);
  for (let y = 0; y < H; y += 1) {
    const y0 = Math.max(0, y - radius), y1 = Math.min(H, y + radius + 1);
    for (let x = 0; x < W; x += 1) {
      const x0 = Math.max(0, x - radius), x1 = Math.min(W, x + radius + 1);
      means[y * W + x] = (integral[y1 * (W + 1) + x1] - integral[y0 * (W + 1) + x1] - integral[y1 * (W + 1) + x0] + integral[y0 * (W + 1) + x0]) / ((x1 - x0) * (y1 - y0));
    }
  }
  const T = LOCATE_CONTRAST;
  const masks = {};
  const comps = [];
  const seen = new Uint8Array(W * H);
  const stack = new Int32Array(W * H);
  for (const polarity of [1, -1]) {
    const mask = new Uint8Array(W * H);
    for (let i = 0; i < W * H; i += 1) if (polarity * (means[i] - luma[i]) > T) mask[i] = 1;
    masks[polarity] = mask;
    seen.fill(0);
    for (let i = 0; i < W * H; i += 1) {
      if (!mask[i] || seen[i]) continue;
      let top = 0; stack[top++] = i; seen[i] = 1;
      let x0 = W, y0 = H, x1 = 0, y1 = 0, n = 0, sum = 0;
      while (top) {
        const k = stack[--top]; const x = k % W, y = (k - x) / W; n += 1; sum += luma[k];
        if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
        for (let dy = -1; dy <= 1; dy += 1) for (let dx = -1; dx <= 1; dx += 1) {
          const nx = x + dx, ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
          const nk = ny * W + nx;
          if (mask[nk] && !seen[nk]) { seen[nk] = 1; stack[top++] = nk; }
        }
      }
      comps.push({ x0, y0, x1, y1, n, polarity, ink: sum / n });
    }
  }
  const ringLuma = (c, backgroundOnly = false) => {
    const pad = Math.max(2, Math.round((c.y1 - c.y0 + 1) * 0.25));
    const values = [];
    const x0 = Math.max(0, c.x0 - pad), x1 = Math.min(W - 1, c.x1 + pad), y0 = Math.max(0, c.y0 - pad), y1 = Math.min(H - 1, c.y1 + pad);
    const sample = (k) => {
      if (!backgroundOnly || (!masks[1][k] && !masks[-1][k])) values.push(luma[k]);
    };
    for (let x = x0; x <= x1; x += 1) { sample(y0 * W + x); sample(y1 * W + x); }
    for (let y = y0; y <= y1; y += 1) { sample(y * W + x0); sample(y * W + x1); }
    if (backgroundOnly) {
      // Require at least half the perimeter to support a uniform background.
      if (values.length < x1 - x0 + y1 - y0 + 2) return undefined;
      const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
      const variance = values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / values.length;
      return variance < UNIFORM_LUMA_SPREAD ** 2 ? mean : undefined;
    }
    values.sort((a, b) => a - b);
    return values[values.length >> 1];
  };
  let glyphs = comps.filter((c) => {
    const w = c.x1 - c.x0 + 1, h = c.y1 - c.y0 + 1;
    if (h > limits.maxHeight || w > limits.maxWidth || c.n < 6 || (h < 5 && w < 5)) return false;
    if (w * h > 400 && c.n / (w * h) < 0.04) return false;
    if (w / h > 25 || h / w > 25) return false;
    const ring = ringLuma(c);
    c.contrast = c.polarity * (ring - c.ink);
    if (c.contrast <= T) return false;
    let hollow = 0;
    const mask = masks[c.polarity];
    for (let y = c.y0; y <= c.y1; y += 1) for (let x = c.x0; x <= c.x1; x += 1) {
      const k = y * W + x;
      if (!mask[k] && c.polarity * (ring - luma[k]) > T) hollow += 1;
    }
    return hollow <= 0.5 * c.n;
  });
  if (glyphs.length > MAX_LOCATE_GLYPHS) return { lines: null, masks };
  glyphs = glyphs.filter(c => !glyphs.some(o => o.polarity !== c.polarity && o.x0 <= c.x0 && o.y0 <= c.y0 && o.x1 >= c.x1 && o.y1 >= c.y1));
  const height = c => c.y1 - c.y0 + 1;
  // Union by an x-sorted sweep: only boxes within `reach` of each other can join.
  const union = (list, reach, near) => {
    const order = list.map((_, i) => i).sort((a, b) => list[a].x0 - list[b].x0);
    const parent = list.map((_, i) => i);
    const find = (i) => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
    for (let a = 0; a < order.length; a += 1) {
      const first = list[order[a]];
      for (let b = a + 1; b < order.length && list[order[b]].x0 <= first.x1 + reach(first); b += 1) {
        if (near(first, list[order[b]])) parent[find(order[a])] = find(order[b]);
      }
    }
    const groups = new Map();
    list.forEach((item, i) => { const root = find(i); if (!groups.has(root)) groups.set(root, []); groups.get(root).push(item); });
    return [...groups.values()].map(items => ({
      x0: Math.min(...items.map(c => c.x0)), y0: Math.min(...items.map(c => c.y0)),
      x1: Math.max(...items.map(c => c.x1)), y1: Math.max(...items.map(c => c.y1)),
      polarity: items[0].polarity, parts: items.flatMap(c => c.parts || [c]),
    }));
  };
  const tallest = glyphs.reduce((max, c) => Math.max(max, height(c)), 0);
  // Pieces of one glyph (CJK components, the dot of i) touch or nearly touch.
  glyphs = union(glyphs, () => 2, (a, b) => {
    const gx = Math.max(a.x0, b.x0) - Math.min(a.x1, b.x1) - 1, gy = Math.max(a.y0, b.y0) - Math.min(a.y1, b.y1) - 1;
    return a.polarity === b.polarity && gx <= 1 && gy <= Math.max(2, 0.12 * Math.max(height(a), height(b)));
  });
  const sameLine = (a, b) => {
    if (a.polarity !== b.polarity) return false;
    const ha = height(a), hb = height(b);
    const overlap = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0) + 1;
    if (overlap < 0.5 * Math.min(ha, hb)) return false;
    if (Math.max(ha, hb) > 2.5 * Math.min(ha, hb)) {
      // A flat or small glyph (一, -, .) joins only inside the taller one's span.
      const [tall, flat] = ha >= hb ? [a, b] : [b, a];
      if (flat.y0 < tall.y0 - 2 || flat.y1 > tall.y1 + 2) return false;
    }
    return Math.max(a.x0, b.x0) - Math.min(a.x1, b.x1) - 1 <= 1.25 * Math.max(ha, hb);
  };
  let lines = union(glyphs, () => 1.25 * tallest + 1, sameLine);
  // Parts left inside a line's box (the dot of 读) join that line.
  const inside = (a, b) => a.x0 >= b.x0 && a.x1 <= b.x1 && a.y0 >= b.y0 - 2 && a.y1 <= b.y1 + 2;
  lines = union(lines, c => c.x1 - c.x0 + 1, (a, b) => a.polarity === b.polarity && (inside(a, b) || inside(b, a)));
  lines = lines.filter(l => height(l) >= 8);
  const area = l => (l.x1 - l.x0 + 1) * (l.y1 - l.y0 + 1);
  const shared = (a, b) => Math.max(0, Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0) + 1) * Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0) + 1);
  // A shadow's individual stroke rings can cross the foreground itself.
  // Prefer the line's unmarked perimeter on a flat field. Keep local contrast
  // on textured backgrounds, and only measure lines competing for one box.
  const lineContrast = (line) => {
    if (line.contrast !== undefined) return line.contrast;
    const background = ringLuma(line, true);
    let strokePixels = 0;
    let contrastTotal = 0;
    for (const part of line.parts) {
      strokePixels += part.n;
      const contrast = background === undefined ? part.contrast : line.polarity * (background - part.ink);
      contrastTotal += contrast * part.n;
    }
    line.contrast = contrastTotal / strokePixels;
    return line.contrast;
  };
  // Similar overlapping boxes can be the foreground and its offset shadow.
  // Contrast resolves that pair even when the shadow's bounds are larger.
  // For a small enclosed fragment, retain the larger line.
  lines = lines.filter(line => !lines.some(other => {
    if (line.polarity === other.polarity) return false;
    const overlap = shared(line, other);
    if (overlap < 0.6 * area(line)) return false;
    if (overlap >= 0.6 * area(other)) {
      const difference = lineContrast(other) - lineContrast(line);
      if (Math.abs(difference) > T) return difference > 0;
    }
    return area(other) > area(line);
  }));
  return { lines, masks };
}

function halveLuma(luma, W, H) {
  const w = W >> 1, h = H >> 1, out = new Float32Array(w * h);
  for (let y = 0; y < h; y += 1) for (let x = 0; x < w; x += 1) {
    const k = 2 * y * W + 2 * x;
    out[y * w + x] = (luma[k] + luma[k + 1] + luma[k + W] + luma[k + W + 1]) / 4;
  }
  return { luma: out, W: w, H: h };
}

// Text lines in a raster, located without OCR. The same detector runs on the
// analysis image and on two halvings of it: a stroke wider than the local
// window reads as a flat shape at full size and as a stroke when the picture
// is smaller, so headline-sized text is found at a coarser level and small
// text at the finest. `full` is the whole image's size in analysis pixels.
function detectTextLines(luma, W, H, full) {
  const radius = Math.max(7, Math.round(Math.min(full.width, full.height) / 72));
  const boxArea = l => (l.x1 - l.x0 + 1) * (l.y1 - l.y0 + 1);
  const shared = (a, b) => Math.max(0, Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0) + 1) * Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0) + 1);
  const all = [];
  let masks;
  let level = { luma, W, H };
  for (let depth = 0, factor = 1; depth < 3; depth += 1, factor *= 2) {
    if (depth > 0) {
      if (Math.min(level.W, level.H) < 64) break;
      level = halveLuma(level.luma, level.W, level.H);
    }
    const found = detectStrokeLines(level.luma, level.W, level.H, {
      radius, maxHeight: Math.min((full.height / factor) * 0.35, 600), maxWidth: (full.width / factor) * 0.6,
    });
    if (depth === 0) {
      masks = found.masks;
      if (!found.lines) fail('E_IMAGE_ASSET_LIMIT', `more than ${MAX_LOCATE_GLYPHS} stroke candidates; pass a smaller region around the text`);
    }
    const up = c => ({ ...c, x0: c.x0 * factor, y0: c.y0 * factor, x1: Math.min(W, (c.x1 + 1) * factor) - 1, y1: Math.min(H, (c.y1 + 1) * factor) - 1 });
    for (const line of found.lines || []) {
      const mapped = { ...up(line), parts: line.parts.map(up), depth, contrast: medianOf(line.parts.map(part => part.contrast)) };
      if (depth > 0) {
        // Snap a coarse box to the full-resolution ink: pixels that differ
        // from the background just outside it.
        const pad = factor + 2;
        const x0 = Math.max(0, mapped.x0 - pad), x1 = Math.min(W - 1, mapped.x1 + pad), y0 = Math.max(0, mapped.y0 - pad), y1 = Math.min(H - 1, mapped.y1 + pad);
        const edge = [];
        for (let x = x0; x <= x1; x += 1) edge.push(luma[y0 * W + x], luma[y1 * W + x]);
        for (let y = y0; y <= y1; y += 1) edge.push(luma[y * W + x0], luma[y * W + x1]);
        mapped.around = medianOf(edge);
        let left = W, top = H, right = -1, bottom = -1, solid = 0;
        for (let y = y0; y <= y1; y += 1) for (let x = x0; x <= x1; x += 1) {
          if (mapped.polarity * (mapped.around - luma[y * W + x]) > LOCATE_CONTRAST) {
            solid += 1;
            if (x < left) left = x; if (x > right) right = x; if (y < top) top = y; if (y > bottom) bottom = y;
          }
        }
        if (right < left) continue;
        Object.assign(mapped, { x0: left, y0: top, x1: right, y1: bottom });
        // Text leaves most of its box empty; a block, disc or bar fills it,
        // and a row of bars is a row of filled boxes.
        if (solid > 0.7 * boxArea(mapped)) continue;
        const filled = (column) => {
          let ink = 0;
          for (let y = column.y0; y <= column.y1; y += 1) for (let x = column.x0; x <= column.x1; x += 1) {
            if (mapped.polarity * (mapped.around - luma[y * W + x]) > LOCATE_CONTRAST) ink += 1;
          }
          return ink > 0.8 * boxArea(column);
        };
        if (glyphColumns(mapped.parts).every(filled)) continue;
      }
      all.push(mapped);
    }
  }
  // A coarse line that finer lines already account for is the same text seen
  // blurred; otherwise the finer pieces inside it are fragments of its strokes.
  const dropped = new Set();
  for (const coarse of all.filter(l => l.depth > 0).sort((a, b) => b.depth - a.depth)) {
    if (dropped.has(coarse)) continue;
    const finer = all.filter(l => !dropped.has(l) && l.depth < coarse.depth && l.polarity === coarse.polarity && shared(l, coarse) >= 0.6 * boxArea(l));
    const covered = finer.reduce((sum, l) => sum + shared(l, coarse), 0) / boxArea(coarse);
    if (covered >= 0.8 || (finer.length > 1 && covered >= 0.55)) dropped.add(coarse);
    else for (const l of finer) dropped.add(l);
  }
  let lines = all.filter(l => !dropped.has(l));
  // Two lines of opposite polarity on the same spot: a much smaller one is a
  // counter or fragment of the other; a similar-sized one is its shadow or
  // outline, and the more contrasting of the pair is the text. The text's box
  // grows to cover both.
  const lost = new Set();
  for (const line of lines) for (const other of lines) {
    if (line === other || line.polarity === other.polarity || lost.has(line) || lost.has(other)) continue;
    const [small, large] = boxArea(line) <= boxArea(other) ? [line, other] : [other, line];
    if (shared(small, large) < 0.6 * boxArea(small)) continue;
    if (boxArea(large) > 1.6 * boxArea(small)) { lost.add(small); continue; }
    const [text, echo] = line.contrast >= other.contrast ? [line, other] : [other, line];
    Object.assign(text, { x0: Math.min(text.x0, echo.x0), y0: Math.min(text.y0, echo.y0), x1: Math.max(text.x1, echo.x1), y1: Math.max(text.y1, echo.y1) });
    lost.add(echo);
  }
  lines = lines.filter(l => !lost.has(l));
  const tall = l => l.y1 - l.y0 + 1;
  lines.sort((a, b) => (Math.abs(a.y0 - b.y0) < 0.5 * Math.min(tall(a), tall(b)) ? a.x0 - b.x0 : a.y0 - b.y0));
  return { lines, masks };
}

// Glyphs of a line: stroke groups that share a column (the strokes of 二, the
// dot of i) are one glyph, so its height is the character's, not a stroke's.
function glyphColumns(parts) {
  const columns = [];
  for (const part of [...parts].sort((a, b) => a.x0 - b.x0)) {
    const last = columns[columns.length - 1];
    const overlap = last ? Math.min(last.x1, part.x1) - Math.max(last.x0, part.x0) + 1 : 0;
    if (last && overlap >= 0.5 * Math.min(last.x1 - last.x0 + 1, part.x1 - part.x0 + 1)) {
      last.x1 = Math.max(last.x1, part.x1); last.y0 = Math.min(last.y0, part.y0); last.y1 = Math.max(last.y1, part.y1);
    } else columns.push({ x0: part.x0, x1: part.x1, y0: part.y0, y1: part.y1 });
  }
  return columns;
}

function medianOf(values) {
  if (!values.length) return 0;
  const sorted = Float64Array.from(values).sort();
  return sorted[sorted.length >> 1];
}

const hexOf = rgb => `#${rgb.map(value => Math.round(value).toString(16).padStart(2, '0')).join('')}`;

async function writeNewPng(sharp, file, raw, width, height, channels) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${crypto.randomUUID()}.tmp.png`;
  try {
    await sharp(raw, { raw: { width, height, channels } }).png().toFile(temporary);
    fs.linkSync(temporary, file);
  } finally {
    await fs.promises.rm(temporary, { force: true });
  }
}

async function locateText(root, request) {
  const input = projectPath(root, request.input_path, 'input_path');
  if (!fs.existsSync(input) || !fs.statSync(input).isFile()) fail('E_IMAGE_ASSET_MISSING', 'input_path is not a file');
  const select = request.select;
  if (select !== undefined && (!Array.isArray(select) || !select.length || select.length > MAX_LOCATE_LINES
    || select.some(id => !Number.isInteger(id) || id < 1) || new Set(select).size !== select.length)) {
    fail('E_IMAGE_ASSET_ARGUMENT', 'select must list distinct line ids returned by locate_text');
  }
  if ((select === undefined) !== (request.mask_path === undefined)) fail('E_IMAGE_ASSET_ARGUMENT', 'select and mask_path go together: locate first, then pass the chosen line ids with a new mask_path');
  const padding = request.padding === undefined ? undefined : integer(request.padding, 'padding', 0, 256);
  const outputs = {};
  for (const key of ['overlay_path', 'mask_path']) {
    if (request[key] === undefined) continue;
    const file = projectPath(root, request[key], key);
    if (file === input || Object.values(outputs).includes(file)) fail('E_IMAGE_ASSET_PATH', `${key} must be a new file, not the input or another output`);
    if (path.extname(file).toLowerCase() !== '.png') fail('E_IMAGE_ASSET_FORMAT', `${key} must be a .png file`);
    if (fs.existsSync(file)) fail('E_IMAGE_ASSET_EXISTS', `${key} already exists; choose a new path`);
    outputs[key] = file;
  }
  const sharp = await sharpFactory();
  let metadata;
  try { metadata = await sharp(input, { failOn: 'error', limitInputPixels: MAX_AREA }).metadata(); }
  catch (error) { fail('E_IMAGE_ASSET_INVALID', `image is unreadable: ${error.message}`); }
  const { width, height } = metadata;
  if (!width || !height) fail('E_IMAGE_ASSET_FORMAT', 'input_path is not a decodable image');
  if (outputs.mask_path && width * height > MASKED_COMPOSITE_MAX_PIXELS) {
    fail('E_IMAGE_ASSET_LIMIT', `masked_composite accepts at most ${MASKED_COMPOSITE_MAX_PIXELS} pixels; crop the source with process first`);
  }
  let region = { left: 0, top: 0, width, height };
  if (request.region !== undefined) {
    if (!record(request.region)) fail('E_IMAGE_ASSET_ARGUMENT', 'region must be {left, top, width, height}');
    const left = integer(request.region.left, 'region.left', 0, width - 1);
    const top = integer(request.region.top, 'region.top', 0, height - 1);
    region = { left, top, width: integer(request.region.width, 'region.width', 1, width - left), height: integer(request.region.height, 'region.height', 1, height - top) };
  }
  // Analyse the region with some of the picture around it: the detector
  // compares each pixel with its surroundings.
  const context = 3 * Math.max(7, Math.round(Math.min(width, height) / 72));
  const area = { left: Math.max(0, region.left - context), top: Math.max(0, region.top - context) };
  area.width = Math.min(width, region.left + region.width + context) - area.left;
  area.height = Math.min(height, region.top + region.height + context) - area.top;
  const scale = Math.min(1, Math.sqrt(MAX_LOCATE_ANALYSIS / (area.width * area.height)));
  const aw = Math.max(1, Math.round(area.width * scale)), ah = Math.max(1, Math.round(area.height * scale));
  // Stored pixel coordinates, like sample, extract crops and masked_composite.
  let pipeline = sharp(input, { failOn: 'error', limitInputPixels: MAX_AREA }).extract(area);
  if (scale < 1) pipeline = pipeline.resize(aw, ah, { fit: 'fill' });
  const { data } = await pipeline.flatten({ background: '#ffffff' }).toColourspace('srgb').removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const luma = new Float32Array(aw * ah);
  for (let i = 0; i < aw * ah; i += 1) luma[i] = 0.2126 * data[i * 3] + 0.7152 * data[i * 3 + 1] + 0.0722 * data[i * 3 + 2];
  const detected = detectTextLines(luma, aw, ah, { width: width * scale, height: height * scale });
  const masks = detected.masks;
  const toImage = (value, start) => start + value / scale;
  const imageBox = (line) => {
    const left = Math.floor(toImage(line.x0, area.left)), top = Math.floor(toImage(line.y0, area.top));
    const right = Math.min(width, Math.ceil(toImage(line.x1 + 1, area.left))), bottom = Math.min(height, Math.ceil(toImage(line.y1 + 1, area.top)));
    return { left, top, width: right - left, height: bottom - top };
  };
  // A line belongs to the search region when most of it lies inside.
  const found = detected.lines.filter((line) => {
    const box = imageBox(line);
    const w = Math.min(box.left + box.width, region.left + region.width) - Math.max(box.left, region.left);
    const h = Math.min(box.top + box.height, region.top + region.height) - Math.max(box.top, region.top);
    return w > 0 && h > 0 && w * h >= 0.5 * box.width * box.height;
  });
  const lines = found.slice(0, MAX_LOCATE_LINES).map((line, index) => {
    const mask = masks[line.polarity];
    // Ink: the most contrasting quarter of the stroke pixels. A line found at
    // a coarser level has solid strokes the full-size mask marks only at the
    // rim, so take every pixel that differs from the background around it.
    const marked = [];
    for (let y = line.y0; y <= line.y1; y += 1) for (let x = line.x0; x <= line.x1; x += 1) {
      const k = y * aw + x;
      if (line.depth > 0 ? line.polarity * (line.around - luma[k]) > LOCATE_CONTRAST : mask[k]) marked.push(k);
    }
    marked.sort((a, b) => line.polarity * (luma[a] - luma[b]));
    const core = marked.slice(0, Math.max(1, Math.ceil(marked.length / 4)));
    const ink = [0, 1, 2].map(channel => medianOf(core.map(k => data[k * 3 + channel])));
    // Background: unmarked pixels in a ring a quarter of the line height wide.
    const pad = Math.max(2, Math.round((line.y1 - line.y0 + 1) * 0.25));
    const ring = [];
    for (let y = Math.max(0, line.y0 - pad); y <= Math.min(ah - 1, line.y1 + pad); y += 1) {
      for (let x = Math.max(0, line.x0 - pad); x <= Math.min(aw - 1, line.x1 + pad); x += 1) {
        const k = y * aw + x;
        if ((x < line.x0 || x > line.x1 || y < line.y0 || y > line.y1) && !masks[1][k] && !masks[-1][k]) ring.push(k);
      }
    }
    const background = [0, 1, 2].map(channel => medianOf(ring.map(k => data[k * 3 + channel])));
    const ringLuma = ring.map(k => luma[k]);
    const meanLuma = ringLuma.reduce((sum, value) => sum + value, 0) / Math.max(1, ringLuma.length);
    const spread = Math.sqrt(ringLuma.reduce((sum, value) => sum + (value - meanLuma) ** 2, 0) / Math.max(1, ringLuma.length));
    // Glyph height: a full-height glyph (a capital, a digit, a CJK character),
    // taken as the upper quartile so short letters and flat strokes do not
    // set it. Baseline: where most glyphs end.
    const columns = glyphColumns(line.parts);
    const heights = Float64Array.from(columns.map(column => column.y1 - column.y0 + 1)).sort();
    return {
      id: index + 1,
      box: imageBox(line),
      polarity: line.polarity > 0 ? 'dark_text' : 'light_text',
      glyphs: columns.length,
      glyph_height: Math.round(heights[Math.floor(0.75 * (heights.length - 1))] / scale),
      baseline_y: Math.round(toImage(medianOf(columns.map(column => column.y1 + 1)), area.top)),
      ink: { hex: hexOf(ink), rgb: ink.map(Math.round) },
      background: { hex: hexOf(background), rgb: background.map(Math.round), luma_spread: Math.round(spread * 10) / 10, uniform: spread < UNIFORM_LUMA_SPREAD },
    };
  });
  const byId = new Map(lines.map(line => [line.id, line]));
  const unknown = (select || []).filter(id => !byId.has(id));
  if (unknown.length) fail('E_IMAGE_ASSET_ARGUMENT', `select names line ids ${unknown.join(', ')} that this request did not find; valid ids are ${lines.map(line => line.id).join(', ') || 'none'}`);
  let overlayScale;
  if (outputs.overlay_path) {
    // Drawn at most at the analysis size: it is for viewing, the boxes above
    // stay in full-image pixels.
    overlayScale = Math.min(1, Math.sqrt(MAX_LOCATE_ANALYSIS / (width * height)));
    const ow = Math.max(1, Math.round(width * overlayScale)), oh = Math.max(1, Math.round(height * overlayScale));
    const at = value => Math.round(value * overlayScale);
    const stroke = Math.max(2, Math.round(Math.min(ow, oh) / 400));
    const font = Math.max(14, Math.round(Math.min(ow, oh) / 45));
    const marks = lines.map(line => {
      const left = at(line.box.left), top = at(line.box.top), w = Math.max(1, at(line.box.width)), h = Math.max(1, at(line.box.height));
      const labelTop = Math.max(0, top - stroke - font - 4);
      return `<rect x="${left - stroke}" y="${top - stroke}" width="${w + 2 * stroke}" height="${h + 2 * stroke}" fill="none" stroke="#ff00aa" stroke-width="${stroke}"/>`
        + `<rect x="${left - stroke}" y="${labelTop}" width="${Math.ceil(String(line.id).length * font * 0.62) + 8}" height="${font + 4}" fill="#ff00aa"/>`
        + `<text x="${left - stroke + 4}" y="${labelTop + font}" font-family="sans-serif" font-size="${font}" font-weight="700" fill="#ffffff">${line.id}</text>`;
    }).join('');
    const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${ow}" height="${oh}">${marks}</svg>`);
    let base = sharp(input, { failOn: 'error', limitInputPixels: MAX_AREA });
    if (overlayScale < 1) base = base.resize(ow, oh, { fit: 'fill' });
    const flat = await base.flatten({ background: '#ffffff' }).toColourspace('srgb').removeAlpha().png().toBuffer();
    const { data: drawn, info } = await sharp(flat).composite([{ input: svg }]).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    await writeNewPng(sharp, outputs.overlay_path, drawn, info.width, info.height, 3);
  }
  if (outputs.mask_path) {
    const mask = Buffer.alloc(width * height * 4);
    for (let i = 3; i < mask.length; i += 4) mask[i] = 255;
    const selected = select.map(id => byId.get(id));
    for (const line of selected) {
      const grow = padding ?? Math.max(2, Math.round(line.glyph_height * 0.2));
      const x0 = Math.max(0, line.box.left - grow), y0 = Math.max(0, line.box.top - grow);
      const x1 = Math.min(width, line.box.left + line.box.width + grow), y1 = Math.min(height, line.box.top + line.box.height + grow);
      for (let y = y0; y < y1; y += 1) mask.fill(255, (y * width + x0) * 4, (y * width + x1) * 4);
    }
    await writeNewPng(sharp, outputs.mask_path, mask, width, height, 4);
  }
  return {
    ok: true, op: 'locate_text', model_calls: 0, ocr: false, input_path: path.relative(root, input), width, height,
    region, analysis_scale: Math.round(scale * 10000) / 10000,
    line_count: found.length, truncated: found.length > MAX_LOCATE_LINES, lines,
    ...(outputs.overlay_path ? { overlay_path: outputs.overlay_path, overlay_scale: Math.round(overlayScale * 10000) / 10000 } : {}),
    ...(outputs.mask_path ? { mask_path: outputs.mask_path, selected: select } : {}),
    note: 'Lines are stroke groups found without OCR and may include non-text marks; view the overlay to choose ids.',
  };
}

async function capabilities() {
  const sharp = await sharpFactory();
  let raw;
  try { const runtime = rawPhoto.engine(); raw = { available: true, engine: 'libraw', version: runtime.version,
    exposure_ev: [-2, 3], white_balance: ['camera', 'auto', 'rgbg_multipliers'], highlights: ['clip', 'blend', 'rebuild'],
    output_color: 'srgb', batch: true }; }
  catch { raw = { available: false, engine: 'libraw', reason: 'bundled_runtime_missing' }; }
  return {
    ok: true,
    op: 'capabilities',
    host_managed: true,
    sharp: { available: true, versions: { sharp: sharp.versions.sharp, vips: sharp.versions.vips } },
    photo_processing: {
      operations: {
        resize: { kernel: RESIZE_KERNELS },
        flip: { direction: MIRROR_DIRECTIONS.flip },
        flop: { direction: MIRROR_DIRECTIONS.flop },
        modulate: { brightness: [0, 4], saturation: [0, 4], hue: [-180, 180], lightness: [-100, 100] },
        linear: { a: [0, 16], b: [-255, 255], channels: 'scalar_or_rgb_array' },
      },
      composite_layers: { op: 'process', item_fields: ['path', 'left', 'top', 'blend'] },
      batch: { op: 'batch', max_items: MAX_BATCH_ITEMS, shared_fields: ['operations', 'quality', 'raw', 'color'], item_fields: ['input_path', 'output_path', 'operations', 'quality', 'raw', 'color'], item_operations: 'replace_shared', resume: 'verified_source_parameters_and_output_hashes', overwrite: false },
      raw_development: raw.available,
      raw,
      color: { output: ['srgb'], icc_embedded: true, untagged_input: 'assumed_srgb' },
    },
    masked_composite: { available: true, input_fields: ['input_path', 'background_path', 'mask_path', 'output_path'], mask: 'opaque_binary_white_replaces_black_preserves', input_color: '8_bit_srgb', output_format: 'png', max_pixels: 16_777_216, protected_rgba: 'exact' },
    sample: { available: true, input_fields: ['input_path', 'points', 'regions'], max_points: MAX_SAMPLE_POINTS, max_regions: MAX_SAMPLE_REGIONS, max_pixels: MAX_SAMPLE_AREA, color: '8_bit_srgb', writes_files: false },
    locate_text: { available: true, ocr: false, input_fields: ['input_path', 'region', 'overlay_path', 'select', 'mask_path', 'padding'], max_lines: MAX_LOCATE_LINES, analysis_max_pixels: MAX_LOCATE_ANALYSIS, mask: 'opaque_binary_for_masked_composite', overwrite: false },
  };
}

async function runImageAsset({ args }) {
  const opts = parseArgs(args || []);
  const root = realOrResolve(path.resolve(process.cwd(), opts.project));
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) fail('E_IMAGE_ASSET_PATH', 'project is not a directory');
  const requestPath = projectPath(root, opts.request, 'request');
  let requestText;
  try { requestText = fs.readFileSync(requestPath, 'utf8'); }
  catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
      fail('E_IMAGE_ASSET_READ', 'Request file not found. Create the JSON first, then pass its path as --request relative to --project.');
    }
    fail('E_IMAGE_ASSET_READ', 'Could not read the request file. Check that --request points to a readable JSON file.');
  }
  let request;
  try { request = JSON.parse(requestText); }
  catch { fail('E_IMAGE_ASSET_READ', 'Request file contains invalid JSON. Correct the JSON and rerun the request.'); }
  if (!record(request)) fail('E_IMAGE_ASSET_ARGUMENT', 'Request JSON must contain a single object.');
  const op = String(request.op || '').trim();
  if (op === 'capabilities') return await capabilities();
  if (op === 'process' || op === 'batch') {
    const usesRaw = request.raw !== undefined || (op === 'batch' && Array.isArray(request.items) && request.items.some(item => record(item) && item.raw !== undefined));
    if (!usesRaw) return op === 'process' ? await processAsset(root, request) : await batchAssets(root, request);
    const controller = new AbortController();
    const cancel = () => controller.abort();
    // Module scripts run in the Skill process; terminate the owned decoder
    // before releasing its files, and never start another item after cancel.
    process.once('SIGTERM', cancel); process.once('SIGINT', cancel);
    try { return op === 'process' ? await processAsset(root, request, false, controller.signal) : await batchAssets(root, request, controller.signal); }
    finally { process.removeListener('SIGTERM', cancel); process.removeListener('SIGINT', cancel); }
  }
  if (op === 'masked_composite') return await maskedComposite(root, request);
  if (op === 'sample') return await sampleImage(root, request);
  if (op === 'locate_text') return await locateText(root, request);
  fail('E_IMAGE_ASSET_ARGUMENT', 'op must be capabilities, process, batch, masked_composite, sample, or locate_text');
}

module.exports = runImageAsset;
module.exports.processAsset = processAsset;
module.exports.inspectImage = inspectImage;
module.exports.projectPath = projectPath;
module.exports.parseArgs = parseArgs;
module.exports.sharpFactory = sharpFactory;
