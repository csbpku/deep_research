"""arXiv radar source fetcher, aligned with agents-radar quotas."""

from __future__ import annotations

from collections.abc import Mapping
from datetime import datetime, timedelta, timezone
from typing import Any

from ai_engine.ingestion.sources import fetch_arxiv
from ai_engine.radar.fetchers.arxiv_institution_filter import filter_papers_by_institution
from ai_engine.radar.models import RadarCandidate


async def fetch_arxiv_candidates(config: Mapping[str, Any]) -> list[RadarCandidate]:
    """Fetch recent arXiv papers, applying institution-based filtering.

    Config keys:
      - categories (list[str], optional): ArXiv categories to query.
        Default: ["cs.AI", "cs.CL", "cs.LG"] (matches agents-radar).
      - maxResults (int, optional, default 50): how many papers to fetch
        from the API.
      - maxCandidates (int, optional, default 50): max papers to return.
      - keepTier (int, optional, default 3): institution tier threshold.
        1=top uni, 2=strong uni, 3=company, 4=all labs.
      - institutionFilter (bool, optional, default False): enable the
        legacy institution allowlist (agents-radar does not use it).
    """

    raw_categories = config.get("categories", ["cs.AI", "cs.CL", "cs.LG"])
    categories = [str(item).strip() for item in raw_categories if str(item).strip()]
    if not categories:
        raise ValueError("arXiv source requires at least one category")

    raw_max = config.get("maxResults", 50)
    if isinstance(raw_max, bool):
        raise ValueError("arXiv maxResults must be an integer")
    max_results = int(raw_max)
    if max_results < 1 or max_results > 200:
        raise ValueError("arXiv maxResults must be between 1 and 200")

    max_candidates = int(config.get("maxCandidates", 50))
    keep_tier = int(config.get("keepTier", 3))
    enable_filter = bool(config.get("institutionFilter", False))

    timeout_seconds = float(config.get("timeoutSeconds", 90.0))
    items = await fetch_arxiv(
        max_results=max_results,
        categories=categories,
        timeout=max(30.0, min(timeout_seconds, 180.0)),
    )

    # The hardcoded 48h lookback assumes a daily-cadence sync. Sources
    # configured with a longer polling interval (e.g. weekly backfills)
    # need a wider window; honor ``lookbackHours`` when set, else fall
    # back to 48h.
    lookback_hours = max(1, int(config.get("lookbackHours", 48)))
    cutoff = datetime.now(timezone.utc) - timedelta(hours=lookback_hours)
    recent: list[dict[str, Any]] = []
    for item in items:
        raw_published = item.get("published_at") or item.get("published")
        if isinstance(raw_published, str) and raw_published:
            try:
                published = datetime.fromisoformat(raw_published.replace("Z", "+00:00"))
                if published >= cutoff:
                    recent.append(item)
                continue
            except ValueError:
                pass
        recent.append(item)

    if enable_filter and categories:
        items = filter_papers_by_institution(recent, keep_tier=keep_tier)
    else:
        items = recent

    candidates: list[RadarCandidate] = []
    items_sorted = sorted(
        items,
        key=lambda item: _parse_published(item) or datetime.min.replace(tzinfo=timezone.utc),
        reverse=True,
    )
    for item in items_sorted[:max_candidates]:
        published_at = None
        raw_published = item.get("published_at") or item.get("published")
        if isinstance(raw_published, str) and raw_published:
            try:
                published_at = datetime.fromisoformat(raw_published.replace("Z", "+00:00"))
            except ValueError:
                pass

        tags_list: list[str] = ["arxiv"]
        matched = item.get("matched_institutions")
        if isinstance(matched, list) and matched:
            tags_list.append("institution_filtered")
            tags_list.extend(str(inst).lower().replace(" ", "_")[:30] for inst in matched)

        snippet = str(item.get("snippet") or item.get("summary") or "")[:2000]
        authors_data = item.get("authors", [])
        if isinstance(authors_data, list) and authors_data:
            author_names = [a.get("name", "") for a in authors_data if isinstance(a, dict)]
            if author_names:
                snippet = f"Authors: {', '.join(author_names[:5])}. {snippet}"

        candidates.append(
            RadarCandidate(
                title=str(item.get("title") or "Untitled")[:300],
                url=str(item.get("url") or ""),
                snippet=snippet,
                published_at=published_at,
                content_origin="api",
                tags=tuple(tags_list)[:20],
                source_quality_hint=0.9,
            )
        )
    return candidates


def _parse_published(item: Mapping[str, Any]) -> datetime | None:
    raw = item.get("published_at") or item.get("published")
    if not isinstance(raw, str) or not raw:
        return None
    try:
        return datetime.fromisoformat(raw.replace("Z", "+00:00"))
    except ValueError:
        return None


__all__ = ["fetch_arxiv_candidates"]
