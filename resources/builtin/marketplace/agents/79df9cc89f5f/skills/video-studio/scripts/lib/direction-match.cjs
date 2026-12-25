'use strict';

// The first and last frames of a moving shot may be different assets.
// A storyboard preview is the fallback for still-image edits.
function anchors(previous, shot) {
  function target(frame, hint) {
    const asset = hint?.asset ?? frame.still;
    const box = hint?.box ?? [0, 0, 1, 1];
    return { asset, box, key: JSON.stringify([asset, box]) };
  }
  return [target(previous, previous.end_anchor ?? previous.anchor), target(shot, shot.anchor)];
}

const round = value => Math.round(value * 1e6) / 1e6;

// Otsu's threshold separates light and dark without assuming a white subject.
function threshold(pixels) {
  const hist = new Uint32Array(256);
  let sum = 0;
  for (const value of pixels) {
    hist[value]++;
    sum += value;
  }
  let count = 0, total = 0, best = 0, split = 0;
  for (let i = 0; i < hist.length; i++) {
    count += hist[i];
    total += hist[i] * i;
    const rest = pixels.length - count;
    if (!count || !rest) continue;
    const score = count * rest * (total / count - (sum - total) / rest) ** 2;
    if (score > best) {
      best = score;
      split = i;
    }
  }
  return split;
}

// Find a single distinct, enclosed feature. A search area is never a
// measurement. Discard clipped features, fine texture and competing subjects.
function locate(pixels, w, h, scoped) {
  const split = threshold(pixels);
  const seen = new Uint8Array(pixels.length);
  const queue = new Uint32Array(pixels.length);
  let best, second = 0;
  for (let seed = 0; seed < pixels.length; seed++) {
    if (seen[seed]) continue;
    const bright = pixels[seed] > split;
    let left = w, top = h, right = 0, bottom = 0, sum = 0, count = 1;
    let edge = 0, contrast = 0;
    queue[0] = seed;
    seen[seed] = 1;
    function visit(p, q) {
      if ((pixels[q] > split) !== bright) {
        contrast += Math.abs(pixels[p] - pixels[q]);
        edge++;
      } else if (!seen[q]) {
        queue[count++] = q;
        seen[q] = 1;
      }
    }
    for (let n = 0; n < count; n++) {
      const p = queue[n], x = p % w, y = Math.floor(p / w);
      left = Math.min(left, x);
      top = Math.min(top, y);
      right = Math.max(right, x + 1);
      bottom = Math.max(bottom, y + 1);
      sum += pixels[p];
      if (x) visit(p, p - 1);
      if (x + 1 < w) visit(p, p + 1);
      if (y) visit(p, p - w);
      if (y + 1 < h) visit(p, p + w);
    }
    const width = right - left, height = bottom - top;
    if (!left || !top || right === w || bottom === h || width < 4 || height < 4
      || count < Math.max(width * height * 0.4, pixels.length * 0.002) || contrast < edge * (scoped ? 2 : 6)) continue;
    if (!best || count > best.count) {
      second = best?.count ?? 0;
      best = { left, top, width, height, luma: sum / count, count };
    } else second = Math.max(second, count);
  }
  return best && second < best.count * 0.6 ? best : null;
}

function sample(data, info, original, box) {
  const x = Math.round(box[0] * info.width), y = Math.round(box[1] * info.height);
  const w = Math.round((box[0] + box[2]) * info.width) - x;
  const h = Math.round((box[1] + box[3]) * info.height) - y;
  if (w < 6 || h < 6) return null;
  const pixels = new Uint8Array(w * h);
  for (let row = 0; row < h; row++) {
    let p = ((y + row) * info.width + x) * 3;
    for (let col = 0; col < w; col++, p += 3) {
      pixels[row * w + col] = Math.round(0.2126 * data[p] + 0.7152 * data[p + 1] + 0.0722 * data[p + 2]);
    }
  }
  const feature = locate(pixels, w, h, w < info.width || h < info.height);
  if (!feature) return null;
  const sx = original.width / info.width, sy = original.height / info.height;
  return { source_width: original.width, source_height: original.height,
    x: round((x + feature.left + feature.width / 2) * sx), y: round((y + feature.top + feature.height / 2) * sy),
    width: round(feature.width * sx), height: round(feature.height * sy), luma: round(feature.luma) };
}

async function measure(input, targets, budget) {
  if (!budget.searches || budget.pixels <= 0) return {};
  const sharp = require('sharp');
  const image = sharp(input, { limitInputPixels: 32e6 });
  let original, result;
  try {
    const meta = await image.metadata();
    if ((meta.pages || 1) !== 1 || meta.width * meta.height > budget.pixels) return {};
    budget.pixels -= meta.width * meta.height;
    original = meta.autoOrient ?? meta;
    result = await image.autoOrient().resize({ width: 960, height: 960, fit: 'inside', withoutEnlargement: true })
      .flatten().toColourspace('srgb').raw().toBuffer({ resolveWithObject: true });
  } catch {
    // A readable preview header does not guarantee decodable image data.
    return {};
  }
  const samples = {};
  for (const [key, box] of targets) {
    if (!budget.searches) break;
    budget.searches--;
    samples[key] = sample(result.data, result.info, original, box);
  }
  return samples;
}

function match(board, from, to, align = 'center') {
  const missing = { status: 'unmeasured' };
  const a = board.samples?.[from.key], b = board.samples?.[to.key];
  if (!a || !b || !a.luma || !b.luma) return missing;
  const shape = (a.width / a.height) / (b.width / b.height);
  if (shape < 0.5 || shape > 2) return missing;
  const [w, h] = board.aspect.split(':').map(Number);
  const edge = { center: 0, top: -0.5, bottom: 0.5 }[align];
  // Map oriented source pixels through a centred cover crop into canvas fractions.
  function project(s) {
    const ratio = s.source_width * h / (s.source_height * w);
    const dx = Math.max(1, ratio), dy = Math.max(1, 1 / ratio);
    return { dx, dy, width: dx * s.width / s.source_width,
      x: dx * (s.x / s.source_width - 0.5), y: dy * ((s.y + edge * s.height) / s.source_height - 0.5) };
  }
  const start = project(a), end = project(b);
  const fixed = start.width >= end.width ? start : end;
  let crop = false;
  function transform(source, asset, pos) {
    const scale = fixed.width / pos.width;
    const offset = [round(fixed.x - pos.x * scale), round(fixed.y - pos.y * scale)];
    if (Math.abs(offset[0]) * 2 > pos.dx * scale - 1 + 1e-5 ||
        Math.abs(offset[1]) * 2 > pos.dy * scale - 1 + 1e-5) crop = true;
    return { asset, ...source, zoom: round(scale), offset, gain: round(Math.min(a.luma, b.luma) / source.luma) };
  }
  const outgoing = transform(a, from.asset, start);
  const incoming = transform(b, to.asset, end);
  return { status: 'measured', align, outgoing, incoming, crop };
}

module.exports = { anchors, measure, match };
