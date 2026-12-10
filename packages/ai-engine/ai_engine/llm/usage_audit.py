"""Best-effort persisted audit records for individual LLM attempts."""

from __future__ import annotations

import logging
import json
import asyncio
from collections.abc import Mapping, Sequence
import os
import uuid
from dataclasses import dataclass
from math import isfinite
from typing import Any

import psycopg
from psycopg_pool import AsyncConnectionPool

from ai_engine.llm.token_budget import current_budget_user
from ai_engine.llm.db_runtime import current_llm_runtime, llm_connection

logger = logging.getLogger("ai_engine.llm.usage_audit")


@dataclass(slots=True, frozen=True)
class LlmUsageAttempt:
    operation: str
    provider: str
    requested_model: str
    request_id: str | None = None
    # Cost attribution. When omitted, record_llm_usage falls back to the
    # authenticated requester bound by bind_budget_user for this async context.
    user_id: str | None = None
    actual_model: str | None = None
    fallback_model: str | None = None
    used_fallback: bool = False
    status: str = "succeeded"
    error_kind: str | None = None
    error_message: str | None = None
    input_tokens: int | None = None
    output_tokens: int | None = None
    cost_cents: int | None = None
    latency_ms: int | None = None
    primary_model: str | None = None
    fallback_reason: str | None = None
    attempt_count: int = 1
    final_model: str | None = None
    degraded: bool = False
    endpoint: str | None = None
    circuit_state: str | None = None


def _resolve_user_id(explicit: str | None) -> str | None:
    """Return a canonical UUID string, or None when the value is not usable.

    The AI engine also serves fixtures and internal jobs whose requester is a
    placeholder rather than a real ``users`` row. Attribution is a nice-to-have,
    so an unusable id degrades to NULL instead of failing the audit write.
    """
    candidate = explicit if explicit is not None else current_budget_user()
    if not candidate:
        return None
    try:
        return str(uuid.UUID(str(candidate)))
    except (AttributeError, TypeError, ValueError):
        logger.warning("ai-engine.llm.usage_audit_invalid_user_id")
        return None


_INSERT_HEADER = 'INSERT INTO "llm_usage_events" ("id", "userId", "operation", "requestId", "provider", "requestedModel", "actualModel", "fallbackModel", "usedFallback", "status", "errorKind", "errorMessage", "inputTokens", "outputTokens", "costCents", "latencyMs", "primaryModel", "fallbackReason", "attemptCount", "finalModel", "degraded", "endpoint", "circuitState") '
_INSERT_VALUES = '(%s::uuid, (SELECT "id" FROM "users" WHERE "id" = %s::uuid), %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)'


def _attempt_values(attempt: LlmUsageAttempt) -> tuple[object, ...]:
    return (
        str(uuid.uuid4()),
        _resolve_user_id(attempt.user_id),
        attempt.operation[:120],
        attempt.request_id[:128] if attempt.request_id else None,
        attempt.provider[:32],
        attempt.requested_model[:160],
        attempt.actual_model[:160] if attempt.actual_model else None,
        attempt.fallback_model[:160] if attempt.fallback_model else None,
        attempt.used_fallback,
        attempt.status[:16],
        attempt.error_kind[:64] if attempt.error_kind else None,
        attempt.error_message[:500] if attempt.error_message else None,
        attempt.input_tokens,
        attempt.output_tokens,
        attempt.cost_cents,
        attempt.latency_ms,
        attempt.primary_model[:160] if attempt.primary_model else None,
        attempt.fallback_reason[:120] if attempt.fallback_reason else None,
        attempt.attempt_count,
        attempt.final_model[:160] if attempt.final_model else None,
        attempt.degraded,
        attempt.endpoint[:300] if attempt.endpoint else None,
        attempt.circuit_state[:16] if attempt.circuit_state else None,
    )


async def _insert_batch(connection: psycopg.AsyncConnection[Any], rows: Sequence[tuple[object, ...]]) -> None:
    job_ids: set[str] = set()
    for row in rows:
        try:
            job_ids.add(str(uuid.UUID(str(row[3]))))
        except (ValueError, TypeError, AttributeError):
            pass
    if job_ids:
        # Serialize only the affected jobs, in stable order, before inserting
        # events. A second process then sees committed events in its following
        # statement snapshot; concurrent audit batches cannot lose totals.
        cursor = await connection.execute(
            'SELECT "id" FROM "ai_research_jobs" WHERE "id" = ANY(%s::uuid[]) '
            'ORDER BY "id" FOR UPDATE', (sorted(job_ids),),
        )
        matches = await cursor.fetchall()
        job_ids = {str(row["id"] if isinstance(row, Mapping) else row[0]) for row in matches}
    query = (
        _INSERT_HEADER + "VALUES " + ",".join(_INSERT_VALUES for _ in rows) + ' ON CONFLICT ("id") DO NOTHING'
    )
    await connection.execute(query, tuple(value for row in rows for value in row))
    if job_ids:
        await connection.execute(
            '''
            UPDATE "ai_research_jobs" j
            SET "tokenInputTotal" = GREATEST(j."tokenInputTotal", u.input_tokens),
                "tokenOutputTotal" = GREATEST(j."tokenOutputTotal", u.output_tokens)
            FROM (
                SELECT "requestId", COALESCE(SUM("inputTokens"), 0)::int AS input_tokens,
                       COALESCE(SUM("outputTokens"), 0)::int AS output_tokens
                FROM "llm_usage_events" WHERE "requestId" = ANY(%s::text[])
                GROUP BY "requestId"
            ) u
            WHERE j."id"::text = u."requestId"
            ''',
            (sorted(job_ids),),
        )
    await connection.commit()


def _audit_warning(event: str, **fields: object) -> None:
    # Plain uvicorn/CLI logging formatters omit LogRecord extras. Keep a JSON
    # message as well, so drop counts and reasons survive the default handler.
    details = {"event": event, **fields}
    logger.warning(json.dumps(details), extra=details)


class UsageAuditWriter:
    """Nonblocking best-effort batches with a bounded shutdown deadline.

    One queue slot is reserved for the close sentinel. Admission and closure
    have no suspension points, so a full queue cannot block LLMs or shutdown.
    Stable event ids make transient retries safe after an uncertain commit.
    """

    def __init__(
        self,
        pool: AsyncConnectionPool,
        *,
        batch_size: int = 64,
        capacity: int = 2048,
        flush_seconds: float = 0.05,
    ) -> None:
        self.pool = pool
        self.batch_size = max(1, batch_size)
        self.flush_seconds = max(0.0, flush_seconds)
        self._capacity = max(1, capacity)
        self._queue: asyncio.Queue[tuple[object, ...] | None] = asyncio.Queue(maxsize=self._capacity + 1)
        self._task: asyncio.Task[None] | None = None
        self._closing = False
        self._aborted = False
        self._inflight = 0
        self.pending = 0
        self.dropped = 0

    def _ensure_started(self) -> None:
        if self._task is None and not self._closing:
            self._task = asyncio.create_task(self._run(), name="llm-usage-audit-writer")

    async def start(self) -> None:
        self._ensure_started()

    def _drop(self, reason: str, count: int = 1, error: Exception | None = None) -> None:
        self.dropped += count
        _audit_warning(
            "ai-engine.llm.usage_audit_dropped",
            reason=reason,
            dropped_count=count,
            dropped_total=self.dropped,
            pending_count=self.pending,
            error_type=type(error).__name__ if error is not None else None,
            sqlstate=getattr(error, "sqlstate", None),
        )

    async def enqueue(self, row: tuple[object, ...]) -> None:
        # No awaits: close cannot interleave acceptance with its sentinel.
        if self._closing:
            self._drop("closed")
            return
        self._ensure_started()
        if self._queue.qsize() >= self._capacity:
            self._drop("queue_full")
            return
        self._queue.put_nowait(row)
        self.pending += 1

    def _complete(self, count: int) -> None:
        self.pending -= count
        self._inflight -= count
        for _ in range(count):
            self._queue.task_done()

    async def _write_with_retry(self, rows: Sequence[tuple[object, ...]]) -> bool:
        retry = 0
        while not self._aborted:
            try:
                async with self.pool.connection() as connection:
                    await _insert_batch(connection, rows)
                return not self._aborted
            except (psycopg.DataError, psycopg.IntegrityError):
                # The pool context has rolled back the failed transaction.
                raise
            except Exception as exc:
                if self._aborted:
                    return False
                _audit_warning(
                    "ai-engine.llm.usage_audit_retry",
                    error_type=type(exc).__name__, batch_size=len(rows),
                )
                await asyncio.sleep(min(2.0, 0.05 * 2 ** min(retry, 6)))
                retry += 1
        return False

    async def _flush(self, rows: Sequence[tuple[object, ...]]) -> None:
        try:
            if await self._write_with_retry(rows):
                self._complete(len(rows))
        except (psycopg.DataError, psycopg.IntegrityError) as exc:
            if self._aborted:
                return
            if len(rows) == 1:
                self._complete(1)
                self._drop("invalid_row", error=exc)
                return
            _audit_warning(
                "ai-engine.llm.usage_audit_batch_rejected",
                error_type=type(exc).__name__, sqlstate=exc.sqlstate, batch_size=len(rows),
            )
            # Depth is at most two. Each row gets a separate transaction;
            # valid neighbours survive a bad row, while outages still retry.
            for row in rows:
                if self._aborted:
                    return
                await self._flush([row])

    async def _run(self) -> None:
        while not self._aborted:
            first = await self._queue.get()
            if first is None:
                self._queue.task_done()
                return
            batch = [first]
            self._inflight += 1
            finish = False
            # Only an active batch uses a timer; an idle writer awaits the queue.
            await asyncio.sleep(self.flush_seconds)
            while len(batch) < self.batch_size:
                try:
                    row = self._queue.get_nowait()
                except asyncio.QueueEmpty:
                    break
                if row is None:
                    self._queue.task_done()
                    finish = True
                    break
                batch.append(row)
                self._inflight += 1
            await self._flush(batch)
            if finish:
                return

    def _abandon(self, reason: str, error: Exception | None = None) -> None:
        if self._aborted:
            return
        self._aborted = True
        if self._task is not None:
            self._task.cancel()
        # Count unconfirmed rows conservatively: an interrupted commit may
        # already have persisted a row. Never log the actual audit contents.
        unflushed = self.pending
        self._complete(self._inflight)
        while True:
            try:
                row = self._queue.get_nowait()
            except asyncio.QueueEmpty:
                break
            if row is not None:
                self.pending -= 1
            self._queue.task_done()
        self._drop(reason, count=unflushed, error=error)

    async def close(self, timeout_seconds: float = 10.0) -> None:
        """Drain accepted rows, or cancel retries at the configured deadline."""
        if not isfinite(timeout_seconds) or timeout_seconds < 0:
            raise ValueError("audit drain timeout must be finite and nonnegative")
        if not self._closing:
            self._closing = True
            if self._task is not None:
                # Admission never consumes this reserved control slot.
                self._queue.put_nowait(None)
        task = self._task
        if task is None:
            return
        try:
            done, _ = await asyncio.wait({task}, timeout=timeout_seconds)
        except asyncio.CancelledError:
            self._abandon("shutdown_cancelled")
            raise
        if task in done:
            try:
                task.result()
            except asyncio.CancelledError:
                self._abandon("writer_cancelled")
            except Exception as exc:
                self._abandon("writer_failed", error=exc)
            return
        self._abandon("shutdown_timeout")
        # Unlike wait_for/gather, do not wait indefinitely for a driver's
        # cancellation/rollback cleanup after the deadline. Yield once so
        # cooperative connection/retry waits can release their resources.
        await asyncio.wait({task}, timeout=0)


async def record_llm_usage(attempt: LlmUsageAttempt) -> None:
    """Capture attribution now; buffer only audit, never quota reservations."""
    if os.environ.get("LLM_USAGE_AUDIT_ENABLED", "true").lower() == "false" or not os.environ.get(
        "DATABASE_URL"
    ):
        return
    row = _attempt_values(attempt)
    try:
        runtime = current_llm_runtime()
        if runtime is not None:
            await runtime.audit_writer.enqueue(row)
        else:
            # Standalone CLI callers have no service lifespan: keep their audit
            # durable before returning and close the owned connection normally.
            async with llm_connection() as connection:
                await _insert_batch(connection, [row])
    except Exception as exc:
        logger.warning("ai-engine.llm.usage_audit_failed", extra={"error_type": type(exc).__name__})


async def record_llm_degraded(
    *,
    operation: str,
    primary_model: str,
    reason: str,
    request_id: str | None = None,
    error_kind: str | None = None,
) -> None:
    """Record a degraded result after scoring cannot produce a valid LLM result."""
    provider, separator, model = primary_model.partition(":")
    await record_llm_usage(
        LlmUsageAttempt(
            operation=operation,
            request_id=request_id,
            provider=provider or "unknown",
            requested_model=model if separator else primary_model,
            primary_model=primary_model,
            fallback_reason=reason,
            error_kind=error_kind,
            final_model=None,
            degraded=True,
            status="degraded",
        )
    )
