from __future__ import annotations

import asyncio
import threading

import pytest

from ai_engine.blocking import run_blocking


async def test_cancellation_holds_parser_slot_until_thread_has_finished() -> None:
    started, release, second = threading.Event(), threading.Event(), threading.Event()
    def first() -> None:
        started.set()
        release.wait(2)
    task = asyncio.create_task(run_blocking(first))
    await asyncio.to_thread(started.wait, 1)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    following = asyncio.create_task(run_blocking(second.set))
    await asyncio.sleep(.02)
    assert not second.is_set()
    release.set()
    await asyncio.wait_for(following, 1)
    assert second.is_set()


async def test_parser_failure_releases_capacity() -> None:
    def fail() -> None:
        raise ValueError("bad document")
    with pytest.raises(ValueError, match="bad document"):
        await run_blocking(fail)
    assert await asyncio.wait_for(run_blocking(lambda: "next document"), 1) == "next document"


def test_parser_scheduler_restores_process_setting_after_nested_lifespans() -> None:
    import sys
    from ai_engine.blocking import parser_scheduler
    original = sys.getswitchinterval()
    with parser_scheduler():
        assert sys.getswitchinterval() <= .001
        with parser_scheduler():
            assert sys.getswitchinterval() <= .001
        assert sys.getswitchinterval() <= .001
    assert sys.getswitchinterval() == original
