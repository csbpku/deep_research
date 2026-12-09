"""Best-effort persisted audit records for individual LLM attempts."""

from __future__ import annotations

import logging
import asyncio
from collections.abc import Sequence
import os
import uuid
from dataclasses import dataclass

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


async def _insert_batch(connection: psycopg.AsyncConnection, rows: Sequence[tuple[object, ...]]) -> None:
    query = (
        _INSERT_HEADER + "VALUES " + ",".join(_INSERT_VALUES for _ in rows) + ' ON CONFLICT ("id") DO NOTHING'
    )
    await connection.execute(query, tuple(value for row in rows for value in row))
    await connection.commit()


class UsageAuditWriter:
    """Bounded asynchronous batches; accepted rows drain before the pool closes.

    Queue saturation applies backpressure, never unbounded memory or silent
    dropping. Stable event ids make retries safe even after an uncertain commit.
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
        self._queue: asyncio.Queue[tuple[object, ...] | None] = asyncio.Queue(maxsize=max(1, capacity))
        self._task: asyncio.Task[None] | None = None
        self._closing = False
        self._enqueue_lock = asyncio.Lock()
        self.pending = 0

    async def start(self) -> None:
        if self._task is None:
            self._task = asyncio.create_task(self._run(), name="llm-usage-audit-writer")

    async def enqueue(self, row: tuple[object, ...]) -> None:
        # Serialize acceptance with the shutdown sentinel, including producers
        # blocked by capacity. No accepted row may land behind that sentinel.
        async with self._enqueue_lock:
            if not self._closing:
                await self.start()
                await self._queue.put(row)
                self.pending += 1
                return
        async with self.pool.connection() as connection:
            await _insert_batch(connection, [row])

    async def _run(self) -> None:
        while True:
            first = await self._queue.get()
            if first is None:
                self._queue.task_done()
                return
            batch = [first]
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
            retry = 0
            while True:
                try:
                    async with self.pool.connection() as connection:
                        await _insert_batch(connection, batch)
                    break
                except Exception as exc:
                    logger.warning(
                        "ai-engine.llm.usage_audit_retry",
                        extra={
                            "error_type": type(exc).__name__,
                            "batch_size": len(batch),
                        },
                    )
                    await asyncio.sleep(min(2.0, 0.05 * 2 ** min(retry, 6)))
                    retry += 1
            self.pending -= len(batch)
            for _ in batch:
                self._queue.task_done()
            if finish:
                return

    async def close(self) -> None:
        async with self._enqueue_lock:
            if self._task is None:
                return
            if not self._closing:
                self._closing = True
                await self._queue.put(None)
        await self._queue.join()
        await self._task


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
