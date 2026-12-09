"""Bound CPU-heavy parser concurrency while keeping the asyncio loop responsive.

One parser runs at a time on the 2-vCPU target. Cancellation does not release
its slot until the underlying thread has actually finished.
"""
from __future__ import annotations

import asyncio
import sys
import threading
from contextlib import contextmanager
from collections.abc import Callable, Iterator
from typing import ParamSpec, TypeVar
from weakref import WeakKeyDictionary

P = ParamSpec("P")
T = TypeVar("T")
_slots: WeakKeyDictionary[asyncio.AbstractEventLoop, asyncio.Semaphore] = WeakKeyDictionary()


async def run_blocking(function: Callable[P, T], *args: P.args, **kwargs: P.kwargs) -> T:
    loop = asyncio.get_running_loop()
    slot = _slots.setdefault(loop, asyncio.Semaphore(1))
    await slot.acquire()
    task = asyncio.create_task(asyncio.to_thread(function, *args, **kwargs))

    def finished(done: asyncio.Task[T]) -> None:
        slot.release()
        if not done.cancelled():
            done.exception()  # observe failures even after the caller disconnects

    task.add_done_callback(finished)
    return await asyncio.shield(task)


_scheduler_lock = threading.Lock()
_scheduler_users = 0
_original_switch_interval = 0.005


@contextmanager
def parser_scheduler() -> Iterator[None]:
    """Keep parser threads from holding the GIL for multiple 5ms quanta.

    This process-wide CPython setting changes scheduling, not parsing or
    validation. Restore it after the last overlapping application lifespan.
    """
    global _scheduler_users, _original_switch_interval
    with _scheduler_lock:
        if _scheduler_users == 0:
            _original_switch_interval = sys.getswitchinterval()
            sys.setswitchinterval(min(_original_switch_interval, 0.0005))
        _scheduler_users += 1
    try:
        yield
    finally:
        with _scheduler_lock:
            _scheduler_users -= 1
            if _scheduler_users == 0:
                sys.setswitchinterval(_original_switch_interval)
