"""AI research follow-up chat endpoint — SSE contract with the fake adapter."""

from __future__ import annotations

from collections.abc import Awaitable, Callable

import pytest
from fastapi import FastAPI, Request
from fastapi.testclient import TestClient

from ai_engine.adapters.fake import FakeAdapter
from ai_engine.adapters.base import ResearchRequest
from ai_engine.llm.usage_audit import _resolve_user_id
from ai_engine.server.research_chat import _clean_model_text, router


def _make_client() -> TestClient:
    app = FastAPI()
    app.include_router(router)
    app.state.adapter = FakeAdapter()

    @app.middleware("http")
    async def set_request_id(request: Request, call_next):
        request.state.request_id = "test-request"
        return await call_next(request)

    return TestClient(app)


@pytest.mark.parametrize("streaming", [False, True])
def test_follow_up_attributes_both_adapter_paths_to_each_requester(streaming: bool) -> None:
    seen: list[str | None] = []

    class AttributionAdapter(FakeAdapter):
        async def submit(self, request: ResearchRequest) -> str:
            seen.append(_resolve_user_id(None))
            return await super().submit(request)

    class StreamingAttributionAdapter(AttributionAdapter):
        async def stream_chat(
            self, request: ResearchRequest, *, on_delta: Callable[[str], Awaitable[None]],
        ) -> None:
            job_id = await self.submit(request)
            await self.wait_completion(job_id)
            status = await self.get_status(job_id)
            await on_delta(status.output_text or "")

    app = FastAPI()
    app.include_router(router)
    app.state.adapter = StreamingAttributionAdapter() if streaming else AttributionAdapter()
    users = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"]
    with TestClient(app) as client:
        for user_id in users:
            response = client.post(
                "/api/ai-research/chat/follow-up",
                json={"user_id": user_id, "report_content": "Report", "question": "Explain the risks"},
            )
            assert response.status_code == 200
            assert "event: done" in response.text
            assert "event: error" not in response.text
    assert seen == users
    assert _resolve_user_id(None) is None


def test_follow_up_streams_done_frame_with_report_grounding() -> None:
    client = _make_client()
    with client.stream(
        "POST",
        "/api/ai-research/chat/follow-up",
        json={
            "user_id": "11111111-1111-4111-8111-111111111111",
            "report_title": "GraphRAG 调研",
            "report_content": "结论：GraphRAG 适合当前规模。",
            "evidence": [
                {
                    "key": "https://example.com/graphrag",
                    "title": "官方文档",
                    "url": "https://example.com/graphrag",
                    "excerpt": "GraphRAG 用图结构组织跨文档关系。",
                    "captured_at": "2026-09-04T00:00:00Z",
                    "source_type": "web",
                }
            ],
            "history": [
                {"role": "user", "content": "前期问题"},
                {"role": "assistant", "content": "前期回答"},
            ],
            "question": "再展开讲讲风险",
        },
    ) as response:
        assert response.status_code == 200
        body = "".join(response.iter_text())

    assert "event: start" in body
    assert "event: delta" in body
    assert "event: done" in body
    assert '"content":' in body
    assert "event: error" not in body


def test_follow_up_rejects_empty_question() -> None:
    client = _make_client()
    response = client.post(
        "/api/ai-research/chat/follow-up",
        json={"user_id": "u", "report_title": "t", "report_content": "", "history": [], "question": "   "},
    )
    assert response.status_code == 400
    assert response.json()["detail"]["code"] == "VALIDATION_FAILED"


def test_follow_up_uses_chat_mode_prompt_and_system_instructions() -> None:
    """Follow-up must behave as chat, not summary, and keep the no-reasoning guard."""

    class CaptureAdapter(FakeAdapter):
        def __init__(self) -> None:
            super().__init__()
            self.captured: ResearchRequest | None = None

        async def submit(self, request: ResearchRequest) -> str:
            self.captured = request
            return await super().submit(request)

    adapter = CaptureAdapter()
    app = FastAPI()
    app.include_router(router)
    app.state.adapter = adapter

    @app.middleware("http")
    async def set_request_id(request: Request, call_next):
        request.state.request_id = "test-request"
        return await call_next(request)

    client = TestClient(app)
    with client.stream(
        "POST",
        "/api/ai-research/chat/follow-up",
        json={
            "user_id": "22222222-2222-4222-8222-222222222222",
            "report_title": "GraphRAG 调研",
            "report_content": "结论：GraphRAG 适合当前规模。",
            "evidence": [
                {
                    "key": "source-1",
                    "title": "官方证据",
                    "url": "https://example.com/source-1",
                    "excerpt": "原文明确说明了适用条件。",
                    "captured_at": "2026-09-04T00:00:00Z",
                    "source_type": "web",
                }
            ],
            "history": [],
            "question": "再展开讲讲风险",
        },
    ) as response:
        body = "".join(response.iter_text())

    assert "event: error" not in body
    assert adapter.captured is not None
    assert adapter.captured.request_id.startswith("chat-")
    assert "不要展示内部推理过程" in (adapter.captured.context or "")
    assert "证据账本" in (adapter.captured.context or "")
    assert "官方证据" in (adapter.captured.context or "")
    assert "原文明确说明了适用条件" in (adapter.captured.context or "")
    assert "<evidence-ledger>" in (adapter.captured.context or "")


def test_clean_model_text_strips_closed_and_unclosed_think_blocks() -> None:
    assert _clean_model_text("<think>内部推理</think>\n这是最终回答。") == "这是最终回答。"
    assert _clean_model_text("<think>未闭合的推理") == ""


def test_follow_up_ledger_includes_late_evidence_and_shares_a_bounded_budget() -> None:
    from ai_engine.server.research_chat import FollowUpBody, _format_evidence_ledger

    body = FollowUpBody(
        user_id="u",
        question="Explain cancellation",
        evidence=[
            {"key": "first", "excerpt": "X" * 5000 + " ExceptionGroup and CancelledError differ."},
            {"key": "second", "excerpt": "Y" * 12000},
        ],
    )
    ledger = _format_evidence_ledger(body.evidence)
    assert "ExceptionGroup and CancelledError differ." in ledger
    many = [dict(key=f"source-{i}", excerpt="Z" * 12000) for i in range(32)]
    bounded = FollowUpBody(user_id="u", question="Compare", evidence=many)
    output = _format_evidence_ledger(bounded.evidence)
    assert output.count("Z") == 120000
    assert "[evidence-source 32]" in output


def test_follow_up_accepts_web_evidence_metadata_names() -> None:
    from ai_engine.server.research_chat import FollowUpBody

    body = FollowUpBody.model_validate(
        {
            "user_id": "u",
            "question": "q",
            "evidence": [
                {
                    "key": "k",
                    "excerpt": "body",
                    "capturedAt": "2026-10-28T00:00:00Z",
                    "sourceType": "research",
                }
            ],
        }
    )
    assert body.evidence[0].captured_at == "2026-10-28T00:00:00Z"
    assert body.evidence[0].source_type == "research"


def test_follow_up_passes_late_current_evidence_to_adapter_without_search() -> None:
    class CaptureAdapter(FakeAdapter):
        def __init__(self) -> None:
            super().__init__()
            self.captured: ResearchRequest | None = None

        async def submit(self, request: ResearchRequest) -> str:
            self.captured = request
            return await super().submit(request)

    adapter = CaptureAdapter()
    app = FastAPI()
    app.include_router(router)
    app.state.adapter = adapter
    client = TestClient(app)
    with client.stream(
        "POST",
        "/api/ai-research/chat/follow-up",
        json={
            "user_id": "u",
            "report_title": "Asyncio",
            "report_content": "Report",
            "question": "单个任务取消与非取消异常分别如何处理？",
            "evidence": [
                {
                    "key": "https://example.test/asyncio",
                    "title": "Official",
                    "sourceType": "url",
                    "excerpt": "Documentation. " * 400
                    + "A failure other than CancelledError cancels other tasks; exceptions form an ExceptionGroup.",
                }
            ],
        },
    ) as response:
        assert response.status_code == 200
        assert "event: done" in "".join(response.iter_text())
    assert adapter.captured is not None
    assert "A failure other than CancelledError" in (adapter.captured.context or "")
    assert "ExceptionGroup" in (adapter.captured.context or "")
    assert adapter.captured.source_refs == ()


@pytest.mark.asyncio
async def test_native_stream_disconnect_cancels_producer_with_full_queue(monkeypatch: pytest.MonkeyPatch) -> None:
    import asyncio
    from ai_engine.server.research_chat import FollowUpBody, _native_events
    filled = asyncio.Event()
    stopped = asyncio.Event()

    async def stream(**kwargs):
        try:
            for i in range(100):
                if i == 32:
                    filled.set()
                await kwargs['on_delta']('visible token')
        finally:
            stopped.set()
    monkeypatch.setattr('ai_engine.server.research_chat.stream_text', stream)
    events = _native_events(FollowUpBody(user_id='fixture', question='question'), 'stable system', 'question', 'fixture')
    assert b'event: start' in await anext(events)
    await asyncio.wait_for(filled.wait(), 1)
    await asyncio.wait_for(events.aclose(), 1)
    assert stopped.is_set()


@pytest.mark.asyncio
async def test_native_stream_emits_delta_before_provider_completion(monkeypatch: pytest.MonkeyPatch) -> None:
    import asyncio
    from ai_engine.server.research_chat import FollowUpBody, _native_events
    finish = asyncio.Event()

    async def stream(**kwargs):
        await kwargs['on_delta']('grounded answer')
        await finish.wait()
    monkeypatch.setattr('ai_engine.server.research_chat.stream_text', stream)
    events = _native_events(FollowUpBody(user_id='fixture', question='question'), 'stable system', 'question', 'fixture')
    assert b'event: start' in await anext(events)
    assert b'event: delta' in await asyncio.wait_for(anext(events), 1)
    assert not finish.is_set()
    finish.set()
    assert b'event: done' in await asyncio.wait_for(anext(events), 1)
    await events.aclose()
