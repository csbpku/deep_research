from __future__ import annotations

import asyncio
import json
import os
import time
from contextlib import asynccontextmanager
from typing import Any, AsyncIterator
from urllib.parse import urlsplit
from uuid import uuid4

import pytest
import psycopg
from psycopg.rows import dict_row
from psycopg_pool import AsyncConnectionPool

from ai_engine.llm import token_budget as budget
from ai_engine.llm import usage_audit as audit
from ai_engine.llm.db_runtime import LlmDbRuntime, bind_llm_runtime

DSN = os.environ.get('LLM_TEST_DATABASE_URL', '')
if DSN:
    parsed = urlsplit(DSN)
    if parsed.hostname != '127.0.0.1' or parsed.path != '/p02_budget_test':
        raise RuntimeError('LLM DB regressions require isolated localhost p02_budget_test')
pytestmark = [pytest.mark.requires_db, pytest.mark.skipif(not DSN, reason='isolated LLM DB required')]


@pytest.fixture
async def runtime(monkeypatch: pytest.MonkeyPatch) -> AsyncIterator[LlmDbRuntime]:
    monkeypatch.setenv('DATABASE_URL', DSN)
    monkeypatch.setenv('LLM_TOKEN_BUDGET_USER_LIMIT', '10000')
    monkeypatch.setenv('LLM_TOKEN_BUDGET_PLATFORM_DAILY_LIMIT', '10000')
    monkeypatch.setenv('LLM_TOKEN_BUDGET_USER_PERIOD_DAYS', '7')
    monkeypatch.setenv('LLM_USAGE_AUDIT_ENABLED', 'true')
    pool = AsyncConnectionPool(DSN, min_size=1, max_size=8, kwargs={'row_factory': dict_row}, open=False)
    await pool.open()
    await pool.wait()
    async with pool.connection() as connection:
        # This database is name/host guarded above and contains test records only.
        await connection.execute('TRUNCATE llm_budget_counter_entries,llm_budget_counters,llm_token_budget_events,llm_usage_events')
        await connection.execute("INSERT INTO llm_budget_counters(id) VALUES('platform_daily')")
        await connection.execute("SELECT llm_budget_initialize('platform_daily')")
    writer = audit.UsageAuditWriter(pool, flush_seconds=0.01)
    yield LlmDbRuntime(pool, writer)
    await writer.close()
    await pool.close()


async def user(runtime: LlmDbRuntime) -> str:
    async with runtime.pool.connection() as connection:
        row = await (await connection.execute(
            'INSERT INTO users(email,name,"updatedAt") VALUES(%s,%s,now()) RETURNING id',
            (uuid4().hex + '@e2e.local', 'Budget fixture'),
        )).fetchone()
        return str(row['id'])


async def reserve(uid: str | None, amount: int = 10) -> budget.TokenReservation:
    result = await budget.reserve_llm_tokens(operation='fixture.budget', requested_tokens=amount, user_id=uid)
    assert result is not None
    return result


async def assert_oracle(runtime: LlmDbRuntime) -> None:
    async with runtime.pool.connection() as connection:
        counters = await (await connection.execute('SELECT * FROM llm_budget_counters WHERE initialized')).fetchall()
        for counter in counters:
            actual = await (await connection.execute('SELECT llm_budget_refresh(%s,transaction_timestamp()) AS used', (counter['id'],))).fetchone()
            expected = await (await connection.execute('''
                SELECT COALESCE(SUM(CASE WHEN status='reserved' THEN "reservedTokens" ELSE COALESCE("actualTokens",0) END),0) AS used
                FROM llm_token_budget_events WHERE
                  (%s=0 OR "userId"=%s::uuid)
                  AND ((status='reserved' AND "expiresAt">transaction_timestamp())
                    OR (status='settled' AND "createdAt">=CASE WHEN %s>0 THEN transaction_timestamp()-%s*interval '24 hours'
                      ELSE date_trunc('day',transaction_timestamp() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' END))
            ''', (counter['period_days'], counter['user_id'], counter['period_days'], counter['period_days']))).fetchone()
            assert actual['used'] == expected['used']


async def test_atomic_user_limit_under_forty_simultaneous_reservations(runtime: LlmDbRuntime, monkeypatch: pytest.MonkeyPatch) -> None:
    uid = await user(runtime)
    monkeypatch.setenv('LLM_TOKEN_BUDGET_USER_LIMIT', '100')
    with bind_llm_runtime(runtime):
        results = await asyncio.gather(*(reserve(uid) for _ in range(40)), return_exceptions=True)
    assert sum(isinstance(result, budget.TokenReservation) for result in results) == 10
    assert sum(isinstance(result, budget.TokenBudgetExceeded) for result in results) == 30
    assert all(result.scope == 'user' for result in results if isinstance(result, budget.TokenBudgetExceeded))
    await assert_oracle(runtime)


async def test_atomic_platform_limit_across_users_and_user_error_priority(runtime: LlmDbRuntime, monkeypatch: pytest.MonkeyPatch) -> None:
    users = [await user(runtime) for _ in range(4)]
    monkeypatch.setenv('LLM_TOKEN_BUDGET_PLATFORM_DAILY_LIMIT', '100')
    with bind_llm_runtime(runtime):
        results = await asyncio.gather(*(reserve(users[i % 4]) for i in range(40)), return_exceptions=True)
        assert sum(isinstance(result, budget.TokenReservation) for result in results) == 10
        assert sum(isinstance(result, budget.TokenBudgetExceeded) for result in results) == 30
        assert all(result.scope == 'platform_daily' for result in results if isinstance(result, budget.TokenBudgetExceeded))
        # When both are full, retain the original personal-scope error priority.
        monkeypatch.setenv('LLM_TOKEN_BUDGET_USER_LIMIT', '1')
        with pytest.raises(budget.TokenBudgetExceeded) as error:
            await reserve(users[0], 1000)
        assert error.value.scope == 'user'
    await assert_oracle(runtime)


async def test_expiry_late_settlement_release_and_idempotency(runtime: LlmDbRuntime, monkeypatch: pytest.MonkeyPatch) -> None:
    uid = await user(runtime)
    monkeypatch.setenv('LLM_TOKEN_BUDGET_USER_LIMIT', '100')
    with bind_llm_runtime(runtime):
        expired = await reserve(uid, 60)
        async with runtime.pool.connection() as connection:
            await connection.execute('UPDATE llm_token_budget_events SET "expiresAt"=now()-interval \'1 second\' WHERE id=%s', (expired.id,))
        held = await reserve(uid, 100)
        await budget.settle_llm_tokens(expired, 7)
        await budget.settle_llm_tokens(expired, 99)  # a second finish cannot overwrite a settlement
        with pytest.raises(budget.TokenBudgetExceeded) as error:
            await reserve(uid, 1)
        assert error.value.used == 107
        await budget.release_llm_tokens(held)
        await reserve(uid, 93)
    await assert_oracle(runtime)


async def test_exact_sliding_window_midnight_and_session_timezone(runtime: LlmDbRuntime, monkeypatch: pytest.MonkeyPatch) -> None:
    uid = await user(runtime)
    async with runtime.pool.connection() as connection:
        for age, status, tokens in [('7 days - 1 second', 'settled', 11), ('7 days 1 second', 'settled', 900),
                                    ('8 days', 'reserved', 13), ('1 day', 'settled', 17)]:
            await connection.execute('''INSERT INTO llm_token_budget_events("userId",operation,"reservedTokens","actualTokens",status,"createdAt","expiresAt")
                VALUES(%s,'fixture.history',%s,%s,%s,now()-%s::interval,now()+interval '1 hour')''',
                (uid, tokens, tokens if status == 'settled' else None, status, age))
        await connection.execute("SET TIME ZONE 'America/New_York'")
        duration = await (await connection.execute("SELECT extract(epoch FROM(llm_budget_deadline('2024-03-09T12:00Z',now(),'settled',1)-'2024-03-09T12:00Z'::timestamptz)) AS seconds")).fetchone()
        assert duration['seconds'] == 86400
        await connection.execute('SET TIME ZONE DEFAULT')
    monkeypatch.setenv('LLM_TOKEN_BUDGET_USER_LIMIT', '41')
    with bind_llm_runtime(runtime):
        with pytest.raises(budget.TokenBudgetExceeded) as error:
            await reserve(uid, 1)
        assert error.value.used == 41
        monkeypatch.setenv('LLM_TOKEN_BUDGET_USER_LIMIT', '42')
        await reserve(uid, 1)
    await assert_oracle(runtime)
    async with runtime.pool.connection() as connection:
        row = await (await connection.execute("SELECT used FROM llm_budget_counters WHERE id='platform_daily'")).fetchone()
        assert row['used'] == 14  # old unexpired hold + today's new hold


async def test_period_reconfiguration_and_raw_ledger_changes_stay_exact(runtime: LlmDbRuntime, monkeypatch: pytest.MonkeyPatch) -> None:
    uid = await user(runtime)
    async with runtime.pool.connection() as connection:
        await connection.execute('''INSERT INTO llm_token_budget_events("userId",operation,"reservedTokens","actualTokens",status,"createdAt","expiresAt")
            VALUES(%s,'fixture.old',30,30,'settled',now()-interval '10 days',now())''', (uid,))
    with bind_llm_runtime(runtime):
        first = await reserve(uid, 20)
        monkeypatch.setenv('LLM_TOKEN_BUDGET_USER_PERIOD_DAYS', '30')
        await reserve(uid, 10)
        await budget.settle_llm_tokens(first, 5)
        await assert_oracle(runtime)
        monkeypatch.setenv('LLM_TOKEN_BUDGET_USER_LIMIT', '44')
        with pytest.raises(budget.TokenBudgetExceeded) as error:
            await reserve(uid, 1)
        assert error.value.used == 45
    async with runtime.pool.connection() as connection:
        await connection.execute('DELETE FROM llm_token_budget_events WHERE id=%s', (first.id,))
    await assert_oracle(runtime)


async def test_unknown_identity_and_unready_counters_fail_closed(runtime: LlmDbRuntime) -> None:
    uid = await user(runtime)
    with bind_llm_runtime(runtime):
        with pytest.raises(budget.TokenBudgetUnavailable):
            await reserve(str(uuid4()))
        async with runtime.pool.connection() as connection:
            await connection.execute("UPDATE llm_budget_counters SET initialized=false WHERE id='platform_daily'")
        with pytest.raises(budget.TokenBudgetUnavailable):
            await reserve(uid)
    async with runtime.pool.connection() as connection:
        row = await (await connection.execute('SELECT count(*) AS count FROM llm_token_budget_events')).fetchone()
        assert row['count'] == 0


async def test_audit_batches_capture_user_before_worker_and_drain_with_retry(runtime: LlmDbRuntime, monkeypatch: pytest.MonkeyPatch) -> None:
    uid = await user(runtime)
    original = audit._insert_batch
    batches: list[int] = []
    async def flaky(connection: Any, rows: Any) -> None:
        batches.append(len(rows))
        if len(batches) == 1:
            raise ConnectionError('transient test outage')
        await original(connection, rows)
    monkeypatch.setattr(audit, '_insert_batch', flaky)
    with bind_llm_runtime(runtime):
        with budget.bind_budget_user(uid):
            for i in range(40):
                await audit.record_llm_usage(audit.LlmUsageAttempt(operation='fixture.audit', provider='fake', requested_model='fake', input_tokens=i))
    await asyncio.wait_for(runtime.audit_writer.close(), timeout=5)
    assert runtime.audit_writer.pending == 0
    assert batches == [40, 40]
    async with runtime.pool.connection() as connection:
        row = await (await connection.execute('SELECT count(*) AS count,count(DISTINCT id) AS ids,min("userId"::text) AS owner FROM llm_usage_events')).fetchone()
        assert row == {'count': 40, 'ids': 40, 'owner': uid}


async def test_quota_never_uses_buffered_audit_values(runtime: LlmDbRuntime, monkeypatch: pytest.MonkeyPatch) -> None:
    uid = await user(runtime)
    started, release = asyncio.Event(), asyncio.Event()
    original = audit._insert_batch
    async def blocked(connection: Any, rows: Any) -> None:
        started.set()
        await release.wait()
        await original(connection, rows)
    monkeypatch.setattr(audit, '_insert_batch', blocked)
    monkeypatch.setenv('LLM_TOKEN_BUDGET_USER_LIMIT', '5')
    try:
        with bind_llm_runtime(runtime):
            await audit.record_llm_usage(audit.LlmUsageAttempt(operation='fixture.blocked', provider='fake', requested_model='fake', input_tokens=999999, user_id=uid))
            await asyncio.wait_for(started.wait(), timeout=5)
            await reserve(uid, 3)
            with pytest.raises(budget.TokenBudgetExceeded):
                await reserve(uid, 3)
    finally:
        release.set()
        await asyncio.wait_for(runtime.audit_writer.close(), timeout=5)
    await assert_oracle(runtime)


async def test_lazy_task_reserves_once_and_settles_the_aggregate(runtime: LlmDbRuntime) -> None:
    uid = await user(runtime)
    with bind_llm_runtime(runtime):
        async with budget.reserve_llm_token_task(operation='fixture.task', estimated_tokens=50, user_id=uid, lazy=True) as task:
            async with runtime.pool.connection() as connection:
                row = await (await connection.execute('SELECT count(*) AS count FROM llm_token_budget_events')).fetchone()
                assert row['count'] == 0
            await asyncio.gather(*(task.ensure_reserved() for _ in range(8)))
            task.record(3, 4)
            task.record(2, 5)
            async with runtime.pool.connection() as connection:
                held = await (await connection.execute('SELECT status,"reservedTokens" FROM llm_token_budget_events')).fetchall()
                assert held == [{'status': 'reserved', 'reservedTokens': 50}]
        assert budget.current_budget_task() is None
    async with runtime.pool.connection() as connection:
        settled = await (await connection.execute('SELECT status,"actualTokens" FROM llm_token_budget_events')).fetchall()
        assert settled == [{'status': 'settled', 'actualTokens': 14}]
    await assert_oracle(runtime)


@pytest.mark.parametrize("close_failure", [None, "producer", "audit", "wakeups", "http"])
async def test_real_lifespan_drains_before_closing_its_shared_pool(
    runtime: LlmDbRuntime, monkeypatch: pytest.MonkeyPatch, close_failure: str | None,
) -> None:
    from contextlib import nullcontext
    from fastapi import FastAPI
    from ai_engine.server import app as server
    from ai_engine.adapters.fake import FakeAdapter
    from ai_engine.job_runner.db_store import DbJobStore
    from ai_engine.job_runner.wakeups import WorkerWakeups
    from ai_engine.llm.db_runtime import current_llm_runtime
    from ai_engine import http_pool

    for flag in ['SHARE_WORKER_ENABLED','AI_JOB_WORKER_ENABLED','FACT_REVIEW_WORKER_ENABLED',
                 'EVIDENCE_RECONCILIATION_ENABLED','IMPORT_WORKER_ENABLED','RADAR_SYNC_CRON_ENABLED',
                 'RADAR_ENRICHMENT_RECOVERY_ENABLED','LLM_RECOVERY_ENABLED','RADAR_RENDER_REVIEW_ENABLED',
                 'RADAR_REVIEW_RECONCILIATION_ENABLED','SUBMISSION_WORKER_ENABLED','TOPIC_PROPOSAL_ENABLED',
                 'TOPIC_SYNTHESIS_ENABLED','TOPIC_ISSUE_ENABLED','ANYTHINGLLM_PERSONAL_KNOWLEDGE_ENABLED']:
        monkeypatch.setenv(flag, '0')
    monkeypatch.setenv('SHARE_WORKER_ENABLED', '1')
    store = DbJobStore(dsn=DSN, min_size=1, max_size=2)
    monkeypatch.setattr(server, 'build_store', lambda: store)
    monkeypatch.setattr(server, 'build_adapter', FakeAdapter)
    app = FastAPI()
    uid = await user(runtime)
    marker = uuid4().hex
    events: list[str] = []
    ready = asyncio.Event()

    async def producer(_app: FastAPI) -> None:
        ready.set()
        try:
            await asyncio.Future()
        finally:
            assert current_llm_runtime() is _app.state.llm_db_runtime
            with budget.bind_budget_user(uid):
                await audit.record_llm_usage(audit.LlmUsageAttempt(
                    operation='fixture.shutdown', provider='fake', requested_model='fake',
                    request_id=marker + ':shutdown',
                ))
            events.append('producer_stopped')
            if close_failure == 'producer':
                raise RuntimeError('fixture worker failure')

    monkeypatch.setattr(server, '_share_submission_worker_loop', producer)
    audit_close = audit.UsageAuditWriter.close
    wakeups_close = WorkerWakeups.close
    http_close = http_pool.close_http_pool
    store_close = DbJobStore.close

    async def close_audit(self: Any, **kwargs: Any) -> None:
        if self is runtime.audit_writer:
            await audit_close(self, **kwargs)
            return
        assert events == ['producer_stopped']
        assert not store.pool.closed
        await audit_close(self, **kwargs)
        events.append('audit')
        if close_failure == 'audit':
            raise RuntimeError('fixture close failure: audit')

    async def close_wakeups(self: Any) -> None:
        assert events[-1] == 'audit'
        assert not store.pool.closed
        await wakeups_close(self)
        events.append('wakeups')
        if close_failure == 'wakeups':
            raise RuntimeError('fixture close failure: wakeups')

    async def close_http(pool: Any) -> None:
        assert events[-1] == 'wakeups'
        assert not store.pool.closed
        await http_close(pool)
        events.append('http')
        if close_failure == 'http':
            raise RuntimeError('fixture close failure: http')

    async def close_store(self: Any) -> None:
        assert events[-1] == 'http'
        await store_close(self)
        events.append('store')

    monkeypatch.setattr(audit.UsageAuditWriter, 'close', close_audit)
    monkeypatch.setattr(WorkerWakeups, 'close', close_wakeups)
    monkeypatch.setattr(http_pool, 'close_http_pool', close_http)
    monkeypatch.setattr(DbJobStore, 'close', close_store)
    expectation = (pytest.raises(RuntimeError, match=f'fixture close failure: {close_failure}')
                   if close_failure in {"audit", "wakeups", "http"} else nullcontext())
    with expectation:
        async with server._lifespan(app):
            active = current_llm_runtime()
            assert active is app.state.llm_db_runtime
            assert active.pool is app.state.db_pool
            assert app.state.import_store.pool is active.pool
            assert not app.state.import_store._owns_pool
            await asyncio.wait_for(ready.wait(), timeout=2)
            with budget.bind_budget_user(uid):
                await audit.record_llm_usage(audit.LlmUsageAttempt(
                    operation='fixture.lifespan',provider='fake',requested_model='fake',request_id=marker,
                ))
            pool = active.pool
    assert events == ['producer_stopped', 'audit', 'wakeups', 'http', 'store']
    assert active.audit_writer.pending == 0
    assert pool.closed
    assert current_llm_runtime() is None
    async with runtime.pool.connection() as connection:
        rows = await (await connection.execute(
            'SELECT "requestId" AS request, "userId"::text AS owner FROM llm_usage_events WHERE "requestId" IN (%s,%s)',
            (marker, marker + ':shutdown'),
        )).fetchall()
        assert {row['request'] for row in rows} == {marker, marker + ':shutdown'}
        assert {row['owner'] for row in rows} == {uid}


async def test_table_views_and_constructor_borrow_the_existing_pool(runtime: LlmDbRuntime) -> None:
    from ai_engine.job_runner.db_store import DbJobStore
    owner = DbJobStore(dsn=DSN, pool=runtime.pool)
    await owner.open()
    view = owner.table_view('content_import_jobs')
    assert owner.pool is view.pool is runtime.pool
    assert not owner._owns_pool and not view._owns_pool
    await view.close()
    await owner.close()
    assert not runtime.pool.closed
    await view.open()
    assert view.pool is runtime.pool
    async with view.pool.connection() as connection:
        assert await (await connection.execute('SELECT 1 AS alive')).fetchone() == {'alive': 1}
    await view.close()


async def test_request_binding_and_child_task_inheritance(runtime: LlmDbRuntime) -> None:
    from fastapi import FastAPI, Request, Response
    from ai_engine.server.app import _bind_llm_database_runtime
    from ai_engine.llm.db_runtime import current_llm_runtime, install_llm_runtime
    app = FastAPI()
    app.state.llm_db_runtime = runtime
    async def next_handler(_request: Request) -> Response:
        assert current_llm_runtime() is runtime
        return Response('ok')
    request = Request({'type':'http','method':'GET','path':'/healthz','headers':[], 'app':app})
    assert current_llm_runtime() is None
    await _bind_llm_database_runtime(request,next_handler)
    assert current_llm_runtime() is None
    gate = asyncio.Event()
    async def child() -> Any:
        await gate.wait()
        return current_llm_runtime()
    reset = install_llm_runtime(runtime)
    task = asyncio.create_task(child())
    reset()
    gate.set()
    assert await task is runtime
    assert current_llm_runtime() is None


async def test_ledger_truncate_and_user_deletion_remove_derived_contributions(runtime: LlmDbRuntime) -> None:
    uid = await user(runtime)
    with bind_llm_runtime(runtime):
        await reserve(uid, 25)
    async with runtime.pool.connection() as connection:
        await connection.execute('TRUNCATE llm_token_budget_events')
    await assert_oracle(runtime)
    with bind_llm_runtime(runtime):
        await reserve(uid, 20)
    async with runtime.pool.connection() as connection:
        await connection.execute('DELETE FROM users WHERE id=%s', (uid,))
        row = await (await connection.execute('SELECT count(*) AS count FROM llm_budget_counters WHERE user_id=%s', (uid,))).fetchone()
        assert row['count'] == 0
    await assert_oracle(runtime)


async def test_audit_full_queue_never_blocks_enqueue_or_close_sentinel(runtime: LlmDbRuntime, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture) -> None:
    started, release = asyncio.Event(), asyncio.Event()
    original = audit._insert_batch
    async def blocked(connection: Any, rows: Any) -> None:
        started.set()
        await release.wait()
        await original(connection, rows)
    monkeypatch.setattr(audit, '_insert_batch', blocked)
    writer = audit.UsageAuditWriter(runtime.pool, capacity=1, batch_size=1, flush_seconds=0)
    def row() -> tuple[object, ...]:
        return audit._attempt_values(audit.LlmUsageAttempt(operation='fixture.overflow', provider='fake', requested_model='fake'))
    try:
        await writer.enqueue(row())
        await asyncio.wait_for(started.wait(), timeout=5)
        await writer.enqueue(row())
        await asyncio.wait_for(writer.enqueue(row()), timeout=0.1)
        assert writer.pending == 2
        assert writer.dropped == 1
        warning = next(record for record in caplog.records if getattr(record, 'reason', None) == 'queue_full')
        assert warning.dropped_count == 1
        assert json.loads(warning.message)['dropped_count'] == 1
        closing = asyncio.create_task(writer.close(timeout_seconds=1.0))
        await asyncio.sleep(0)
        assert writer._closing
        assert writer._queue.qsize() == 2  # queued row plus the reserved sentinel
        assert not closing.done()  # accepted rows still drain when PG recovers
        release.set()
        await asyncio.wait_for(closing, timeout=2)
        assert writer.pending == 0
        await asyncio.wait_for(writer.enqueue(row()), timeout=0.1)
        assert writer.dropped == 2  # late callers never fall back to blocking DB I/O
        async with runtime.pool.connection() as connection:
            result = await (await connection.execute("SELECT count(*) AS count FROM llm_usage_events WHERE operation='fixture.overflow'")).fetchone()
            assert result['count'] == 2
    finally:
        release.set()
        await writer.close(timeout_seconds=1.0)


@pytest.mark.parametrize(('bad_index', 'bad_value', 'sqlstate'), [(12, 2**80, '22003'), (4, None, '23502')])
async def test_audit_poison_row_isolated_without_losing_valid_neighbours(runtime: LlmDbRuntime, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture, bad_index: int, bad_value: Any, sqlstate: str) -> None:
    batches = []
    original = audit._insert_batch
    async def observe(connection: Any, rows: Any) -> None:
        batches.append(len(rows))
        await original(connection, rows)
    monkeypatch.setattr(audit, '_insert_batch', observe)
    writer = audit.UsageAuditWriter(runtime.pool, flush_seconds=0)
    rows = [audit._attempt_values(audit.LlmUsageAttempt(operation='fixture.poison', provider='fake', requested_model='fake')) for _ in range(3)]
    poison = list(rows[1])
    poison[bad_index] = bad_value
    rows[1] = tuple(poison)
    for row in rows:
        await writer.enqueue(row)
    await writer.close(timeout_seconds=5.0)
    assert batches == [3, 1, 1, 1]
    assert writer.pending == 0
    assert writer.dropped == 1
    assert any(getattr(record, 'reason', None) == 'invalid_row' and record.sqlstate == sqlstate for record in caplog.records)
    async with runtime.pool.connection() as connection:
        persisted = await (await connection.execute("SELECT id::text FROM llm_usage_events WHERE operation='fixture.poison'")).fetchall()
        assert {row['id'] for row in persisted} == {rows[0][0], rows[2][0]}


@pytest.mark.parametrize('outage', ['retrying', 'blocked_pool', 'slow_cancel_cleanup'])
async def test_audit_persistent_pg_outage_has_bounded_drain(runtime: LlmDbRuntime, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture, outage: str) -> None:
    started, release = asyncio.Event(), asyncio.Event()
    attempts = 0
    cleanup_release = asyncio.Event()
    @asynccontextmanager
    async def offline() -> AsyncIterator[Any]:
        nonlocal attempts
        attempts += 1
        started.set()
        if outage == 'retrying':
            raise psycopg.OperationalError('fixture PostgreSQL unavailable')
        try:
            await release.wait()  # acquisition exceeds the drain deadline
            yield None
        finally:
            if outage == 'slow_cancel_cleanup':
                await cleanup_release.wait()  # rollback cannot extend the drain deadline
    monkeypatch.setattr(runtime.pool, 'connection', offline)
    writer = audit.UsageAuditWriter(runtime.pool, capacity=1, batch_size=1, flush_seconds=0)
    row = audit._attempt_values(audit.LlmUsageAttempt(operation='fixture.outage', provider='fake', requested_model='fake'))
    try:
        await writer.enqueue(row)
        await asyncio.wait_for(started.wait(), timeout=5)
        await writer.enqueue(row)
        began = time.monotonic()
        await asyncio.wait_for(writer.close(timeout_seconds=0.05), timeout=0.5)
        assert time.monotonic() - began < 0.5
        assert writer.pending == 0
        assert writer.dropped == 2
        assert writer._task is not None
        assert writer._task.done() is (outage != 'slow_cancel_cleanup')
        assert any(getattr(record, 'reason', None) == 'shutdown_timeout' and record.dropped_count == 2 for record in caplog.records)
        calls_at_close = attempts
        await asyncio.sleep(0.06)
        assert attempts == calls_at_close
        if outage == 'retrying':
            assert any(getattr(record, 'event', None) == 'ai-engine.llm.usage_audit_retry' for record in caplog.records)
    finally:
        release.set()
        cleanup_release.set()
        if writer._task is not None:
            done, _ = await asyncio.wait({writer._task}, timeout=1)
            assert writer._task in done
        await writer.close(timeout_seconds=0.1)
