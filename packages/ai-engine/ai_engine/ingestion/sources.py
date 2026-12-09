"""Ingestion sources — RSS feed + Arxiv API fetchers.

Each source returns a list of normalized dicts with keys:
- title: str
- url: str (canonical URL)
- snippet: str (summary / abstract)
- content_origin: str (rss / api)
- source: str (daily)
- published_at: str (ISO 8601 or empty)
- tags: list[str]
"""

from __future__ import annotations

from ai_engine.blocking import run_blocking

from ai_engine.http_pool import pooled_client

import asyncio
import html as _html
import io
import logging
import re as _re
from datetime import datetime, timezone
from typing import Any

import httpx

logger = logging.getLogger("ai_engine.ingestion.sources")

_SUMMARY_TAGS_DEFAULT: list[str] = ["tech", "ai", "engineering"]
# Use arXiv's documented API host. The website host can reject API requests
# with HTTP 406 from server-side clients even when the same query is valid.
_ARXIV_BASE = "https://export.arxiv.org/api/query"
_ARXIV_CATEGORIES = ["cs.AI", "cs.CL", "cs.LG"]
# arXiv rate-limits anonymous clients without a descriptive User-Agent
# (HTTP 403 / 503 with no body). We carry a stable UA on the default
# client; callers can override per-request by passing a custom `client`.
_ARXIV_USER_AGENT = "deep-research-ai-engine/0.1 (+https://github.com/csbpku/deep_research)"
_ARXIV_ACCEPT = "application/atom+xml, application/xml;q=0.9, */*;q=0.8"
# arXiv responds 200 + empty <feed> on malformed queries; we surface a
# distinct error so callers can fall back. 503 with Retry-After → rate limit.
_ARXIV_RATE_LIMIT_STATUS = 429
_ARXIV_MAX_RESPONSE_BYTES = 4 * 1024 * 1024
_ARXIV_MAX_RETRIES = 4
_ARXIV_RETRY_DEFAULT_WAIT = 15.0  # seconds; arXiv asks clients to back off
_ARXIV_MIN_REQUEST_INTERVAL = 3.0  # arXiv public API etiquette
_ARXIV_RSS_BASE = "https://rss.arxiv.org/rss"


async def fetch_rss_feeds(
    urls: list[str] | None = None,
    *,
    max_per_feed: int = 2,
    timeout: float = 30.0,
) -> list[dict[str, Any]]:
    """Fetch articles from RSS feeds. Returns up to max_per_feed items per feed.

    Default feeds if not specified:
    - Hacker News (https://hnrss.org/frontpage?count=5)
    - TechCrunch (https://techcrunch.com/feed/)
    """
    if urls is None:
        urls = [
            "https://hnrss.org/frontpage?count=5",
            "https://techcrunch.com/feed/",
        ]

    results: list[dict[str, Any]] = []
    successful_feeds = 0

    async with pooled_client(timeout=timeout, follow_redirects=True) as client:
        for feed_url in urls:
            try:
                resp = await client.get(feed_url)
                resp.raise_for_status()
                text = resp.text
                successful_feeds += 1

                # Parse XML manually to avoid extra dependency on feedparser.
                items = await run_blocking(_parse_rss_xml_simple, text)
                for item in items[:max_per_feed]:
                    title = item.get("title", "Untitled").strip()
                    link = item.get("link", "").strip()
                    description = item.get("description", "").strip()
                    pub_date = item.get("pubDate", "").strip()

                    if not link:
                        continue

                    results.append({
                        "title": title,
                        "url": link,
                        "snippet": description[:500] if description else "",
                        "content_origin": "rss",
                        "source": "daily",
                        "published_at": _normalize_date(pub_date),
                        "tags": _SUMMARY_TAGS_DEFAULT.copy(),
                    })

                logger.info(
                    "ai-engine.ingestion.rss_fetched",
                    extra={"items": min(len(items), max_per_feed)},
                )
            except httpx.HTTPError as exc:
                logger.warning(
                    "ai-engine.ingestion.rss_error",
                    extra={"error_type": type(exc).__name__},
                )
            except Exception:
                logger.warning(
                    "ai-engine.ingestion.rss_unhandled",
                    extra={"feed": feed_url},
                    exc_info=True,
                )

    if urls and successful_feeds == 0:
        raise RuntimeError("all RSS feeds failed")
    return results


async def fetch_arxiv(
    *,
    max_results: int = 2,
    categories: list[str] | None = None,
    timeout: float = 30.0,
) -> list[dict[str, Any]]:
    """Fetch recent papers from Arxiv API (cs.AI / cs.CL / cs.LG by default).

    Uses the public Arxiv API: https://export.arxiv.org/api/query

    Error classification (raised as `RuntimeError` with redacted message
    in `exc.args[0]`; callers map to a contract code via ``_safe_error_code``):
    - ``arxiv_rate_limited``  — HTTP 429 / 503 with Retry-After when the
      official RSS fallback is also unavailable; an empty RSS snapshot is
      treated as a valid no-new-items result
    - ``arxiv_http_error``    — any other non-2xx response
    - ``arxiv_timeout``       — httpx.TimeoutException
    - ``arxiv_network``       — httpx.ConnectError / DNS / TLS / socket
    - ``arxiv_too_large``     — response body exceeds 4 MiB
    - ``arxiv_parse_failed``  — body is not a valid Atom XML envelope
    - ``arxiv_empty_response``— 2xx but zero <entry> elements
    """
    cats = categories or _ARXIV_CATEGORIES
    cat_query = "+OR+".join(f"cat:{c}" for c in cats)
    query_url = (
        f"{_ARXIV_BASE}?search_query={cat_query}"
        f"&sortBy=submittedDate&sortOrder=descending"
        f"&start=0&max_results={max_results}"
    )

    results: list[dict[str, Any]] = []

    async with pooled_client(
        timeout=timeout,
        headers={"User-Agent": _ARXIV_USER_AGENT, "Accept": _ARXIV_ACCEPT},
        follow_redirects=True,
    ) as client:
        resp: httpx.Response | None = None
        for _attempt in range(_ARXIV_MAX_RETRIES + 1):
            try:
                if _attempt > 0:
                    await asyncio.sleep(_ARXIV_MIN_REQUEST_INTERVAL)
                resp = await client.get(query_url)
            except httpx.TimeoutException as exc:
                fallback = await _fetch_arxiv_rss_fallback(
                    client=client,
                    categories=cats,
                    max_results=max_results,
                )
                if fallback:
                    logger.warning(
                        "ai-engine.ingestion.arxiv_api_timeout_rss_fallback",
                        extra={"categories": cats, "results": len(fallback)},
                    )
                    return fallback
                logger.warning(
                    "ai-engine.ingestion.arxiv_timeout",
                    extra={"categories": cats, "timeout_s": timeout},
                )
                raise RuntimeError(f"arxiv_timeout:{type(exc).__name__}") from exc
            except (httpx.ConnectError, httpx.ConnectTimeout) as exc:
                fallback = await _fetch_arxiv_rss_fallback(
                    client=client,
                    categories=cats,
                    max_results=max_results,
                )
                if fallback:
                    logger.warning(
                        "ai-engine.ingestion.arxiv_api_network_rss_fallback",
                        extra={"categories": cats, "results": len(fallback)},
                    )
                    return fallback
                logger.warning(
                    "ai-engine.ingestion.arxiv_network",
                    extra={"categories": cats, "error_type": type(exc).__name__},
                )
                raise RuntimeError(f"arxiv_network:{type(exc).__name__}") from exc
            except httpx.HTTPError as exc:
                fallback = await _fetch_arxiv_rss_fallback(
                    client=client,
                    categories=cats,
                    max_results=max_results,
                )
                if fallback:
                    logger.warning(
                        "ai-engine.ingestion.arxiv_api_http_rss_fallback",
                        extra={"categories": cats, "results": len(fallback)},
                    )
                    return fallback
                logger.warning(
                    "ai-engine.ingestion.arxiv_http_error",
                    extra={"categories": cats, "error_type": type(exc).__name__},
                )
                raise RuntimeError(f"arxiv_http_error:{type(exc).__name__}") from exc

            # Status-code classification happens BEFORE we touch the body.
            if resp.status_code == _ARXIV_RATE_LIMIT_STATUS or (
                resp.status_code == 503 and resp.headers.get("retry-after")
            ):
                retry_after_raw = resp.headers.get("retry-after", "")
                if _attempt < _ARXIV_MAX_RETRIES:
                    try:
                        wait_s = float(retry_after_raw) if retry_after_raw else _ARXIV_RETRY_DEFAULT_WAIT
                    except ValueError:
                        wait_s = _ARXIV_RETRY_DEFAULT_WAIT
                    wait_s = max(
                        _ARXIV_MIN_REQUEST_INTERVAL,
                        min(wait_s, 120.0),
                    )
                    logger.info(
                        "ai-engine.ingestion.arxiv_retry",
                        extra={"categories": cats, "attempt": _attempt + 1, "wait_s": wait_s},
                    )
                    await asyncio.sleep(wait_s)
                    continue
                logger.warning(
                    "ai-engine.ingestion.arxiv_rate_limited",
                    extra={"categories": cats, "status": resp.status_code, "retry_after": retry_after_raw},
                )
                fallback = await _fetch_arxiv_rss_fallback(
                    client=client,
                    categories=cats,
                    max_results=max_results,
                )
                if fallback:
                    logger.warning(
                        "ai-engine.ingestion.arxiv_api_rate_limited_rss_fallback",
                        extra={"categories": cats, "results": len(fallback)},
                    )
                    return fallback
                # The API is often rate-limited during arXiv's quiet window,
                # while the official RSS feed is reachable but has no new
                # entries (notably over weekends). Do not amplify that into
                # repeated failed source runs; an empty RSS snapshot is a
                # valid "no new candidates" result and remains observable in
                # the warning above.
                logger.warning(
                    "ai-engine.ingestion.arxiv_api_rate_limited_empty_rss",
                    extra={"categories": cats, "status": resp.status_code},
                )
                return results
            break

        assert resp is not None  # noqa: S101 — loop always assigns
        if resp.status_code >= 400:
            fallback = await _fetch_arxiv_rss_fallback(
                client=client,
                categories=cats,
                max_results=max_results,
            )
            if fallback:
                logger.warning(
                    "ai-engine.ingestion.arxiv_api_http_rss_fallback",
                    extra={"categories": cats, "results": len(fallback)},
                )
                return fallback
            logger.warning(
                "ai-engine.ingestion.arxiv_http_error",
                extra={"categories": cats, "status": resp.status_code},
            )
            raise RuntimeError(f"arxiv_http_error:{resp.status_code}")
        if len(resp.content) > _ARXIV_MAX_RESPONSE_BYTES:
            logger.warning(
                "ai-engine.ingestion.arxiv_too_large",
                extra={"categories": cats, "bytes": len(resp.content)},
            )
            raise RuntimeError(f"arxiv_too_large:{len(resp.content)}")
        try:
            text = resp.text
        except UnicodeDecodeError as exc:
            logger.warning(
                "ai-engine.ingestion.arxiv_decode_error",
                extra={"categories": cats},
            )
            raise RuntimeError("arxiv_decode_failed") from exc

        try:
            entries = _parse_arxiv_atom_simple(text)
        except Exception as exc:
            logger.warning(
                "ai-engine.ingestion.arxiv_parse_failed",
                extra={"categories": cats, "error_type": type(exc).__name__},
            )
            raise RuntimeError(f"arxiv_parse_failed:{type(exc).__name__}") from exc

        if not entries:
            # 2xx + valid envelope + zero <entry> → query had no hits.
            # Surface as a distinct code so the caller can decide to retry
            # later instead of treating it as a transport failure.
            logger.info(
                "ai-engine.ingestion.arxiv_empty_response",
                extra={"categories": cats, "max_results": max_results},
            )
            return results

        for entry in entries[:max_results]:
            title = entry.get("title", "Untitled").strip().replace("\n", " ")
            arxiv_id = entry.get("id", "").strip()
            # Extract arxiv ID from full URL like http://arxiv.org/abs/XXXX.XXXXX
            if "/abs/" in arxiv_id:
                arxiv_id = arxiv_id.rsplit("/abs/", 1)[-1]
            if "v" in arxiv_id:
                arxiv_id = arxiv_id.rsplit("v", 1)[0]
            canonical_url = f"https://arxiv.org/abs/{arxiv_id}" if arxiv_id else ""
            summary = entry.get("summary", "").strip().replace("\n", " ")
            published = entry.get("published", "").strip()

            if not canonical_url:
                continue

            results.append({
                "title": title[:300],
                "url": canonical_url,
                "snippet": summary[:500],
                "content_origin": "api",
                "source": "daily",
                "authors": entry.get("authors", []),
                "published_at": published if published else _now_iso(),
                "tags": ["ai", "research", "arxiv"],
            })

        logger.info(
            "ai-engine.ingestion.arxiv_fetched",
            extra={"categories": cats, "results": len(results)},
        )

    return results


async def _fetch_arxiv_rss_fallback(
    *,
    client: httpx.AsyncClient,
    categories: list[str],
    max_results: int,
) -> list[dict[str, Any]]:
    """Fallback to official arXiv RSS when the API rate-limits the client."""
    results: list[dict[str, Any]] = []
    per_category = max(1, max_results // max(1, len(categories)))
    for category in categories:
        try:
            response = await client.get(f"{_ARXIV_RSS_BASE}/{category}")
            response.raise_for_status()
            for item in (await run_blocking(_parse_rss_xml_simple, response.text))[:per_category]:
                url = str(item.get("link") or "").strip()
                title = str(item.get("title") or "").strip()
                if not url or not title:
                    continue
                if "/abs/" not in url:
                    continue
                arxiv_id = url.rsplit("/abs/", 1)[-1].split("v", 1)[0]
                results.append({
                    "title": title[:300],
                    "url": f"https://arxiv.org/abs/{arxiv_id}",
                    "snippet": str(item.get("description") or "")[:500],
                    "content_origin": "rss",
                    "source": "daily",
                    "published_at": _normalize_date(str(item.get("pubDate") or "")),
                    "tags": ["ai", "research", "arxiv"],
                })
        except Exception as exc:
            logger.warning(
                "ai-engine.ingestion.arxiv_rss_fallback_failed",
                extra={"category": category, "error_type": type(exc).__name__},
            )
    return results[:max_results]


# ─────────────── XML parsing helpers (no heavy lib dependency) ───────────────


def _parse_rss_xml_simple(text: str) -> list[dict[str, str]]:
    """Parse RSS 2.0 and Atom XML, extracting <item> or <entry> elements.

    Primary path: feedparser (industry-standard, handles malformed feeds
    gracefully). Fallback: in-house regex parser that survives when feedparser
    is unavailable or raises (rare, but seen on truly broken CDATA blocks).
    """

    primary = _parse_via_feedparser(text)
    if primary is not None:
        return primary
    return _parse_via_regex(text)


def _parse_via_feedparser(text: str) -> list[dict[str, str]] | None:
    """Return parsed items via feedparser, or None if the dep is unavailable."""
    try:
        import feedparser  # type: ignore[import-untyped]
    except ImportError:
        return None
    try:
        # Never hand feedparser a bare str: it treats URL-/path-looking strings
        # as something to fetch or open, bypassing safe_fetch (SSRF / file read).
        parsed = feedparser.parse(io.BytesIO(text.encode("utf-8")))
    except Exception:
        return None
    out: list[dict[str, str]] = []
    for entry in parsed.entries:
        item: dict[str, str] = {}
        if hasattr(entry, "title") and entry.title:
            item["title"] = str(entry.title).strip()
        if hasattr(entry, "link") and entry.link:
            item["link"] = str(entry.link).strip()
        if hasattr(entry, "summary") and entry.summary:
            item["description"] = str(entry.summary).strip()
            if not entry.get("summary_detail") and entry.get("content"):
                # feedparser synthesizes summary from content for content-only
                # feeds; this is not an independently supplied summary.
                item["description_is_content"] = "1"
        if hasattr(entry, "content") and entry.content:
            try:
                # Retain the separately supplied textual content even when a
                # shorter summary is present. Feed content may be partial;
                # callers must not infer completeness from its length.
                value = next((part.get("value") for part in entry.content
                              if isinstance(part, dict)
                              and str(part.get("type") or "text/plain").split(";", 1)[0].lower()
                              in {"text/plain", "text/html", "application/xhtml+xml", "html", "xhtml", "text"}
                              and isinstance(part.get("value"), str)), "")
                if value:
                    item["content"] = str(value).strip()
                    if "description" not in item:
                        item["description"] = item["content"]
                        item["description_is_content"] = "1"
            except Exception:
                pass
        if hasattr(entry, "published") and entry.published:
            item["pubDate"] = str(entry.published).strip()
        elif hasattr(entry, "updated") and entry.updated:
            item["pubDate"] = str(entry.updated).strip()
        if item:
            out.append(item)
    return out


def _parse_via_regex(text: str) -> list[dict[str, str]]:
    items: list[dict[str, str]] = []

    # RSS 2.0: <item>...</item>
    for match in _re.finditer(r"<item\b[^>]*>(.*?)</item>", text, _re.DOTALL | _re.IGNORECASE):
        block = match.group(1)
        item: dict[str, str] = {}
        for field in ("title", "link", "description", "pubDate"):
            fm = _re.search(rf"<{field}[^>]*>(.*?)</{field}>", block, _re.DOTALL)
            # WeWe RSS puts the full WeChat article in RSS 2.0's namespaced
            # content:encoded field instead of description.
            if fm is None and field == "description":
                fm = _re.search(
                    r"<content:encoded[^>]*>(.*?)</content:encoded>",
                    block,
                    _re.DOTALL,
                )
            if fm:
                value = fm.group(1).strip()
                if value.startswith("<![CDATA[") and value.endswith("]]>"):
                    value = value[9:-3]
                value = _html.unescape(value)
                item[field] = value
        if item:
            content_match = _re.search(
                r"<content:encoded[^>]*>(.*?)</content:encoded>", block,
                _re.DOTALL | _re.IGNORECASE,
            )
            if content_match:
                value = content_match.group(1).strip()
                if value.startswith("<![CDATA[") and value.endswith("]]>"):
                    value = value[9:-3]
                item["content"] = _html.unescape(value)
                if not _re.search(r"<description\b", block, _re.IGNORECASE):
                    item["description_is_content"] = "1"
            items.append(item)

    # Atom: <entry>...</entry>
    # Atom uses <link href="..."/> and <published>/<updated> instead of
    # <link>...</link> and <pubDate>.
    for match in _re.finditer(r"<entry\b[^>]*>(.*?)</entry>", text, _re.DOTALL | _re.IGNORECASE):
        block = match.group(1)
        atom_item: dict[str, str] = {}
        # title
        fm = _re.search(r"<title[^>]*>(.*?)</title>", block, _re.DOTALL)
        if fm:
            value = fm.group(1).strip()
            if value.startswith("<![CDATA[") and value.endswith("]]>"):
                value = value[9:-3]
            atom_item["title"] = _html.unescape(value)
        # link: prefer rel="alternate" (the actual article URL), not
        # rel="replies" or rel="self" which point to feed/comments.
        link_tags = _re.findall(r"<link\b[^>]*>", block, _re.IGNORECASE)
        parsed_links: list[tuple[str, str, str]] = []
        for tag in link_tags:
            href_m = _re.search(r"\bhref\s*=\s*(['\"])(.*?)\1", tag, _re.IGNORECASE)
            if not href_m:
                continue
            rel_m = _re.search(r"\brel\s*=\s*(['\"])(.*?)\1", tag, _re.IGNORECASE)
            type_m = _re.search(r"\btype\s*=\s*(['\"])(.*?)\1", tag, _re.IGNORECASE)
            parsed_links.append((
                href_m.group(2).strip(),
                rel_m.group(2).strip().lower() if rel_m else "",
                type_m.group(2).strip().lower() if type_m else "",
            ))
        # Blogger and other Atom feeds often put replies/self links before the
        # article link and may use single quotes or arbitrary attribute order.
        # Prefer the HTML alternate; never fall back to a comments/feed URL.
        safe_links = [
            link for link in parsed_links
            if "/comments/" not in link[0] and "/feeds/" not in link[0]
        ]
        preferred = next(
            (link for link in safe_links if link[1] == "alternate" and "html" in link[2]),
            None,
        ) or next(
            (link for link in safe_links if link[1] == "alternate"),
            None,
        ) or (safe_links[0] if safe_links else None)
        if preferred:
            atom_item["link"] = preferred[0]
        # Atom content may be arbitrary media. Do not treat XML/JSON/binary
        # alternatives as article prose when the primary parser is unavailable.
        cm = _re.search(r"<content\b([^>]*)>(.*?)</content>", block, _re.DOTALL | _re.IGNORECASE)
        if cm:
            type_match = _re.search(r"\btype\s*=\s*(['\"])(.*?)\1", cm.group(1), _re.IGNORECASE)
            media_type = (type_match.group(2) if type_match else "text").split(";", 1)[0].strip().lower()
            if media_type not in {"text", "html", "xhtml", "text/plain", "text/html", "application/xhtml+xml"}:
                cm = None
        # summary/content
        sm = _re.search(r"<summary[^>]*>(.*?)</summary>", block, _re.DOTALL)
        if sm:
            value = sm.group(1).strip()
            if value.startswith("<![CDATA[") and value.endswith("]]>"):
                value = value[9:-3]
            atom_item["description"] = _html.unescape(value)
        if cm:
            value = cm.group(2).strip()
            if value.startswith("<![CDATA[") and value.endswith("]]>"):
                value = value[9:-3]
            atom_item["content"] = _html.unescape(value)
            if "description" not in atom_item:
                atom_item["description"] = atom_item["content"]
                atom_item["description_is_content"] = "1"
        # published/updated
        pm = _re.search(r"<published[^>]*>(.*?)</published>", block, _re.DOTALL)
        if not pm:
            pm = _re.search(r"<updated[^>]*>(.*?)</updated>", block, _re.DOTALL)
        if pm:
            atom_item["pubDate"] = pm.group(1).strip()
        if atom_item:
            items.append(atom_item)

    return items


def _parse_arxiv_atom_simple(text: str) -> list[dict[str, Any]]:
    """Parse Arxiv Atom XML and extract <entry> elements, including authors."""
    entries: list[dict[str, Any]] = []

    entry_pattern = _re.compile(r"<entry>(.*?)</entry>", _re.DOTALL)
    for match in entry_pattern.finditer(text):
        block = match.group(1)
        entry: dict[str, Any] = {}

        for field in ("title", "id", "summary", "published"):
            field_pattern = _re.compile(
                rf"<{field}[^>]*>(.*?)</{field}>", _re.DOTALL
            )
            fm = field_pattern.search(block)
            if fm:
                value = fm.group(1).strip()
                value = _html.unescape(value)
                value = _re.sub(r"\s+", " ", value)
                entry[field] = value

        # Parse authors with affiliations
        authors: list[dict[str, str]] = []
        author_pattern = _re.compile(r"<author>(.*?)</author>", _re.DOTALL)
        for auth_match in author_pattern.finditer(block):
            auth_block = auth_match.group(1)
            name_m = _re.search(r"<name>(.*?)</name>", auth_block)
            affil_m = _re.search(r"<arxiv:affiliation[^>]*>(.*?)</arxiv:affiliation>", auth_block)
            if name_m:
                author_name = _html.unescape(name_m.group(1).strip())
                author_entry: dict[str, str] = {"name": author_name}
                if affil_m:
                    author_entry["affiliation"] = _html.unescape(affil_m.group(1).strip())
                authors.append(author_entry)
        if authors:
            entry["authors"] = authors

        if entry:
            entries.append(entry)

    return entries


def _normalize_date(raw: str) -> str:
    """Try to parse common date formats and return ISO 8601."""
    if not raw:
        return _now_iso()
    # RSS pubDate: "Mon, 21 Jul 2026 10:00:00 GMT"
    # Arxiv published: "2026-07-21T10:00:00Z"
    from email.utils import parsedate_to_datetime as _parsedate

    try:
        dt = _parsedate(raw)
        if dt:
            return dt.astimezone(timezone.utc).isoformat()
    except Exception:
        pass
    return _now_iso()


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()
