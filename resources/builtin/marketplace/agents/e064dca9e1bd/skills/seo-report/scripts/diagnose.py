#!/usr/bin/env python3
"""Bounded SEO/GEO diagnosis orchestrator."""

from __future__ import annotations

import argparse
import html
import json
import subprocess
import sys
from pathlib import Path, PurePosixPath, PureWindowsPath
from typing import Optional
from urllib.parse import urlsplit

from report import build_page_evidence


SKILLS_ROOT = Path(__file__).resolve().parents[2]
MAX_SAMPLE_URLS = 5
CONSOLE_FLAGS = ("--gsc", "--gsc-pages", "--bing", "--bing-pages")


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


def _page_key(url: str) -> str:
    parts = urlsplit(url or "")
    return "{}://{}{}{}".format(parts.scheme.lower(), (parts.hostname or "").lower(),
                                parts.path.rstrip("/") or "/", "?" + parts.query if parts.query else "")


def _representative_samples(crawl_obj: dict) -> list[str]:
    """The root crawl's first representative internal pages, seo-crawl's own
    section-diverse pick, without the page itself. A local-file crawl has no
    live site behind its links, so it samples nothing."""
    data = _data(crawl_obj)
    page = (data.get("pages") or [{}])[0]
    if "file" in (page.get("source"), (data.get("site") or {}).get("source")):
        return []
    scripts = str(_script_path("seo-crawl", "crawl").parent)
    if scripts not in sys.path:
        sys.path.insert(0, scripts)
    from crawl import representative_internal_links
    own = {_page_key(page.get(key) or "") for key in ("url", "final_url", "requested_url")}
    picks = []
    for link in representative_internal_links(page.get("internal_links") or []):
        if _page_key(link) not in own and urlsplit(link).scheme in ("http", "https") and link not in picks:
            picks.append(link)
        if len(picks) >= MAX_SAMPLE_URLS:
            break
    return picks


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


def _run_samples(urls: list[str], out_dir: Path) -> list[dict]:
    rows = []
    for index, url in enumerate(urls, 1):
        page_dir = out_dir / "page-{}".format(index)
        page_dir.mkdir(parents=True, exist_ok=True)
        crawl_path = page_dir / "crawl.json"
        tech_path = page_dir / "tech.json"
        geo_path = page_dir / "geo.json"
        try:
            _run_script("seo-crawl", "crawl", [url, "--out", str(crawl_path)])
            _run_script("seo-tech-audit", "audit", ["--input", str(crawl_path), "--out", str(tech_path)])
            _run_script("geo-score", "geo_score", ["--input", str(crawl_path), "--out", str(geo_path)])
            with crawl_path.open(encoding="utf-8") as handle:
                crawl = json.load(handle)
                page = (_data(crawl).get("pages") or [{}])[0]
            with tech_path.open(encoding="utf-8") as handle:
                tech = _data(json.load(handle))
            with geo_path.open(encoding="utf-8") as handle:
                geo = _data(json.load(handle))
            row = {
                "url": url,
                "status_code": page.get("status_code"),
                "title": page.get("title"),
                "health_score": tech.get("health_score"),
                "geo_score": geo.get("geo_score"),
                "critical": (tech.get("summary") or {}).get("critical", 0),
                "high": (tech.get("summary") or {}).get("high", 0),
                "ok": True,
            }
            evidence = build_page_evidence(crawl)
            if evidence is not None:
                row['page_evidence'] = evidence
            rows.append(row)
        except (RuntimeError, subprocess.TimeoutExpired) as exc:
            rows.append({"url": url, "ok": False, "error": str(exc)})
    return rows


def _sample_scope_md(rows: list[dict]) -> str:
    """Render only the actual sample outcomes, never discovered-link inventory."""
    lines = ["## Sampled page audit", "",
             "The root audit above and completed samples below define this run's audit scope. "
             "Discovered links outside that scope are not audited. A completed audit does not imply HTTP success or indexability.", ""]
    if not rows:
        return "\n".join(lines + ["No additional pages were audited.", ""])

    def url_cell(url: str) -> str:
        # Keep untrusted URL text from breaking the table or becoming markup.
        return html.escape(url).translate(str.maketrans({
            ch: "&#{};".format(ord(ch)) for ch in "|\\`[]*_~\r\n"
        }))

    def observed(value, unavailable="—"):
        return str(value) if type(value) is int else unavailable

    lines += ["| Requested URL | Audit result | HTTP status (final response) | Tech health | GEO score | Critical / High |",
              "| --- | --- | --- | --- | --- | --- |"]
    for row in rows:
        url = url_cell(row["url"])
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
    return "\n".join(lines + [""])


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
    samples = _sample_urls(args.sample_url)
    sample_source = "explicit" if samples else "none"
    if not samples and not args.no_samples:
        with crawl_path.open(encoding="utf-8") as handle:
            samples = _representative_samples(json.load(handle))
        sample_source = "representative" if samples else "none"

    outputs, cwv_error = _run_root(crawl_path, out_dir, args.include_cwv, console)
    rows = _run_samples(samples, out_dir)
    with (out_dir / "multi-summary.json").open("w", encoding="utf-8") as handle:
        json.dump({"ok": True, "sample_source": sample_source, "pages": rows}, handle, ensure_ascii=False)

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
    report = _run_script("seo-report", "report", report_args)
    report["action_plan_md"] = report["action_plan_md"].rstrip() + "\n\n" + _sample_scope_md(rows)
    report["multi_page"] = rows
    report["sample_source"] = sample_source
    report["cwv_error"] = cwv_error
    report["out_dir"] = str(out_dir)
    return report


if __name__ == "__main__":
    try:
        result = main(sys.argv[1:])
    except (ValueError, RuntimeError, OSError, json.JSONDecodeError, subprocess.TimeoutExpired) as exc:
        print(json.dumps({"ok": False, "error": str(exc)}), file=sys.stderr)
        sys.exit(1)
    print(json.dumps(result, ensure_ascii=False))
