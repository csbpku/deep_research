"""Read-only comparison with the pre-P0-2 reference oracle.

Run after migrations: DATABASE_URL=... uv run python -m tools.verify_url_references
Only aggregate counts/timings are printed; no article text or URLs are emitted.
The oracle uses the current governance table list, including the P2-1 review
checkpoint source, because those references must remain protected as well.
"""
from __future__ import annotations

import asyncio
import json
import os
import time
from collections import defaultdict
from typing import Any

import psycopg
from psycopg import sql
from psycopg.rows import dict_row

from ai_engine.radar.governance import governance as g
from ai_engine.radar.governance.governance import REFERENCE_TABLES

async def legacy_protected_ids(conn: Any, rows: list[dict[str, Any]]) -> dict[str, list[str]]:
    lookup: dict[str, set[str]] = defaultdict(set)
    for row in rows:
        lookup[str(row['id']).lower()].add(str(row['id']))
        lookup[str(row['canonicalUrl']).rstrip('/')].add(str(row['id']))
        if str(row['canonicalUrl']).startswith('https://github.com/'):
            lookup[str(row['canonicalUrl']).rstrip('/').casefold()].add(str(row['id']))
    protected: dict[str, set[str]] = defaultdict(set)
    for table in REFERENCE_TABLES:
        # Reference-bearing tables only; never enumerate users or credentials.
        async with conn.cursor(name='governance_refs_' + table) as cursor:
            cursor.itersize = 20
            await cursor.execute(sql.SQL('SELECT to_jsonb(t) AS record FROM {} t').format(sql.Identifier(table)))
            records = cursor
            async for record in records:
                g._protect_record(dict(record)['record'], table, lookup, protected)
    return {key: sorted(value) for key, value in protected.items()}


async def main() -> None:
    dsn = os.environ.get("DATABASE_URL")
    if not dsn:
        raise SystemExit("DATABASE_URL is required")
    async with await psycopg.AsyncConnection.connect(dsn, row_factory=dict_row) as conn:
        rows = list(await (await conn.execute('SELECT id, "canonicalUrl" FROM summaries')).fetchall())
        started = time.perf_counter()
        legacy = await legacy_protected_ids(conn, rows)
        legacy_ms = (time.perf_counter() - started) * 1000
        started = time.perf_counter()
        indexed = await g.protected_ids(conn, rows)
        indexed_ms = (time.perf_counter() - started) * 1000
        print(json.dumps({"summaries": len(rows), "protected": len(indexed),
                          "legacy_ms": legacy_ms, "indexed_ms": indexed_ms,
                          "equivalent": indexed == legacy}))
        if indexed != legacy:
            raise SystemExit("URL-reference protection differs from the legacy oracle")


if __name__ == "__main__":
    asyncio.run(main())
