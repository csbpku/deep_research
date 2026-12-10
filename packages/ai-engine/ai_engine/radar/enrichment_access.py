"""Lazy entry points for the optional enrichment/Zread subsystem.

Importing HTTP routes must not load legacy workers. Flags remain enforced by
both the calling routes and the worker entry points when explicitly invoked.
"""
from __future__ import annotations
from typing import Any

DEFAULT_ENRICHMENT_KINDS: tuple[str, ...] = (
    'github_repo', 'arxiv', 'github_other', 'github_issue', 'github_pr',
    'github_release', 'rss', 'web_share',
)


async def request_enrichment_run(
    pool: Any, *, summary_ids: tuple[str, ...], force: bool = True,
) -> tuple[str, list[str]]:
    from ai_engine.radar.enrichment_worker import request_enrichment_run as execute
    return await execute(pool, summary_ids=summary_ids, force=force)


async def run_enrichment_for_pending(
    pool: Any, *, limit: int = 50, source_kinds: tuple[str, ...] = DEFAULT_ENRICHMENT_KINDS,
    sync_run_ids: tuple[str, ...] | None = None, summary_ids: tuple[str, ...] | None = None,
    concurrency: int | None = None, force: bool = False, item_timeout: float | None = None,
    run_id: str | None = None, completed_ids: list[str] | None = None,
) -> int:
    from ai_engine.radar.enrichment_worker import run_enrichment_for_pending as execute
    return await execute(
        pool, limit=limit, source_kinds=source_kinds, sync_run_ids=sync_run_ids,
        summary_ids=summary_ids, concurrency=concurrency, force=force,
        item_timeout=item_timeout, run_id=run_id, completed_ids=completed_ids,
    )


async def _generate_web_highlights(markdown: str, title: str) -> dict[str, Any] | None:
    from ai_engine.radar.enrichment_worker import _generate_web_highlights as execute
    return await execute(markdown, title)
