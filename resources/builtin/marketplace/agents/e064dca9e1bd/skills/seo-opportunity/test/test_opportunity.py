import json
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "scripts"))

from opportunity import (  # noqa: E402
    build_opportunities,
    load_input,
    main,
    _ctr,
    _traffic_potential,
    _quick_win_likelihood,
    _priority,
    _topic_terms,
)


CRAWL = {"ok": True, "data": {"site": {"origin": "https://orkas.ai"}, "pages": [{
    "url": "https://orkas.ai/open-source-ai-assistant/",
    "title": "Open Source AI Assistant | Orkas",
    "h1s": ["Open source AI assistant"],
    "first_paragraph": "Orkas is a local-first multi-agent desktop AI assistant for teams.",
}]}}


class OpportunityTest(unittest.TestCase):
    def test_gsc_quick_win(self):
        gsc = {"rows": [{"keys": ["open source ai assistant"], "clicks": 10,
                         "impressions": 800, "ctr": 0.0125, "position": 11.2}]}
        got = build_opportunities(CRAWL, gsc=gsc)
        opp = got["opportunities"][0]
        self.assertEqual(opp["type"], "quick_win")
        self.assertEqual(opp["source"], "gsc")
        self.assertEqual(opp["data_tier"], "Measured")
        self.assertEqual(opp["priority"], "High")

    def test_ctr_gap(self):
        gsc = {"rows": [{"keys": ["ai assistant for research"], "clicks": 3,
                         "impressions": 500, "ctr": 0.006, "position": 5.5}]}
        got = build_opportunities(CRAWL, gsc=gsc)
        self.assertTrue(any(o["type"] == "ctr_gap" for o in got["opportunities"]))

    def test_cannibalization_when_same_query_has_multiple_pages(self):
        gsc_pages = {"rows": [
            {"keys": ["local first ai", "https://orkas.ai/a"], "clicks": 2, "impressions": 80, "position": 12},
            {"keys": ["local first ai", "https://orkas.ai/b"], "clicks": 1, "impressions": 70, "position": 15},
        ]}
        got = build_opportunities(CRAWL, gsc_pages=gsc_pages)
        self.assertTrue(any(o["type"] == "cannibalization" for o in got["opportunities"]))

    def test_no_false_cannibalization_across_query_and_page_exports(self):
        # Look-alike non-match: the same hot query appears in the query-dim
        # export (no page) AND the page-dim export (one real page). The crawl
        # fallback URL must NOT count as a second competing page.
        gsc = {"rows": [{"keys": ["open source ai assistant"], "clicks": 10,
                         "impressions": 800, "position": 11.2}]}
        gsc_pages = {"rows": [{"keys": ["open source ai assistant", "https://orkas.ai/real-page"],
                               "clicks": 2, "impressions": 120, "position": 9}]}
        got = build_opportunities(CRAWL, gsc=gsc, gsc_pages=gsc_pages)
        self.assertFalse(any(o["type"] == "cannibalization" for o in got["opportunities"]))

    def test_low_impression_rows_skipped(self):
        # Below the 20-impression floor → no measured console opportunity.
        gsc = {"rows": [{"keys": ["barely searched phrase"], "clicks": 0,
                         "impressions": 5, "position": 12}]}
        got = build_opportunities(CRAWL, gsc=gsc)
        self.assertFalse(any(o["source"] == "gsc" for o in got["opportunities"]))

    def test_geo_gap_from_probe(self):
        geo = {"data": {"brand": "Orkas", "data_tier": "Estimated",
                        "competitor_share": {"Cline": 0.5},
                        "per_answer": [{"query": "best AI coding agent for teams",
                                        "result": "absent", "domain_cited": False}]}}
        got = build_opportunities(CRAWL, geo_probe=geo)
        geo_opp = next(o for o in got["opportunities"] if o["type"] == "geo_gap")
        self.assertEqual(geo_opp["source"], "geo-probe")
        self.assertIn("quotable", geo_opp["recommended_action"])

    def test_inferred_when_no_console(self):
        got = build_opportunities(CRAWL)
        self.assertGreaterEqual(got["summary"]["estimated"], 1)
        self.assertTrue(all(o["data_tier"] == "Estimated" for o in got["opportunities"]))

    def test_geo_gap_mentioned_uncited_vs_cited(self):
        # mentioned-but-uncited is a gap; mentioned-and-cited is not. The top
        # competitor by share (Cursor 0.7 > Cline 0.5) is surfaced in the signal.
        geo = {"data": {"brand": "Orkas", "data_tier": "Estimated",
                        "competitor_share": {"Cline": 0.5, "Cursor": 0.7},
                        "per_answer": [
                            {"query": "best ai pair programmer", "result": "mentioned",
                             "domain_cited": False},
                            {"query": "top ai ide", "result": "mentioned",
                             "domain_cited": True},
                        ]}}
        got = build_opportunities(CRAWL, geo_probe=geo)
        geo_opps = [o for o in got["opportunities"] if o["type"] == "geo_gap"]
        self.assertEqual(len(geo_opps), 1)
        opp = geo_opps[0]
        self.assertEqual(opp["query"], "best ai pair programmer")
        self.assertEqual(opp["priority"], "Medium")
        self.assertIn("mentioned", opp["current_signal"])
        self.assertIn("Cursor", opp["current_signal"])
        self.assertFalse(any(o["query"] == "top ai ide" for o in got["opportunities"]))

    def test_ctr_gap_uses_computed_ctr_when_field_absent(self):
        # No ctr field on the row → CTR is derived from clicks/impressions
        # (1/500 = 0.2%) and the row classifies as a ctr_gap.
        gsc = {"rows": [{"keys": ["ai code review tool"], "clicks": 1,
                         "impressions": 500, "position": 6}]}
        got = build_opportunities(CRAWL, gsc=gsc)
        gsc_opps = [o for o in got["opportunities"] if o["source"] == "gsc"]
        self.assertEqual(len(gsc_opps), 1)
        self.assertEqual(gsc_opps[0]["type"], "ctr_gap")
        self.assertIn("CTR 0.2%", gsc_opps[0]["current_signal"])
        # Zero-impression rows must not raise ZeroDivisionError.
        self.assertEqual(_ctr({}, 5.0, 0.0), 0.0)

    def test_limit_truncates_and_summary_matches_returned_slice(self):
        gsc = {"rows": [
            {"keys": ["open source ai assistant"], "impressions": 800, "position": 11},
            {"keys": ["self hosted ai assistant"], "impressions": 400, "position": 12},
            {"keys": ["local ai assistant software"], "impressions": 300, "position": 14},
        ]}
        full = build_opportunities(CRAWL, gsc=gsc)
        self.assertEqual(full["summary"], {"total": 5, "measured": 3, "estimated": 2})
        self.assertEqual(len(full["opportunities"]), 5)

        limited = build_opportunities(CRAWL, gsc=gsc, limit=2)
        self.assertEqual(len(limited["opportunities"]), 2)
        self.assertEqual(limited["summary"], {"total": 2, "measured": 2, "estimated": 0})
        s = limited["summary"]
        self.assertEqual(s["measured"] + s["estimated"], s["total"])
        self.assertEqual(s["total"], len(limited["opportunities"]))

    def test_bing_source_and_cross_source_coexistence(self):
        gsc = {"rows": [{"keys": ["ai agent for teams"], "clicks": 10,
                         "impressions": 800, "position": 11}]}
        bing = {"rows": [{"keys": ["ai agent for teams"], "clicks": 4,
                          "impressions": 300, "position": 13}]}
        got = build_opportunities(CRAWL, gsc=gsc, bing=bing)
        quick_wins = [o for o in got["opportunities"] if o["type"] == "quick_win"]
        self.assertEqual(len(quick_wins), 2)
        self.assertEqual({o["source"] for o in quick_wins}, {"gsc", "bing"})

        bing_only = build_opportunities(CRAWL, bing=bing)
        bing_qw = [o for o in bing_only["opportunities"] if o["type"] == "quick_win"]
        self.assertEqual(len(bing_qw), 1)
        self.assertEqual(bing_qw[0]["source"], "bing")

    def test_dedup_keeps_highest_scoring_row(self):
        # Same query (case-insensitive), same type+source → one survivor, the
        # higher-scoring row (900 impressions beats 120), original casing kept.
        gsc = {"rows": [
            {"keys": ["ai assistant for teams"], "clicks": 2, "impressions": 120, "position": 12},
            {"keys": ["AI Assistant For Teams"], "clicks": 10, "impressions": 900, "position": 12},
        ]}
        got = build_opportunities(CRAWL, gsc=gsc)
        matches = [o for o in got["opportunities"] if o["query"].lower() == "ai assistant for teams"]
        self.assertEqual(len(matches), 1)
        self.assertEqual(matches[0]["priority_score"], 88)
        self.assertEqual(matches[0]["query"], "AI Assistant For Teams")

    def test_inferred_skips_query_already_present_in_console(self):
        # "assistant orkas guide" is one of the inferred queries for the CRAWL
        # page; when it already exists as a measured console row the inferred
        # duplicate is dropped, but the sibling inferred query still appears.
        gsc = {"rows": [{"keys": ["assistant orkas guide"], "clicks": 1,
                         "impressions": 50, "position": 12}]}
        got = build_opportunities(CRAWL, gsc=gsc)
        guide = [o for o in got["opportunities"] if o["query"].lower() == "assistant orkas guide"]
        self.assertEqual(len(guide), 1)
        self.assertEqual(guide[0]["type"], "quick_win")
        self.assertTrue(any(o["query"] == "best assistant orkas tools" and o["type"] == "content_gap"
                            for o in got["opportunities"]))

    def test_capitalized_column_shape_is_parsed(self):
        # Capitalized GSC export columns (Query/Page/Impressions/Position) are
        # read by _key_text/_page_text/_num just like the lowercase shape.
        gsc_pages = {"rows": [
            {"Query": "ai code helper", "Page": "https://orkas.ai/x",
             "Clicks": 2, "Impressions": 80, "Position": 12},
            {"Query": "ai code helper", "Page": "https://orkas.ai/y",
             "Clicks": 1, "Impressions": 70, "Position": 15},
        ]}
        got = build_opportunities(CRAWL, gsc_pages=gsc_pages)
        self.assertTrue(any(o["type"] == "cannibalization" and o["query"] == "ai code helper"
                            for o in got["opportunities"]))
        self.assertTrue(any(o["type"] == "quick_win" for o in got["opportunities"]))

    def test_empty_pages_raises_valueerror(self):
        with self.assertRaises(ValueError):
            build_opportunities({"ok": True, "data": {"pages": []}})
        with self.assertRaises(ValueError):
            build_opportunities({"data": {}})


class PageDimensionRowTest(unittest.TestCase):
    """Page-dimension console rows (keys = [page URL]) must not be misread as
    queries: a URL can never seed a query-typed opportunity."""

    def test_page_row_yields_no_query_opportunity(self):
        gsc_pages = {"rows": [{"keys": ["https://orkas.ai/landing"],
                               "clicks": 10, "impressions": 800, "position": 11.2}]}
        got = build_opportunities(CRAWL, gsc_pages=gsc_pages)
        self.assertFalse(any(o["source"] == "gsc" for o in got["opportunities"]))
        self.assertFalse(any(o["query"].lower().startswith(("http://", "https://", "//"))
                             for o in got["opportunities"]))

    def test_uppercase_and_scheme_relative_page_keys_skipped(self):
        gsc_pages = {"rows": [
            {"keys": ["HTTPS://ORKAS.AI/X"], "clicks": 5, "impressions": 500, "position": 10},
            {"keys": ["//orkas.ai/y"], "clicks": 5, "impressions": 500, "position": 10},
        ]}
        got = build_opportunities(CRAWL, gsc_pages=gsc_pages)
        self.assertFalse(any(o["source"] == "gsc" for o in got["opportunities"]))

    def test_genuine_query_row_next_to_page_row_still_generates(self):
        gsc = {"rows": [{"keys": ["open source ai assistant"], "clicks": 10,
                         "impressions": 800, "position": 11.2}]}
        gsc_pages = {"rows": [{"keys": ["https://orkas.ai/landing"], "clicks": 10,
                               "impressions": 800, "position": 11.2}]}
        got = build_opportunities(CRAWL, gsc=gsc, gsc_pages=gsc_pages)
        gsc_opps = [o for o in got["opportunities"] if o["source"] == "gsc"]
        self.assertEqual(len(gsc_opps), 1)
        self.assertEqual(gsc_opps[0]["query"], "open source ai assistant")
        self.assertEqual(gsc_opps[0]["type"], "quick_win")

    def test_query_containing_https_still_treated_as_query(self):
        # Look-alike guard: mentioning a scheme is not being a URL.
        gsc = {"rows": [{"keys": ["what is https"], "clicks": 10,
                         "impressions": 800, "position": 11.2}]}
        got = build_opportunities(CRAWL, gsc=gsc)
        self.assertTrue(any(o["query"] == "what is https" and o["type"] == "quick_win"
                            for o in got["opportunities"]))


class ConsoleExportFileTest(unittest.TestCase):
    """2026-12-04: users hand over Search Console / Bing Webmaster CSV
    exports. The script read only connector JSON and silently skipped any
    other file, so the Agent wrote its own converters (4-6 shell calls, one of
    which mapped the property column to a landing page)."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)

    def write(self, name, text, encoding="utf-8"):
        path = os.path.join(self.tmp.name, name)
        with open(path, "w", encoding=encoding, newline="") as fh:
            fh.write(text)
        return path

    def test_property_export_is_measured_without_claiming_an_owner_page(self):
        gsc = self.write("gsc-export.csv",
                         "property,query,impressions,clicks,ctr,average_position,period\n"
                         'https://orkas.ai/,ai agent platform,"12,000",72,0.6%,9.4,current snapshot\n'
                         "https://orkas.ai/,orkas desktop,800,64,8.0%,2.1,current snapshot\n")
        got = build_opportunities(CRAWL, gsc=load_input("--gsc", gsc))
        opp = next(o for o in got["opportunities"] if o["query"] == "ai agent platform")
        self.assertEqual((opp["type"], opp["source"], opp["data_tier"]), ("quick_win", "gsc", "Measured"))
        self.assertEqual(opp["current_signal"], "position 9.4, 12000 impressions, 72 clicks, CTR 0.6%")
        # A verified property is not the page that owns the query.
        self.assertIsNone(opp["target_page_url"])

    def test_search_console_ui_export_with_bom_and_page_column(self):
        gsc = self.write("Queries.csv",
                         "﻿Top queries,Clicks,Impressions,CTR,Position\n"
                         "open source ai assistant,10,800,1.25%,11.2\n")
        pages = self.write("query-page.csv",
                           "Query,Page,Clicks,Impressions,CTR,Position\n"
                           "ai code helper,https://orkas.ai/x,2,80,2.5%,12\n"
                           "ai code helper,https://orkas.ai/y,1,70,1.4%,15\n")
        got = build_opportunities(CRAWL, gsc=load_input("--gsc", gsc), gsc_pages=load_input("--gsc-pages", pages))
        quick = next(o for o in got["opportunities"] if o["query"] == "open source ai assistant")
        self.assertEqual(quick["type"], "quick_win")
        self.assertIsNone(quick["target_page_url"])
        cannibal = next(o for o in got["opportunities"] if o["type"] == "cannibalization")
        self.assertEqual(cannibal["target_page_url"], "https://orkas.ai/x")

    def test_an_unreadable_number_is_missing_for_its_row_only(self):
        """2026-12-11 review: one cell such as N/A, <0.1% or 1.2K made the
        whole export unreadable, and diagnose then produced no report."""
        path = self.write("queries.csv", "query,impressions,clicks,ctr,position\n"
                          "ai agent platform,1200,N/A,<0.1%,9.4\n"
                          "orkas desktop,1.2K,4,0.5%,3\n"
                          "agent workflow builder,900,9,1.0%,n/a\n")
        rows = load_input("--gsc", path)["rows"]
        self.assertEqual(rows[0], {"query": "ai agent platform", "impressions": 1200.0, "position": 9.4})
        self.assertNotIn("impressions", rows[1])
        self.assertEqual(rows[1]["clicks"], 4.0)
        self.assertNotIn("position", rows[2])
        got = build_opportunities(CRAWL, gsc={"rows": rows})
        measured = {o["query"] for o in got["opportunities"] if o["source"] == "gsc"}
        self.assertIn("ai agent platform", measured)
        self.assertNotIn("orkas desktop", measured)

    def test_missing_clicks_and_ctr_are_not_a_measured_zero(self):
        path = self.write("queries.csv", "query,impressions,clicks,position\n"
                          "unknown,500,,\nranked,500,,9\nzero,500,0,\n")
        result = build_opportunities(CRAWL, gsc=load_input("--gsc", path))
        by_query = {o["query"]: o for o in result["opportunities"] if o["source"] == "gsc"}
        self.assertNotIn("unknown", by_query)
        self.assertNotIn("CTR", by_query["ranked"]["current_signal"])
        self.assertEqual(by_query["zero"]["type"], "ctr_gap")
        self.assertIn("CTR 0.0%", by_query["zero"]["current_signal"])

    def test_bing_export_without_position_and_page_export_rows(self):
        bing = self.write("bing-export.csv",
                          "property,query,impressions,clicks,ctr,period\n"
                          "https://orkas.ai/,ai agent tools,450,3,0.67%,current snapshot\n")
        top_pages = self.write("Pages.csv",
                               "Top pages,Clicks,Impressions,CTR,Position\n"
                               "https://orkas.ai/landing,10,800,1.25%,11.2\n")
        got = build_opportunities(CRAWL, bing=load_input("--bing", bing), gsc_pages=load_input("--gsc-pages", top_pages))
        bing_opp = next(o for o in got["opportunities"] if o["source"] == "bing")
        self.assertEqual(bing_opp["type"], "ctr_gap")
        self.assertNotIn("position", bing_opp["current_signal"])
        # A page-keyed export row never becomes a query opportunity.
        self.assertFalse(any(o["source"] == "gsc" for o in got["opportunities"]))

    def test_supplied_input_that_cannot_be_read_fails_instead_of_being_skipped(self):
        with self.assertRaisesRegex(ValueError, "--gsc"):
            load_input("--gsc", os.path.join(self.tmp.name, "missing.csv"))
        broken = self.write("gsc.json", "{not json")
        with self.assertRaisesRegex(ValueError, "--gsc"):
            load_input("--gsc", broken)
        no_metrics = self.write("notes.csv", "query,notes\nai agent platform,looks good\n")
        with self.assertRaisesRegex(ValueError, "impressions"):
            load_input("--bing", no_metrics)
        self.assertIsNone(load_input("--gsc", None))

    def test_connector_json_query_rows_keep_their_page_or_none(self):
        path = self.write("gsc.json", json.dumps({"rows": [
            {"keys": ["open source ai assistant"], "clicks": 10, "impressions": 800, "position": 11.2},
            {"keys": ["ai research assistant", "https://orkas.ai/research"], "clicks": 4,
             "impressions": 600, "position": 9},
        ]}))
        got = build_opportunities(CRAWL, gsc=load_input("--gsc", path))
        pages = {o["query"]: o["target_page_url"] for o in got["opportunities"] if o["source"] == "gsc"}
        self.assertEqual(pages, {"open source ai assistant": None,
                                 "ai research assistant": "https://orkas.ai/research"})

    def test_cli_reads_exports_and_reports_a_bad_path(self):
        crawl = self.write("crawl.json", json.dumps(CRAWL))
        gsc = self.write("gsc.csv", "query,impressions,clicks,ctr,position\nai agent platform,12000,72,0.6%,9.4\n")
        result = main(["--crawl", crawl, "--gsc", gsc])
        self.assertTrue(any(o["source"] == "gsc" for o in result["data"]["opportunities"]))
        with self.assertRaisesRegex(ValueError, "--bing"):
            main(["--crawl", crawl, "--bing", os.path.join(self.tmp.name, "bing.csv")])


class ScoringHelperTest(unittest.TestCase):
    def test_scoring_helper_boundaries(self):
        traffic_inputs = (1000, 999, 300, 299, 100, 99, 30, 29, 0)
        self.assertEqual([_traffic_potential(x) for x in traffic_inputs],
                         [95, 80, 80, 65, 65, 45, 45, 25, 25])

        qw_inputs = (None, 0, -5, 3, 3.5, 4, 7.9, 8, 20, 20.5, 21, 40, 41)
        self.assertEqual([_quick_win_likelihood(x) for x in qw_inputs],
                         [35, 35, 35, 25, 20, 65, 65, 95, 95, 20, 50, 50, 20])

        priority_inputs = (75, 74, 50, 49, 100, 0)
        self.assertEqual([_priority(x) for x in priority_inputs],
                         ["High", "Medium", "Medium", "Low", "High", "Low"])

    def test_topic_terms_filters_and_is_deterministic(self):
        page = {"title": "Best Free SEO Tools",
                "h1s": ["SEO Audit Software"],
                "first_paragraph": "Track rankings and backlinks."}
        terms = _topic_terms(page)
        self.assertEqual(terms, ["audit", "software", "track", "rankings"])
        self.assertEqual(terms, _topic_terms(page))


if __name__ == "__main__":
    unittest.main()
