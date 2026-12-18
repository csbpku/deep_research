"""RSS radar source fetcher using the shared SSRF-safe fetcher."""

from __future__ import annotations

from ai_engine.blocking import run_blocking


from collections.abc import Awaitable, Callable, Mapping
from datetime import datetime, timezone
import html as html_lib
import re
from typing import Any
from urllib.parse import urlsplit

from ai_engine.fetcher.safe_fetch import FetchedDocument, SafeFetchError, raise_for_document_status, safe_fetch
from ai_engine.ingestion.sources import _parse_rss_xml_simple
from ai_engine.radar.fetchers.community_fetcher import _is_ai_related
from ai_engine.radar.models import RadarCandidate
from ai_engine.radar.fetchers.wewe_refresh import is_wewe_config, refresh_wewe_articles

SafeFetcher = Callable[..., Awaitable[FetchedDocument]]
DEFAULT_MAX_AGE_HOURS = 24 * 30
WEWE_CONTENT_MAX_CHARS = 64_000
# Bound source-supplied evidence independently from display snippets and the
# fetched feed's 2 MiB response limit. No length establishes completeness.
FEED_EXCERPT_MAX_CHARS = 18_000
_HN_SHELL_PATTERN = re.compile(
    r"article url:.*?comments url:.*?(?:points|#\s*comments)",
    re.IGNORECASE | re.DOTALL,
)
_HN_POINTS_RE = re.compile(r"points:\s*(\d+)", re.IGNORECASE)
_HN_COMMENTS_COUNT_RE = re.compile(r"#\s*comments:\s*(\d+)", re.IGNORECASE)
_HN_CREATOR_RE = re.compile(
    r"dc:creator[^>]*>\s*<!\[CDATA\[(.*?)\]\]>", re.IGNORECASE | re.DOTALL,
)


def _is_hn_rss_shell(description: str) -> bool:
    """Detect the HN submission shell that hnrss.org emits in <description>.

    hnrss.org puts the canonical article URL in <link> but repeats the
    ``Article URL / Comments URL / Points / # Comments`` template inside
    <description>. Saving the raw template as the radar body would later
    look like a successful fetch when in reality we only saw the comment
    shell, so collapse it to a single metadata line.
    """
    return bool(_HN_SHELL_PATTERN.search(description or ""))


def _clean_hn_rss_description(description: str) -> str:
    """Collapse an HN submission shell to a one-line metadata snippet."""
    points = _HN_POINTS_RE.search(description or "")
    comments = _HN_COMMENTS_COUNT_RE.search(description or "")
    creator = _HN_CREATOR_RE.search(description or "")
    parts: list[str] = ["HN submission"]
    if points:
        parts.append(f"{points.group(1)} points")
    if comments:
        parts.append(f"{comments.group(1)} comments")
    if creator:
        parts.append(f"by {creator.group(1).strip()}")
    return " | ".join(parts)


def _clean_wewe_content(value: str) -> str:
    """Extract readable WeChat article text from WeWe's HTML content field."""
    if not value:
        return ""
    try:
        import trafilatura

        extracted = trafilatura.extract(
            value,
            output_format="markdown",
            include_comments=False,
            include_tables=True,
            include_links=True,
            favor_precision=True,
        )
        if extracted and len(extracted.strip()) >= 200:
            return extracted.strip()[:WEWE_CONTENT_MAX_CHARS]
    except Exception:
        # The lightweight fallback below is sufficient for simple WeWe pages.
        pass
    text = re.sub(r"<script\b[^>]*>.*?</script\s*>", " ", value, flags=re.I | re.S)
    text = re.sub(r"<style\b[^>]*>.*?</style\s*>", " ", text, flags=re.I | re.S)
    text = re.sub(r"<[^>]+>", " ", text)
    text = html_lib.unescape(text)
    return re.sub(r"\s+", " ", text).strip()[:WEWE_CONTENT_MAX_CHARS]


def _as_utc(value: datetime) -> datetime:
    """Zone-less timestamps are UTC (never the host's local timezone)."""
    if value.tzinfo is None:
        return value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc)


def _published_at(raw: str) -> datetime | None:
    if not raw:
        return None
    from email.utils import parsedate_to_datetime

    try:
        return _as_utc(parsedate_to_datetime(raw))
    except (TypeError, ValueError, OverflowError):
        try:
            return _as_utc(datetime.fromisoformat(raw.replace("Z", "+00:00")))
        except ValueError:
            return None


async def fetch_rss_candidates(
    config: Mapping[str, Any],
    *,
    fetcher: SafeFetcher = safe_fetch,
    allow_localhost: bool = False,
    wewe_refresher: Callable[[Mapping[str, Any]], Awaitable[bool]] = refresh_wewe_articles,
) -> list[RadarCandidate]:
    """Fetch one configured feed through ``safe_fetch`` and parse RSS items.

    Config keys:
      - ``feedUrl`` (required)
      - ``maxResults`` (default 50, range 1-100)
      - ``maxAgeHours`` (default 720 / 30 days): drop items whose
        ``published_at`` is older than ``now - maxAgeHours``. Items with
        no parseable ``published_at`` are kept (matches kaiye's behavior
        of returning them when cutoff cannot be evaluated). Zero or a
        negative value falls back to the safe 30-day default; a technical
        radar must not silently republish an archive as today's signal.
    """

    feed_url = str(config.get("feedUrl") or "").strip()
    if not feed_url:
        raise ValueError("RSS source requires feedUrl")
    if is_wewe_config(config):
        await wewe_refresher(config)
    is_wewe = is_wewe_config(config)
    source_diagnostic = config.get("_wewe_refresh_diagnostic")
    if not isinstance(source_diagnostic, tuple) or len(source_diagnostic) != 2:
        source_diagnostic = None
    raw_max = config.get("maxResults", 50)
    if isinstance(raw_max, bool):
        raise ValueError("RSS maxResults must be an integer")
    max_results = int(raw_max)
    if max_results < 1 or max_results > 100:
        raise ValueError("RSS maxResults must be between 1 and 100")

    raw_max_age = config.get("maxAgeHours", DEFAULT_MAX_AGE_HOURS)
    if isinstance(raw_max_age, bool):
        raise ValueError("RSS maxAgeHours must be a number")
    hours = float(raw_max_age)
    if hours <= 0:
        hours = DEFAULT_MAX_AGE_HOURS
    if hours > 24 * 365:
        raise ValueError("RSS maxAgeHours must be between 1 and 8760")
    cutoff = datetime.now(timezone.utc).timestamp() - hours * 3600

    # allow_localhost can be set via kwarg or config dict
    allow_local = allow_localhost or bool(config.get("allowLocalhost", False))
    fetch_kwargs: dict[str, Any] = {}
    if allow_local:
        fetch_kwargs["allow_localhost"] = True
        # WeWe-RSS runs on port 4001; allow it
        raw_port = config.get("localPort")
        if raw_port:
            fetch_kwargs["extra_allowed_ports"] = (int(raw_port),)
        else:
            fetch_kwargs["extra_allowed_ports"] = (4001,)
        # WeWe-RSS feeds include full article bodies; can be 30MB+.
        # Raise cap to 32MB to accommodate large feeds.
        fetch_kwargs["max_bytes"] = 32 * 1024 * 1024
    document = await fetcher(feed_url, **fetch_kwargs)
    host = urlsplit(feed_url).hostname
    raise_for_document_status(document, host=host)
    text = document.content.decode("utf-8", errors="replace")
    items = _parse_rss_xml_simple(text)
    if not items and re.match(r"^\s*(?:<!doctype\s+html[^>]*>\s*)?<html\b", text, re.I):
        raise SafeFetchError("UPSTREAM_HTTP_ERROR", "RSS source returned an HTML page instead of a feed", host=host)
    # Source-side AI keyword filter (mirrors agents-radar pattern).
    # Default: ON. Set applyAiFilter=False in config for AI-only feeds
    # (e.g. OpenAI News, Anthropic News, Google AI Blog) to skip the check.
    apply_ai_filter = bool(config.get("applyAiFilter", True))
    candidates: list[RadarCandidate] = []
    # Apply filtering/age gates before the result cap. Mixed feeds such as
    # Hacker News commonly place unrelated stories before the AI items.
    for item in items:
        if len(candidates) >= max_results:
            break
        link = item.get("link", "").strip()
        if not link:
            continue
        title = (item.get("title") or "Untitled").strip()[:300]
        raw_description = item.get("description", "").strip()
        # Keep source content separate from the short display/diagnostic
        # snippet. HTML is cleaned before it can reach the scorer. WeWe has
        # a dedicated path and retains its existing semantics.
        raw_feed_content = item.get("content", "").strip() or raw_description
        feed_excerpt = (
            "" if is_wewe else (await run_blocking(_clean_wewe_content, raw_feed_content[:100_000]))[:FEED_EXCERPT_MAX_CHARS]
        )
        description = (
            (await run_blocking(_clean_wewe_content, raw_description))
            if is_wewe
            else raw_description[:2000]
        )
        if not is_wewe and _is_hn_rss_shell(description):
            description = _clean_hn_rss_description(description)
            # An aggregator's metadata template is not article evidence.
            feed_excerpt = ""
        if apply_ai_filter:
            # Check title + description (case-insensitive regex)
            if not _is_ai_related(f"{title}\n{description}"):
                continue
        published_at = _published_at(item.get("pubDate", "").strip())
        if cutoff is not None and published_at is not None:
            if published_at.timestamp() < cutoff:
                continue
        candidates.append(
            RadarCandidate(
                title=title,
                url=link,
                snippet=description,
                published_at=published_at,
                content_origin="rss",
                tags=("rss", "wewe") if is_wewe else ("rss",),
                source_quality_hint=0.7,
                source_diagnostic=source_diagnostic,
                feed_excerpt=feed_excerpt,
                feed_source_host=(urlsplit(document.url).hostname or "").lower(),
                feed_snippet_from_content=item.get("description_is_content") == "1" and not is_wewe,
            )
        )
    return candidates


__all__ = ["fetch_rss_candidates"]
