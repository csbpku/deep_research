"""Bounded two-lane scheduling shared by every provider call in one loop."""
from __future__ import annotations

import asyncio
from collections import deque
from contextlib import asynccontextmanager
from contextvars import ContextVar
from collections.abc import AsyncIterator

interactive_call: ContextVar[bool] = ContextVar("interactive_llm_call", default=False)


def is_interactive(operation: str) -> bool:
    return operation.startswith(("reading.", "reader.", "research_assistant.", "research.chat", "research_chat", "chat.", "radar.chat")) or ".chat" in operation


class PrioritySlots:
    """Reserve one slot for UI calls; bound starvation to eight UI grants.

    In-flight work is never preempted. Cancelled queued and just-granted
    callers both return their capacity without leaking a permit.
    """

    def __init__(self, capacity: int) -> None:
        self.capacity = max(1, capacity)
        self.active = self.background_active = self.streak = 0
        self.queues: tuple[deque[asyncio.Future[None]], deque[asyncio.Future[None]]] = (deque(), deque())

    def _pump(self) -> None:
        for queue in self.queues:
            while queue and queue[0].cancelled():
                queue.popleft()
        while self.active < self.capacity:
            background_ok = bool(self.queues[0]) and self.background_active < max(1, self.capacity - 1)
            ui = bool(self.queues[1]) and (self.streak < 8 or not background_ok)
            lane = 1 if ui else 0
            if not ui and not background_ok:
                return
            future = self.queues[lane].popleft()
            if future.cancelled():
                continue
            self.active += 1
            self.background_active += int(lane == 0)
            self.streak = self.streak + 1 if ui else 0
            future.set_result(None)

    @asynccontextmanager
    async def slot(self, interactive: bool) -> AsyncIterator[None]:
        lane = int(interactive)
        future = asyncio.get_running_loop().create_future()
        self.queues[lane].append(future)
        self._pump()
        try:
            await asyncio.shield(future)
        except BaseException:
            if future.done() and not future.cancelled():
                self.active -= 1
                self.background_active -= int(lane == 0)
            else:
                future.cancel()
                self.queues[lane].remove(future)
            self._pump()
            raise
        try:
            yield
        finally:
            self.active -= 1
            self.background_active -= int(lane == 0)
            self._pump()
