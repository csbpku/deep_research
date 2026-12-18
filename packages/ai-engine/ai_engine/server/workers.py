"""Declarative background worker registry and loop implementations.

All long-running background loops started during FastAPI lifespan live here
instead of cluttering ``app.py``. Legacy enrichment/review workers are marked
explicitly with ``legacy_enrichment_only=True`` so they stay dormant in the
default ``RADAR_READING_MODE=browser`` mode.
"""

from __future__ import annotations

import asyncio
import os
import uuid
from collections.abc import Awaitable, Callable, Coroutine, Mapping, Sequence
from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import TYPE_CHECKING, Any
from zoneinfo import ZoneInfo

import structlog

from ai_engine.job_runner.models import ReviewWorkItem
from ai_engine.job_runner.store import JobStore
from ai_engine.settings import settings

if TYPE_CHECKING:
    from fastapi import FastAPI


@dataclass(frozen=True, slots=True)
class WorkerSpec:
    """Metadata and coroutine factory for one background worker task."""

    name: str
    enabled: Callable[[], bool]
    runner: Callable[[], Coroutine[Any, Any, None]]
    legacy_enrichment_only: bool = False


def seconds_until_next_radar_window(
    schedule: str,
    tz: ZoneInfo,
    *,
    now: datetime | None = None,
) -> float:
    """Seconds until the next daily HH:MM window in ``tz`` (Asia/Shanghai)."""
    try:
        hour_s, _, minute_s = schedule.partition(":")
        hour = int(hour_s)
        minute = int(minute_s)
        if not (0 <= hour <= 23 and 0 <= minute <= 59):
            raise ValueError
    except ValueError:
        hour, minute = 8, 0
    now = now or datetime.now(tz)
    target = now.replace(hour=hour, minute=minute, second=0, microsecond=0)
    if target <= now:
        target += timedelta(days=1)
    return (target - now).total_seconds()


# P1.6: tiered polling intervals.
# Per-source-type default cadence (minutes) — overrides live in
# radar_sources.config["pollingIntervalMinutes"] when set, otherwise the
# tier default applies.
RADAR_DEFAULT_TIER_MINUTES: dict[str, int] = {
    "hackernews": 30,
    "hn_algolia": 30,
    "vendor_news": 60,
    "vendor_changelog": 60,
    "rss": 60,
    "huggingface_papers": 30,
    "huggingface_models": 120,
    "openreview": 60,
    "arxiv": 60,
    "devto": 120,
    "lobsters": 120,
    "reddit": 120,
    "github": 30,
    "github_trending": 30,
    "github_topic_search": 120,
    "producthunt": 240,
    "sitemap_watch": 360,
    "wechat": 360,
}


def radar_polling_interval_minutes(source_type: str, config: Mapping[str, Any]) -> int:
    """Pick the smallest positive interval allowed for a source.

    Order of precedence:
        1. explicit ``pollingIntervalMinutes`` in the radar_sources.config
        2. tier default keyed by source_type
        3. 60 minutes (one hour, the universal fallback)
    """
    raw = config.get("pollingIntervalMinutes")
    try:
        explicit = int(raw) if raw is not None else None
    except (TypeError, ValueError):
        explicit = None
    if explicit is not None and explicit > 0:
        return max(5, min(explicit, 24 * 60))
    return RADAR_DEFAULT_TIER_MINUTES.get(source_type, 60)


def llm_recovery_interval_seconds() -> float:
    return settings.workers.llm_recovery_interval_seconds


def llm_recovery_limit() -> int:
    return settings.workers.llm_recovery_limit


def enrichment_recovery_interval_seconds() -> float:
    return settings.workers.enrichment_recovery_interval_seconds


def enrichment_worker_count() -> int:
    """Return the number of independent durable enrichment consumers."""
    return settings.workers.enrichment_concurrency


async def share_submission_worker_loop(app_instance: FastAPI) -> None:
    """Poll frozen share_submissions without blocking request handlers."""
    from ai_engine.share_submission_worker import run_one_share_submission

    while True:
        try:
            result = await run_one_share_submission(
                app_instance.state.db_pool,
                app_instance.state.adapter,
                worker_id=f"share-{os.getpid()}",
            )
            if result is None:
                await app_instance.state.worker_wakeups.wait("share")
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            structlog.get_logger("ai_engine.share_submission").error(
                "ai-engine.share_submission.loop_failed",
                error_type=type(exc).__name__,
            )
            await app_instance.state.worker_wakeups.wait("share")


async def ai_job_worker_loop(
    app_instance: FastAPI,
    *,
    run_ai_job_once: Callable[[JobStore, Any, str], Awaitable[Any]],
) -> None:
    """Acquire and run queued ai_research_jobs one item per iteration."""
    store: JobStore = app_instance.state.job_store
    adapter = app_instance.state.adapter
    log = structlog.get_logger("ai_engine.worker")
    wid = f"ai-worker-{os.getpid()}"
    while True:
        try:
            await store.open()
            outcome = await run_ai_job_once(store, adapter, wid)
            if outcome is None:
                await app_instance.state.worker_wakeups.wait("ai")
            else:
                log.info(
                    "ai-engine.worker.done",
                    job_id=outcome.job_id,
                    final_status=outcome.final_status,
                    cost_cents=outcome.cost.cost_cents,
                )
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            log.warning(
                "ai-engine.worker.loop_failed",
                exc_info=True,
                error_type=type(exc).__name__,
                error_message=str(exc)[:300],
            )
            await app_instance.state.worker_wakeups.wait("ai")


async def fact_review_worker_loop(
    app_instance: FastAPI,
    *,
    review_one_item: Callable[[JobStore, ReviewWorkItem], Awaitable[None]],
) -> None:
    """Recover and process review work independently from research jobs."""
    store: JobStore = app_instance.state.job_store
    review_logger = structlog.get_logger("ai_engine.fact_review")
    worker_id = f"fact-review-{os.getpid()}"
    while True:
        try:
            await store.open()
            work = await store.claim_next_review(worker_id)
            if work is None:
                await app_instance.state.worker_wakeups.wait("review")
                continue
            await review_one_item(store, work)
        except asyncio.CancelledError:
            raise
        except Exception:
            review_logger.warning(
                "ai-engine.fact-review.loop_failed",
                exc_info=True,
            )
            await app_instance.state.worker_wakeups.wait("review")


async def import_worker_loop(app_instance: FastAPI) -> None:
    """Import queue uses the process pool and unified lease recovery."""
    from ai_engine.import_worker import run_one_import_job

    while True:
        try:
            job_id = await run_one_import_job(
                app_instance.state.import_store,
                worker_id=f"import-{os.getpid()}",
            )
            if job_id is None:
                await app_instance.state.worker_wakeups.wait("import")
        except asyncio.CancelledError:
            raise
        except Exception:
            structlog.get_logger("ai_engine.import_worker").warning(
                "ai-engine.import_worker.loop_failed",
                exc_info=True,
            )
            await app_instance.state.worker_wakeups.wait("import")


async def unified_reaper_loop(app_instance: FastAPI) -> None:
    """One cheap idle check; isolate existing recovery steps when work exists."""
    while True:
        try:
            async with app_instance.state.db_pool.connection() as conn:
                row = await (
                    await conn.execute(
                        """SELECT
                    EXISTS (SELECT 1 FROM ai_research_jobs WHERE status = 'running'
                            AND "leaseExpiresAt" < now()) AS ai,
                    EXISTS (SELECT 1 FROM content_import_jobs WHERE status = 'running'
                            AND ("leaseExpiresAt" < now() OR "heartbeatAt" < now() -
                                 (%s * interval '1 second'))) AS imports""",
                        (app_instance.state.import_store.stale_heartbeat_seconds,),
                    )
                ).fetchone()
            if row and row["ai"]:
                await app_instance.state.job_store.reap_expired_leases()
            if row and row["imports"]:
                await app_instance.state.import_store.reap_expired_leases()
        except asyncio.CancelledError:
            raise
        except Exception:
            structlog.get_logger("ai_engine.reaper").warning("reaper.failed", exc_info=True)
        await app_instance.state.worker_wakeups.wait("reaper")


async def radar_tiered_sync_loop(app_instance: FastAPI) -> None:
    """P1.6: per-source polling cadence + daily full sweep."""
    from ai_engine.radar.sync_endpoint import run_radar_sync_job

    log = structlog.get_logger("ai_engine.radar")
    tick_seconds = settings.workers.radar_tick_seconds
    daily_full_sync_time = settings.workers.radar_sync_cron_time
    tz = ZoneInfo("Asia/Shanghai")
    last_daily_full_sync = datetime.now(tz)
    last_run_at_per_source: dict[str, datetime] = {}
    consecutive_failures = 0

    while True:
        try:
            await asyncio.sleep(tick_seconds)
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            log.warning(
                "ai-engine.radar.tiered_loop_tick_failed",
                error_type=type(exc).__name__,
            )
            continue

        now = datetime.now(tz)
        due_source_ids: list[str] = []
        try:
            async with app_instance.state.db_pool.connection() as conn:
                rows = await (
                    await conn.execute(
                        'SELECT "id", "sourceType", "config", "lastSyncAt" '
                        'FROM "radar_sources" WHERE "enabled" = true '
                        'AND "autoPausedAt" IS NULL '
                        'ORDER BY "createdAt" ASC'
                    )
                ).fetchall()
            today_at_window = now.replace(
                hour=int(daily_full_sync_time.split(":")[0]),
                minute=int(daily_full_sync_time.split(":")[1]),
                second=0,
                microsecond=0,
            )
            full_sync_overdue = (
                last_daily_full_sync.date() < now.date()
                or (last_daily_full_sync < today_at_window <= now)
            )

            for row in rows:
                raw_config = row.get("config") or {}
                config = dict(raw_config) if isinstance(raw_config, dict) else {}
                interval_minutes = radar_polling_interval_minutes(
                    str(row["sourceType"]), config
                )
                last_run = last_run_at_per_source.get(str(row["id"]))
                last_sync = row.get("lastSyncAt")
                anchor = last_run or (
                    last_sync if isinstance(last_sync, datetime) else None
                )
                if anchor is None:
                    due_source_ids.append(str(row["id"]))
                    continue
                if anchor.tzinfo is None:
                    anchor = anchor.replace(tzinfo=tz)
                if (now - anchor).total_seconds() >= interval_minutes * 60:
                    due_source_ids.append(str(row["id"]))

            if full_sync_overdue:
                due_source_ids = [str(row["id"]) for row in rows]
                last_daily_full_sync = now
        except Exception as exc:
            log.warning(
                "ai-engine.radar.due_source_query_failed",
                error_type=type(exc).__name__,
            )
            continue

        for source_id in due_source_ids:
            last_run_at_per_source[source_id] = now

        if not due_source_ids:
            continue

        try:
            started = await run_radar_sync_job(
                pool=app_instance.state.db_pool,
                adapter=app_instance.state.adapter,
                triggered_by="cron",
                request_id=f"tiered-{uuid.uuid4()}",
                source_ids=set(due_source_ids),
                lock=getattr(app_instance.state, "radar_sync_lock", None),
            )
            if started is False:
                for source_id in due_source_ids:
                    last_run_at_per_source.pop(source_id, None)
            consecutive_failures = 0
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            log.warning(
                "ai-engine.radar.tiered_job_failed",
                error_type=type(exc).__name__,
                error_message=str(exc)[:500],
                sources=len(due_source_ids),
                consecutive_failures=consecutive_failures + 1,
            )
            log.error(
                "ai-engine.radar.tiered_job_traceback",
                exc_info=exc,
            )
            consecutive_failures += 1
            if consecutive_failures >= 5:
                log.error(
                    "ai-engine.radar.tiered_job_persistent",
                    note="5+ consecutive failures — investigate scheduler health",
                )


async def radar_sync_loop(app_instance: FastAPI) -> None:
    """Thin shim delegating to ``radar_tiered_sync_loop``."""
    await radar_tiered_sync_loop(app_instance)


async def enrichment_recovery_loop(app_instance: FastAPI) -> None:
    """Reclaim crashed enrichment leases independently of long source calls."""
    from ai_engine.radar.enrichment_worker import recover_expired_enrichment_leases

    interval = enrichment_recovery_interval_seconds()
    limit = llm_recovery_limit()
    log = structlog.get_logger("ai_engine.radar.enrichment_recovery")
    log.info(
        "ai-engine.radar.enrichment_recovery.started",
        interval_seconds=interval,
        limit=limit,
    )
    while True:
        try:
            recovered = await recover_expired_enrichment_leases(
                app_instance.state.db_pool,
                limit=limit,
            )
            if recovered:
                log.info(
                    "ai-engine.radar.enrichment_recovery.completed",
                    recovered=recovered,
                )
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            log.warning(
                "ai-engine.radar.enrichment_recovery.failed",
                error_type=type(exc).__name__,
                error_message=str(exc)[:500],
            )
        try:
            await asyncio.sleep(interval)
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            log.warning(
                "ai-engine.radar.enrichment_recovery.sleep_failed",
                error_type=type(exc).__name__,
            )


async def llm_recovery_loop(app_instance: FastAPI) -> None:
    """Retry recoverable radar work after a temporary local/network outage."""
    from ai_engine.radar.candidate_postprocessor import score_missing_candidates
    from ai_engine.radar.content_pending_recovery import (
        recover_content_pending_candidates,
    )
    from ai_engine.radar.enrichment_worker import run_enrichment_for_pending

    interval = llm_recovery_interval_seconds()
    limit = llm_recovery_limit()
    worker_count = enrichment_worker_count()
    consumer_idle_interval = min(30.0, enrichment_recovery_interval_seconds())
    log = structlog.get_logger("ai_engine.llm_recovery")
    log.info(
        "ai-engine.llm_recovery.started",
        interval_seconds=interval,
        limit=limit,
        enrichment_workers=worker_count,
    )

    stats = {"enriched": 0}
    stats_lock = asyncio.Lock()

    async def _enrichment_consumer(worker_index: int) -> None:
        while True:
            try:
                completed_ids: list[str] = []
                enriched = await run_enrichment_for_pending(
                    app_instance.state.db_pool,
                    limit=1,
                    concurrency=1,
                    completed_ids=completed_ids,
                )
                if enriched:
                    rescored = await score_missing_candidates(
                        app_instance.state.db_pool,
                        limit=len(completed_ids),
                        summary_ids=tuple(completed_ids),
                        rescore=True,
                    )
                    async with stats_lock:
                        stats["enriched"] += enriched
                    log.info(
                        "ai-engine.llm_recovery.enrichment_rescored",
                        worker_index=worker_index,
                        enriched=enriched,
                        rescored=rescored,
                    )
                else:
                    await asyncio.sleep(consumer_idle_interval)
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                log.warning(
                    "ai-engine.llm_recovery.enrichment_consumer_failed",
                    worker_index=worker_index,
                    error_type=type(exc).__name__,
                    error_message=str(exc)[:500],
                )
                await asyncio.sleep(consumer_idle_interval)

    consumers = [
        asyncio.create_task(
            _enrichment_consumer(index),
            name=f"radar-enrichment-consumer-{index}",
        )
        for index in range(worker_count)
    ]
    try:
        while True:
            try:
                lock = getattr(app_instance.state, "radar_sync_lock", None)
                if lock is None:
                    raise RuntimeError("radar sync lock is not initialized")
                async with lock:
                    content_recovery = await recover_content_pending_candidates(
                        app_instance.state.db_pool,
                    )
                    scored = await score_missing_candidates(
                        app_instance.state.db_pool,
                        limit=limit,
                    )
                async with stats_lock:
                    enriched = stats["enriched"]
                    stats["enriched"] = 0
                log.info(
                    "ai-engine.llm_recovery.completed",
                    interval_seconds=interval,
                    limit=limit,
                    scored=scored,
                    enriched=enriched + content_recovery.enriched,
                    content_recovery=content_recovery.to_dict(),
                    rescored=0,
                    enrichment_workers=worker_count,
                )
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                log.warning(
                    "ai-engine.llm_recovery.failed",
                    error_type=type(exc).__name__,
                    error_message=str(exc)[:500],
                    interval_seconds=interval,
                )
            try:
                await asyncio.sleep(interval)
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                log.warning(
                    "ai-engine.llm_recovery.sleep_failed",
                    error_type=type(exc).__name__,
                )
    finally:
        for consumer in consumers:
            consumer.cancel()
        await asyncio.gather(*consumers, return_exceptions=True)


async def render_review_loop(app_instance: FastAPI) -> None:
    """Run real-browser review after content review queues an enriched row."""
    from ai_engine.radar.render_review_worker import render_review_loop as run_loop

    await run_loop(app_instance.state.db_pool)


async def review_reconciliation_loop(app_instance: FastAPI) -> None:
    """Converge persisted high-value radar review state after restarts."""
    from ai_engine.radar.review_reconciliation import review_reconciliation_loop as run_loop

    await run_loop(app_instance.state.db_pool)


async def evidence_reconciliation_loop(app_instance: FastAPI) -> None:
    """Finish claim-scoped evidence handoffs after the browser is gone."""
    from ai_engine.evidence_reconciliation import reconciliation_loop

    await reconciliation_loop(app_instance.state.db_pool, wakeups=app_instance.state.worker_wakeups)


async def submission_worker_loop(app_instance: FastAPI) -> None:
    """Consume radar_submissions state transitions with isolated failure recovery."""
    from ai_engine.radar.submission_worker import run_submission_worker

    log = structlog.get_logger("ai_engine.radar.submission")
    while True:
        try:
            processed = await run_submission_worker(
                app_instance.state.db_pool,
                max_iterations=settings.workers.submission_worker_iterations,
            )
            if processed == 0:
                await app_instance.state.worker_wakeups.wait("submission")
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            log.warning(
                "ai-engine.radar.submission.loop_failed",
                error_type=type(exc).__name__,
            )
            await app_instance.state.worker_wakeups.wait("submission")


async def topic_synthesis_loop(app_instance: FastAPI) -> None:
    """Run hash-gated topic AI synthesis every 5 minutes by default."""
    from ai_engine.radar.topic_synthesis_v2 import run_topic_synthesis_v2

    log = structlog.get_logger("ai_engine.radar.topic_synth")
    interval = settings.workers.topic_synthesis_interval_seconds
    while True:
        try:
            await asyncio.sleep(interval)
            await run_topic_synthesis_v2(app_instance.state.db_pool)
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            log.warning(
                "ai-engine.radar.topic_synth.loop_failed",
                error_type=type(exc).__name__,
            )
            await asyncio.sleep(interval)


async def topic_issue_loop(app_instance: FastAPI) -> None:
    """Periodically cluster eligible candidates into TopicIssue."""
    from ai_engine.radar.topic_issue_worker import run_topic_issue_worker

    log = structlog.get_logger("ai_engine.radar.topic_issue")
    interval = settings.workers.topic_issue_interval_seconds
    while True:
        try:
            await asyncio.sleep(interval)
            result = await run_topic_issue_worker(app_instance.state.db_pool)
            log.info("ai-engine.radar.topic_issue.done", **result)
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            log.warning(
                "ai-engine.radar.topic_issue.loop_failed",
                error_type=type(exc).__name__,
            )
            await asyncio.sleep(interval)


async def topic_proposal_loop(app_instance: FastAPI) -> None:
    """Daily topic proposal generation for Admin review only."""
    from ai_engine.radar.topic_proposal_worker import run_topic_proposal_generation

    log = structlog.get_logger("ai_engine.radar.topic_proposals")
    schedule = settings.workers.topic_proposal_cron_time
    tz = ZoneInfo("Asia/Shanghai")
    while True:
        try:
            await asyncio.sleep(seconds_until_next_radar_window(schedule, tz))
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            log.warning(
                "ai-engine.radar.topic_proposals.schedule_failed",
                error_type=type(exc).__name__,
            )
            await asyncio.sleep(3600.0)
            continue
        try:
            result = await run_topic_proposal_generation(app_instance.state.db_pool)
            log.info("ai-engine.radar.topic_proposals.done", **result)
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            log.warning(
                "ai-engine.radar.topic_proposals.run_failed",
                error_type=type(exc).__name__,
            )


def build_worker_specs(
    app_instance: FastAPI,
    *,
    run_ai_job_once: Callable[[JobStore, Any, str], Awaitable[Any]],
    review_one_item: Callable[[JobStore, ReviewWorkItem], Awaitable[None]],
    enrichment_enabled: bool | None = None,
    share_submission_worker_loop: Callable[[FastAPI], Coroutine[Any, Any, None]] | None = None,
) -> list[WorkerSpec]:
    """Build the full declarative list of background worker specs."""
    from ai_engine.personal_knowledge_index import (
        personal_knowledge_index_enabled,
        personal_knowledge_index_worker_loop,
    )
    from ai_engine.radar.runtime_flags import radar_enrichment_enabled

    share_loop = share_submission_worker_loop or globals()["share_submission_worker_loop"]
    enrich_active = radar_enrichment_enabled() if enrichment_enabled is None else enrichment_enabled
    w = settings.workers
    specs: list[WorkerSpec] = [
        WorkerSpec(
            name="lease-reaper",
            enabled=lambda: True,
            runner=lambda: unified_reaper_loop(app_instance),
        ),
        WorkerSpec(
            name="share-submission-worker",
            enabled=lambda: w.share_worker_enabled,
            runner=lambda: share_loop(app_instance),
        ),
        WorkerSpec(
            name="ai-job-worker",
            enabled=lambda: w.ai_job_worker_enabled,
            runner=lambda: ai_job_worker_loop(app_instance, run_ai_job_once=run_ai_job_once),
        ),
        WorkerSpec(
            name="fact-review-worker",
            enabled=lambda: w.fact_review_worker_enabled,
            runner=lambda: fact_review_worker_loop(app_instance, review_one_item=review_one_item),
        ),
        WorkerSpec(
            name="evidence-reconciliation-worker",
            enabled=lambda: w.evidence_reconciliation_enabled,
            runner=lambda: evidence_reconciliation_loop(app_instance),
        ),
        WorkerSpec(
            name="content-import-worker",
            enabled=lambda: w.import_worker_enabled,
            runner=lambda: import_worker_loop(app_instance),
        ),
        WorkerSpec(
            name="radar-sync-cron",
            enabled=lambda: w.radar_sync_cron_enabled,
            runner=lambda: radar_sync_loop(app_instance),
        ),
        WorkerSpec(
            name="radar-enrichment-recovery",
            enabled=lambda: enrich_active and w.radar_enrichment_recovery_enabled,
            runner=lambda: enrichment_recovery_loop(app_instance),
            legacy_enrichment_only=True,
        ),
        WorkerSpec(
            name="llm-recovery",
            enabled=lambda: enrich_active and w.llm_recovery_enabled,
            runner=lambda: llm_recovery_loop(app_instance),
            legacy_enrichment_only=True,
        ),
        WorkerSpec(
            name="radar-render-review",
            enabled=lambda: enrich_active and w.radar_render_review_enabled,
            runner=lambda: render_review_loop(app_instance),
            legacy_enrichment_only=True,
        ),
        WorkerSpec(
            name="radar-review-reconciliation",
            enabled=lambda: enrich_active and w.radar_review_reconciliation_enabled,
            runner=lambda: review_reconciliation_loop(app_instance),
            legacy_enrichment_only=True,
        ),
        WorkerSpec(
            name="radar-submission-worker",
            enabled=lambda: w.submission_worker_enabled,
            runner=lambda: submission_worker_loop(app_instance),
        ),
        WorkerSpec(
            name="radar-topic-proposals",
            enabled=lambda: w.topic_proposal_enabled,
            runner=lambda: topic_proposal_loop(app_instance),
        ),
        WorkerSpec(
            name="radar-topic-synthesis",
            enabled=lambda: w.topic_synthesis_enabled,
            runner=lambda: topic_synthesis_loop(app_instance),
        ),
        WorkerSpec(
            name="radar-topic-issues",
            enabled=lambda: w.topic_issue_enabled,
            runner=lambda: topic_issue_loop(app_instance),
        ),
        WorkerSpec(
            name="personal-knowledge-index-worker",
            enabled=personal_knowledge_index_enabled,
            runner=lambda: personal_knowledge_index_worker_loop(app_instance.state.db_pool),
        ),
    ]
    return specs


def start_background_workers(specs: Sequence[WorkerSpec]) -> list[asyncio.Task[None]]:
    """Spawn asyncio tasks for every enabled worker spec."""
    tasks: list[asyncio.Task[None]] = []
    for spec in specs:
        if spec.enabled():
            tasks.append(asyncio.create_task(spec.runner(), name=spec.name))
    return tasks


async def stop_background_workers(tasks: Sequence[asyncio.Task[None]]) -> None:
    """Cancel and await all worker tasks, isolating per-worker shutdown failures."""
    if not tasks:
        return
    for task in tasks:
        task.cancel()
    outcomes = await asyncio.gather(*tasks, return_exceptions=True)
    log = structlog.get_logger("ai_engine.server")
    for task, outcome in zip(tasks, outcomes, strict=True):
        if isinstance(outcome, Exception):
            log.warning(
                "ai-engine.worker.shutdown_failed",
                worker=task.get_name(),
                error_type=type(outcome).__name__,
            )
