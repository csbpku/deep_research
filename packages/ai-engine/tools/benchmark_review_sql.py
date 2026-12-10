"""Replay real reviewer checkpoints into isolated PostgreSQL, without LLM calls."""
from __future__ import annotations

import argparse
import asyncio
import importlib.util
import json
import os
import re
import sys
import time
import uuid
from pathlib import Path
from typing import Any

import psycopg
from psycopg.rows import dict_row
from psycopg_pool import AsyncConnectionPool

from tools.benchmark_native_research import validate_database


async def measure(args: argparse.Namespace) -> None:
    from ai_engine.job_runner.db_store import DbJobStore
    from ai_engine.job_runner.models import ReviewWorkItem
    from tools.benchmark_budget import PHASE_USER
    dsn = validate_database()
    data = json.loads(args.input.read_text())
    if not data.get('checkpoints') or data.get('error_type'):
        raise ValueError('A successful real review recording with checkpoints is required')
    store_class: Any = DbJobStore
    if data['variant'] == 'baseline':
        spec = importlib.util.spec_from_file_location(
            'p21_baseline_db_store', args.baseline_root / 'packages/ai-engine/ai_engine/job_runner/db_store.py',
        )
        assert spec is not None and spec.loader is not None
        module = importlib.util.module_from_spec(spec)
        sys.modules[spec.name] = module
        spec.loader.exec_module(module)
        store_class = module.DbJobStore
    statements: list[dict[str, Any]] = []
    measuring = False

    class CountingConnection(psycopg.AsyncConnection[Any]):
        async def execute(self, query: Any, params: Any = None, **kwargs: Any) -> Any:
            result = await super().execute(query, params, **kwargs)
            match = re.search(r'(?:UPDATE|INSERT INTO)\s+"?(research_review_runs|researches|ai_research_jobs|research_review_checkpoints)\b', str(query))
            if measuring and match:
                statements.append({'table': match[1], 'affected_rows': result.rowcount,
                    'parameter_bytes': len(json.dumps(params, ensure_ascii=False, default=str).encode())})
            return result

    pool = AsyncConnectionPool(dsn, min_size=1, max_size=2, connection_class=CountingConnection,
                               kwargs={'row_factory': dict_row}, open=False)
    await pool.open()
    await pool.wait()
    job, research, run, token = (str(uuid.uuid4()) for _ in range(4))
    async with pool.connection() as conn:
        await conn.execute('''INSERT INTO researches(id,"authorId",type,title,body,"reviewStatus","reviewRunToken","updatedAt")
            VALUES(%s,%s,'research','Public reviewer checkpoint fixture','public source compilation','reviewing',%s,now())''',
            (research, PHASE_USER, token))
        await conn.execute('''INSERT INTO ai_research_jobs(id,"requesterId",topic,status,"reviewStatus","reviewRunToken","updatedAt")
            VALUES(%s,%s,'Public checkpoint fixture','cancelled','reviewing',%s,now())''', (job, PHASE_USER, token))
        await conn.execute('''INSERT INTO research_review_runs(id,"researchId","aiResearchJobId","revisionHash","sourceSnapshotHash","executionStatus","leaseExpiresAt",details)
            VALUES(%s,%s,%s,%s,%s,'reviewing',now()+interval '10 minutes',%s::jsonb)''',
            (run, research, job, 'a'*64, 'b'*64, json.dumps({'claimToken': token})))
    store = store_class(dsn=dsn, pool=pool)
    await store.open()
    work = ReviewWorkItem(job, PHASE_USER, 'public fixture', 'research_report', '', (), research, 1, {},
                          review_run_id=run, claim_token=token)
    async def table_stats() -> dict[str, dict[str, int]]:
        async with pool.connection() as connection:
            await connection.execute('SELECT pg_stat_force_next_flush()')
            await connection.commit()
            await connection.execute('SELECT pg_stat_clear_snapshot()')
            rows = await (await connection.execute('''SELECT relname,n_tup_ins,n_tup_upd,n_tup_del
                FROM pg_stat_user_tables WHERE relname IN
                ('researches','ai_research_jobs','research_review_runs','research_review_checkpoints','url_references')''')).fetchall()
            return {str(row['relname']): {key: int(row[key]) for key in ('n_tup_ins','n_tup_upd','n_tup_del')} for row in rows}

    before = await table_stats()
    started = time.perf_counter()
    measuring = True
    previous = None
    for event in data['checkpoints']:
        phase = event['phase']
        if phase == previous and phase != 'adjudicating':
            continue
        if not await store.checkpoint_review(work, {'phase': phase, phase: event['payload']}):
            raise RuntimeError('Checkpoint lease fence rejected fixture')
        previous = phase
    measuring = False
    elapsed = (time.perf_counter()-started)*1000
    after = await table_stats()
    async with pool.connection() as conn:
        row = await (await conn.execute('SELECT count(*),COALESCE(sum(pg_column_size(payload)),0) FROM research_review_checkpoints WHERE "runId"=%s', (run,))).fetchone()
    result = {'variant': data['variant'], 'recording': str(args.input), 'wall_ms': elapsed,
              'sql_writes': len(statements), 'affected_rows': sum(x['affected_rows'] for x in statements),
              'parameter_bytes': sum(x['parameter_bytes'] for x in statements),
              'delta_storage': row, 'statements': statements,
              'pg_table_write_delta': {table: {key: after[table][key] - values[key] for key in values}
                                       for table, values in before.items()}}
    args.output.write_text(json.dumps(result, ensure_ascii=False, indent=2, default=str))
    print(json.dumps({k:v for k,v in result.items() if k != 'statements'},default=str))
    await store.close()
    await pool.close()


def main() -> None:
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--input',type=Path,required=True)
    parser.add_argument('--output',type=Path,required=True)
    parser.add_argument('--baseline-root',type=Path,required=True)
    args=parser.parse_args()
    if not os.environ.get('DATABASE_URL'):
        parser.error('isolated DATABASE_URL required')
    asyncio.run(measure(args))


if __name__ == '__main__':
    main()
