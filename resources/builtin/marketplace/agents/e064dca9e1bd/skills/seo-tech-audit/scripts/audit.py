"""seo-tech-audit — technical SEO findings + health score from seo-crawl JSON.

stdlib only. Pure-function core (`audit`) for unit testing; the CLI reads the
crawl JSON from --input (or stdin) and emits the audit JSON.

Every finding carries evidence (Measured from the crawl), a recommendation, a
leading_indicator (the metric that should move if the fix works) and a
failure_criterion (how we know it did NOT) — the falsifiable framework from the
design plan. No external calls; this layer only judges crawl facts.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from urllib.parse import parse_qsl, urlencode, urljoin, urlsplit, urlunsplit

# severity → health-score weight (deducted from 100)
_WEIGHT = {"critical": 25, "high": 12, "medium": 6, "low": 2}

# which dimension each check belongs to (for per-dimension subscores)
_DIMENSIONS = ("security", "indexability", "content_meta", "structure",
               "schema", "i18n", "media", "mobile", "crawlability")


def _norm_url(u: str) -> str:
    if not u:
        return ""
    s = urlsplit(u.strip())
    scheme = s.scheme.lower()
    host = (s.hostname or "").lower()
    # Keep the boundary between an IPv6 host and its port unambiguous.
    if ":" in host:
        host = "[{}]".format(host)
    path = (s.path or "/").rstrip("/") or "/"
    default_port = {"http": 80, "https": 443}.get(scheme)
    port = "" if s.port is None or s.port == default_port else ":%d" % s.port
    # Queries can identify different pages. Keep them verbatim: sorting or
    # decoding parameters would assume server semantics we have not measured.
    return urlunsplit((scheme, host + port, path, s.query, ""))


_TRACKING_PARAM = re.compile(r"^(?:utm_[a-z0-9_]*|gclid|fbclid|msclkid)$", re.I)


def _norm_alternate_url(u: str) -> str:
    """Match locale-query variants without tracking parameters.

    Unlike canonical comparison, hreflang comparison uses sorted query pairs.
    """
    base = _norm_url(u)
    if not base:
        return ""
    parts = urlsplit(base)
    pairs = sorted(
        (key, value) for key, value in parse_qsl(parts.query, keep_blank_values=True)
        if not _TRACKING_PARAM.match(key)
    )
    return urlunsplit((parts.scheme, parts.netloc, parts.path, urlencode(pairs), ""))


# Google reads an hreflang value only as an ISO 639-1 language, an optional
# ISO 15924 script and an optional ISO 3166-1 alpha-2 region, or x-default.
# Anything else is ignored rather than corrected: UN M.49 regions such as
# es-419, three-letter languages, underscores, and unassigned regions.
_HREFLANG_SHAPE = re.compile(r"^[a-z]{2}(?:-[a-z]{4})?(?:-[a-z]{2})?$", re.I)
_UNASSIGNED_REGIONS = {"uk": "GB", "eu": "", "un": ""}


def _hreflang_problem(value: str) -> str:
    """Why Google would ignore this hreflang value, or "" when it is accepted."""
    code = (value or "").strip()
    if code.lower() == "x-default":
        return ""
    if re.match(r"^[a-z]{2,3}[-_]\d{3}$", code, re.I):
        return "{}: numeric UN M.49 region; use ISO 3166-1 alpha-2 country codes such as es-MX".format(code)
    if "_" in code:
        return "{}: separate language and region with a dash".format(code)
    if not _HREFLANG_SHAPE.match(code):
        return "{}: not an ISO 639-1 language with optional script and alpha-2 region".format(code)
    region = code.split("-")[-1] if "-" in code and len(code.split("-")[-1]) == 2 else ""
    if region.lower() in _UNASSIGNED_REGIONS:
        replacement = _UNASSIGNED_REGIONS[region.lower()]
        return "{}: {} is not an assigned ISO 3166-1 country{}".format(
            code, region.upper(), "; use {}".format(replacement) if replacement else "")
    return ""


def _robots_groups(text: str) -> list[tuple[list[str], list[tuple[str, str]]]]:
    """robots.txt groups as (user agents, [(allow|disallow, pattern)]), RFC 9309:
    consecutive user-agent lines share a group; a user-agent after a rule
    starts a new one. Lines outside any group are ignored."""
    groups: list[tuple[list[str], list[tuple[str, str]]]] = []
    agents: list[str] = []
    rules: list[tuple[str, str]] = []
    last_was_agent = False
    for raw in (text or "").splitlines():
        line = raw.split("#", 1)[0].strip()
        key, sep, value = line.partition(":")
        if not sep:
            continue
        key = key.strip().lower()
        value = value.strip()
        if key == "user-agent":
            if not last_was_agent and agents:
                groups.append((agents, rules))
                agents, rules = [], []
            agents.append(value.casefold())
            last_was_agent = True
        elif key in ("allow", "disallow") and agents:
            rules.append((key, value))
            last_was_agent = False
    if agents:
        groups.append((agents, rules))
    return groups


def _robots_pattern_matches(pattern: str, path: str) -> bool:
    regex = "".join(".*" if ch == "*" else re.escape(ch) for ch in pattern.rstrip("$"))
    return re.match(regex + ("$" if pattern.endswith("$") else ""), path) is not None


def _robots_disallowing_rule(text: str, agent: str, path: str) -> str | None:
    """The rule that disallows `path` for `agent`, or None when it may crawl.
    The agent's own groups apply, merged, else the `*` groups; the longest
    matching pattern wins and allow wins a tie (RFC 9309 section 2.2)."""
    groups = _robots_groups(text)
    own = [rules for agents, rules in groups if agent.casefold() in agents]
    chosen = own or [rules for agents, rules in groups if "*" in agents]
    best: tuple[int, int, str] | None = None
    for rules in chosen:
        for kind, pattern in rules:
            if not pattern or not _robots_pattern_matches(pattern, path):
                continue
            rank = (len(pattern), 1 if kind == "allow" else 0)
            if best is None or rank > best[:2]:
                best = (rank[0], rank[1], "{}: {}".format(kind.capitalize(), pattern))
    return best[2] if best and best[2].startswith("Disallow") else None


def _repeats_title(desc: str, title: str) -> bool:
    """Whether a description says nothing beyond its title, ignoring case,
    spaces and punctuation: it equals the title, is a part of it, or is the
    title plus a few characters. A sentence that merely names the title, as a
    homepage with a brand-only title does, is a description."""
    norm = lambda v: re.sub(r"[\W_]+", "", (v or "").casefold())
    d, t = norm(desc), norm(title)
    if min(len(d), len(t)) < 10:
        return False
    return d in t or (t in d and len(d) <= len(t) * 1.25)


_WORD_RE = re.compile(r"\b[\w'-]+\b", re.UNICODE)
_CJK_CHAR_RE = re.compile("[぀-ヿ㐀-䶿一-鿿가-힣豈-﫿]")


def _word_count(text: str) -> int:
    """Latin words plus CJK characters at two per word (seo-crawl's count)."""
    cjk = len(_CJK_CHAR_RE.findall(text))
    return len(_WORD_RE.findall(_CJK_CHAR_RE.sub(" ", text))) + (cjk + 1) // 2


def _h1_repetition(h1s: list[str]) -> str:
    """Evidence that H1 text is duplicated within the page, or "": one H1
    whose text is the same heading two or more times over (responsive or
    animated variants left in the served HTML), or the same text in more
    than one H1. Spacing and case are ignored. A repeated unit of fewer than
    three words is a name or an exclamation ("Walla Walla"), not a duplicate."""
    for text in h1s:
        squeezed = "".join(text.split()).casefold()
        if not squeezed:
            continue
        period = (squeezed + squeezed).find(squeezed, 1)
        times = len(squeezed) // period
        if times >= 2 and _word_count(text) / times >= 3:
            shown = " ".join(text.split())
            return "the h1 {!r} repeats the same text {} times".format(
                shown if len(shown) <= 160 else shown[:159] + "…", times)
    seen: dict[str, int] = {}
    for text in h1s:
        key = " ".join(text.split()).casefold()
        if key:
            seen[key] = seen.get(key, 0) + 1
    for text in h1s:
        count = seen.get(" ".join(text.split()).casefold(), 0)
        if count >= 2:
            return "{} h1 elements carry the same text {!r}".format(count, " ".join(text.split())[:160])
    return ""


def _page_of(crawl_obj: dict) -> tuple[dict, dict]:
    data = crawl_obj.get("data", crawl_obj) if isinstance(crawl_obj, dict) else {}
    pages = data.get("pages") or []
    if not pages:
        raise ValueError("crawl JSON has no pages")
    return pages[0], (data.get("site") or {})


def audit(crawl_obj: dict) -> dict:
    page, site = _page_of(crawl_obj)
    findings: list[dict] = []
    # A check whose input was never measured must not run. Scoring here works by
    # deducting for findings, so a check that silently does not fire reads as a
    # clean result: a local-file crawl used to score security 100 because the
    # only security check asks `not https`, and https had been derived from the
    # scheme of the base URL the caller typed. Not-assessed is its own outcome.
    not_assessed: list[dict] = []

    def unassessed(dim, what, why):
        not_assessed.append({"dimension": dim, "check": what, "reason": why})

    def add(fid, dim, sev, title, evidence, rec, lead, fail):
        findings.append({
            "id": fid, "dimension": dim, "severity": sev, "title": title,
            "evidence": evidence, "recommendation": rec,
            "leading_indicator": lead, "failure_criterion": fail,
            "data_tier": "Measured",
        })

    status = page.get("status_code")
    title = (page.get("title") or "").strip()
    tlen = page.get("title_length", len(title))
    desc = page.get("meta_description")
    h1c = page.get("h1_count", 0)
    order = page.get("heading_order") or []

    local_only = "no request was made (local file crawl)"

    # ── security ──
    if page.get("https") is None:
        unassessed("security", "https", local_only)
    elif not page.get("https"):
        add("not_https", "security", "critical", "Page is not served over HTTPS",
            "scheme is http for {}".format(page.get("url")),
            "Serve the page over HTTPS and redirect http→https.",
            "page loads over https on recrawl; mixed-content warnings gone",
            "recrawl still reports https=false")

    chain = page.get("redirect_chain") or []
    hops = [hop for hop in chain if isinstance(hop, dict) and hop.get("url")]
    path_text = " → ".join("{} {}".format(hop.get("url"), hop.get("status")) for hop in hops)
    if hops:
        path_text += " → " + str(page.get("final_url") or "")
    downgrade = next((hop for hop in hops if str(hop.get("url", "")).lower().startswith("https://")
                      and urljoin(hop["url"], str(hop.get("location") or "")).lower().startswith("http://")), None)
    if downgrade:
        add("redirect_https_downgrade", "security", "high", "Redirect drops from HTTPS to HTTP",
            "{} redirects to {}".format(downgrade["url"], urljoin(downgrade["url"], str(downgrade.get("location") or ""))),
            "Redirect HTTPS URLs only to HTTPS targets.",
            "every hop of the recrawled chain stays on https", "recrawl still redirects an https URL to http")
    if len(hops) >= 2:
        add("redirect_chain", "crawlability", "medium", "The URL takes several redirects",
            "{} redirects: {}".format(len(hops), path_text),
            "Redirect the requested URL straight to the final URL, and link to the final URL directly.",
            "recrawl reaches the final URL in at most one redirect", "recrawl still takes two or more redirects")
    temporary = [hop for hop in hops if hop.get("status") in (302, 303, 307)]
    if temporary:
        add("redirect_temporary", "crawlability", "low", "Temporary redirect on the requested URL",
            "; ".join("{} {} → {}".format(hop["url"], hop.get("status"), hop.get("location")) for hop in temporary),
            "If the move is permanent, use 301 or 308 so search engines index the target.",
            "recrawl shows 301/308 for permanent moves", "the redirect stays temporary while the target is meant to rank")

    # ── indexability ──
    if status is None:
        unassessed("indexability", "response_status", local_only)
    if isinstance(status, int) and status >= 500:
        add("server_error", "indexability", "critical", "Server error response",
            "HTTP {}".format(status), "Fix the server error so crawlers receive 200.",
            "recrawl returns 200", "recrawl still returns 5xx")
    elif isinstance(status, int) and status >= 400:
        add("client_error", "indexability", "critical", "Page returns a client error",
            "HTTP {}".format(status), "Restore the page or fix the broken route; return 200 for live URLs.",
            "recrawl returns 200", "recrawl still returns 4xx")
    if page.get("noindex"):
        add("noindex", "indexability", "critical", "Page is marked noindex",
            "meta robots = {!r}".format(page.get("meta_robots")),
            "Remove the noindex directive if this page should rank.",
            "meta robots no longer contains noindex; page eligible for indexing",
            "recrawl still shows noindex")
    canon = page.get("canonical")
    if not canon:
        add("canonical_missing", "indexability", "low", "No canonical URL declared",
            "no <link rel=canonical>",
            "Add a self-referential canonical to consolidate signals.",
            "self-canonical present on recrawl", "recrawl still has no canonical")
    elif _norm_url(canon) != _norm_url(page.get("final_url") or page.get("url") or ""):
        add("canonical_elsewhere", "indexability", "high", "Canonical points to a different URL",
            "canonical={} but page={}".format(canon, page.get("final_url") or page.get("url")),
            "Confirm this is intentional; an unintended cross-URL canonical deindexes this page.",
            "canonical resolves to this URL (or the intended target is confirmed)",
            "canonical still points away and this page loses impressions")

    # ── content_meta ──
    if not title:
        add("title_missing", "content_meta", "critical", "Missing <title>",
            "title is empty", "Write a descriptive <title> naming the page's primary topic.",
            "non-empty <title> on recrawl; impressions for the primary query start within 2–4 weeks",
            "recrawl still empty, or impressions flat after 4 weeks")
    else:
        if tlen > 60:
            add("title_long", "content_meta", "low", "Title may truncate in results",
                "title length {} chars".format(tlen), "Tighten to ~50–60 characters.",
                "title ≤60 chars on recrawl", "title still >60 chars")
        elif tlen < 15:
            add("title_short", "content_meta", "low", "Title is very short",
                "title length {} chars".format(tlen), "Expand to describe the page topic.",
                "title length 15–60 on recrawl", "title still <15 chars")
    if not desc:
        add("meta_desc_missing", "content_meta", "high", "Missing meta description",
            "no meta description", "Add a 50–160 char description that reads well as a snippet.",
            "meta description present; SERP CTR for the page improves",
            "recrawl still missing, or CTR unchanged after 4 weeks")
    else:
        if title and _repeats_title(desc, title):
            add("meta_desc_repeats_title", "content_meta", "medium", "Meta description repeats the title",
                "title={!r}; description={!r}".format(title, desc),
                "Write a description that summarizes the page in a sentence or two instead of repeating the title.",
                "the recrawled description differs from the title", "recrawl still repeats the title")
        dlen = len(desc)
        if dlen > 165:
            add("meta_desc_long", "content_meta", "low", "Meta description may truncate",
                "description length {} chars".format(dlen), "Trim to ~150–160 characters.",
                "description ≤160 on recrawl", "description still >165")
        elif dlen < 50:
            add("meta_desc_short", "content_meta", "low", "Meta description is very short",
                "description length {} chars".format(dlen), "Expand to ~120–160 characters.",
                "description 50–160 on recrawl", "description still <50")
    if page.get("word_count", 0) < 200:
        add("thin_content", "content_meta", "medium", "Thin page content",
            "{} words of visible text".format(page.get("word_count", 0)),
            "Add substantive, original content; thin pages are rarely cited or ranked.",
            "word count grows and the page earns impressions/citations",
            "word count still <200 or no ranking movement after content added")

    # ── structure ──
    if h1c == 0:
        add("h1_missing", "structure", "high", "No H1 heading",
            "0 h1 elements", "Add a single descriptive H1 stating the page topic.",
            "exactly one H1 on recrawl", "recrawl still has no H1")
    elif h1c > 1:
        add("h1_multiple", "structure", "medium", "Multiple H1 headings",
            "{} h1 elements".format(h1c), "Use one H1; demote the rest to H2/H3.",
            "exactly one H1 on recrawl", "recrawl still has >1 H1")
    h1_texts = [text for text in page.get("h1s") or [] if isinstance(text, str)]
    empty_h1 = [text for text in h1_texts if not text.strip()]
    if empty_h1:
        # Only empty H1s: the page has no heading text at all, as with no H1.
        add("h1_empty", "structure", "high" if len(empty_h1) == len(h1_texts) else "medium", "H1 has no text",
            "{} of {} h1 elements have no text".format(len(empty_h1), len(h1_texts)),
            "Put the page topic in the H1 as text; an H1 that is empty or holds only an image gives crawlers no heading text.",
            "every H1 carries text on recrawl", "recrawl still has an H1 without text")
    repetition = _h1_repetition(h1_texts)
    if repetition:
        add("h1_repeated_text", "structure", "medium", "H1 text is repeated",
            repetition,
            "Keep one copy of the heading text in the H1; render responsive or animated variants outside it.",
            "the recrawled H1 text appears once", "recrawl still repeats the H1 text")
    prev = 0
    for lvl in order:
        if prev and lvl - prev > 1:
            add("heading_skip", "structure", "medium", "Heading levels skip a level",
                "heading order {}".format(order),
                "Don't jump heading levels (e.g. H1→H3); keep a logical outline for parsers.",
                "heading order has no >1 jumps on recrawl", "recrawl still skips levels")
            break
        prev = lvl

    # ── schema ──
    if not page.get("has_structured_data"):
        add("no_structured_data", "schema", "medium", "No structured data (JSON-LD)",
            "0 JSON-LD blocks",
            "Add JSON-LD matching the visible page (Organization/WebSite/FAQPage/etc.); improves eligibility for rich results and AI citation.",
            "valid JSON-LD present; rich-result/AI-citation eligibility appears",
            "recrawl still has no structured data")

    # ── media ──
    miss = page.get("images_missing_alt", 0)
    if miss:
        add("img_alt_missing", "media", "medium", "Images missing alt text",
            "{} of {} images lack alt".format(miss, page.get("images_total", 0)),
            "Add descriptive alt text to content images (accessibility + image search).",
            "alt coverage reaches 100% on recrawl", "images still missing alt")

    # ── mobile ──
    if not page.get("viewport"):
        add("viewport_missing", "mobile", "high", "No mobile viewport meta",
            "no viewport meta tag", "Add <meta name=viewport content='width=device-width, initial-scale=1'>.",
            "viewport present on recrawl; mobile usability passes",
            "recrawl still missing viewport")

    # ── i18n ──
    tags = [tag for tag in page.get("hreflang_tags") or [] if isinstance(tag, dict) and tag.get("href")]
    page_url = page.get("final_url") or page.get("url") or ""
    here = _norm_alternate_url(page_url)
    unsupported = [problem for problem in (_hreflang_problem(tag.get("hreflang", "")) for tag in tags) if problem]
    if unsupported:
        add("hreflang_invalid_code", "i18n", "medium", "hreflang values Google ignores",
            "{} of {} hreflang values are unsupported: {}".format(
                len(unsupported), len(tags), "; ".join(unsupported[:3])),
            "Replace each value with ISO 639-1 language [+ ISO 15924 script] [+ ISO 3166-1 alpha-2 region] or "
            "x-default. A regional variant such as es-419 is listed once per supported country code (es-MX, "
            "es-AR, ...) pointing at the same URL, or merged into the base-language page.",
            "every recrawled hreflang value is a supported code", "recrawl still carries an unsupported hreflang value")
    page_locale = (page.get("lang") or "").strip()
    locale_problem = _hreflang_problem(page_locale) if page_locale else ""
    if tags and here and not any(_norm_alternate_url(urljoin(page_url, tag["href"])) == here for tag in tags):
        if locale_problem:
            # The set cannot name this page under its own locale code, so the
            # missing self-reference is the expected result of dropping an
            # unsupported value. Re-adding that value would be ignored again.
            add("hreflang_unsupported_page_locale", "i18n", "medium",
                "Page locale has no supported hreflang code",
                "html lang={} ({}); the {} hreflang alternates cannot list this URL under that code".format(
                    page_locale, locale_problem, len(tags)),
                "Do not add the unsupported code back. Decide whether this regional page stays separate, then list it "
                "under supported country codes (for es-419: es-MX, es-AR, es-CO, ...) on every page of the set, or "
                "consolidate it into the base-language page if its content is a near duplicate. Check the site's "
                "source history first: removing the unsupported value may have been deliberate.",
                "the recrawl lists this URL under supported codes, or it consolidates into the base-language URL",
                "the regional URL remains indexable with no supported hreflang code")
        else:
            add("hreflang_no_self", "i18n", "medium", "hreflang set does not include this page",
                "{} hreflang alternates; none points to {} (e.g. {})".format(
                    len(tags), page_url,
                    ", ".join("{}={}".format(tag.get("hreflang"), tag.get("href")) for tag in tags[:3])),
                "List this exact URL in its own hreflang set, and point every alternate at a URL that answers 200 without redirecting.",
                "the recrawled hreflang set includes this URL", "recrawl still lacks a self-referencing hreflang")
    if not page.get("lang"):
        add("lang_missing", "i18n", "low", "No html lang attribute",
            "<html> has no lang", "Declare the page language on <html lang=...>.",
            "lang attribute present on recrawl", "recrawl still missing lang")

    # ── crawlability (site level) ──
    robots = site.get("robots") or {}
    robots_status = robots.get("status")
    if robots.get("error") and robots_status is None:
        unassessed("crawlability", "robots", "robots.txt could not be fetched")
    elif isinstance(robots_status, int) and (robots_status >= 500 or robots_status == 429):
        # RFC 9309 2.3.1.4: an unreachable robots.txt means complete disallow;
        # Google treats 429 like a server error.
        add("robots_unreachable", "crawlability", "high", "robots.txt answers with a server error",
            "robots.txt returned HTTP {}".format(robots_status),
            "Serve robots.txt with 200 (or 404 if there are no rules); crawlers stop crawling the site while it errors.",
            "robots.txt returns 200 or 404 on recrawl", "robots.txt still returns {}".format(robots_status))
    elif isinstance(robots_status, int) and robots_status in (404, 410):
        add("robots_missing", "crawlability", "low", "No robots.txt",
            "robots.txt returned HTTP {}".format(robots_status),
            "Add a robots.txt that allows crawling and declares the sitemap.",
            "robots.txt returns 200 on recrawl", "recrawl still 404 for robots.txt")
    elif isinstance(robots_status, int) and 400 <= robots_status < 500:
        # RFC 9309 2.3.1.3: other 4xx means no rules apply to crawlers.
        add("robots_client_error", "crawlability", "low", "robots.txt answers with a client error",
            "robots.txt returned HTTP {} to this crawler; crawlers treat that as no robots.txt".format(robots_status),
            "Serve robots.txt with 200 to all crawlers; if this is bot protection, confirm what search engine crawlers receive.",
            "robots.txt returns 200 on recrawl", "robots.txt still returns {}".format(robots_status))
    elif robots.get("exists") is False:
        add("robots_missing", "crawlability", "low", "No robots.txt",
            "robots.txt not found at origin",
            "Add a robots.txt that allows crawling and declares the sitemap.",
            "robots.txt returns 200 on recrawl", "recrawl still 404 for robots.txt")
    if robots.get("exists") and robots.get("text"):
        target = urlsplit(page.get("final_url") or page.get("url") or "")
        target_path = (target.path or "/") + ("?" + target.query if target.query else "")
        blocked = {bot: rule for bot in ("Googlebot", "Bingbot")
                   for rule in [_robots_disallowing_rule(robots["text"], bot, target_path)] if rule}
        if blocked:
            add("robots_blocks_page", "crawlability", "critical", "robots.txt blocks this page for search crawlers",
                "; ".join("{} matches '{}'".format(bot, rule) for bot, rule in blocked.items())
                + " for {}".format(target_path),
                "Remove or narrow the rule if this page should be crawled and indexed.",
                "the recrawled robots.txt allows the page for Googlebot and Bingbot",
                "robots.txt still disallows the page")
    if robots.get("exists") and not robots.get("sitemaps"):
        add("sitemap_undeclared", "crawlability", "low", "Sitemap not declared in robots.txt",
            "robots.txt has no Sitemap: line",
            "Declare the sitemap URL in robots.txt so crawlers discover all pages.",
            "robots.txt lists a Sitemap on recrawl", "recrawl still has no Sitemap line")

    return _score(findings, page, site, not_assessed)


def _score(findings: list[dict], page: dict, site: dict,
           not_assessed: list[dict] | None = None) -> dict:
    not_assessed = not_assessed or []
    dim_penalty = {d: 0 for d in _DIMENSIONS}
    counts = {"critical": 0, "high": 0, "medium": 0, "low": 0}
    total_penalty = 0
    for f in findings:
        w = _WEIGHT[f["severity"]]
        total_penalty += w
        dim_penalty[f.get("dimension", "indexability")] = dim_penalty.get(f.get("dimension"), 0) + w
        counts[f["severity"]] += 1
    health = max(0, min(100, 100 - total_penalty))
    # A dimension with an unrun check has no score. 100 would claim it was
    # examined and found clean; a penalty would invent a defect. Neither is true.
    blind = {entry["dimension"] for entry in not_assessed}
    dim_scores = {
        d: (None if d in blind else max(0, 100 - p)) for d, p in dim_penalty.items()
    }
    severity_rank = {"critical": 0, "high": 1, "medium": 2, "low": 3}
    findings_sorted = sorted(findings, key=lambda f: severity_rank[f["severity"]])
    return {
        "health_score": health,
        # The overall score covers the checks that ran. `not_assessed` names the
        # rest, and `source` says why, so a reader is never left to infer that a
        # number this narrow described the live site.
        "assessed_dimensions": sorted(d for d in _DIMENSIONS if d not in blind),
        "not_assessed": not_assessed,
        "dimension_scores": dim_scores,
        "summary": {**counts, "total": len(findings)},
        "findings": findings_sorted,
        "meta": {
            "url": page.get("url"),
            "final_url": page.get("final_url"),
            "fetched_at": site.get("fetched_at") or page.get("fetched_at"),
            "origin": site.get("origin"),
            "source": page.get("source") or site.get("source") or "fetch",
        },
    }


def _load(path: str | None) -> dict:
    raw = sys.stdin.read() if not path or path == "-" else open(path, encoding="utf-8").read()
    return json.loads(raw)


def main(argv):
    ap = argparse.ArgumentParser(prog="seo-tech-audit")
    ap.add_argument("--input", default=None, help="seo-crawl JSON file (default: stdin)")
    ap.add_argument("--out", default=None, help="also write the audit JSON here")
    args = ap.parse_args(argv)
    result = {"ok": True, "data": audit(_load(args.input))}
    if args.out:
        with open(args.out, "w", encoding="utf-8") as fh:
            json.dump(result, fh, ensure_ascii=False)
    return result


if __name__ == "__main__":
    try:
        out = main(sys.argv[1:])
    except (ValueError, OSError, json.JSONDecodeError) as e:
        print(json.dumps({"ok": False, "error": str(e)}), file=sys.stderr)
        sys.exit(1)
    print(json.dumps(out, ensure_ascii=False))
