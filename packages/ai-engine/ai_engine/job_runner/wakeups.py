"""Loss-tolerant wakeups. PostgreSQL rows/leases remain the source of truth."""
from __future__ import annotations

import asyncio
import logging
from typing import Any, cast

import psycopg

logger = logging.getLogger(__name__)
QUEUES = ("ai", "review", "share", "import", "submission", "evidence", "reaper")


class WorkerWakeups:
    def __init__(self, dsn: str, *, sweep_seconds: float = 60.0, pool: Any = None, import_stale_seconds: int = 60) -> None:
        self.dsn = dsn
        self.pool = pool
        self.import_stale_seconds = import_stale_seconds
        self.sweep_seconds = sweep_seconds
        self.events = {name: asyncio.Event() for name in QUEUES}
        self.task: asyncio.Task[None] | None = None
        self.inspector: asyncio.Task[None] | None = None

    def sweep(self) -> None:
        for event in self.events.values():
            event.set()

    async def wait(self, queue: str) -> None:
        event = self.events[queue]
        if self.pool is None:
            try:
                await asyncio.wait_for(event.wait(), self.sweep_seconds)
            except TimeoutError:
                pass
        else:
            # A single process-level PG inspection supplies the 60s fallback
            # instead of six independent empty-claim transactions.
            await event.wait()
        # No await between observing and clearing: notifications during the
        # following sweep stay set, including notifications during COMMIT.
        event.clear()

    async def start(self) -> None:
        self.task = asyncio.create_task(self._listen(), name="pg-worker-wakeups")
        if self.pool is not None:
            self.inspector = asyncio.create_task(self._inspect_loop(), name="pg-queue-safety-sweep")

    async def close(self) -> None:
        for task in (self.task, self.inspector):
            if task:
                task.cancel()
        for task in (self.task, self.inspector):
            if task:
                try:
                    await task
                except asyncio.CancelledError:
                    pass

    async def inspect(self) -> None:
        """One snapshot inspects all durable queues; claiming still locks rows."""
        async with self.pool.connection() as conn:
            raw = await (await conn.execute('''SELECT
              EXISTS (SELECT 1 FROM ai_research_jobs WHERE status='queued'
                AND ("nextRetryAt" IS NULL OR "nextRetryAt"<=now())) AS ai,
              EXISTS (SELECT 1 FROM research_review_runs rr JOIN researches r ON r.id=rr."researchId"
                WHERE r.status IN ('draft','published') AND rr."executionStatus" IN ('queued','reviewing')
                AND (rr."executionStatus"='queued' OR rr."leaseExpiresAt"<now()
                  OR (rr."leaseExpiresAt" IS NULL AND (rr."startedAt" IS NULL
                    OR rr."startedAt"<now()-interval '10 minutes')))) AS review,
              EXISTS (SELECT 1 FROM share_submissions WHERE status='pending' AND "completedAt" IS NULL
                AND ("lockedBy" IS NULL OR "leaseExpiresAt"<now())) AS share,
              EXISTS (SELECT 1 FROM content_import_jobs WHERE status='queued'
                AND ("nextRetryAt" IS NULL OR "nextRetryAt"<=now())) AS "import",
              EXISTS (SELECT 1 FROM radar_submissions WHERE status IN ('type_detected','extracting','scoring')
                AND ("leaseExpiresAt" IS NULL OR "leaseExpiresAt"<now())
                AND ("nextRetryAt" IS NULL OR "nextRetryAt"<=now())) AS submission,
              EXISTS (SELECT 1 FROM research_evidence_tasks t JOIN ai_research_jobs j ON j.id=t."aiResearchJobId"
                WHERE t.status IN ('queued','researching','evidence_ready')
                AND j.status IN ('succeeded','partial','failed','cancelled')) AS evidence,
              (EXISTS (SELECT 1 FROM ai_research_jobs WHERE status='running' AND "leaseExpiresAt"<now())
               OR EXISTS (SELECT 1 FROM content_import_jobs WHERE status='running'
                 AND ("leaseExpiresAt"<now() OR "heartbeatAt"<now()-(%s*interval '1 second')))) AS reaper
            ''', (self.import_stale_seconds,))).fetchone()
        row = cast(dict[str, bool] | None, raw)
        if row:
            for name, event in self.events.items():
                if row.get(name):
                    event.set()

    async def _inspect_loop(self) -> None:
        while True:
            await asyncio.sleep(self.sweep_seconds)
            try:
                await self.inspect()
            except asyncio.CancelledError:
                raise
            except Exception:
                logger.warning("worker_safety_sweep.failed", exc_info=True)
                self.sweep()  # fail toward durable claims, never silently strand work

    async def _listen(self) -> None:
        delay = 0.25
        while True:
            try:
                # Never borrow a pool slot for LISTEN. LISTEN precedes the
                # reconnect sweep so commits cannot fall into a subscribe gap.
                async with await psycopg.AsyncConnection.connect(
                    self.dsn, autocommit=True, connect_timeout=5,
                    application_name="ai-worker-listener", keepalives=1,
                    keepalives_idle=30, keepalives_interval=10, keepalives_count=3,
                ) as conn:
                    await conn.execute("LISTEN ai_worker_wakeup")
                    self.sweep()
                    delay = 0.25
                    async for notification in conn.notifies():
                        event = self.events.get(notification.payload)
                        if event is not None:
                            event.set()
            except asyncio.CancelledError:
                raise
            except Exception:
                logger.warning("worker_listener.disconnected", exc_info=True)
                self.sweep()
                await asyncio.sleep(delay)
                delay = min(delay * 2, 5.0)
