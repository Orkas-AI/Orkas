"""seo-report — turn a seo-tech-audit result into a :::dashboard spec + ACTION-PLAN.md.

stdlib only. Pure builders (`build_dashboard`, `build_action_plan`) for testing.
The dashboard JSON is validated against the renderer's directive schema
(schema_version 1; the widget/enum allow-lists below mirror
PC/src/renderer/modules/utils.js) BEFORE it is emitted, so the agent can wrap
stdout in a `:::dashboard` fence without risk of a parse-error block.
"""

from __future__ import annotations

import argparse
import json
import sys

_NODE_TYPES = {"Stack", "Grid", "Card", "Separator", "Metric", "Chart",
               "Table", "Alert", "Timeline", "Code", "Markdown", "Image"}
_TONE = {"positive", "negative", "neutral", "warning"}
_GAP = {"sm", "md", "lg"}
_LEVEL = {"info", "success", "warning", "error"}
_CHART_KIND = {"line", "bar", "area", "pie"}
# The only labels a finding may carry. Rendering defaults below resolve a
# missing tier DOWN to "Estimated": an unlabelled item is one nobody proved,
# and the safe failure is to under-claim. `validate_data_tiers` then rejects
# the missing/invalid case outright so the default never silently ships.
_DATA_TIERS = ("Measured", "Estimated", "unverified")

_DIM_LABEL = {
    "security": "Security", "indexability": "Index", "content_meta": "Meta",
    "content": "Content", "structure": "Structure", "schema": "Schema", "i18n": "i18n",
    "media": "Media", "mobile": "Mobile", "crawlability": "Crawl", "performance": "Perf",
}
_CANON_DIMS = ("security", "indexability", "content_meta", "content", "structure",
               "schema", "i18n", "media", "mobile", "crawlability", "performance")
_WEIGHT = {"critical": 25, "high": 12, "medium": 6, "low": 2}
_GEO_DIM_LABEL = {"citability": "Citability", "structure": "Structure",
                  "multimodal": "Multimodal", "authority": "Authority", "technical": "Tech access"}
_SEV_TONE = {"critical": "negative", "high": "negative", "medium": "warning", "low": "neutral"}
_MAX_TABLE_ROWS = 14
_MAX_OPPORTUNITY_ROWS = 10
_MAX_GEO_PROBE_ROWS = 8


def _data_of(audit_obj: dict) -> dict:
    return audit_obj.get("data", audit_obj) if isinstance(audit_obj, dict) else {}


def _data_of_optional(obj: dict | None) -> dict:
    if not isinstance(obj, dict):
        return {}
    return obj.get("data", obj) if isinstance(obj.get("data", obj), dict) else {}


def build_page_evidence(crawl_obj: dict | None) -> dict | None:
    """Project existing crawl facts; no scoring, intent inference or acquisition.

    Per-field serialized UTF-8 limits keep each added summary below 8 KiB,
    including JSON escaping and truncation metadata. Full facts stay in crawl.
    Identity URLs are omitted rather than exposing a shortened target.
    """
    data = _data_of_optional(crawl_obj)
    pages = data.get('pages')
    if not isinstance(pages, list) or not pages or not isinstance(pages[0], dict):
        return None
    page = pages[0]
    site = data.get('site') if isinstance(data.get('site'), dict) else {}
    truncated = []

    def bounded(value, field, limit, *, identity=False):
        if not isinstance(value, str):
            return None
        candidate = value[:limit]
        low, high = 0, len(candidate)
        try:
            while low < high:
                middle = (low + high + 1) // 2
                if len(json.dumps(candidate[:middle], ensure_ascii=False).encode('utf-8')) <= limit:
                    low = middle
                else:
                    high = middle - 1
        except UnicodeEncodeError:
            if field not in truncated:
                truncated.append(field)
            return None
        clipped = low < len(value)
        if clipped and field not in truncated:
            truncated.append(field)
        return None if identity and clipped else candidate[:low]

    result = {
        'url': bounded(page.get('final_url') or page.get('url'), 'url', 2048, identity=True),
        'source': bounded(page.get('source') or site.get('source'), 'source', 32, identity=True),
        'title': bounded(page.get('title'), 'title', 256),
        'canonical': bounded(page.get('canonical'), 'canonical', 2048, identity=True),
        'meta_description': bounded(page.get('meta_description'), 'meta_description', 512),
        'first_paragraph': bounded(page.get('first_paragraph'), 'first_paragraph', 512),
        'h1s': None,
        'source_truncated': page.get('truncated') if isinstance(page.get('truncated'), bool) else None,
    }
    headings = page.get('h1s')
    if isinstance(headings, list):
        result['h1s'] = [bounded(text, 'h1s', 256) for text in headings[:4]]
        if len(headings) > 4 and 'h1s' not in truncated:
            truncated.append('h1s')
    result['truncated_fields'] = truncated
    return result


def _health_tone(score: int) -> str:
    return "positive" if score >= 80 else "warning" if score >= 50 else "negative"


def _num_or(value, default: float = 0.0) -> float:
    """Coerce an optional, possibly-non-numeric probe value to float. GEO probe
    rates/shares are upstream/LLM-derived; one bad value (e.g. "n/a") must not
    crash the whole report via float()."""
    try:
        return float(value)
    except (TypeError, ValueError):
        return default


def _tone_for_percent(value: float) -> str:
    pct = value * 100 if value <= 1 else value
    return "positive" if pct >= 25 else "warning" if pct >= 5 else "neutral"


def build_dashboard(audit_obj: dict, opportunities_obj: dict | None = None,
                    geo_probe_obj: dict | None = None) -> dict:
    d = _data_of(audit_obj)
    health = int(d.get("health_score", 0))
    summary = d.get("summary", {})
    dims = d.get("dimension_scores", {})
    findings = d.get("findings", [])
    meta = d.get("meta", {})
    url = meta.get("url") or meta.get("final_url") or ""

    children = []
    # An unassessed dimension has no score, so the headline number covers only
    # what ran. Say so beside the number rather than leaving a bare 100 that
    # reads as a clean live site.
    not_assessed = d.get("not_assessed") or []
    source = (meta.get("source") or "fetch").lower()
    children.append({"type": "Metric", "props": {
        "label": "SEO Health", "value": str(health), "tone": _health_tone(health)}})
    if not_assessed:
        blind_dims = sorted({_DIM_LABEL.get(e.get("dimension"), e.get("dimension", "")) for e in not_assessed})
        children.append({"type": "Alert", "props": {
            "level": "warning",
            "title": "Not assessed: {}".format(", ".join(blind_dims)),
            "body": (
                "This run read a local file, so no response was observed. "
                "{} could not be checked and {} not scored; the health score covers "
                "the remaining checks only. Crawl the live URL to assess them."
            ).format(
                ", ".join(sorted({str(e.get("check", "")) for e in not_assessed})),
                "is" if len(blind_dims) == 1 else "are",
            ) if source == "file" else (
                "{} could not be checked, so {} not scored; the health score covers "
                "the remaining checks only."
            ).format(
                ", ".join(sorted({str(e.get("check", "")) for e in not_assessed})),
                "it is" if len(blind_dims) == 1 else "they are",
            ),
        }})
    geo = d.get("geo_score")
    if geo is not None:
        children.append({"type": "Metric", "props": {
            "label": "GEO Score", "value": str(int(geo)), "tone": _health_tone(int(geo))}})

    children.append({"type": "Grid", "props": {"columns": 4, "gap": "sm"}, "children": [
        {"type": "Metric", "props": {"label": "Critical", "value": str(summary.get("critical", 0)),
                                     "tone": "negative" if summary.get("critical") else "neutral"}},
        {"type": "Metric", "props": {"label": "High", "value": str(summary.get("high", 0)),
                                     "tone": "negative" if summary.get("high") else "neutral"}},
        {"type": "Metric", "props": {"label": "Medium", "value": str(summary.get("medium", 0)),
                                     "tone": "warning" if summary.get("medium") else "neutral"}},
        {"type": "Metric", "props": {"label": "Low", "value": str(summary.get("low", 0)),
                                     "tone": "neutral"}},
    ]})

    if dims:
        # A None score is absent from the chart on purpose: plotting it as 0
        # would show a failing dimension and plotting 100 a clean one, and it is
        # neither. The Alert above names what is missing and why.
        chart_data = [{"x": _DIM_LABEL.get(k, k), "y": int(v)}
                      for k, v in dims.items() if v is not None]
        if chart_data:
            children.append({"type": "Chart", "props": {"kind": "bar", "data": chart_data}})

    geo_dims = d.get("geo_dimensions")
    if geo_dims:
        gdata = [{"x": _GEO_DIM_LABEL.get(k, k), "y": int(v)}
                 for k, v in geo_dims.items() if v is not None]
        if gdata:
            children.append({"type": "Chart", "props": {"kind": "bar", "data": gdata}})

    crit_high = [f for f in findings if f["severity"] in ("critical", "high")]
    if crit_high:
        top = "; ".join(f["title"] for f in crit_high[:3])
        children.append({"type": "Alert", "props": {
            "level": "error" if any(f["severity"] == "critical" for f in crit_high) else "warning",
            "title": "{} blocking/high issue(s)".format(len(crit_high)),
            "body": top}})

    rows = []
    for f in findings[:_MAX_TABLE_ROWS]:
        rows.append({"sev": f["severity"], "area": f.get("dimension", ""),
                     "issue": f["title"], "fix": f["recommendation"]})
    if rows:
        children.append({"type": "Table", "props": {
            "columns": [{"key": "sev", "label": "Severity"}, {"key": "area", "label": "Area"},
                        {"key": "issue", "label": "Issue"}, {"key": "fix", "label": "Recommendation"}],
            "rows": rows}})
    if len(findings) > _MAX_TABLE_ROWS:
        children.append({"type": "Markdown", "props": {
            "text": "_+{} more findings — see ACTION-PLAN.md._".format(len(findings) - _MAX_TABLE_ROWS)}})

    opp_data = _data_of_optional(opportunities_obj)
    opps = opp_data.get("opportunities") or []
    if opps:
        high = sum(1 for o in opps if o.get("priority") == "High")
        measured = sum(1 for o in opps if o.get("data_tier") == "Measured")
        children.append({"type": "Separator", "props": {}})
        children.append({"type": "Grid", "props": {"columns": 3, "gap": "sm"}, "children": [
            {"type": "Metric", "props": {"label": "Keyword opportunities", "value": str(len(opps)),
                                         "tone": "positive" if opps else "neutral"}},
            {"type": "Metric", "props": {"label": "High priority", "value": str(high),
                                         "tone": "warning" if high else "neutral"}},
            {"type": "Metric", "props": {"label": "Measured", "value": str(measured),
                                         "tone": "positive" if measured else "neutral"}},
        ]})
        orows = []
        for o in opps[:_MAX_OPPORTUNITY_ROWS]:
            orows.append({
                "query": o.get("query", ""),
                "type": o.get("type", ""),
                "source": "{} / {}".format(o.get("source", ""), o.get("data_tier", "")),
                "signal": o.get("current_signal", ""),
                "priority": "{} ({})".format(o.get("priority", ""), o.get("priority_score", "")),
                "action": o.get("recommended_action", ""),
            })
        children.append({"type": "Table", "props": {
            "columns": [{"key": "query", "label": "Query"}, {"key": "type", "label": "Type"},
                        {"key": "source", "label": "Source"}, {"key": "signal", "label": "Signal"},
                        {"key": "priority", "label": "Priority"}, {"key": "action", "label": "Action"}],
            "rows": orows}})
        if len(opps) > _MAX_OPPORTUNITY_ROWS:
            children.append({"type": "Markdown", "props": {
                "text": "_+{} more keyword opportunities — see ACTION-PLAN.md._".format(
                    len(opps) - _MAX_OPPORTUNITY_ROWS)}})

    probe = _data_of_optional(geo_probe_obj)
    if probe:
        sov = _num_or(probe.get("share_of_voice"))
        citation = _num_or(probe.get("citation_rate"))
        children.append({"type": "Separator", "props": {}})
        children.append({"type": "Grid", "props": {"columns": 4, "gap": "sm"}, "children": [
            {"type": "Metric", "props": {"label": "GEO Mention SoV", "value": "{:.0f}%".format(sov * 100),
                                         "tone": _tone_for_percent(sov)}},
            {"type": "Metric", "props": {"label": "GEO Citation Rate", "value": "{:.0f}%".format(citation * 100),
                                         "tone": _tone_for_percent(citation)}},
            {"type": "Metric", "props": {"label": "Answers scored", "value": str(probe.get("answers_scored", 0)),
                                         "tone": "neutral"}},
            {"type": "Metric", "props": {"label": "Data tier", "value": str(probe.get("data_tier", "Estimated")),
                                         "tone": "positive" if probe.get("data_tier") == "Measured" else "warning"}},
        ]})
        comp = probe.get("competitor_share") or {}
        if comp:
            cdata = [{"x": k, "y": int(round(_num_or(v) * 100))} for k, v in comp.items()]
            children.append({"type": "Chart", "props": {"kind": "bar", "data": cdata}})
        per_answer = probe.get("per_answer") or []
        prows = []
        for r in per_answer[:_MAX_GEO_PROBE_ROWS]:
            prows.append({
                "query": r.get("query", ""),
                "mode": r.get("mode", ""),
                "result": r.get("result", ""),
                "cited": "yes" if r.get("domain_cited") else "no",
                "context": "yes" if r.get("context_corroborated") else "no",
            })
        if prows:
            children.append({"type": "Table", "props": {
                "columns": [{"key": "query", "label": "Prompt"}, {"key": "mode", "label": "Mode"},
                            {"key": "result", "label": "Result"}, {"key": "cited", "label": "Domain cited"},
                            {"key": "context", "label": "Context"}],
                "rows": prows}})
            if len(per_answer) > _MAX_GEO_PROBE_ROWS:
                children.append({"type": "Markdown", "props": {
                    "text": "_+{} more prompts — see ACTION-PLAN.md._".format(
                        len(per_answer) - _MAX_GEO_PROBE_ROWS)}})
        children.append({"type": "Markdown", "props": {
            "text": "GEO SoV is a one-run snapshot. Mentions are weaker than sourced citations; sample size is `{}` answers.".format(
                probe.get("answers_scored", 0))}})

    # Name the evidence the run actually had: a local file parsed under the URL
    # is not a live fetch (the action plan's Evidence line says the same).
    children.append({"type": "Markdown", "props": {
        "text": "Diagnosed `{}` · {}; optional opportunity and GEO snapshot rows keep their own data tier.".format(
            url,
            "crawl/audit signals come from a local file parsed under this URL; the live page was not requested"
            if source == "file" else "crawl/audit signals come from this live fetch")}})

    return {"schema_version": 1, "root": {"type": "Stack", "props": {"gap": "md"}, "children": children}}


def build_action_plan(audit_obj: dict, crawl_obj: dict | None = None,
                      opportunities_obj: dict | None = None,
                      geo_probe_obj: dict | None = None) -> str:
    d = _data_of(audit_obj)
    meta = d.get("meta", {})
    health = d.get("health_score", 0)
    technical = d.get("technical_health_score")
    summary = d.get("summary", {})
    findings = d.get("findings", [])
    url = meta.get("url") or meta.get("final_url") or ""
    fetched = meta.get("fetched_at") or ""

    not_assessed = d.get("not_assessed") or []
    source = (meta.get("source") or "fetch").lower()
    lines = [
        "# SEO/GEO Action Plan",
        "",
        "- URL: {}".format(url),
        # "Fetched" alone read as a live request even when the run had parsed a
        # local file, which is how a never-contacted page came back scored 100
        # on security and labelled Measured.
        "- Evidence: {}".format(
            "local file parsed under this URL; the live page was not requested"
            if source == "file" else "live fetch"),
        "- Health score: {}/100{}{}".format(
            health, " from every check in this report" if technical is not None else "",
            " (covers assessed checks only)" if not_assessed else ""),
        *(["- Technical checks alone (seo-tech-audit): {}/100".format(technical)] if technical is not None else []),
        "- Findings: {} critical · {} high · {} medium · {} low".format(
            summary.get("critical", 0), summary.get("high", 0),
            summary.get("medium", 0), summary.get("low", 0)),
        "- Fetched: {}".format(fetched),
    ]
    pages = _data_of_optional(crawl_obj).get("pages") or []
    if isinstance(pages, list) and pages and isinstance(pages[0], dict) and source != "file":
        page = pages[0]
        status = page.get("status_code")
        if (page.get("url") == url and page.get("source") != "file"
                and type(status) is int):
            lines.append("- HTTP status: {} (observed final response)".format(status))
    if not_assessed:
        lines.append("- Not assessed: {}".format("; ".join(
            "{} ({}) — {}".format(e.get("check", ""), e.get("dimension", ""), e.get("reason", ""))
            for e in not_assessed)))
    lines.append("")
    by_sev = {"critical": [], "high": [], "medium": [], "low": []}
    for f in findings:
        by_sev.setdefault(f["severity"], []).append(f)
    titles = {"critical": "## Critical — fix first", "high": "## High",
              "medium": "## Medium", "low": "## Low"}
    for sev in ("critical", "high", "medium", "low"):
        items = by_sev.get(sev) or []
        if not items:
            continue
        lines.append(titles[sev])
        lines.append("")
        for i, f in enumerate(items, 1):
            lines.append("### {}. {}  _({})_".format(i, f["title"], f.get("dimension", "")))
            lines.append("- Evidence: {}".format(f["evidence"]))
            lines.append("- Fix: {}".format(f["recommendation"]))
            lines.append("- Leading indicator: {}".format(f["leading_indicator"]))
            lines.append("- Failure criterion: {}".format(f["failure_criterion"]))
            lines.append("- Data tier: {}".format(f.get("data_tier", "Estimated")))
            lines.append("")
    if not findings:
        lines.append("_No technical issues found in this pass._")
        lines.append("")

    opp_data = _data_of_optional(opportunities_obj)
    opps = opp_data.get("opportunities") or []
    if opps:
        lines.append("## Keyword Opportunities")
        lines.append("")
        lines.append("- Scope: one-run opportunity snapshot; not a historical trend.")
        lines.append("- Opportunities: {} total · {} measured · {} estimated".format(
            len(opps),
            sum(1 for o in opps if o.get("data_tier") == "Measured"),
            sum(1 for o in opps if o.get("data_tier") != "Measured")))
        lines.append("")
        for i, o in enumerate(opps, 1):
            lines.append("### K{}. {}  _({}; priority {} / {})_".format(
                i, o.get("query", ""), o.get("type", ""), o.get("priority", ""), o.get("priority_score", "")))
            lines.append("- Target page: {}".format(
                o.get("target_page_url") or "unconfirmed (needs query+page rows)"))
            lines.append("- Evidence: {}".format(o.get("current_signal", "")))
            lines.append("- Fix: {}".format(o.get("recommended_action", "")))
            lines.append("- Leading indicator: {}".format(o.get("leading_indicator", "")))
            lines.append("- Failure criterion: {}".format(o.get("failure_criterion", "")))
            lines.append("- Data tier: {}".format(o.get("data_tier", "Estimated")))
            lines.append("")

    probe = _data_of_optional(geo_probe_obj)
    if probe:
        lines.append("## GEO Share-of-Voice Snapshot")
        lines.append("")
        lines.append("- Brand: {}".format(probe.get("brand", "?")))
        lines.append("- Domain: {}".format(probe.get("domain", "?")))
        lines.append("- Answers scored: {}".format(probe.get("answers_scored", 0)))
        lines.append("- Mention SoV: {:.0f}%".format(_num_or(probe.get("share_of_voice")) * 100))
        lines.append("- Citation rate: {:.0f}%".format(_num_or(probe.get("citation_rate")) * 100))
        lines.append("- Data tier: {}".format(probe.get("data_tier", "Estimated")))
        comp = probe.get("competitor_share") or {}
        if comp:
            lines.append("- Competitor share: {}".format(", ".join(
                "{} {:.0f}%".format(k, _num_or(v) * 100) for k, v in comp.items())))
        lines.append("")
        lines.append("_Mentions are weaker than sourced citations. This is a one-run snapshot, not a trend._")
        lines.append("")
        per_answer = probe.get("per_answer") or []
        for i, r in enumerate(per_answer[:_MAX_GEO_PROBE_ROWS], 1):
            lines.append("### S{}. {}".format(i, r.get("query", "")))
            lines.append("- Result: {}".format(r.get("result", "")))
            lines.append("- Mode: {}".format(r.get("mode", "")))
            lines.append("- Domain cited: {}".format("yes" if r.get("domain_cited") else "no"))
            lines.append("")
        if len(per_answer) > _MAX_GEO_PROBE_ROWS:
            lines.append("_+{} more prompts not shown above._".format(len(per_answer) - _MAX_GEO_PROBE_ROWS))
            lines.append("")

    geo_recs = d.get("geo_recommendations")
    if geo_recs or d.get("geo_score") is not None:
        lines.append("## GEO (Generative Engine Optimization)")
        lines.append("")
        lines.append("- GEO score: {}/100".format(d.get("geo_score", "?")))
        lines.append("- Entity resolution: {}".format(d.get("entity_status", "?")))
        # A GEO check whose input was unknown is named, not ranked.
        geo_gaps = [e for e in d.get("geo_not_assessed") or [] if isinstance(e, dict)]
        if geo_gaps:
            lines.append("- Not assessed: {}".format("; ".join(
                "{} ({}) — {}".format(e.get("check", ""), e.get("dimension", ""), e.get("reason", ""))
                for e in geo_gaps)))
        lines.append("")
        for i, r in enumerate(geo_recs or [], 1):
            lines.append("### G{}. {}".format(i, r["title"]))
            lines.append("- Evidence: {}".format(r["evidence"]))
            lines.append("- Fix: {}".format(r["recommendation"]))
            lines.append("- Leading indicator: {}".format(r["leading_indicator"]))
            lines.append("- Failure criterion: {}".format(r["failure_criterion"]))
            lines.append("- Data tier: {}".format(r.get("data_tier", "Estimated")))
            lines.append("")
    return "\n".join(lines)


def validate_dashboard(spec: dict) -> None:
    """Raise ValueError if the spec would not render under the directive schema."""
    if spec.get("schema_version") != 1:
        raise ValueError("dashboard schema_version must be 1")
    root = spec.get("root")
    if not isinstance(root, dict):
        raise ValueError("dashboard root missing")

    def walk(node, path="root"):
        if not isinstance(node, dict):
            raise ValueError("{}: node must be an object".format(path))
        t = node.get("type")
        if t not in _NODE_TYPES:
            raise ValueError("{}: unknown node type {!r}".format(path, t))
        props = node.get("props", {})
        if not isinstance(props, dict):
            raise ValueError("{}: props must be an object".format(path))
        if t == "Chart":
            if props.get("kind") not in _CHART_KIND:
                raise ValueError("{}: bad chart kind {!r}".format(path, props.get("kind")))
            data = props.get("data")
            if not isinstance(data, list) or not data:
                raise ValueError("{}: chart data must be a non-empty list".format(path))
            for pt in data:
                if not (("x" in pt and "y" in pt) or ("label" in pt and "value" in pt)):
                    raise ValueError("{}: chart point needs x/y or label/value".format(path))
        if t == "Metric" and ("label" not in props or "value" not in props):
            raise ValueError("{}: Metric needs label+value".format(path))
        if t == "Table":
            if not isinstance(props.get("columns"), list) or not isinstance(props.get("rows"), list):
                raise ValueError("{}: Table needs columns+rows lists".format(path))
        if "tone" in props and props["tone"] not in _TONE:
            raise ValueError("{}: bad tone {!r}".format(path, props["tone"]))
        if "gap" in props and props["gap"] not in _GAP:
            raise ValueError("{}: bad gap {!r}".format(path, props["gap"]))
        if "level" in props and props["level"] not in _LEVEL:
            raise ValueError("{}: bad level {!r}".format(path, props["level"]))
        for i, ch in enumerate(node.get("children", []) or []):
            walk(ch, "{}>{}[{}]".format(path, t, i))

    walk(root)


def validate_data_tiers(audit_obj: dict, opportunities_obj: dict | None = None,
                        geo_probe_obj: dict | None = None) -> None:
    """Raise ValueError if any emitted item lacks a valid `data_tier`.

    Every first-party Skill sets this field deterministically from provenance
    (CrUX field vs Lighthouse lab, connector-returned vs derived, retrieval vs
    parametric answer), so a missing tier means the item did not come through
    that path — it was composed downstream. Those are exactly the items whose
    provenance nobody checked, and before this gate they inherited the renderer
    default and printed as "Measured", i.e. an unproven claim wearing the label
    reserved for observed fact. Failing here keeps the label honest: an
    unlabelled finding is an authoring bug, not a formatting detail.
    """
    def _check(items, where):
        for i, item in enumerate(items or []):
            if not isinstance(item, dict):
                continue
            tier = item.get("data_tier")
            if tier is None:
                raise ValueError(
                    "{}[{}] has no data_tier; label it one of {}".format(
                        where, i, ", ".join(_DATA_TIERS)))
            if tier not in _DATA_TIERS:
                raise ValueError(
                    "{}[{}] has data_tier {!r}; expected one of {}".format(
                        where, i, tier, ", ".join(_DATA_TIERS)))

    d = _data_of(audit_obj)
    _check(d.get("findings"), "findings")
    _check(d.get("geo_recommendations"), "geo_recommendations")
    _check(_data_of_optional(opportunities_obj).get("opportunities"), "opportunities")
    probe = _data_of_optional(geo_probe_obj)
    if probe:
        _check([probe], "geo_probe")


def merge_audits(primary: dict, adds: list) -> dict:
    """Union findings from the primary audit + any --add finding sets, then
    recompute health, per-dimension scores and the severity summary from the
    union. The primary audit supplies meta; a GEO finding set may carry a
    separate `geo_score` which is surfaced as its own metric (not folded into
    SEO health)."""
    def data_of(o):
        return o.get("data", o) if isinstance(o, dict) else {}

    pdata = data_of(primary)
    findings = list(pdata.get("findings") or [])
    not_assessed = list(pdata.get("not_assessed") or [])
    geo_score = pdata.get("geo_score")
    geo_dimensions = pdata.get("geo_dimensions")
    for a in adds:
        ad = data_of(a)
        findings.extend(ad.get("findings") or [])
        not_assessed.extend(ad.get("not_assessed") or [])
        if ad.get("geo_score") is not None:
            geo_score = ad.get("geo_score")
            geo_dimensions = ad.get("geo_dimensions") or geo_dimensions

    # No findings is not evidence that an optional audit ran. Preserve declared
    # coverage and the existing producers' score fields, including clean audits.
    assessed = set()
    for audit in [pdata] + [data_of(a) for a in adds]:
        assessed.update(audit.get("assessed_dimensions") or [])
        assessed.update(d for d, score in (audit.get("dimension_scores") or {}).items()
                        if score is not None)
        for dimension in ("content", "schema", "performance"):
            if isinstance(audit.get(dimension + "_score"), (int, float)):
                assessed.add(dimension)
    assessed.update(f.get("dimension", "indexability") for f in findings)
    blind = {e.get("dimension") for e in not_assessed}
    for dimension in _CANON_DIMS:
        if dimension not in assessed and dimension not in blind:
            not_assessed.append({"dimension": dimension, "check": "audit_coverage",
                                 "reason": "no assessment evidence in supplied audit results"})

    counts = {"critical": 0, "high": 0, "medium": 0, "low": 0}
    dim_pen = {d: 0 for d in _CANON_DIMS}
    total_pen = 0
    for f in findings:
        w = _WEIGHT.get(f.get("severity"), 0)
        total_pen += w
        counts[f["severity"]] = counts.get(f["severity"], 0) + 1
        dim = f.get("dimension", "indexability")
        dim_pen[dim] = dim_pen.get(dim, 0) + w
    rank = {"critical": 0, "high": 1, "medium": 2, "low": 3}
    findings.sort(key=lambda f: rank.get(f.get("severity"), 9))
    # Same disclosure contract as audit.py::_score: a dimension named in
    # not_assessed keeps a None score (100 would claim it was examined and
    # found clean), and not_assessed itself survives the merge so the
    # dashboard/action-plan disclosure layer still fires on the --add path.
    blind = {e.get("dimension") for e in not_assessed}
    dim_scores = {d: (None if d in blind else max(0, 100 - p)) for d, p in dim_pen.items()}
    merged = {
        "health_score": max(0, min(100, 100 - total_pen)),
        # The primary (seo-tech-audit) score stays beside the merged one, so a
        # report that shows both can say which is which.
        **({"technical_health_score": pdata["health_score"]}
           if isinstance(pdata.get("health_score"), (int, float)) else {}),
        "assessed_dimensions": sorted(d for d in dim_scores if dim_scores[d] is not None),
        "not_assessed": not_assessed,
        "dimension_scores": dim_scores,
        "summary": {**counts, "total": len(findings)},
        "findings": findings,
        "meta": pdata.get("meta", {}),
    }
    if geo_score is not None:
        merged["geo_score"] = geo_score
        if geo_dimensions:
            merged["geo_dimensions"] = geo_dimensions
    return {"ok": True, "data": merged}


def _load(path: str | None) -> dict:
    if not path or path == '-':
        raw = sys.stdin.read()
    else:
        with open(path, encoding='utf-8') as handle:
            raw = handle.read()
    return json.loads(raw)


def main(argv):
    ap = argparse.ArgumentParser(prog="seo-report")
    ap.add_argument("--audit", default=None, help="primary (seo-tech-audit) JSON file (default: stdin)")
    ap.add_argument("--add", action="append", default=[], help="extra SEO finding set (seo-content/seo-schema); repeatable")
    ap.add_argument("--geo", default=None, help="geo-score JSON (shown separately from SEO health)")
    ap.add_argument("--geo-probe", default=None, help="geo-probe score JSON (one-run SoV snapshot)")
    ap.add_argument("--opportunities", default=None, help="seo-opportunity JSON")
    ap.add_argument("--crawl", default=None, help="optional seo-crawl JSON for extra context")
    ap.add_argument("--plan", default=None, help="write ACTION-PLAN.md here")
    ap.add_argument("--out", default=None, help="write the dashboard JSON here too")
    args = ap.parse_args(argv)
    primary = _load(args.audit)

    # Optional inputs (--add / --opportunities / --geo-probe) load defensively:
    # a missing/unreadable/invalid file (e.g. an optional seo-cwv that hit a
    # rate limit and wrote nothing) is skipped and noted, never fatal to the
    # final report. Only the primary --audit stays strict.
    skipped_inputs: list[str] = []

    def _load_or_skip(path, label):
        if not path:
            return None
        try:
            return _load(path)
        except (OSError, json.JSONDecodeError):
            skipped_inputs.append("{}: {}".format(label, path))
            return None

    adds = [a for a in (_load_or_skip(p, "add") for p in args.add) if a is not None]
    audit_obj = merge_audits(primary, adds) if adds else primary
    if args.geo:
        gd = _load(args.geo)
        g = gd.get("data", gd)
        target = audit_obj.get("data") if isinstance(audit_obj, dict) and "data" in audit_obj else audit_obj
        target["geo_score"] = g.get("geo_score")
        target["geo_dimensions"] = g.get("geo_dimensions")
        target["geo_recommendations"] = g.get("geo_recommendations")
        target["entity_status"] = g.get("entity_status")
        target["geo_not_assessed"] = g.get("not_assessed") or []
    crawl_obj = _load(args.crawl) if args.crawl else None
    opportunities_obj = _load_or_skip(args.opportunities, "opportunities")
    geo_probe_obj = _load_or_skip(args.geo_probe, "geo-probe")
    dashboard = build_dashboard(audit_obj, opportunities_obj=opportunities_obj, geo_probe_obj=geo_probe_obj)
    validate_dashboard(dashboard)
    validate_data_tiers(audit_obj, opportunities_obj, geo_probe_obj)
    plan = build_action_plan(audit_obj, crawl_obj, opportunities_obj=opportunities_obj, geo_probe_obj=geo_probe_obj)
    if args.plan:
        with open(args.plan, "w", encoding="utf-8") as fh:
            fh.write(plan)
    if args.out:
        with open(args.out, "w", encoding="utf-8") as fh:
            json.dump(dashboard, fh, ensure_ascii=False)
    d = _data_of(audit_obj)
    result = {"ok": True, "dashboard": dashboard, "action_plan_md": plan,
              "health_score": d.get("health_score"), "summary": d.get("summary")}
    if d.get("technical_health_score") is not None:
        result["technical_health_score"] = d["technical_health_score"]
    page_evidence = build_page_evidence(crawl_obj)
    if page_evidence is not None:
        result['page_evidence'] = page_evidence
    if skipped_inputs:
        result["skipped_inputs"] = skipped_inputs
    return result


if __name__ == "__main__":
    try:
        envelope = main(sys.argv[1:])
    except (ValueError, OSError, json.JSONDecodeError) as e:
        print(json.dumps({"ok": False, "error": str(e)}), file=sys.stderr)
        sys.exit(1)
    # stdout: {ok, dashboard, action_plan_md, ...}. Emit `dashboard` between
    # :::dashboard fences; write `action_plan_md` to ACTION-PLAN.md.
    print(json.dumps(envelope, ensure_ascii=False))
