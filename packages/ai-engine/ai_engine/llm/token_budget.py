"""Atomic token reservations for configurable per-user and platform budgets."""

from __future__ import annotations

import contextvars
import asyncio
import json
import logging
import os
import uuid
from contextlib import asynccontextmanager, contextmanager
from dataclasses import dataclass, field
from typing import AsyncIterator, Iterator

import psycopg

from ai_engine.text_chunking import count_text_tokens
from ai_engine.llm.db_runtime import llm_connection

logger = logging.getLogger("ai_engine.llm.token_budget")
_budget_user_id: contextvars.ContextVar[str | None] = contextvars.ContextVar(
    "llm_budget_user_id", default=None
)
_budget_task: contextvars.ContextVar["TokenBudgetTask | None"] = contextvars.ContextVar(
    "llm_budget_task", default=None
)


@dataclass(frozen=True, slots=True)
class TokenBudgetSettings:
    user_limit: int
    user_period_days: int
    platform_daily_limit: int
    reservation_ttl_seconds: int

    @property
    def enabled(self) -> bool:
        return self.user_limit > 0 or self.platform_daily_limit > 0


@dataclass(frozen=True, slots=True)
class TokenReservation:
    id: str
    reserved_tokens: int


@dataclass(slots=True)
class TokenBudgetTask:
    reservation: TokenReservation | None
    actual_tokens: int = 0
    operation: str = ""
    estimated_tokens: int = 0
    user_id: str | None = None
    _checked: bool = True
    _lock: asyncio.Lock = field(default_factory=asyncio.Lock)

    async def ensure_reserved(self) -> None:
        if self._checked:
            return
        async with self._lock:
            if not self._checked:
                self.reservation = await reserve_llm_tokens(
                    operation=self.operation,
                    requested_tokens=self.estimated_tokens,
                    user_id=self.user_id,
                )
                self._checked = True

    def record(self, input_tokens: int, output_tokens: int) -> None:
        self.actual_tokens += max(0, input_tokens) + max(0, output_tokens)


class TokenBudgetError(RuntimeError):
    """Base class for fail-closed budget errors."""


class TokenBudgetExceeded(TokenBudgetError):
    status_code = 429

    def __init__(self, *, scope: str, used: int, limit: int, requested: int) -> None:
        self.scope = scope
        self.used = used
        self.limit = limit
        self.requested = requested
        label = "个人周期" if scope == "user" else "平台今日"
        super().__init__(f"{label}模型 token 额度不足，已暂停新的模型调用")

    def details(self) -> dict[str, int | str]:
        return {
            "scope": self.scope,
            "used": self.used,
            "limit": self.limit,
            "requested": self.requested,
        }


class TokenBudgetUnavailable(TokenBudgetError):
    """Raised when an enabled budget cannot be checked or recorded."""


def token_budget_settings() -> TokenBudgetSettings:
    def read_int(name: str, default: int, *, minimum: int = 0) -> int:
        raw = os.environ.get(name)
        if raw is None or not raw.strip():
            return default
        try:
            value = int(raw)
        except ValueError as exc:
            raise ValueError(f"{name} must be an integer") from exc
        if value < minimum:
            raise ValueError(f"{name} must be >= {minimum}")
        return value

    return TokenBudgetSettings(
        user_limit=read_int("LLM_TOKEN_BUDGET_USER_LIMIT", 0),
        user_period_days=read_int("LLM_TOKEN_BUDGET_USER_PERIOD_DAYS", 30, minimum=1),
        platform_daily_limit=read_int("LLM_TOKEN_BUDGET_PLATFORM_DAILY_LIMIT", 0),
        reservation_ttl_seconds=read_int("LLM_TOKEN_BUDGET_RESERVATION_TTL_SECONDS", 3600, minimum=30),
    )


def estimate_call_tokens(*, user_prompt: str, system_prompt: str | None, max_output_tokens: int) -> int:
    prompt_tokens = count_text_tokens(user_prompt)
    if system_prompt:
        prompt_tokens += count_text_tokens(system_prompt)
    return max(1, prompt_tokens + max(0, max_output_tokens))


@contextmanager
def bind_budget_user(user_id: str | None) -> Iterator[None]:
    """Bind a trusted authenticated user to model calls in this async context."""
    token = _budget_user_id.set(str(user_id) if user_id else None)
    try:
        yield
    finally:
        _budget_user_id.reset(token)


def current_budget_user() -> str | None:
    return _budget_user_id.get()


def current_budget_task() -> TokenBudgetTask | None:
    return _budget_task.get()


@asynccontextmanager
async def reserve_llm_token_task(
    *,
    operation: str,
    estimated_tokens: int,
    user_id: str | None = None,
    lazy: bool = False,
) -> AsyncIterator[TokenBudgetTask]:
    """Reserve a complete multi-call task before its first model request."""
    if _budget_task.get() is not None:
        raise RuntimeError("nested token-budget tasks are not supported")
    task = TokenBudgetTask(
        reservation=None,
        operation=operation,
        estimated_tokens=max(0, estimated_tokens),
        user_id=user_id,
        _checked=False,
    )
    if not lazy:
        await task.ensure_reserved()
    token = _budget_task.set(task)
    try:
        yield task
    finally:
        try:
            if task.reservation is not None:
                if task.actual_tokens:
                    await settle_llm_tokens(task.reservation, task.actual_tokens)
                else:
                    await release_llm_tokens(task.reservation)
        finally:
            _budget_task.reset(token)


async def reserve_llm_tokens(
    *, operation: str, requested_tokens: int, user_id: str | None = None
) -> TokenReservation | None:
    """Atomically hold estimated input plus maximum output before a model call.

    A zero limit disables that scope. When either scope is enabled, a missing
    database or ledger table is an error rather than a quota bypass.
    """
    settings = token_budget_settings()
    if not settings.enabled:
        return None
    dsn = os.environ.get("DATABASE_URL")
    if not dsn:
        raise TokenBudgetUnavailable("token budget is enabled but DATABASE_URL is missing")

    identity = user_id if user_id is not None else current_budget_user()
    if identity is not None:
        try:
            identity = str(uuid.UUID(identity))
        except ValueError as exc:
            if settings.user_limit > 0:
                raise TokenBudgetUnavailable("token budget user identity is not a UUID") from exc
            identity = None
    reservation_id = str(uuid.uuid4())
    try:
        await _budget_statement(
            "SELECT reserve_llm_budget(%s::uuid,%s::uuid,%s,%s,%s,%s,%s,%s)",
            (
                reservation_id,
                identity,
                operation[:120],
                requested_tokens,
                settings.user_limit,
                settings.user_period_days,
                settings.platform_daily_limit,
                settings.reservation_ttl_seconds,
            ),
        )
        return TokenReservation(reservation_id, requested_tokens)
    except psycopg.Error as exc:
        if exc.sqlstate == "P0429":
            try:
                details = json.loads(exc.diag.message_primary or "")
                raise TokenBudgetExceeded(
                    scope=details["scope"],
                    used=int(details["used"]),
                    limit=int(details["limit"]),
                    requested=int(details["requested"]),
                ) from exc
            except (KeyError, TypeError, ValueError):
                pass
        logger.exception("llm.token_budget.reserve_failed")
        raise TokenBudgetUnavailable("token budget could not be checked") from exc
    except TokenBudgetError:
        raise
    except Exception as exc:
        logger.exception("llm.token_budget.reserve_failed")
        raise TokenBudgetUnavailable("token budget could not be checked") from exc


async def _budget_statement(query: str, params: tuple[object, ...]) -> None:
    # Every attempt is a complete PostgreSQL transaction. Deadlock/serialization
    # victims may retry; unavailable databases never authorize a model call.
    for attempt in range(3):
        try:
            async with llm_connection() as connection:
                async with connection.transaction():
                    await connection.execute(query, params)
            return
        except psycopg.Error as exc:
            if exc.sqlstate not in ("40001", "40P01") or attempt == 2:
                raise
            await asyncio.sleep(0.005 * (attempt + 1))


async def settle_llm_tokens(reservation: TokenReservation, actual_tokens: int) -> None:
    await _finish_reservation(reservation, status="settled", actual_tokens=max(0, actual_tokens))


async def release_llm_tokens(reservation: TokenReservation) -> None:
    await _finish_reservation(reservation, status="released", actual_tokens=None)


async def _finish_reservation(
    reservation: TokenReservation, *, status: str, actual_tokens: int | None
) -> None:
    try:
        dsn = os.environ.get("DATABASE_URL")
        if not dsn:
            raise TokenBudgetUnavailable("DATABASE_URL disappeared before reservation settlement")
        await _budget_statement(
            'UPDATE "llm_token_budget_events" SET "status" = %s, '
            '"actualTokens" = %s, "settledAt" = now() '
            "WHERE \"id\" = %s AND \"status\" IN ('reserved', 'released')",
            (status, actual_tokens, reservation.id),
        )
        if status == "settled" and actual_tokens is not None and actual_tokens > reservation.reserved_tokens:
            logger.warning(
                "llm.token_budget.actual_exceeded_reservation",
                extra={
                    "reservation_id": reservation.id,
                    "reserved_tokens": reservation.reserved_tokens,
                    "actual_tokens": actual_tokens,
                },
            )
    except TokenBudgetUnavailable:
        raise
    except Exception as exc:
        logger.exception("llm.token_budget.settlement_failed")
        raise TokenBudgetUnavailable("token budget reservation could not be settled") from exc
