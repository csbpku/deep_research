from __future__ import annotations

import asyncio
import json
import re
import unicodedata
from collections.abc import AsyncIterator

import pytest

from ai_engine.llm.client import TextGenerationResult
from ai_engine.llm.priority import PrioritySlots
from ai_engine.reading import translation as tr
from ai_engine.text_chunking import count_text_tokens


@pytest.fixture(autouse=True)
def translation_environment(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("TRANSLATION_LLM", "openai:reader-fast")
    tr._cache.clear()
    tr._cache_bytes = 0


def result(*, truncated: bool = False) -> TextGenerationResult:
    return TextGenerationResult("", 20, 10, "reader-fast", "reader-fast", "openai", truncated=truncated)


def input_for(texts: list[str], **kwargs: str) -> tr.TranslationInput:
    return tr.TranslationInput(url="https://article.test/a", blocks=[tr.TranslationBlock(id=str(i), text=t) for i, t in enumerate(texts)], **kwargs)


async def collect(stream: AsyncIterator[str]) -> list[dict[str, object]]:
    return [json.loads(line) async for line in stream]


async def test_ndjson_first_row_arrives_before_provider_finishes(monkeypatch: pytest.MonkeyPatch) -> None:
    gate = asyncio.Event()
    async def provider(**kwargs: object) -> TextGenerationResult:
        callback = kwargs["on_delta"]
        await callback('{"i":0,"t":"第一段\\n保留换行"}\n')  # type: ignore[operator]
        await gate.wait()
        await callback('{"i":1,"t":"第二段"}\n')  # type: ignore[operator]
        return result()
    monkeypatch.setattr(tr, "stream_text", provider)
    stream = tr.translate(input_for(["First", "Second"]), user_id="reader", request_id="test")
    first = json.loads(await asyncio.wait_for(anext(stream), .2))
    assert first == {"i": 0, "t": "第一段\n保留换行"}
    assert not gate.is_set()
    gate.set()
    tail = await collect(stream)
    assert tail[-1] == {"type": "done", "cacheable": True}
    assert len(tr._cache) == 2


async def test_invalid_indices_duplicates_and_missing_rows_do_not_poison_cache(monkeypatch: pytest.MonkeyPatch) -> None:
    async def provider(**kwargs: object) -> TextGenerationResult:
        await kwargs["on_delta"]('invalid\n{"i":50,"t":"invented"}\n{"i":true,"t":"bad"}\n{"i":0,"t":"valid"}\n{"i":0,"t":"conflict"}\n{"i":1,"t":"good"}\n')  # type: ignore[operator]
        return result()
    monkeypatch.setattr(tr, "stream_text", provider)
    rows = await collect(tr.translate(input_for(["a", "b", "c"]), user_id="reader", request_id=None))
    assert any(row.get("i") == 0 and "error" in row for row in rows)
    assert any(row.get("i") == 2 and "error" in row for row in rows)
    assert list(tr._cache.values()) == ["good"]


async def test_truncation_never_commits_provisional_translations(monkeypatch: pytest.MonkeyPatch) -> None:
    async def provider(**kwargs: object) -> TextGenerationResult:
        await kwargs["on_delta"]('{"i":0,"t":"partial"}\n')  # type: ignore[operator]
        return result(truncated=True)
    monkeypatch.setattr(tr, "stream_text", provider)
    rows = await collect(tr.translate(input_for(["a"]), user_id="reader", request_id=None))
    assert rows[-1]["type"] == "error"
    assert not tr._cache


async def test_disconnect_cancels_a_producer_blocked_by_bounded_queue(monkeypatch: pytest.MonkeyPatch) -> None:
    stopped = asyncio.Event()
    async def provider(**kwargs: object) -> TextGenerationResult:
        try:
            for _ in range(200):
                await kwargs["on_delta"]('{"i":0,"t":"repeat"}\n')  # type: ignore[operator]
            return result()
        finally:
            stopped.set()
    monkeypatch.setattr(tr, "stream_text", provider)
    stream = tr.translate(input_for(["a"]), user_id="reader", request_id=None)
    await anext(stream)
    await asyncio.wait_for(stream.aclose(), .2)
    assert stopped.is_set()


async def test_long_block_cache_is_shared_but_short_titles_glossaries_and_models_are_isolated(monkeypatch: pytest.MonkeyPatch) -> None:
    calls = 0
    async def provider(**kwargs: object) -> TextGenerationResult:
        nonlocal calls
        calls += 1
        blocks = json.loads(str(kwargs["user_prompt"]))["blocks"]
        for block in blocks:
            await kwargs["on_delta"](tr.frame({"i": block["i"], "t": "translated"}))  # type: ignore[operator]
        return result()
    monkeypatch.setattr(tr, "stream_text", provider)
    for title, context in [("A", '{"outline":"A","glossary":""}'), ("B", '{"outline":"B","glossary":""}')]:
        await collect(tr.translate(input_for(["x" * 80, "Heading"], title=title, context=context), user_id="reader", request_id=None))
    assert len(tr._cache) == 3
    await collect(tr.translate(input_for(["x" * 80], context='{"glossary":"v2"}'), user_id="reader", request_id=None))
    assert len(tr._cache) == 4
    before = tr.translation_identity()
    monkeypatch.setenv("TRANSLATION_LLM", "openai:other")
    assert tr.translation_identity() != before
    assert calls == 3


async def test_ui_reserved_capacity_priority_and_cancelled_waiters() -> None:
    slots = PrioritySlots(2)
    release = asyncio.Event()
    started: list[str] = []
    async def work(name: str, ui: bool) -> None:
        async with slots.slot(ui):
            started.append(name)
            await release.wait()
    background = asyncio.create_task(work("running-bg", False))
    await asyncio.sleep(0)
    queued = asyncio.create_task(work("waiting-bg", False))
    ui = asyncio.create_task(work("reader", True))
    await asyncio.sleep(0)
    assert started == ["running-bg", "reader"]
    assert slots.active == 2
    queued.cancel()
    with pytest.raises(asyncio.CancelledError):
        await queued
    release.set()
    await asyncio.gather(background, ui)
    assert slots.active == slots.background_active == 0
    assert not any(slots.queues)


def test_ledger_estimator_preserves_old_conservative_values_while_reading_routes_25k_cjk_directly() -> None:
    text = ("Abc123 mixed 空白\n\t中文😀-.,\u3000\u00a0" * 100)
    old = 0
    for match in re.finditer(r"[A-Za-z0-9]+|[ \t\r\n]+|.", text, re.DOTALL):
        value = match.group()
        old += ((len(value) + 2) // 3 if value.isascii() and value.isalnum() else
                max(1, value.count("\n")) if value.isspace() else
                1 if value.isascii() else 3 if unicodedata.category(value[0]).startswith("S") else 2)
    assert count_text_tokens(text) == old
    assert count_text_tokens("中" * 25_000) == 50_000
    assert count_text_tokens("中" * 25_000, reading_context=True) == 32_500


def test_unicode_short_title_boundary_uses_codepoints_and_translation_route_is_optional(monkeypatch: pytest.MonkeyPatch) -> None:
    assert tr.cache_key("m", "zh", "😀" * 79, "A") != tr.cache_key("m", "zh", "😀" * 79, "B")
    assert tr.cache_key("m", "zh", "😀" * 80, "A") == tr.cache_key("m", "zh", "😀" * 80, "B")
    monkeypatch.delenv("TRANSLATION_LLM")
    monkeypatch.setenv("RESEARCH_ASSISTANT_LLM", "openai:assistant")
    assert tr.resolve_route("translation").spec == "openai:assistant"
    monkeypatch.setenv("TRANSLATION_LLM", "openai:dedicated")
    assert tr.resolve_route("translation").spec == "openai:dedicated"


async def test_fallback_model_output_is_returned_but_never_cached_under_primary(monkeypatch: pytest.MonkeyPatch) -> None:
    async def provider(**kwargs: object) -> TextGenerationResult:
        assert kwargs["disable_thinking"] is True
        await kwargs["on_delta"](tr.frame({"i": 0, "t": "fallback translation"}))  # type: ignore[operator]
        return TextGenerationResult("", 20, 10, "fallback", "fallback", "anthropic")
    monkeypatch.setattr(tr, "stream_text", provider)
    rows = await collect(tr.translate(input_for(["First"]), user_id="reader", request_id=None))
    assert rows[0]["t"] == "fallback translation"
    assert rows[-1] == {"type": "done", "cacheable": False}
    assert not tr._cache


@pytest.mark.parametrize("text,expected", [("中A文B", 5), ("中 文\n中", 6), ("abcd中文", 4), ("😀中😀", 8), ("", 0)])
def test_reading_estimate_rounds_cjk_once_across_grouped_runs(text: str, expected: int) -> None:
    assert count_text_tokens(text, reading_context=True) == expected
