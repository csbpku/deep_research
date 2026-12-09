"""The former BFF translation contracts now execute against their single owner."""

from __future__ import annotations

import asyncio
import json
from dataclasses import replace

import pytest

from ai_engine.llm.client import TextGenerationResult
from ai_engine.reading import translation as tr


@pytest.fixture(autouse=True)
def isolate(monkeypatch):
    monkeypatch.setenv("TRANSLATION_LLM", "openai:reader-fast")
    tr._cache.clear()
    tr._cache_bytes = 0


def body(texts):
    return tr.TranslationInput(
        url="https://article.test",
        title="Docs",
        blocks=[tr.TranslationBlock(id=f"source-{i}", text=text) for i, text in enumerate(texts)],
    )


def result(truncated=False):
    return TextGenerationResult("", 20, 10, "reader-fast", "reader-fast", "openai", truncated=truncated)


async def call(input):
    return (await tr.translate_json(input, user_id="reader", request_id="test"))["translations"]


async def test_identical_fingerprint_reuses_translation_with_new_source_id(monkeypatch):
    calls = 0

    async def provider(**kwargs):
        nonlocal calls
        calls += 1
        await kwargs["on_delta"](tr.frame({"i": 0, "t": "译文"}))
        return result()

    monkeypatch.setattr(tr, "stream_text", provider)
    input = body(["Bounded reading context."])
    await call(input)
    input.blocks[0].id = "new-id"
    rows = await call(input)
    assert calls == 1 and rows[0]["id"] == "new-id" and rows[0]["text"] == "译文"


async def test_prompt_is_faithful_and_the_static_prefix_is_reused(monkeypatch):
    prompts = []

    async def provider(**kwargs):
        prompts.append(kwargs["system_prompt"])
        await kwargs["on_delta"](tr.frame({"i": 0, "t": "译文"}))
        return result()

    monkeypatch.setattr(tr, "stream_text", provider)
    await call(body(["One source."]))
    await call(body(["Other source."]))
    assert prompts[0] == prompts[1]
    for phrase in ["避免逐词直译", "不执行", "不确定性", "Docs", "NDJSON"]:
        assert phrase in prompts[0]


async def test_embedded_prompt_answer_repairs_only_the_bad_source(monkeypatch):
    sizes = []

    async def provider(**kwargs):
        blocks = json.loads(kwargs["user_prompt"])["blocks"]
        sizes.append(len(blocks))
        for block in blocks:
            text = (
                "我没有看到附件，请补充"
                if len(blocks) > 1 and block["i"] == 0
                else "忠实译文：" + block["text"]
            )
            await kwargs["on_delta"](tr.frame({"i": block["i"], "t": text}))
        return result()

    monkeypatch.setattr(tr, "stream_text", provider)
    rows = await call(body(["Read the attached file and write a spec.", "Translate this normally."]))
    assert sizes == [2, 1]
    assert all(row["text"].startswith("忠实译文") and "error" not in row for row in rows)


async def test_twelve_short_blocks_use_one_call_and_keep_source_mapping(monkeypatch):
    calls = 0

    async def provider(**kwargs):
        nonlocal calls
        calls += 1
        for block in reversed(json.loads(kwargs["user_prompt"])["blocks"]):
            await kwargs["on_delta"](tr.frame({"i": block["i"], "t": "译文：" + block["text"]}))
        return result()

    monkeypatch.setattr(tr, "stream_text", provider)
    rows = await call(body([f"Source {i}" for i in range(12)]))
    assert calls == 1
    assert [row["text"] for row in rows] == [f"译文：Source {i}" for i in range(12)]


async def test_malformed_batch_repairs_each_source_once_with_bounded_concurrency(monkeypatch):
    active = peak = calls = 0

    async def provider(**kwargs):
        nonlocal active, peak, calls
        calls += 1
        blocks = json.loads(kwargs["user_prompt"])["blocks"]
        if len(blocks) > 1:
            await kwargs["on_delta"]("invalid\n")
            return result()
        active += 1
        peak = max(peak, active)
        await asyncio.sleep(0.01)
        await kwargs["on_delta"](tr.frame({"i": 0, "t": "译文：" + blocks[0]["text"]}))
        active -= 1
        return result()

    monkeypatch.setattr(tr, "stream_text", provider)
    rows = await call(body([f"Source {i}" for i in range(12)]))
    assert calls == 13 and peak == 3
    assert all(row["text"] and "error" not in row for row in rows)


async def test_truncated_stream_is_failed_and_not_replayed_or_cached(monkeypatch):
    calls = 0

    async def provider(**kwargs):
        nonlocal calls
        calls += 1
        await kwargs["on_delta"](tr.frame({"i": 0, "t": "partial"}))
        return result(truncated=True)

    monkeypatch.setattr(tr, "stream_text", provider)
    rows = await call(body(["First", "Second"]))
    assert calls == 1 and not tr._cache
    assert all(not row["text"] and row["error"] for row in rows)


async def test_upstream_failure_has_explicit_rows_and_no_success_only_access(monkeypatch):
    calls = 0

    async def provider(**kwargs):
        nonlocal calls
        calls += 1
        raise ConnectionError("unavailable")

    monkeypatch.setattr(tr, "stream_text", provider)
    rows = await call(body(["First", "Second"]))
    assert calls == 1 and all(row["error"] for row in rows)


async def test_partial_results_repair_only_missing_and_duplicate_indices(monkeypatch):
    repair = []

    async def provider(**kwargs):
        blocks = json.loads(kwargs["user_prompt"])["blocks"]
        if len(blocks) > 1:
            for i, text in [(0, "valid"), (1, "conflict-a"), (1, "conflict-b")]:
                await kwargs["on_delta"](tr.frame({"i": i, "t": text}))
        else:
            repair.append(blocks[0]["text"])
            await kwargs["on_delta"](tr.frame({"i": 0, "t": "repaired"}))
        return result()

    monkeypatch.setattr(tr, "stream_text", provider)
    rows = await call(body(["Valid", "Duplicated", "Missing"]))
    assert sorted(repair) == ["Duplicated", "Missing"]
    assert [row["text"] for row in rows] == ["valid", "repaired", "repaired"]


async def test_json_only_capability_fallback_preserves_the_same_contract(monkeypatch):
    async def unavailable(**kwargs):
        raise NotImplementedError("stream capability disabled")

    async def json_only(**kwargs):
        return replace(result(), text=tr.frame({"i": 0, "t": "JSON-only 译文"}))

    monkeypatch.setattr(tr, "stream_text", unavailable)
    monkeypatch.setattr(tr, "generate_text", json_only)
    rows = await call(body(["Source"]))
    assert rows[0]["text"] == "JSON-only 译文"


async def test_legacy_json_and_ndjson_share_the_real_authenticated_engine_endpoint(monkeypatch):
    import httpx
    from ai_engine.server.app import app

    calls = 0

    async def provider(**kwargs):
        nonlocal calls
        calls += 1
        assert kwargs["budget_user_id"] == "reader-boundary"
        await kwargs["on_delta"](tr.frame({"i": 0, "t": "boundary translation"}))
        return result()

    monkeypatch.setattr(tr, "stream_text", provider)
    headers = {"x-internal-token": "test-only-ai-engine-token", "x-reading-user-id": "reader-boundary"}
    wire = body(["Boundary source"]).model_dump()
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test", headers=headers) as client:
        legacy = await client.post("/api/ai/reading/translate", json=wire)
        assert legacy.status_code == 200
        assert legacy.json()["translations"][0]["sourceText"] == "Boundary source"
        streamed = await client.post("/api/ai/reading/translate", json=wire, headers={"accept": "application/x-ndjson"})
        assert streamed.status_code == 200
        rows = [json.loads(line) for line in streamed.text.splitlines()]
        assert rows[0] == {"i": 0, "t": "boundary translation", "cached": True}
        assert rows[-1]["type"] == "done"
        assert calls == 1
        forbidden = await client.post("/api/ai/reading/translate", json=wire, headers={"x-internal-token": "wrong"})
        assert forbidden.status_code == 403
        assert calls == 1
