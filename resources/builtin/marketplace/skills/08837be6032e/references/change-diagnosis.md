# Diagnosing a Metric Change

Read this reference before choosing comparison periods when the user asks why
a metric rose, fell, dropped, or looks anomalous (sales, conversion, retention,
traffic, refunds, error rates, and similar). A diagnosis states when the change
began, how large it is against normal variation, which explanations the
evidence rules out, and what remains unidentified. It is descriptive unless an
identifying design exists; see the causality rule in the Skill.

Complete the steps that the available data supports before reporting a driver.
Do not defer a check the supplied data can answer to a "next step"; list as open
only what needs data or decisions the user must supply.

## 1. Pin down the metric

- Write the numerator, denominator, eligible population, period boundary,
  timezone, and as-of time. Recompute the reported value from raw records or
  the lowest available grain and reconcile it before explaining it.
- Decompose the metric into its components when they could move separately:
  for example active versus automatic/background activity, new versus returning
  customers, organic versus paid traffic, gross versus refunded orders. A change
  confined to one component changes the diagnosis.
- Mark the latest period as partial when it has not closed or its outcome window
  is still open; exclude it from the change test and say so.

## 2. Locate when it changed

Use the finest period grain the data supports (day, then week). Do not start from
two windows chosen in advance, such as "this week versus last week": a sudden
change inside one window looks like a gradual decline, and a normal window can
look like a drop. For a rate with a binary outcome per unit, run `change-scan`
(below) on the complete period series to locate the start. Report the change
descriptively: the start, the before/after rates with counts, the before-window
period range, and how many later periods fall beyond it. If the scan does not
flag a shift, or a single period sits just outside a short history, describe
the movement as within normal variation instead of explaining it. For revenue,
averages, or counts without a denominator, tabulate the series and compare
against its own variability.

The scan's screening flag only decides whether a movement needs explaining.
Support the stated conclusion, whether "it changed" or "it is within normal
variation", with the descriptive comparison: rates with counts, the prior
range, how many periods fall beyond it, and what the gap means in units (for
example four fewer conversions). Do not cite the scan, its screening value, or an
interval or test for the detected split as evidence of the change's existence,
size, significance, or cause: the split was chosen from the data, and aggregate
counts do not establish independent units or exchangeable periods.
When the user needs inference, apply it to a comparison fixed before looking or
to later periods, with assumptions the design supports.

Check weekday or seasonal patterns before attributing a change; compare like
periods when they exist.

## 3. Compare a control

Choose a series that the suspected cause should not affect but a shared or
measurement cause would: existing customers when new customers drop, another
channel, product, region, or platform. Pass it as `control` so it uses the same
split. If the control moved the same way, investigate shared causes (tracking,
outage, calendar, platform-wide change) before segment-specific explanations.

## 4. Align a change timeline

List what changed around the detected start: releases, configuration, pricing,
promotions, campaigns, channel or traffic sources, data pipeline or definition
changes, and external events. Use logs or records when available; ask the user
for business events the data cannot show. State whether any change aligns with
the start, not only that some change occurred.

## 5. Separate mix from within-segment change

Aggregate decision-relevant segments over the detected before/after windows and
pass them as `segments`. Report how much of the change comes from shifted segment
shares (mix) versus rates changing within segments. A drop present in every
segment points away from segment composition. Inspect a few material segments
chosen in advance; many post-hoc slices need a multiple-testing caveat. Check
whether a single large entity drives a total; report the result with and without it.

## 6. Trace records

For the segments or periods that carry the change, inspect representative raw
records (orders, sessions, users, tickets, conversations) to confirm what the
numbers describe and to catch definition or data errors.

## 7. Report

Lead with when the change began, its size, and how it compares with the prior
period range (partial periods excluded). Then list the
explanations ruled out with their evidence, the remaining candidates as
hypotheses, and the smallest additional data that would distinguish them.
Before delivering, review the conclusion against [validation.md](validation.md).

## `change-scan`

Run through the standard runner described in [calculations.md](calculations.md):

```json
{"design":"independent-binomial",
 "periods":[{"period":"2026-11-28","events":16,"total":38},{"period":"2026-11-29","events":18,"total":48},
            {"period":"2026-12-03","events":10,"total":46,"partial":true}],
 "control":[{"period":"2026-11-28","events":68,"total":118},{"period":"2026-11-29","events":82,"total":109}],
 "segments":[{"segment":"search","before":{"events":13,"total":73},"after":{"events":4,"total":25}},
             {"segment":"direct","before":{"events":70,"total":210},"after":{"events":8,"total":54}}]}
```

`periods` are in time order with unique labels; `events` and `total` are safe
integers with `0 <= events <= total` and `total > 0`; `partial: true` excludes a
period. `min_before_periods` (default 3) sets the shortest baseline. `control`
uses the same labels; unmatched labels are ignored. `segments` (2 to 1000,
mutually exclusive) hold counts aggregated over the detected windows; a segment
may lack one side.

The result reports the best single split by absolute pooled two-proportion z
over all candidate splits: the detected start, before/after rates and counts,
the change in percentage points, the before-window period range, and how many
later periods fall beyond it. `screening.flagged` combines a selection-adjusted
value from 2000 seeded permutations of period order (Bonferroni bound also
returned) with whether most later periods leave the before range; use it only to
decide whether to explain the movement. Each period is compared with the
before range; exact binomial tails stay in the JSON for exploration. No interval
is computed for the detected split. With `control`, it reports the control's
rates over the same split and whether most of its later periods leave its own
before range in the same direction. With `segments`, it reports the expected
after rate if only segment shares changed, mix and within-segment effects that
sum to the total change, and each segment's within contribution.

The scan detects one shift in level. It does not model trends, seasonality,
multiple changes, autocorrelation, clustered units, or causes: a gradual trend
or weekly cycle can produce a split, so check the series and like periods before
relying on it.
