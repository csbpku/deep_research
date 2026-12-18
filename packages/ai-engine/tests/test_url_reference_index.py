from __future__ import annotations

import os
import asyncio
from pathlib import Path
from typing import Any, AsyncIterator
from urllib.parse import urlsplit
from uuid import uuid4

import psycopg
import pytest
from psycopg import sql
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb

from ai_engine.radar.governance import governance as g
from tools.verify_url_references import legacy_protected_ids

DSN = os.environ.get("REFERENCE_TEST_DATABASE_URL", "")
if DSN:
    parsed = urlsplit(DSN)
    if parsed.hostname != "127.0.0.1" or parsed.path != "/p02_reference_test":
        raise RuntimeError("URL-reference tests require the dedicated localhost p02_reference_test DB")
pytestmark = [pytest.mark.requires_db, pytest.mark.skipif(not DSN, reason="isolated reference DB required")]


@pytest.fixture
async def conn() -> AsyncIterator[Any]:
    async with await psycopg.AsyncConnection.connect(DSN, row_factory=dict_row) as connection:
        # The actual installed function is generic over to_jsonb(NEW). Session
        # tables let every table name exercise free text/JSON, key changes and
        # TRUNCATE without inventing unrelated domain/FK fixtures. Native
        # trigger installation is checked separately; the real corpus oracle
        # comparison is also run against the unchanged 20 native tables.
        await connection.execute("CREATE TEMP TABLE url_references (LIKE public.url_references INCLUDING ALL) ON COMMIT DROP")
        await connection.execute("CREATE TEMP TABLE url_reference_state (LIKE public.url_reference_state INCLUDING ALL) ON COMMIT DROP")
        await connection.execute("INSERT INTO url_reference_state(id,ready) VALUES(1,true)")
        for table in g.REFERENCE_TABLES:
            keys = ("issueId", "summaryId") if table == "topic_issue_candidates" else ("id",)
            columns = ",".join('"' + key + '" uuid DEFAULT gen_random_uuid()' for key in keys)
            primary = ",".join('"' + key + '"' for key in keys)
            await connection.execute(sql.SQL(
                'CREATE TEMP TABLE {} (' + columns + ', PRIMARY KEY(' + primary + '), '
                'body text, meta jsonb, "targetType" text, "targetId" uuid, status text, "ownerRepo" text) ON COMMIT DROP'
            ).format(sql.Identifier(table)))
            await connection.execute(sql.SQL(
                'CREATE TRIGGER sync_url_references AFTER INSERT OR UPDATE OR DELETE ON {} '
                'FOR EACH ROW EXECUTE FUNCTION public.sync_url_references({})'
            ).format(sql.Identifier(table), sql.SQL(',').join(map(sql.Literal, keys))))
            await connection.execute(sql.SQL(
                'CREATE TRIGGER truncate_url_references AFTER TRUNCATE ON {} '
                'FOR EACH STATEMENT EXECUTE FUNCTION public.truncate_url_references()'
            ).format(sql.Identifier(table)))
        yield connection
        await connection.rollback()


async def insert(connection: Any, table: str, body: str, **extra: Any) -> None:
    data = {"body": body, "meta": Jsonb({}), "targetType": "summary", "targetId": uuid4(),
            "status": "pinned", "ownerRepo": "fixture/unrelated", **extra}
    await connection.execute(sql.SQL('INSERT INTO {} ({}) VALUES ({})').format(
        sql.Identifier(table), sql.SQL(',').join(map(sql.Identifier, data)),
        sql.SQL(',').join(sql.Placeholder() for _ in data),
    ), tuple(data.values()))


async def compare(connection: Any, rows: list[dict[str, Any]]) -> dict[str, list[str]]:
    expected = await legacy_protected_ids(connection, rows)
    actual = await g.protected_ids(connection, rows)
    assert actual == expected
    assert bool(await g.protected_ids(connection, rows, stop_after_first=True)) == bool(expected)
    return actual


async def test_native_installation_covers_all_reference_sources(conn: Any) -> None:
    rows = await (await conn.execute("""
        SELECT c.relname, count(*) AS triggers FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid
        WHERE c.relnamespace='public'::regnamespace
          AND t.tgname IN ('sync_url_references','truncate_url_references')
        GROUP BY c.relname
    """)).fetchall()
    assert {row['relname']: row['triggers'] for row in rows} == dict.fromkeys(g.REFERENCE_TABLES, 2)


async def test_all_reference_write_paths_preserve_free_text_and_delete_sync(conn: Any) -> None:
    sid, url = str(uuid4()), 'https://example.org/reference-' + uuid4().hex
    rows = [{'id': sid, 'canonicalUrl': url}]
    for table in g.REFERENCE_TABLES:
        await insert(conn, table, 'Free-text citation: ' + url + '?utm_source=fixture#anchor')
    assert (await compare(conn, rows))[sid] == sorted(g.REFERENCE_TABLES)
    for table in g.REFERENCE_TABLES:
        await conn.execute(sql.SQL('UPDATE {} SET body=%s').format(sql.Identifier(table)), ('unrelated',))
        result = await compare(conn, rows)
        assert table not in result.get(sid, [])
        await conn.execute(sql.SQL('DELETE FROM {}').format(sql.Identifier(table)))
    assert not await compare(conn, rows)


async def test_json_urls_unicode_boundaries_and_coarse_key_false_positives(conn: Any) -> None:
    sid = str(uuid4())
    target = 'https://example.org/trailing.;?page=2'
    rows = [{'id': sid, 'canonicalUrl': target}]
    await insert(conn, 'researches', 'https://example.org/trailing.;?page=1')
    assert not await compare(conn, rows)
    await conn.execute('DELETE FROM researches')
    await insert(conn, 'researches', '', meta=Jsonb({'nested': ['https://EXAMPLE.ORG/trailing.;?page=2&utm_source=x#part']}))
    assert await compare(conn, rows)
    await conn.execute('DELETE FROM researches')
    for before, after in [('', ''), (' ', ' '), ('a', ''), ('é', ''), ('𐐀', ''), ('☃', ''), ('', 'z'), ('\\n', '')]:
        await insert(conn, 'ai_research_conversation_messages', before + sid + after)
        await compare(conn, [{'id': sid, 'canonicalUrl': 'https://unrelated.invalid/'}])
        await conn.execute('DELETE FROM ai_research_conversation_messages')


async def test_url_whitespace_and_github_casefold_match_the_original(conn: Any) -> None:
    sid, url = str(uuid4()), 'https://example.org/whitespace'
    rows = [{'id': sid, 'canonicalUrl': url}]
    for char in ['\t', '\n', '\x1c', '\u0085', '\u00a0', '\u1680', '\u2000', '\u2028', '\u202f', '\u205f', '\u3000', '\u200b']:
        await insert(conn, 'researches', url + char + 'trailing')
        await compare(conn, rows)
        await conn.execute('DELETE FROM researches')
    for owner in ['OWNER/Repo', 'İ/Repo', 'Straße/Repo?utm_source=UPPER', 'K/Repo']:
        target = 'https://github.com/' + owner.casefold()
        await insert(conn, 'radar_tracked_repos', '', ownerRepo=owner)
        assert await compare(conn, [{'id': sid, 'canonicalUrl': target}])
        await conn.execute('DELETE FROM radar_tracked_repos')


async def test_bookmark_pin_own_id_key_updates_and_truncate_contract(conn: Any) -> None:
    sid, url = str(uuid4()), 'https://example.org/lifecycle'
    rows = [{'id': sid, 'canonicalUrl': url}]
    await insert(conn, 'comments', '', id=sid)
    assert not await compare(conn, rows)
    await insert(conn, 'user_bookmarks', url, targetType='research')
    assert not await compare(conn, rows)
    await conn.execute('UPDATE user_bookmarks SET "targetType"=\'summary\'')
    assert await compare(conn, rows)
    await conn.execute('TRUNCATE user_bookmarks')
    assert not await compare(conn, rows)
    await insert(conn, 'radar_tracked_repos', url, status='discovered')
    assert not await compare(conn, rows)
    await conn.execute('UPDATE radar_tracked_repos SET status=\'pinned\'')
    assert await compare(conn, rows)
    await conn.execute('UPDATE radar_tracked_repos SET id=gen_random_uuid(), body=\'unrelated\'')
    assert not await compare(conn, rows)


async def test_incomplete_backfill_fails_closed_instead_of_reporting_no_references(conn: Any) -> None:
    await conn.execute('UPDATE url_reference_state SET ready=false')
    with pytest.raises(RuntimeError, match='backfill is not ready'):
        await g.protected_ids(conn, [{'id': str(uuid4()), 'canonicalUrl': 'https://example.org/'}])


@pytest.mark.parametrize("mutation", ["update", "delete"])
async def test_native_backfill_waits_for_writer_and_never_resurrects_stale_references(mutation: str) -> None:
    migration = (
        Path(__file__).resolve().parents[3]
        / "apps/web/prisma/migrations/20261208000031_url_reference_backfill/migration.sql"
    ).read_text().replace("'ai_chat_sessions', 'ai_chat_messages', ", "")
    uid, rid, sid = uuid4(), uuid4(), str(uuid4())
    old_url = "https://example.org/backfill-old-" + uuid4().hex
    new_url = "https://example.org/backfill-new-" + uuid4().hex
    async with await psycopg.AsyncConnection.connect(DSN, row_factory=dict_row, autocommit=True) as control:
        await control.execute('INSERT INTO users(id,email,name,"updatedAt") VALUES(%s,%s,%s,now())', (uid, uuid4().hex + '@e2e.local', 'Reference fixture'))
        await control.execute('INSERT INTO researches(id,type,title,body,"authorId","updatedAt") VALUES(%s,%s,%s,%s,%s,now())', (rid, 'research', 'Backfill fixture', old_url, uid))
        try:
            async with await psycopg.AsyncConnection.connect(DSN) as writer:
                if mutation == "update":
                    await writer.execute('UPDATE researches SET body=%s WHERE id=%s', (new_url, rid))
                else:
                    await writer.execute('DELETE FROM researches WHERE id=%s', (rid,))
                async with await psycopg.AsyncConnection.connect(DSN) as backfill:
                    pid = backfill.info.backend_pid
                    task = asyncio.create_task(backfill.execute(migration))
                    try:
                        # Observe a real lock wait, rather than relying on timing.
                        async with asyncio.timeout(4):
                            while True:
                                row = await (await control.execute('SELECT cardinality(pg_blocking_pids(%s)) AS waiting', (pid,))).fetchone()
                                if row['waiting']:
                                    break
                                await asyncio.sleep(0.01)
                        await writer.commit()
                        await asyncio.wait_for(task, timeout=5)
                        await backfill.commit()
                    finally:
                        if not task.done():
                            task.cancel()
                            await asyncio.gather(task, return_exceptions=True)
            old = [{'id': sid, 'canonicalUrl': old_url}]
            assert not await g.protected_ids(control, old)
            if mutation == "update":
                async with control.transaction():
                    assert await compare(control, [{'id': sid, 'canonicalUrl': new_url}])
            else:
                assert not await g.protected_ids(control, [{'id': sid, 'canonicalUrl': new_url}])
        finally:
            await control.execute('DELETE FROM researches WHERE id=%s', (rid,))
            await control.execute('DELETE FROM users WHERE id=%s', (uid,))


async def test_unicode_path_host_keys_and_unicode_host_fallback_remain_lossless(conn: Any) -> None:
    sid = str(uuid4())
    for raw, target in [
        ('https://example.org/路径?utm_source=x', 'https://example.org/路径'),
        ('https://K.example.org/path', 'https://k.example.org/path'),
        ('https://İ.example.org/path', 'https://i̇.example.org/path'),
    ]:
        await insert(conn, 'researches', raw)
        assert await compare(conn, [{'id': sid, 'canonicalUrl': target}])
        await conn.execute('DELETE FROM researches')
