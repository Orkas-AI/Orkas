"""Unit tests for seo-report dashboard + action plan + schema validation."""

import json
import os
import sys
import tempfile
import unittest
import builtins
import io
from unittest.mock import patch

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "scripts"))

from report import build_action_plan, build_dashboard, merge_audits, validate_dashboard  # noqa: E402
from report import validate_data_tiers, _DATA_TIERS  # noqa: E402
from report import _tone_for_percent, _health_tone, _data_of_optional  # noqa: E402
from report import main as report_main  # noqa: E402
import report as report_module  # noqa: E402

AUDIT = {"ok": True, "data": {
    "health_score": 51,
    "dimension_scores": {"security": 100, "indexability": 88, "content_meta": 76,
                         "structure": 94, "schema": 94, "i18n": 98, "media": 94,
                         "mobile": 100, "crawlability": 98},
    "summary": {"critical": 1, "high": 1, "medium": 2, "low": 1, "total": 5},
    "findings": [
        {"id": "noindex", "dimension": "indexability", "severity": "critical",
         "title": "Page is marked noindex", "evidence": "meta robots = 'noindex'",
         "recommendation": "Remove noindex.", "leading_indicator": "indexable on recrawl",
         "failure_criterion": "still noindex", "data_tier": "Measured"},
        {"id": "meta_desc_missing", "dimension": "content_meta", "severity": "high",
         "title": "Missing meta description", "evidence": "no meta description",
         "recommendation": "Add a description.", "leading_indicator": "CTR up",
         "failure_criterion": "CTR flat", "data_tier": "Measured"},
        {"id": "no_structured_data", "dimension": "schema", "severity": "medium",
         "title": "No structured data", "evidence": "0 JSON-LD", "recommendation": "Add JSON-LD.",
         "leading_indicator": "rich-result eligible", "failure_criterion": "none", "data_tier": "Measured"},
    ],
    "meta": {"url": "https://x.com/", "fetched_at": "2026-06-24T00:00:00Z"},
}}

OPPORTUNITIES = {"ok": True, "data": {
    "summary": {"total": 2, "measured": 1, "estimated": 1},
    "opportunities": [
        {"query": "open source ai assistant", "type": "quick_win", "source": "gsc",
         "data_tier": "Measured", "target_page_url": "https://x.com/",
         "current_signal": "position 11.2, 800 impressions, CTR 1.2%",
         "priority_score": 88, "priority": "High", "confidence": "High",
         "recommended_action": "Rewrite title/meta and add answer-first copy.",
         "leading_indicator": "CTR improves by 20%", "failure_criterion": "CTR stays flat"},
        {"query": "best local ai tools", "type": "geo_gap", "source": "geo-probe",
         "data_tier": "Estimated", "target_page_url": "https://x.com/",
         "current_signal": "brand absent", "priority_score": 63, "priority": "Medium",
         "confidence": "Medium", "recommended_action": "Add quotable FAQ.",
         "leading_indicator": "brand cited", "failure_criterion": "still absent"},
    ],
}}

GEO_PROBE = {"ok": True, "data": {
    "brand": "X", "domain": "x.com", "answers_scored": 2, "retrieval_answers": 1,
    "share_of_voice": 0.5, "citation_rate": 0.25, "brand_mentions": 1,
    "domain_citations": 1, "competitor_share": {"Cline": 0.5},
    "data_tier": "Estimated",
    "per_answer": [
        {"query": "best local ai tools", "model": "m", "mode": "retrieval",
         "result": "cited", "domain_cited": True, "context_corroborated": True},
        {"query": "best ai coding agent", "model": "m", "mode": "param",
         "result": "absent", "domain_cited": False, "context_corroborated": False},
    ],
}}


class DashboardTest(unittest.TestCase):
    def setUp(self):
        self.db = build_dashboard(AUDIT)

    def test_valid_against_schema(self):
        validate_dashboard(self.db)  # must not raise
        self.assertEqual(self.db["schema_version"], 1)
        self.assertEqual(self.db["root"]["type"], "Stack")

    def test_contains_expected_widgets(self):
        types = _collect_types(self.db["root"])
        for t in ("Metric", "Grid", "Chart", "Table", "Alert"):
            self.assertIn(t, types)

    def test_health_metric_tone_negative_when_low(self):
        first = self.db["root"]["children"][0]
        self.assertEqual(first["type"], "Metric")
        self.assertEqual(first["props"]["value"], "51")
        self.assertEqual(first["props"]["tone"], "warning")  # 50<=51<80

    def test_chart_points_have_xy(self):
        chart = next(c for c in self.db["root"]["children"] if c["type"] == "Chart")
        self.assertTrue(all("x" in p and "y" in p for p in chart["props"]["data"]))

    def test_no_findings_still_valid(self):
        empty = {"data": {"health_score": 100, "dimension_scores": {"security": 100},
                          "summary": {"critical": 0, "high": 0, "medium": 0, "low": 0, "total": 0},
                          "findings": [], "meta": {"url": "https://x.com/"}}}
        db = build_dashboard(empty)
        validate_dashboard(db)
        types = _collect_types(db["root"])
        self.assertNotIn("Alert", types)  # no critical/high → no alert
        self.assertNotIn("Table", types)  # no findings → no table


class ValidatorTest(unittest.TestCase):
    def test_rejects_unknown_type(self):
        with self.assertRaises(ValueError):
            validate_dashboard({"schema_version": 1, "root": {"type": "Bogus", "props": {}}})

    def test_rejects_bad_schema_version(self):
        with self.assertRaises(ValueError):
            validate_dashboard({"schema_version": 2, "root": {"type": "Stack", "props": {}}})

    def test_rejects_bad_chart_kind(self):
        with self.assertRaises(ValueError):
            validate_dashboard({"schema_version": 1, "root": {"type": "Chart",
                "props": {"kind": "donut", "data": [{"x": "a", "y": 1}]}}})

    def test_rejects_metric_without_value(self):
        with self.assertRaises(ValueError):
            validate_dashboard({"schema_version": 1, "root": {"type": "Metric", "props": {"label": "x"}}})

    def test_rejects_bad_tone(self):
        with self.assertRaises(ValueError):
            validate_dashboard({"schema_version": 1, "root": {"type": "Metric",
                "props": {"label": "x", "value": "1", "tone": "magenta"}}})


class ActionPlanTest(unittest.TestCase):
    def setUp(self):
        self.md = build_action_plan(AUDIT)

    def test_header_and_sections(self):
        self.assertIn("# SEO/GEO Action Plan", self.md)
        self.assertIn("https://x.com/", self.md)
        self.assertIn("## Critical — fix first", self.md)
        self.assertIn("## High", self.md)

    def test_falsifiable_lines_present(self):
        self.assertIn("Leading indicator:", self.md)
        self.assertIn("Failure criterion:", self.md)

    def test_empty_plan(self):
        md = build_action_plan({"data": {"findings": [], "summary": {}, "meta": {"url": "u"},
                                         "health_score": 100}})
        self.assertIn("No technical issues found", md)


class PageEvidenceTest(unittest.TestCase):
    def render(self, pages):
        with tempfile.TemporaryDirectory() as tmp:
            audit_path = os.path.join(tmp, 'audit.json')
            crawl_path = os.path.join(tmp, 'crawl.json')
            for target, value in [(audit_path, AUDIT), (crawl_path, {'data': {'pages': pages}})]:
                with open(target, 'w', encoding='utf-8') as handle:
                    json.dump(value, handle)
            return report_main(['--audit', audit_path, '--crawl', crawl_path])

    def test_returns_page_meaning_for_different_sites_without_changing_existing_report(self):
        for url, title, heading, paragraph in [
            ('https://example.com/pricing', 'Plans', 'Choose your plan', 'Compare limits and billing terms.'),
            ('https://other.example/compare/a', 'Comparison', 'Compare workflows', 'These capabilities differ by product.'),
            ('https://third.example/use-cases/research', 'Research', 'Review your sources', 'Collect and verify research evidence.'),
        ]:
            with self.subTest(url=url):
                page = {'url': url, 'title': title, 'h1s': [heading], 'canonical': url,
                        'meta_description': 'Page description', 'first_paragraph': paragraph, 'source': 'file'}
                result = self.render([page])
                evidence = result['page_evidence']
                for field, expected in page.items():
                    self.assertEqual(evidence[field], expected)
                self.assertEqual(evidence['truncated_fields'], [])
                self.assertEqual(result['dashboard'], build_dashboard(AUDIT))
                self.assertEqual(result['action_plan_md'], build_action_plan(AUDIT))
                self.assertEqual(result['health_score'], 51)

    def test_missing_evidence_stays_unknown_and_absent_pages_add_no_claim(self):
        evidence = self.render([{'url': 'https://example.com/'}])['page_evidence']
        for field in ['canonical', 'h1s', 'meta_description', 'first_paragraph', 'source']:
            self.assertIsNone(evidence[field])
        self.assertEqual(evidence['truncated_fields'], [])
        for pages in [[], [None]]:
            self.assertNotIn('page_evidence', self.render(pages))

    def test_bounds_unicode_and_escaped_content_without_turning_partial_urls_into_targets(self):
        long_text = '\"\\\n\x00中😀' * 2000
        page = {'url': 'https://example.com/' + 'x' * 10000, 'canonical': 'https://example.com/' + 'y' * 10000,
                'title': long_text, 'meta_description': long_text, 'first_paragraph': long_text,
                'h1s': [long_text] * 100, 'source': 'file', 'truncated': True,
                'text_sample': 'RAW_BODY_NOT_FOR_INLINE_EVIDENCE' * 20000}
        evidence = self.render([page])['page_evidence']
        self.assertLessEqual(len(json.dumps(evidence, ensure_ascii=False).encode('utf-8')), 8192)
        self.assertEqual(len(evidence['h1s']), 4)
        self.assertIsNone(evidence['url'])
        self.assertIsNone(evidence['canonical'])
        self.assertTrue(evidence['source_truncated'])
        self.assertEqual(set(evidence['truncated_fields']),
                         {'url', 'canonical', 'title', 'meta_description', 'first_paragraph', 'h1s'})
        for field in ['title', 'meta_description', 'first_paragraph']:
            self.assertTrue(long_text.startswith(evidence[field]))
        self.assertNotIn('RAW_BODY_NOT_FOR_INLINE_EVIDENCE', json.dumps(evidence))

    def test_reports_truncation_only_above_the_encoded_title_boundary(self):
        for length in [253, 254, 255]:
            with self.subTest(length=length):
                evidence = self.render([{'title': 'a' * length}])['page_evidence']
                self.assertEqual(evidence['title'], 'a' * min(length, 254))
                self.assertEqual('title' in evidence['truncated_fields'], length > 254)

    def test_largest_retained_urls_and_all_text_fields_share_the_page_bound(self):
        url = 'https://example.com/' + 'a' * 2026
        page = {key: 'a' * 10000 for key in ['title', 'meta_description', 'first_paragraph']}
        page.update(url=url, canonical=url, h1s=['b' * 10000] * 4, source='file')
        evidence = self.render([page])['page_evidence']
        self.assertEqual(evidence['url'], url)
        self.assertEqual(evidence['canonical'], url)
        self.assertNotIn('url', evidence['truncated_fields'])
        self.assertLessEqual(len(json.dumps(evidence, ensure_ascii=False).encode('utf-8')), 8192)

    def test_malformed_optional_facts_are_not_coerced_into_evidence(self):
        evidence = self.render([{'url': ['wrong-shape'], 'canonical': {}, 'h1s': 'not a list',
                                 'meta_description': {'text': 'not extracted'}, 'title': '\ud800'}])['page_evidence']
        for field in ['url', 'canonical', 'h1s', 'meta_description', 'title']:
            self.assertIsNone(evidence[field])
        self.assertIn('title', evidence['truncated_fields'])


class InputHandleTest(unittest.TestCase):
    def test_closes_real_files_after_valid_or_invalid_json(self):
        real_open = builtins.open
        with tempfile.TemporaryDirectory() as tmp:
            for name, body in [('valid.json', '{"ok":true}'), ('invalid.json', '{invalid')]:
                filename = os.path.join(tmp, name)
                with real_open(filename, 'w', encoding='utf-8') as handle:
                    handle.write(body)
                opened = []
                def track(*args, **kwargs):
                    handle = real_open(*args, **kwargs)
                    opened.append(handle)
                    return handle
                try:
                    with patch('builtins.open', side_effect=track):
                        if name == 'valid.json':
                            self.assertEqual(report_module._load(filename), {'ok': True})
                        else:
                            with self.assertRaises(json.JSONDecodeError):
                                report_module._load(filename)
                    self.assertTrue(opened)
                    self.assertTrue(all(handle.closed for handle in opened))
                finally:
                    for handle in opened:
                        handle.close()

    def test_stdin_remains_owned_by_the_caller(self):
        stream = io.StringIO('{"ok":true}')
        with patch.object(sys, 'stdin', stream):
            self.assertEqual(report_module._load('-'), {'ok': True})
        self.assertFalse(stream.closed)
        stream.close()


class GeoMergeTest(unittest.TestCase):
    def setUp(self):
        self.data = {"data": dict(AUDIT["data"],
            geo_score=72,
            geo_dimensions={"citability": 60, "structure": 80, "multimodal": 70, "authority": 80, "technical": 70},
            entity_status="partial",
            geo_recommendations=[{"dimension": "geo:authority", "title": "No sameAs",
                "evidence": "no sameAs", "recommendation": "Add sameAs.",
                "leading_indicator": "entity recognized", "failure_criterion": "still ambiguous",
                "data_tier": "Estimated"}])}

    def test_dashboard_has_geo_metric_and_chart(self):
        db = build_dashboard(self.data)
        validate_dashboard(db)
        kids = db["root"]["children"]
        metrics = [c for c in kids if c["type"] == "Metric"]
        self.assertTrue(any(m["props"]["label"] == "GEO Score" for m in metrics))
        charts = [c for c in kids if c["type"] == "Chart"]
        self.assertEqual(len(charts), 2)  # SEO dims + GEO dims

    def test_action_plan_has_geo_section(self):
        md = build_action_plan(self.data)
        self.assertIn("## GEO (Generative Engine Optimization)", md)
        self.assertIn("GEO score: 72/100", md)
        self.assertIn("Entity resolution: partial", md)


class OpportunityAndProbeTest(unittest.TestCase):
    def test_dashboard_has_opportunity_and_probe_sections(self):
        db = build_dashboard(AUDIT, opportunities_obj=OPPORTUNITIES, geo_probe_obj=GEO_PROBE)
        validate_dashboard(db)
        text = str(db)
        self.assertIn("Keyword opportunities", text)
        self.assertIn("GEO Mention SoV", text)
        self.assertIn("open source ai assistant", text)
        self.assertIn("Cline", text)

    def test_action_plan_has_opportunity_and_probe_sections(self):
        md = build_action_plan(AUDIT, opportunities_obj=OPPORTUNITIES, geo_probe_obj=GEO_PROBE)
        self.assertIn("## Keyword Opportunities", md)
        self.assertIn("K1. open source ai assistant", md)
        self.assertIn("## GEO Share-of-Voice Snapshot", md)
        self.assertIn("Mention SoV: 50%", md)

    def test_action_plan_names_an_unconfirmed_owner_page(self):
        # A property-level console row has no page dimension (seo-opportunity
        # leaves target_page_url empty); the plan must not print "None".
        opp = dict(OPPORTUNITIES["data"]["opportunities"][0], target_page_url=None)
        md = build_action_plan(AUDIT, opportunities_obj={"ok": True, "data": {"opportunities": [opp]}})
        self.assertIn("- Target page: unconfirmed (needs query+page rows)", md)
        self.assertNotIn("Target page: None", md)


class HelperFunctionTest(unittest.TestCase):
    def test_tone_for_percent_thresholds(self):
        self.assertEqual(_tone_for_percent(0.25), "positive")
        self.assertEqual(_tone_for_percent(0.24), "warning")
        self.assertEqual(_tone_for_percent(0.05), "warning")
        self.assertEqual(_tone_for_percent(0.04), "neutral")
        self.assertEqual(_tone_for_percent(1), "positive")

    def test_health_tone_bands(self):
        self.assertEqual([_health_tone(s) for s in (80, 79, 50, 49, 100, 0)],
                         ["positive", "warning", "warning", "negative", "positive", "negative"])

    def test_data_of_optional_recovery(self):
        self.assertEqual(_data_of_optional(None), {})
        self.assertEqual(_data_of_optional({"data": None}), {})
        self.assertEqual(_data_of_optional({"data": {"a": 1}}), {"a": 1})
        self.assertEqual(_data_of_optional({"a": 1}), {"a": 1})
        self.assertEqual(_data_of_optional([1, 2]), {})


class ValidatorEdgeTest(unittest.TestCase):
    def test_rejects_root_missing(self):
        with self.assertRaisesRegex(ValueError, "root missing"):
            validate_dashboard({"schema_version": 1})

    def test_rejects_chart_empty_data(self):
        with self.assertRaises(ValueError):
            validate_dashboard({"schema_version": 1, "root": {"type": "Chart",
                "props": {"kind": "bar", "data": []}}})

    def test_rejects_chart_point_x_only(self):
        with self.assertRaises(ValueError):
            validate_dashboard({"schema_version": 1, "root": {"type": "Chart",
                "props": {"kind": "bar", "data": [{"x": "a"}]}}})

    def test_accepts_chart_point_label_value(self):
        # look-alike of x/y points: label/value is the alternate accepted shape
        validate_dashboard({"schema_version": 1, "root": {"type": "Chart",
            "props": {"kind": "pie", "data": [{"label": "a", "value": 1}]}}})  # must not raise

    def test_rejects_table_missing_rows(self):
        with self.assertRaises(ValueError):
            validate_dashboard({"schema_version": 1, "root": {"type": "Table",
                "props": {"columns": []}}})

    def test_rejects_nested_child_with_path(self):
        spec = {"schema_version": 1, "root": {"type": "Stack", "props": {},
            "children": [{"type": "Metric", "props": {"label": "x"}}]}}
        with self.assertRaises(ValueError) as ctx:
            validate_dashboard(spec)
        self.assertIn("root>Stack[0]", str(ctx.exception))


def _mk_finding(i):
    return {"severity": "medium", "dimension": "schema", "title": "Issue {}".format(i),
            "recommendation": "Fix {}".format(i), "evidence": "ev {}".format(i),
            "leading_indicator": "li", "failure_criterion": "fc"}


def _tables(db):
    return [c for c in db["root"]["children"] if c["type"] == "Table"]


def _table_with_label(db, label):
    return next(t for t in _tables(db)
                if any(col["label"] == label for col in t["props"]["columns"]))


class ProbeAndTruncationTest(unittest.TestCase):
    def test_failed_probe_omits_geo_section(self):
        db = build_dashboard(AUDIT, geo_probe_obj={"ok": False, "data": None})
        validate_dashboard(db)
        self.assertNotIn("GEO Mention SoV", str(db))

    def test_findings_table_truncates_at_14_with_note(self):
        audit = {"data": {"health_score": 20, "dimension_scores": {"schema": 50},
                          "summary": {"critical": 0, "high": 0, "medium": 16, "low": 0, "total": 16},
                          "findings": [_mk_finding(i) for i in range(16)],
                          "meta": {"url": "https://x.com/"}}}
        db = build_dashboard(audit)
        validate_dashboard(db)
        findings_table = _table_with_label(db, "Severity")
        self.assertEqual(len(findings_table["props"]["rows"]), 14)
        self.assertIn("+2 more findings", str(db))

        # boundary: exactly 14 findings produces no "more findings" note
        audit14 = {"data": {"health_score": 20, "dimension_scores": {"schema": 50},
                            "summary": {"critical": 0, "high": 0, "medium": 14, "low": 0, "total": 14},
                            "findings": [_mk_finding(i) for i in range(14)],
                            "meta": {"url": "https://x.com/"}}}
        db14 = build_dashboard(audit14)
        validate_dashboard(db14)
        self.assertEqual(len(_table_with_label(db14, "Severity")["props"]["rows"]), 14)
        self.assertNotIn("more findings", str(db14))

    def test_opportunity_table_truncates_at_10(self):
        opps = [{"query": "q{}".format(i), "type": "quick_win", "priority": "High",
                 "priority_score": 50, "data_tier": "Measured"} for i in range(11)]
        db = build_dashboard(AUDIT, opportunities_obj={"data": {"opportunities": opps}})
        validate_dashboard(db)
        opp_table = _table_with_label(db, "Query")
        self.assertEqual(len(opp_table["props"]["rows"]), 10)
        self.assertIn("+1 more keyword opportunities", str(db))

    def test_empty_opportunities_omits_section(self):
        db = build_dashboard(AUDIT, opportunities_obj={"data": {"opportunities": []}})
        validate_dashboard(db)  # still passes
        self.assertNotIn("Keyword opportunities", str(db))


class UrlFallbackAndFormattingTest(unittest.TestCase):
    def test_footer_and_header_use_final_url_fallback(self):
        audit = {"data": {"health_score": 50, "dimension_scores": {}, "summary": {},
                          "findings": [], "meta": {"final_url": "https://final.example/"}}}
        db = build_dashboard(audit)
        footer = db["root"]["children"][-1]
        self.assertEqual(footer["type"], "Markdown")
        self.assertIn("Diagnosed `https://final.example/`", footer["props"]["text"])
        md = build_action_plan(audit)
        self.assertIn("- URL: https://final.example/", md)

    def test_action_plan_geo_percent_formatting(self):
        probe = {"share_of_voice": 0.333, "citation_rate": 0.125,
                 "competitor_share": {"Cline": 0.5, "Foo": 0.125}, "per_answer": []}
        md = build_action_plan(AUDIT, geo_probe_obj=probe)
        self.assertIn("Mention SoV: 33%", md)
        self.assertIn("Citation rate: 12%", md)  # banker's rounding: 12.5 -> 12
        self.assertIn("Competitor share: Cline 50%, Foo 12%", md)


def _collect_types(node, acc=None):
    acc = acc if acc is not None else set()
    acc.add(node.get("type"))
    for ch in node.get("children", []) or []:
        _collect_types(ch, acc)
    return acc


class GeoProbeTruncationTest(unittest.TestCase):
    def test_geo_probe_rows_truncated_with_note(self):
        probe = {"data": {"share_of_voice": 0.1, "citation_rate": 0.1, "answers_scored": 9,
                          "data_tier": "Estimated",
                          "per_answer": [{"query": "q{}".format(i), "mode": "param", "result": "absent",
                                          "domain_cited": False, "context_corroborated": False}
                                         for i in range(9)]}}
        db = build_dashboard(AUDIT, geo_probe_obj=probe)
        validate_dashboard(db)
        self.assertEqual(len(_table_with_label(db, "Prompt")["props"]["rows"]), 8)
        self.assertIn("+1 more prompts", str(db))
        md = build_action_plan(AUDIT, geo_probe_obj=probe)
        self.assertIn("### S8.", md)
        self.assertNotIn("### S9.", md)
        self.assertIn("+1 more prompts", md)


class DefensiveLoadTest(unittest.TestCase):
    """Optional --opportunities / --geo-probe / --add inputs load defensively:
    a missing or invalid file is skipped and noted, never fatal to the report.
    The primary --audit stays strict."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.audit_path = self._write("audit.json", AUDIT)

    def _write(self, name, obj, raw=None):
        p = os.path.join(self.tmp, name)
        with open(p, "w", encoding="utf-8") as fh:
            fh.write(raw if raw is not None else json.dumps(obj))
        return p

    def test_missing_geo_probe_path_still_reports(self):
        env = report_main(["--audit", self.audit_path,
                           "--geo-probe", os.path.join(self.tmp, "missing.json")])
        self.assertTrue(env["ok"])
        self.assertEqual(env["health_score"], 51)
        self.assertNotIn("GEO Mention SoV", str(env["dashboard"]))
        self.assertTrue(any(s.startswith("geo-probe:") for s in env["skipped_inputs"]))

    def test_invalid_opportunities_json_skipped_with_note(self):
        bad = self._write("opps.json", None, raw="{not valid json")
        env = report_main(["--audit", self.audit_path, "--opportunities", bad])
        self.assertTrue(env["ok"])
        self.assertNotIn("Keyword opportunities", str(env["dashboard"]))
        self.assertTrue(any(s.startswith("opportunities:") for s in env["skipped_inputs"]))

    def test_missing_add_skipped_with_note(self):
        env = report_main(["--audit", self.audit_path,
                           "--add", os.path.join(self.tmp, "cwv-never-written.json")])
        self.assertTrue(env["ok"])
        self.assertEqual(env["health_score"], 51)  # merge of primary only
        self.assertTrue(any(s.startswith("add:") for s in env["skipped_inputs"]))

    def test_valid_optional_paths_still_merge(self):
        opp = self._write("opportunities.json", OPPORTUNITIES)
        probe = self._write("geo-probe.json", GEO_PROBE)
        env = report_main(["--audit", self.audit_path,
                           "--opportunities", opp, "--geo-probe", probe])
        self.assertTrue(env["ok"])
        text = str(env["dashboard"])
        self.assertIn("Keyword opportunities", text)
        self.assertIn("GEO Mention SoV", text)
        self.assertNotIn("skipped_inputs", env)

    def test_primary_audit_stays_strict(self):
        with self.assertRaises(OSError):
            report_main(["--audit", os.path.join(self.tmp, "nope.json")])


class NonNumericProbeTest(unittest.TestCase):
    def test_non_numeric_competitor_share_does_not_crash(self):
        # An upstream/LLM-derived probe can carry a junk value; it must coerce to
        # 0% rather than crash the whole dashboard + action plan via float().
        probe = {"data": {"share_of_voice": 0.5, "citation_rate": 0.25, "answers_scored": 1,
                          "data_tier": "Estimated", "competitor_share": {"Foo": "n/a", "Bar": 0.3},
                          "per_answer": []}}
        db = build_dashboard(AUDIT, geo_probe_obj=probe)  # must not raise
        validate_dashboard(db)
        self.assertIn("GEO Mention SoV", str(db))
        md = build_action_plan(AUDIT, geo_probe_obj=probe)  # must not raise
        self.assertIn("Foo 0%", md)    # junk value coerced to 0%
        self.assertIn("Bar 30%", md)   # good value preserved


class MergeCoverageTest(unittest.TestCase):
    def test_absent_performance_is_not_reported_as_a_clean_measurement(self):
        primary = {"dimension_scores": {"indexability": 100}, "findings": []}
        merged = merge_audits(primary, [{"content_score": 100, "findings": []}])
        data = merged["data"]
        self.assertIsNone(data["dimension_scores"]["performance"])
        self.assertEqual(data["dimension_scores"]["content"], 100)
        self.assertNotIn("performance", data["assessed_dimensions"])
        dashboard = build_dashboard(merged)
        validate_dashboard(dashboard)
        plotted = {p["x"] for n in dashboard["root"]["children"] if n["type"] == "Chart"
                   for p in n["props"]["data"]}
        self.assertNotIn("Perf", plotted)
        self.assertIn("performance", build_action_plan(merged))

    def test_observed_performance_and_missing_provider_score_remain_distinct(self):
        for score, expected in [(96, 100), (None, None)]:
            with self.subTest(score=score):
                merged = merge_audits({"findings": []}, [{"performance_score": score, "findings": []}])
                self.assertEqual(merged["data"]["dimension_scores"]["performance"], expected)
        finding = {"dimension": "performance", "severity": "high"}
        merged = merge_audits({"findings": []}, [{"findings": [finding]}])
        self.assertEqual(merged["data"]["dimension_scores"]["performance"], 88)


class HealthScoreLabelTest(unittest.TestCase):
    """2026-12-02 orkas.ai and 2026-12-13 nintendo.co.jp: the plan of a
    diagnosis gave one bare health score, the merge of every finding in the
    report, while tech.json held seo-tech-audit's own score; both runs called
    the merged score the technical SEO health. A merged report names both."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.audit = os.path.join(self.tmp, "tech.json")
        with open(self.audit, "w", encoding="utf-8") as fh:
            json.dump(AUDIT, fh)

    def test_a_merged_report_names_both_scores(self):
        content = os.path.join(self.tmp, "content.json")
        with open(content, "w", encoding="utf-8") as fh:
            json.dump({"ok": True, "data": {"findings": [{"id": "thin_content", "dimension": "content",
                       "severity": "high", "title": "Thin content", "evidence": "120 words",
                       "recommendation": "Expand the page.", "leading_indicator": "word count above 300",
                       "failure_criterion": "still under 300 words", "data_tier": "Measured"}]}}, fh)
        env = report_main(["--audit", self.audit, "--add", content])
        # 100 - (25 + 12 + 6 + 12): the merge recomputes from every finding.
        self.assertEqual((env["health_score"], env["technical_health_score"]), (45, 51))
        self.assertIn("\n- Health score: 45/100 from every check in this report (covers assessed checks only)\n"
                      "- Technical checks alone (seo-tech-audit): 51/100\n", env["action_plan_md"])

    def test_a_single_audit_keeps_its_one_score(self):
        env = report_main(["--audit", self.audit])
        self.assertEqual(env["health_score"], 51)
        self.assertNotIn("technical_health_score", env)
        self.assertIn("\n- Health score: 51/100\n- Findings:", env["action_plan_md"])
        self.assertNotIn("Technical checks alone", env["action_plan_md"])


class LocalFileDisclosureTest(unittest.TestCase):
    """What the user reads must say the live page was not requested.

    The 2026-08-09 plan opened with `URL: https://orkas.ai/` and `Fetched: <ts>`
    over a run that had only parsed a local file, and the dimension chart showed
    Security 100. Withholding the score upstream is worthless if this layer
    renders the gap as absence.
    """

    AUDIT = {"ok": True, "data": {
        "health_score": 100,
        "assessed_dimensions": ["content_meta", "structure"],
        "not_assessed": [
            {"dimension": "security", "check": "https", "reason": "no request was made (local file crawl)"},
            {"dimension": "indexability", "check": "response_status", "reason": "no request was made (local file crawl)"},
        ],
        "dimension_scores": {"security": None, "indexability": None,
                             "content_meta": 100, "structure": 94},
        "summary": {"critical": 0, "high": 0, "medium": 0, "low": 0, "total": 0},
        "findings": [],
        "meta": {"url": "https://orkas.ai/", "final_url": "https://orkas.ai/",
                 "fetched_at": "2026-08-09T07:42:10Z", "origin": "https://orkas.ai",
                 "source": "file"},
    }}

    def test_dashboard_names_the_gap_and_omits_the_unscored_bars(self):
        spec = build_dashboard(self.AUDIT)
        validate_dashboard(spec)
        nodes = spec["root"]["children"]
        alerts = [n for n in nodes if n["type"] == "Alert"]
        self.assertTrue(alerts, "an unassessed dimension must be stated")
        body = " ".join(a["props"]["title"] + " " + a["props"]["body"] for a in alerts)
        self.assertIn("Not assessed", body)
        self.assertIn("no response was observed", body)
        charts = [n for n in nodes if n["type"] == "Chart"]
        plotted = {p["x"] for c in charts for p in c["props"]["data"]}
        # Neither 0 nor 100: an unscored dimension has no bar at all.
        self.assertNotIn("Security", plotted)
        self.assertNotIn("Index", plotted)
        self.assertIn("Meta", plotted)
        # 2026-12-03: the footnote named a live fetch for a local-file run.
        notes = " ".join(n["props"]["text"] for n in nodes if n["type"] == "Markdown")
        self.assertIn("local file parsed under this URL", notes)
        self.assertNotIn("live fetch", notes)

    def test_action_plan_states_the_evidence_and_the_gap(self):
        plan = build_action_plan(self.AUDIT)
        self.assertIn("local file parsed under this URL; the live page was not requested", plan)
        self.assertIn("covers assessed checks only", plan)
        self.assertIn("Not assessed:", plan)
        self.assertIn("https (security)", plan)

    def test_merge_with_add_finding_sets_keeps_the_disclosure(self):
        # The documented full-report path is `seo-report --audit tech.json
        # --add content.json`. merge_audits used to rebuild the merged audit
        # without not_assessed and rescore blind dimensions from an empty
        # penalty — Security popped back to 100 and the Alert vanished, the
        # exact lie the disclosure layer exists to prevent.
        content_add = {"ok": True, "data": {"findings": [
            {"severity": "medium", "dimension": "content",
             "title": "Thin intro copy",
             "evidence": "first section is 40 words",
             "recommendation": "Expand the first section past 40 words",
             "leading_indicator": "section word count",
             "failure_criterion": "intro stays under 100 words"},
        ]}}
        merged = merge_audits(self.AUDIT, [content_add])
        data = merged["data"]
        for gap in self.AUDIT["data"]["not_assessed"]:
            self.assertIn(gap, data["not_assessed"])
        self.assertIsNone(data["dimension_scores"]["security"])
        self.assertIsNone(data["dimension_scores"]["indexability"])
        self.assertNotIn("security", data["assessed_dimensions"])
        self.assertEqual(data["summary"]["total"], 1)

        spec = build_dashboard(merged)
        validate_dashboard(spec)
        nodes = spec["root"]["children"]
        alerts = [n for n in nodes if n["type"] == "Alert"]
        self.assertTrue(alerts, "merge must not erase the unassessed disclosure")
        plotted = {p["x"] for n in nodes if n["type"] == "Chart"
                   for p in n["props"]["data"]}
        self.assertNotIn("Security", plotted)

        plan = build_action_plan(merged)
        self.assertIn("covers assessed checks only", plan)
        self.assertIn("Not assessed:", plan)

    def test_a_real_fetch_reads_exactly_as_before(self):
        live = {"ok": True, "data": {**self.AUDIT["data"],
                "not_assessed": [],
                "dimension_scores": {"security": 100, "indexability": 100,
                                     "content_meta": 100, "structure": 94},
                "meta": {**self.AUDIT["data"]["meta"], "source": "fetch"}}}
        spec = build_dashboard(live)
        validate_dashboard(spec)
        self.assertEqual([n for n in spec["root"]["children"] if n["type"] == "Alert"], [])
        plotted = {p["x"] for n in spec["root"]["children"] if n["type"] == "Chart"
                   for p in n["props"]["data"]}
        self.assertIn("Security", plotted)
        plan = build_action_plan(live)
        notes = " ".join(n["props"]["text"] for n in spec["root"]["children"] if n["type"] == "Markdown")
        self.assertIn("crawl/audit signals come from this live fetch", notes)
        self.assertNotIn("local file", notes)
        self.assertIn("- Evidence: live fetch", plan)
        self.assertNotIn("Not assessed:", plan)
        self.assertNotIn("covers assessed checks only", plan)

    def test_root_observed_status_is_not_inferred_from_the_health_score(self):
        live = {"data": {**self.AUDIT["data"], "meta": {
            **self.AUDIT["data"]["meta"], "source": "fetch"}}}
        crawl = {"data": {"pages": [{"url": "https://orkas.ai/", "status_code": 404}]}}
        self.assertIn("HTTP status: 404", build_action_plan(live, crawl))
        self.assertNotIn("HTTP status: 404", build_action_plan(self.AUDIT, crawl))
        crawl["data"]["pages"][0]["url"] = "https://another.example/"
        self.assertNotIn("HTTP status: 404", build_action_plan(live, crawl))



class DataTierGateTest(unittest.TestCase):
    """`data_tier` decides how strongly a line reads, so it may not be inferred.

    Regression source: a 2026-08-30 report printed three vendor-documentation
    claims as Measured. Findings and geo_recommendations defaulted to "Measured"
    here while opportunities and the probe defaulted to "Estimated", so an item
    that arrived without a tier — i.e. one that never went through a Skill's
    provenance check — silently acquired the strongest label in the vocabulary.
    """

    def _audit_without_tier(self):
        audit = json.loads(json.dumps(AUDIT))
        del audit["data"]["findings"][0]["data_tier"]
        return audit

    def test_missing_tier_renders_as_estimated_not_measured(self):
        plan = build_action_plan(self._audit_without_tier())
        self.assertIn("- Data tier: Estimated", plan)
        # The critical finding is the one whose tier was removed; it must not be
        # the line that now claims Measured.
        critical = plan.split("### 1.")[1].split("###")[0]
        self.assertIn("Data tier: Estimated", critical)

    def test_geo_recommendation_missing_tier_also_defaults_down(self):
        audit = json.loads(json.dumps(AUDIT))
        audit["data"]["geo_score"] = 60
        audit["data"]["geo_recommendations"] = [
            {"title": "Add Organization", "evidence": "no JSON-LD",
             "recommendation": "Add it.", "leading_indicator": "entity resolves",
             "failure_criterion": "still none"},
        ]
        self.assertIn("- Data tier: Estimated", build_action_plan(audit))

    def test_validate_rejects_a_missing_tier(self):
        with self.assertRaises(ValueError) as ctx:
            validate_data_tiers(self._audit_without_tier())
        self.assertIn("findings[0]", str(ctx.exception))
        self.assertIn("data_tier", str(ctx.exception))

    def test_validate_rejects_an_unknown_tier(self):
        audit = json.loads(json.dumps(AUDIT))
        audit["data"]["findings"][1]["data_tier"] = "Verified"
        with self.assertRaises(ValueError) as ctx:
            validate_data_tiers(audit)
        self.assertIn("findings[1]", str(ctx.exception))

    def test_validate_rejects_a_case_variant(self):
        """`measured` is not `Measured`; the renderer compares exact strings."""
        audit = json.loads(json.dumps(AUDIT))
        audit["data"]["findings"][0]["data_tier"] = "measured"
        with self.assertRaises(ValueError):
            validate_data_tiers(audit)

    def test_validate_accepts_a_fully_labelled_set(self):
        validate_data_tiers(AUDIT)  # must not raise

    def test_validate_covers_opportunities_and_the_probe(self):
        opps = {"ok": True, "data": {"opportunities": [
            {"query": "q", "recommended_action": "a", "leading_indicator": "l",
             "failure_criterion": "f"},
        ]}}
        with self.assertRaises(ValueError) as ctx:
            validate_data_tiers(AUDIT, opps)
        self.assertIn("opportunities[0]", str(ctx.exception))
        with self.assertRaises(ValueError) as ctx:
            validate_data_tiers(AUDIT, None, {"ok": True, "data": {"brand": "x"}})
        self.assertIn("geo_probe[0]", str(ctx.exception))

    def test_tier_vocabulary_is_the_documented_three(self):
        self.assertEqual(set(_DATA_TIERS), {"Measured", "Estimated", "unverified"})



class OpeningNotAssessedTest(unittest.TestCase):
    """2026-12-13 requester decision A: an answer-first check that could not
    find a prose opening is reported as not assessed in the plan, for the
    content audit and for the GEO score alike, and is not ranked."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp()

    def _write(self, name, obj):
        path = os.path.join(self.tmp, name)
        with open(path, "w", encoding="utf-8") as fh:
            json.dump(obj, fh)
        return path

    def test_both_answer_first_checks_are_disclosed_and_neither_is_ranked(self):
        reason = "no prose opening outside page chrome"
        content = {"ok": True, "data": {"content_score": 100, "findings": [], "summary": {"total": 0},
                   "not_assessed": [{"dimension": "content", "check": "answer_first", "reason": reason}]}}
        geo = {"ok": True, "data": {"geo_score": 80,
               "geo_dimensions": {"citability": None, "structure": 80, "multimodal": 70, "authority": 80, "technical": 90},
               "not_assessed": [{"dimension": "citability", "check": "answer_first", "reason": reason}],
               "entity_status": "partial", "geo_recommendations": []}}
        env = report_main(["--audit", self._write("audit.json", AUDIT), "--add", self._write("content.json", content),
                           "--geo", self._write("geo.json", geo)])
        plan = env["action_plan_md"]
        header, geo_section = plan.split("## GEO (Generative Engine Optimization)")
        self.assertIn("answer_first (content) — " + reason, header)
        self.assertIn("- Not assessed: answer_first (citability) — " + reason, geo_section)
        self.assertNotIn("No direct answer in the opening", plan)
        self.assertNotIn("No extractable answer up top", plan)

    def test_a_geo_score_without_gaps_adds_no_disclosure(self):
        geo = {"ok": True, "data": {"geo_score": 80, "geo_dimensions": {"citability": 60}, "not_assessed": [],
               "entity_status": "partial", "geo_recommendations": []}}
        env = report_main(["--audit", self._write("audit.json", AUDIT), "--geo", self._write("geo.json", geo)])
        geo_section = env["action_plan_md"].split("## GEO (Generative Engine Optimization)")[1]
        self.assertNotIn("Not assessed", geo_section)


if __name__ == "__main__":
    unittest.main()
