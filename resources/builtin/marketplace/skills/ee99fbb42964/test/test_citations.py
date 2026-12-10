"""Unit tests for deep-research citations (anti-fabrication). stdlib unittest, no deps.

Run:  cd PC/resources/builtin/marketplace/skills/ee99fbb42964 && python3 -m unittest
or:   python3 -m unittest discover -s <skill>/test

Covers BOTH matching shapes (real quotes/DOIs we must accept despite formatting
differences) and look-alike non-matching shapes (paraphrases, wrong-source
quotes, invented DOIs, phantom sources) that must be flagged — per the repo's
text-processing test rule.
"""

import os
import hashlib
import json
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "scripts"))

import citations  # noqa: E402
from citations import (  # noqa: E402
    MIN_QUOTE_CHARS, _cli_stdout, _enrich_sources_from_evidence_ledger,
    _expand_compact_landscape_payload, _normalize_url, references, verify,
)


# s1 uses a hyphen in "Local-first"; the quote tests feed an en-dash + caps +
# double-spaces variant to prove normalization, not paraphrase, is what passes.
SOURCES = [
    {"id": "s1", "url": "https://example.com/paper", "title": "On Local Agents",
     "date": "2024-05-01", "doi": "10.1234/abcd.5678",
     "text": ("Local-first AI agents keep user data on the device. "
              "The study reports a 42% latency reduction.")},
    {"id": "s2", "url": "https://example.org/blog/", "title": "Cloud Blog",
     "date": "2023-01-01",
     "text": ("Cloud agents stream everything to a server and add round-trip "
              "latency. See 10.5555/xyz.999 for details.")},
]


def _cite(**kw):
    return kw


def _claim(text, *cits):
    return {"text": text, "citations": list(cits)}


def _verify(claims, sources=None):
    return verify({"sources": SOURCES if sources is None else sources, "claims": claims})


def _write_trusted_snapshot(path, url, text, *, content_hash=None):
    row = {
        "schema_version": 1,
        "canonical_url": url,
        "captured_at": "2026-08-20T00:00:00.000Z",
        "content_sha256": (
            content_hash
            if content_hash is not None
            else hashlib.sha256(text.encode("utf-8")).hexdigest()
        ),
        "text": text,
    }
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(json.dumps(row) + "\n")


def _write_single_compact_case(directory, *, source_url, claim):
    input_path = os.path.join(directory, "citations_input.json")
    ledger_path = os.path.join(directory, "evidence_ledger.jsonl")
    with open(input_path, "w", encoding="utf-8") as fh:
        json.dump({
            "compact_landscape": {
                "candidates": [{
                    "candidate": "Example app",
                    "best_for": "Desktop use",
                    "ideal_user": "Desktop user",
                }],
            },
        }, fh)
    with open(ledger_path, "w", encoding="utf-8") as fh:
        fh.write(json.dumps({
            "id": "claim_os",
            "candidate": "Example app",
            "field": "os",
            "source_id": "official",
            "canonical_url": source_url,
            "quote": claim,
            "claim": claim,
        }) + "\n")
    return input_path


def _comparison_fixture(*, privacy_field="local_offline"):
    facts = {
        "os": "The desktop app supports Windows and macOS.",
        "setup_ease": "The desktop app provides a signed installer.",
        "model_capabilities": "The desktop app supports local language models.",
        privacy_field: (
            "The desktop app runs fully offline."
            if privacy_field == "local_offline"
            else "The desktop app keeps private data on the device."
        ),
        "pricing_cost": "The desktop app is free for personal use.",
        "key_limitations": "The desktop app requires sixteen gigabytes of memory.",
    }
    claims = []
    field_claims = {}
    for field, text in facts.items():
        claim_id = "claim_{}".format(field)
        claims.append({
            "id": claim_id,
            "text": text,
            "citations": [{"source": "official", "quote": text}],
        })
        field_claims[field] = [claim_id]
    row = {
        "candidate": "Example desktop app",
        "best_for": "Everyday private use",
        "os": "Not verified",
        "setup_ease": "Not verified",
        "model_capabilities": "Not verified",
        "local_offline": "Not verified",
        "privacy_data_handling": "Not verified",
        "pricing_cost": "Not verified",
        "key_limitations": "Not verified",
        "ideal_user": "Everyday desktop user",
        "evidence_sources": ["official"],
        "field_claims": field_claims,
        **facts,
    }
    return {
        "sources": [{
            "id": "official",
            "url": "https://example.com/desktop-app",
            "title": "Official desktop app guide",
            "text": " ".join(facts.values()),
        }],
        "claims": claims,
        "comparison": [row],
    }


class QuoteVerification(unittest.TestCase):
    def test_verified_despite_formatting(self):
        # en-dash for hyphen, uppercase, and collapsed double spaces must still match.
        q = "Local–first  AI  agents keep USER data on the device"
        out = _verify([_claim("Local agents are private.", _cite(source="s1", quote=q))])
        c = out["claims"][0]["citations"][0]
        self.assertEqual(c["quote_status"], "verified")
        self.assertEqual(c["verdict"], "verified")
        self.assertEqual(out["claims"][0]["citations"][0]["verdict"], "verified")
        self.assertEqual(c["ref"], 1)
        self.assertEqual(out["flags"], [])

    def test_paraphrase_is_flagged_not_verified(self):
        # Same meaning, different words — must NOT pass (this is the whole point).
        q = "Local-first AI agents store your data on the phone"
        out = _verify([_claim("x", _cite(source="s1", quote=q))])
        c = out["claims"][0]["citations"][0]
        self.assertEqual(c["quote_status"], "not_found")
        self.assertEqual(c["verdict"], "flagged")
        self.assertNotIn("supported", out["claims"][0])
        self.assertEqual(out["flags"][0]["issue"], "quote_not_found_in_source")

    def test_real_quote_attributed_to_wrong_source_is_flagged(self):
        # The quote is real — but it lives in s2, and the claim cites s1.
        q = "Cloud agents stream everything to a server"
        out = _verify([_claim("x", _cite(source="s1", quote=q))])
        c = out["claims"][0]["citations"][0]
        self.assertEqual(c["quote_status"], "not_found")
        self.assertEqual(c["verdict"], "flagged")

    def test_fabricated_quote_is_flagged(self):
        out = _verify([_claim("x", _cite(source="s1", quote="agents achieve full sentience overnight"))])
        self.assertEqual(out["claims"][0]["citations"][0]["quote_status"], "not_found")

    def test_short_quote_is_too_short_not_verified(self):
        short = "AI agents"  # < MIN_QUOTE_CHARS after normalization
        self.assertLess(len(short), MIN_QUOTE_CHARS)
        out = _verify([_claim("x", _cite(source="s1", quote=short))])
        c = out["claims"][0]["citations"][0]
        self.assertEqual(c["quote_status"], "too_short")
        self.assertEqual(c["verdict"], "weak")          # real source, just unprovable
        self.assertNotIn("supported", out["claims"][0])
        self.assertEqual(out["flags"], [])

    def test_quote_matching_never_asserts_semantic_support(self):
        # Opposite meanings share almost every word; translations share none.
        quote = "Example Desktop does not support Windows."
        source = {"id": "s", "url": "https://example.test/os", "text": quote}
        for claim in (
            "Example Desktop supports Windows.",
            "Example Desktop does not support Windows.",
            "此桌面应用无法在微软的操作系统上使用。",
            "This treatment cures cancer.",
        ):
            with self.subTest(claim=claim):
                out = _verify([_claim(claim, _cite(source="s", quote=quote))], [source])
                result = out["claims"][0]
                self.assertEqual(result["text"], claim)
                self.assertEqual(result["citations"][0]["quote_status"], "verified")
                self.assertNotIn("supported", result)
                self.assertNotIn("support_status", result)
                self.assertNotIn("alignment_status", result["citations"][0])
                self.assertEqual(out["evidence_rows"][0]["quote"], quote)
                self.assertIn("quote matched", out["evidence_markdown"])
                self.assertNotIn("recommendation_markdown", out)

    def test_chinese_exact_quote_is_matched(self):
        source = {
            "id": "zh",
            "url": "https://example.cn/study",
            "text": "临床试验显示，该疗法使部分癌症患者达到完全缓解，但仍需更长期随访。",
        }
        out = _verify([
            _claim(
                "该疗法可能使部分癌症患者完全缓解。",
                _cite(source="zh", quote="该疗法使部分癌症患者达到完全缓解"),
            ),
        ], sources=[source])
        self.assertEqual(out["claims"][0]["citations"][0]["verdict"], "verified")
        self.assertNotIn("alignment_status", out["claims"][0]["citations"][0])


class DoiVerification(unittest.TestCase):
    def test_doi_matches_source_field(self):
        out = _verify([_claim("x", _cite(source="s1", quote="keep user data on the device",
                                         doi="10.1234/abcd.5678"))])
        self.assertEqual(out["claims"][0]["citations"][0]["doi_status"], "verified")

    def test_doi_found_in_source_text(self):
        out = _verify([_claim("x", _cite(source="s2", quote="add round-trip latency",
                                         doi="10.5555/xyz.999"))])
        self.assertEqual(out["claims"][0]["citations"][0]["doi_status"], "verified")

    def test_malformed_doi_is_flagged(self):
        out = _verify([_claim("x", _cite(source="s1", quote="keep user data on the device",
                                         doi="10/not-a-doi"))])
        c = out["claims"][0]["citations"][0]
        self.assertEqual(c["doi_status"], "malformed")
        self.assertEqual(c["verdict"], "flagged")
        self.assertEqual(out["flags"][0]["issue"], "doi_malformed")

    def test_wellformed_but_absent_doi_is_flagged(self):
        out = _verify([_claim("x", _cite(source="s1", quote="keep user data on the device",
                                         doi="10.9999/invented.111"))])
        c = out["claims"][0]["citations"][0]
        self.assertEqual(c["doi_status"], "unverified")
        self.assertEqual(c["verdict"], "flagged")
        self.assertEqual(out["flags"][0]["issue"], "doi_not_found_in_source")


class SourceResolution(unittest.TestCase):
    def test_unknown_source_is_flagged(self):
        out = _verify([_claim("x", _cite(source="s99", quote="whatever it says here"))])
        c = out["claims"][0]["citations"][0]
        self.assertEqual(c["url_status"], "unknown")
        self.assertEqual(c["verdict"], "flagged")
        self.assertEqual(out["flags"][0]["issue"], "citation_source_not_found")

    def test_resolve_by_url_with_fragment_and_case(self):
        # No source id — resolve by url, tolerating fragment + trailing-slash + host case.
        out = _verify([_claim("x", _cite(url="https://EXAMPLE.com/paper#s2",
                                         quote="keep user data on the device"))])
        c = out["claims"][0]["citations"][0]
        self.assertEqual(c["url_status"], "known")
        self.assertEqual(c["resolved_by"], "url")
        self.assertEqual(c["verdict"], "verified")

    def test_no_quote_no_doi_is_weak_and_unproven(self):
        out = _verify([_claim("x", _cite(source="s1"))])
        c = out["claims"][0]["citations"][0]
        self.assertEqual(c["verdict"], "weak")
        self.assertNotIn("supported", out["claims"][0])


class SourceTextCache(unittest.TestCase):
    def test_source_text_normalized_once_for_repeated_citations(self):
        original = citations._normalize_text
        source_text_normalizations = 0

        def counting_normalize(text):
            nonlocal source_text_normalizations
            if text == SOURCES[0]["text"]:
                source_text_normalizations += 1
            return original(text)

        citations._normalize_text = counting_normalize
        try:
            out = _verify([
                _claim("a", _cite(source="s1", quote="keep user data on the device")),
                _claim("b", _cite(source="s1", quote="The study reports a 42% latency reduction")),
                _claim("c", _cite(source="s1", quote="Local-first AI agents keep user data")),
            ])
        finally:
            citations._normalize_text = original

        self.assertEqual(out["summary"]["verified"], 3)
        self.assertEqual(source_text_normalizations, 1)


class References(unittest.TestCase):
    def test_dedup_same_url_different_ids(self):
        s3 = {"id": "s3", "url": "https://example.com/paper/",  # trailing slash == s1
              "title": "dup", "text": SOURCES[0]["text"]}
        out = verify({"sources": SOURCES + [s3], "claims": [
            _claim("a", _cite(source="s1", quote="keep user data on the device")),
            _claim("b", _cite(source="s3", quote="keep user data on the device")),
        ]})
        self.assertEqual(len(out["references"]), 1)
        self.assertEqual(out["claims"][0]["citations"][0]["ref"], 1)
        self.assertEqual(out["claims"][1]["citations"][0]["ref"], 1)


class CompactLandscapeInput(unittest.TestCase):
    def test_expands_tagged_evidence_and_writes_verified_report(self):
        field_claims = {
            "os": "The desktop app supports Windows and macOS.",
            "setup_ease": "The desktop app provides a signed installer.",
            "model_capabilities": "The desktop app supports local language models.",
            "local_offline": "The desktop app runs fully offline after setup.",
            "pricing_cost": "The desktop app is free for personal use.",
            "key_limitations": "The desktop app requires sixteen gigabytes of memory.",
        }
        with tempfile.TemporaryDirectory() as tmp:
            ledger_path = os.path.join(tmp, "evidence_ledger.jsonl")
            snapshot_path = os.path.join(tmp, "source_snapshots.jsonl")
            input_path = os.path.join(tmp, "citations_input.json")
            output_path = os.path.join(tmp, "citations_output.json")
            report_path = os.path.join(tmp, "RESEARCH-REPORT.md")
            with open(ledger_path, "w", encoding="utf-8") as fh:
                for index, (field, claim) in enumerate(field_claims.items(), 1):
                    fh.write(json.dumps({
                        "id": "claim_{}".format(index),
                        "candidate": "Example desktop app",
                        "field": field,
                        "source_id": "official",
                        "url": "https://example.com/desktop-app",
                        "title": "Official desktop app guide",
                        "source_date": "2026-08-20",
                        "accessed_at": "2026-08-20",
                        "quote": claim,
                        "claim": claim,
                        "limitations": "Official product source only.",
                    }, ensure_ascii=False) + "\n")
            payload = {
                "compact_landscape": {
                    "title": "Example desktop-app comparison",
                    "boundary": "Official evidence accessed on 2026-08-20.",
                    "analysis_markdown": "## Recommendations\n\n 仅在内存充足时选择本地方案 [E6]。\n\n价格不等于适用性。 ",
                    "candidates": [{
                        "candidate": "Example desktop app",
                        "best_for": "Everyday private use",
                        "ideal_user": "Everyday desktop user",
                    }],
                },
            }
            with open(input_path, "w", encoding="utf-8") as fh:
                json.dump(payload, fh)

            _write_trusted_snapshot(
                snapshot_path,
                "https://example.com/desktop-app",
                "\n".join(field_claims.values()),
            )

            with mock.patch.dict(
                os.environ,
                {"ORKAS_DEEP_RESEARCH_EVIDENCE_FILE": snapshot_path},
            ):
                result = citations.main([
                    "--op", "verify",
                    "--input", input_path,
                    "--out", output_path,
                    "--report-out", report_path,
                ])

            data = result["data"]
            self.assertEqual(data["summary"]["verified"], 6)
            self.assertNotIn("comparison_recommendation_ready", data["summary"])
            self.assertEqual(
                data["compact_landscape_expansion"]["selected_evidence_rows"], 6
            )
            self.assertTrue(os.path.isfile(report_path))
            with open(report_path, encoding="utf-8") as fh:
                report = fh.read()
            self.assertIn("# Example desktop-app comparison", report)
            self.assertIn("Official evidence accessed on 2026-08-20.", report)
            self.assertIn("## Recommendations", report)
            self.assertIn(payload["compact_landscape"]["analysis_markdown"], report)
            self.assertNotIn("material limitation:", report)
            self.assertIn("| Candidate | Best for |", report)
            self.assertIn("## Evidence used", report)
            self.assertEqual(
                data["compact_landscape_expansion"]["missing_snapshot_sources"],
                0,
            )

            # A later research run is a new report, not a revision: rerunning
            # onto an existing target must fail instead of truncating it.
            with mock.patch.dict(
                os.environ,
                {"ORKAS_DEEP_RESEARCH_EVIDENCE_FILE": snapshot_path},
            ):
                with self.assertRaises(ValueError) as caught:
                    citations.main([
                        "--op", "verify",
                        "--input", input_path,
                        "--out", output_path,
                        "--report-out", report_path,
                    ])
            self.assertIn("already exists", str(caught.exception))
            with open(report_path, encoding="utf-8") as fh:
                self.assertEqual(fh.read(), report)

            # The no-overwrite contract must be one filesystem operation, not
            # exists()+write(), or concurrent runs can both pass the probe.
            with mock.patch("builtins.open", mock.mock_open()) as report_open:
                citations._write_new_report("RESEARCH-atomic.md", "# report\n")
            report_open.assert_called_once_with(
                "RESEARCH-atomic.md", "x", encoding="utf-8"
            )

            stdout = _cli_stdout(result, [
                "--input", input_path,
                "--out", output_path,
                "--report-out", report_path,
            ])
            self.assertEqual(stdout["report"]["path"], report_path)
            self.assertNotIn("comparison_markdown", stdout)
            self.assertNotIn("evidence_markdown", stdout)

    def test_fabricated_compact_quote_is_not_supported_by_host_snapshot(self):
        with tempfile.TemporaryDirectory() as tmp:
            input_path = os.path.join(tmp, "citations_input.json")
            ledger_path = os.path.join(tmp, "evidence_ledger.jsonl")
            snapshot_path = os.path.join(tmp, "source_snapshots.jsonl")
            with open(input_path, "w", encoding="utf-8") as fh:
                json.dump({
                    "compact_landscape": {
                        "candidates": [{
                            "candidate": "Example app",
                            "best_for": "Desktop use",
                            "ideal_user": "Desktop user",
                        }],
                    },
                }, fh)
            with open(ledger_path, "w", encoding="utf-8") as fh:
                fh.write(json.dumps({
                    "id": "claim_os",
                    "candidate": "Example app",
                    "field": "os",
                    "source_id": "official",
                    "canonical_url": "https://example.com/app",
                    "quote": "The app supports every desktop operating system.",
                    "claim": "The app supports every desktop operating system.",
                }) + "\n")
            _write_trusted_snapshot(
                snapshot_path,
                "https://example.com/app",
                "The official page documents a browser application.",
            )

            with mock.patch.dict(
                os.environ,
                {"ORKAS_DEEP_RESEARCH_EVIDENCE_FILE": snapshot_path},
            ):
                result = citations.main([
                    "--op", "verify",
                    "--input", input_path,
                ])

            data = result["data"]
            self.assertEqual(data["summary"]["verified"], 0)
            self.assertEqual(data["summary"]["flagged"], 1)
            self.assertEqual(data["claims"][0]["citations"][0]["quote_status"], "not_found")

    def test_tampered_host_snapshot_fails_closed(self):
        with tempfile.TemporaryDirectory() as tmp:
            input_path = os.path.join(tmp, "citations_input.json")
            ledger_path = os.path.join(tmp, "evidence_ledger.jsonl")
            snapshot_path = os.path.join(tmp, "source_snapshots.jsonl")
            claim = "The app supports Windows and macOS."
            with open(input_path, "w", encoding="utf-8") as fh:
                json.dump({
                    "compact_landscape": {
                        "candidates": [{
                            "candidate": "Example app",
                            "best_for": "Desktop use",
                            "ideal_user": "Desktop user",
                        }],
                    },
                }, fh)
            with open(ledger_path, "w", encoding="utf-8") as fh:
                fh.write(json.dumps({
                    "id": "claim_os",
                    "candidate": "Example app",
                    "field": "os",
                    "source_id": "official",
                    "canonical_url": "https://example.com/app",
                    "quote": claim,
                    "claim": claim,
                }) + "\n")
            _write_trusted_snapshot(
                snapshot_path,
                "https://example.com/app",
                claim,
                content_hash="0" * 64,
            )

            with mock.patch.dict(
                os.environ,
                {"ORKAS_DEEP_RESEARCH_EVIDENCE_FILE": snapshot_path},
            ):
                result = citations.main([
                    "--op", "verify",
                    "--input", input_path,
                ])

            expansion = result["data"]["compact_landscape_expansion"]
            self.assertEqual(result["data"]["summary"]["verified"], 0)
            self.assertEqual(expansion["trusted_source_snapshots"]["valid_rows"], 0)
            self.assertEqual(expansion["trusted_source_snapshots"]["invalid_rows"], 1)
            self.assertEqual(expansion["missing_snapshot_sources"], 1)

    def test_compact_quote_cannot_borrow_matching_text_from_another_url(self):
        with tempfile.TemporaryDirectory() as tmp:
            claim = "The app supports Windows and macOS."
            input_path = _write_single_compact_case(
                tmp,
                source_url="https://claimed.example/app",
                claim=claim,
            )
            snapshot_path = os.path.join(tmp, "source_snapshots.jsonl")
            _write_trusted_snapshot(
                snapshot_path,
                "https://different.example/app",
                claim,
            )

            with mock.patch.dict(
                os.environ,
                {"ORKAS_DEEP_RESEARCH_EVIDENCE_FILE": snapshot_path},
            ):
                result = citations.main([
                    "--op", "verify",
                    "--input", input_path,
                ])

            data = result["data"]
            expansion = data["compact_landscape_expansion"]
            self.assertEqual(data["summary"]["verified"], 0)
            self.assertEqual(data["summary"]["flagged"], 1)
            self.assertEqual(
                data["claims"][0]["citations"][0]["quote_status"],
                "not_found",
            )
            self.assertEqual(expansion["missing_snapshot_sources"], 1)

    def test_valid_snapshot_survives_a_partial_trailing_jsonl_row(self):
        with tempfile.TemporaryDirectory() as tmp:
            claim = "The app supports Windows and macOS."
            source_url = "https://example.com/app"
            input_path = _write_single_compact_case(
                tmp,
                source_url=source_url,
                claim=claim,
            )
            snapshot_path = os.path.join(tmp, "source_snapshots.jsonl")
            _write_trusted_snapshot(snapshot_path, source_url, claim)
            with open(snapshot_path, "a", encoding="utf-8") as fh:
                fh.write('{"schema_version":1,"canonical_url":')

            with mock.patch.dict(
                os.environ,
                {"ORKAS_DEEP_RESEARCH_EVIDENCE_FILE": snapshot_path},
            ):
                result = citations.main([
                    "--op", "verify",
                    "--input", input_path,
                ])

            data = result["data"]
            diagnostics = data["compact_landscape_expansion"][
                "trusted_source_snapshots"
            ]
            self.assertEqual(data["summary"]["verified"], 1)
            self.assertEqual(data["summary"]["flagged"], 0)
            self.assertEqual(diagnostics["valid_rows"], 1)
            self.assertEqual(diagnostics["invalid_rows"], 1)
            self.assertEqual(diagnostics["source_urls"], 1)

    def test_compact_field_uses_the_first_evidence_row_that_verifies(self):
        with tempfile.TemporaryDirectory() as tmp:
            input_path = os.path.join(tmp, "citations_input.json")
            ledger_path = os.path.join(tmp, "evidence_ledger.jsonl")
            snapshot_path = os.path.join(tmp, "source_snapshots.jsonl")
            source_url = "https://example.com/app"
            unsupported = "The app supports every desktop operating system."
            supported = "The app supports Windows and macOS."
            with open(input_path, "w", encoding="utf-8") as fh:
                json.dump({
                    "compact_landscape": {
                        "candidates": [{
                            "candidate": "Example app",
                            "best_for": "Desktop use",
                            "ideal_user": "Desktop user",
                        }],
                    },
                }, fh)
            with open(ledger_path, "w", encoding="utf-8") as fh:
                for claim_id, claim in (
                    ("unsupported_os", unsupported),
                    ("supported_os", supported),
                ):
                    fh.write(json.dumps({
                        "id": claim_id,
                        "candidate": "Example app",
                        "field": "os",
                        "source_id": "official",
                        "canonical_url": source_url,
                        "quote": claim,
                        "claim": claim,
                    }) + "\n")
            _write_trusted_snapshot(snapshot_path, source_url, supported)

            with mock.patch.dict(
                os.environ,
                {"ORKAS_DEEP_RESEARCH_EVIDENCE_FILE": snapshot_path},
            ):
                result = citations.main([
                    "--op", "verify",
                    "--input", input_path,
                ])

            data = result["data"]
            self.assertEqual(data["summary"]["verified"], 1)
            self.assertEqual(data["summary"]["flagged"], 0)
            self.assertEqual(data["claims"][0]["id"], "supported_os")
            self.assertIn(supported, data["comparison_rows"][0]["os"])
            self.assertNotIn(unsupported, data["comparison_markdown"])

    def test_compact_selection_does_not_infer_meaning_from_words(self):
        with tempfile.TemporaryDirectory() as tmp:
            input_path = os.path.join(tmp, "citations_input.json")
            ledger_path = os.path.join(tmp, "evidence_ledger.jsonl")
            snapshot_path = os.path.join(tmp, "source_snapshots.jsonl")
            source_url = "https://example.com/app"
            unrelated_quote = "The company was founded in 2018."
            unsupported = "The app supports every desktop operating system."
            supported = "The app supports Windows and macOS."
            with open(input_path, "w", encoding="utf-8") as fh:
                json.dump({
                    "compact_landscape": {
                        "candidates": [{
                            "candidate": "Example app",
                            "best_for": "Desktop use",
                            "ideal_user": "Desktop user",
                        }],
                    },
                }, fh)
            with open(ledger_path, "w", encoding="utf-8") as fh:
                for claim_id, claim, quote in (
                    ("misaligned_os", unsupported, unrelated_quote),
                    ("supported_os", supported, supported),
                ):
                    fh.write(json.dumps({
                        "id": claim_id,
                        "candidate": "Example app",
                        "field": "os",
                        "source_id": "official",
                        "canonical_url": source_url,
                        "quote": quote,
                        "claim": claim,
                    }) + "\n")
            _write_trusted_snapshot(
                snapshot_path,
                source_url,
                "{} {}".format(unrelated_quote, supported),
            )

            with mock.patch.dict(
                os.environ,
                {"ORKAS_DEEP_RESEARCH_EVIDENCE_FILE": snapshot_path},
            ):
                result = citations.main([
                    "--op", "verify",
                    "--input", input_path,
                ])

            data = result["data"]
            self.assertEqual(data["summary"]["verified"], 1)
            self.assertEqual(data["summary"]["flagged"], 0)
            self.assertEqual(data["claims"][0]["id"], "misaligned_os")
            self.assertIn(unsupported, data["comparison_rows"][0]["os"])
            self.assertNotIn("supported", data["claims"][0])

    def test_compact_report_preserves_ledger_ids_after_a_failed_row_is_removed(self):
        with tempfile.TemporaryDirectory() as tmp:
            source_url = "https://example.test/guide"
            input_path = _write_single_compact_case(tmp, source_url=source_url,
                                                    claim="Runs on Windows computers.")
            ledger_path = os.path.join(tmp, "evidence_ledger.jsonl")
            snapshot_path = os.path.join(tmp, "snapshots.jsonl")
            rows = [
                {"id": "E1", "field": "os", "claim": "Runs on Windows computers."},
                {"id": "E2", "field": "pricing_cost", "claim": "Free for everyone forever."},
                {"id": "limit_3", "field": "key_limitations", "claim": "Requires sixteen gigabytes of memory."},
            ]
            for row in rows:
                row.update(candidate="Example app", source_id="official", canonical_url=source_url,
                           quote=row["claim"])
            _write_trusted_snapshot(snapshot_path, source_url,
                                    rows[0]["quote"] + " " + rows[2]["quote"])
            with open(input_path, encoding="utf-8") as fh:
                spec = json.load(fh)
            analysis = "## Choice\nOnly with sufficient memory [limit_3]."
            spec["compact_landscape"]["analysis_markdown"] = analysis
            with open(input_path, "w", encoding="utf-8") as fh:
                json.dump(spec, fh)
            for index, current_rows in enumerate((rows, [rows[0], rows[2]])):
                with open(ledger_path, "w", encoding="utf-8") as fh:
                    for row in current_rows:
                        fh.write(json.dumps(row) + "\n")
                report_path = os.path.join(tmp, "report-{}.md".format(index))
                with mock.patch.dict(os.environ, {"ORKAS_DEEP_RESEARCH_EVIDENCE_FILE": snapshot_path}):
                    data = citations.main(["--input", input_path, "--report-out", report_path])["data"]
                self.assertEqual([row["evidence_id"] for row in data["evidence_rows"]], ["E1", "limit_3"])
                self.assertEqual(data["comparison_rows"][0]["key_limitations"],
                                 "Requires sixteen gigabytes of memory. [limit_3]")
                with open(report_path, encoding="utf-8") as fh:
                    report = fh.read()
                self.assertIn(analysis, report)
                self.assertIn("[limit_3] Requires sixteen gigabytes", report)
                self.assertEqual(data["summary"]["flagged"], 1 if index == 0 else 0)

    def test_report_requires_agent_analysis_without_creating_outputs(self):
        with tempfile.TemporaryDirectory() as tmp:
            input_path = _write_single_compact_case(tmp, source_url="https://example.test/os",
                                                    claim="The app supports Windows and macOS.")
            with open(input_path, encoding="utf-8") as fh:
                payload = json.load(fh)
            report_path = os.path.join(tmp, "RESEARCH-example.md")
            output_path = os.path.join(tmp, "citations_output.json")
            for value in (None, "", "  ", [], {"text": "recommend"}):
                payload["compact_landscape"]["analysis_markdown"] = value
                with open(input_path, "w", encoding="utf-8") as fh:
                    json.dump(payload, fh)
                with self.assertRaisesRegex(ValueError, "analysis_markdown"):
                    citations.main(["--input", input_path, "--out", output_path,
                                    "--report-out", report_path])
                self.assertFalse(os.path.exists(report_path))
                self.assertFalse(os.path.exists(output_path))

    def test_compact_report_marks_unverified_citations_at_their_explicit_reference(self):
        with tempfile.TemporaryDirectory() as tmp:
            url = "https://example.test/guide"
            input_path = _write_single_compact_case(tmp, source_url=url,
                                                    claim="Windows computers are supported.")
            rows = [
                ("E1", "os", "Windows computers are supported."),
                ("E2", "pricing_cost", "Free for every user forever."),
                ("E3", "local_offline", "Local models run on the device."),
                ("E4", "privacy_data_handling", "Private."),
                ("risk_4", "key_limitations", "Memory use is lower compared with earlier versions."),
                ("E20", "setup_ease", "Installers are available for download."),
            ]
            with open(os.path.join(tmp, "evidence_ledger.jsonl"), "w", encoding="utf-8") as fh:
                for claim_id, field, claim in rows:
                    fh.write(json.dumps({"id": claim_id, "candidate": "Example app", "field": field,
                                         "claim": claim, "quote": claim, "source_id": "official",
                                         "canonical_url": url}) + "\n")
            snapshot = os.path.join(tmp, "snapshots.jsonl")
            _write_trusted_snapshot(snapshot, url, " ".join(rows[i][2] for i in (0, 2, 3, 5)))
            with open(input_path, encoding="utf-8") as fh:
                payload = json.load(fh)
            untouched = ("Verified [E1] (E20) and （E3）. Model E2, [E2-doc], [E99].\n"
                         "Literal `([E2])` and [E2](https://example.test/docs) and https://example.test/(E2).\n"
                         "Escaped \\[E2] and [text](E2) and [E2]: ordinary reference definition.\n"
                         "```text\n[E2]\n```\n")
            analysis = ("## Selection\nFree（E2）。 Mixed [E1, E2]. Range (E1–E3). Risk [risk_4]. Privacy [E4].\n" + untouched)
            payload["compact_landscape"]["analysis_markdown"] = analysis
            payload["compact_landscape"]["boundary"] = "Source caveat (E2)."
            with open(input_path, "w", encoding="utf-8") as fh:
                json.dump(payload, fh)
            report_path = os.path.join(tmp, "report.md")
            with mock.patch.dict(os.environ, {"ORKAS_DEEP_RESEARCH_EVIDENCE_FILE": snapshot}):
                result = citations.main(["--op", "verify", "--input", input_path,
                                         "--report-out", report_path])
                data = result["data"]
            with open(report_path, encoding="utf-8") as fh:
                report = fh.read()
            self.assertEqual(data["summary"]["verified"], 3)
            self.assertEqual(data["summary"]["flagged"], 2)
            self.assertEqual(data["summary"]["weak"], 1)
            self.assertIn("Free（E2） (Not verified: E2)。", report)
            self.assertIn("Mixed [E1, E2] (Not verified: E2).", report)
            self.assertIn("Range (E1–E3) (Not verified: E2).", report)
            self.assertIn("Risk [risk_4] (Not verified: risk_4).", report)
            self.assertIn("Privacy [E4] (Not verified: E4).", report)
            self.assertIn("Source caveat (E2) (Not verified: E2).", report)
            self.assertIn(untouched, report)
            self.assertIn("Not verified: Pricing/cost", data["comparison_markdown"])
            self.assertEqual({row["evidence_id"] for row in data["evidence_rows"]}, {"E1", "E3", "E20"})
            # Claims are selected in comparison-field order, not ledger order.
            # A compact diagnostic must identify the original durable row.
            stdout = _cli_stdout(result, ["--out", "audit.json", "--report-out", report_path])
            self.assertEqual(stdout["flag_details"], [
                {"claim": 4, "citation": 0, "issue": "quote_not_found_in_source", "evidence_id": "E2"},
                {"claim": 5, "citation": 0, "issue": "quote_not_found_in_source", "evidence_id": "risk_4"},
            ])
            self.assertEqual(stdout["warning_details"], [
                {"claim": 5, "issue": "comparison_baseline_missing", "evidence_id": "risk_4"},
            ])
            self.assertNotIn("evidence_id", data["flags"][0])

    def test_rejects_mixed_compact_and_expanded_payloads(self):
        with self.assertRaisesRegex(ValueError, "must not be mixed"):
            _expand_compact_landscape_payload({
                "compact_landscape": {"candidates": [{}]},
                "sources": [{"id": "s1"}],
            }, "citations_input.json")

    def test_rejects_one_source_id_bound_to_multiple_urls(self):
        with tempfile.TemporaryDirectory() as tmp:
            ledger_path = os.path.join(tmp, "evidence_ledger.jsonl")
            input_path = os.path.join(tmp, "citations_input.json")
            rows = [
                {
                    "id": "claim_os",
                    "candidate": "Example app",
                    "field": "os",
                    "source_id": "official",
                    "canonical_url": "https://example.com/download",
                    "quote": "The app supports Windows and macOS.",
                    "claim": "The app supports Windows and macOS.",
                },
                {
                    "id": "claim_pricing",
                    "candidate": "Example app",
                    "field": "pricing_cost",
                    "source_id": "official",
                    "canonical_url": "https://example.net/pricing",
                    "quote": "The app is free for personal use.",
                    "claim": "The app is free for personal use.",
                },
            ]
            with open(ledger_path, "w", encoding="utf-8") as fh:
                for row in rows:
                    fh.write(json.dumps(row) + "\n")
            with open(input_path, "w", encoding="utf-8") as fh:
                json.dump({
                    "compact_landscape": {
                        "candidates": [{
                            "candidate": "Example app",
                            "best_for": "Personal use",
                            "ideal_user": "Desktop user",
                        }],
                    },
                }, fh)

            with self.assertRaisesRegex(ValueError, "multiple canonical URLs"):
                citations.main(["--op", "verify", "--input", input_path])


class CompactLedgerDiagnostics(unittest.TestCase):
    def run_ledger(self, rows):
        with tempfile.TemporaryDirectory() as tmp:
            claim = "The desktop app supports Windows and macOS."
            url = "https://example.test/desktop"
            input_path = _write_single_compact_case(tmp, source_url=url, claim=claim)
            ledger_path = os.path.join(tmp, "evidence_ledger.jsonl")
            with open(ledger_path, encoding="utf-8") as fh:
                valid = json.loads(fh.readline())
            with open(ledger_path, "w", encoding="utf-8") as fh:
                for row in rows(valid):
                    fh.write((row if isinstance(row, str) else json.dumps(row)) + "\n")
            snapshot_path = os.path.join(tmp, "snapshots.jsonl")
            _write_trusted_snapshot(snapshot_path, url, claim)
            with mock.patch.dict(os.environ, {"ORKAS_DEEP_RESEARCH_EVIDENCE_FILE": snapshot_path}):
                return citations.main(["--input", input_path])

    def test_mixed_ledger_explains_omissions_without_losing_valid_evidence(self):
        result = self.run_ledger(lambda row: [
            "", row, "{broken", [],
            {**row, "candidate": ""},
            {**row, "field": "unexpected-sensitive-field"},
            {**row, "quote": ""},
            {**row, "candidate": "Other app"},
            {**row, "field": None},
        ])
        data = result["data"]
        self.assertEqual(data["summary"]["verified"], 1)
        self.assertEqual(data["claims"][0]["id"], "claim_os")
        diagnostic = data["compact_landscape_expansion"]["ledger_diagnostics"]
        self.assertEqual(diagnostic["nonempty_lines"], 8)
        self.assertEqual(diagnostic["reason_counts"], {
            "invalid_json": 1, "non_object": 1, "missing_candidate": 1,
            "unrecognized_fields": 1, "incomplete_evidence": 1,
            "candidate_outside_selection": 1, "missing_fields": 1,
        })
        self.assertEqual(diagnostic["samples"], [
            {"line": 3, "reason": "invalid_json"},
            {"line": 4, "reason": "non_object"},
            {"line": 5, "reason": "missing_candidate"},
            {"line": 6, "reason": "unrecognized_fields"},
            {"line": 7, "reason": "incomplete_evidence", "missing_fields": ["quote"]},
            {"line": 8, "reason": "candidate_outside_selection"},
            {"line": 9, "reason": "missing_fields"},
        ])
        self.assertEqual(diagnostic["omitted_samples"], 0)
        self.assertNotIn("unexpected-sensitive-field", json.dumps(diagnostic))
        stdout = _cli_stdout(result, ["--out", "audit.json", "--report-out", "report.md"])
        self.assertEqual(stdout["compact_landscape_expansion"]["ledger_diagnostics"], diagnostic)

    def test_known_fields_and_casefold_candidate_are_kept_amid_unknown_tags(self):
        result = self.run_ledger(lambda row: [{
            **row, "candidate": "EXAMPLE APP", "field": "ignored-fallback",
            "fields": ["os", "unknown-tag", "os"],
        }])
        data = result["data"]
        self.assertEqual(data["summary"]["verified"], 1)
        self.assertEqual(data["compact_landscape_expansion"]["selected_evidence_rows"], 1)
        self.assertEqual(data["compact_landscape_expansion"]["ledger_diagnostics"]["reason_counts"], {
            "unrecognized_fields": 1,
        })

    def test_all_unusable_input_remains_an_honest_partial_result(self):
        result = self.run_ledger(lambda row: ["{broken", None, {**row, "claim": ""}])
        data = result["data"]
        self.assertTrue(data["abstain"])
        self.assertEqual(data["compact_landscape_expansion"]["selected_evidence_rows"], 0)
        self.assertEqual(data["compact_landscape_expansion"]["ledger_diagnostics"]["reason_counts"], {
            "invalid_json": 1, "non_object": 1, "incomplete_evidence": 1,
        })

    def test_diagnostic_samples_are_bounded_while_counts_cover_large_ledgers(self):
        result = self.run_ledger(lambda row: ["{broken"] * 5000 + [row])
        diagnostic = result["data"]["compact_landscape_expansion"]["ledger_diagnostics"]
        self.assertEqual(diagnostic["reason_counts"], {"invalid_json": 5000})
        self.assertEqual(diagnostic["nonempty_lines"], 5001)
        self.assertEqual(len(diagnostic["samples"]), 12)
        self.assertEqual(diagnostic["omitted_samples"], 4988)
        self.assertEqual(result["data"]["summary"]["verified"], 1)
        self.assertLess(len(json.dumps(diagnostic)), 1000)


class ReferencesContinued(unittest.TestCase):
    def test_numbering_is_first_cited_order(self):
        out = _verify([_claim("a",
                              _cite(source="s2", quote="add round-trip latency"),
                              _cite(source="s1", quote="keep user data on the device"))])
        refs = {r["ref"]: r["url"] for r in out["references"]}
        self.assertEqual(refs[1], "https://example.org/blog/")   # s2 cited first
        self.assertEqual(refs[2], "https://example.com/paper")

    def test_reference_preserves_bibliographic_metadata(self):
        source = {
            **SOURCES[0],
            "authors": ["Ada Lovelace"],
            "publisher": "Example University",
            "pmid": "12345678",
            "source_type": "journal",
        }
        out = verify({"sources": [source], "claims": [
            _claim(
                "User data remains on the device.",
                _cite(source="s1", quote="keep user data on the device"),
            ),
        ]})
        reference = out["references"][0]
        self.assertEqual(reference["authors"], ["Ada Lovelace"])
        self.assertEqual(reference["publisher"], "Example University")
        self.assertEqual(reference["doi"], "10.1234/abcd.5678")
        self.assertEqual(reference["pmid"], "12345678")
        self.assertEqual(reference["source_type"], "journal")

    def test_failed_quote_does_not_renumber_later_analysis_references(self):
        source = {"id": "s", "url": "https://example.test/guide",
                  "text": "Runs on Windows computers. Requires sixteen gigabytes of memory."}
        out = verify({"sources": [source], "claims": [
            _claim("Runs on Windows computers.", _cite(source="s", quote="Runs on Windows computers.")),
            _claim("Runs on any computer.", _cite(source="s", quote="Runs on any computer.")),
            _claim("Requires sixteen gigabytes of memory.",
                   _cite(source="s", quote="Requires sixteen gigabytes of memory.")),
        ]})
        self.assertEqual([row["evidence_id"] for row in out["evidence_rows"]], ["E1", "E3"])
        self.assertEqual(out["evidence_rows"][1]["claim"], "Requires sixteen gigabytes of memory.")
        self.assertNotIn("[E2]", out["evidence_markdown"])
        self.assertIn("[E3] Requires sixteen gigabytes", out["evidence_markdown"])
        self.assertEqual(out["flags"][0]["claim"], 1)

    def test_verified_aligned_citation_emits_delivery_ready_evidence_markdown(self):
        source = {
            **SOURCES[0],
            "accessed_at": "2026-07-28",
            "limitations": "Official project description; no independent usability test.",
        }
        out = verify({"sources": [source], "claims": [
            _claim(
                "User data remains on the device.",
                _cite(source="s1", quote="keep user data on the device"),
            ),
        ]})
        self.assertEqual(len(out["evidence_rows"]), 1)
        row = out["evidence_rows"][0]
        self.assertEqual(row["evidence_id"], "E1")
        self.assertEqual(row["quote"], "keep user data on the device")
        self.assertEqual(row["source_date"], "2024-05-01")
        self.assertEqual(row["accessed_at"], "2026-07-28")
        self.assertIn('"keep user data on the device"', out["evidence_markdown"])
        self.assertIn("[On Local Agents](https://example.com/paper)", out["evidence_markdown"])
        self.assertIn("source/release date: 2024-05-01", out["evidence_markdown"])
        self.assertIn("access date: 2026-07-28", out["evidence_markdown"])
        self.assertIn("— quote matched —", out["evidence_markdown"])

    def test_evidence_markdown_groups_repeated_source_metadata_without_losing_quotes(self):
        source = {
            **SOURCES[0],
            "accessed_at": "2026-07-28",
            "limitations": "Official project description only.",
        }
        out = verify({"sources": [source], "claims": [
            _claim(
                "User data remains on the device.",
                _cite(source="s1", quote="keep user data on the device"),
            ),
            _claim(
                "The study reports a 42% latency reduction.",
                _cite(source="s1", quote="The study reports a 42% latency reduction."),
            ),
        ]})
        markdown = out["evidence_markdown"]
        self.assertEqual(markdown.count("[On Local Agents](https://example.com/paper)"), 1)
        self.assertEqual(markdown.count("access date: 2026-07-28"), 1)
        self.assertIn("[E1]", markdown)
        self.assertIn("[E2]", markdown)
        self.assertIn('"keep user data on the device"', markdown)
        self.assertIn('"The study reports a 42% latency reduction."', markdown)

    def test_source_adapter_fields_cannot_replace_agent_claim_bindings(self):
        source = {
            "id": "repo",
            "url": "https://github.com/example/project",
            "title": "example/project",
            "date": "2026-07-28",
            "accessed_at": "2026-07-28",
            "text": "\n".join([
                "Decision evidence candidates (atomic exact excerpts):",
                '- field=os; exact_quote="Supports Windows, macOS, and Linux."',
                '- field=privacy; exact_quote="All data remains on your device."',
                '- field=project_activity; exact_quote="Pushed at: 2026-07-28T10:00:00Z"',
            ]),
        }
        out = verify({
            "sources": [source],
            "claims": [],
            "comparison": [{
                "candidate": "Example",
                "best_for": "Private desktop use",
                "os": "Windows, macOS, Linux",
                "setup_ease": "Not verified",
                "model_capabilities": "Not verified",
                "local_offline": "Not verified",
                "privacy_data_handling": "Data remains on device",
                "pricing_cost": "Not verified",
                "key_limitations": "Not verified",
                "ideal_user": "Everyday user",
                "evidence_sources": ["repo"],
            }],
        })
        self.assertEqual(out["evidence_rows"], [])
        self.assertEqual(out["comparison_rows"][0]["os"], "Not verified: OS")
        self.assertEqual(out["comparison_rows"][0]["privacy_data_handling"], "Not verified: Privacy/data handling")

    def test_github_readme_keywords_do_not_create_verified_facts(self):
        source = {
            "id": "repo",
            "url": "https://github.com/example/project",
            "title": "example/project",
            "date": "2026-07-28",
            "accessed_at": "2026-07-28",
            "text": "\n".join([
                "Source type: structured GitHub repository snapshot",
                "Repository metadata (authoritative GitHub API values at access time):",
                "- Description: A local-first desktop assistant.",
                "- License SPDX ID: Apache-2.0",
                "- Pushed at: 2026-07-28T10:00:00Z",
                "",
                "Official repository README:",
                "# Example",
                "A desktop assistant for chatting with local documents.",
                "Cross-platform support for Windows, macOS, and Linux.",
                "Install the signed desktop package with no environment setup.",
                "Run local models through Ollama while keeping data on your device.",
                "All user data remains private on your device.",
                "Minimum requirement: 8 GB RAM; a GPU is optional.",
                "Licensed under Apache-2.0.",
            ]),
        }
        out = verify({"sources": [source], "claims": []})

        self.assertEqual(out["evidence_rows"], [])
        self.assertEqual(out["references"], [])

    def test_verifier_emits_complete_comparison_table_from_same_payload(self):
        source = {
            **SOURCES[0],
            "accessed_at": "2026-07-28",
        }
        out = verify({
            "sources": [source],
            "claims": [
                {
                    "id": "c_privacy",
                    **_claim(
                        "User data remains on the device.",
                        _cite(source="s1", quote="keep user data on the device"),
                    ),
                },
            ],
            "comparison": [{
                "candidate": "Local | Agent",
                "best_for": "Private chat",
                "os": "Not verified",
                "setup_ease": "Not verified",
                "model_capabilities": "Not verified",
                "local_offline": "Not verified",
                "privacy_data_handling": "User data remains on the device",
                "pricing_cost": "Not verified",
                "key_limitations": "Not verified",
                "ideal_user": "Everyday desktop user",
                "evidence_sources": ["s1"],
                "field_claims": {"privacy_data_handling": ["c_privacy"]},
            }],
        })
        table = out["comparison_markdown"]
        self.assertTrue(table.startswith(
            "| Candidate | Best for | OS | Setup/ease | Model capabilities | Local/offline | "
            "Privacy/data handling | Pricing/cost | Key limitations | Ideal user | Evidence |"
        ))
        self.assertIn("Local \\| Agent", table)
        self.assertIn("| E1 |", table)
        self.assertEqual(out["comparison_warnings"], [])

    def test_full_field_coverage_never_makes_a_recommendation(self):
        payload = _comparison_fixture()
        # Complete even the remaining privacy field, while proposing an
        # intentionally unjustified universal recommendation.
        row = payload["comparison"][0]
        row["privacy_data_handling"] = row["local_offline"]
        row["field_claims"]["privacy_data_handling"] = row["field_claims"]["local_offline"]
        row["best_for"] = "Best for everyone"
        out = verify(payload)
        coverage = out["comparison_coverage"][0]
        self.assertEqual(len(coverage["fields_with_citations"]), 7)
        self.assertEqual(coverage["missing_citation_fields"], [])
        self.assertEqual(set(coverage), {"candidate", "fields_with_citations", "missing_citation_fields"})
        self.assertNotIn("recommendation_markdown", out)
        self.assertNotIn("comparison_recommendation_ready", out["summary"])

    def test_coverage_distinguishes_privacy_and_offline_fields(self):
        out = verify(_comparison_fixture(privacy_field="privacy_data_handling"))
        coverage = out["comparison_coverage"][0]
        self.assertIn("privacy_data_handling", coverage["fields_with_citations"])
        self.assertIn("local_offline", coverage["missing_citation_fields"])

    def test_coverage_reports_missing_limitations_without_judging_choice(self):
        payload = _comparison_fixture()
        payload["comparison"][0]["key_limitations"] = "Not verified"
        out = verify(payload)
        self.assertIn("key_limitations", out["comparison_coverage"][0]["missing_citation_fields"])
        self.assertNotIn("recommendation_ready", out["comparison_coverage"][0])

    def test_explicit_unknowns_remain_gaps_without_citation_warnings(self):
        payload = _comparison_fixture()
        for field in ("pricing_cost", "key_limitations"):
            payload["comparison"][0][field] = "Not verified"
        out = verify(payload)
        self.assertEqual(out["comparison_warnings"], [])
        self.assertEqual(out["comparison_coverage"][0]["missing_citation_fields"],
                         ["privacy_data_handling", "pricing_cost", "key_limitations"])

    def test_comparison_markdown_places_claim_ids_on_each_verified_factual_cell(self):
        out = verify(_comparison_fixture())

        row = out["comparison_rows"][0]
        for field in (
            "os", "setup_ease", "model_capabilities", "local_offline",
            "pricing_cost", "key_limitations",
        ):
            self.assertRegex(row[field], r" \[E\d+\]$")
        self.assertIn(
            "The desktop app supports Windows and macOS. [E1]",
            out["comparison_markdown"],
        )

    def test_comparison_coverage_uses_the_downgraded_normalized_cell(self):
        payload = _comparison_fixture()
        payload["comparison"][0]["field_claims"].pop("os")

        out = verify(payload)

        self.assertEqual(out["comparison_rows"][0]["os"], "Not verified: OS")
        self.assertEqual(
            out["comparison_coverage"][0]["missing_citation_fields"],
            ["os", "privacy_data_handling"],
        )
        self.assertIn(
            "comparison_field_evidence_missing",
            {warning["issue"] for warning in out["comparison_warnings"]},
        )

    def test_comparison_downgrades_unmapped_factual_cell(self):
        source = {**SOURCES[0], "accessed_at": "2026-07-28"}
        out = verify({
            "sources": [source],
            "claims": [{
                "id": "c_privacy",
                **_claim(
                    "User data remains on the device.",
                    _cite(source="s1", quote="keep user data on the device"),
                ),
            }],
            "comparison": [{
                "candidate": "Unmapped app",
                "best_for": "Private chat",
                "os": "Not verified",
                "setup_ease": "Not verified",
                "model_capabilities": "Not verified",
                "local_offline": "Not verified",
                "privacy_data_handling": "User data remains on the device",
                "pricing_cost": "Not verified",
                "key_limitations": "Not verified",
                "ideal_user": "Everyday desktop user",
                "evidence_sources": ["s1"],
            }],
        })
        row = out["comparison_rows"][0]
        self.assertEqual(row["privacy_data_handling"], "Not verified: Privacy/data handling")
        self.assertEqual(row["evidence"], "Not verified: no verified Evidence ID")
        self.assertIn(
            "comparison_field_evidence_missing",
            {warning["issue"] for warning in out["comparison_warnings"]},
        )

    def test_comparison_rejects_claim_from_another_candidate_source(self):
        out = verify({
            "sources": SOURCES,
            "claims": [{
                "id": "c_cloud",
                **_claim(
                    "Cloud agents stream everything to a server.",
                    _cite(source="s2", quote="Cloud agents stream everything to a server"),
                ),
            }],
            "comparison": [{
                "candidate": "Local app",
                "best_for": "Private chat",
                "os": "Not verified",
                "setup_ease": "Not verified",
                "model_capabilities": "Not verified",
                "local_offline": "Cloud agents stream everything to a server",
                "privacy_data_handling": "Not verified",
                "pricing_cost": "Not verified",
                "key_limitations": "Not verified",
                "ideal_user": "Everyday desktop user",
                "evidence_sources": ["s1"],
                "field_claims": {"local_offline": ["c_cloud"]},
            }],
        })
        row = out["comparison_rows"][0]
        self.assertEqual(row["local_offline"], "Not verified: Local/offline")
        self.assertEqual(row["evidence"], "Not verified: no verified Evidence ID")

    def test_comparison_rejects_claim_without_matched_quote(self):
        out = verify({
            "sources": SOURCES,
            "claims": [{
                "id": "c_unproven",
                **_claim(
                    "The application supports Windows and macOS.",
                    _cite(source="s1", quote="This quote was never fetched."),
                ),
            }],
            "comparison": [{
                "candidate": "Unsupported app",
                "best_for": "Desktop use",
                "os": "Windows and macOS",
                "setup_ease": "Not verified",
                "model_capabilities": "Not verified",
                "local_offline": "Not verified",
                "privacy_data_handling": "Not verified",
                "pricing_cost": "Not verified",
                "key_limitations": "Not verified",
                "ideal_user": "Everyday desktop user",
                "evidence_sources": ["s1"],
                "field_claims": {"os": ["c_unproven"]},
            }],
        })
        row = out["comparison_rows"][0]
        self.assertNotIn("supported", out["claims"][0])
        self.assertEqual(row["os"], "Not verified: OS")
        self.assertEqual(row["evidence"], "Not verified: no verified Evidence ID")

    def test_comparison_binding_does_not_claim_semantic_validation(self):
        out = verify({
            "sources": SOURCES,
            "claims": [{
                "id": "c_privacy",
                **_claim(
                    "User data remains on the device.",
                    _cite(source="s1", quote="keep user data on the device"),
                ),
            }],
            "comparison": [{
                "candidate": "Misbound app",
                "best_for": "Desktop use",
                "os": "Windows and macOS",
                "setup_ease": "Not verified",
                "model_capabilities": "Not verified",
                "local_offline": "Not verified",
                "privacy_data_handling": "Not verified",
                "pricing_cost": "Not verified",
                "key_limitations": "Not verified",
                "ideal_user": "Everyday desktop user",
                "evidence_sources": ["s1"],
                "field_claims": {"os": ["c_privacy"]},
            }],
        })
        row = out["comparison_rows"][0]
        self.assertEqual(out["claims"][0]["citations"][0]["verdict"], "verified")
        self.assertEqual(row["os"], "Windows and macOS [E1]")
        self.assertEqual(row["evidence"], "E1")
        self.assertNotIn("supported", out["claims"][0])

    def test_comparison_marks_missing_fields_and_unverified_evidence(self):
        out = verify({
            "sources": SOURCES,
            "claims": [],
            "comparison": [{
                "candidate": "Sparse candidate",
                "evidence": "E99",
            }],
        })
        row = out["comparison_rows"][0]
        self.assertEqual(row["os"], "Not verified: OS")
        self.assertEqual(row["pricing_cost"], "Not verified: Pricing/cost")
        self.assertEqual(row["evidence"], "Not verified: no verified Evidence ID")
        issues = {warning["issue"] for warning in out["comparison_warnings"]}
        self.assertIn("comparison_field_missing", issues)
        self.assertIn("comparison_evidence_missing", issues)

    def test_unproven_or_flagged_citations_are_not_rendered_as_evidence(self):
        out = _verify([
            _claim("weak", _cite(source="s2")),
            _claim("bad", _cite(source="s1", quote="totally invented sentence here")),
        ])
        self.assertEqual(out["evidence_rows"], [])
        self.assertEqual(out["evidence_markdown"], "")

    def test_sibling_evidence_ledger_restores_delivery_metadata(self):
        with tempfile.TemporaryDirectory() as directory:
            input_path = os.path.join(directory, "citations_input.json")
            ledger_path = os.path.join(directory, "evidence_ledger.jsonl")
            with open(input_path, "w", encoding="utf-8") as fh:
                json.dump({}, fh)
            with open(ledger_path, "w", encoding="utf-8") as fh:
                fh.write(json.dumps({
                    "source_id": "s1",
                    "canonical_url": "https://example.com/paper",
                    "published_at": "2024-05-01",
                    "accessed_at": "2026-07-28",
                    "limitations": "Official source only.",
                }) + "\n")
            payload = {"sources": [{**SOURCES[0], "date": None}], "claims": []}
            diag = _enrich_sources_from_evidence_ledger(payload, input_path)
            source = payload["sources"][0]
            self.assertEqual(diag["matched_sources"], 1)
            self.assertEqual(diag["ledger"], "evidence_ledger.jsonl")
            self.assertEqual(source["date"], "2024-05-01")
            self.assertEqual(source["accessed_at"], "2026-07-28")
            self.assertEqual(source["limitations"], "Official source only.")

    def test_flagged_citations_get_no_reference(self):
        out = _verify([_claim("x", _cite(source="s99", quote="ghost source quote here"))])
        self.assertEqual(out["references"], [])
        self.assertNotIn("ref", out["claims"][0]["citations"][0])


class AbstainAndSummary(unittest.TestCase):
    def test_abstain_when_no_sources(self):
        out = verify({"sources": [], "claims": [_claim("x", _cite(source="s1", quote="anything"))]})
        self.assertTrue(out["abstain"])
        self.assertEqual(out["abstain_reason"], "no_sources")
        self.assertEqual(out["references"], [])
        self.assertEqual(out["evidence_rows"], [])
        self.assertEqual(out["evidence_markdown"], "")
        self.assertEqual(out["comparison_rows"], [])
        self.assertEqual(out["comparison_markdown"], "")

    def test_summary_counts(self):
        out = _verify([
            _claim("User data stays on the device.",
                   _cite(source="s1", quote="keep user data on the device")),          # quote matched
            _claim("weak", _cite(source="s2")),                                         # weak
            _claim("bad", _cite(source="s1", quote="totally invented sentence here")),  # flagged
        ])
        s = out["summary"]
        self.assertEqual(s["claims"], 3)
        self.assertNotIn("supported", s)
        self.assertNotIn("unsupported", s)
        self.assertEqual(s["verified"], 1)
        self.assertEqual(s["weak"], 1)
        self.assertEqual(s["flagged"], 1)
        self.assertNotIn("aligned", s)
        self.assertNotIn("support_unproven", s)

    def test_references_op_matches_verify(self):
        claims = [_claim("a", _cite(source="s1", quote="keep user data on the device"))]
        ref_out = references({"sources": SOURCES, "claims": claims})
        full = verify({"sources": SOURCES, "claims": claims})
        self.assertEqual(ref_out["references"], full["references"])
        self.assertFalse(ref_out["abstain"])

    def test_cli_stdout_is_ascii_safe_and_round_trips_unicode(self):
        script = os.path.join(os.path.dirname(__file__), "..", "scripts", "citations.py")
        payload = {
            "sources": [{
                "id": "s1",
                "url": "https://example.com/source",
                "title": "桌面应用",
                "text": "The verified source uses an em dash — and remains exact.",
            }],
            "claims": [{
                "text": "The verified source uses an em dash — and remains exact.",
                "citations": [{
                    "source": "s1",
                    "quote": "The verified source uses an em dash — and remains exact.",
                }],
            }],
        }
        with tempfile.TemporaryDirectory() as root:
            input_path = os.path.join(root, "citations_input.json")
            with open(input_path, "w", encoding="utf-8") as fh:
                json.dump(payload, fh, ensure_ascii=False)
            completed = subprocess.run(
                [sys.executable, script, "--op", "verify", "--input", input_path],
                check=True,
                capture_output=True,
            )
        self.assertTrue(completed.stdout.isascii())
        decoded = json.loads(completed.stdout.decode("ascii"))
        self.assertEqual(decoded["data"]["references"][0]["title"], "桌面应用")
        self.assertIn("—", decoded["data"]["evidence_markdown"])

    def test_cli_with_out_persists_full_result_but_prints_only_compact_summary(self):
        script = os.path.join(os.path.dirname(__file__), "..", "scripts", "citations.py")
        payload = {
            "sources": [{
                "id": "s1",
                "url": "https://example.com/source",
                "title": "Official source",
                "text": "The desktop application keeps private documents on the local device.",
            }],
            "claims": [{
                "id": "c_privacy",
                "text": "The desktop application keeps private documents on the local device.",
                "citations": [{
                    "source": "s1",
                    "quote": "The desktop application keeps private documents on the local device.",
                }],
            }],
            "comparison": [{
                "candidate": "Example",
                "best_for": "Private desktop use",
                "os": "Not verified",
                "setup_ease": "Not verified",
                "model_capabilities": "Not verified",
                "local_offline": "Not verified",
                "privacy_data_handling": "The application keeps private documents on the local device",
                "pricing_cost": "Not verified",
                "key_limitations": "Not verified",
                "ideal_user": "Desktop user",
                "evidence_sources": ["s1"],
                "field_claims": {"privacy_data_handling": ["c_privacy"]},
            }],
        }
        with tempfile.TemporaryDirectory() as root:
            input_path = os.path.join(root, "citations_input.json")
            output_path = os.path.join(root, "citations_output.json")
            with open(input_path, "w", encoding="utf-8") as fh:
                json.dump(payload, fh)
            completed = subprocess.run(
                [sys.executable, script, "--op", "verify", "--input", input_path,
                 "--out", output_path],
                check=True,
                capture_output=True,
            )
            stdout = json.loads(completed.stdout.decode("ascii"))
            with open(output_path, encoding="utf-8") as fh:
                persisted = json.load(fh)

        self.assertEqual(stdout["output"], output_path)
        self.assertEqual(stdout["summary"]["verified"], 1)
        self.assertEqual(stdout["flags"], 0)
        self.assertEqual(stdout["comparison_warnings"], 0)
        self.assertEqual(stdout["comparison_warning_details"], [])
        self.assertEqual(stdout["comparison_coverage_details"][0]["fields_with_citations"],
                         ["privacy_data_handling"])
        self.assertEqual(stdout["comparison_coverage_details"], persisted["data"]["comparison_coverage"])
        self.assertNotIn("data", stdout)
        self.assertIn("| Candidate |", stdout["comparison_markdown"])
        self.assertNotIn("recommendation_markdown", stdout)
        self.assertIn("## Evidence used", stdout["evidence_markdown"])
        self.assertEqual(persisted["data"]["claims"][0]["citations"][0]["verdict"], "verified")
        self.assertIn("## Evidence used", persisted["data"]["evidence_markdown"])
        self.assertIn("The desktop application keeps private documents", persisted["data"]["evidence_markdown"])

    def test_cli_with_out_compacts_diagnostics_but_persists_full_details(self):
        script = os.path.join(os.path.dirname(__file__), "..", "scripts", "citations.py")
        payload = {
            "sources": [{
                "id": "s1",
                "url": "https://example.com/source",
                "text": "The source discusses desktop installation only.",
            }],
            "claims": [{
                "text": "The application guarantees private offline use.",
                "citations": [{"source": "s1", "quote": "missing exact quote"}],
            }],
            "comparison": [{
                "candidate": "Example",
                "os": "Windows",
                "evidence_sources": ["s1"],
            }],
        }
        with tempfile.TemporaryDirectory() as root:
            input_path = os.path.join(root, "citations_input.json")
            output_path = os.path.join(root, "citations_output.json")
            with open(input_path, "w", encoding="utf-8") as fh:
                json.dump(payload, fh)
            completed = subprocess.run(
                [sys.executable, script, "--op", "verify", "--input", input_path,
                 "--out", output_path],
                check=True,
                capture_output=True,
            )
            stdout = json.loads(completed.stdout.decode("ascii"))
            with open(output_path, encoding="utf-8") as fh:
                persisted = json.load(fh)

        self.assertEqual(stdout["flags"], 1)
        self.assertEqual(stdout["flag_details"], [
            {"claim": 0, "citation": 0, "issue": "quote_not_found_in_source"},
        ])
        self.assertNotIn("detail", stdout["flag_details"][0])
        self.assertGreater(stdout["comparison_warnings"], 0)
        self.assertNotIn("detail", stdout["comparison_warning_details"][0])
        self.assertIn("detail", persisted["data"]["flags"][0])
        self.assertTrue(any(
            "detail" in item for item in persisted["data"]["comparison_warnings"]
        ))


class ComparisonBaseline(unittest.TestCase):
    """Comparative claims must name their comparator (2026-10-02 Astra review:
    a 25x ratio against a model two generations old read as a generational jump)."""

    SOURCE = [{"id": "s1", "url": "https://example.com/eval", "title": "Evaluation",
               "text": "Model A reaches 22.48% average success; Model B reaches 0.88%."}]
    QUOTE = "Model A reaches 22.48% average success; Model B reaches 0.88%."

    def _warnings(self, text, **extra):
        claim = {"id": "c1", "text": text, "citations": [{"source": "s1", "quote": self.QUOTE}], **extra}
        out = verify({"sources": self.SOURCE, "claims": [claim]})
        return out, [w for w in out["warnings"] if w["issue"] == "comparison_baseline_missing"]

    def test_comparative_shapes_without_baseline_warn(self):
        for text in (
            "Astra/GPT-5.5的平均SR比约25.5倍。",
            "Model A is 25x more successful than Model B.",
            "Model A completes tasks 1.9× faster.",
            "Model A scores 25 times higher than Model B.",
            "Model A leads by 3.14 percentage points.",
            "Model A 22.48% vs Model B 0.88%.",
            "Model A outperforms the previous release.",
            "ScreenSpot-Pro rose from 76.9% to 92.7%.",
            "相比 GPT-5.6 Sol，速度更快。",
            "成功率从 76.9% 升到 92.7%。",
        ):
            with self.subTest(text=text):
                _, warnings = self._warnings(text)
                self.assertEqual(len(warnings), 1)
                self.assertEqual(warnings[0]["claim"], 0)

    def test_declared_baseline_clears_the_warning_and_is_rendered(self):
        out, warnings = self._warnings(
            "Model A is 25x more successful than Model B.",
            baseline="Model B, two releases before Model A; the direct predecessor was not tested",
        )
        self.assertEqual(warnings, [])
        self.assertEqual(out["claims"][0]["baseline"].split(",")[0], "Model B")
        self.assertIn("(baseline: Model B, two releases before Model A;", out["evidence_markdown"])

    def test_counts_frequencies_and_dimensions_are_not_comparisons(self):
        for text in (
            "Training used more than 100k GPUs.",
            "The robot was queried 3 times a day.",
            "The board uses a 2x2 grid of 1920x1080 cameras.",
            "Model A reaches 22.48% average success.",
            "RoboDojo中Astra平均成功率22.48%。",
        ):
            with self.subTest(text=text):
                out, warnings = self._warnings(text)
                self.assertEqual(warnings, [])
                self.assertNotIn("baseline:", out["evidence_markdown"])


class CoverageLeads(unittest.TestCase):
    """Works a fetched source names but the run never fetched (2026-10-02: a
    paper's introduction named a companion report that was never read)."""

    PAPER = (
        "Recent reports suggest direct control is improving ( Liu et al., 2019 ; Berman et al., 2026 ) . "
        "Reports released with Model X ( OpenAI, 2026 ) showed strong results, but used small "
        "custom task suites ( Robocurve, 2026 ; Jia et\u00a0al., 2026 ) . "
        "Foundational planners ( Liu et al., 2019 ) and (Liu et al., 2019) and (Liu et al., 2019) recur. "
        "Released in (September 2026) with (Updated 2026) notes. "
        "Jia et al. (2026) showed robust results; see https://data.example.org/other for data. "
        "References. "
        "Berman et al. (2026) Shmuel Berman and Daniel Freeman. Robot Play. Lab Research, 2026. "
        "URL https://research.example.com/robot-play . "
        "Jia et al. (2026) Mengzhao Jia, Yang Lin, and Meng Jiang. Agent as Policy for Robotic "
        "Manipulation. arXiv preprint arXiv:2609.12541 , 2026. URL https://arxiv.org/abs/2609.12541 . "
        "Liu et al. (2019) Ann Liu and Bo Wu. Old Planner. 2019. "
    )
    SOURCES = [
        {"id": "S1", "url": "https://arxiv.org/html/2609.24170v1", "title": "An Unexpected Robot Policy",
         "text": PAPER},
        {"id": "S2", "url": "https://openai.robocurve.org/model-x/", "title": "Model X on robot arms",
         "text": "Robocurve report text."},
        {"id": "S3", "url": "https://openai.com/index/model-x", "title": "Model X release",
         "text": "Release text."},
    ]

    def _leads(self, sources=None, fetched_urls=None):
        out = verify({"sources": sources or self.SOURCES, "claims": []}, fetched_urls=fetched_urls)
        return out, {lead["lead"]: lead for lead in out["coverage_leads"]}

    def test_names_an_unfetched_companion_report_with_its_identifier(self):
        out, leads = self._leads()
        self.assertIn("Jia et al., 2026", leads)
        jia = leads["Jia et al., 2026"]
        self.assertIn("arXiv:2609.12541", jia["identifiers"])
        self.assertIn("Reports released with Model X", jia["context"])
        self.assertEqual(jia["sources"], ["S1"])
        # Fetched sources cover their own citations by URL or name.
        self.assertNotIn("Robocurve, 2026", leads)
        self.assertNotIn("OpenAI, 2026", leads)
        self.assertEqual(out["summary"]["coverage_leads"], len(out["coverage_leads"]))

    def test_dates_and_status_words_are_not_citations(self):
        _, leads = self._leads()
        self.assertFalse([name for name in leads if name.startswith(("September", "Updated"))])

    def test_contemporaneous_work_ranks_before_often_cited_older_work(self):
        out, _ = self._leads()
        names = [lead["lead"] for lead in out["coverage_leads"]]
        self.assertLess(names.index("Jia et al., 2026"), names.index("Liu et al., 2019"))
        self.assertGreater(
            {lead["lead"]: lead["mentions"] for lead in out["coverage_leads"]}["Liu et al., 2019"],
            {lead["lead"]: lead["mentions"] for lead in out["coverage_leads"]}["Jia et al., 2026"],
        )

    def test_a_fetched_identifier_covers_the_lead(self):
        sources = self.SOURCES + [{"id": "S4", "url": "https://arxiv.org/abs/2609.12541",
                                   "title": "Agent as Policy", "text": "Abstract."}]
        _, leads = self._leads(sources)
        self.assertNotIn("Jia et al., 2026", leads)
        _, leads = self._leads(fetched_urls=["https://arxiv.org/pdf/2609.12541v2"])
        self.assertNotIn("Jia et al., 2026", leads)

    def test_prose_does_not_attach_a_nearby_unrelated_url(self):
        # "Jia et al. (2026) showed ...; see https://data.example.org/other" is prose,
        # so fetching that URL must not mark the companion report as followed.
        _, leads = self._leads(fetched_urls=["https://data.example.org/other"])
        self.assertIn("Jia et al., 2026", leads)
        self.assertNotIn("https://data.example.org/other", leads["Jia et al., 2026"]["identifiers"])

    def test_standalone_identifiers_are_leads_except_a_source_s_own_doi(self):
        sources = [{"id": "s1", "url": "https://example.com/paper", "title": "Paper",
                    "doi": "10.1234/abcd.5678",
                    "text": "This paper (doi:10.1234/abcd.5678) builds on 10.5555/xyz.999 and arXiv:2501.01234."}]
        _, leads = self._leads(sources)
        self.assertIn("doi:10.5555/xyz.999", leads)
        self.assertIn("arXiv:2501.01234", leads)
        self.assertNotIn("doi:10.1234/abcd.5678", leads)

    def test_leads_are_bounded_and_counted(self):
        citations_text = " ".join("(Author{} et al., 2026)".format(chr(65 + i)) for i in range(14))
        out, _ = self._leads([{"id": "S1", "url": "https://example.com/survey", "title": "Survey",
                               "text": citations_text}])
        self.assertEqual(len(out["coverage_leads"]), 10)
        self.assertEqual(out["summary"]["coverage_leads"], 14)

    def test_cli_reports_leads_and_counts_the_sibling_fetch_ledger(self):
        script = os.path.join(os.path.dirname(__file__), "..", "scripts", "citations.py")
        with tempfile.TemporaryDirectory() as root:
            input_path = os.path.join(root, "citations_input.json")
            output_path = os.path.join(root, "citations_output.json")
            with open(input_path, "w", encoding="utf-8") as fh:
                json.dump({"sources": self.SOURCES, "claims": []}, fh)

            def run():
                completed = subprocess.run(
                    [sys.executable, script, "--op", "verify", "--input", input_path, "--out", output_path],
                    check=True, capture_output=True, env={**os.environ, "ORKAS_DEEP_RESEARCH_EVIDENCE_FILE": ""},
                )
                return json.loads(completed.stdout.decode("ascii"))

            before = run()
            with open(os.path.join(root, "fetch_ledger.jsonl"), "w", encoding="utf-8") as fh:
                fh.write(json.dumps({"kind": "fetch", "url": "https://arxiv.org/abs/2609.12541",
                                     "status": "ok"}) + "\n")
            after = run()

        jia = [lead for lead in before["coverage_leads"] if lead["lead"] == "Jia et al., 2026"]
        self.assertEqual(len(jia), 1)
        self.assertLessEqual(len(jia[0]["context"]), 220)
        self.assertFalse([lead for lead in after["coverage_leads"] if lead["lead"] == "Jia et al., 2026"])


class UrlNormalization(unittest.TestCase):
    def test_normalize_equivalences(self):
        a = _normalize_url("https://Example.com/Path/")
        b = _normalize_url("https://example.com/Path#frag")
        self.assertEqual(a, b)
        # path case is preserved (paths can be case-sensitive)
        self.assertNotEqual(_normalize_url("https://example.com/Path"),
                            _normalize_url("https://example.com/path"))


if __name__ == "__main__":
    unittest.main()
