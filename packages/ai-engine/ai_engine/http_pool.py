"""Lifespan-owned HTTP/2 transports with per-call clients/cookie jars.

Raw clients remain usable in CLIs/tests without a running application lifespan.
Pinned SSRF requests use separate pools for each original origin AND validated IP.
"""
from __future__ import annotations

import asyncio
import hashlib
from urllib.request import getproxies_environment, proxy_bypass_environment  # type: ignore[attr-defined]
from collections import OrderedDict
from collections.abc import AsyncIterator
from typing import Any, cast
from weakref import WeakKeyDictionary

import httpx


class _Body(httpx.AsyncByteStream):
    def __init__(self, body: httpx.AsyncByteStream, release: Any) -> None:
        self.body, self.release = body, release
        self.closed = False

    async def __aiter__(self) -> AsyncIterator[bytes]:
        async for chunk in self.body:
            yield chunk

    async def aclose(self) -> None:
        if not self.closed:
            self.closed = True
            try:
                await self.body.aclose()
            finally:
                self.release()


class HttpPool:
    def __init__(self, *, max_origins: int = 32) -> None:
        self.max_origins = max_origins
        self.owners = 1
        self.transports: OrderedDict[str, httpx.AsyncHTTPTransport] = OrderedDict()
        self.active: dict[str, int] = {}
        self.lock = asyncio.Lock()

    async def send(self, request: httpx.Request, *, trust_env: bool) -> httpx.Response:
        key = str(request.extensions.get("safe_origin", "default"))
        proxies = getproxies_environment() if trust_env else {}
        proxy = None if proxy_bypass_environment(request.url.netloc.decode(), proxies) else (
            proxies.get(request.url.scheme) or proxies.get("all")
        )
        # Environment proxy/TLS behavior is part of the calling contract.
        # No proxy URL or credential is exposed in metrics/logs.
        key += ":" + hashlib.sha256(str((proxy, trust_env)).encode()).hexdigest()[:16]
        async with self.lock:
            if key not in self.transports:
                # Never evict an in-flight streaming body. Bound distinct
                # pinned origins with backpressure rather than unbounded pools.
                while len(self.transports) >= self.max_origins:
                    idle = next((k for k in self.transports if not self.active.get(k)), None)
                    if idle is None:
                        break
                    await self.transports.pop(idle).aclose()
                    self.active.pop(idle, None)
                if len(self.transports) >= self.max_origins:
                    raise httpx.PoolTimeout("HTTP origin pool is busy", request=request)
                self.transports[key] = await asyncio.to_thread(httpx.AsyncHTTPTransport,
                    http2=True, proxy=proxy, trust_env=trust_env, limits=httpx.Limits(
                        max_connections=32 if key.startswith("default:") else 4,
                        max_keepalive_connections=8 if key.startswith("default:") else 1,
                        keepalive_expiry=30,
                    ),
                )
            transport = self.transports[key]
            self.transports.move_to_end(key)
            self.active[key] = self.active.get(key, 0) + 1
        def release() -> None:
            self.active[key] -= 1
        try:
            response = await transport.handle_async_request(request)
            if response.is_closed:
                release()
            else:
                response.stream = _Body(cast(httpx.AsyncByteStream, response.stream), release)
            return response
        except BaseException:
            release()
            raise

    async def close(self) -> None:
        await asyncio.gather(*(transport.aclose() for transport in self.transports.values()))
        self.transports.clear()


class _BorrowedTransport(httpx.AsyncBaseTransport):
    def __init__(self, pool: HttpPool, *, trust_env: bool) -> None:
        self.pool = pool
        self.trust_env = trust_env

    async def handle_async_request(self, request: httpx.Request) -> httpx.Response:
        return await self.pool.send(request, trust_env=self.trust_env)

    async def aclose(self) -> None:
        pass  # Only the lifespan owns the underlying transport.


_pools: WeakKeyDictionary[asyncio.AbstractEventLoop, HttpPool] = WeakKeyDictionary()


def start_http_pool() -> HttpPool:
    loop = asyncio.get_running_loop()
    pool = _pools.get(loop)
    if pool is not None:
        pool.owners += 1
        return pool
    pool = HttpPool()
    _pools[loop] = pool
    return pool


async def close_http_pool(pool: HttpPool) -> None:
    pool.owners -= 1
    if pool.owners:
        return
    loop = asyncio.get_running_loop()
    if _pools.get(loop) is pool:
        _pools.pop(loop)
    await pool.close()


def pooled_client(**kwargs: Any) -> httpx.AsyncClient:
    pool = _pools.get(asyncio.get_running_loop())
    # Custom TLS/proxy/transports must retain their caller's exact behavior.
    if pool is not None and kwargs.get("http2", True) is not False and not any(k in kwargs for k in ("transport", "verify", "cert", "proxy", "mounts", "limits", "http1")):
        kwargs["transport"] = _BorrowedTransport(pool, trust_env=kwargs.get("trust_env", True))
    kwargs.setdefault("http2", True)
    return httpx.AsyncClient(**kwargs)
