"""Measure real durable checkpoint/source-row writes on an isolated perf_* DB.

Run this same script against frozen BEFORE and AFTER source trees. It emits
per-table insert/update deltas; observers and unrelated DBs are excluded.
"""
from __future__ import annotations

import argparse
import asyncio
import json
import os
import time
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, cast
from urllib.parse import urlsplit

from ai_engine.adapters.base import AdapterSource
from ai_engine.job_runner.db_store import DbJobStore
from ai_engine.job_runner.models import JobLease
from ai_engine.job_runner.store import make_job_snapshot


async def run(samples: int, interval: float) -> dict[str, Any]:
    dsn = os.environ["DATABASE_URL"]
    if not urlsplit(dsn).path.startswith("/perf_"):
        raise ValueError("Use a dedicated perf_* benchmark database")
    store = DbJobStore(dsn=dsn, min_size=1, max_size=1)
    await store.open()
    async def stats() -> dict[str, Any]:
        async with store.pool.connection() as conn:
            await conn.execute("SELECT pg_stat_force_next_flush()")
        await asyncio.sleep(1.1)
        async with store.pool.connection() as conn:
            rows = await (await conn.execute("SELECT relname,n_tup_ins,n_tup_upd,n_tup_del FROM pg_stat_user_tables "
                "WHERE relname IN ('ai_research_jobs','ai_research_sources')")).fetchall()
            typed_rows = cast(list[dict[str, Any]], rows)
            return {row["relname"]:{k:int(v) for k,v in row.items() if k!='relname'} for row in typed_rows}
    try:
        user_id = str(uuid.uuid4())
        async with store.pool.connection() as conn:
            await conn.execute('INSERT INTO users(id,email,name,"updatedAt") VALUES (%s,%s,%s,now())',
                               (user_id,user_id+'@benchmark.test','checkpoint fixture'))
        snapshot=make_job_snapshot(topic="Checkpoint write amplification fixture",requester_id=user_id,report_type="research_report")
        await store.enqueue(snapshot)
        lease=JobLease(snapshot.job_id,"benchmark","benchmark",datetime.now(timezone.utc)+timedelta(minutes=10),15)
        async with store.pool.connection() as conn:
            await conn.execute('UPDATE ai_research_jobs SET status=%s,"lockedBy"=%s WHERE id=%s',('running','benchmark',lease.job_id))
        sources=tuple(AdapterSource(source_ref={"type":"url","value":f"https://example.test/{i}"},
            canonical_key=f"source-{i}",title=f"Source {i}",snippet="Captured evidence. "*500,
            score=1,step_captured="search") for i in range(20))
        before=await stats()
        started=time.monotonic()
        for i in range(samples):
            await store.record_progress(lease,current_step="search" if i<samples*2//3 else "write",
                token_in=100*i,token_out=i,cost_cents=i//10,sources=sources,
                output_text="Report checkpoint "+str(i),prune_sources=i==samples-1)
            if i+1<samples:
                await asyncio.sleep(max(0,started+(i+1)*interval-time.monotonic()))
        elapsed=time.monotonic()-started
        after=await stats()
        async with store.pool.connection() as conn:
            job=cast(dict[str, Any] | None, await (await conn.execute('SELECT "outputText","tokenInputTotal" FROM ai_research_jobs WHERE id=%s',(lease.job_id,))).fetchone())
            count=cast(dict[str, Any] | None, await (await conn.execute('SELECT count(*) n FROM ai_research_sources WHERE "jobId"=%s',(lease.job_id,))).fetchone())
        assert job and job["outputText"]=="Report checkpoint "+str(samples-1)
        assert job["tokenInputTotal"]==100*(samples-1) and count and count["n"]==20
        return {"samples":samples,"interval_seconds":interval,"seconds":elapsed,"sources":20,
                "delta":{table:{key:after[table][key]-value for key,value in values.items()} for table,values in before.items()},
                "final_checkpoint_exact":True,"final_sources_exact":True}
    finally:
        await store.close()


def main() -> None:
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--samples",type=int,default=120)
    parser.add_argument("--interval",type=float,default=.5)
    parser.add_argument("--output",type=Path,required=True)
    args=parser.parse_args()
    result=asyncio.run(run(args.samples,args.interval))
    args.output.write_text(json.dumps(result,indent=2))
    print(json.dumps(result))


if __name__=="__main__":
    main()
