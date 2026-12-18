"""Load and dispatch enabled radar source definitions."""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from typing import Any, cast

from ai_engine.radar.fetchers.arxiv_fetcher import fetch_arxiv_candidates
from ai_engine.radar.fetchers.github import fetch_github
from ai_engine.radar.fetchers.github_trending import fetch_github_trending
from ai_engine.radar.models import RadarCandidate, RadarSource, SourceType
from ai_engine.radar.fetchers.rss_fetcher import fetch_rss_candidates
from ai_engine.radar.fetchers.vendor_news_fetcher import check_and_fetch_vendor_news

# Optional fetchers — not all may be present in the deployed environment.
# Missing modules are caught at handler registration time so sources that
# depend on them fail fast instead of breaking the entire sync runner.
try:
    from ai_engine.radar.fetchers.community_fetcher import (
        fetch_hackernews_candidates,
        fetch_reddit_candidates,
        fetch_lobsters_candidates,
        fetch_devto_candidates,
    )
    _HAVE_COMMUNITY = True
except ModuleNotFoundError:
    _HAVE_COMMUNITY = False
    fetch_hackernews_candidates = None  # type: ignore[assignment]
    fetch_reddit_candidates = None  # type: ignore[assignment]
    fetch_lobsters_candidates = None  # type: ignore[assignment]
    fetch_devto_candidates = None  # type: ignore[assignment]

try:
    from ai_engine.radar.fetchers.producthunt_fetcher import fetch_producthunt_candidates
    _HAVE_PRODUCTHUNT = True
except ModuleNotFoundError:
    _HAVE_PRODUCTHUNT = False
    fetch_producthunt_candidates = None  # type: ignore[assignment]

try:
    from ai_engine.radar.fetchers.github_topic_search import fetch_github_topic_search
    _HAVE_TOPIC_SEARCH = True
except ModuleNotFoundError:
    _HAVE_TOPIC_SEARCH = False
    fetch_github_topic_search = None  # type: ignore[assignment]

try:
    from ai_engine.radar.fetchers.huggingface_fetcher import fetch_huggingface_models
    _HAVE_HF = True
except ModuleNotFoundError:
    _HAVE_HF = False
    fetch_huggingface_models = None  # type: ignore[assignment]

try:
    from ai_engine.radar.fetchers.huggingface_papers_fetcher import fetch_huggingface_papers
    _HAVE_HF_PAPERS = True
except ModuleNotFoundError:
    _HAVE_HF_PAPERS = False
    fetch_huggingface_papers = None  # type: ignore[assignment]

try:
    from ai_engine.radar.fetchers.openreview_fetcher import fetch_openreview
    _HAVE_OPENREVIEW = True
except ModuleNotFoundError:
    _HAVE_OPENREVIEW = False
    fetch_openreview = None  # type: ignore[assignment]

try:
    from ai_engine.radar.fetchers.hn_algolia_fetcher import fetch_hn_algolia
    _HAVE_HN_ALGOLIA = True
except ModuleNotFoundError:
    _HAVE_HN_ALGOLIA = False
    fetch_hn_algolia = None  # type: ignore[assignment]

try:
    from ai_engine.radar.fetchers.vendor_changelog_fetcher import fetch_vendor_changelog
    _HAVE_VENDOR_CHANGELOG = True
except ModuleNotFoundError:
    _HAVE_VENDOR_CHANGELOG = False
    fetch_vendor_changelog = None  # type: ignore[assignment]

SourceFetcher = Callable[[dict[str, Any]], Awaitable[list[RadarCandidate]]]

_KNOWN_SOURCE_TYPES: set[str] = {
    "github", "github_trending", "arxiv", "rss",
    "hackernews", "reddit", "lobsters", "devto",
    "producthunt", "vendor_news", "sitemap_watch", "wechat",
    "github_topic_search", "huggingface_models", "huggingface_papers",
    "openreview", "hn_algolia", "vendor_changelog",
}

_HANDLERS: dict[str, SourceFetcher] = {
    "github_trending": fetch_github_trending,
    "github": lambda cfg: fetch_github(cfg),
    "github_topic_search": fetch_github_topic_search,
    "arxiv": fetch_arxiv_candidates,
    "rss": fetch_rss_candidates,
    "hackernews": fetch_hackernews_candidates,
    "reddit": fetch_reddit_candidates,
    "lobsters": fetch_lobsters_candidates,
    "devto": fetch_devto_candidates,
    "producthunt": fetch_producthunt_candidates,
    "huggingface_models": fetch_huggingface_models,
    "huggingface_papers": fetch_huggingface_papers,
    "openreview": fetch_openreview,
    "hn_algolia": fetch_hn_algolia,
    "vendor_news": lambda cfg: check_and_fetch_vendor_news(
        str(cfg.get("vendor", "anthropic")),
        lookback_hours=int(cfg.get("max_age_hours", 72)),
    ),
    "vendor_changelog": lambda cfg: fetch_vendor_changelog(cfg),
}


async def load_enabled_sources(
    pool: Any,
    *,
    source_ids: set[str] | None = None,
    include_auto_paused: bool = False,
) -> list[RadarSource]:
    """Load operator-enabled sources that are not circuit-breaker paused.

    Manual retry is the explicit escape hatch for an auto-paused source. It
    passes ``include_auto_paused=True`` and a concrete source id, so a bad
    upstream cannot silently re-enter the normal scheduler fan-out.
    """
    clauses = ['"enabled" = true']
    params: list[Any] = []
    if not include_auto_paused:
        clauses.append('"autoPausedAt" IS NULL')
    if source_ids is not None:
        if not source_ids:
            return []
        clauses.append('"id" = ANY(%s::uuid[])')
        params.append(list(source_ids))
    where = " AND ".join(clauses)
    async with pool.connection() as conn:
        rows = await (
            await conn.execute(
                'SELECT "id", "name", "sourceType", "config" '
                f'FROM "radar_sources" WHERE {where} '
                'ORDER BY "createdAt" ASC',
                tuple(params),
            )
        ).fetchall()
    sources: list[RadarSource] = []
    for raw in rows:
        row = cast(dict[str, Any], raw)
        source_type = str(row["sourceType"])
        if source_type not in _KNOWN_SOURCE_TYPES:
            continue
        config = row.get("config")
        sources.append(
            RadarSource(
                id=str(row["id"]),
                name=str(row["name"]),
                source_type=cast(SourceType, source_type),
                config=dict(config) if isinstance(config, dict) else {},
            )
        )
    return sources


async def fetch_source(
    source: RadarSource,
    *,
    fetchers: dict[str, SourceFetcher] | None = None,
) -> list[RadarCandidate]:
    """Dispatch based on ``source_type``; honor ``mode`` for GitHub."""
    handlers = fetchers or _HANDLERS
    handler: SourceFetcher | None

    if fetchers is not None and source.source_type in handlers:
        handler = handlers[source.source_type]
    elif source.source_type == "github":
        mode = str(source.config.get("mode") or "trending").lower()
        handler_key = "github_trending" if mode == "trending" else "github"
        handler = handlers.get(handler_key)
    else:
        handler = handlers.get(source.source_type)

    if handler is None:
        raise ValueError(f"unsupported radar source type: {source.source_type}")
    # Keep the source config object shared with the runner. RSS fetchers use
    # this narrow mutable channel to report upstream diagnostics even when the
    # feed returns zero usable items (for example, an expired WeWe account).
    return await handler(source.config)


__all__ = ["SourceFetcher", "fetch_source", "load_enabled_sources"]
