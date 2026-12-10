import { check, entry, fields } from './input.mjs';
import { normalUpperTail } from './normal.mjs';
import { percentage, table } from './presentation.mjs';

// Locate where an ordered rate series changed before choosing comparison
// windows; compare a control series over the same split; separate segment-mix
// from within-segment change. Methods: single change-point scan with a pooled
// two-proportion z statistic, a seeded period-order permutation used only as a
// screening flag (Bonferroni bound also returned), per-period comparison with
// the before-window range, exact binomial tails in JSON, and a standard
// mix/rate decomposition. Descriptive screening, not inference or causal
// identification: no interval is computed for the data-chosen split.
const MAX_PERIODS = 5000;
const MAX_SEGMENTS = 1000;

function count(value, label) {
  fields(value, ['events', 'total'], label);
  check(Number.isSafeInteger(value.total) && value.total > 0, `${label}.total must be a positive safe integer.`);
  check(Number.isSafeInteger(value.events) && value.events >= 0 && value.events <= value.total, `${label}.events must be an integer from 0 through total.`);
  return { events: value.events, total: value.total };
}

function series(rows, label) {
  check(Array.isArray(rows) && rows.length >= 1 && rows.length <= MAX_PERIODS, `${label} must contain 1 to ${MAX_PERIODS} periods in time order.`);
  const seen = new Set();
  return rows.map((row, index) => {
    fields(row, ['period', 'events', 'total', 'partial'], `${label}[${index}]`);
    check(typeof row.period === 'string' && row.period.length > 0 && row.period.length <= 64, `${label}[${index}].period must be a label of 1 to 64 characters.`);
    check(!seen.has(row.period), `${label} repeats period ${row.period}; aggregate each period once.`);
    seen.add(row.period);
    check(row.partial === undefined || typeof row.partial === 'boolean', `${label}[${index}].partial must be true or false.`);
    return { period: row.period, ...count({ events: row.events, total: row.total }, `${label}[${index}]`), partial: row.partial === true };
  });
}

// ln(m!): exact cumulative logs below 1024, Stirling series above (the first
// omitted term, 1/(1680 x^7), is below 1e-20 there).
const LOG_FACTORIAL = [0];
for (let i = 1; i < 1024; i++) LOG_FACTORIAL[i] = LOG_FACTORIAL[i - 1] + Math.log(i);
function logFactorial(m) {
  if (m < 1024) return LOG_FACTORIAL[m];
  const x = m + 1;
  return (x - 0.5) * Math.log(x) - x + 0.5 * Math.log(2 * Math.PI) + 1 / (12 * x) - 1 / (360 * x ** 3) + 1 / (1260 * x ** 5);
}

// One-sided exact binomial tail in the observed direction: P(X <= k) when the
// period is below the reference rate, otherwise P(X >= k).
export function binomialTail(k, n, p) {
  const below = k < n * p;
  if (p <= 0) return { direction: 'above', probability: k === 0 ? 1 : 0 };
  if (p >= 1) return { direction: 'below', probability: k === n ? 1 : 0 };
  const logPmf = j => logFactorial(n) - logFactorial(j) - logFactorial(n - j) + j * Math.log(p) + (n - j) * Math.log1p(-p);
  const start = logPmf(k);
  let sum = 0;
  let term = 1;
  for (let j = k; below ? j >= 0 : j <= n; below ? j-- : j++) {
    if (j !== k) term *= below ? ((j + 1) / (n - j)) * ((1 - p) / p) : ((n - j + 1) / j) * (p / (1 - p));
    sum += term;
    if (term < sum * 1e-17 && (below ? j < n * p : j > n * p)) break;
  }
  return { direction: below ? 'below' : 'above', probability: Math.min(1, Math.exp(start + Math.log(sum))) };
}

function pooled(rows) {
  let events = 0;
  let total = 0;
  for (const row of rows) {
    events += row.events;
    total += row.total;
  }
  // Non-negative events never exceed the denominator, so this also bounds
  // every event count and every prefix used to recover the other window.
  check(Number.isSafeInteger(total), 'The pooled total must be a safe integer for exact count arithmetic.');
  return { events, total };
}

function zTest(before, after) {
  const p = (before.events + after.events) / (before.total + after.total);
  const se = Math.sqrt(p * (1 - p) * (1 / before.total + 1 / after.total));
  if (!(se > 0)) return { z: 0, p_value: 1 };
  const z = (after.events / after.total - before.events / before.total) / se;
  return { z, p_value: Math.min(1, 2 * normalUpperTail(Math.abs(z))) };
}

const PERMUTATIONS = 2000;
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Best split by |z| using prefix sums; rows need events and total.
function maxSplit(rows, minBefore, all) {
  let best = null;
  let before = { events: 0, total: 0 };
  for (let k = 0; k < rows.length - 1; k++) {
    before = { events: before.events + rows[k].events, total: before.total + rows[k].total };
    if (k + 1 < minBefore) continue;
    const after = { events: all.events - before.events, total: all.total - before.total };
    const test = zTest(before, after);
    if (!best || Math.abs(test.z) > Math.abs(best.z)) best = { k: k + 1, before, after, ...test };
  }
  return best;
}

const rate = value => value.events / value.total;
const pp = value => percentage(value);
const span = rows => rows.length === 1 ? rows[0].period : `${rows[0].period} to ${rows[rows.length - 1].period}`;

export function calculate(value) {
  fields(value, ['design', 'periods', 'control', 'segments', 'min_before_periods']);
  check(value.design === 'independent-binomial', 'This method requires design="independent-binomial": each period is a binary outcome over units (for example retained / cohort users). Use another method for revenue, averages, or counts without a denominator.');
  const minBefore = value.min_before_periods === undefined ? 3 : value.min_before_periods;
  check(Number.isSafeInteger(minBefore) && minBefore >= 1, 'min_before_periods must be a positive integer.');
  const periods = series(value.periods, 'periods');
  const complete = periods.filter(row => !row.partial);
  const partial = periods.filter(row => row.partial);
  check(complete.length >= minBefore + 1, `Supply at least ${minBefore + 1} complete periods (min_before_periods plus one) to scan for a change.`);

  // Scan every split with at least minBefore complete periods before it.
  const candidates = complete.length - minBefore;
  const all = pooled(complete);
  const best = maxSplit(complete, minBefore, all);
  // Screening only: share of period-order permutations whose best split is at
  // least as extreme (fixed seed). It decides whether a movement needs
  // explaining; it is not evidence of size, significance or cause.
  const events = complete.map(row => row.events);
  const totals = complete.map(row => row.total);
  const random = mulberry32(0x5eed);
  const order = complete.map((_, index) => index);
  let extreme = 0;
  for (let draw = 0; draw < PERMUTATIONS; draw++) {
    for (let i = order.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [order[i], order[j]] = [order[j], order[i]];
    }
    const shuffled = order.map(index => ({ events: events[index], total: totals[index] }));
    if (Math.abs(maxSplit(shuffled, minBefore, all).z) >= Math.abs(best.z) - 1e-12) extreme++;
  }
  const beforeRows = complete.slice(0, best.k);
  const afterRows = complete.slice(best.k);
  const direction = Math.sign(rate(best.after) - rate(best.before));
  const range = rows => ({ min: Math.min(...rows.map(rate)), max: Math.max(...rows.map(rate)) });
  const beforeRange = range(beforeRows);
  const outside = row => rate(row) < beforeRange.min ? 'below' : rate(row) > beforeRange.max ? 'above' : 'within';
  const beyond = afterRows.filter(row => outside(row) === (direction < 0 ? 'below' : 'above')).length;
  const selectionAdjusted = (extreme + 1) / (PERMUTATIONS + 1);
  const change = {
    starts_at: afterRows[0].period,
    before: { periods: beforeRows.length, from: beforeRows[0].period, to: beforeRows[beforeRows.length - 1].period, ...best.before, rate: rate(best.before),
      period_range: beforeRange },
    after: { periods: afterRows.length, from: afterRows[0].period, to: afterRows[afterRows.length - 1].period, ...best.after, rate: rate(best.after),
      periods_beyond_before_range: beyond },
    change: rate(best.after) - rate(best.before),
    screening: {
      flagged: selectionAdjusted < 0.05 && beyond * 2 >= afterRows.length,
      selection_adjusted_p_value: selectionAdjusted,
      bonferroni_bound: Math.min(1, best.p_value * candidates),
      candidates, method: `best split by pooled two-proportion z; period-order permutation, ${PERMUTATIONS} draws, fixed seed`,
      use: 'Decide whether the movement needs explaining. Do not report this value, or an interval for the detected split, as evidence of the size, significance or cause of the change.',
    },
  };
  const reference = change.before.rate;
  const periodRows = periods.map(row => ({
    period: row.period, events: row.events, total: row.total, rate: rate(row), partial: row.partial,
    window: row.partial ? 'excluded-partial' : (complete.indexOf(row) < best.k ? 'before' : 'after'),
    ...(row.partial ? {} : { versus_before_range: outside(row), tail: binomialTail(row.events, row.total, reference) }),
  }));

  const result = { method: 'change-point-scan', unit: 'proportion', change, periods: periodRows,
    excluded_partial_periods: partial.map(row => row.period) };

  let controlRows = null;
  if (value.control !== undefined) {
    const control = series(value.control, 'control').filter(row => !row.partial);
    const byPeriod = new Map(control.map(row => [row.period, row]));
    const cBefore = beforeRows.map(row => byPeriod.get(row.period)).filter(Boolean);
    const cAfter = afterRows.map(row => byPeriod.get(row.period)).filter(Boolean);
    check(cBefore.length > 0 && cAfter.length > 0, 'control must cover complete periods on both sides of the detected change; use the same period labels.');
    const before = pooled(cBefore);
    const after = pooled(cAfter);
    const cRange = range(cBefore);
    const cBeyond = cAfter.filter(row => direction < 0 ? rate(row) < cRange.min : rate(row) > cRange.max).length;
    result.control = {
      matched_periods: { before: cBefore.length, after: cAfter.length },
      before: { ...before, rate: rate(before), period_range: cRange }, after: { ...after, rate: rate(after), periods_beyond_before_range: cBeyond },
      change: rate(after) - rate(before),
      moved_with_metric: direction !== 0 && cBeyond * 2 >= cAfter.length,
      difference_in_changes: change.change - (rate(after) - rate(before)),
    };
    controlRows = [
      ['Metric', `${pp(change.before.rate)} -> ${pp(change.after.rate)}`, pp(change.change), `${beyond} of ${afterRows.length}`],
      ['Control', `${pp(result.control.before.rate)} -> ${pp(result.control.after.rate)}`, pp(result.control.change), `${cBeyond} of ${cAfter.length}`],
    ];
  }

  let segmentRows = null;
  if (value.segments !== undefined) {
    check(Array.isArray(value.segments) && value.segments.length >= 2 && value.segments.length <= MAX_SEGMENTS, `segments must contain 2 to ${MAX_SEGMENTS} mutually exclusive segments.`);
    const seen = new Set();
    const segments = value.segments.map((segment, index) => {
      fields(segment, ['segment', 'before', 'after'], `segments[${index}]`);
      check(typeof segment.segment === 'string' && segment.segment.length > 0 && segment.segment.length <= 120, `segments[${index}].segment must be a label of 1 to 120 characters.`);
      check(!seen.has(segment.segment), `segments repeats ${segment.segment}; segments must be mutually exclusive.`);
      seen.add(segment.segment);
      const side = (data, name) => {
        if (data === undefined) return { events: 0, total: 0 };
        fields(data, ['events', 'total'], `segments[${index}].${name}`);
        check(Number.isSafeInteger(data.total) && data.total >= 0, `segments[${index}].${name}.total must be a non-negative safe integer.`);
        check(Number.isSafeInteger(data.events) && data.events >= 0 && data.events <= data.total, `segments[${index}].${name}.events must be an integer from 0 through total.`);
        return { events: data.events, total: data.total };
      };
      return { segment: segment.segment, before: side(segment.before, 'before'), after: side(segment.after, 'after') };
    });
    const b = pooled(segments.map(s => s.before));
    const a = pooled(segments.map(s => s.after));
    check(b.total > 0 && a.total > 0, 'segments must have a positive total on both sides.');
    const r0 = rate(b);
    const r1 = rate(a);
    let expected = 0;
    const rows = segments.map(s => {
      const shareAfter = s.after.total / a.total;
      const baseRate = s.before.total > 0 ? rate(s.before) : r0;
      expected += shareAfter * baseRate;
      return {
        segment: s.segment, before: s.before, after: s.after,
        share_before: s.before.total / b.total, share_after: shareAfter,
        rate_before: s.before.total > 0 ? rate(s.before) : null, rate_after: s.after.total > 0 ? rate(s.after) : null,
        within_contribution: s.after.total > 0 ? shareAfter * (rate(s.after) - baseRate) : 0,
        ...(s.before.total === 0 ? { note: 'no before units; overall before rate used as its baseline' } : {}),
      };
    });
    result.decomposition = {
      before: { ...b, rate: r0 }, after: { ...a, rate: r1 }, total_change: r1 - r0,
      expected_after_rate_if_only_mix_changed: expected,
      mix_effect: expected - r0, within_segment_effect: r1 - expected, segments: rows,
      coverage: { before_matches_scan: b.events === change.before.events && b.total === change.before.total,
        after_matches_scan: a.events === change.after.events && a.total === change.after.total },
    };
    segmentRows = rows.map(row => [row.segment, `${pp(row.share_before)} -> ${pp(row.share_after)}`,
      `${row.rate_before === null ? 'n/a' : pp(row.rate_before)} -> ${row.rate_after === null ? 'n/a' : pp(row.rate_after)}`,
      `${row.before.events}/${row.before.total} -> ${row.after.events}/${row.after.total}`, pp(row.within_contribution)]);
  }

  const visible = periodRows.slice(-20);
  const sideLabel = direction < 0 ? 'below' : 'above';
  const lines = [
    `Change-point scan (screening) over ${complete.length} complete periods. Rates in %, changes in percentage points.`,
    table(['Window', 'Periods', 'Rate', 'Sample basis', 'Period range / beyond it'], [
      ['Before', `${span(beforeRows)} (${beforeRows.length})`, pp(change.before.rate), `${change.before.events} / ${change.before.total}`, `${pp(beforeRange.min)} to ${pp(beforeRange.max)}`],
      ['After', `${span(afterRows)} (${afterRows.length})`, pp(change.after.rate), `${change.after.events} / ${change.after.total}`, `${beyond} of ${afterRows.length} periods ${sideLabel} the before range`],
    ]),
    `Detected start: ${change.starts_at}; change after - before: ${pp(change.change)} pp. Screening flag: ${change.screening.flagged ? 'yes, a level shift worth explaining' : 'no, treat the movement as within normal variation unless other evidence says otherwise'}. In the answer, support either conclusion with the descriptive comparison above, not with this flag.`,
    `Screening value ${change.screening.selection_adjusted_p_value.toPrecision(3)} (selection-adjusted over ${candidates} candidate splits; Bonferroni bound ${change.screening.bonferroni_bound.toPrecision(3)}). ${change.screening.use} The split was chosen from the data, and aggregate counts do not establish independent units or exchangeable periods.`,
    'Periods versus the before-window range:',
    table(['Period', 'Rate', 'Sample basis', 'Window', 'Versus before range'], visible.map(row => [row.period, pp(row.rate), `${row.events} / ${row.total}`, row.window, row.versus_before_range ?? 'not compared'])),
    ...(periodRows.length > visible.length ? [`Showing the last ${visible.length} of ${periodRows.length} periods; the JSON array contains all periods.`] : []),
  ];
  if (controlRows) lines.push('Control over the same split (rates %, changes pp, after periods beyond each series\' own before range in the metric\'s direction):',
    table(['Series', 'Before -> after', 'Change', 'Beyond before range'], controlRows),
    result.control.moved_with_metric ? 'The control moved in the same direction: suspect a shared, platform, or measurement cause before segment-specific explanations.' : 'The control stayed within its own before range: a segment-specific cause remains plausible.');
  if (segmentRows) lines.push(`Mix decomposition: total ${pp(result.decomposition.total_change)} pp = mix ${pp(result.decomposition.mix_effect)} pp + within-segment ${pp(result.decomposition.within_segment_effect)} pp; expected after rate if only mix changed: ${pp(result.decomposition.expected_after_rate_if_only_mix_changed)}%.`,
    table(['Segment', 'Share before -> after (%)', 'Rate before -> after (%)', 'Sample basis', 'Within contribution (pp)'], segmentRows),
    ...(result.decomposition.coverage.before_matches_scan && result.decomposition.coverage.after_matches_scan ? []
      : ['Segment totals do not equal the detected before/after windows; aggregate segments over the detected split (or explain the difference) before interpreting the decomposition.']));
  result.assumptions = 'Descriptive screening of one level shift. It does not model trends, weekly cycles, multiple changes or causes. Partial periods are excluded.';
  lines.push(result.assumptions);
  result.report = lines.join('\n');
  return result;
}

export default entry(calculate);
