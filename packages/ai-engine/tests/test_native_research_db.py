"""P2-1 real-PG usage reconciliation and lease-fenced delta persistence."""
from __future__ import annotations
import asyncio
import json
import os
from dataclasses import replace
from datetime import datetime, timedelta, timezone
from urllib.parse import urlsplit
from uuid import uuid4
from typing import Any, AsyncIterator

import pytest
from psycopg.rows import dict_row
from psycopg_pool import AsyncConnectionPool

from ai_engine.job_runner.db_store import DbJobStore, AI_TABLE
from ai_engine.job_runner.models import JobLease, ReviewWorkItem
from ai_engine.llm.usage_audit import LlmUsageAttempt, _attempt_values, _insert_batch

DSN = os.environ.get('NATIVE_TEST_DATABASE_URL', '')
if DSN:
    parsed = urlsplit(DSN)
    if parsed.hostname != '127.0.0.1' or parsed.path != '/perf_p21_native_test':
        raise RuntimeError('Native regressions require isolated localhost/perf_p21_native_test')
pytestmark = [pytest.mark.requires_db, pytest.mark.skipif(not DSN, reason='isolated native PG required')]


@pytest.fixture
async def fixture() -> AsyncIterator[tuple[DbJobStore, ReviewWorkItem]]:
    store = DbJobStore(dsn=DSN, table_name=AI_TABLE)
    await store.open()
    user, job, research, run, token = (str(uuid4()) for _ in range(5))
    async with store.pool.connection() as conn:
        await conn.execute('INSERT INTO users(id,email,name,"updatedAt") VALUES(%s,%s,\'native fixture\',now())',
                           (user, f'{user}@e2e.local'))
        await conn.execute('''INSERT INTO researches(id,"authorId",type,title,body,"reviewStatus","reviewRunToken","updatedAt")
                              VALUES(%s,%s,'research','fixture','captured report','reviewing',%s,now())''',
                           (research, user, token))
        await conn.execute('''INSERT INTO ai_research_jobs(id,"requesterId",topic,status,"lockedBy","reviewStatus","reviewRunToken","updatedAt")
                              VALUES(%s,%s,'native fixture','running','native-worker','reviewing',%s,now())''',
                           (job, user, token))
        await conn.execute('''INSERT INTO research_review_runs
                              (id,"researchId","aiResearchJobId","revisionHash","sourceSnapshotHash","executionStatus","leaseExpiresAt",details)
                              VALUES(%s,%s,%s,%s,%s,'reviewing',now()+interval '5 minutes',%s::jsonb)''',
                           (run, research, job, 'a' * 64, 'b' * 64, json.dumps({'claimToken': token})))
    work = ReviewWorkItem(job, user, 'fixture', 'research_report', 'captured report', (), research, 1, {},
                          review_run_id=run, claim_token=token)
    try:
        yield store, work
    finally:
        await store.close()


async def test_concurrent_audit_reconciles_exact_totals_and_retries_are_idempotent(fixture: Any) -> None:
    store, work = fixture
    pool = AsyncConnectionPool(DSN, min_size=1, max_size=4, kwargs={'row_factory': dict_row}, open=False)
    await pool.open()
    batches = [[_attempt_values(LlmUsageAttempt(
        operation='research.native.fixture', provider='fake', requested_model='fixture',
        request_id=work.job_id, input_tokens=10 + i, output_tokens=2,
    ))] for i in range(8)]

    async def write(rows: Any) -> None:
        async with pool.connection() as conn:
            await _insert_batch(conn, rows)
    try:
        await asyncio.gather(*(write(rows) for rows in batches))
        await write(batches[0])  # same event id after an uncertain commit
        async with store.pool.connection() as conn:
            row = await (await conn.execute('SELECT "tokenInputTotal","tokenOutputTotal" FROM ai_research_jobs WHERE id=%s', (work.job_id,))).fetchone()
        assert row['tokenInputTotal'] == sum(10 + i for i in range(8))
        assert row['tokenOutputTotal'] == 16
        lease = JobLease(work.job_id, 'native-worker', 'native-worker', datetime.now(timezone.utc) + timedelta(minutes=5), 15)
        await store.record_progress(lease, current_step='write', token_in=0, token_out=0, cost_cents=0, sources=(), force=True)
        async with store.pool.connection() as conn:
            row = await (await conn.execute('SELECT "tokenInputTotal","tokenOutputTotal" FROM ai_research_jobs WHERE id=%s', (work.job_id,))).fetchone()
        assert row['tokenInputTotal'] == 108
        assert row['tokenOutputTotal'] == 16
    finally:
        await pool.close()


async def test_checkpoints_store_each_batch_once_without_full_mirror_arrays(fixture: Any) -> None:
    store, work = fixture
    inventory = [{'claim_id': f'c{i}', 'claim': 'captured fact'} for i in range(100)]
    assert await store.checkpoint_review(work, {'phase': 'adjudicating', 'adjudicating': {'inventory': inventory}})
    for batch in range(10):
        payload = {'phase': 'adjudicating', 'adjudicating': {
            'batch_index': batch, 'judged_claim_count': (batch + 1) * 10,
            'settled_claims_delta': [{'claim_id': f'c{i}', 'verdict': 'unverified'} for i in range(batch * 10, (batch + 1) * 10)],
        }}
        assert await store.checkpoint_review(work, payload)
        assert await store.checkpoint_review(work, payload)  # replay is a bounded upsert
    async with store.pool.connection() as conn:
        rows = await (await conn.execute('SELECT payload FROM research_review_checkpoints WHERE "runId"=%s', (work.review_run_id,))).fetchall()
        mirrors = await (await conn.execute('''SELECT details AS payload FROM research_review_runs WHERE id=%s
                                               UNION ALL SELECT "reviewDetails" FROM ai_research_jobs WHERE id=%s
                                               UNION ALL SELECT "reviewDetails" FROM researches WHERE id=%s''',
                                            (work.review_run_id, work.job_id, work.draft_research_id))).fetchall()
    assert len(rows) == 11
    assert sum(len(row['payload'].get('settled_claims_delta', [])) for row in rows) == 100
    assert sum(len(row['payload'].get('inventory', [])) for row in rows) == 100
    assert all('inventory' not in row['payload']['adjudicating'] for row in mirrors)
    assert all('settled_claims_delta' not in row['payload']['adjudicating'] for row in mirrors)


async def test_old_lease_cannot_append_or_replace_checkpoint(fixture: Any) -> None:
    store, work = fixture
    stale = replace(work, claim_token=str(uuid4()))
    assert not await store.checkpoint_review(stale, {'phase': 'adjudicating', 'adjudicating': {'inventory': [{'claim_id': 'stale'}]}})
    async with store.pool.connection() as conn:
        row = await (await conn.execute('SELECT count(*) AS count FROM research_review_checkpoints WHERE "runId"=%s', (work.review_run_id,))).fetchone()
    assert row['count'] == 0


async def test_topic_retry_budget_survives_refresh_and_keeps_last_success(fixture: Any) -> None:
    from ai_engine.radar.topics.topic_synthesis_v2 import _claim_topics, _mark_failed
    store, _ = fixture
    topic_id = str(uuid4())
    async with store.pool.connection() as conn:
        await conn.execute('''INSERT INTO topics(id,slug,name,"candidateCount","aggregationWindowStart","aggregationWindowEnd",
                                "synthesisPayload","synthesisGeneratedAt","updatedAt")
                                VALUES(%s,%s,'retry fixture',1,now(),now(),%s::jsonb,now(),now())''',
                           (topic_id, topic_id, json.dumps({'tldr': 'last verified snapshot'})))
    for attempt in range(3):
        await _mark_failed(store.pool, topic_id, 'fixture_failure', 'retry fixture')
        async with store.pool.connection() as conn:
            row = await (await conn.execute('SELECT "synthesisAttempts","synthesisPayload","synthesisGeneratedAt","synthesisNextRetryAt" FROM topics WHERE id=%s', (topic_id,))).fetchone()
            assert row['synthesisAttempts'] == attempt + 1
            assert row['synthesisPayload']['tldr'] == 'last verified snapshot'
            assert row['synthesisGeneratedAt'] is not None
            assert row['synthesisNextRetryAt'] is not None
            # A normal topic touch must not reset the independent retry clock.
            await conn.execute('UPDATE topics SET "updatedAt"=now() WHERE id=%s', (topic_id,))
        assert topic_id not in await _claim_topics(store.pool, 100)
    async with store.pool.connection() as conn:
        await conn.execute('UPDATE topics SET "synthesisNextRetryAt"=now()-interval \'1 second\' WHERE id=%s', (topic_id,))
    assert topic_id not in await _claim_topics(store.pool, 100)  # exhausted even after cooldown
    async with store.pool.connection() as conn:
        await conn.execute('UPDATE topics SET "synthesisAttempts"=0,"synthesisNextRetryAt"=NULL,"synthesisInputHash"=NULL WHERE id=%s', (topic_id,))
    assert topic_id in await _claim_topics(store.pool, 100)


async def test_phase_allowance_bootstrap_is_idempotent_and_reservation_is_atomic(monkeypatch: pytest.MonkeyPatch) -> None:
    from tools import benchmark_budget
    from tools.benchmark_budget import PRIOR_TOKENS, configure_limits, initialize_phase
    phase_user = str(uuid4())
    monkeypatch.setattr(benchmark_budget, "PHASE_USER", phase_user)
    monkeypatch.setattr(benchmark_budget, "_BOOTSTRAP", str(uuid4()))
    from ai_engine.llm.token_budget import bind_budget_user, reserve_llm_tokens, release_llm_tokens, TokenBudgetExceeded
    import psycopg
    # This isolated regression database is deliberately distinct from the live ledger.
    monkeypatch.setenv('DATABASE_URL', DSN)
    for key in ('LLM_ALLOW_LIVE_CALLS', 'LLM_RUNTIME_ENV', 'LLM_TOKEN_BUDGET_PLATFORM_DAILY_LIMIT',
                'LLM_TOKEN_BUDGET_USER_LIMIT', 'LLM_TOKEN_BUDGET_USER_PERIOD_DAYS', 'LLM_USAGE_AUDIT_ENABLED'):
        monkeypatch.delenv(key, raising=False)
    configure_limits(3_000_000)
    monkeypatch.setenv("LLM_TOKEN_BUDGET_PLATFORM_DAILY_LIMIT", "0")
    async with await psycopg.AsyncConnection.connect(DSN) as conn:
        await initialize_phase(conn)
        await initialize_phase(conn)
        row = await (await conn.execute('''SELECT count(*),sum("actualTokens") FROM llm_token_budget_events WHERE "userId"=%s AND operation='benchmark.p21.prior_spend' ''', (phase_user,))).fetchone()
        assert row == (1, PRIOR_TOKENS)
    with bind_budget_user(phase_user):
        results = await asyncio.gather(*(reserve_llm_tokens(operation='benchmark.atomic', requested_tokens=2_000_000) for _ in range(2)), return_exceptions=True)
    holds = [x for x in results if not isinstance(x, BaseException)]
    assert len(holds) == 1
    assert sum(isinstance(x, TokenBudgetExceeded) for x in results) == 1
    for hold in holds:
        assert hold is not None
        await release_llm_tokens(hold)


async def test_delta_only_free_text_url_remains_protected_and_composite_delete_syncs(fixture: Any) -> None:
    from ai_engine.radar.governance.governance import protected_ids
    store, work = fixture
    url = 'https://example.org/delta-only/' + uuid4().hex
    candidate = {'id': str(uuid4()), 'canonicalUrl': url}
    assert await store.checkpoint_review(work, {'phase': 'adjudicating', 'adjudicating': {
        'batch_index': 0, 'settled_claims_delta': [{'claim_id': 'delta-reference', 'claim': 'Read '+url}],
    }})
    async with store.pool.connection() as conn:
        result = await protected_ids(conn, [candidate])
        assert result[candidate['id']] == ['research_review_checkpoints']
        await conn.execute('DELETE FROM research_review_checkpoints WHERE "runId"=%s', (work.review_run_id,))
        assert not await protected_ids(conn, [candidate])
