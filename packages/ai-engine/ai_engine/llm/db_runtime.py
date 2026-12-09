"""Application pool binding shared by durable budgets and usage auditing.

ASGI request tasks bind explicitly; lifespan-created workers inherit the binding.
Standalone tools retain their existing owned-connection lifecycle when no app
pool exists. No audit buffer is ever consulted by the quota gate.
"""

from __future__ import annotations

import contextvars
import os
from collections.abc import AsyncIterator, Callable, Iterator
from contextlib import asynccontextmanager, contextmanager
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

import psycopg
from psycopg_pool import AsyncConnectionPool

if TYPE_CHECKING:
    from ai_engine.llm.usage_audit import UsageAuditWriter


@dataclass(frozen=True)
class LlmDbRuntime:
    pool: AsyncConnectionPool
    audit_writer: UsageAuditWriter


_runtime: contextvars.ContextVar[LlmDbRuntime | None] = contextvars.ContextVar("llm_db_runtime", default=None)


def current_llm_runtime() -> LlmDbRuntime | None:
    return _runtime.get()


def install_llm_runtime(runtime: LlmDbRuntime) -> Callable[[], None]:
    token = _runtime.set(runtime)
    return lambda: _runtime.reset(token)


@contextmanager
def bind_llm_runtime(runtime: LlmDbRuntime | None) -> Iterator[None]:
    token = _runtime.set(runtime)
    try:
        yield
    finally:
        _runtime.reset(token)


@asynccontextmanager
async def llm_connection() -> AsyncIterator[psycopg.AsyncConnection[Any]]:
    runtime = current_llm_runtime()
    if runtime is not None:
        async with runtime.pool.connection() as connection:
            yield connection
    else:
        # A short CLI has no app.state/lifespan. Preserve its old explicit
        # connection cleanup rather than leaking a process-global async pool.
        dsn = os.environ.get("DATABASE_URL")
        if not dsn:
            raise RuntimeError("DATABASE_URL is missing")
        async with await psycopg.AsyncConnection.connect(dsn) as connection:
            yield connection
