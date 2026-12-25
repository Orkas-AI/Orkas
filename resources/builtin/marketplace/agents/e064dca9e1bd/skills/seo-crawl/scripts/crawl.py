"""seo-crawl — fetch a URL (SSRF-guarded) and extract on-page SEO/GEO fields.

stdlib only. Output is JSON on stdout: {"ok": true, "data": {...}} on success,
{"ok": false, "error": "..."} on stderr + non-zero exit on failure.

Field set mirrors open-seo's `page-analyzer.ts` (~30 on-page fields), extended
with the structured-data / hreflang / lang / viewport signals the technical and
GEO audits consume downstream. Parsing is pure-function (`extract_fields`) so it
is unit-testable against HTML fixtures without network access.

Connections are pinned to a pre-validated public IP (see url_safety.py), and
every redirect hop is re-validated before it is followed — closing the
DNS-rebinding window.
"""

from __future__ import annotations

import argparse
from html import unescape
import http.client
import json
import os
from pathlib import Path
import re
import socket
import ssl
import sys
import threading
import time
import zlib
from concurrent.futures import ThreadPoolExecutor
from html.parser import HTMLParser
from urllib.parse import unquote, urljoin, urlsplit, urlunsplit
from urllib.request import getproxies

from url_safety import (
    URLSafetyError, assert_proxy_target_safe, parse_and_check_scheme,
    resolve_and_pin, validate_url_strict,
)

DEFAULT_UA = "OrkasSEOBot/1.0 (+https://orkas.ai; SEO/GEO diagnostics)"
DEFAULT_TIMEOUT = 20.0
MAX_REDIRECTS = 5
MAX_BODY_BYTES = 5 * 1024 * 1024  # 5 MB cap; SEO pages are small, guard runaways.
MAX_LINKS_PER_PAGE = 500
MAX_LABELS_PER_LINK = 3
MAX_LINK_LABEL_CHARS = 160
MAX_SAVED_CRAWL_BYTES = 16 * 1024 * 1024
MAX_LINK_MATCHES = 16
MAX_LINK_MATCH_BYTES = 4096
SAVED_ROOT_CRAWL = Path(".orkas-seo-audit/crawl.json")

_WORD_RE = re.compile(r"\b[\w'-]+\b", re.UNICODE)
# CJK scripts write words without spaces: kana U+3040-30FF, han ext-A
# U+3400-4DBF, han unified U+4E00-9FFF, hangul U+AC00-D7A3, han compatibility
# U+F900-FAFF. Counted per character; ~2 chars approximate one word.
_CJK_CHAR_RE = re.compile(
    "[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7a3\uf900-\ufaff]")
# <meta charset="..."> / <meta http-equiv=... content="...; charset=...">, as a
# bytes regex so the charset can be sniffed BEFORE the body is decoded.
_META_CHARSET_B_RE = re.compile(
    rb"<meta\b[^>]*charset\s*=\s*[\"']?\s*([A-Za-z0-9_\-]+)", re.IGNORECASE)
_RAW_ANCHOR_HREF_RE = re.compile(
    r"<a\b[^>]*\bhref\s*=\s*(?:\"([^\"]*)\"|'([^']*)'|([^\s\"'=<>`]+))",
    re.IGNORECASE,
)
_SKIP_TEXT_TAGS = {"script", "style", "noscript", "template", "head", "svg"}
_HEADING_TAGS = {"h1", "h2", "h3", "h4", "h5", "h6"}
# Foreign content whose <title> labels a graphic, not the document.
_FOREIGN_TAGS = {"svg", "math"}
# Block-level tags that end one paragraph of body text and start the next.
# Used to recover the FIRST content block (see first_content_block); a block
# tag closes the current block so a heading between two paragraphs can't merge
# them, and each list item / cell counts as its own block.
_BLOCK_TAGS = {
    "p", "div", "section", "article", "main", "aside", "header", "footer",
    "li", "ul", "ol", "dl", "dd", "dt", "tr", "td", "th", "table",
    "blockquote", "pre", "figure", "figcaption", "br", "hr", "nav",
} | _HEADING_TAGS
# Page-chrome containers whose text is NOT body prose: nav menus, the masthead,
# the footer, sidebars. Their text still flows into visible_text/word_count, but
# it is kept out of the content-block stream so first_content_block returns the
# first real paragraph, not a nav menu — otherwise a page with a top nav would
# always look like it "buries the answer".
_NONBODY_TAGS = {"nav", "header", "footer", "aside"}
# Latin (". ! ?") and CJK ("。！？") sentence terminators.
_SENTENCE_END_RE = re.compile("[.!?。！？]")
# Elements with no content or end tag; an attribute on one cannot wrap text.
_VOID_TAGS = {"area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta",
              "param", "source", "track", "wbr"}
# A block whose every text fragment has at most this many words (CJK: two
# characters per word) and no sentence terminator is a row of labels: a menu,
# tab bar, breadcrumb or button, not the page's opening prose. Calibrated on
# the development snapshots: store and tab labels (商城, AI 产品), a breadcrumb
# (联想知识库 › 全部文章) and titles such as "Linear for Agents" have at most
# three; every prose opening there has a longer fragment or a terminator.
_LABEL_MAX_WORDS = 3
# Text that is only a time, date, price or number keeps at most this many
# letters beside its digits ("1930—2026", "2026. 11.5", "$0", "12:30 pm").
_NUMERIC_MAX_LETTERS = 3

LINK_CHECK_MAX_URLS = 12      # the representative links seo-crawl lists
LINK_CHECK_TIMEOUT = 10.0     # seconds per request
LINK_CHECK_BUDGET = 40.0      # seconds for the whole check
LINK_CHECK_WORKERS = 4
LINK_CHECK_MAX_REQUESTS = 24  # redirect hops and GET confirmations included
# RFC 9209: an intermediary that refused to forward the request by policy.
_PROXY_DENIED_RE = re.compile(r"(?:^|;)\s*error\s*=\s*http_request_denied\s*(?:;|,|$)", re.IGNORECASE)


# ─────────────────────────────────────────────────────────────────────────
# Fetch layer — IP-pinned connections + manual redirect validation
# ─────────────────────────────────────────────────────────────────────────

class _PinnedHTTPConnection(http.client.HTTPConnection):
    def __init__(self, host, pinned_ip, **kw):
        super().__init__(host, **kw)
        self._pinned_ip = pinned_ip

    def connect(self):  # connect to the validated IP; Host header stays = self.host
        self.sock = socket.create_connection((self._pinned_ip, self.port), self.timeout)


class _PinnedHTTPSConnection(http.client.HTTPSConnection):
    def __init__(self, host, pinned_ip, **kw):
        super().__init__(host, **kw)
        self._pinned_ip = pinned_ip

    def connect(self):  # dial the pinned IP, but keep SNI + cert check on self.host
        sock = socket.create_connection((self._pinned_ip, self.port), self.timeout)
        self.sock = self._context.wrap_socket(sock, server_hostname=self.host)


def _bounded_inflate(raw: bytes, wbits: int) -> bytes:
    """Stream-decompress `raw`, capping OUTPUT at MAX_BODY_BYTES + 1 bytes so a
    tiny compressed payload cannot inflate without bound (decompression bomb).
    The caller treats output past MAX_BODY_BYTES as a truncated body."""
    d = zlib.decompressobj(wbits)
    out = bytearray()
    data = raw
    while data and len(out) <= MAX_BODY_BYTES:
        # max_length must stay >= 1: zlib treats max_length=0 as "no limit".
        out.extend(d.decompress(data, MAX_BODY_BYTES + 1 - len(out)))
        data = d.unconsumed_tail
    return bytes(out)


def _decode_body(raw: bytes, encoding: str) -> bytes:
    enc = (encoding or "").lower().strip()
    if enc == "gzip":
        wbits_options = (16 + zlib.MAX_WBITS,)
    elif enc == "deflate":
        wbits_options = (zlib.MAX_WBITS, -zlib.MAX_WBITS)  # zlib-wrapped, then raw
    else:
        return raw
    for wbits in wbits_options:
        try:
            return _bounded_inflate(raw, wbits)
        except zlib.error:
            continue
    return raw  # corrupt stream -> best-effort raw passthrough, as before


def _finalize_body(raw: bytes, content_encoding: str) -> tuple[bytes, bool]:
    """Apply the MAX_BODY_BYTES cap to both the raw and the decompressed body.
    Returns (body, truncated); an over-cap decompressed body is truncated the
    same way an oversized raw body is."""
    truncated = len(raw) > MAX_BODY_BYTES
    if truncated:
        raw = raw[:MAX_BODY_BYTES]
    body = _decode_body(raw, content_encoding)
    if len(body) > MAX_BODY_BYTES:
        truncated = True
        body = body[:MAX_BODY_BYTES]
    return body, truncated


def _sniff_meta_charset(body: bytes) -> str | None:
    """Charset declared by a <meta> tag in the first 2 KiB of the (still
    undecoded) body. Used only when the Content-Type header names none; an
    unknown codec name is handled by the decode fallback."""
    m = _META_CHARSET_B_RE.search(body[:2048])
    return m.group(1).decode("ascii") if m else None


def _decode_text(body: bytes, content_type: str) -> str:
    """Header charset wins; otherwise the meta-declared charset; else utf-8.
    Unknown/broken codecs fall back to utf-8 with replacement."""
    charset = _charset_from_content_type(content_type) or _sniff_meta_charset(body) or "utf-8"
    try:
        return body.decode(charset, errors="replace")
    except (LookupError, UnicodeDecodeError):
        return body.decode("utf-8", errors="replace")


def _charset_from_content_type(ct: str) -> str | None:
    m = re.search(r"charset=([\w\-]+)", ct or "", re.IGNORECASE)
    return m.group(1) if m else None


def _no_proxy_match(host: str, no_proxy: str) -> bool:
    host = host.lower()
    for entry in re.split(r"[,;]", no_proxy or ""):
        e = entry.strip().lower().lstrip("*").lstrip(".")
        if e and (host == e or host.endswith("." + e)):
            return True
    return False


def _proxy_for(scheme: str, host: str):
    """System HTTP(S) proxy for (scheme, host), honoring NO_PROXY. Returns
    (proxy_host, proxy_port) or None. Lets the crawler work where DNS is
    fake-ip'd (Clash/Surge) — the proxy resolves the real target."""
    system_proxies = getproxies()
    no_proxy = (
        os.environ.get("NO_PROXY")
        or os.environ.get("no_proxy")
        or system_proxies.get("no")
        or ""
    )
    if _no_proxy_match(host, no_proxy):
        return None
    raw = (os.environ.get(scheme.upper() + "_PROXY") or os.environ.get(scheme + "_proxy")
           or os.environ.get("ALL_PROXY") or os.environ.get("all_proxy")
           or system_proxies.get(scheme) or system_proxies.get("all"))
    if not raw:
        return None
    pr = urlsplit(raw if "://" in raw else "http://" + raw)
    if not pr.hostname:
        return None
    return (pr.hostname, pr.port or 80)


def _fetch_once(url: str, timeout: float, ua: str, method: str = "GET", read_body: bool = True) -> dict:
    """One HTTP request to a validated target. No redirect following.

    Direct path pins the connection to a validated public IP. When a system
    proxy is configured, route through it (CONNECT tunnel for https) and let
    the proxy resolve the target — local DNS is skipped on this path.
    `read_body=False` (status checks) closes the response unread."""
    normalized, scheme, host, port, literal_ip = parse_and_check_scheme(url)
    parts = urlsplit(normalized)
    selector = parts.path or "/"
    if parts.query:
        selector += "?" + parts.query

    proxy = _proxy_for(scheme, host)
    req_target = selector
    if proxy:
        # The proxy resolves the target, so we can't IP-pin; best-effort reject
        # a hostname that locally resolves to a real internal address (SSRF).
        if literal_ip is None:
            assert_proxy_target_safe(host, port)
        phost, pport = proxy
        if scheme == "https":
            ctx = ssl.create_default_context()
            conn = http.client.HTTPSConnection(phost, pport, timeout=timeout, context=ctx)
            conn.set_tunnel(host, port)
        else:
            conn = http.client.HTTPConnection(phost, pport, timeout=timeout)
            req_target = urlunsplit((scheme, parts.netloc, selector, "", ""))  # absolute-form for proxy
        pinned_ip = "proxy:{}:{}".format(phost, pport)
    else:
        pinned_ip = literal_ip if literal_ip is not None else resolve_and_pin(host, port)
        if scheme == "https":
            ctx = ssl.create_default_context()
            conn = _PinnedHTTPSConnection(host, pinned_ip, port=port, timeout=timeout, context=ctx)
        else:
            conn = _PinnedHTTPConnection(host, pinned_ip, port=port, timeout=timeout)

    try:
        conn.request(method, req_target, headers={
            "Host": host,
            "User-Agent": ua,
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            "Accept-Encoding": "gzip, deflate, identity",
            "Connection": "close",
        })
        resp = conn.getresponse()
        raw = resp.read(MAX_BODY_BYTES + 1) if read_body else b""
        headers = {k.lower(): v for k, v in resp.getheaders()}
        status = resp.status
        location = resp.getheader("Location")
    finally:
        conn.close()

    body, truncated = _finalize_body(raw, headers.get("content-encoding", ""))
    text = _decode_text(body, headers.get("content-type", ""))

    return {
        "final_url": normalized,
        "status": status,
        "headers": headers,
        "location": location,
        "html": text,
        "truncated": truncated,
        "content_type": headers.get("content-type", ""),
        "pinned_ip": pinned_ip,
    }


def fetch(url: str, timeout: float = DEFAULT_TIMEOUT, ua: str = DEFAULT_UA,
          max_redirects: int = MAX_REDIRECTS) -> dict:
    """Fetch with manual, re-validated redirect following. Returns the final
    response plus the redirect chain and total elapsed time."""
    chain: list[dict] = []
    current = url
    started = time.monotonic()
    for _ in range(max_redirects + 1):
        hop = _fetch_once(current, timeout, ua)
        if 300 <= hop["status"] < 400 and hop["location"]:
            nxt = urljoin(hop["final_url"], hop["location"])
            chain.append({"url": hop["final_url"], "status": hop["status"], "location": nxt})
            current = nxt
            continue
        hop["response_time_ms"] = int((time.monotonic() - started) * 1000)
        hop["redirect_chain"] = chain
        return hop
    raise URLSafetyError(f"too many redirects (>{max_redirects})")


# ─────────────────────────────────────────────────────────────────────────
# Parse layer — pure, unit-testable
# ─────────────────────────────────────────────────────────────────────────

class _PageParser(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.html_lang = None
        self.title_parts: list[str] = []
        self.metas: list[dict] = []
        self.links: list[dict] = []
        self.headings: list[dict] = []   # {level, text}
        self.images: list[dict] = []      # {src, alt}
        self.anchors: list[tuple[str, str]] = []
        self._anchor_href: str | None = None
        self._anchor_text: list[str] = []
        self.jsonld_raw: list[str] = []
        self._text_parts: list[str] = []
        self._blocks: list[str] = []       # completed body-prose blocks, in order
        self._block_chrome: list[bool] = []  # per block: page chrome, not prose
        self._block_buf: list[str] = []     # text of the block currently open
        self._block_runs: list[str] = []    # its text fragments, one per text node
        # Open overlay container as [tag, nesting depth of that tag]: a dialog,
        # an element hidden until a script shows it, or text the author keeps
        # out of search snippets. Consent banners are built this way.
        self._overlay: list | None = None
        # A bypass ("skip to content") link is the page's first focusable
        # element, ahead of the masthead and headings. A block holding only an
        # in-page anchor before any heading or page chrome is that link, not
        # the page's opening prose; an in-page CTA after them still counts.
        self._a_inpage: list[bool] = []     # open <a> elements: href is "#..."
        self._block_has_prose = False
        self._block_has_inpage = False
        self._chrome_seen = False
        self._nonbody_depth = 0             # inside nav/header/footer/aside
        self._skip_depth = 0
        # The page title is the document's first HTML <title>; a <title> in
        # inline SVG or MathML labels that graphic, and later ones are ignored.
        self._foreign_depth = 0
        self._title_done = False
        self._in_title = False
        self._heading_level = 0
        self._heading_buf: list[str] = []
        self._in_jsonld = False
        self._jsonld_buf: list[str] = []

    def handle_starttag(self, tag, attrs):
        a = {k.lower(): (v or "") for k, v in attrs}
        if tag == "html" and "lang" in a:
            self.html_lang = a["lang"].strip() or None
        elif tag == "title":
            self._in_title = self._foreign_depth == 0 and not self._title_done
        elif tag == "meta":
            self.metas.append(a)
        elif tag == "link":
            self.links.append(a)
        elif tag == "img":
            self.images.append({"src": a.get("src", ""), "alt": a.get("alt", None) if "alt" in a else None})
        elif tag == "a":
            # Starting a new anchor also closes an unclosed one.
            self.finish_anchor()
            self._anchor_href = a.get("href")
        elif tag in _HEADING_TAGS:
            self._heading_level = int(tag[1])
            self._heading_buf = []
        elif tag == "script":
            t = a.get("type", "").lower()
            if t == "application/ld+json":
                self._in_jsonld = True
                self._jsonld_buf = []
        if tag in _SKIP_TEXT_TAGS:
            self._skip_depth += 1
        if tag in _FOREIGN_TAGS:
            self._foreign_depth += 1
        # A block boundary closes the paragraph that was open; entering a
        # chrome container marks its text as non-body until the matching close.
        if tag in _BLOCK_TAGS:
            self._flush_block()
        if tag in _NONBODY_TAGS:
            self._nonbody_depth += 1
        if tag == "a":
            self._a_inpage.append(a.get("href", "").strip().startswith("#"))
        # After the flush above: text closed by this tag came before it.
        if tag in _NONBODY_TAGS or tag in _HEADING_TAGS:
            self._chrome_seen = True
        if tag not in _VOID_TAGS:
            if self._overlay is None:
                if _is_overlay(tag, a):
                    self._overlay = [tag, 1]
            elif tag == self._overlay[0]:
                self._overlay[1] += 1

    def _close_overlay(self, tag):
        if self._overlay is not None and tag == self._overlay[0]:
            self._overlay[1] -= 1
            if self._overlay[1] == 0:
                self._overlay = None

    def handle_startendtag(self, tag, attrs):
        # void/self-closing forms (e.g. <meta .../>, <img .../>, <link .../>)
        self.handle_starttag(tag, attrs)
        if tag not in _VOID_TAGS:
            self._close_overlay(tag)
        if tag in _SKIP_TEXT_TAGS:
            self._skip_depth -= 1
        if tag in _FOREIGN_TAGS:
            self._foreign_depth -= 1
        if tag in _NONBODY_TAGS and self._nonbody_depth > 0:
            self._nonbody_depth -= 1
        if tag in _HEADING_TAGS:
            self._heading_level = 0
        if tag == "a":
            self.finish_anchor()
            if self._a_inpage:
                self._a_inpage.pop()

    def handle_endtag(self, tag):
        if tag == "title":
            if self._in_title:
                self._title_done = True
            self._in_title = False
        elif tag == "script":
            if self._in_jsonld:
                self.jsonld_raw.append("".join(self._jsonld_buf))
                self._in_jsonld = False
        elif tag in _HEADING_TAGS and self._heading_level:
            self.headings.append({"level": self._heading_level, "text": "".join(self._heading_buf).strip()})
            self._heading_level = 0
        if tag in _BLOCK_TAGS:
            self._flush_block()
        if tag in _NONBODY_TAGS and self._nonbody_depth > 0:
            self._nonbody_depth -= 1
        if tag in _SKIP_TEXT_TAGS and self._skip_depth > 0:
            self._skip_depth -= 1
        if tag in _FOREIGN_TAGS and self._foreign_depth > 0:
            self._foreign_depth -= 1
        if tag == "a":
            self.finish_anchor()
            if self._a_inpage:
                self._a_inpage.pop()
        self._close_overlay(tag)

    def handle_data(self, data):
        if self._in_title:
            self.title_parts.append(data)
        if self._in_jsonld:
            self._jsonld_buf.append(data)
        if self._heading_level:
            self._heading_buf.append(data)
        if self._skip_depth == 0:
            self._text_parts.append(data)
            if self._anchor_href:
                self._anchor_text.append(data)
            # Body-prose block stream: exclude heading text (own field),
            # page-chrome containers and overlays so first_content_block is the
            # first real paragraph. visible_text/text_sample/word_count are
            # unaffected.
            if self._heading_level == 0 and self._nonbody_depth == 0 and self._overlay is None:
                self._block_buf.append(data)
                if data.strip():
                    self._block_runs.append(data)
                    if self._a_inpage and self._a_inpage[-1]:
                        self._block_has_inpage = True
                    else:
                        self._block_has_prose = True

    def finish_anchor(self) -> None:
        if self._anchor_href is not None:
            label = _norm("".join(self._anchor_text))[:MAX_LINK_LABEL_CHARS]
            self.anchors.append((self._anchor_href, label))
            self._anchor_href = None
            self._anchor_text.clear()

    def visible_text(self) -> str:
        return " ".join("".join(self._text_parts).split())

    def _flush_block(self) -> None:
        block = " ".join("".join(self._block_buf).split())
        bypass_link = self._block_has_inpage and not self._block_has_prose and not self._chrome_seen
        if block and not bypass_link:
            self._blocks.append(block)
            self._block_chrome.append(_is_page_chrome(block, self._block_runs))
        self._block_buf = []
        self._block_runs = []
        self._block_has_prose = False
        self._block_has_inpage = False

    def first_content_block(self) -> str:
        """First paragraph-level block of body prose (headings, nav/header/
        footer/aside, overlays and page-chrome blocks excluded), or "" when the
        body has none. The old first_paragraph was the first 320 chars of the
        whole page — never < 60 chars, so the answer-first signal (content.py /
        geo_score.py test len(first) < 60) could never fire. 2026-12-13: the
        first block was then a store label, a date or a consent notice on
        every recorded homepage, so chrome blocks are skipped."""
        self._flush_block()  # capture a trailing block with no closing tag
        for block, chrome in zip(self._blocks, self._block_chrome):
            if block and not chrome:
                return block
        return ""


def _is_overlay(tag: str, attrs: dict) -> bool:
    """A dialog, an element hidden until a script shows it, or text the author
    excluded from search snippets. Decided by markup alone, never by words."""
    return (tag == "dialog" or "hidden" in attrs or "data-nosnippet" in attrs
            or attrs.get("role", "").strip().lower() in ("dialog", "alertdialog")
            or attrs.get("aria-modal", "").strip().lower() == "true")


def _is_page_chrome(block: str, runs: list[str]) -> bool:
    """Whether a body block is page chrome rather than prose: text that is
    only a time, date, price or number, or a block made only of very short
    label fragments (each text node at most _LABEL_MAX_WORDS words) with no
    sentence terminator. Length and structure only; no word lists."""
    if any(ch.isdigit() for ch in block) and sum(ch.isalpha() for ch in block) <= _NUMERIC_MAX_LETTERS:
        return True
    if _SENTENCE_END_RE.search(block):
        return False
    return all(_count_words(run) <= _LABEL_MAX_WORDS for run in runs)


def _count_words(text: str) -> int:
    """Latin-style word count plus CJK characters at ~2 chars per word.

    The word-boundary regex sees an unbroken CJK run as ONE token, so a Chinese
    page would report word_count 1-10. Count CJK characters separately (2 chars
    approximate 1 word, rounded up) and the remaining text as before."""
    cjk = len(_CJK_CHAR_RE.findall(text))
    if not cjk:
        return len(_WORD_RE.findall(text))
    latin = len(_WORD_RE.findall(_CJK_CHAR_RE.sub(" ", text)))
    return latin + (cjk + 1) // 2


def _norm(s):
    return " ".join(s.split()).strip() if s else ""


def _meta_get(metas, *, name=None, prop=None, http_equiv=None):
    for m in metas:
        if name and m.get("name", "").lower() == name.lower():
            return m.get("content", "").strip()
        if prop and m.get("property", "").lower() == prop.lower():
            return m.get("content", "").strip()
        if http_equiv and m.get("http-equiv", "").lower() == http_equiv.lower():
            return m.get("content", "").strip()
    return None


def _raw_anchor_hrefs(html: str) -> list[str]:
    """Best-effort href fallback for badly nested HTML that traps tags in text."""
    return [unescape(next(v for v in m.groups() if v is not None)) for m in _RAW_ANCHOR_HREF_RE.finditer(html or "")]


def extract_fields(html: str, page_url: str, *, status: int | None = 200,
                   response_time_ms: int | None = 0, redirect_chain=None,
                   headers=None, fetched_at: str = "", measured: bool = True) -> dict:
    """Pure extraction of on-page fields from an HTML string.

    `measured=False` means no request was made, so every field that describes a
    response — status, scheme reachability, redirects, timing, indexability —
    comes back as None rather than a plausible default. A consumer must then
    decide what it cannot assess instead of reading a default as a clean result.
    """
    headers = headers or {}
    redirect_chain = redirect_chain if redirect_chain is not None else ([] if measured else None)
    p = _PageParser()
    try:
        p.feed(html or "")
    except Exception:
        pass  # best-effort on malformed markup
    p.finish_anchor()

    origin = "{0.scheme}://{0.netloc}".format(urlsplit(page_url))

    # One malformed URL in untrusted markup must not discard the entire page.
    # Keep rejected attributes as evidence instead of silently losing them.
    invalid_url_attributes = []

    def resolve_attribute(value, element, attribute):
        try:
            resolved = urljoin(page_url, value)
            parsed = urlsplit(resolved)
            if parsed.scheme in ("http", "https"):
                if not parsed.hostname:
                    raise ValueError("missing hostname")
                parsed.port  # validate nonnumeric and out-of-range ports
            return resolved
        except ValueError:
            invalid_url_attributes.append({
                "element": element, "attribute": attribute, "value": value,
            })
            return None

    # canonical / hreflang / icons from <link>
    canonical = None
    hreflangs = []
    for ln in p.links:
        rel = ln.get("rel", "").lower()
        if "canonical" in rel and ln.get("href"):
            candidate = resolve_attribute(ln["href"].strip(), "link", "href")
            if candidate is not None:
                canonical = candidate
        if "alternate" in rel and ln.get("hreflang"):
            candidate = resolve_attribute(ln.get("href", "").strip(), "link", "href")
            if candidate is not None:
                hreflangs.append({"hreflang": ln["hreflang"].strip(), "href": candidate})

    # links split by origin
    internal, external = [], []
    labels_by_url: dict[str, list[str]] = {}
    anchors = p.anchors or [(href, "") for href in _raw_anchor_hrefs(html or "")]
    for href, label in anchors:
        href = href.strip()
        if not href or href.startswith(("#", "mailto:", "tel:", "javascript:", "data:")):
            continue
        absu = resolve_attribute(href, "a", "href")
        if absu is None:
            continue
        sp = urlsplit(absu)
        if sp.scheme not in ("http", "https"):
            continue
        target_origin = "{0.scheme}://{0.netloc}".format(sp)
        if target_origin == origin:
            internal.append(absu)
            if label:
                labels = labels_by_url.setdefault(absu, [])
                if len(labels) < MAX_LABELS_PER_LINK and label not in labels:
                    labels.append(label)
        else:
            external.append(absu)
    internal_links = sorted(set(internal))[:MAX_LINKS_PER_PAGE]

    # images / alt coverage
    images = [{"src": (resolve_attribute(im["src"].strip(), "img", "src") or "") if im["src"] else "", "alt": im["alt"]}
              for im in p.images]
    # Only an image without an alt attribute lacks alt; alt="" is how HTML
    # marks a decorative image (WCAG technique H67), so it is counted apart.
    missing_alt = sum(1 for im in p.images if im["alt"] is None)
    empty_alt = sum(1 for im in p.images if im["alt"] is not None and not str(im["alt"]).strip())

    # structured data
    jsonld_objs, jsonld_types = [], []
    for raw in p.jsonld_raw:
        try:
            obj = json.loads(raw)
        except (ValueError, json.JSONDecodeError):
            continue
        jsonld_objs.append(obj)
        for node in obj if isinstance(obj, list) else [obj]:
            if isinstance(node, dict):
                t = node.get("@type")
                if isinstance(t, list):
                    jsonld_types.extend(str(x) for x in t)
                elif t:
                    jsonld_types.append(str(t))

    meta_charset = next((m.get("charset", "").strip() for m in p.metas if m.get("charset")), None)
    charset = _charset_from_content_type(headers.get("content-type", "")) or meta_charset
    meta_robots = _meta_get(p.metas, name="robots")
    title = _norm("".join(p.title_parts))
    h1s = [h["text"] for h in p.headings if h["level"] == 1]
    heading_order = [h["level"] for h in p.headings]
    text = p.visible_text()
    word_count = _count_words(text)
    opening = p.first_content_block()

    noindex = bool(meta_robots and "noindex" in meta_robots.lower())
    # Indexability needs both halves. The directive is in the HTML, but the 200
    # is a response fact, so without a request this is unknown rather than false:
    # reporting false here would accuse a page of being blocked on no evidence.
    is_indexable = None if status is None else ((status == 200) and not noindex)

    return {
        "url": page_url,
        "final_url": page_url,
        "status_code": status,
        "redirect_chain": redirect_chain,
        "response_time_ms": response_time_ms,
        "fetched_at": fetched_at,
        # Whether the page is really served over TLS is a property of the
        # connection. With no request, the scheme of the URL the caller typed
        # says nothing about it.
        "https": (urlsplit(page_url).scheme == "https") if measured else None,
        "content_type": headers.get("content-type", ""),
        "lang": p.html_lang,
        "title": title,
        "title_length": len(title),
        "meta_description": _meta_get(p.metas, name="description"),
        "meta_robots": meta_robots,
        "canonical": canonical,
        "invalid_url_attributes": invalid_url_attributes,
        "og_title": _meta_get(p.metas, prop="og:title"),
        "og_description": _meta_get(p.metas, prop="og:description"),
        "og_image": _meta_get(p.metas, prop="og:image"),
        "twitter_card": _meta_get(p.metas, name="twitter:card"),
        "viewport": _meta_get(p.metas, name="viewport"),
        "charset": charset,
        "h1s": h1s,
        "h1_count": len(h1s),
        "h2_count": sum(1 for h in p.headings if h["level"] == 2),
        "heading_order": heading_order,
        "word_count": word_count,
        "images_total": len(images),
        "images_missing_alt": missing_alt,
        "images_empty_alt": empty_alt,
        "images": images[:200],
        "internal_link_count": len(internal),
        "external_link_count": len(external),
        "internal_links": internal_links,
        "internal_link_labels": {url: labels_by_url[url] for url in internal_links if url in labels_by_url},
        "external_links": sorted(set(external))[:MAX_LINKS_PER_PAGE],
        "has_structured_data": len(jsonld_objs) > 0,
        "structured_data_types": jsonld_types,
        "structured_data": jsonld_objs[:50],
        "hreflang_tags": hreflangs,
        "is_indexable": is_indexable,
        "noindex": noindex,
        "first_paragraph": _first_sentence(opening),
        # False: the body has no prose block outside page chrome, so whether
        # the page opens with an answer cannot be determined from it.
        "opening_found": bool(opening),
        "text_length": len(text),
        "text_sample": text[:20000],
    }


def _first_sentence(text: str, limit: int = 320) -> str:
    t = text.strip()
    if not t:
        return ""
    m = _SENTENCE_END_RE.search(t)
    if m and m.end() <= limit:
        return t[:m.end()].strip()
    return t[:limit].strip()


_REPRESENTATIVE_PATH_HINTS = (
    ("pricing", "plans"),
    ("compare", "comparison", "versus", "vs"),
    ("use", "use-case", "use-cases", "solutions"),
    ("docs", "documentation", "help", "guide", "guides"),
    ("blog", "news", "resources"),
    ("security", "trust", "privacy"),
    ("marketplace", "integrations", "templates"),
)


def representative_internal_links(links: list[str], limit: int = 12) -> list[str]:
    """Return a compact, section-diverse link sample for bounded site audits.

    The full crawl JSON retains every capped internal link. This projection is
    deliberately small enough for the CLI summary so an agent need not read a
    large single-line crawl artifact merely to choose representative pages.
    """
    if limit <= 0:
        return []
    candidates = []
    for link in links or []:
        if isinstance(link, str) and link and link not in candidates:
            candidates.append(link)

    selected = []
    for hints in _REPRESENTATIVE_PATH_HINTS:
        for link in candidates:
            segments = [segment for segment in urlsplit(link).path.lower().split("/") if segment]
            if link not in selected and any(hint in segments for hint in hints):
                selected.append(link)
                break
        if len(selected) >= limit:
            return selected
    for link in candidates:
        if link not in selected:
            selected.append(link)
        if len(selected) >= limit:
            break
    return selected


def additional_internal_links(links: list[str], representatives: list[str], page_url: str) -> tuple[list[str], int]:
    """Bound the link inventory for strategy without changing audit sampling.

    These are discovered URLs, not fetched or classified landing pages.
    Fragment variants refer to the same page; queries retain their identity.
    The omission count refers only to the already capped crawl inventory.
    """
    seen = {url.split("#", 1)[0] for url in [page_url, *representatives]}
    selected = []
    omitted = 0
    encoded_bytes = 2  # JSON array brackets
    for link in links:
        url = link.split("#", 1)[0]
        if not url or url in seen:
            continue
        seen.add(url)
        cost = len(json.dumps(url, ensure_ascii=False).encode("utf-8")) + (2 if selected else 0)
        if len(selected) >= 64 or encoded_bytes + cost > 4096:
            omitted += 1
            continue
        selected.append(url)
        encoded_bytes += cost
    return selected, omitted


def _saved_root_page() -> dict:
    workspace = Path.cwd().resolve()
    try:
        path = (workspace / SAVED_ROOT_CRAWL).resolve()
        if not path.is_relative_to(workspace) or not path.is_file():
            raise ValueError("provide a saved root crawl in the current workspace")
        with path.open("rb") as handle:
            raw = handle.read(MAX_SAVED_CRAWL_BYTES + 1)
    except (OSError, RuntimeError):
        raise ValueError("could not read the saved root crawl in the current workspace") from None
    if len(raw) > MAX_SAVED_CRAWL_BYTES:
        raise ValueError("saved root crawl exceeds the lookup size limit")
    try:
        saved = json.loads(raw)
        page, = saved["data"]["pages"]
        origin = urlsplit(page["url"])
        links = page["internal_links"]
        if (saved["ok"] is not True or origin.scheme not in ("http", "https") or not origin.netloc
                or not isinstance(links, list) or len(links) > MAX_LINKS_PER_PAGE
                or not all(isinstance(link, str) for link in links)
                or not isinstance(page.get("internal_link_labels", {}), dict)):
            raise ValueError
    except (KeyError, TypeError, ValueError, AttributeError, RecursionError):
        raise ValueError("invalid saved root crawl") from None
    return page


def find_saved_links(terms: list[str]) -> dict:
    phrases = [_norm(term).casefold() for term in terms]
    if not 1 <= len(phrases) <= 8 or any(not phrase or len(phrase) > 120 for phrase in phrases):
        raise ValueError("provide 1 to 8 nonempty --term values of at most 120 characters")
    page = _saved_root_page()
    source = urlsplit(page["url"])
    labels_by_url = page.get("internal_link_labels", {})
    seen = {page["url"].split("#", 1)[0]}
    matches = []
    omitted = 0
    encoded_bytes = 2  # JSON array brackets
    for link in page["internal_links"]:
        url = link.split("#", 1)[0]
        if not url or url in seen:
            continue
        target = urlsplit(url)
        if (target.scheme, target.netloc) != (source.scheme, source.netloc):
            continue
        labels = labels_by_url.get(link, [])
        if not isinstance(labels, list):
            labels = []
        labels = [label[:MAX_LINK_LABEL_CHARS] for label in labels[:MAX_LABELS_PER_LINK] if isinstance(label, str)]
        matched_label = next((label for label in labels if any(phrase in label.casefold() for phrase in phrases)), None)
        path_and_query = urlunsplit(("", "", target.path, target.query, ""))
        location = unquote(path_and_query).casefold()
        if matched_label is None and not any(phrase in location for phrase in phrases):
            continue
        seen.add(url)
        match = {"url": url, "anchor_text": matched_label or next(iter(labels), None)}
        cost = len(json.dumps(match, ensure_ascii=False).encode("utf-8")) + (2 if matches else 0)
        if len(matches) >= MAX_LINK_MATCHES or encoded_bytes + cost > MAX_LINK_MATCH_BYTES:
            omitted += 1
            continue
        matches.append(match)
        encoded_bytes += cost
    return {"ok": True, "source_url": page["url"], "evidence": "discovered",
            "matches": matches, "matches_omitted": omitted}


# ─────────────────────────────────────────────────────────────────────────
# Link status — a bounded check of the representative internal links
# ─────────────────────────────────────────────────────────────────────────

def _declined_by_intermediary(headers: dict) -> bool:
    """Whether a proxy or gateway refused to forward the request by policy
    (RFC 9209 Proxy-Status error=http_request_denied). The target's own status
    was then never observed."""
    return any(_PROXY_DENIED_RE.search(member) for member in (headers.get("proxy-status") or "").split(","))


def check_links(urls: list[str], timeout: float = LINK_CHECK_TIMEOUT, ua: str = DEFAULT_UA,
                budget: float = LINK_CHECK_BUDGET, workers: int = LINK_CHECK_WORKERS,
                max_requests: int = LINK_CHECK_MAX_REQUESTS) -> dict:
    """HTTP status of up to LINK_CHECK_MAX_URLS links: HEAD, a GET (body
    unread) to confirm an error status or a refused HEAD, redirects followed
    and re-validated like the crawl itself. Each link ends `ok`, `broken`
    (4xx/5xx, unreachable, redirect loop) or `not_checked` (the URL safety
    rules refused it, a rate limit, a request an intermediary declined, or
    the time/request budget ran out). A request starts only while a full
    per-request timeout fits in the budget, so the check ends within it."""
    if len(urls) > LINK_CHECK_MAX_URLS:
        raise ValueError("at most {} links can be checked".format(LINK_CHECK_MAX_URLS))
    for url in urls:
        if urlsplit(url).scheme not in ("http", "https") or not urlsplit(url).netloc:
            raise ValueError("--check-link values must be absolute http(s) URLs")
    deadline = time.monotonic() + budget
    lock = threading.Lock()
    used = [0]

    def take_request() -> bool:
        with lock:
            if used[0] >= max_requests:
                return False
            used[0] += 1
            return True

    def outcome(url, result, status, detail, final_url=None):
        return {"url": url, "result": result, "status": status, "final_url": final_url or url, "detail": detail}

    def one(url: str) -> dict:
        current, method = url, "HEAD"
        for _ in range(MAX_REDIRECTS + 2):  # every redirect hop plus one GET confirmation
            if time.monotonic() + timeout > deadline:
                return outcome(url, "not_checked", None, "the check's time budget ran out", current)
            if not take_request():
                return outcome(url, "not_checked", None, "the check's request budget ran out", current)
            try:
                hop = _fetch_once(current, timeout, ua, method=method, read_body=False)
            except URLSafetyError:
                return outcome(url, "not_checked", None, "not requested: the address did not pass the crawler's safety checks", current)
            except (socket.timeout, TimeoutError):
                return outcome(url, "broken", None, "unreachable: no response within {:g} s".format(timeout), current)
            except ssl.SSLError:
                return outcome(url, "broken", None, "unreachable: TLS connection failed", current)
            except (OSError, http.client.HTTPException):
                return outcome(url, "broken", None, "unreachable: connection failed", current)
            status = hop["status"]
            if _declined_by_intermediary(hop["headers"]):
                return outcome(url, "not_checked", None, "an intermediary declined the request", current)
            if 300 <= status < 400 and hop["location"]:
                current = urljoin(hop["final_url"], hop["location"])
                continue
            if status == 429:
                return outcome(url, "not_checked", None, "rate limited (HTTP 429)", current)
            if status >= 400 and method == "HEAD":
                method = "GET"  # some servers refuse or mishandle HEAD; confirm with a GET
                continue
            return outcome(url, "broken" if status >= 400 else "ok", status, "HTTP {}".format(status), current)
        return outcome(url, "broken", None, "more than {} redirects".format(MAX_REDIRECTS), current)

    if not urls:
        return {"links": [], "requests": 0}
    with ThreadPoolExecutor(max_workers=max(1, min(workers, len(urls)))) as pool:
        links = list(pool.map(one, urls))
    return {"links": links, "requests": used[0]}


# ─────────────────────────────────────────────────────────────────────────
# Site-level context (robots.txt) + CLI entry
# ─────────────────────────────────────────────────────────────────────────

def fetch_robots(origin: str, timeout: float, ua: str) -> dict:
    try:
        hop = fetch(urljoin(origin + "/", "robots.txt"), timeout=timeout, ua=ua)
    except (URLSafetyError, OSError, ssl.SSLError) as e:
        return {"status": None, "error": str(e), "exists": False, "sitemaps": [], "text": ""}
    text = hop["html"] if hop["status"] == 200 else ""
    sitemaps = re.findall(r"(?im)^\s*sitemap:\s*(\S+)", text)
    return {"status": hop["status"], "exists": hop["status"] == 200,
            "sitemaps": sitemaps, "text": text[:20000]}


def crawl_file(path: str, base_url: str | None = None) -> dict:
    """Extract fields from a LOCAL HTML file (no fetch) — used by apply mode to
    re-test an edited source file without a running server.

    Nothing is requested here, so no response is described. This used to pass
    status=200, which travelled into the audit as a measured 200 and a measured
    https=true derived from the base URL's scheme, and the audit scored security
    and indexability 100 for a page that had never been contacted.
    """
    fetched_at = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    with open(path, encoding="utf-8", errors="replace") as fh:
        html = fh.read()
    base = base_url or "http://localhost/"
    page = extract_fields(
        html, base, status=None, response_time_ms=None,
        fetched_at=fetched_at, measured=False,
    )
    page["requested_url"] = "file://" + path
    page["source"] = "file"
    origin = "{0.scheme}://{0.netloc}".format(urlsplit(base))
    return {"site": {"origin": origin, "fetched_at": fetched_at, "source": "file"}, "pages": [page]}


def crawl_url(url: str, timeout: float, ua: str, with_robots: bool = True) -> dict:
    fetched_at = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    hop = fetch(url, timeout=timeout, ua=ua)
    page = extract_fields(
        hop["html"], hop["final_url"], status=hop["status"],
        response_time_ms=hop["response_time_ms"], redirect_chain=hop["redirect_chain"],
        headers=hop["headers"], fetched_at=fetched_at,
    )
    page["requested_url"] = url
    page["truncated"] = hop.get("truncated", False)
    origin = "{0.scheme}://{0.netloc}".format(urlsplit(hop["final_url"]))
    site = {"origin": origin, "fetched_at": fetched_at}
    if with_robots:
        site["robots"] = fetch_robots(origin, timeout, ua)
    return {"site": site, "pages": [page]}


def main(argv):
    ap = argparse.ArgumentParser(prog="seo-crawl")
    ap.add_argument("url", nargs="?", default=None, help="URL to fetch in live crawl mode")
    ap.add_argument("--timeout", type=float, default=DEFAULT_TIMEOUT)
    ap.add_argument("--user-agent", default=DEFAULT_UA)
    ap.add_argument("--no-robots", action="store_true")
    modes = ap.add_mutually_exclusive_group()
    modes.add_argument("--file", default=None, help="read HTML from a local file instead of fetching")
    modes.add_argument("--find-links", action="store_true", help="search discovered links in the saved root crawl")
    modes.add_argument("--check-link", action="append", default=None,
                       help="HTTP status of this link (repeatable, at most {}); used by seo-report diagnose".format(
                           LINK_CHECK_MAX_URLS))
    ap.add_argument("--term", action="append", default=[], help="literal URL or anchor text to match with --find-links")
    ap.add_argument("--base-url", default=None, help="base URL for link resolution with --file")
    ap.add_argument("--out", default=None, help="write full JSON here; stdout then carries a compact summary")
    args = ap.parse_args(argv)
    if args.check_link is not None:
        if args.url or args.out or args.base_url or args.term:
            raise ValueError("--check-link takes only the links to check")
        return {"ok": True, **check_links(args.check_link, ua=args.user_agent)}
    if args.find_links:
        if args.url or args.out or args.base_url:
            raise ValueError("--find-links reads only the saved root crawl and accepts no URL or output path")
        return find_saved_links(args.term)
    if args.term:
        raise ValueError("--term requires --find-links")
    if args.file:
        data = crawl_file(args.file, args.base_url)
    else:
        if not args.url:
            raise ValueError("provide a URL (or --file <path>)")
        data = crawl_url(args.url, timeout=args.timeout, ua=args.user_agent,
                         with_robots=not args.no_robots)
    result = {"ok": True, "data": data}
    if args.out:
        out_path = Path(args.out)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        with out_path.open("w", encoding="utf-8") as fh:
            json.dump(result, fh, ensure_ascii=False)
        pg = data["pages"][0]
        representatives = representative_internal_links(pg["internal_links"])
        additional, omitted = additional_internal_links(pg["internal_links"], representatives, pg["url"])
        return {"ok": True, "out": args.out, "summary": {
            "url": pg["url"], "status_code": pg["status_code"], "title": pg["title"],
            "word_count": pg["word_count"], "is_indexable": pg["is_indexable"],
            "structured_data_types": pg["structured_data_types"],
            "internal_link_count": pg["internal_link_count"],
            "representative_internal_links": representatives,
            "additional_internal_links": additional,
            "additional_internal_links_omitted": omitted}}
    return result


if __name__ == "__main__":
    try:
        result = main(sys.argv[1:])
    except (URLSafetyError, OSError, ssl.SSLError, ValueError) as e:
        print(json.dumps({"ok": False, "error": str(e)}), file=sys.stderr)
        sys.exit(1)
    print(json.dumps(result, ensure_ascii=False))
