#!/usr/bin/env python3
"""Bounded SEO/GEO diagnosis orchestrator."""

from __future__ import annotations

import argparse
import hashlib
import html
import json
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path, PurePosixPath, PureWindowsPath
from typing import Optional
from urllib.parse import urlsplit

from report import build_page_evidence


SKILLS_ROOT = Path(__file__).resolve().parents[2]
MAX_SAMPLE_URLS = 5
CONSOLE_FLAGS = ("--gsc", "--gsc-pages", "--bing", "--bing-pages")
# Per sampled page, the most severe findings shown with their evidence; every
# finding id still counts toward the lines shared across pages.
MAX_SAMPLE_FINDINGS = 10
MAX_SAMPLE_EVIDENCE_CHARS = 100
# The link check bounds itself (seo-crawl: 10 s per request, 40 s in all);
# this only stops a hung process.
LINK_CHECK_PROCESS_TIMEOUT = 60
_SEVERITY_RANK = {"critical": 0, "high": 1, "medium": 2, "low": 3}
# Cross-page comparison of the root page and the audited samples. Two URLs
# serve the same page when their titles match and their visible text is
# identical and at least this long; a shorter text (a script-rendered shell,
# a notice) does not identify a page.
MIN_SAME_PAGE_WORDS = 50
MAX_DUPLICATE_GROUPS = 3
MAX_DUPLICATE_VALUE_CHARS = 100
# The representative links the root and the samples do not cover are fetched
# once each (the request their status check would make) for a page-level
# check: these seo-tech-audit findings about indexing, title, description and
# H1, no GEO score. Bounded like the link check: 10 s per request, 4 at a
# time, and a page starts only while its whole process timeout fits in the
# budget; a page not fetched gets the status-only check.
PAGE_CHECK_FINDINGS = frozenset((
    "noindex", "canonical_elsewhere",
    "title_missing", "meta_desc_missing", "meta_desc_repeats_title",
    "h1_missing", "h1_empty", "h1_multiple", "h1_repeated_text",
))
PAGE_CHECK_REQUEST_TIMEOUT = 10
PAGE_CHECK_PROCESS_TIMEOUT = 30
PAGE_CHECK_BUDGET = 40.0
PAGE_CHECK_WORKERS = 4
# Zero-width characters (a heading's permalink anchor, a BOM) count as spaces.
_ZERO_WIDTH = dict.fromkeys(map(ord, "\u200b\u200c\u200d\u2060\ufeff"), " ")
# (fact, finding id, dimension, title, what the evidence calls it, fix, leading indicator, failure criterion)
_DUPLICATE_FIELDS = (
    ("title", "duplicate_title", "content_meta", "Same title on different pages", "title",
     "Give each page a title that names its own topic; keep a shared site name to a suffix at most.",
     "each recrawled page has its own title", "recrawl still shows one title on several pages"),
    ("meta_description", "duplicate_meta_description", "content_meta", "Same meta description on different pages",
     "meta description",
     "Write a description for each page that summarizes that page; a site-wide default describes none of them.",
     "each recrawled page has its own description", "recrawl still shows one description on several pages"),
    ("h1s", "duplicate_h1", "structure", "Same H1 on different pages", "H1",
     "Make each page's H1 name that page's topic; a logo or the site name belongs outside the H1.",
     "each recrawled page has its own H1", "recrawl still shows one H1 on several pages"),
)


def _relative_out_dir(raw: str) -> Path:
    path = Path(raw)
    posix_path = PurePosixPath(raw)
    windows_path = PureWindowsPath(raw)
    if (
        not raw
        or posix_path.anchor
        or windows_path.anchor
        or ".." in posix_path.parts
        or ".." in windows_path.parts
    ):
        raise ValueError("--out-dir must be a workspace-relative path")
    return path


def _sample_urls(values: list[str]) -> list[str]:
    result = []
    for value in values:
        parsed = urlsplit(value)
        if parsed.scheme not in ("http", "https") or not parsed.netloc:
            raise ValueError("--sample-url values must be absolute http(s) URLs")
        if value not in result:
            result.append(value)
        if len(result) > MAX_SAMPLE_URLS:
            raise ValueError("at most {} distinct --sample-url values are allowed".format(MAX_SAMPLE_URLS))
    return result


def _import_from(skill: str, script: str):
    scripts = str(_script_path(skill, script).parent)
    if scripts not in sys.path:
        sys.path.insert(0, scripts)
    return __import__(script)


def _page_key(url: str) -> str:
    """Identity of a page URL: no fragment, trailing slash or the tracking
    parameters seo-tech-audit already ignores when it compares URLs."""
    parts = urlsplit(url or "")
    tracking = _import_from("seo-tech-audit", "audit")._TRACKING_PARAM
    query = "&".join(pair for pair in parts.query.split("&")
                     if pair and not tracking.match(pair.split("=", 1)[0]))
    return "{}://{}{}{}".format(parts.scheme.lower(), (parts.hostname or "").lower(),
                                parts.path.rstrip("/") or "/", "?" + query if query else "")


def _root_keys(crawl_obj: dict) -> set[str]:
    """The root crawl's page under every URL it was reached by."""
    page = (_data(crawl_obj).get("pages") or [{}])[0]
    return {_page_key(page.get(key) or "") for key in ("url", "final_url", "requested_url") if page.get(key)}


def _section_spread(links: list[str]) -> list[str]:
    """The links reordered so that consecutive ones come from different site
    sections: round-robin over the first path segment, each section keeping
    its own order. A leading segment every link shares (a locale prefix such
    as /jp/) is skipped, so sections are the level below it."""
    paths = [[segment for segment in urlsplit(link).path.lower().split("/") if segment] for link in links]
    depth = 0
    while (sum(1 for path in paths if len(path) > depth + 1) >= 2
           and len({path[depth] for path in paths if len(path) > depth}) == 1):
        depth += 1
    sections: dict[str, list[str]] = {}
    for link, path in zip(links, paths):
        sections.setdefault(path[depth] if len(path) > depth else "", []).append(link)
    spread, queues = [], list(sections.values())
    while queues:
        spread.extend(queue.pop(0) for queue in queues)
        queues = [queue for queue in queues if queue]
    return spread


def _representative_samples(crawl_obj: dict) -> list[str]:
    """Sample candidates among seo-crawl's representative links, spread over
    site sections, without the page itself or a second URL for a page already
    listed. `_run_samples` audits the first MAX_SAMPLE_URLS distinct pages
    among them. A local-file crawl has no live site behind its links, so it
    samples nothing."""
    data = _data(crawl_obj)
    page = (data.get("pages") or [{}])[0]
    if "file" in (page.get("source"), (data.get("site") or {}).get("source")):
        return []
    representative_internal_links = _import_from("seo-crawl", "crawl").representative_internal_links
    seen = _root_keys(crawl_obj)
    picks = []
    for link in representative_internal_links(page.get("internal_links") or []):
        key = _page_key(link)
        if key not in seen and urlsplit(link).scheme in ("http", "https"):
            seen.add(key)
            picks.append(link)
    return _section_spread(picks)


def _script_path(skill: str, script: str) -> Path:
    path = SKILLS_ROOT / skill / "scripts" / "{}.py".format(script)
    if not path.is_file():
        raise ValueError("missing private skill script: {}/{}".format(skill, script))
    return path


def _run_script(skill: str, script: str, args: list[str], *, timeout: int = 90) -> dict:
    completed = subprocess.run(
        [sys.executable, str(_script_path(skill, script))] + args,
        check=False,
        capture_output=True,
        text=True,
        timeout=timeout,
    )
    stream = completed.stdout if completed.returncode == 0 else completed.stderr
    line = next((item for item in reversed(stream.splitlines()) if item.strip()), "")
    try:
        payload = json.loads(line) if line else {}
    except json.JSONDecodeError:
        payload = {}
    if completed.returncode != 0 or payload.get("ok") is False:
        error = payload.get("error") or "script exited {}".format(completed.returncode)
        raise RuntimeError("{} failed: {}".format(skill, error))
    return payload


def _data(payload: dict) -> dict:
    value = payload.get("data", payload)
    return value if isinstance(value, dict) else {}


def _unreadable_console_exports(console: dict) -> dict:
    """Why each supplied console export cannot be read, read the way the
    opportunity step reads it. An unreadable export costs only its own
    rows: the page diagnosis still runs and names it in `console_error`."""
    scripts = str(_script_path("seo-opportunity", "opportunity").parent)
    if scripts not in sys.path:
        sys.path.insert(0, scripts)
    from opportunity import load_input
    errors = {}
    for flag, path in console.items():
        if not path:
            continue
        try:
            load_input(flag, path)
        except ValueError as exc:
            errors[flag] = str(exc)
    return errors


def _run_root(crawl_path: Path, out_dir: Path, include_cwv: bool,
              console: Optional[dict] = None) -> tuple[dict, Optional[str]]:
    outputs = {
        "tech": out_dir / "tech.json",
        "content": out_dir / "content.json",
        "schema": out_dir / "schema.json",
        "geo": out_dir / "geo.json",
        "opportunities": out_dir / "opportunities.json",
    }
    _run_script("seo-tech-audit", "audit", ["--input", str(crawl_path), "--out", str(outputs["tech"])])
    _run_script("seo-content", "content", ["--input", str(crawl_path), "--out", str(outputs["content"])])
    _run_script(
        "seo-schema",
        "schema",
        ["--op", "validate", "--input", str(crawl_path), "--out", str(outputs["schema"])],
    )
    _run_script("geo-score", "geo_score", ["--input", str(crawl_path), "--out", str(outputs["geo"])])
    console_args = [item for flag, path in (console or {}).items() if path for item in (flag, path)]
    _run_script(
        "seo-opportunity",
        "opportunity",
        ["--crawl", str(crawl_path), *console_args, "--out", str(outputs["opportunities"])],
    )

    cwv_error = None
    cwv_path = out_dir / "cwv.json"
    if include_cwv:
        with crawl_path.open(encoding="utf-8") as handle:
            crawl = _data(json.load(handle))
        page = (crawl.get("pages") or [{}])[0]
        url = page.get("url") or page.get("final_url")
        if url:
            try:
                _run_script("seo-cwv", "cwv", [url, "--out", str(cwv_path)], timeout=120)
                outputs["cwv"] = cwv_path
            except (RuntimeError, subprocess.TimeoutExpired) as exc:
                cwv_error = str(exc)
    return outputs, cwv_error


def _crawled_final_url(crawl_path: Path) -> Optional[str]:
    """Where a sample crawl landed after redirects; None when unreadable, so
    the audit steps report that failure as before."""
    try:
        with crawl_path.open(encoding="utf-8") as handle:
            page = (_data(json.load(handle)).get("pages") or [{}])[0]
    except (OSError, ValueError, AttributeError, LookupError, TypeError):
        return None
    if not isinstance(page, dict):
        return None
    return page.get("final_url") or page.get("url")


def _discard_sample(page_dir: Path, crawl_path: Path) -> None:
    """Remove a dropped duplicate's crawl, so no record of it stays behind."""
    try:
        crawl_path.unlink()
        page_dir.rmdir()
    except OSError:
        pass


def _run_samples(urls: list[str], out_dir: Path, limit: Optional[int] = None,
                 audited: set[str] = frozenset()) -> list[dict]:
    """Audit the sample pages in order. Explicit pages (no `limit`) are all
    audited as given. Representative candidates stop at `limit` audited
    pages; a candidate that is, or redirects to, a page in `audited` (the
    root page) or an already audited sample is dropped for the next one."""
    rows = []
    seen = set(audited)
    for url in urls:
        if limit is not None:
            if len(rows) >= limit:
                break
            if _page_key(url) in seen:
                continue
        page_dir = out_dir / "page-{}".format(len(rows) + 1)
        page_dir.mkdir(parents=True, exist_ok=True)
        crawl_path = page_dir / "crawl.json"
        tech_path = page_dir / "tech.json"
        geo_path = page_dir / "geo.json"
        try:
            _run_script("seo-crawl", "crawl", [url, "--out", str(crawl_path)])
            if limit is not None:
                final = _page_key(_crawled_final_url(crawl_path) or url)
                if final in seen:
                    _discard_sample(page_dir, crawl_path)
                    continue
                seen.update((final, _page_key(url)))
            _run_script("seo-tech-audit", "audit", ["--input", str(crawl_path), "--out", str(tech_path)])
            _run_script("geo-score", "geo_score", ["--input", str(crawl_path), "--out", str(geo_path)])
            with crawl_path.open(encoding="utf-8") as handle:
                crawl = json.load(handle)
                page = (_data(crawl).get("pages") or [{}])[0]
            with tech_path.open(encoding="utf-8") as handle:
                tech = _data(json.load(handle))
            with geo_path.open(encoding="utf-8") as handle:
                geo = _data(json.load(handle))
            findings = [f for f in tech.get("findings") or [] if isinstance(f, dict)]
            row = {
                "url": url,
                "status_code": page.get("status_code"),
                "title": page.get("title"),
                "health_score": tech.get("health_score"),
                "geo_score": geo.get("geo_score"),
                "critical": (tech.get("summary") or {}).get("critical", 0),
                "high": (tech.get("summary") or {}).get("high", 0),
                "ok": True,
                # Every finding's id and severity for the page matrix; the
                # most severe ones with title and evidence for the plan table
                # (main() drops these details once the plan is rendered).
                "findings": [{"id": str(f.get("id", "")), "severity": str(f.get("severity", ""))} for f in findings],
                "finding_details": [_finding_detail(f) for f in findings[:MAX_SAMPLE_FINDINGS]],
            }
            evidence = build_page_evidence(crawl)
            if evidence is not None:
                row['page_evidence'] = evidence
            # For the cross-page comparison; main() drops it from the output.
            row["cross_page_facts"] = _cross_page_facts(page)
            rows.append(row)
        except (RuntimeError, subprocess.TimeoutExpired) as exc:
            rows.append({"url": url, "ok": False, "error": str(exc)})
    return rows


def _finding_detail(finding: dict) -> dict:
    """A sampled page's finding for the plan table: id, severity, title and
    bounded evidence. The full finding stays in the page's audit file."""
    evidence = " ".join(str(finding.get("evidence") or "").split())
    if len(evidence) > MAX_SAMPLE_EVIDENCE_CHARS:
        evidence = evidence[:MAX_SAMPLE_EVIDENCE_CHARS - 1] + "…"
    return {"id": str(finding.get("id", "")), "severity": str(finding.get("severity", "")),
            "title": str(finding.get("title", "")), "evidence": evidence}


def _audited_keys(crawl_obj: dict, rows: list[dict]) -> set[str]:
    """The root page and every sampled page, under its requested and final URL."""
    keys = set(_root_keys(crawl_obj))
    for row in rows:
        if isinstance(row, dict):
            for url in (row.get("url"), (row.get("page_evidence") or {}).get("url")):
                if url:
                    keys.add(_page_key(url))
    return keys


def _page_check_links(crawl_obj: dict, rows: list[dict]) -> list[str]:
    """The representative links the link check covers that neither the root
    nor a sample audit fetched, one URL per page. None for a local-file crawl."""
    data = _data(crawl_obj)
    page = (data.get("pages") or [{}])[0]
    if "file" in (page.get("source"), (data.get("site") or {}).get("source")):
        return []
    crawl_script = _import_from("seo-crawl", "crawl")
    links = crawl_script.representative_internal_links(page.get("internal_links") or [])[:crawl_script.LINK_CHECK_MAX_URLS]
    seen, picks = _audited_keys(crawl_obj, rows), []
    for link in links:
        key = _page_key(link)
        if key not in seen and urlsplit(link).scheme in ("http", "https"):
            seen.add(key)
            picks.append(link)
    return picks


def _discard_page_check(page_dir: Path) -> None:
    """Remove a page check's records, so none stays behind for a page that was
    not checked here."""
    for name in ("crawl.json", "tech.json"):
        try:
            (page_dir / name).unlink()
        except OSError:
            pass
    try:
        page_dir.rmdir()
    except OSError:
        pass


def _page_check(url: str, page_dir: Path, audited: set[str]) -> dict:
    """Fetch one page (no robots.txt) and keep its page-level findings. A page
    that lands on an audited page, or answers outside 2xx, is not checked
    further; its status still serves the link check."""
    crawl_path, tech_path = page_dir / "crawl.json", page_dir / "tech.json"
    page_dir.mkdir(parents=True, exist_ok=True)
    try:
        _run_script("seo-crawl", "crawl", [url, "--out", str(crawl_path), "--no-robots",
                                           "--timeout", str(PAGE_CHECK_REQUEST_TIMEOUT)],
                    timeout=PAGE_CHECK_PROCESS_TIMEOUT)
    except (RuntimeError, subprocess.TimeoutExpired):
        _discard_page_check(page_dir)
        return {"url": url, "ok": False}
    page = (_read_data(crawl_path).get("pages") or [None])[0]
    status = page.get("status_code") if isinstance(page, dict) else None
    if type(status) is not int:
        _discard_page_check(page_dir)
        return {"url": url, "ok": False}
    row = {"url": url, "ok": True, "status_code": status, "final_url": page.get("final_url") or page.get("url") or url}
    if _page_key(row["final_url"]) in audited:
        _discard_page_check(page_dir)
        return {**row, "same_page_as_audited": True}
    if not 200 <= status < 300:
        return row
    try:
        _run_script("seo-tech-audit", "audit", ["--input", str(crawl_path), "--out", str(tech_path)])
    except (RuntimeError, subprocess.TimeoutExpired):
        return {**row, "audit_failed": True}
    findings = [f for f in _read_data(tech_path).get("findings") or []
                if isinstance(f, dict) and f.get("id") in PAGE_CHECK_FINDINGS]
    findings.sort(key=lambda f: _SEVERITY_RANK.get(f.get("severity"), 9))
    row["findings"] = [{"id": str(f.get("id", "")), "severity": str(f.get("severity", ""))} for f in findings]
    # For the plan and the cross-page comparison; main() drops them after.
    row["finding_details"] = [_finding_detail(f) for f in findings[:MAX_SAMPLE_FINDINGS]]
    row["cross_page_facts"] = _cross_page_facts(page)
    return row


def _page_checks(crawl_obj: dict, rows: list[dict], out_dir: Path) -> list[dict]:
    """Page-level checks of the representative links the audits did not cover,
    in link order. Pages are fetched concurrently within PAGE_CHECK_BUDGET; a
    page not started in time or not fetched has `ok` false and gets the
    status-only link check. Of two links landing on one page, the first keeps
    the check."""
    links = _page_check_links(crawl_obj, rows)
    if not links:
        return []
    audited = _audited_keys(crawl_obj, rows)
    deadline = time.monotonic() + PAGE_CHECK_BUDGET

    def one(item):
        index, url = item
        if time.monotonic() + PAGE_CHECK_PROCESS_TIMEOUT > deadline:
            return {"url": url, "ok": False}
        return _page_check(url, out_dir / "page-check-{}".format(index + 1), audited)

    with ThreadPoolExecutor(max_workers=min(PAGE_CHECK_WORKERS, len(links))) as pool:
        checks = list(pool.map(one, enumerate(links)))
    seen = set(audited)
    for index, row in enumerate(checks):
        if row.get("ok") is not True or row.get("same_page_as_audited"):
            continue
        final = _page_key(row["final_url"])
        if final in seen:
            _discard_page_check(out_dir / "page-check-{}".format(index + 1))
            for key in ("findings", "finding_details", "cross_page_facts", "audit_failed"):
                row.pop(key, None)
            row["same_page_as_audited"] = True
        seen.update((final, _page_key(row["url"])))
    return checks


def _finding_ids(audit_path) -> set[str]:
    """Finding ids of an audit file; empty when it cannot be read."""
    try:
        with Path(audit_path).open(encoding="utf-8") as handle:
            findings = _data(json.load(handle)).get("findings") or []
    except (OSError, ValueError, TypeError, AttributeError):
        return set()
    return {str(f.get("id")) for f in findings if isinstance(f, dict) and f.get("id")}


def _read_data(path) -> dict:
    """The data object of a JSON output file; empty when it cannot be read."""
    try:
        with Path(path).open(encoding="utf-8") as handle:
            return _data(json.load(handle))
    except (OSError, ValueError, TypeError, AttributeError):
        return {}


def _root_row(crawl_obj: dict, outputs: dict) -> Optional[dict]:
    """The root page's line for the sampled-page table, scored like the
    samples (seo-tech-audit health and GEO score), so the root page and the
    samples compare on one scale. The plan's headline health score also
    counts the root's content, schema, performance, link and cross-page
    findings."""
    page = (_data(crawl_obj).get("pages") or [None])[0]
    if not isinstance(page, dict) or not (page.get("requested_url") or page.get("url")):
        return None
    tech = _read_data(outputs.get("tech"))
    geo = _read_data(outputs.get("geo"))
    summary = tech.get("summary") if isinstance(tech.get("summary"), dict) else {}
    return {"url": page.get("requested_url") or page.get("url"), "ok": True,
            "status_code": page.get("status_code"), "health_score": tech.get("health_score"),
            "geo_score": geo.get("geo_score"), "critical": summary.get("critical"), "high": summary.get("high"),
            "page_evidence": {"url": page.get("final_url") or page.get("url")}}


def _shared_sample_findings(rows: list[dict], root_ids: set[str] = frozenset()) -> list[dict]:
    """Findings that recur across completed samples: id, title, highest
    severity seen, on how many of the completed samples, and whether the root
    page has it too. Needs at least two completed samples."""
    done = [row for row in rows if row.get("ok") is True and isinstance(row.get("findings"), list)]
    if len(done) < 2:
        return []
    pages: dict[str, int] = {}
    severity: dict[str, str] = {}
    titles: dict[str, str] = {}
    for row in done:
        for finding in row["findings"]:
            fid, level = finding.get("id"), finding.get("severity")
            if fid and _SEVERITY_RANK.get(level, 9) < _SEVERITY_RANK.get(severity.get(fid), 9):
                severity[fid] = level
        for fid in dict.fromkeys(finding.get("id") for finding in row["findings"]):
            if fid:
                pages[fid] = pages.get(fid, 0) + 1
        for finding in row.get("finding_details") or []:
            titles.setdefault(finding["id"], finding["title"])
    shared = [{"id": fid, "title": titles.get(fid), "severity": severity.get(fid),
               "pages": count, "of": len(done), "root": fid in root_ids}
              for fid, count in pages.items() if count >= 2]
    shared.sort(key=lambda item: (-item["pages"], _SEVERITY_RANK.get(item["severity"], 9), item["id"]))
    return shared


def _spaced(value) -> str:
    return " ".join(str(value or "").translate(_ZERO_WIDTH).split())


def _cross_page_facts(page) -> Optional[dict]:
    """What the cross-page comparison needs of one crawled page: its final
    URL, canonical, title, description, H1s (spacing normalized) and a digest
    of its visible text. None for a page that is not an indexable 2xx answer:
    error pages and noindex pages do not compete in search results."""
    if not isinstance(page, dict):
        return None
    status, url = page.get("status_code"), page.get("final_url") or page.get("url")
    if type(status) is not int or not 200 <= status < 300 or page.get("noindex") or not isinstance(url, str) or not url:
        return None
    words = page.get("word_count")
    text = _spaced(page.get("text_sample"))
    canonical = page.get("canonical")
    return {
        "url": url,
        "canonical": canonical if isinstance(canonical, str) and canonical.strip() else None,
        "title": _spaced(page.get("title")),
        "meta_description": _spaced(page.get("meta_description")),
        "h1s": [_spaced(text) for text in page.get("h1s") or [] if isinstance(text, str)],
        "body": (hashlib.sha256(text.casefold().encode("utf-8")).hexdigest()
                 if type(words) is int and words >= MIN_SAME_PAGE_WORDS else None),
    }


def _url_list(urls: list[str]) -> str:
    return urls[0] if len(urls) == 1 else "{} and {}".format(", ".join(urls[:-1]), urls[-1])


def _cross_page_findings(facts: list) -> list[dict]:
    """Findings from comparing the audited pages (root first): the same title,
    meta description or H1 on different pages, one finding per field naming
    the pages, and one page answering at a second URL. URLs that are one page
    (the same final URL, one canonical target, or a canonical to the other)
    count once; two URLs serving the same page without such a canonical are
    reported as a second URL, not as pages with duplicate content."""
    pages = [item for item in facts if isinstance(item, dict)]
    if len(pages) < 2:
        return []
    keys = [_page_key(page["url"]) for page in pages]
    canonicals = [_page_key(page["canonical"]) if page.get("canonical") else None for page in pages]
    identity = list(range(len(pages)))
    served_twice = list(range(len(pages)))

    def root_of(parents, index):
        while parents[index] != index:
            parents[index] = parents[parents[index]]
            index = parents[index]
        return index

    def join(parents, a, b):
        parents[root_of(parents, b)] = root_of(parents, a)

    for a in range(len(pages)):
        for b in range(a + 1, len(pages)):
            one_page = (keys[a] == keys[b] or (canonicals[a] is not None and canonicals[a] in (canonicals[b], keys[b]))
                        or (canonicals[b] is not None and canonicals[b] == keys[a]))
            same_body = (pages[a]["body"] is not None and pages[a]["body"] == pages[b]["body"]
                         and pages[a]["title"].casefold() == pages[b]["title"].casefold())
            if one_page or same_body:
                join(identity, a, b)
            if same_body and not one_page:
                join(served_twice, a, b)

    findings = []
    copies: dict[int, list[int]] = {}
    for index in range(len(pages)):
        copies.setdefault(root_of(served_twice, index), []).append(index)
    groups = [members for members in copies.values() if len(members) >= 2]
    if groups:
        described = []
        for members in groups[:MAX_DUPLICATE_GROUPS]:
            declared = ["{} → {}".format(pages[i]["url"], pages[i]["canonical"]) for i in members if pages[i]["canonical"]]
            described.append("{} answer with the same page (the same title and visible text); {}".format(
                _url_list([pages[i]["url"] for i in members]),
                "canonical: " + "; ".join(declared) if declared
                else "neither declares a canonical" if len(members) == 2 else "none of them declares a canonical"))
        if len(groups) > MAX_DUPLICATE_GROUPS:
            described.append("+{} more groups".format(len(groups) - MAX_DUPLICATE_GROUPS))
        findings.append({
            "id": "duplicate_page_url", "dimension": "indexability", "severity": "medium",
            "title": "The same page answers at more than one URL", "evidence": " | ".join(described),
            "recommendation": "Choose one URL for the page: redirect the other URLs to it (301) or declare it as the "
                              "canonical on every copy, and link only to it. Do not rewrite one copy's title to tell them apart.",
            "leading_indicator": "on recrawl each extra URL redirects to the chosen URL or declares it as canonical",
            "failure_criterion": "an extra URL still answers with the page without pointing to the chosen URL",
            "data_tier": "Measured",
        })

    for field, fid, dimension, title, label, fix, lead, fail in _DUPLICATE_FIELDS:
        shared: dict[str, dict] = {}
        for index, page in enumerate(pages):
            values = page[field] if field == "h1s" else [page[field]]
            for key, shown in {value.casefold(): value for value in values if value}.items():
                group = shared.setdefault(key, {"shown": shown, "pages": [], "urls": []})
                if root_of(identity, index) not in group["pages"]:
                    group["pages"].append(root_of(identity, index))
                    group["urls"].append(page["url"])
        repeated = [group for group in shared.values() if len(group["pages"]) >= 2]
        if not repeated:
            continue

        def shown(group):
            value = group["shown"]
            return repr(value if len(value) <= MAX_DUPLICATE_VALUE_CHARS else value[:MAX_DUPLICATE_VALUE_CHARS - 1] + "…")

        if len(repeated) == 1:
            evidence = "{} pages share the {} {}: {}".format(
                len(repeated[0]["urls"]), label, shown(repeated[0]), ", ".join(repeated[0]["urls"]))
        else:
            evidence = "{} groups of pages share a {}: {}".format(len(repeated), label, "; ".join(
                "{} on {}".format(shown(group), ", ".join(group["urls"])) for group in repeated[:MAX_DUPLICATE_GROUPS]))
            if len(repeated) > MAX_DUPLICATE_GROUPS:
                evidence += "; +{} more groups".format(len(repeated) - MAX_DUPLICATE_GROUPS)
        findings.append({"id": fid, "dimension": dimension, "severity": "medium", "title": title,
                         "evidence": evidence, "recommendation": fix, "leading_indicator": lead,
                         "failure_criterion": fail, "data_tier": "Measured"})
    return findings


def _observed_link(url: str, status, source: str) -> dict:
    """A representative link whose status an audit above already observed."""
    if type(status) is not int:
        return {"url": url, "result": "not_checked", "status": None, "detail": "status not observed", "source": source}
    result = "not_checked" if status == 429 else "broken" if status >= 400 else "ok"
    return {"url": url, "result": result, "status": status, "detail": "HTTP {}".format(status), "source": source}


def _link_check(crawl_obj: dict, rows: list[dict], page_checks: list[dict] = ()) -> Optional[dict]:
    """Status of the representative internal links seo-crawl lists for the
    root page. A status the root crawl, a sample audit or a page check already
    observed is reused; seo-crawl requests the rest once, bounded (HEAD, GET
    to confirm an error). None for a local-file crawl, which has no live site
    behind it."""
    data = _data(crawl_obj)
    page = (data.get("pages") or [{}])[0]
    if "file" in (page.get("source"), (data.get("site") or {}).get("source")):
        return None
    crawl_script = _import_from("seo-crawl", "crawl")
    links = crawl_script.representative_internal_links(page.get("internal_links") or [])[:crawl_script.LINK_CHECK_MAX_URLS]
    root_keys = _root_keys(crawl_obj)
    sampled = {row["url"]: row for row in rows if isinstance(row, dict) and row.get("url")}
    fetched = {row["url"]: row for row in page_checks if isinstance(row, dict) and row.get("ok") is True}
    results: list = [None] * len(links)
    pending = []
    for index, link in enumerate(links):
        if _page_key(link) in root_keys:
            results[index] = _observed_link(link, page.get("status_code"), "root")
        elif link in sampled:
            row = sampled[link]
            results[index] = (_observed_link(link, row.get("status_code"), "sample") if row.get("ok") is True else
                              {"url": link, "result": "not_checked", "status": None,
                               "detail": "the sample audit of this page failed", "source": "sample"})
        elif link in fetched:
            results[index] = _observed_link(link, fetched[link].get("status_code"), "page_check")
        else:
            pending.append(index)
    requests = 0
    if pending:
        checked, requests = {}, None
        try:
            payload = _run_script("seo-crawl", "crawl", [item for index in pending for item in ("--check-link", links[index])],
                                  timeout=LINK_CHECK_PROCESS_TIMEOUT)
            checked = {row["url"]: row for row in payload.get("links") or [] if isinstance(row, dict) and row.get("url")}
            requests = payload.get("requests") if type(payload.get("requests")) is int else None
        except (RuntimeError, subprocess.TimeoutExpired):
            pass
        for index in pending:
            row = checked.get(links[index]) or {}
            if row.get("result") in ("ok", "broken", "not_checked"):
                status = row.get("status")
                results[index] = {"url": links[index], "result": row["result"],
                                  "status": status if type(status) is int else None,
                                  "detail": str(row.get("detail") or "")[:200], "source": "request"}
            else:
                results[index] = {"url": links[index], "result": "not_checked", "status": None,
                                  "detail": "the link check did not finish", "source": "request"}
    count = lambda result: sum(1 for row in results if row["result"] == result)  # noqa: E731
    return {"total": len(results), "reachable": count("ok"), "broken": count("broken"),
            "not_checked": count("not_checked"), "requests": requests,
            "reused": sum(1 for row in results if row["source"] != "request"), "links": results}


def _broken_link_finding(link_check: Optional[dict]) -> Optional[dict]:
    """One crawlability finding naming each broken representative link."""
    broken = [row for row in (link_check or {}).get("links") or [] if row.get("result") == "broken"]
    if not broken:
        return None
    checked = link_check["reachable"] + link_check["broken"]
    listed = "; ".join("{} → {}".format(row["url"], row["detail"]) for row in broken[:5])
    if len(broken) > 5:
        listed += "; +{} more".format(len(broken) - 5)
    return {
        "id": "internal_links_broken", "dimension": "crawlability", "severity": "medium",
        "title": "Internal links return errors",
        "evidence": "{} of {} checked representative internal links failed: {}".format(len(broken), checked, listed),
        "recommendation": "Correct each link's URL or restore the page it points to; link to the final URL directly.",
        "leading_indicator": "every rechecked link answers without an error",
        "failure_criterion": "a recheck still gets an error for these links",
        "data_tier": "Measured",
    }


def _md_cell(text: str) -> str:
    """Keep untrusted page text from breaking a table or becoming markup."""
    return html.escape(text).translate(str.maketrans({
        ch: "&#{};".format(ord(ch)) for ch in "|\\`[]*_~\r\n"
    }))


def _sample_scope_md(rows: list[dict], shared: Optional[list] = None, link_check: Optional[dict] = None,
                     root: Optional[dict] = None, page_checks: list[dict] = ()) -> str:
    """Render only the actual sample outcomes, never discovered-link inventory:
    the page matrix (the root page first, when given), each sampled page's
    findings, the findings several sampled pages share, the page-level checks
    of the other representative links, and the links whose status this run
    checked."""
    lines = ["## Sampled page audit", "",
             "The root audit above, the completed samples and the page-level checks below define this run's audit scope. "
             "Discovered links outside that scope are not audited. A completed audit does not imply HTTP success or indexability.", ""]
    if not rows:
        return "\n".join(lines + ["No additional pages were audited.", ""] + _page_check_md(page_checks)
                         + _link_check_md(link_check))

    url_cell = _md_cell

    def observed(value, unavailable="—"):
        return str(value) if type(value) is int else unavailable

    lines += ["| Requested URL | Audit result | HTTP status (final response) | Tech health | GEO score | Critical / High |",
              "| --- | --- | --- | --- | --- | --- |"]
    for row in ([root] if root else []) + rows:
        url = url_cell(row["url"]) + (" (root page)" if row is root else "")
        if row.get("ok") is not True:
            lines.append("| {} | Failed | Not available | — | — | — |".format(url))
            continue
        final_url = (row.get("page_evidence") or {}).get("url")
        if final_url and final_url != row["url"]:
            url += " (final: {})".format(url_cell(final_url))
        lines.append("| {} | Completed | {} | {} | {} | {} / {} |".format(
            url, observed(row.get("status_code"), "Not observed"),
            observed(row.get("health_score")), observed(row.get("geo_score")),
            observed(row.get("critical")), observed(row.get("high"))))
    audited = [row for row in rows if row.get("ok") is True and isinstance(row.get("findings"), list)]
    if audited:
        lines += ["", "### Findings on sampled pages", "",
                  "| Page | Severity | Finding | Evidence |", "| --- | --- | --- | --- |"]
        for row in audited:
            page = url_cell(row["url"])
            details = row.get("finding_details") or []
            if not row["findings"]:
                lines.append("| {} | — | No technical findings | — |".format(page))
            for index, finding in enumerate(details):
                lines.append("| {} | {} | {} | {} |".format(
                    page if index == 0 else "", url_cell(finding["severity"]), url_cell(finding["title"]),
                    url_cell(finding["evidence"]) or "—"))
            omitted = len(row["findings"]) - len(details)
            if omitted > 0:
                lines.append("| {} | — | +{} lower-severity findings not listed | — |".format(
                    "" if details else page, omitted))
    if len(audited) >= 2:
        lines += ["", "### Findings shared across sampled pages", ""]
        for item in shared or []:
            label = ("{} ({}, `{}`)".format(item["title"], item["severity"], item["id"])
                     if item.get("title") else "`{}`".format(item["id"]))
            lines.append("- {} of {} sampled pages: {}{}".format(
                item["pages"], item["of"], label, "; also on the root page" if item.get("root") else ""))
        if not shared:
            lines.append("- No finding appears on more than one sampled page.")
    return "\n".join(lines + [""] + _page_check_md(page_checks) + _link_check_md(link_check))


def _page_check_md(page_checks: list[dict]) -> list[str]:
    """What the page-level check of the other representative links found:
    counts, then the findings of each page that has any. Pages without
    findings are counted, not listed."""
    if not page_checks:
        return []
    listed = [row for row in page_checks if row.get("findings")]
    counts = [
        (len(listed), "with findings"),
        (sum(1 for row in page_checks if row.get("findings") == []), "without"),
        (sum(1 for row in page_checks if row.get("same_page_as_audited")), "landed on a page audited above"),
        (sum(1 for row in page_checks if row.get("ok") is True and not row.get("same_page_as_audited")
             and "findings" not in row and not row.get("audit_failed")), "answered with an error status"),
        (sum(1 for row in page_checks if row.get("ok") is not True or row.get("audit_failed")), "could not be checked"),
    ]
    told = ", ".join("{} {}".format(count, label) for index, (count, label) in enumerate(counts) if count or index < 2)
    lines = ["### Other representative pages", "",
             "- {} more representative pages were fetched once each for a page-level check of indexing, title, description "
             "and H1 (no GEO score): {}.".format(len(page_checks), told)]
    if listed:
        lines += ["", "| Page | Severity | Finding | Evidence |", "| --- | --- | --- | --- |"]
        for row in listed:
            page = _md_cell(row["url"])
            if row.get("final_url") and _page_key(row["final_url"]) != _page_key(row["url"]):
                page += " (final: {})".format(_md_cell(row["final_url"]))
            details = row.get("finding_details") or []
            for index, finding in enumerate(details):
                lines.append("| {} | {} | {} | {} |".format(
                    page if index == 0 else "", _md_cell(finding["severity"]), _md_cell(finding["title"]),
                    _md_cell(finding["evidence"]) or "—"))
            omitted = len(row["findings"]) - len(details)
            if omitted > 0:
                lines.append("|  | — | +{} more findings not listed | — |".format(omitted))
    return lines + [""]


def _link_check_md(link_check: Optional[dict]) -> list[str]:
    """The representative link status: counts, then each broken or unchecked
    link. Links that answered without an error are counted, not listed."""
    if not link_check or not link_check.get("total"):
        return []
    requests = link_check.get("requests")
    lines = ["### Representative link status", "",
             "- {} representative internal links: {} answered without an error, {} broken, {} not checked; {} ({} taken from the audits above).".format(
                 link_check["total"], link_check["reachable"], link_check["broken"], link_check["not_checked"],
                 "{} extra requests".format(requests) if type(requests) is int else "extra request count unknown",
                 link_check["reused"])]
    listed = [row for row in link_check["links"] if row["result"] != "ok"]
    if listed:
        lines += ["", "| Link | Result | Detail |", "| --- | --- | --- |"]
        for row in listed:
            lines.append("| {} | {} | {} |".format(
                _md_cell(row["url"]), "Broken" if row["result"] == "broken" else "Not checked", _md_cell(row["detail"])))
    return lines + [""]


def main(argv: list[str]) -> dict:
    parser = argparse.ArgumentParser(prog="seo-report diagnose")
    parser.add_argument("--crawl", required=True, help="existing root seo-crawl JSON")
    parser.add_argument("--out-dir", default=".orkas-seo-audit")
    parser.add_argument("--sample-url", action="append", default=[])
    parser.add_argument("--no-samples", action="store_true", help="audit only the crawled page")
    parser.add_argument("--include-cwv", action="store_true")
    for flag in CONSOLE_FLAGS:
        parser.add_argument(flag, default=None, help="Search Console / Bing export (CSV or connector JSON)")
    args = parser.parse_args(argv)

    crawl_path = Path(args.crawl)
    if not crawl_path.is_file():
        raise ValueError("--crawl file does not exist")
    out_dir = _relative_out_dir(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    if args.no_samples and args.sample_url:
        raise ValueError("--no-samples cannot be combined with --sample-url")
    console = {flag: getattr(args, flag[2:].replace("-", "_")) for flag in CONSOLE_FLAGS}
    for flag, path in console.items():
        if path and not Path(path).is_file():
            raise ValueError("{} file does not exist: {}".format(flag, path))
    console_errors = _unreadable_console_exports(console)
    console = {flag: (None if flag in console_errors else path) for flag, path in console.items()}
    samples = _sample_urls(args.sample_url)
    sample_source = "explicit" if samples else "none"
    limit, audited = None, set()
    with crawl_path.open(encoding="utf-8") as handle:
        root_crawl = json.load(handle)
    if not samples and not args.no_samples:
        samples = _representative_samples(root_crawl)
        sample_source = "representative" if samples else "none"
        limit, audited = MAX_SAMPLE_URLS, _root_keys(root_crawl)

    outputs, cwv_error = _run_root(crawl_path, out_dir, args.include_cwv, console)
    rows = _run_samples(samples, out_dir, limit=limit, audited=audited)
    shared = _shared_sample_findings(rows, _finding_ids(outputs["tech"]))
    # QUICK (--no-samples) audits one page and requests no other page.
    page_checks = [] if args.no_samples else _page_checks(root_crawl, rows, out_dir)
    link_check = None if args.no_samples else _link_check(root_crawl, rows, page_checks)
    cross_page = _cross_page_findings(
        [_cross_page_facts((_data(root_crawl).get("pages") or [None])[0])]
        + [row.get("cross_page_facts") for row in rows + page_checks if row.get("ok") is True]
    ) if rows or page_checks else None
    scope_md = _sample_scope_md(rows, shared, link_check, _root_row(root_crawl, outputs), page_checks)
    for row in rows + page_checks:
        row.pop("finding_details", None)  # in the plan table; the matrix keeps ids and severities
        row.pop("cross_page_facts", None)
    with (out_dir / "multi-summary.json").open("w", encoding="utf-8") as handle:
        json.dump({"ok": True, "sample_source": sample_source, "pages": rows, "shared_findings": shared,
                   "page_checks": page_checks, "link_check": link_check}, handle, ensure_ascii=False)

    report_args = [
        "--audit", str(outputs["tech"]),
        "--add", str(outputs["content"]),
        "--add", str(outputs["schema"]),
        "--geo", str(outputs["geo"]),
        "--crawl", str(crawl_path),
        "--opportunities", str(outputs["opportunities"]),
        "--out", str(out_dir / "report.json"),
    ]
    if "cwv" in outputs:
        report_args.extend(["--add", str(outputs["cwv"])])
    if link_check is not None:
        links_path = out_dir / "links.json"
        finding = _broken_link_finding(link_check)
        with links_path.open("w", encoding="utf-8") as handle:
            json.dump({"ok": True, "data": {"findings": [finding] if finding else [], "link_check": link_check}},
                      handle, ensure_ascii=False)
        report_args.extend(["--add", str(links_path)])
    if cross_page is not None:
        cross_page_path = out_dir / "crosspage.json"
        with cross_page_path.open("w", encoding="utf-8") as handle:
            json.dump({"ok": True, "data": {"findings": cross_page}}, handle, ensure_ascii=False)
        report_args.extend(["--add", str(cross_page_path)])
    report = _run_script("seo-report", "report", report_args)
    report["action_plan_md"] = report["action_plan_md"].rstrip() + "\n\n" + scope_md
    report["multi_page"] = rows
    report["shared_sample_findings"] = shared
    report["page_checks"] = page_checks
    report["link_check"] = link_check
    report["sample_source"] = sample_source
    report["cwv_error"] = cwv_error
    report["console_error"] = "; ".join(console_errors.values()) or None
    report["out_dir"] = str(out_dir)
    return report


if __name__ == "__main__":
    try:
        result = main(sys.argv[1:])
    except (ValueError, RuntimeError, OSError, json.JSONDecodeError, subprocess.TimeoutExpired) as exc:
        print(json.dumps({"ok": False, "error": str(exc)}), file=sys.stderr)
        sys.exit(1)
    print(json.dumps(result, ensure_ascii=False))
