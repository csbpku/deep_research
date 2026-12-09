"""Local concurrent fetch + real HTML/PDF import canary; never use a live DB.

DATABASE_URL must name a perf_* fixture. Run once against each frozen source:
  python tools/benchmark_event_loop.py --seconds 20 --output canary.json
The result separates latency, throughput, queue depth and failures.
"""
from __future__ import annotations

import argparse
import asyncio
import hashlib
import json
import os
import sys
from contextlib import nullcontext
import time
import uuid
from pathlib import Path
from typing import Any, ContextManager
from urllib.parse import urlsplit

from psycopg.rows import dict_row
from psycopg_pool import AsyncConnectionPool


def percentile(values: list[float], fraction: float) -> float:
    return sorted(values)[min(len(values)-1, int((len(values)-1)*fraction))] if values else 0.0


async def run(seconds: float, rate: float = 0.0) -> dict[str, Any]:
    scheduling: ContextManager[None]
    try:
        from ai_engine.blocking import parser_scheduler
        scheduling = parser_scheduler()
    except ImportError:
        scheduling = nullcontext()
    with scheduling:
        return await _run(seconds, rate)


async def _run(seconds: float, rate: float) -> dict[str, Any]:
    dsn = os.environ["DATABASE_URL"]
    if not urlsplit(dsn).path.startswith("/perf_"):
        raise ValueError("Use a dedicated perf_* benchmark database")
    import fitz  # type: ignore[import-untyped]
    from ai_engine.fetcher.safe_fetch import safe_fetch
    from ai_engine.radar.submission_worker import _create_summary_for_file
    # The BEFORE tree intentionally has no HTTP-pool module.
    try:
        from ai_engine.http_pool import close_http_pool, start_http_pool
        http_pool = start_http_pool()
    except ImportError:
        http_pool = None

    doc = fitz.open()
    for index in range(60):
        page = doc.new_page()
        page.insert_textbox(fitz.Rect(30,30,565,810), (f"Page {index}. Verified technical evidence. " * 20 + "\n") * 12, fontsize=8)
    pdf = doc.tobytes()
    doc.close()
    html = ("<html><title>Benchmark evidence</title><body><article>" +
            ''.join(f"<p>Section {i}. Reproducible technical evidence and bounded asynchronous parsing.</p>" for i in range(1800)) +
            "</article></body></html>").encode()

    async def serve(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        try:
            await reader.readuntil(b"\r\n\r\n")
            writer.write(b"HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: " + str(len(html)).encode() + b"\r\nConnection: close\r\n\r\n" + html)
            await writer.drain()
        finally:
            writer.close()
            await writer.wait_closed()

    server = await asyncio.start_server(serve, "127.0.0.1", 0)
    port = server.sockets[0].getsockname()[1]
    lag: list[float] = []
    latencies: list[float] = []
    failures: list[str] = []
    completed = 0
    active = 0
    peak_active = 0
    pool = AsyncConnectionPool(dsn, min_size=1, max_size=4, open=False, kwargs={"row_factory":dict_row})
    await pool.open()
    await pool.wait()
    started = time.monotonic()
    deadline = started + seconds

    async def timer() -> None:
        target = time.monotonic()+0.05
        while time.monotonic()<deadline:
            await asyncio.sleep(max(0,target-time.monotonic()))
            lag.append(max(0,time.monotonic()-target)*1000)
            target += 0.05

    async def worker(index: int) -> None:
        nonlocal completed, active, peak_active
        next_batch = started
        while time.monotonic()<deadline:
            if rate > 0:
                await asyncio.sleep(max(0,next_batch-time.monotonic()))
                next_batch += 4/rate
                if time.monotonic() >= deadline:
                    break
            active += 1
            peak_active = max(peak_active,active)
            began = time.monotonic()
            try:
                fetched = await safe_fetch(f"http://localhost:{port}/article", allow_localhost=True, extra_allowed_ports=(port,))
                kind = "pdf" if index%2 == 0 else "html"
                content = pdf if kind == "pdf" else fetched.content
                nonce = uuid.uuid4().hex
                await _create_summary_for_file(pool, submitter_id=str(uuid.uuid4()), filename=f"{nonce}.{kind}",
                    content=content, sha256=hashlib.sha256(nonce.encode()).hexdigest(), file_kind=kind)
                completed += 1
                latencies.append((time.monotonic()-began)*1000)
            except Exception as exc:
                failures.append(type(exc).__name__)
                await asyncio.sleep(.05)
            finally:
                active -= 1
    try:
        await asyncio.gather(timer(),*(worker(i) for i in range(4)))
    finally:
        server.close()
        await server.wait_closed()
        await pool.close()
        if http_pool is not None:
            await close_http_pool(http_pool)
    elapsed = time.monotonic()-started
    return {"seconds":elapsed,"offered_imports_per_second":rate or "saturation","python_thread_switch_seconds":sys.getswitchinterval(),"timer_ms":50,"lag_ms":{k:percentile(lag,v) for k,v in [("p50",.5),("p95",.95),("p99",.99),("max",1)]},
            "samples":len(lag),"imports":completed,"imports_per_second":completed/elapsed,"peak_active":peak_active,
            "import_ms":{k:percentile(latencies,v) for k,v in [("p50",.5),("p95",.95),("p99",.99)]},
            "failures":failures,"pdf_pages":60,"html_bytes":len(html)}


def main() -> None:
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--seconds",type=float,default=60)
    parser.add_argument("--rate",type=float,default=0,help="Offered imports/second in bursts of four; 0 saturates")
    parser.add_argument("--output",type=Path,required=True)
    args=parser.parse_args()
    result=asyncio.run(run(args.seconds,args.rate))
    args.output.write_text(json.dumps(result,indent=2))
    print(json.dumps(result))


if __name__ == "__main__":
    main()
