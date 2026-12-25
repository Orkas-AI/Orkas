---
ownerAgent: e064dca9e1bd
name: seo-report
description_zh: "在 seo-crawl 之后一次跑完有界的 SEO/GEO 诊断（页面及最多五个抽样页的技术、内容、结构化数据、GEO 和关键词分析），返回可内联渲染的看板和要写成 ACTION-PLAN.md 的行动计划；也可用已有审计结果生成报告。"
description_en: "Run the bounded SEO/GEO diagnosis after seo-crawl (technical, content, schema, GEO and keyword analysis of the page plus up to five sample pages) and return the inline dashboard and the action plan to write as ACTION-PLAN.md; also builds the report from existing audit results."
---

# seo-report

Render an audit into the deliverable: a dashboard spec the chat can show inline, and a written action plan. Pure formatting — no network, no scoring (it trusts the audit, opportunity and probe inputs).

## When to use

- The diagnose flow has a `seo-tech-audit` result and needs the user-facing report + dashboard.
- The diagnose flow has `seo-opportunity` and/or `geo-probe --op score` output to include in the same one-run report.
- Producing a monitoring snapshot's dashboard from a fresh audit.

## When NOT to use

- Scoring or generating findings — that is `seo-tech-audit`.
- Acquiring page data — that is `seo-crawl`.

## Preconditions

On a continuation, supplied current-run evidence remains usable context. Finish
the pending artifact from it, keeping unsupported findings Estimated, instead
of restarting collection merely because the work spans turns.

- A `seo-tech-audit` JSON object. Optionally the originating `seo-crawl` JSON, `seo-opportunity` JSON, and `geo-probe --op score` JSON for extra context.

## How to call

For a bounded end-to-end diagnosis, first run `seo-crawl --out` so its compact
summary supplies representative links, then call this orchestrator once:

```
"$ORKAS_NODE" "$ORKAS_PC_DIR/bin/run-skill.cjs" seo-report diagnose -- --crawl .orkas-seo-audit/crawl.json --out-dir .orkas-seo-audit [--sample-url <url> ...] [--gsc <export>] [--bing <export>] [--include-cwv]
```

It runs root tech/content/schema/GEO/opportunity analysis and audits up to five
sample pages once each: the `--sample-url` values, or without them five
distinct pages among the crawl's representative internal links, taken from
different site sections first (a link that differs only by tracking
parameters, or redirects to the root or an audited page, is skipped). It
fetches each remaining representative link once for a page-level check of
indexing, title, description and H1 (no GEO score) and lists only the pages
with findings. `--no-samples` is only for
QUICK, a check the user limited to one page; a site, domain or homepage audit
omits it. A local-file crawl samples nothing. Pass supplied Search Console or
Bing exports (CSV or connector JSON) as `--gsc`/`--bing`, or `--gsc-pages`/
`--bing-pages` for page rows; their rows become Measured opportunities. It writes
`multi-summary.json` and `report.json`, and returns the dashboard, `action_plan_md`, page matrix, and optional CWV
failure in one envelope. A failed sample is recorded and not retried. The
workspace-relative output directory rejects absolute and parent-traversal
paths. It does not write `ACTION-PLAN.md`; write the returned `action_plan_md` there with `write_file` before replying.

For report-only assembly from existing inputs:

```
"$ORKAS_NODE" "$ORKAS_PC_DIR/bin/run-skill.cjs" seo-report report -- --audit <audit.json> [--crawl <crawl.json>] [--opportunities <opportunities.json>] [--geo-probe <geo-probe.json>] [--plan <ACTION-PLAN.md>] [--out <dashboard.json>]
```

- `--audit` path to the `seo-tech-audit` JSON (omit or `-` to read stdin).
- `--crawl` optional `seo-crawl` JSON for context.
- `--opportunities` optional `seo-opportunity` JSON. Rendered as a one-run Keyword Opportunities section; no trend claims.
- `--geo-probe` optional `geo-probe --op score` JSON. Rendered as a one-run GEO Share-of-Voice Snapshot.
- `--plan` write the `ACTION-PLAN.md` markdown here.
- `--out` also write the dashboard JSON here.

## Expected output

stdout is an envelope:

```json
{ "ok": true,
  "dashboard": { "schema_version": 1, "root": { ... } },
  "action_plan_md": "# SEO/GEO Action Plan\n...",
  "health_score": 96, "summary": { "critical": 0, "high": 0, "medium": 0, "low": 2, "total": 2 } }
```

The `dashboard` object is validated against the directive schema before printing (schema_version 1; Stack/Grid/Metric/Chart/Table/Alert/Markdown), so it always renders. On failure: `{"ok": false, "error": "..."}` on stderr with a non-zero exit. `--plan` / `--out` additionally write the plan / dashboard to files.

## Rendering note for the agent

1. Emit the `dashboard` object once, inside a fenced block:

````
:::dashboard
<the dashboard object here>
:::
````

2. Use the generated `action_plan_md` as the audit baseline in `ACTION-PLAN.md` (use `write_file`); append strategy rather than reconstructing audit facts. Preserve its audit scope, observed HTTP statuses and findings in the file and inline (translation is fine without changing facts). Preserve every P0/P1 item's Evidence, concrete action, Leading indicator, and Failure criterion exactly enough to remain testable; do not replace the generated plan with a generic checklist. If tools are unavailable, present these four fields as the required executor contract instead of inventing findings. In the reply, say how each fix you list is checked after the change (its Leading indicator).

3. Make a strategy answer usable without opening the artifact. After the
dashboard, inline:
   - a compact intent-to-page table for material search-intent clusters, each
     with representative queries, exactly one primary owner URL, primary
     question, answer-ready passage/block, evidence or trust block, and matching
     schema. Prefer a relevant specific existing landing page over a category
     hub for a distinct intent; group overlapping intents, not unrelated ones.
     Mark link-only page candidates unverified; discovery is not reachability
     or audit evidence. Label unmeasured query clusters Estimated;
   - entity-clarity, authoritative-citation, author/reviewer, and visible
     updated-date requirements; and
   - every P0/P1 item's Evidence, action, Leading indicator, and Failure
     criterion.
Do not replace these details with only an `ACTION-PLAN.md` link.

Before strategy cards, print `### Execution sequence` with steps numbered
1..N; each step names its owner role, effort band, and validation window. P0
means dependency order, not technical severity. When no Critical/High technical
finding exists, lead with intent ownership and first-party proof, and keep
polish in P2 and last.

Do not hand-edit the JSON — regenerate via this skill if the audit changes.

A strategy request uses this bounded diagnosis as its baseline, without
`geo-probe` unless the user asks for it.

For a strategy request, a safety-blocked crawl is an evidence limitation rather
than a reason to stop. Do not retry, search, or open an execution plan. Write
the evidence-honest Estimated plan to `ACTION-PLAN.md`, persist the bounded
`strategy-baseline.json`, and deliver the provisional strategy with the missing
verification named.

## Competitor teardown (TEARDOWN)

TEARDOWN answers how another site earns search and AI traffic and what the
user's site should adopt. It is research, not a diagnosis of the competitor: do
not run `seo-report diagnose` or `geo-probe` on it, and do not run a generic
citation-ledger research pipeline. Work in this order; stop collecting once
each step has an answer.

1. **Start from earlier work.** Name the earlier reports, Library documents and
   recorded decisions found for this competitor or for the user's own search
   strategy, with their dates. Carry their facts forward as dated evidence,
   re-check only what may have changed, and say which conclusions this run
   confirms, updates, or overturns. A fact an earlier report already holds is
   never presented as unknown.
2. **Where their traffic comes from.** Before analysing SEO mechanics, establish
   the channel mix (organic, paid, direct, referral/social) and the brand share
   of organic, from a connected SEO data provider, the competitor's own
   statements, or published third-party estimates with source and date, all
   Estimated. Never scrape the web UI of a paid SEO tool. For paid, check the
   free public ad libraries: Google Ads Transparency Center by domain and
   advertiser, and Meta Ad Library by brand and domain keyword across all
   countries, not only the brand's page. Report ad counts, advertiser, dates and
   landing pages; counts show where they buy traffic, not its share or spend,
   and Google keeps about a year, so zero there does not rule out earlier ads.
   For referral/social, read their creator, affiliate and partner pages. Report
   an unchecked channel as not checked, never as unknowable. When organic search
   is a minor or brand-heavy channel, say so first: page architecture then
   explains how search converts, not how the company grew.
3. **Which pages actually rank.** Sitemap counts and templates show what exists,
   not what works. For each page group you discuss, check 5–10 representative
   queries in live results with `web_search` and record the winning position and
   page type. A group with no observed ranking stays a hypothesis.
4. **What the user's site already has.** For each mechanism worth adopting, find
   the analogous pages on the user's site and their Measured results across every
   page group in the console data, root-level landing pages included. "Already
   tried, little traffic" and "already decided" are findings. Do not recommend
   reversing a settled decision or a deliberate technical setting without new
   evidence (see `seo-tech-audit`, Reading findings).
5. **Deliver conclusion first.** The chat reply is 3–5 lines: the answer and the
   one or two next steps. The report opens with a one-paragraph conclusion, then
   the traffic mix, then at most five mechanisms ranked by evidence, each marked
   adopt, adapt, or skip with the user-site evidence behind it, then the numbered
   `### Execution sequence` with the four fields for every P0/P1 item. Keep the
   main body near 1,500 words (about 3,000 Chinese characters); evidence tables,
   URL lists and method notes go to an appendix. Label evidence tiers once per
   claim group, not on every sentence.
