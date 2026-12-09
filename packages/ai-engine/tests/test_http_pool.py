from __future__ import annotations

import asyncio

import httpx
import pytest

from ai_engine.http_pool import close_http_pool, pooled_client, start_http_pool
from ai_engine.text_chunking import count_text_tokens


async def test_transport_reuse_without_shared_cookie_or_header_state(monkeypatch: pytest.MonkeyPatch) -> None:
    seen = []
    async def handle(self, request):
        seen.append(dict(request.headers))
        return httpx.Response(200, headers={"set-cookie": "secret=one; Path=/"}, request=request, content=b"ok")
    monkeypatch.setattr(httpx.AsyncHTTPTransport, "handle_async_request", handle)
    pool = start_http_pool()
    try:
        async with pooled_client(trust_env=False, headers={"Authorization": "first"}) as client:
            await client.get("https://example.test/one")
            await client.get("https://example.test/two")
        async with pooled_client(trust_env=False) as client:
            await client.get("https://example.test/three")
        assert len(pool.transports) == 1
        assert seen[1]["cookie"] == "secret=one"
        assert "cookie" not in seen[2] and "authorization" not in seen[2]
        assert all(value == 0 for value in pool.active.values())
        async with pooled_client(trust_env=False) as client:
            for host in ["first.test", "second.test"]:
                request = client.build_request("GET", "https://8.8.8.8/", extensions={"safe_origin": host})
                await client.send(request)
        assert len(pool.transports) == 3  # same pinned IP never merges original hosts
    finally:
        await close_http_pool(pool)


def test_token_estimate_matches_previous_budget_for_mixed_text() -> None:
    import random
    import re
    import unicodedata
    rng = random.Random(42)
    alphabet = 'abcXYZ 012!?\r\n\t\v' + '中文关系Δ☀∑💡\u2003\u2028'
    for _ in range(200):
        text = ''.join(rng.choices(alphabet, k=1000))
        expected = 0
        for match in re.finditer(r"[A-Za-z0-9]+|[ \t\r\n]+|.", text, re.DOTALL):
            value = match.group()
            expected += ((len(value)+2)//3 if value.isascii() and value.isalnum() else
                         max(1,value.count('\n')) if value.isspace() else
                         1 if value.isascii() else 3 if unicodedata.category(value[0]).startswith('S') else 2)
        assert count_text_tokens(text) == expected


async def test_async_dns_does_not_stall_timer(monkeypatch: pytest.MonkeyPatch) -> None:
    import socket
    import time
    from ai_engine.fetcher.safe_fetch import _resolve_ips
    def slow(*args, **kwargs):
        time.sleep(0.08)
        return [(socket.AF_INET, socket.SOCK_STREAM, 6, '', ('8.8.8.8', 0))]
    monkeypatch.setattr(socket, 'getaddrinfo', slow)
    task = asyncio.create_task(_resolve_ips('fixture.test'))
    await asyncio.sleep(0.01)
    assert not task.done()
    assert await task == ['8.8.8.8']


async def test_overlapping_lifespans_share_until_last_owner_closes() -> None:
    first = start_http_pool()
    second = start_http_pool()
    assert first is second
    await close_http_pool(first)
    assert second.owners == 1
    async with pooled_client(trust_env=False) as client:
        assert client._transport.pool is second
    await close_http_pool(second)
