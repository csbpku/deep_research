"""Loss, reconnect and queue coalescing regressions (no model calls)."""
from __future__ import annotations

import asyncio
import os
import time

import psycopg
import pytest

from ai_engine.job_runner.wakeups import QUEUES, WorkerWakeups


async def test_safety_sweep_recovers_missing_notification() -> None:
    wakeups = WorkerWakeups("unused", sweep_seconds=0.02)
    started = time.monotonic()
    await wakeups.wait("submission")
    assert 0.01 < time.monotonic() - started < 0.2
    wakeups.events["ai"].set()
    await asyncio.wait_for(wakeups.wait("ai"), 0.01)
    # A commit during the ensuing sweep stays pending for the next wait.
    wakeups.events["ai"].set()
    await asyncio.wait_for(wakeups.wait("ai"), 0.01)
    assert not wakeups.events["ai"].is_set()


@pytest.mark.requires_db
async def test_committed_notify_single_connection_reconnect_sweep() -> None:
    dsn = os.environ.get("TEST_DATABASE_URL", "postgresql://postgres:postgres@localhost:5432/deep_research_test")
    try:
        control = await psycopg.AsyncConnection.connect(dsn, autocommit=True, connect_timeout=2)
    except psycopg.OperationalError:
        pytest.skip("PostgreSQL fixture unavailable")
    wakeups = WorkerWakeups(dsn)
    await wakeups.start()
    try:
        async with asyncio.timeout(3):
            await wakeups.events["reaper"].wait()
        assert all(wakeups.events[name].is_set() for name in QUEUES)
        for event in wakeups.events.values():
            event.clear()
        async with control.transaction():
            await control.execute("SELECT pg_notify('ai_worker_wakeup', 'review')")
            assert not wakeups.events["review"].is_set()  # never wake before COMMIT
        await asyncio.wait_for(wakeups.events["review"].wait(), 1)
        assert not wakeups.events["ai"].is_set()
        # Terminate only this test's listener connection, scoped by database.
        await control.execute("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE "
                              "application_name='ai-worker-listener' AND datname=current_database()")
        async with asyncio.timeout(3):
            await wakeups.events["ai"].wait()
        assert all(event.is_set() for event in wakeups.events.values())
    finally:
        await wakeups.close()
        await control.close()


@pytest.mark.requires_db
async def test_progress_throttle_source_diff_and_final_flush(monkeypatch: pytest.MonkeyPatch) -> None:
    import uuid
    from dataclasses import replace
    from datetime import datetime, timedelta, timezone
    from ai_engine.adapters.base import AdapterSource
    from ai_engine.job_runner import db_store as module
    from ai_engine.job_runner.db_store import DbJobStore
    from ai_engine.job_runner.models import JobLease, LeaseLostError
    from ai_engine.job_runner.store import make_job_snapshot

    dsn = os.environ.get("TEST_DATABASE_URL", "")
    if not dsn:
        pytest.skip("requires isolated PostgreSQL fixture")
    store = DbJobStore(dsn=dsn, min_size=1, max_size=1)
    await store.open()
    try:
        user_id = str(uuid.uuid4())
        async with store.pool.connection() as conn:
            await conn.execute('INSERT INTO users(id,email,name,"updatedAt") VALUES (%s,%s,%s,now())',
                               (user_id, user_id+'@e2e.local', 'fixture'))
        snapshot = make_job_snapshot(topic="progress diff fixture", requester_id=user_id, report_type="research_report")
        await store.enqueue(snapshot)
        lease = JobLease(snapshot.job_id, "fixture", "fixture", datetime.now(timezone.utc)+timedelta(minutes=5), 15)
        async with store.pool.connection() as conn:
            await conn.execute('UPDATE ai_research_jobs SET status=%s,"lockedBy"=%s WHERE id=%s', ('running','fixture',lease.job_id))
        clock = [1000.0]
        from types import SimpleNamespace
        monkeypatch.setattr(module, "time", SimpleNamespace(monotonic=lambda: clock[0]))
        sources = tuple(AdapterSource(source_ref={"type":"url","value":f"https://example.test/{i}"},
            canonical_key=f"source-{i}", title=f"Source {i}", snippet="Captured evidence", score=1.0, step_captured="search") for i in range(3))
        args = dict(current_step="search", token_in=1, token_out=1, cost_cents=0, sources=sources, output_text="v1")
        await store.record_progress(lease, **args)
        async def versions():
            async with store.pool.connection() as conn:
                return await (await conn.execute('SELECT "canonicalKey",xmin::text FROM ai_research_sources WHERE "jobId"=%s ORDER BY "canonicalKey"',(lease.job_id,))).fetchall()
        initial = await versions()
        for _ in range(100):
            await store.record_progress(lease, **args)
        assert await versions() == initial
        args["output_text"] = "v2"
        await store.record_progress(lease, **args)
        async with store.pool.connection() as conn:
            row = await (await conn.execute('SELECT "outputText" FROM ai_research_jobs WHERE id=%s',(lease.job_id,))).fetchone()
            assert row["outputText"] == "v1"
        clock[0] += 4.1
        args["sources"] = (sources[0], replace(sources[1], snippet="Corrected captured evidence"), sources[2])
        await store.record_progress(lease, **args)
        updated = await versions()
        assert initial[0] == updated[0] and initial[2] == updated[2]
        assert initial[1]["xmin"] != updated[1]["xmin"]
        args["sources"] = (sources[0],)
        args["output_text"] = "final checkpoint"
        await store.record_progress(lease, **args, force=True, prune_sources=True)
        assert len(await versions()) == 1
        async with store.pool.connection() as conn:
            await conn.execute('UPDATE ai_research_jobs SET "outputText"=%s WHERE id=%s', ('recovered',lease.job_id))
        recovered_lease = replace(lease, lease_expires_at=lease.lease_expires_at+timedelta(minutes=1))
        await store.record_progress(recovered_lease, **args)
        async with store.pool.connection() as conn:
            checkpoint = await (await conn.execute('SELECT "outputText" FROM ai_research_jobs WHERE id=%s',(lease.job_id,))).fetchone()
            assert checkpoint["outputText"] == "final checkpoint"
        async with store.pool.connection() as conn:
            await conn.execute('UPDATE ai_research_jobs SET "lockedBy"=%s WHERE id=%s',('other',lease.job_id))
        with pytest.raises(LeaseLostError):
            await store.record_progress(lease, **args, force=True)
    finally:
        await store.close()


@pytest.mark.requires_db
async def test_central_inspection_recovers_lost_notifications_and_due_retries() -> None:
    from contextlib import asynccontextmanager
    from datetime import datetime, timedelta, timezone
    import uuid
    from psycopg.rows import dict_row

    dsn = os.environ.get("TEST_DATABASE_URL", "")
    if not dsn:
        pytest.skip("requires isolated PostgreSQL fixture")
    conn = await psycopg.AsyncConnection.connect(dsn, row_factory=dict_row)
    # Connection-local shadow tables exercise the production predicates
    # without deleting or mutating any other test's public rows.
    await conn.execute('''
      CREATE TEMP TABLE ai_research_jobs (id uuid, status text, "nextRetryAt" timestamptz, "leaseExpiresAt" timestamptz);
      CREATE TEMP TABLE researches (id uuid, status text);
      CREATE TEMP TABLE research_review_runs ("researchId" uuid, "executionStatus" text, "leaseExpiresAt" timestamptz, "startedAt" timestamptz);
      CREATE TEMP TABLE share_submissions (status text, "completedAt" timestamptz, "lockedBy" text, "leaseExpiresAt" timestamptz);
      CREATE TEMP TABLE content_import_jobs (status text, "nextRetryAt" timestamptz, "leaseExpiresAt" timestamptz, "heartbeatAt" timestamptz);
      CREATE TEMP TABLE radar_submissions (status text, "nextRetryAt" timestamptz, "leaseExpiresAt" timestamptz);
      CREATE TEMP TABLE research_evidence_tasks (status text, "aiResearchJobId" uuid);
    ''')
    await conn.commit()

    class Pool:
        @asynccontextmanager
        async def connection(self):
            async with conn.transaction():
                yield conn

    wakeups = WorkerWakeups(dsn, pool=Pool(), sweep_seconds=.02)
    job_id = uuid.uuid4()
    now = datetime.now(timezone.utc)
    try:
        await conn.execute('INSERT INTO ai_research_jobs(id,status,"nextRetryAt") VALUES (%s,%s,%s)',
                           (job_id, "queued", now+timedelta(hours=1)))
        await conn.commit()
        await wakeups.inspect()
        assert not any(event.is_set() for event in wakeups.events.values())
        await conn.execute('UPDATE ai_research_jobs SET "nextRetryAt"=%s', (now-timedelta(seconds=1),))
        await conn.commit()
        # No NOTIFY exists on these temp tables. Only the independent safety
        # inspection can make this worker eligible after nextRetryAt.
        wakeups.inspector = asyncio.create_task(wakeups._inspect_loop())
        await asyncio.wait_for(wakeups.wait("ai"), .5)
        await wakeups.close()
        await conn.execute('UPDATE ai_research_jobs SET status=%s,"leaseExpiresAt"=%s', ("running",now-timedelta(seconds=1)))
        await conn.execute('INSERT INTO researches VALUES (%s,%s)', (job_id,"draft"))
        await conn.execute('INSERT INTO research_review_runs VALUES (%s,%s,NULL,%s)', (job_id,"reviewing",now-timedelta(minutes=11)))
        await conn.commit()
        await wakeups.inspect()
        assert wakeups.events["reaper"].is_set()
        assert wakeups.events["review"].is_set()
        await conn.execute('UPDATE ai_research_jobs SET status=%s', ("partial",))
        await conn.execute('INSERT INTO research_evidence_tasks VALUES (%s,%s)', ("researching",job_id))
        await conn.commit()
        await wakeups.inspect()
        assert wakeups.events["evidence"].is_set()
    finally:
        await wakeups.close()
        await conn.close()
