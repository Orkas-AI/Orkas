"""Tests for the bounded SEO/GEO diagnosis orchestrator."""

from __future__ import annotations

import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "scripts"))
sys.path.insert(0, str(HERE.parents[1] / "seo-crawl" / "scripts"))

import diagnose  # noqa: E402
import crawl  # noqa: E402


HTML = """<!doctype html><html lang="en"><head>
<title>Example Product Platform</title>
<meta name="description" content="A clear product description for testing.">
<meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="canonical" href="https://example.com/">
<script type="application/ld+json">{"@type":"Organization","name":"Example"}</script>
</head><body><h1>Example Product Platform</h1>
<p>Example helps teams complete useful work with a reliable product.</p>
<a href="/pricing">Pricing</a></body></html>"""


class DiagnoseTest(unittest.TestCase):
    def test_rejects_dynamic_or_parent_output_paths(self):
        with self.assertRaises(ValueError):
            diagnose._relative_out_dir("/tmp/audit")
        with self.assertRaises(ValueError):
            diagnose._relative_out_dir(r"C:\tmp\audit")
        with self.assertRaises(ValueError):
            diagnose._relative_out_dir(r"\\server\share\audit")
        with self.assertRaises(ValueError):
            diagnose._relative_out_dir("../audit")
        with self.assertRaises(ValueError):
            diagnose._relative_out_dir(r"..\audit")
        self.assertEqual(diagnose._relative_out_dir(".orkas-seo-audit"), Path(".orkas-seo-audit"))

    def test_only_includes_web_vitals_from_the_current_diagnosis(self):
        with tempfile.TemporaryDirectory() as temp:
            prior = os.getcwd()
            os.chdir(temp)
            try:
                Path("crawl.json").write_text(json.dumps({"pages": [{"url": "https://example.org/"}]}))
                Path("audit").mkdir()
                for mode in ("disabled", "unavailable", "current"):
                    with self.subTest(mode=mode):
                        old_measurement = Path("audit/cwv.json")
                        old_measurement.write_text('{"previous": true}')
                        report_args = []

                        def run(skill, script, args, **kwargs):
                            if skill == "seo-cwv":
                                if mode == "unavailable":
                                    raise RuntimeError("measurement unavailable")
                                old_measurement.write_text('{"current": true}')
                            if skill == "seo-report":
                                report_args.extend(args)
                                return {"ok": True, "action_plan_md": "# SEO/GEO Action Plan\n"}
                            return {"ok": True}

                        args = ["--crawl", "crawl.json", "--out-dir", "audit", "--no-samples"]
                        if mode != "disabled":
                            args.append("--include-cwv")
                        with patch.object(diagnose, "_run_script", side_effect=run):
                            result = diagnose.main(args)
                        self.assertEqual(str(old_measurement) in report_args, mode == "current")
                        self.assertEqual(bool(result["cwv_error"]), mode == "unavailable")
            finally:
                os.chdir(prior)

    def test_bounds_and_deduplicates_sample_urls(self):
        self.assertEqual(
            diagnose._sample_urls(["https://example.com/a", "https://example.com/a"]),
            ["https://example.com/a"],
        )
        with self.assertRaises(ValueError):
            diagnose._sample_urls(["file:///tmp/a"])
        with self.assertRaises(ValueError):
            diagnose._sample_urls(["https://example.com/{}".format(i) for i in range(6)])

    def test_runs_root_pipeline_from_an_existing_local_crawl(self):
        with tempfile.TemporaryDirectory() as tmp:
            prior = os.getcwd()
            try:
                os.chdir(tmp)
                html_path = Path("page.html")
                html_path.write_text(HTML, encoding="utf-8")
                crawl_path = Path("crawl.json")
                crawl_path.write_text(
                    json.dumps({"ok": True, "data": crawl.crawl_file(str(html_path), "https://example.com/")}),
                    encoding="utf-8",
                )
                result = diagnose.main([
                    "--crawl", str(crawl_path),
                    "--out-dir", ".orkas-seo-audit",
                ])
                self.assertTrue(result["ok"])
                self.assertIn("dashboard", result)
                self.assertIn("action_plan_md", result)
                self.assertEqual(result["multi_page"], [])
                # A local file has no live site behind its links: nothing sampled.
                self.assertEqual(result["sample_source"], "none")
                self.assertIn("No additional pages were audited.", result["action_plan_md"])
                self.assertIn("the live page was not requested", result["action_plan_md"])
                self.assertNotIn("HTTP status: 200", result["action_plan_md"])
                self.assertEqual(result['page_evidence']['h1s'], ['Example Product Platform'])
                self.assertEqual(result['page_evidence']['source'], 'file')
                # The plan names the merged score and seo-tech-audit's own.
                technical = json.loads((Path(".orkas-seo-audit") / "tech.json").read_text(encoding="utf-8"))["data"]["health_score"]
                self.assertIn("\n- Health score: {}/100 from every check in this report".format(result["health_score"]),
                              result["action_plan_md"])
                self.assertIn("\n- Technical checks alone (seo-tech-audit): {}/100\n".format(technical), result["action_plan_md"])
                self.assertEqual(result["technical_health_score"], technical)
                for name in (
                    "tech.json",
                    "content.json",
                    "schema.json",
                    "geo.json",
                    "opportunities.json",
                    "multi-summary.json",
                    "report.json",
                ):
                    self.assertTrue((Path(".orkas-seo-audit") / name).is_file(), name)
                # The Skill tells the Agent to write ACTION-PLAN.md itself because
                # diagnose only returns action_plan_md (1.0.79).
                self.assertEqual(sorted(str(p) for p in Path(".").rglob("ACTION-PLAN.md")), [])
            finally:
                os.chdir(prior)

    def test_alt_findings_count_only_images_without_an_alt_attribute(self):
        """2026-12-13: alt="" (the HTML/WCAG mark of a decorative image) was
        counted as missing alt, so linear.app's homepage got a medium "27 of 38
        images lack alt" finding and a GEO deduction with no image lacking alt."""
        def audit_files(images):
            with tempfile.TemporaryDirectory() as tmp:
                prior = os.getcwd()
                try:
                    os.chdir(tmp)
                    Path("page.html").write_text(HTML.replace("</body>", images + "</body>"), encoding="utf-8")
                    Path("crawl.json").write_text(json.dumps(
                        {"ok": True, "data": crawl.crawl_file("page.html", "https://example.com/")}), encoding="utf-8")
                    result = diagnose.main(["--crawl", "crawl.json", "--out-dir", "audit"])
                    tech = json.loads(Path("audit/tech.json").read_text(encoding="utf-8"))["data"]
                    geo = json.loads(Path("audit/geo.json").read_text(encoding="utf-8"))["data"]
                    return result, tech, geo
                finally:
                    os.chdir(prior)

        def alt_evidence(tech, geo):
            return ([f["evidence"] for f in tech["findings"] if f["id"] == "img_alt_missing"],
                    [r["evidence"] for r in geo["geo_recommendations"] if r["title"] == "Images missing alt text"])

        decorative = '<img src="/icon-a.svg" alt=""><img src="/icon-b.svg" alt="">'
        result, tech, geo = audit_files(decorative)
        self.assertEqual(alt_evidence(tech, geo), ([], []))
        self.assertNotIn("lack alt", result["action_plan_md"])
        self.assertNotIn("lack alt", json.dumps(result["dashboard"]))

        result, tech, geo = audit_files(decorative + '<img src="/chart.png">')
        self.assertEqual(alt_evidence(tech, geo), (["1 of 3 images lack alt"], ["1 images lack alt"]))

    def test_sample_evidence_survives_pipeline_and_partial_failure_without_extra_acquisition(self):
        urls = ['https://example.com/pricing', 'https://example.com/unavailable']
        calls = []
        def run(skill, script, argv, **kwargs):
            calls.append((skill, list(argv)))
            if skill == 'seo-crawl' and argv[0] == urls[1]:
                raise RuntimeError('controlled page failure')
            output = Path(argv[argv.index('--out') + 1])
            if skill == 'seo-crawl':
                output.write_text(json.dumps({'data': {'pages': [{
                    'url': urls[0], 'status_code': 200, 'title': 'Product Plans',
                    'h1s': ['Plans for your team'], 'first_paragraph': 'Compare feature and usage limits.',
                    'meta_description': 'Billing and plan terms', 'canonical': urls[0],
                }]}}), encoding='utf-8')
            else:
                output.write_text(json.dumps({'data': {'health_score': 94, 'geo_score': 86}}), encoding='utf-8')
            return {'ok': True}
        with tempfile.TemporaryDirectory() as tmp, patch.object(diagnose, '_run_script', side_effect=run):
            rows = diagnose._run_samples(urls, Path(tmp))
        self.assertEqual(rows[0]['url'], urls[0])
        self.assertEqual(rows[0]['health_score'], 94)
        self.assertEqual(rows[0]['page_evidence']['h1s'], ['Plans for your team'])
        self.assertEqual(rows[0]['page_evidence']['canonical'], urls[0])
        self.assertFalse(rows[1]['ok'])
        self.assertNotIn('page_evidence', rows[1])
        self.assertEqual([argv[0] for skill, argv in calls if skill == 'seo-crawl'], urls)


class SampleSelectionTest(unittest.TestCase):
    """2026-12-03: 12 of 14 live site diagnoses passed no --sample-url and
    audited only the homepage, so sampled-page defects never surfaced."""

    ROOT = "https://shop.example/"
    LINKS = [ROOT, "https://shop.example/#top", "https://shop.example/pricing",
             "https://shop.example/docs/start", "https://shop.example/blog/news",
             "https://shop.example/about", "https://shop.example/contact",
             "https://shop.example/legal/terms", "https://shop.example/careers"]

    def crawl(self, source=None, links=None):
        page = {"url": self.ROOT, "final_url": self.ROOT, "internal_links": self.LINKS if links is None else links}
        if source:
            page["source"] = source
        return {"ok": True, "data": {"site": {"origin": "https://shop.example"}, "pages": [page]}}

    def test_representative_pages_without_the_page_itself(self):
        # Candidates in seo-crawl's order; how many get audited is decided
        # when they are audited (see test_main_samples_representative_pages_by_default).
        picks = diagnose._representative_samples(self.crawl())
        self.assertNotIn(self.ROOT, picks)
        self.assertIn("https://shop.example/pricing", picks)
        # The same page under a fragment is the page itself too.
        self.assertNotIn("https://shop.example/#top", picks)
        expected = [link for link in crawl.representative_internal_links(self.LINKS)
                    if link not in (self.ROOT, "https://shop.example/#top")]
        self.assertEqual(picks, expected)
        self.assertGreater(len(picks), diagnose.MAX_SAMPLE_URLS)

    def test_samples_come_from_different_sections_first(self):
        """2026-12-14 requester decision (option 2): seo-crawl fills its
        representative links alphabetically, so the first five clustered in
        one section (vuejs.org: one /guide/ page and four /about/ pages) and
        /ecosystem/themes, with its repeated H1, was never audited."""
        vue = ["https://docs.example/about/coc", "https://docs.example/about/faq", "https://docs.example/about/privacy",
               "https://docs.example/about/releases", "https://docs.example/about/team", "https://docs.example/api/",
               "https://docs.example/ecosystem/themes", "https://docs.example/guide/introduction"]
        self.assertEqual(diagnose._representative_samples(self.crawl(links=vue)), [
            "https://docs.example/guide/introduction", "https://docs.example/about/privacy",
            "https://docs.example/api/", "https://docs.example/ecosystem/themes",
            # Then each section's remaining pages, in seo-crawl's order.
            "https://docs.example/about/coc", "https://docs.example/about/faq",
            "https://docs.example/about/releases", "https://docs.example/about/team"])
        # nintendo.co.jp: every link sits under /jp/, so sections are the
        # next level; the bare /jp/ page counts as its own section.
        jp = ["https://n.example/jp/", "https://n.example/jp/games/a.html", "https://n.example/jp/games/b.html",
              "https://n.example/jp/hardware/x.html", "https://n.example/jp/news/1.html",
              "https://n.example/jp/news/2.html", "https://n.example/jp/topics/"]
        self.assertEqual(diagnose._representative_samples(self.crawl(links=jp)), [
            "https://n.example/jp/news/1.html", "https://n.example/jp/", "https://n.example/jp/games/a.html",
            "https://n.example/jp/hardware/x.html", "https://n.example/jp/topics/",
            "https://n.example/jp/news/2.html", "https://n.example/jp/games/b.html"])
        # Pages of one section only keep their order.
        blog = ["https://b.example/blog/a", "https://b.example/blog/b", "https://b.example/blog/c"]
        self.assertEqual(diagnose._representative_samples(self.crawl(links=blog)), blog)

    def test_tracking_parameter_variants_are_the_same_page(self):
        """2026-12-13: a link that differs from an earlier one only by a
        tracking parameter was sampled as a second page."""
        links = [self.ROOT + "?utm_source=newsletter", "https://shop.example/pricing",
                 "https://shop.example/pricing?utm_medium=nav&utm_campaign=spring",
                 "https://shop.example/pricing?GCLID=abc", "https://shop.example/docs/start",
                 "https://shop.example/docs/start?lang=fr", "https://shop.example/docs/start?utmost=1",
                 "https://shop.example/about?fbclid=z", "https://shop.example/about",
                 "https://shop.example/about?msclkid=1&ref=footer"]
        # Any other parameter keeps the page distinct, look-alike names
        # included; sections alternate as in the test above.
        self.assertEqual(diagnose._representative_samples(self.crawl(links=links)), [
            "https://shop.example/pricing", "https://shop.example/docs/start", "https://shop.example/about?fbclid=z",
            "https://shop.example/docs/start?lang=fr", "https://shop.example/about?msclkid=1&ref=footer",
            "https://shop.example/docs/start?utmost=1",
        ])

    def test_local_file_or_linkless_crawl_samples_nothing(self):
        self.assertEqual(diagnose._representative_samples(self.crawl(source="file")), [])
        self.assertEqual(diagnose._representative_samples(self.crawl(links=[self.ROOT])), [])

    def _main(self, extra):
        with tempfile.TemporaryDirectory() as tmp:
            prior = os.getcwd()
            try:
                os.chdir(tmp)
                Path("crawl.json").write_text(json.dumps(self.crawl()), encoding="utf-8")
                # The root audit outputs _run_root names below.
                Path("t").write_text(json.dumps({"ok": True, "data": {"health_score": 58,
                                     "summary": {"critical": 0, "high": 1}}}), encoding="utf-8")
                Path("g").write_text(json.dumps({"ok": True, "data": {"geo_score": 61}}), encoding="utf-8")
                seen = {}
                def samples(urls, out_dir, limit=None, audited=()):
                    seen.update(urls=list(urls), limit=limit, audited=set(audited))
                    return [
                        {"url": url, "ok": False, "error": "controlled failure"}
                        if i == 2 else {"url": url, "ok": True,
                            "status_code": 404 if i == 1 else 200,
                            "health_score": 60 if i == 1 else 96, "geo_score": 80,
                            "critical": 1 if i == 1 else 0, "high": 0,
                            "page_evidence": {"url": url}}
                        for i, url in enumerate(urls[:limit])
                    ]
                def page_checks(crawl_obj, rows, out_dir):
                    # Which audited rows the page check was told to skip.
                    seen["page_checked"] = [row["url"] for row in rows]
                    return []
                def script(skill, name, argv, **kwargs):
                    if "--check-link" in argv:
                        links = [argv[i + 1] for i, arg in enumerate(argv) if arg == "--check-link"]
                        seen["checked"] = links
                        return {"ok": True, "requests": len(links), "links": [
                            {"url": url, "result": "ok", "status": 200, "detail": "HTTP 200"} for url in links]}
                    seen["report_args"] = list(argv)
                    return {"ok": True, "action_plan_md": "# SEO/GEO Action Plan\n\n- URL: https://shop.example/\n"}
                with patch.object(diagnose, "_run_root", return_value=({"tech": "t", "content": "c", "schema": "s",
                                  "geo": "g", "opportunities": "o"}, None)), \
                     patch.object(diagnose, "_run_samples", side_effect=samples), \
                     patch.object(diagnose, "_page_checks", side_effect=page_checks), \
                     patch.object(diagnose, "_run_script", side_effect=script):
                    result = diagnose.main(["--crawl", "crawl.json", "--out-dir", "audit", *extra])
                summary = json.loads(Path("audit/multi-summary.json").read_text(encoding="utf-8"))
                self.sampling = seen
                return result, seen["urls"], summary
            finally:
                os.chdir(prior)

    def test_main_samples_representative_pages_by_default(self):
        result, urls, summary = self._main([])
        self.assertEqual(urls, diagnose._representative_samples(self.crawl()))
        # At most five pages are audited; the root page counts as audited already.
        self.assertEqual(self.sampling["limit"], diagnose.MAX_SAMPLE_URLS)
        self.assertIn(diagnose._page_key(self.ROOT), self.sampling["audited"])
        self.assertEqual(result["sample_source"], "representative")
        self.assertEqual(summary["sample_source"], "representative")
        plan = result["action_plan_md"]
        self.assertIn("# SEO/GEO Action Plan\n\n- URL: https://shop.example/", plan)
        # The root page leads the table, scored like the samples.
        self.assertIn("| --- | --- | --- | --- | --- | --- |\n"
                      "| https://shop.example/ (root page) | Completed | Not observed | 58 | 61 | 0 / 1 |\n"
                      "| https://shop.example/pricing | Completed | 200 | 96 | 80 | 0 / 0 |", plan)
        self.assertIn("| https://shop.example/docs/start | Completed | 404 | 60 | 80 | 1 / 0 |", plan)
        self.assertIn("| https://shop.example/blog/news | Failed | Not available | — | — | — |", plan)
        self.assertNotIn("https://shop.example/careers", plan)
        self.assertNotIn("controlled failure", plan)
        self.assertEqual(result["multi_page"], summary["pages"])

    def test_scope_preserves_redirect_and_unknown_values_without_broken_markup(self):
        plan = diagnose._sample_scope_md([{
            "url": "https://shop.example/p?q=a|b", "ok": True,
            "page_evidence": {"url": "https://shop.example/destination"},
        }])
        self.assertIn("| https://shop.example/p?q=a&#124;b (final: https://shop.example/destination) | Completed | Not observed | — | — | — / — |", plan)

    def test_root_row_shows_the_technical_score_of_the_requested_page(self):
        """2026-12-13 nintendo.co.jp: the table compared samples' technical
        scores (68-80) with nothing for the root, whose only plan score (54)
        also counted content, schema and cross-page findings."""
        sample = [{"url": "https://www.nintendo.com/jp/games/", "ok": True, "status_code": 200,
                   "health_score": 68, "geo_score": 70, "critical": 0, "high": 0}]
        root_crawl = {"ok": True, "data": {"pages": [{"url": "https://www.nintendo.com/jp/index.html",
                      "final_url": "https://www.nintendo.com/jp/index.html",
                      "requested_url": "https://www.nintendo.co.jp/", "status_code": 200}]}}
        with tempfile.TemporaryDirectory() as tmp:
            tech, geo = Path(tmp, "tech.json"), Path(tmp, "geo.json")
            tech.write_text(json.dumps({"ok": True, "data": {"health_score": 58,
                            "summary": {"critical": 0, "high": 1, "medium": 4}}}), encoding="utf-8")
            geo.write_text(json.dumps({"ok": True, "data": {"geo_score": 61}}), encoding="utf-8")
            root = diagnose._root_row(root_crawl, {"tech": tech, "geo": geo})
            self.assertIn("| https://www.nintendo.co.jp/ (root page) (final: https://www.nintendo.com/jp/index.html)"
                          " | Completed | 200 | 58 | 61 | 0 / 1 |\n"
                          "| https://www.nintendo.com/jp/games/ | Completed | 200 | 68 | 70 | 0 / 0 |",
                          diagnose._sample_scope_md(sample, [], None, root))
            # Unreadable root outputs leave its scores unknown.
            unread = diagnose._root_row(root_crawl, {"tech": Path(tmp, "none.json"), "geo": Path(tmp, "none.json")})
            self.assertIn("(root page) (final: https://www.nintendo.com/jp/index.html) | Completed | 200 | — | — | — / — |",
                          diagnose._sample_scope_md(sample, [], None, unread))
            # Without samples there is no table, so no root row either.
            self.assertNotIn("(root page)", diagnose._sample_scope_md([], [], None, root))
        self.assertIsNone(diagnose._root_row({"ok": True, "data": {"pages": []}}, {}))

    def test_explicit_samples_or_no_samples_win(self):
        result, urls, _ = self._main(["--sample-url", "https://shop.example/pricing"])
        self.assertEqual((urls, result["sample_source"]), (["https://shop.example/pricing"], "explicit"))
        # Explicit pages are all audited as given; the page check then skips them.
        self.assertEqual((self.sampling["limit"], self.sampling["audited"]), (None, set()))
        self.assertEqual(self.sampling["page_checked"], ["https://shop.example/pricing"])
        result, urls, _ = self._main(["--no-samples"])
        self.assertEqual((urls, result["sample_source"]), ([], "none"))
        # QUICK requests no other page.
        self.assertNotIn("page_checked", self.sampling)
        self.assertIn("No additional pages were audited.", result["action_plan_md"])
        with self.assertRaises(ValueError):
            self._main(["--no-samples", "--sample-url", "https://shop.example/pricing"])



class SampleDeduplicationTest(unittest.TestCase):
    """2026-12-13: nintendo.co.jp's sample /jp/ redirects to /jp/index.html,
    the homepage the root audit had already covered, so one of five sample
    slots re-audited the homepage."""

    ROOT_FINAL = "https://shop.example/index.html"

    def audit(self, candidates, finals, limit, audited=None, failing=()):
        """Run _run_samples with a fake crawl that lands each URL on finals[url]."""
        calls = []

        def run(skill, script, argv, **kwargs):
            calls.append((skill, argv[0]))
            if skill == "seo-crawl" and argv[0] in failing:
                raise RuntimeError("controlled page failure")
            output = Path(argv[argv.index("--out") + 1])
            if skill == "seo-crawl":
                final = finals.get(argv[0], argv[0])
                output.write_text(json.dumps({"data": {"pages": [{
                    "url": final, "final_url": final, "requested_url": argv[0], "status_code": 200,
                    "title": "Page at " + final, "h1s": ["Heading"]}]}}), encoding="utf-8")
            else:
                output.write_text(json.dumps({"data": {"health_score": 90, "geo_score": 80}}), encoding="utf-8")
            return {"ok": True}

        if audited is None:
            audited = {diagnose._page_key(url) for url in ("https://shop.example/", self.ROOT_FINAL)}
        with tempfile.TemporaryDirectory() as tmp, patch.object(diagnose, "_run_script", side_effect=run):
            rows = diagnose._run_samples(candidates, Path(tmp), limit=limit, audited=audited)
            pages = {}
            for page_dir in sorted(Path(tmp).iterdir()):
                crawl_file = page_dir / "crawl.json"
                pages[page_dir.name] = (json.loads(crawl_file.read_text(encoding="utf-8"))["data"]["pages"][0]["url"]
                                        if crawl_file.is_file() else None)
        return rows, calls, pages

    def test_a_page_that_resolves_to_an_audited_page_is_replaced_by_the_next_candidate(self):
        candidates = ["https://shop.example/news", "https://shop.example/home",
                      "https://shop.example/a", "https://shop.example/a-old", "https://shop.example/b",
                      "https://shop.example/c", "https://shop.example/d"]
        finals = {"https://shop.example/home": self.ROOT_FINAL,                    # the root page again
                  "https://shop.example/a-old": "https://shop.example/a/"}         # an audited sample again
        rows, calls, pages = self.audit(candidates, finals, limit=4)
        self.assertEqual([row["url"] for row in rows], ["https://shop.example/news", "https://shop.example/a",
                                                        "https://shop.example/b", "https://shop.example/c"])
        self.assertTrue(all(row["ok"] for row in rows))
        # Only the audited pages leave records, numbered without gaps.
        self.assertEqual(pages, {"page-1": "https://shop.example/news", "page-2": "https://shop.example/a",
                                 "page-3": "https://shop.example/b", "page-4": "https://shop.example/c"})
        # Duplicates were fetched once to learn where they land, never audited.
        self.assertEqual([url for skill, url in calls if skill == "seo-crawl"], candidates[:6])
        self.assertEqual(sum(1 for skill, _ in calls if skill == "seo-tech-audit"), 4)
        self.assertNotIn("https://shop.example/d", [url for _, url in calls])

    def test_a_candidate_already_known_as_an_audited_final_url_is_not_fetched(self):
        candidates = ["https://shop.example/old", "https://shop.example/new", "https://shop.example/c"]
        rows, calls, _ = self.audit(candidates, {"https://shop.example/old": "https://shop.example/new"}, limit=5)
        self.assertEqual([row["url"] for row in rows], ["https://shop.example/old", "https://shop.example/c"])
        self.assertEqual([url for skill, url in calls if skill == "seo-crawl"],
                         ["https://shop.example/old", "https://shop.example/c"])

    def test_candidates_running_out_leave_fewer_pages_and_failures_still_count(self):
        candidates = ["https://shop.example/home", "https://shop.example/down", "https://shop.example/a"]
        rows, _, pages = self.audit(candidates, {"https://shop.example/home": self.ROOT_FINAL}, limit=5,
                                    failing={"https://shop.example/down"})
        self.assertEqual([(row["url"], row["ok"]) for row in rows],
                         [("https://shop.example/down", False), ("https://shop.example/a", True)])
        self.assertEqual(sorted(pages), ["page-1", "page-2"])
        self.assertIsNone(pages["page-1"])

    def test_explicit_pages_are_all_audited_as_given(self):
        candidates = ["https://shop.example/home", "https://shop.example/a"]
        rows, _, _ = self.audit(candidates, {"https://shop.example/home": self.ROOT_FINAL}, limit=None, audited=set())
        self.assertEqual([row["url"] for row in rows], candidates)


class ConsoleExportTest(unittest.TestCase):
    """2026-12-04: diagnose had no way to take supplied Search Console / Bing
    exports, so the Agent converted and fed them to seo-opportunity by hand."""

    def test_console_exports_reach_the_opportunity_step(self):
        calls = []
        def run(skill, script, argv, **kwargs):
            calls.append((skill, list(argv)))
            return {"ok": True}
        with tempfile.TemporaryDirectory() as tmp, patch.object(diagnose, "_run_script", side_effect=run):
            console = {"--gsc": "gsc.csv", "--bing": "bing.csv"}
            diagnose._run_root(Path(tmp) / "crawl.json", Path(tmp), False, console)
        opportunity = next(argv for skill, argv in calls if skill == "seo-opportunity")
        self.assertEqual(opportunity[opportunity.index("--gsc") + 1], "gsc.csv")
        self.assertEqual(opportunity[opportunity.index("--bing") + 1], "bing.csv")
        self.assertNotIn("--gsc-pages", opportunity)

    def test_a_missing_export_fails_before_any_analysis(self):
        with tempfile.TemporaryDirectory() as tmp:
            prior = os.getcwd()
            try:
                os.chdir(tmp)
                Path("crawl.json").write_text(json.dumps({"data": {"pages": [{"url": "https://example.com/"}]}}),
                                              encoding="utf-8")
                Path("gsc.csv").write_text("query,impressions\nai agent platform,12000\n", encoding="utf-8")
                with patch.object(diagnose, "_run_root") as run_root:
                    with self.assertRaisesRegex(ValueError, "--bing"):
                        diagnose.main(["--crawl", "crawl.json", "--gsc", "gsc.csv", "--bing", "missing.csv"])
                    run_root.assert_not_called()
            finally:
                os.chdir(prior)

    def test_an_unreadable_export_is_reported_and_the_diagnosis_still_finishes(self):
        """2026-12-11 review: an export the opportunity step could not read
        ended the whole diagnosis with no report after the page analysis had
        run. The unreadable file is now named in `console_error`, the readable
        ones still reach the opportunity step, and the report is produced."""
        with tempfile.TemporaryDirectory() as tmp:
            prior = os.getcwd()
            try:
                os.chdir(tmp)
                Path("crawl.json").write_text(json.dumps({"data": {"pages": [{"url": "https://example.com/"}]}}),
                                              encoding="utf-8")
                Path("gsc.csv").write_text("\u67e5\u8be2,\u5c55\u793a\u6b21\u6570\nai agent platform,12000\n", encoding="utf-8")
                Path("bing.csv").write_text("query,impressions\nai agent tools,450\n", encoding="utf-8")
                Path("latin1.csv").write_bytes("query,impressions\ncaf\u00e9 agent,300\n".encode("latin-1"))
                seen = {}
                def run_root(crawl_path, out_dir, include_cwv, console):
                    seen["console"] = dict(console)
                    return {name: out_dir / (name + ".json") for name in ("tech", "content", "schema", "geo", "opportunities")}, None
                with patch.object(diagnose, "_run_root", side_effect=run_root), \
                        patch.object(diagnose, "_run_samples", return_value=[]), \
                        patch.object(diagnose, "_run_script", return_value={"ok": True, "action_plan_md": "# Plan"}):
                    report = diagnose.main(["--crawl", "crawl.json", "--no-samples", "--gsc", "gsc.csv",
                                            "--bing", "bing.csv", "--gsc-pages", "latin1.csv"])
            finally:
                os.chdir(prior)
        self.assertEqual(seen["console"], {"--gsc": None, "--gsc-pages": None, "--bing": "bing.csv", "--bing-pages": None})
        self.assertIn("--gsc gsc.csv", report["console_error"])
        self.assertIn("impressions", report["console_error"])
        self.assertIn("--gsc-pages latin1.csv", report["console_error"])
        self.assertNotIn("bing.csv", report["console_error"])
        self.assertTrue(report["action_plan_md"].startswith("# Plan"))

    def test_readable_exports_leave_no_console_error(self):
        with tempfile.TemporaryDirectory() as tmp:
            prior = os.getcwd()
            try:
                os.chdir(tmp)
                Path("crawl.json").write_text(json.dumps({"data": {"pages": [{"url": "https://example.com/"}]}}),
                                              encoding="utf-8")
                Path("gsc.csv").write_text("query,impressions\nai agent platform,12000\n", encoding="utf-8")
                outputs = {name: Path(name + ".json") for name in ("tech", "content", "schema", "geo", "opportunities")}
                with patch.object(diagnose, "_run_root", return_value=(outputs, None)) as run_root, \
                        patch.object(diagnose, "_run_samples", return_value=[]), \
                        patch.object(diagnose, "_run_script", return_value={"ok": True, "action_plan_md": "# Plan"}):
                    report = diagnose.main(["--crawl", "crawl.json", "--no-samples", "--gsc", "gsc.csv"])
            finally:
                os.chdir(prior)
        self.assertEqual(run_root.call_args.args[3]["--gsc"], "gsc.csv")
        self.assertIsNone(report["console_error"])



def _finding(fid, severity, title, evidence):
    return {"id": fid, "severity": severity, "title": title, "evidence": evidence, "dimension": "structure",
            "recommendation": "r", "leading_indicator": "l", "failure_criterion": "f", "data_tier": "Measured"}


class SampleFindingsTest(unittest.TestCase):
    """2026-12-13 requester decision B: the diagnose output carried only counts
    for sample pages and the Skills tell the model not to read per-page files,
    so "4 of 4 pages lack a canonical" never reached it. Development evidence:
    lenovo.com.cn /statement/platformrules.html declares the homepage as its
    canonical (High, sample only); nintendo has no canonical on most pages."""

    def run_samples(self, findings_by_url, failing=()):
        def run(skill, script, argv, **kwargs):
            if skill == "seo-crawl" and argv[0] in failing:
                raise RuntimeError("controlled page failure")
            output = Path(argv[argv.index("--out") + 1])
            url = output.parent.name
            if skill == "seo-crawl":
                output.write_text(json.dumps({"data": {"pages": [{"url": argv[0], "status_code": 200}]}}), encoding="utf-8")
                self.urls[output.parent.name] = argv[0]
            elif skill == "seo-tech-audit":
                findings = findings_by_url[self.urls[output.parent.name]]
                output.write_text(json.dumps({"data": {"health_score": 80, "summary": {"high": 1}, "findings": findings}}),
                                  encoding="utf-8")
            else:
                output.write_text(json.dumps({"data": {"geo_score": 70}}), encoding="utf-8")
            return {"ok": True}
        self.urls = {}
        with tempfile.TemporaryDirectory() as tmp, patch.object(diagnose, "_run_script", side_effect=run):
            return diagnose._run_samples(list(findings_by_url) + list(failing), Path(tmp))

    def test_each_sample_row_carries_its_bounded_findings(self):
        long_evidence = "canonical=https://www.example.cn but page=https://www.example.cn/statement/rules.html " * 3
        many = [_finding("f{}".format(i), "low", "Finding {}".format(i), "e") for i in range(14)]
        rows = self.run_samples({
            "https://www.example.cn/statement/rules.html": [
                _finding("canonical_elsewhere", "high", "Canonical points to a different URL", long_evidence)],
            "https://www.example.cn/many": many,
            "https://www.example.cn/clean": [],
        }, failing=("https://www.example.cn/down",))
        self.assertEqual(rows[0]["findings"], [{"id": "canonical_elsewhere", "severity": "high"}])
        first = rows[0]["finding_details"][0]
        self.assertEqual((first["id"], first["severity"], first["title"]),
                         ("canonical_elsewhere", "high", "Canonical points to a different URL"))
        self.assertTrue(first["evidence"].startswith("canonical=https://www.example.cn but page="))
        self.assertLessEqual(len(first["evidence"]), diagnose.MAX_SAMPLE_EVIDENCE_CHARS)
        self.assertEqual([f["id"] for f in rows[1]["findings"]], ["f{}".format(i) for i in range(14)])
        self.assertEqual(len(rows[1]["finding_details"]), diagnose.MAX_SAMPLE_FINDINGS)
        self.assertEqual((rows[2]["findings"], rows[2]["finding_details"]), ([], []))
        self.assertNotIn("findings", rows[3])

    def test_plan_lists_each_page_findings_and_merges_shared_ones(self):
        canonical = _finding("canonical_missing", "low", "No canonical URL declared", "no <link rel=canonical>")
        h1 = _finding("h1_missing", "high", "No H1 heading", "0 h1 elements")
        empty = _finding("h1_empty", "high", "H1 has no text", "1 of 1 h1 elements have no text")
        short = {"id": "title_short", "severity": "low"}
        compact = lambda *items: [{"id": f["id"], "severity": f["severity"]} for f in items]  # noqa: E731
        rows = [
            {"url": "https://n.example/jp/news/", "ok": True, "status_code": 200, "findings": compact(h1, canonical),
             "finding_details": [h1, canonical]},
            # Details are capped; the matrix ids are not.
            {"url": "https://n.example/jp/zelda/", "ok": True, "status_code": 200,
             "findings": compact(empty, canonical, short), "finding_details": [empty, canonical]},
            {"url": "https://n.example/jp/topics/", "ok": True, "status_code": 200, "findings": [], "finding_details": []},
            {"url": "https://n.example/jp/app/", "ok": True, "status_code": 200,
             "findings": compact(h1, short, canonical), "finding_details": [h1]},
            {"url": "https://n.example/jp/down/", "ok": False, "error": "x"},
        ]
        shared = diagnose._shared_sample_findings(rows, root_ids={"canonical_missing"})
        self.assertEqual([(s["id"], s["pages"], s["of"], s["root"]) for s in shared], [
            ("canonical_missing", 3, 4, True), ("h1_missing", 2, 4, False), ("title_short", 2, 4, False)])
        plan = diagnose._sample_scope_md(rows, shared)
        self.assertIn("| https://n.example/jp/zelda/ | high | H1 has no text | 1 of 1 h1 elements have no text |", plan)
        self.assertIn("| https://n.example/jp/topics/ | — | No technical findings | — |", plan)
        self.assertIn("- 3 of 4 sampled pages: No canonical URL declared (low, `canonical_missing`); also on the root page", plan)
        self.assertIn("- 2 of 4 sampled pages: No H1 heading (high, `h1_missing`)", plan)
        self.assertIn("- 2 of 4 sampled pages: `title_short`", plan)
        self.assertIn("|  | — | +1 lower-severity findings not listed | — |", plan)
        self.assertNotIn("jp/down/ | high", plan)

    def test_the_envelope_keeps_ids_in_the_matrix_and_details_in_the_plan_only(self):
        detail = _finding("canonical_elsewhere", "high", "Canonical points to a different URL", "canonical=https://x.example/")
        rows = [{"url": "https://x.example/a", "ok": True, "status_code": 200, "findings": [
            {"id": "canonical_elsewhere", "severity": "high"}], "finding_details": [detail]},
            {"url": "https://x.example/b", "ok": True, "status_code": 200, "findings": [
            {"id": "canonical_elsewhere", "severity": "high"}], "finding_details": [detail]}]
        with tempfile.TemporaryDirectory() as tmp:
            prior = os.getcwd()
            try:
                os.chdir(tmp)
                Path("crawl.json").write_text(json.dumps({"data": {"pages": [{"url": "https://x.example/"}]}}), encoding="utf-8")
                outputs = {name: Path(name + ".json") for name in ("tech", "content", "schema", "geo", "opportunities")}
                with patch.object(diagnose, "_run_root", return_value=(outputs, None)), \
                        patch.object(diagnose, "_run_samples", return_value=rows), \
                        patch.object(diagnose, "_run_script", return_value={"ok": True, "action_plan_md": "# Plan"}):
                    report = diagnose.main(["--crawl", "crawl.json", "--out-dir", "audit",
                                            "--sample-url", "https://x.example/a", "--sample-url", "https://x.example/b"])
                summary = json.loads(Path("audit/multi-summary.json").read_text(encoding="utf-8"))
            finally:
                os.chdir(prior)
        self.assertIn("| https://x.example/a | high | Canonical points to a different URL | canonical=https://x.example/ |",
                      report["action_plan_md"])
        self.assertIn("- 2 of 2 sampled pages: Canonical points to a different URL (high, `canonical_elsewhere`)",
                      report["action_plan_md"])
        self.assertEqual(report["multi_page"], summary["pages"])
        self.assertTrue(all("finding_details" not in row for row in report["multi_page"]))
        self.assertEqual(report["shared_sample_findings"][0]["pages"], 2)
        self.assertEqual(summary["shared_findings"], report["shared_sample_findings"])

    def test_untrusted_finding_text_cannot_break_the_table(self):
        rows = [{"url": "https://x.example/a", "ok": True, "findings": [{"id": "title_long", "severity": "low"}],
                 "finding_details": [_finding("title_long", "low", "Title may truncate", "title='A | B\n<script>x</script>'")]}]
        plan = diagnose._sample_scope_md(rows, [])
        line = next(line for line in plan.splitlines() if "Title may truncate" in line)
        self.assertEqual(line.count("|"), 5)
        self.assertNotIn("<script>", plan)


def _page(url, title, desc, h1s, canonical=None, status=200, text=None, noindex=False, final=None):
    """A crawl page as seo-crawl records it, with its own body text unless given."""
    text = text if text is not None else " ".join("{} paragraph word{}".format(url, i) for i in range(40))
    return {"url": final or url, "final_url": final or url, "requested_url": url, "status_code": status,
            "title": title, "meta_description": desc, "h1s": h1s, "canonical": canonical, "noindex": noindex,
            "text_sample": text, "word_count": len(text.split())}


class CrossPageDuplicateTest(unittest.TestCase):
    """2026-12-13 requester decision E1: titles, descriptions and H1s were
    checked one page at a time, so one description on every page was never
    reported. Development evidence (captured 2026-12-13): vuejs.org serves one
    description on every page; gob.mx serves its homepage again at
    /index.xhtml without a canonical, which is a second URL, not a content
    duplicate; vikatan.com reuses the homepage description on inner pages,
    two of them URL variants of one canonical page. Healthy control:
    rdstation.com's /demonstracao/ pages share a template, not a title,
    description or H1."""

    VUE_DESC = "Vue.js - The Progressive JavaScript Framework"

    @staticmethod
    def findings(pages):
        return diagnose._cross_page_findings([diagnose._cross_page_facts(page) for page in pages])

    def by_id(self, pages):
        return {f["id"]: f for f in self.findings(pages)}

    def test_one_description_on_every_page_is_one_finding_naming_the_pages(self):
        pages = [_page("https://vuejs.org/", "Vue.js - The Progressive JavaScript Framework | Vue.js", self.VUE_DESC,
                       ["The ProgressiveJavaScript Framework"])]
        for path, name in (("guide/introduction", "Introduction"), ("about/privacy", "Vue.js Privacy Policy"),
                           ("about/coc", "Code Of Conduct"), ("about/community-guide", "Community Guide"),
                           ("about/faq", "Frequently Asked Questions")):
            pages.append(_page("https://vuejs.org/" + path, name + " | Vue.js", self.VUE_DESC, [name + " ​"]))
        found = self.by_id(pages)
        self.assertEqual(sorted(found), ["duplicate_meta_description"])
        finding = found["duplicate_meta_description"]
        self.assertEqual((finding["dimension"], finding["severity"], finding["data_tier"]),
                         ("content_meta", "medium", "Measured"))
        self.assertIn("6 pages", finding["evidence"])
        self.assertIn(self.VUE_DESC, finding["evidence"])
        for page in pages:
            self.assertIn(page["url"], finding["evidence"])
        for key in ("recommendation", "leading_indicator", "failure_criterion"):
            self.assertTrue(finding[key].strip(), key)

    def test_a_second_url_serving_the_same_page_is_reported_as_such_not_as_duplicate_content(self):
        body = " ".join("Trámites programas sociales gobierno federal {}".format(i) for i in range(20))
        home = ("Portal Gob MX", "El portal gob.mx permite consultar el listado de trámites y programas sociales.", ["gob.mx"])
        pages = [
            _page("https://www.gob.mx/", *home, text=body),
            _page("https://www.gob.mx/accesibilidad", "Accesibilidad gobmx | Campaña | gob.mx", None,
                  ["Declaración de Accesibilidad gob.mx"]),
            _page("https://www.gob.mx/index.xhtml", *home, text=body),
            _page("https://www.gob.mx/terminos", "Términos y condiciones de uso del portal | gob.mx",
                  "La Unidad de Gobierno Digital hace de tu conocimiento los términos.", []),
        ]
        found = self.by_id(pages)
        self.assertEqual(sorted(found), ["duplicate_page_url"])
        finding = found["duplicate_page_url"]
        self.assertEqual((finding["dimension"], finding["severity"]), ("indexability", "medium"))
        self.assertIn("https://www.gob.mx/index.xhtml", finding["evidence"])
        self.assertEqual(finding["evidence"].count("https://www.gob.mx/"), 2)
        self.assertIn("canonical", finding["evidence"])
        self.assertIn("canonical", finding["recommendation"])
        self.assertIn("redirect", finding["recommendation"])

    def test_url_variants_of_one_canonical_page_count_once(self):
        desc = "Get the latest Tamil news instantly from Vikatan, your #1 online news portal!"
        issue = "Ananda Vikatan - Issue date - 16-december-2026"
        magazine = " ".join("magazine story {}".format(i) for i in range(30))
        pages = [
            _page("https://www.vikatan.com/", "Tamil News Online | Latest Breaking News in Tamil – Vikatan", desc,
                  ["Top stories"], canonical="https://www.vikatan.com/"),
            _page("https://www.vikatan.com/anandavikatan?pfrom=header-submenu", issue, desc, [],
                  canonical="https://www.vikatan.com/anandavikatan", text=magazine),
            _page("https://www.vikatan.com/anandavikatan?pfrom=homepage-wrapper", issue, desc, [],
                  canonical="https://www.vikatan.com/anandavikatan", text=magazine),
            _page("https://www.vikatan.com/archive?magazine=47035", "Archive - Vikatan", desc, [],
                  canonical="https://www.vikatan.com/archive"),
        ]
        found = self.by_id(pages)
        # The two ?pfrom= URLs declare one canonical page: neither their shared
        # title nor their identical body is a defect.
        self.assertEqual(sorted(found), ["duplicate_meta_description"])
        evidence = found["duplicate_meta_description"]["evidence"]
        self.assertIn("3 pages", evidence)
        self.assertIn("https://www.vikatan.com/archive?magazine=47035", evidence)
        self.assertEqual(evidence.count("anandavikatan"), 1)

    def test_templated_but_distinct_pages_are_not_duplicates(self):
        pages = [_page("https://www.rdstation.com/", "RD Station | Marketing, vendas e atendimento com agentes de IA",
                       "Escolha o público da campanha e responda com o histórico do cliente.",
                       ["Agentes de IA para atrair, vender e atender melhor"], canonical="https://www.rdstation.com/")]
        for slug, product, h1 in (("crm", "RD Vendas (RD Station CRM)", "CONHEÇA O RD VENDAS"),
                                  ("marketing", "RD Station Marketing", "CONHEÇA O RD STATION MARKETING"),
                                  ("conversas", "RD Conversas", "CONHEÇA O RD CONVERSAS"),
                                  ("solucoes-integradas", "RD Station Soluções Integradas", "CONHEÇA AS SOLUÇÕES INTEGRADAS")):
            url = "https://www.rdstation.com/demonstracao/{}/".format(slug)
            pages.append(_page(url, "Descubra como usar o {} [DEMOS GRÁTIS]".format(product),
                               "Veja demonstrações gratuitas do {} e tire suas dúvidas.".format(product), [h1], canonical=url))
        self.assertEqual(self.findings(pages), [])

    def test_matching_ignores_case_spacing_and_zero_width_characters(self):
        pages = [_page("https://x.example/a", "Pricing  |  Example", "A", ["Plans​"]),
                 _page("https://x.example/b", "pricing | example", "B", [" plans "]),
                 _page("https://x.example/c", "Pricing | Example Docs", "C", ["Plans for teams"])]
        found = self.by_id(pages)
        self.assertEqual(sorted(found), ["duplicate_h1", "duplicate_title"])
        self.assertIn("2 pages", found["duplicate_title"]["evidence"])
        self.assertNotIn("https://x.example/c", found["duplicate_title"]["evidence"])
        self.assertEqual((found["duplicate_h1"]["dimension"], found["duplicate_h1"]["severity"]), ("structure", "medium"))

    def test_only_indexable_answers_on_different_pages_are_compared(self):
        same = ("Page not found", "Sorry, this page does not exist.", ["Not found"])
        pages = [
            _page("https://x.example/", "Home", "Welcome", ["Home"]),
            _page("https://x.example/old-a", *same, status=404),
            _page("https://x.example/old-b", *same, status=404),
            _page("https://x.example/draft", "Home", "Welcome", ["Home"], noindex=True),
            # A link that redirects to the homepage is the homepage.
            _page("https://x.example/start", "Home", "Welcome", ["Home"], final="https://x.example/"),
            # Missing values are another check's finding, not a shared value.
            _page("https://x.example/p", "", None, [""]),
            _page("https://x.example/q", "", None, [""]),
        ]
        self.assertEqual(self.findings(pages), [])
        self.assertEqual(diagnose._cross_page_findings([diagnose._cross_page_facts(pages[0])]), [])
        self.assertIsNone(diagnose._cross_page_facts({"url": "https://x.example/", "status_code": None}))

    def test_evidence_stays_bounded(self):
        long_title = "Example " * 60
        pages = [_page("https://x.example/{}".format(i), long_title, "D{}".format(i % 3) * 30, ["H"]) for i in range(6)]
        found = self.by_id(pages)
        self.assertLess(len(found["duplicate_title"]["evidence"]), 700)
        self.assertIn("…", found["duplicate_title"]["evidence"])
        self.assertIn("3 groups", found["duplicate_meta_description"]["evidence"])

    def test_samples_carry_the_facts_and_main_adds_the_finding_without_exposing_them(self):
        desc = "One description for the whole site."
        crawls = {
            "https://x.example/a": _page("https://x.example/a", "A | X", desc, ["A"]),
            "https://x.example/b": _page("https://x.example/b", "B | X", desc, ["B"]),
        }

        def run(skill, script, argv, **kwargs):
            if "--check-link" in argv:
                return {"ok": True, "requests": 0, "links": []}
            if skill == "seo-report" and script == "report":
                adds = [argv[i + 1] for i, arg in enumerate(argv) if arg == "--add"]
                self.added = [json.loads(Path(p).read_text(encoding="utf-8"))["data"]["findings"]
                              for p in adds if p.endswith("crosspage.json")]
                return {"ok": True, "action_plan_md": "# Plan"}
            output = Path(argv[argv.index("--out") + 1])
            if skill == "seo-crawl":
                output.write_text(json.dumps({"data": {"pages": [crawls[argv[0]]]}}), encoding="utf-8")
            else:
                output.write_text(json.dumps({"data": {"health_score": 90, "geo_score": 80, "findings": []}}), encoding="utf-8")
            return {"ok": True}

        with tempfile.TemporaryDirectory() as tmp:
            prior = os.getcwd()
            try:
                os.chdir(tmp)
                root = _page("https://x.example/", "X", desc, ["X"])
                Path("crawl.json").write_text(json.dumps({"data": {"site": {}, "pages": [root]}}), encoding="utf-8")
                outputs = {name: Path(name + ".json") for name in ("tech", "content", "schema", "geo", "opportunities")}
                self.added = None
                with patch.object(diagnose, "_run_root", return_value=(outputs, None)), \
                        patch.object(diagnose, "_run_script", side_effect=run):
                    report = diagnose.main(["--crawl", "crawl.json", "--out-dir", "audit",
                                            "--sample-url", "https://x.example/a", "--sample-url", "https://x.example/b"])
                    self.assertEqual([[f["id"] for f in found] for found in self.added], [["duplicate_meta_description"]])
                    self.assertIn("3 pages", self.added[0][0]["evidence"])
                    summary = json.loads(Path("audit/multi-summary.json").read_text(encoding="utf-8"))
                    self.added = None
                    quick = diagnose.main(["--crawl", "crawl.json", "--out-dir", "audit", "--no-samples"])
                    self.assertEqual(self.added, [])
            finally:
                os.chdir(prior)
        for row in report["multi_page"] + summary["pages"]:
            self.assertEqual(set(row) & {"cross_page_facts", "finding_details"}, set())
        self.assertNotIn("paragraph word", json.dumps(report))
        self.assertEqual(quick["multi_page"], [])


class LinkCheckTest(unittest.TestCase):
    """2026-12-13 requester decision D: the representative internal links
    seo-crawl lists get a bounded status check; a status the audit already
    observed is reused instead of requested again."""

    ROOT = "https://shop.example/"

    def crawl(self, links, source=None):
        page = {"url": self.ROOT, "final_url": self.ROOT, "status_code": 200, "internal_links": links}
        if source:
            page["source"] = source
        return {"ok": True, "data": {"site": {"origin": "https://shop.example"}, "pages": [page]}}

    def check(self, links, rows, answer):
        calls = []
        def run(skill, script, argv, **kwargs):
            calls.append((skill, script, list(argv), kwargs))
            return answer(argv)
        with patch.object(diagnose, "_run_script", side_effect=run):
            result = diagnose._link_check(self.crawl(links), rows)
        return result, calls

    def test_reuses_observed_statuses_and_requests_only_the_rest(self):
        links = [self.ROOT, "https://shop.example/pricing", "https://shop.example/docs", "https://shop.example/blog",
                 "https://shop.example/x/bz/es/", "https://shop.example/about"]
        rows = [{"url": "https://shop.example/pricing", "ok": True, "status_code": 200},
                {"url": "https://shop.example/x/bz/es/", "ok": True, "status_code": 404},
                {"url": "https://shop.example/docs", "ok": False, "error": "controlled failure"}]

        def answer(argv):
            asked = [argv[i + 1] for i, arg in enumerate(argv) if arg == "--check-link"]
            return {"ok": True, "requests": 3, "links": [
                {"url": asked[0], "result": "ok", "status": 200, "detail": "HTTP 200"},
                {"url": asked[1], "result": "not_checked", "status": None, "detail": "an intermediary declined the request"}]}
        result, calls = self.check(links, rows, answer)
        self.assertEqual(len(calls), 1)
        skill, script, argv, kwargs = calls[0]
        self.assertEqual((skill, script), ("seo-crawl", "crawl"))
        self.assertEqual([argv[i + 1] for i, arg in enumerate(argv) if arg == "--check-link"],
                         ["https://shop.example/blog", "https://shop.example/about"])
        self.assertLessEqual(kwargs["timeout"], 90)
        by_url = {row["url"]: row for row in result["links"]}
        self.assertEqual([row["url"] for row in result["links"]], crawl.representative_internal_links(links))
        self.assertEqual((by_url[self.ROOT]["result"], by_url[self.ROOT]["source"]), ("ok", "root"))
        self.assertEqual((by_url["https://shop.example/x/bz/es/"]["result"], by_url["https://shop.example/x/bz/es/"]["status"]),
                         ("broken", 404))
        self.assertEqual(by_url["https://shop.example/docs"]["result"], "not_checked")
        self.assertEqual(by_url["https://shop.example/about"]["result"], "not_checked")
        self.assertEqual({k: result[k] for k in ("total", "reachable", "broken", "not_checked", "requests", "reused")},
                         {"total": 6, "reachable": 3, "broken": 1, "not_checked": 2, "requests": 3, "reused": 4})
        finding = diagnose._broken_link_finding(result)
        self.assertEqual((finding["id"], finding["severity"], finding["dimension"], finding["data_tier"]),
                         ("internal_links_broken", "medium", "crawlability", "Measured"))
        self.assertIn("https://shop.example/x/bz/es/ → HTTP 404", finding["evidence"])
        self.assertIn("1 of 4 checked", finding["evidence"])
        plan = diagnose._sample_scope_md(rows, [], result)
        self.assertIn("6 representative internal links: 3 answered without an error, 1 broken, 2 not checked; "
                      "3 extra requests (4 taken from the audits above).", plan)
        self.assertIn("| https://shop.example/x/bz/es/ | Broken | HTTP 404 |", plan)
        self.assertIn("| https://shop.example/about | Not checked | an intermediary declined the request |", plan)
        self.assertNotIn("| https://shop.example/blog |", plan)

    def test_nothing_left_to_request_makes_no_request_and_a_failed_check_is_not_checked(self):
        rows = [{"url": "https://shop.example/pricing", "ok": True, "status_code": 200}]
        result, calls = self.check([self.ROOT, "https://shop.example/pricing"], rows, lambda argv: {"ok": True})
        self.assertEqual((calls, result["requests"], result["broken"]), ([], 0, 0))
        self.assertIsNone(diagnose._broken_link_finding(result))

        def fail(argv):
            raise RuntimeError("seo-crawl failed: timed out")
        result, _ = self.check([self.ROOT, "https://shop.example/blog"], [], fail)
        blog = next(row for row in result["links"] if row["url"] == "https://shop.example/blog")
        self.assertEqual((blog["result"], result["requests"]), ("not_checked", None))
        self.assertNotIn("timed out", json.dumps(result))
        result, _ = self.check([self.ROOT, "https://shop.example/blog"], [], lambda argv: {"ok": True})
        blog = next(row for row in result["links"] if row["url"] == "https://shop.example/blog")
        self.assertEqual((blog["result"], result["requests"]), ("not_checked", None))

    def test_local_files_and_linkless_pages_check_nothing(self):
        with patch.object(diagnose, "_run_script") as run, tempfile.TemporaryDirectory() as tmp:
            self.assertIsNone(diagnose._link_check(self.crawl(["https://shop.example/a"], source="file"), []))
            self.assertEqual(diagnose._link_check(self.crawl([]), [])["total"], 0)
            self.assertEqual(diagnose._page_checks(self.crawl(["https://shop.example/a"], source="file"), [], Path(tmp)), [])
            self.assertEqual(diagnose._page_checks(self.crawl([self.ROOT]), [], Path(tmp)), [])
            self.assertEqual(list(Path(tmp).iterdir()), [])
        run.assert_not_called()

    def test_main_checks_links_merges_the_finding_and_skips_quick_diagnoses(self):
        with tempfile.TemporaryDirectory() as tmp:
            prior = os.getcwd()
            try:
                os.chdir(tmp)
                Path("crawl.json").write_text(json.dumps(self.crawl([self.ROOT, "https://shop.example/gone"])), encoding="utf-8")
                seen = {"checks": 0, "crawls": []}
                def script(skill, name, argv, **kwargs):
                    if skill == "seo-crawl" and "--check-link" not in argv:
                        # The page check cannot fetch the page; the status-only check still runs.
                        seen["crawls"].append(argv[0])
                        raise RuntimeError("seo-crawl failed: connection reset")
                    if "--check-link" in argv:
                        seen["checks"] += 1
                        return {"ok": True, "requests": 2, "links": [
                            {"url": "https://shop.example/gone", "result": "broken", "status": 404, "detail": "HTTP 404"}]}
                    seen["report_args"] = list(argv)
                    return {"ok": True, "action_plan_md": "# Plan"}
                outputs = {name: Path(name + ".json") for name in ("tech", "content", "schema", "geo", "opportunities")}
                with patch.object(diagnose, "_run_root", return_value=(outputs, None)), \
                        patch.object(diagnose, "_run_samples", return_value=[]), \
                        patch.object(diagnose, "_run_script", side_effect=script):
                    report = diagnose.main(["--crawl", "crawl.json", "--out-dir", "audit"])
                    args = seen["report_args"]
                    adds = [args[i + 1] for i, arg in enumerate(args) if arg == "--add"]
                    links_add = next((path for path in adds if path.endswith("links.json")), None)
                    self.assertEqual(report["link_check"]["broken"], 1)
                    self.assertEqual(report["link_check"]["requests"], 2)
                    self.assertIsNotNone(links_add)
                    added = json.loads(Path(links_add).read_text(encoding="utf-8"))["data"]["findings"]
                    self.assertEqual([f["id"] for f in added], ["internal_links_broken"])
                    self.assertIn("| https://shop.example/gone | Broken | HTTP 404 |", report["action_plan_md"])
                    self.assertEqual(seen["crawls"], ["https://shop.example/gone"])
                    quick = diagnose.main(["--crawl", "crawl.json", "--out-dir", "audit", "--no-samples"])
                self.assertEqual(seen["checks"], 1)
                self.assertEqual(seen["crawls"], ["https://shop.example/gone"])
                self.assertEqual(quick["page_checks"], [])
                self.assertIsNone(quick["link_check"])
                self.assertNotIn("Representative link status", quick["action_plan_md"])
            finally:
                os.chdir(prior)


def _detailed(fid, dimension, severity, title, evidence):
    return {**_finding(fid, severity, title, evidence), "dimension": dimension}


class PageCheckTest(unittest.TestCase):
    """2026-12-14 requester decision (option 1): the representative links the
    five full audits do not cover only had their status requested, so known
    page defects there went unreported (vuejs.org /ecosystem/themes repeats
    one H1 many times; vikatan.com /archive and /anandavikatan reuse the
    homepage description). Each is now fetched once instead of the status
    request and checked for page-level problems."""

    ROOT = "https://shop.example/"
    LINKS = [ROOT, "https://shop.example/pricing", "https://shop.example/themes", "https://shop.example/team",
             "https://shop.example/old", "https://shop.example/gone", "https://shop.example/down",
             "https://shop.example/themes-copy"]
    SAMPLES = [{"url": "https://shop.example/pricing", "ok": True, "status_code": 200,
                "page_evidence": {"url": "https://shop.example/pricing"}}]

    def crawl(self, links, source=None, root=None):
        page = {**(root or {}), "url": self.ROOT, "final_url": self.ROOT, "status_code": 200, "internal_links": links}
        if source:
            page["source"] = source
        return {"ok": True, "data": {"site": {"origin": "https://shop.example"}, "pages": [page]}}

    def fake_script(self, pages, audits, statuses=None):
        """seo-crawl writes pages[url] (or raises it), seo-tech-audit writes
        audits[requested url], --check-link answers from statuses."""
        self.calls = []

        def run(skill, script, argv, **kwargs):
            self.calls.append((skill, list(argv), kwargs))
            if "--check-link" in argv:
                asked = [argv[i + 1] for i, arg in enumerate(argv) if arg == "--check-link"]
                return {"ok": True, "requests": len(asked), "links": [(statuses or {})[url] for url in asked]}
            if skill == "seo-report":
                adds = [argv[i + 1] for i, arg in enumerate(argv) if arg == "--add"]
                self.cross_page = [json.loads(Path(p).read_text(encoding="utf-8"))["data"]["findings"]
                                   for p in adds if p.endswith("crosspage.json")]
                return {"ok": True, "action_plan_md": "# Plan"}
            output = Path(argv[argv.index("--out") + 1])
            if skill == "seo-crawl":
                page = pages[argv[0]]
                if isinstance(page, Exception):
                    raise page
                output.write_text(json.dumps({"ok": True, "data": {"site": {}, "pages": [page]}}), encoding="utf-8")
            else:
                source = argv[argv.index("--input") + 1]
                requested = json.loads(Path(source).read_text(encoding="utf-8"))["data"]["pages"][0]["requested_url"]
                output.write_text(json.dumps({"ok": True, "data": {"health_score": 70, "findings": audits.get(requested, [])}}),
                                  encoding="utf-8")
            return {"ok": True}
        return run

    def test_other_representative_pages_get_one_fetch_and_a_page_level_check(self):
        themes = "https://shop.example/themes"
        pages = {
            themes: _page(themes, "Themes", "Theme gallery", ["Themes"] * 3),
            "https://shop.example/team": _page("https://shop.example/team", "Team | Shop", "Who we are", ["Team"]),
            # Redirects to the root page, and to a page checked just before it.
            "https://shop.example/old": _page("https://shop.example/old", "Shop", "Shop", ["Shop"], final=self.ROOT),
            "https://shop.example/themes-copy": _page("https://shop.example/themes-copy", "Themes", "Theme gallery",
                                                      ["Themes"] * 3, final=themes),
            "https://shop.example/gone": _page("https://shop.example/gone", "Not found", "", [], status=404),
            "https://shop.example/down": RuntimeError("seo-crawl failed: connection reset"),
        }
        repeated = [_detailed("h1_multiple", "structure", "medium", "Multiple H1 headings", "3 h1 elements"),
                    _detailed("h1_repeated_text", "structure", "medium", "H1 text is repeated", "Themes x3")]
        audits = {
            themes: repeated + [
                # Other checks are left to the full audits.
                _detailed("canonical_missing", "indexability", "low", "No canonical URL declared", "none"),
                _detailed("heading_skip", "structure", "medium", "Heading levels skip a level", "order [3, 1, 4]"),
                _detailed("thin_content", "content_meta", "medium", "Thin page content", "80 words"),
                _detailed("no_structured_data", "schema", "medium", "No structured data (JSON-LD)", "none"),
                _detailed("img_alt_missing", "media", "medium", "Images missing alt text", "2 of 9")],
            "https://shop.example/team": [_detailed("title_long", "content_meta", "low", "Title may truncate", "71 chars"),
                                          _detailed("viewport_missing", "mobile", "high", "No mobile viewport meta", "none")],
            "https://shop.example/themes-copy": repeated,
        }
        statuses = {"https://shop.example/down": {"url": "https://shop.example/down", "result": "broken", "status": None,
                                                  "detail": "unreachable: connection failed"}}
        with tempfile.TemporaryDirectory() as tmp, \
                patch.object(diagnose, "_run_script", side_effect=self.fake_script(pages, audits, statuses)):
            checks = diagnose._page_checks(self.crawl(self.LINKS), self.SAMPLES, Path(tmp))
            link_check = diagnose._link_check(self.crawl(self.LINKS), self.SAMPLES, checks)
            kept = {json.loads(p.read_text(encoding="utf-8"))["data"]["pages"][0]["requested_url"]
                    for p in Path(tmp).rglob("crawl.json")}
            audited = len(list(Path(tmp).rglob("tech.json")))

        fetched = [argv[0] for skill, argv, _ in self.calls if skill == "seo-crawl" and "--check-link" not in argv]
        # Every link the samples and the root do not cover, fetched once,
        # without robots.txt and within a bounded process time.
        self.assertEqual(sorted(fetched), sorted(self.LINKS[2:]))
        for skill, argv, kwargs in self.calls:
            if skill == "seo-crawl" and "--check-link" not in argv:
                self.assertIn("--no-robots", argv)
                self.assertLessEqual(kwargs["timeout"], 60)
        # Only answered pages that are not already audited are checked.
        audited_pages = sorted(
            Path(argv[argv.index("--input") + 1]).parent.name
            for skill, argv, _ in self.calls if skill == "seo-tech-audit"
        )
        self.assertEqual(audited_pages, ["page-check-1", "page-check-2", "page-check-6"])
        by_url = {row["url"]: row for row in checks}
        self.assertEqual(list(by_url), self.LINKS[2:])
        self.assertEqual(by_url[themes]["findings"], [{"id": "h1_multiple", "severity": "medium"},
                                                      {"id": "h1_repeated_text", "severity": "medium"}])
        self.assertEqual(by_url["https://shop.example/team"]["findings"], [])
        for url in ("https://shop.example/old", "https://shop.example/themes-copy"):
            self.assertTrue(by_url[url]["same_page_as_audited"], url)
            self.assertNotIn("findings", by_url[url])
        self.assertEqual(by_url["https://shop.example/gone"]["status_code"], 404)
        self.assertNotIn("findings", by_url["https://shop.example/gone"])
        self.assertFalse(by_url["https://shop.example/down"]["ok"])
        # Records stay only for the pages checked here.
        self.assertEqual(kept, {themes, "https://shop.example/team", "https://shop.example/gone"})
        self.assertEqual(audited, 2)

        # The fetch gives the link status; only the unfetched link is requested.
        asked = [argv for skill, argv, _ in self.calls if "--check-link" in argv]
        self.assertEqual([[a for i, a in enumerate(argv) if i and argv[i - 1] == "--check-link"] for argv in asked],
                         [["https://shop.example/down"]])
        links = {row["url"]: row for row in link_check["links"]}
        self.assertEqual((links[themes]["result"], links[themes]["source"]), ("ok", "page_check"))
        self.assertEqual((links["https://shop.example/gone"]["result"], links["https://shop.example/gone"]["status"]),
                         ("broken", 404))
        self.assertEqual(links["https://shop.example/down"]["result"], "broken")
        self.assertEqual((link_check["broken"], link_check["requests"]), (2, 1))

        plan = diagnose._sample_scope_md(self.SAMPLES, [], link_check, None, checks)
        self.assertIn("- 6 more representative pages were fetched once each for a page-level check of indexing, title, "
                      "description and H1 (no GEO score): 1 with findings, "
                      "1 without, 2 landed on a page audited above, 1 answered with an error status, "
                      "1 could not be checked.", plan)
        self.assertIn("| https://shop.example/themes | medium | Multiple H1 headings | 3 h1 elements |\n"
                      "|  | medium | H1 text is repeated | Themes x3 |", plan)
        for absent in ("https://shop.example/team", "No structured data", "Images missing alt", "viewport",
                       "No canonical URL", "Heading levels", "Thin page", "themes-copy | medium"):
            self.assertNotIn(absent, plan)
        # The page check sits above the link status that reuses its statuses.
        self.assertLess(plan.index("page-level check"), plan.index("Representative link status"))

    def test_checked_pages_join_the_cross_page_comparison_and_stay_compact_in_the_envelope(self):
        """vikatan.com: the homepage description reused on /anandavikatan and
        /archive was reported only when those pages were compared."""
        desc = "One description for the whole site."
        links = [self.ROOT, "https://shop.example/a", "https://shop.example/b"]
        pages = {url: _page(url, "Page " + url[-1], desc, ["Page " + url[-1]]) for url in links[1:]}
        with tempfile.TemporaryDirectory() as tmp:
            prior = os.getcwd()
            try:
                os.chdir(tmp)
                root = _page(self.ROOT, "Shop", desc, ["Shop"])
                Path("crawl.json").write_text(json.dumps(self.crawl(links, root=root)), encoding="utf-8")
                outputs = {name: Path(name + ".json") for name in ("tech", "content", "schema", "geo", "opportunities")}
                self.cross_page = None
                with patch.object(diagnose, "_run_root", return_value=(outputs, None)), \
                        patch.object(diagnose, "_run_samples", return_value=[]), \
                        patch.object(diagnose, "_run_script", side_effect=self.fake_script(pages, {})):
                    report = diagnose.main(["--crawl", "crawl.json", "--out-dir", "audit"])
                summary = json.loads(Path("audit/multi-summary.json").read_text(encoding="utf-8"))
            finally:
                os.chdir(prior)
        self.assertEqual([[f["id"] for f in found] for found in self.cross_page], [["duplicate_meta_description"]])
        self.assertIn("3 pages share the meta description", self.cross_page[0][0]["evidence"])
        self.assertIn("https://shop.example/b", self.cross_page[0][0]["evidence"])
        self.assertEqual([row["url"] for row in report["page_checks"]], links[1:])
        self.assertEqual(report["page_checks"], summary["page_checks"])
        for row in report["page_checks"]:
            self.assertEqual(set(row) & {"cross_page_facts", "finding_details"}, set())
        self.assertNotIn("paragraph word", json.dumps(report))
        self.assertEqual(report["link_check"]["requests"], 0)

    def test_the_real_technical_audit_supplies_the_kept_findings(self):
        """The page check keeps seo-tech-audit's own finding ids; run the real
        audit on a page with a canonical to another URL, no description and one
        H1 written twice."""
        url = "https://shop.example/themes"
        html = ('<html><head><title>Themes</title><link rel="canonical" href="https://shop.example/">'
                '</head><body><h1>Themes</h1><p>Pick a theme.</p><h1>Themes</h1></body></html>')
        page = crawl.extract_fields(html, url, status=200, response_time_ms=50, fetched_at="2026-12-14T00:00:00Z")
        page["requested_url"] = url
        real = diagnose._run_script

        def run(skill, script, argv, **kwargs):
            if skill == "seo-crawl":
                Path(argv[argv.index("--out") + 1]).write_text(
                    json.dumps({"ok": True, "data": {"site": {}, "pages": [page]}}), encoding="utf-8")
                return {"ok": True}
            return real(skill, script, argv, **kwargs)
        with tempfile.TemporaryDirectory() as tmp, patch.object(diagnose, "_run_script", side_effect=run):
            checks = diagnose._page_checks(self.crawl([self.ROOT, url]), [], Path(tmp))
        self.assertEqual(sorted(f["id"] for f in checks[0]["findings"]),
                         ["canonical_elsewhere", "h1_multiple", "h1_repeated_text", "meta_desc_missing"])

    def test_pages_not_started_within_the_budget_get_the_status_check(self):
        links = [self.ROOT, "https://shop.example/a", "https://shop.example/b"]
        statuses = {url: {"url": url, "result": "ok", "status": 200, "detail": "HTTP 200"} for url in links[1:]}
        with tempfile.TemporaryDirectory() as tmp, patch.object(diagnose, "PAGE_CHECK_BUDGET", 0), \
                patch.object(diagnose, "_run_script", side_effect=self.fake_script({}, {}, statuses)):
            checks = diagnose._page_checks(self.crawl(links), [], Path(tmp))
            link_check = diagnose._link_check(self.crawl(links), [], checks)
            self.assertEqual(list(Path(tmp).iterdir()), [])
        self.assertEqual([row["ok"] for row in checks], [False, False])
        self.assertEqual([skill for skill, _, _ in self.calls], ["seo-crawl"])
        self.assertEqual((link_check["reachable"], link_check["requests"]), (3, 2))
        self.assertIn("2 could not be checked", diagnose._page_check_md(checks)[2])


if __name__ == "__main__":
    unittest.main()
