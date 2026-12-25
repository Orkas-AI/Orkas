'use strict';

const fs = require('node:fs/promises');

function fail(message) { throw Object.assign(new Error(message), { code: 'E_LOOP' }); }

// The samples are in playback order across the wrap: tail, then head.
// Include an untouched anchor on both sides when checking adjacent jumps.
function repair(samples, edge) {
  const jump = i => Math.abs(samples[i] - samples[i - 1]);
  const maxJump = (start, end) => {
    let peak = 0;
    for (let i = start; i <= end; i++) peak = Math.max(peak, jump(i));
    return peak;
  };
  const mid = edge + 1;
  const measure = () => ({
    wrap: jump(mid), before_wrap: jump(mid - 1), after_wrap: jump(mid + 1),
    neighborhood_max: maxJump(1, samples.length - 1),
  });
  const before = measure();
  // A burst can pollute both immediate neighbours of the wrap. Reserve the
  // outer half of each window as a reference. Stop at the first ordinary
  // slope so a nearby attack cannot extend the edit across a quiet gap.
  const outside = n => Math.max(1, maxJump(1, mid - n - 1), maxJump(mid + n + 1, samples.length - 1));
  const radius = Math.floor(edge / 2);
  const threshold = 3 * outside(radius);
  const flanked = before.before_wrap > threshold && before.after_wrap > threshold;
  let width = 1;
  if (before.wrap > threshold || flanked) {
    for (const direction of [-1, 1]) {
      let n = 0;
      while (n < radius && jump(mid + direction * (n + 1)) > threshold) n++;
      width = Math.max(width, n);
    }
  } else if (before.wrap === 0) {
    // Identical damaged samples can also form a plateau. Stop at the first
    // change on either side and require both flanks to agree on its extent.
    let n = 1;
    while (n < radius && jump(mid - n) === 0 && jump(mid + n) === 0) n++;
    if (jump(mid - n) > threshold && jump(mid + n) > threshold) width = n;
  }
  const canBridge = (n, slope) => {
    // In a short window the steepest natural slope may be inside the gap.
    // With an impulse bounded by two outliers, accept any bridge whose
    // rounded steps pass the same discontinuity test as the output.
    const limit = 3 * slope;
    const bounded = jump(mid - n) > limit && jump(mid + n) > limit;
    return Math.abs(samples[mid - 1 - n] - samples[mid + n]) <= (2 * n + 1) * (bounded ? limit : slope + 1);
  };
  let baseline = outside(width);
  // Two hits can flank an intact wrap. Keep them if both endpoints
  // still follow the surrounding signal across the intervening frames.
  if (width > 1 && flanked && before.wrap <= threshold) {
    const drift = width * (baseline + 1);
    if (Math.abs(samples[mid - 1] - samples[mid - 1 - width]) <= drift &&
        Math.abs(samples[mid] - samples[mid + width]) <= drift)
      return { before, after: before, edited_frames_per_edge: 0 };
  }
  // Only widen a short bridge when the untouched anchors support it. A
  // sustained level change still follows the original taper decision.
  if (width > 1 && !canBridge(width, baseline)) {
    width = 1;
    baseline = outside(width);
  }
  const limit = 3 * baseline;
  let edited = 0;
  if (before.neighborhood_max > limit) {
    if (canBridge(width, baseline)) {
      const start = mid - 1 - width, end = mid + width;
      for (let i = start + 1; i < end; i++) {
        samples[i] = Math.round(((end - i) * samples[start] + (i - start) * samples[end]) / (end - start));
      }
      edited = width;
    } else {
      // A sustained mismatch needs a longer transition. Taper towards a
      // common level with zero slope at the two unmodified anchors.
      const level = (samples[mid - 2] + samples[mid + 1]) / 2;
      for (let i = 0; i < edge; i++) {
        const weight = (1 + Math.cos(Math.PI * i / edge)) / 2;
        for (const j of [mid - 1 - i, mid + i])
          samples[j] = Math.round(samples[j] * (1 - weight) + level * weight);
      }
      edited = edge;
    }
  }
  const after = measure();
  // A step between different levels needs some slope even in otherwise
  // constant audio. Reject a residual impulse anywhere in the transition.
  const ramp = Math.ceil(2 * Math.abs(samples[0] - samples.at(-1)) / (2 * edge + 1));
  if (edited && (after.neighborhood_max >= before.neighborhood_max || after.neighborhood_max > limit + ramp))
    fail('The loop transition is still discontinuous. Check source boundaries and the permitted edit window.');
  return { before, after, edited_frames_per_edge: edited };
}

// Operate only on the render's private interleaved PCM candidate. Memory
// usage depends on the edit window, not the recording duration.
async function prepare(file, rate, channels, ms) {
  const edge = Math.floor(ms * rate / 1000);
  const stride = channels * 2, bytes = (edge + 1) * stride;
  const pcm = await fs.open(file, 'r+');
  try {
    const { size } = await pcm.stat();
    if (edge < 3 || size < 2 * bytes || size % stride) fail('The source or loop window is too short for adjacent sample checks.');
    const wrap = Buffer.alloc(2 * bytes);
    const offsets = [size - bytes, 0];
    for (const [i, offset] of offsets.entries()) {
      if ((await pcm.read(wrap, i * bytes, bytes, offset)).bytesRead !== bytes) fail('Incomplete loop read.');
    }
    const results = [];
    for (let c = 0; c < channels; c++) {
      const samples = Array.from({ length: 2 * (edge + 1) }, (_, i) => wrap.readInt16LE(i * stride + c * 2));
      results.push(repair(samples, edge));
      samples.forEach((v, i) => wrap.writeInt16LE(v, i * stride + c * 2));
    }
    for (const [i, offset] of offsets.entries()) {
      if ((await pcm.write(wrap, i * bytes, bytes, offset)).bytesWritten !== bytes) fail('Incomplete loop write.');
    }
    return { frames: size / stride, window_ms: ms, channels: results };
  } finally { await pcm.close(); }
}

module.exports = { prepare };
