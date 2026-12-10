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
            finally:
                os.chdir(prior)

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
        picks = diagnose._representative_samples(self.crawl())
        self.assertEqual(len(picks), diagnose.MAX_SAMPLE_URLS)
        self.assertNotIn(self.ROOT, picks)
        self.assertIn("https://shop.example/pricing", picks)
        # The same page under a fragment is the page itself too.
        self.assertNotIn("https://shop.example/#top", picks)
        expected = [link for link in crawl.representative_internal_links(self.LINKS)
                    if link not in (self.ROOT, "https://shop.example/#top")][:diagnose.MAX_SAMPLE_URLS]
        self.assertEqual(picks, expected)

    def test_local_file_or_linkless_crawl_samples_nothing(self):
        self.assertEqual(diagnose._representative_samples(self.crawl(source="file")), [])
        self.assertEqual(diagnose._representative_samples(self.crawl(links=[self.ROOT])), [])

    def _main(self, extra):
        with tempfile.TemporaryDirectory() as tmp:
            prior = os.getcwd()
            try:
                os.chdir(tmp)
                Path("crawl.json").write_text(json.dumps(self.crawl()), encoding="utf-8")
                seen = {}
                def samples(urls, out_dir):
                    seen["urls"] = list(urls)
                    return [
                        {"url": url, "ok": False, "error": "controlled failure"}
                        if i == 2 else {"url": url, "ok": True,
                            "status_code": 404 if i == 1 else 200,
                            "health_score": 60 if i == 1 else 96, "geo_score": 80,
                            "critical": 1 if i == 1 else 0, "high": 0,
                            "page_evidence": {"url": url}}
                        for i, url in enumerate(urls)
                    ]
                with patch.object(diagnose, "_run_root", return_value=({"tech": "t", "content": "c", "schema": "s",
                                  "geo": "g", "opportunities": "o"}, None)), \
                     patch.object(diagnose, "_run_samples", side_effect=samples), \
                     patch.object(diagnose, "_run_script", return_value={"ok": True,
                         "action_plan_md": "# SEO/GEO Action Plan\n\n- URL: https://shop.example/\n"}):
                    result = diagnose.main(["--crawl", "crawl.json", "--out-dir", "audit", *extra])
                summary = json.loads(Path("audit/multi-summary.json").read_text(encoding="utf-8"))
                return result, seen["urls"], summary
            finally:
                os.chdir(prior)

    def test_main_samples_representative_pages_by_default(self):
        result, urls, summary = self._main([])
        self.assertEqual(urls, diagnose._representative_samples(self.crawl()))
        self.assertEqual(result["sample_source"], "representative")
        self.assertEqual(summary["sample_source"], "representative")
        plan = result["action_plan_md"]
        self.assertIn("# SEO/GEO Action Plan\n\n- URL: https://shop.example/", plan)
        self.assertIn("| https://shop.example/pricing | Completed | 200 | 96 | 80 | 0 / 0 |", plan)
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

    def test_explicit_samples_or_no_samples_win(self):
        result, urls, _ = self._main(["--sample-url", "https://shop.example/pricing"])
        self.assertEqual((urls, result["sample_source"]), (["https://shop.example/pricing"], "explicit"))
        result, urls, _ = self._main(["--no-samples"])
        self.assertEqual((urls, result["sample_source"]), ([], "none"))
        self.assertIn("No additional pages were audited.", result["action_plan_md"])
        with self.assertRaises(ValueError):
            self._main(["--no-samples", "--sample-url", "https://shop.example/pricing"])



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


if __name__ == "__main__":
    unittest.main()
