from __future__ import annotations

from typing import cast
from unittest.mock import AsyncMock, Mock, patch

import pytest
from psycopg_pool import AsyncConnectionPool

from ai_engine.job_runner.db_store import IMPORT_TABLE, DbJobStore


@pytest.mark.asyncio
async def test_import_view_reuses_pool_without_closing_owner_pool(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("DATABASE_URL", raising=False)
    pool = Mock(spec=AsyncConnectionPool)
    pool.closed = False
    pool.close = AsyncMock()
    with patch("ai_engine.job_runner.db_store.AsyncConnectionPool") as constructor:
        store = DbJobStore(table_name=IMPORT_TABLE, pool=cast(AsyncConnectionPool, pool))
        await store.open()
        assert store.pool is pool
        constructor.assert_not_called()
        await store.close()
        pool.close.assert_not_awaited()
        assert not pool.closed
        await store.open()
        assert store.pool is pool


@pytest.mark.asyncio
async def test_shared_store_never_opens_a_closed_owner_pool() -> None:
    pool = Mock(spec=AsyncConnectionPool)
    pool.closed = True
    store = DbJobStore(table_name=IMPORT_TABLE, pool=cast(AsyncConnectionPool, pool))
    with pytest.raises(RuntimeError, match="opened by its owner"):
        await store.open()
