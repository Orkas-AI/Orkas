"""Unit tests for seo-tech-audit scoring + findings. stdlib unittest, no deps."""

import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "scripts"))

from audit import audit, _norm_alternate_url, _norm_url  # noqa: E402


def crawl(page, site=None):
    return {"ok": True, "data": {"site": site or {"origin": "https://x.com",
            "robots": {"exists": True, "sitemaps": ["https://x.com/sitemap.xml"]}},
            "pages": [page]}}


GOOD_PAGE = {
    "url": "https://x.com/", "final_url": "https://x.com/", "status_code": 200,
    "https": True, "lang": "en", "title": "X — a clear descriptive title here",
    "title_length": 34, "meta_description": "A meta description of reasonable length that reads well as a search snippet for the page.",
    "canonical": "https://x.com/", "noindex": False, "h1_count": 1,
    "heading_order": [1, 2, 2, 3], "word_count": 1200, "viewport": "width=device-width",
    "images_total": 3, "images_missing_alt": 0, "has_structured_data": True,
    "og_title": "X", "og_image": "/og.jpg",
}

BAD_PAGE = {
    "url": "http://x.com/p", "final_url": "http://x.com/p", "status_code": 200,
    "https": False, "lang": None, "title": "", "title_length": 0,
    "meta_description": None, "canonical": "https://x.com/other", "noindex": True,
    "h1_count": 0, "heading_order": [1, 3], "word_count": 40, "viewport": None,
    "images_total": 4, "images_missing_alt": 4, "has_structured_data": False,
}


class GoodPageTest(unittest.TestCase):
    def setUp(self):
        self.r = audit(crawl(GOOD_PAGE))

    def test_high_health_no_critical(self):
        self.assertGreaterEqual(self.r["health_score"], 90)
        self.assertEqual(self.r["summary"]["critical"], 0)

    def test_no_false_findings(self):
        ids = {f["id"] for f in self.r["findings"]}
        for unexpected in ("title_missing", "meta_desc_missing", "h1_missing",
                           "viewport_missing", "no_structured_data", "not_https",
                           "noindex", "heading_skip", "canonical_elsewhere"):
            self.assertNotIn(unexpected, ids)


class BadPageTest(unittest.TestCase):
    def setUp(self):
        self.r = audit(crawl(BAD_PAGE))
        self.ids = {f["id"] for f in self.r["findings"]}

    def test_low_health(self):
        self.assertEqual(self.r["health_score"], 0)

    def test_critical_findings_present(self):
        for fid in ("not_https", "noindex", "title_missing", "canonical_elsewhere"):
            self.assertIn(fid, self.ids)

    def test_each_finding_has_falsifiable_fields(self):
        for f in self.r["findings"]:
            self.assertTrue(f["evidence"])
            self.assertTrue(f["leading_indicator"])
            self.assertTrue(f["failure_criterion"])
            self.assertEqual(f["data_tier"], "Measured")

    def test_findings_sorted_critical_first(self):
        sev = [f["severity"] for f in self.r["findings"]]
        self.assertEqual(sev[0], "critical")

    def test_heading_skip_detected(self):
        self.assertIn("heading_skip", self.ids)


class LookAlikeTest(unittest.TestCase):
    def test_canonical_trailing_slash_not_flagged(self):
        page = dict(GOOD_PAGE, canonical="https://x.com", final_url="https://x.com/")
        ids = {f["id"] for f in audit(crawl(page))["findings"]}
        self.assertNotIn("canonical_elsewhere", ids)

    def test_canonical_case_and_port_normalized(self):
        self.assertEqual(_norm_url("HTTPS://X.com:443/p/"), _norm_url("https://x.com/p"))

    def test_heading_order_without_skip(self):
        page = dict(GOOD_PAGE, heading_order=[1, 2, 3, 2])
        ids = {f["id"] for f in audit(crawl(page))["findings"]}
        self.assertNotIn("heading_skip", ids)

    def test_404_flagged_client_error(self):
        page = dict(GOOD_PAGE, status_code=404)
        ids = {f["id"] for f in audit(crawl(page))["findings"]}
        self.assertIn("client_error", ids)

    def test_sitemap_undeclared(self):
        r = audit(crawl(GOOD_PAGE, site={"origin": "https://x.com",
                  "robots": {"exists": True, "sitemaps": []}}))
        self.assertIn("sitemap_undeclared", {f["id"] for f in r["findings"]})


class CanonicalIdentityTest(unittest.TestCase):
    def _result(self, page_url, canonical):
        return audit(crawl(dict(GOOD_PAGE, url=page_url, final_url=page_url,
                                canonical=canonical)))

    def test_query_variants_are_different_pages(self):
        for page_url, canonical in (
            ("https://x.com/product?id=1", "https://x.com/product?id=2"),
            ("https://x.com/search?q=one", "https://x.com/search"),
            ("https://x.com/search", "https://x.com/search?q=one"),
            ("https://x.com/?x=1&x=2", "https://x.com/?x=2&x=1"),
            ("https://x.com/?q=a+b", "https://x.com/?q=a%20b"),
        ):
            with self.subTest(page_url=page_url, canonical=canonical):
                result = self._result(page_url, canonical)
                self.assertIn("canonical_elsewhere", {f["id"] for f in result["findings"]})
                finding = next(f for f in result["findings"]
                               if f["id"] == "canonical_elsewhere")
                self.assertEqual(finding["severity"], "high")
                self.assertEqual(result["health_score"], 88)

    def test_same_query_with_fragment_remains_self_canonical(self):
        result = self._result("https://x.com/p?id=1#section",
                              "HTTPS://X.com:443/p/?id=1#other")
        self.assertNotIn("canonical_elsewhere", {f["id"] for f in result["findings"]})
        self.assertEqual(result["health_score"], 100)

    def test_only_scheme_default_port_is_equivalent(self):
        for scheme, default in (("http", 80), ("https", 443)):
            with self.subTest(scheme=scheme):
                self.assertEqual(_norm_url(f"{scheme}://x.com:{default}/p?q=1"),
                                 _norm_url(f"{scheme}://x.com/p?q=1"))

    def test_nondefault_ports_are_different_pages(self):
        for scheme, port in (("https", 80), ("http", 443), ("https", 0),
                             ("https", 8443)):
            with self.subTest(scheme=scheme, port=port):
                result = self._result(f"{scheme}://x.com:{port}/p",
                                      f"{scheme}://x.com/p")
                self.assertIn("canonical_elsewhere", {f["id"] for f in result["findings"]})

    def test_ipv6_host_and_port_do_not_collide(self):
        result = self._result("https://[2001:db8::1]:8443/",
                              "https://[2001:db8::1:8443]/")
        self.assertIn("canonical_elsewhere", {f["id"] for f in result["findings"]})

    def test_ipv6_default_port_remains_equivalent(self):
        self.assertEqual(_norm_url("https://[2001:DB8::1]:443/p/?q=1"),
                         _norm_url("https://[2001:db8::1]/p?q=1"))

    def test_query_casing_and_encoded_delimiters_are_preserved(self):
        self.assertEqual(_norm_url("HTTPS://X.COM:443/p/?Q=A%26B&x=2#ignored"),
                         "https://x.com/p?Q=A%26B&x=2")


class DimensionTest(unittest.TestCase):
    def test_dimension_scores_and_counts(self):
        r = audit(crawl(BAD_PAGE))
        self.assertIn("security", r["dimension_scores"])
        self.assertEqual(r["dimension_scores"]["security"], 75)  # one critical (-25)
        self.assertEqual(r["summary"]["total"], len(r["findings"]))


class WeightAndBranchTest(unittest.TestCase):
    def _ids(self, **overrides):
        r = audit(crawl(dict(GOOD_PAGE, **overrides)))
        return {f["id"] for f in r["findings"]}

    def test_single_finding_weights(self):
        # one HIGH finding: missing meta description (weight 12 off base 100)
        r = audit(crawl(dict(GOOD_PAGE, meta_description=None)))
        self.assertEqual(r["health_score"], 88)
        self.assertEqual(r["summary"]["high"], 1)
        self.assertEqual(r["summary"]["total"], 1)
        # one MEDIUM finding: no structured data (weight 6)
        r = audit(crawl(dict(GOOD_PAGE, has_structured_data=False)))
        self.assertEqual(r["health_score"], 94)
        self.assertEqual(r["summary"]["medium"], 1)
        self.assertEqual(r["summary"]["total"], 1)
        # one LOW finding: no canonical declared (weight 2)
        r = audit(crawl(dict(GOOD_PAGE, canonical=None)))
        self.assertEqual(r["health_score"], 98)
        self.assertEqual(r["summary"]["low"], 1)
        self.assertEqual(r["summary"]["total"], 1)

    def test_server_error_branch_and_boundary(self):
        s500 = self._ids(status_code=500)
        self.assertIn("server_error", s500)
        self.assertNotIn("client_error", s500)
        s399 = self._ids(status_code=399)
        self.assertNotIn("server_error", s399)
        self.assertNotIn("client_error", s399)
        s400 = self._ids(status_code=400)
        self.assertIn("client_error", s400)
        self.assertNotIn("server_error", s400)

    def test_canonical_missing_flagged(self):
        ids = self._ids(canonical=None)
        self.assertIn("canonical_missing", ids)
        self.assertNotIn("canonical_elsewhere", ids)

    def test_length_boundaries(self):
        self.assertIn("title_long", self._ids(title_length=61))
        self.assertNotIn("title_long", self._ids(title_length=60))
        self.assertIn("meta_desc_long", self._ids(meta_description="a" * 166))
        self.assertIn("meta_desc_short", self._ids(meta_description="a" * 40))
        mid = self._ids(meta_description="a" * 60)
        self.assertNotIn("meta_desc_long", mid)
        self.assertNotIn("meta_desc_short", mid)

    def test_robots_exists_identity(self):
        missing = audit(crawl(GOOD_PAGE, site={"origin": "https://x.com",
                        "robots": {"exists": False}}))
        self.assertIn("robots_missing", {f["id"] for f in missing["findings"]})
        # robots {} → exists is None, which is NOT `is False`; the elif also needs
        # a truthy exists, so neither finding fires (the `is False` identity trap).
        empty = audit(crawl(GOOD_PAGE, site={"origin": "https://x.com", "robots": {}}))
        empty_ids = {f["id"] for f in empty["findings"]}
        self.assertNotIn("robots_missing", empty_ids)
        self.assertNotIn("sitemap_undeclared", empty_ids)

    def test_page_of_contracts(self):
        with self.assertRaises(ValueError):
            audit({"ok": True, "data": {"pages": []}})
        bare = audit({"pages": [GOOD_PAGE]})  # no "data" wrapper
        self.assertIsInstance(bare, dict)
        self.assertEqual(bare["health_score"], 100)


class LocalFileEvidenceTest(unittest.TestCase):
    """Security and indexability must not score 100 off a page never contacted.

    2026-08-09: a local-file crawl produced security 100, indexability 100 and
    every finding tagged Measured, because scoring deducts for findings and the
    only security check asks `not https` — a field that had been derived from
    the scheme of the base URL the caller typed.
    """

    def _local(self, **over):
        page = dict(GOOD_PAGE, status_code=None, https=None,
                    is_indexable=None, source="file", **over)
        return audit(crawl(page))

    def test_unobserved_dimensions_are_unscored_and_named(self):
        r = self._local()
        self.assertIsNone(r["dimension_scores"]["security"])
        self.assertIsNone(r["dimension_scores"]["indexability"])
        self.assertEqual(
            sorted((e["dimension"], e["check"]) for e in r["not_assessed"]),
            [("indexability", "response_status"), ("security", "https")],
        )
        self.assertEqual(r["meta"]["source"], "file")
        # It must not invent a defect either: no finding may claim the page is
        # served over http or returning an error.
        ids = {f["id"] for f in r["findings"]}
        self.assertNotIn("not_https", ids)
        self.assertNotIn("server_error", ids)
        self.assertNotIn("client_error", ids)

    def test_html_derived_checks_still_run_on_a_local_file(self):
        # The negative control: withholding response dimensions must not stop
        # the audit reading what the file itself says.
        r = self._local(canonical="https://elsewhere.example/", noindex=True)
        ids = {f["id"] for f in r["findings"]}
        self.assertIn("noindex", ids)
        self.assertIn("canonical_elsewhere", ids)

    def test_a_real_fetch_is_scored_exactly_as_before(self):
        clean = audit(crawl(dict(GOOD_PAGE, status_code=200, https=True)))
        self.assertEqual(clean["dimension_scores"]["security"], 100)
        self.assertEqual(clean["not_assessed"], [])
        self.assertEqual(clean["meta"]["source"], "fetch")
        http = audit(crawl(dict(GOOD_PAGE, status_code=200, https=False)))
        self.assertEqual(http["dimension_scores"]["security"], 75)
        self.assertIn("not_https", {f["id"] for f in http["findings"]})
        self.assertEqual(http["not_assessed"], [])


class RedirectTest(unittest.TestCase):
    def _ids(self, chain, final="https://x.com/"):
        return {f["id"] for f in audit(crawl({**GOOD_PAGE, "final_url": final, "redirect_chain": chain}))["findings"]}

    def test_one_permanent_hop_is_clean(self):
        ids = self._ids([{"url": "http://x.com/", "status": 301, "location": "https://x.com/"}])
        self.assertFalse(ids & {"redirect_chain", "redirect_https_downgrade", "redirect_temporary"})

    def test_two_hops_form_a_chain(self):
        ids = self._ids([{"url": "https://x.com/", "status": 301, "location": "/index.html"},
                         {"url": "https://x.com/index.html", "status": 301, "location": "https://y.com/"}], "https://y.com/")
        self.assertIn("redirect_chain", ids)
        self.assertNotIn("redirect_https_downgrade", ids)

    def test_https_to_http_hop_is_a_downgrade(self):
        ids = self._ids([{"url": "https://x.com/", "status": 301, "location": "http://y.com/"}], "http://y.com/")
        self.assertIn("redirect_https_downgrade", ids)
        # Upgrading, or a relative location on https, is not a downgrade.
        self.assertNotIn("redirect_https_downgrade", self._ids([{"url": "http://x.com/", "status": 301, "location": "https://x.com/"}]))
        self.assertNotIn("redirect_https_downgrade", self._ids([{"url": "https://x.com/a", "status": 301, "location": "/"}]))

    def test_temporary_hop_flagged_permanent_not(self):
        self.assertIn("redirect_temporary", self._ids([{"url": "https://x.com/a", "status": 302, "location": "/"}]))
        self.assertIn("redirect_temporary", self._ids([{"url": "https://x.com/a", "status": 307, "location": "/"}]))
        self.assertNotIn("redirect_temporary", self._ids([{"url": "https://x.com/a", "status": 308, "location": "/"}]))

    def test_unmeasured_chain_is_not_judged(self):
        ids = {f["id"] for f in audit(crawl({**GOOD_PAGE, "redirect_chain": None}))["findings"]}
        self.assertFalse(ids & {"redirect_chain", "redirect_https_downgrade", "redirect_temporary"})


class DescriptionRepeatsTitleTest(unittest.TestCase):
    def _ids(self, title, desc):
        return {f["id"] for f in audit(crawl({**GOOD_PAGE, "title": title, "title_length": len(title), "meta_description": desc}))["findings"]}

    def test_equal_or_contained_description_flagged(self):
        title = "联想_lenovo笔记本电脑_平板电脑_手机_台式机_服务器_外设数码_联想官网A"
        self.assertIn("meta_desc_repeats_title", self._ids(title, "联想_lenovo笔记本电脑_平板电脑_手机_台式机_服务器_外设数码_联想官网"))
        self.assertIn("meta_desc_repeats_title", self._ids("Acme Widgets — Home", "acme widgets home"))

    def test_distinct_or_short_description_not_flagged(self):
        self.assertNotIn("meta_desc_repeats_title", self._ids("Acme Widgets — Home",
                         "Acme makes steel widgets for factories and ships them worldwide within two days."))
        # Too short to judge as a repeat.
        self.assertNotIn("meta_desc_repeats_title", self._ids("Acme", "Acme"))

    def test_description_that_opens_with_the_title_and_says_more_not_flagged(self):
        # A brand-only title inside a full sentence is the normal homepage shape.
        for title, desc in [
            ("Stack Overflow", "Stack Overflow is the largest, most trusted online community for developers to learn and share their knowledge."),
            ("Northwind Traders", "Fresh coffee beans roasted weekly by Northwind Traders and shipped across Europe in two days."),
            ("山海咖啡烘焙工作室", "山海咖啡烘焙工作室每周新鲜烘焙单品咖啡豆，全国两日内送达，支持按月订阅。"),
        ]:
            self.assertNotIn("meta_desc_repeats_title", self._ids(title, desc), title)

    def test_description_that_only_pads_the_title_flagged(self):
        self.assertIn("meta_desc_repeats_title", self._ids("Acme Widgets — Home", "Acme Widgets — Home."))
        self.assertIn("meta_desc_repeats_title", self._ids("Acme Widgets — Home Page", "Acme Widgets — Home Page 2026"))
        self.assertIn("meta_desc_repeats_title", self._ids("山海咖啡烘焙工作室官方网站", "山海咖啡烘焙工作室官方网站首页"))


class HreflangTest(unittest.TestCase):
    def test_alternate_query_normalization_does_not_change_canonical_identity(self):
        url = "https://x.com/?utm_source=a&lang=ja"
        self.assertEqual(_norm_url(url), url)
        self.assertEqual(_norm_alternate_url(url), "https://x.com/?lang=ja")
        self.assertEqual(_norm_alternate_url("https://x.com/?utm_source=a"), "https://x.com/")

    def _ids(self, tags, final="https://x.com/jp/"):
        return {f["id"] for f in audit(crawl({**GOOD_PAGE, "final_url": final, "canonical": final, "hreflang_tags": tags}))["findings"]}

    def test_set_without_this_page_flagged(self):
        self.assertIn("hreflang_no_self", self._ids([{"hreflang": "en", "href": "https://x.com/"},
                                                      {"hreflang": "ja", "href": "https://x.com/ja/"}]))

    def test_set_with_this_page_absolute_or_relative_is_clean(self):
        self.assertNotIn("hreflang_no_self", self._ids([{"hreflang": "en", "href": "https://x.com/"},
                                                         {"hreflang": "ja", "href": "https://x.com/jp"}]))
        self.assertNotIn("hreflang_no_self", self._ids([{"hreflang": "ja", "href": "/jp/"}]))
        self.assertNotIn("hreflang_no_self", self._ids([]))

    # Query-routed locales (orkas.ai/?lang=es) share one path across every
    # language; a path-only comparison found every page in every set.
    QUERY_SET = [{"hreflang": "en", "href": "https://x.com/"},
                 {"hreflang": "es", "href": "https://x.com/?lang=es"},
                 {"hreflang": "x-default", "href": "https://x.com/"}]

    def _findings(self, tags, final, lang):
        page = {**GOOD_PAGE, "final_url": final, "canonical": final, "lang": lang, "hreflang_tags": tags}
        return {f["id"]: f for f in audit(crawl(page))["findings"]}

    def test_query_routed_locale_is_compared_with_its_query(self):
        self.assertNotIn("hreflang_no_self", self._findings(self.QUERY_SET, "https://x.com/?lang=es", "es"))
        self.assertIn("hreflang_no_self", self._findings(self.QUERY_SET, "https://x.com/?lang=fr", "fr"))
        # Tracking parameters on the crawled URL do not make the page a stranger.
        self.assertNotIn("hreflang_no_self",
                         self._findings(self.QUERY_SET, "https://x.com/?utm_source=a&lang=es", "es"))

    def test_unsupported_page_locale_is_not_told_to_list_itself(self):
        # 2026-12-08: the es-419 page of a site that had deliberately dropped the
        # unsupported es-419 value was told to add itself back to the set.
        found = self._findings(self.QUERY_SET, "https://x.com/?lang=es-419", "es-419")
        self.assertNotIn("hreflang_no_self", found)
        rec = found["hreflang_unsupported_page_locale"]["recommendation"]
        self.assertIn("es-MX", rec)
        self.assertIn("Do not add the unsupported code back", rec)
        self.assertNotIn("List this exact URL in its own hreflang set", rec)

    def test_supported_page_locale_still_needs_a_self_reference(self):
        found = self._findings(self.QUERY_SET, "https://x.com/?lang=pt", "pt-BR")
        self.assertIn("hreflang_no_self", found)
        self.assertNotIn("hreflang_unsupported_page_locale", found)

    def test_unsupported_values_flagged_supported_ones_clean(self):
        def ids(codes):
            tags = [{"hreflang": code, "href": "https://x.com/jp/"} for code in codes]
            return self._ids(tags)
        for code in ("es-419", "en-UK", "en_US", "fil", "es-EU", "en-USA"):
            self.assertIn("hreflang_invalid_code", ids([code]), code)
        self.assertNotIn("hreflang_invalid_code",
                         ids(["en", "en-GB", "pt-BR", "zh-Hant", "zh-Hans-US", "ES-mx", "x-default"]))

    def test_invalid_code_evidence_names_the_replacement(self):
        tags = [{"hreflang": "en-UK", "href": "https://x.com/jp/"}, {"hreflang": "es-419", "href": "https://x.com/jp/"}]
        page = {**GOOD_PAGE, "final_url": "https://x.com/jp/", "canonical": "https://x.com/jp/", "hreflang_tags": tags}
        finding = next(f for f in audit(crawl(page))["findings"] if f["id"] == "hreflang_invalid_code")
        self.assertIn("use GB", finding["evidence"])
        self.assertIn("es-419", finding["evidence"])


class RobotsTest(unittest.TestCase):
    def _result(self, robots, final="https://x.com/"):
        return audit(crawl({**GOOD_PAGE, "final_url": final}, site={"origin": "https://x.com", "robots": robots}))

    def _ids(self, robots, final="https://x.com/"):
        return {f["id"] for f in self._result(robots, final)["findings"]}

    def test_status_classes(self):
        self.assertIn("robots_unreachable", self._ids({"status": 503, "exists": False, "sitemaps": [], "text": ""}))
        self.assertIn("robots_unreachable", self._ids({"status": 429, "exists": False, "sitemaps": [], "text": ""}))
        client = self._ids({"status": 418, "exists": False, "sitemaps": [], "text": ""})
        self.assertIn("robots_client_error", client)
        self.assertNotIn("robots_missing", client)
        missing = self._ids({"status": 404, "exists": False, "sitemaps": [], "text": ""})
        self.assertIn("robots_missing", missing)
        self.assertNotIn("robots_client_error", missing)

    def test_fetch_failure_is_not_assessed(self):
        result = self._result({"status": None, "error": "timed out", "exists": False, "sitemaps": [], "text": ""})
        ids = {f["id"] for f in result["findings"]}
        self.assertFalse(ids & {"robots_missing", "robots_unreachable", "robots_client_error"})
        self.assertIn({"dimension": "crawlability", "check": "robots", "reason": "robots.txt could not be fetched"}, result["not_assessed"])
        self.assertIsNone(result["dimension_scores"]["crawlability"])

    def _rules(self, text, final="https://x.com/"):
        return self._ids({"status": 200, "exists": True, "sitemaps": ["https://x.com/s.xml"], "text": text}, final)

    def test_disallow_all_blocks_the_page(self):
        self.assertIn("robots_blocks_page", self._rules("User-agent: *\nDisallow: /\n"))
        # Stacked user agents share the group.
        self.assertIn("robots_blocks_page", self._rules("User-agent: foo\nUser-agent: *\nDisallow: /\n"))
        self.assertIn("robots_blocks_page", self._rules("User-agent: *\nDisallow: /*?\n", "https://x.com/?a=1"))

    def test_rules_that_leave_the_page_open(self):
        self.assertNotIn("robots_blocks_page", self._rules("User-agent: *\nDisallow: /private\n"))
        self.assertNotIn("robots_blocks_page", self._rules("User-agent: *\nDisallow:\n"))
        # The longer allow wins over the shorter disallow.
        self.assertNotIn("robots_blocks_page", self._rules("User-agent: *\nDisallow: /\nAllow: /$\n"))
        # AI-crawler groups are geo-score's concern, not a search-crawler block.
        self.assertNotIn("robots_blocks_page", self._rules("User-agent: GPTBot\nDisallow: /\n"))

    def test_a_crawler_with_its_own_group_ignores_star(self):
        result = self._result({"status": 200, "exists": True, "sitemaps": ["https://x.com/s.xml"],
                               "text": "User-agent: *\nDisallow: /\n\nUser-agent: Googlebot\nAllow: /\n"})
        finding = next(f for f in result["findings"] if f["id"] == "robots_blocks_page")
        self.assertIn("Bingbot", finding["evidence"])
        self.assertNotIn("Googlebot", finding["evidence"])



class H1TextTest(unittest.TestCase):
    """2026-12-13 requester decision C. Development evidence: the Zelda and
    Nintendo Today pages each have one H1 holding only a logo image (no text);
    linear.app's homepage and /asks repeat the H1 text three times inside one
    H1 (responsive variants in the served HTML)."""

    def ids(self, h1s, **extra):
        page = dict(GOOD_PAGE, h1s=h1s, h1_count=len(h1s), **extra)
        return {f["id"]: f for f in audit(crawl(page))["findings"]}

    def test_an_h1_without_text_is_reported(self):
        only = self.ids([""])
        self.assertEqual(only["h1_empty"]["severity"], "high")
        self.assertIn("1 of 1", only["h1_empty"]["evidence"])
        self.assertNotIn("h1_missing", only)
        mixed = self.ids(["Plans for every team", "  "])
        self.assertEqual(mixed["h1_empty"]["severity"], "medium")
        self.assertIn("1 of 2", mixed["h1_empty"]["evidence"])
        for h1s in (["Plans for every team"], []):
            self.assertNotIn("h1_empty", self.ids(h1s))

    def test_an_image_only_h1_from_real_markup_has_no_text(self):
        import importlib.util
        spec = importlib.util.spec_from_file_location(
            "crawl_for_h1", os.path.join(os.path.dirname(__file__), "..", "..", "seo-crawl", "scripts", "crawl.py"))
        sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "seo-crawl", "scripts"))
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        page = module.extract_fields('<html><body><h1 class="mv__logo"><img src="logo.webp" alt="Series 40th"></h1>'
                                     '<p>Body.</p></body></html>', "https://x.com/", status=200)
        self.assertEqual(page["h1s"], [""])
        self.assertIn("h1_empty", {f["id"] for f in audit(crawl(dict(GOOD_PAGE, **{
            k: page[k] for k in ("h1s", "h1_count")})))["findings"]})

    def test_h1_text_repeated_inside_one_h1_or_across_h1s_is_reported(self):
        linear_like = ("The product development system for teams and agents"
                       "The product developmentsystem for teams and agents"
                       "The product development system for teams and agents")
        finding = self.ids([linear_like])["h1_repeated_text"]
        self.assertEqual((finding["severity"], finding["dimension"]), ("medium", "structure"))
        self.assertIn("3 times", finding["evidence"])
        self.assertIn("2 times", self.ids(["Turn requests into issues Turn requests into issues"])["h1_repeated_text"]["evidence"])
        self.assertIn("h1_repeated_text", self.ids(["联想知识库产品支持联想知识库产品支持"]))
        across = self.ids(["Plans for every team", "Plans  for every team"])["h1_repeated_text"]
        self.assertIn("2 h1 elements", across["evidence"])

    def test_headings_that_merely_repeat_a_word_or_name_are_not_reported(self):
        for h1s in (["Walla Walla"], ["Bora Bora travel guide"], ["New York, New York"],
                    ["Tora! Tora! Tora!"], ["Fast builds, fast deploys"], ["产品动态产品动态"],
                    ["Artificial colleagues.Natural collaboration."], ["Plans", "Pricing"], ["", ""]):
            self.assertNotIn("h1_repeated_text", self.ids(h1s), h1s)


if __name__ == "__main__":
    unittest.main()
