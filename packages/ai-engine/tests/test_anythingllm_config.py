from __future__ import annotations

from typing import Any

import pytest

from ai_engine.server.app import ResearchAssistantBody, _anythingllm_enabled_for, _anythingllm_usage


def _configured(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("ANYTHINGLLM_URL", "http://localhost:3002")
    monkeypatch.setenv("ANYTHINGLLM_API_KEY", "test-key")
    monkeypatch.setenv("ANYTHINGLLM_WORKSPACE", "my-workspace")
    monkeypatch.setenv("ANYTHINGLLM_ENABLED", "true")


def test_anythingllm_empty_allowlist_enables_all_research_guides(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _configured(monkeypatch)
    monkeypatch.setenv("ANYTHINGLLM_RADAR_IDS", "")

    body = ResearchAssistantBody(
        operation="guide",
        body="Summarize this radar article.",
        summaryId="radar-1",
    )

    assert _anythingllm_enabled_for(body) is True


def test_anythingllm_usage_accepts_openai_style_fields() -> None:
    payload: dict[str, Any] = {
        "model": "test-model",
        "usage": {"prompt_tokens": 12, "completion_tokens": 5},
    }

    assert _anythingllm_usage(payload) == (12, 5, "test-model")


def test_anythingllm_usage_accepts_metrics_shape() -> None:
    payload: dict[str, Any] = {
        "type": "textResponse",
        "textResponse": "OK",
        "metrics": {
            "prompt_tokens": 154,
            "completion_tokens": 29,
            "model": "deepseek-v4-flash",
        },
    }

    assert _anythingllm_usage(payload) == (154, 29, "deepseek-v4-flash")


@pytest.mark.parametrize("flag", ["0", "false", "off", "no"])
def test_guide_disable_is_independent_of_personal_index(monkeypatch: pytest.MonkeyPatch, flag: str) -> None:
    from ai_engine.settings import settings

    _configured(monkeypatch)
    monkeypatch.setenv("ANYTHINGLLM_ENABLED", flag)
    monkeypatch.setenv("ANYTHINGLLM_RADAR_IDS", "radar-1")
    monkeypatch.setenv("ANYTHINGLLM_PERSONAL_KNOWLEDGE_ENABLED", "1")
    body = ResearchAssistantBody(operation="guide", body="Article", summaryId="radar-1")
    assert not _anythingllm_enabled_for(body)
    assert settings.anythingllm.personal_knowledge_enabled


def test_guide_requires_workspace_and_respects_allowlist(monkeypatch: pytest.MonkeyPatch) -> None:
    _configured(monkeypatch)
    monkeypatch.delenv("ANYTHINGLLM_ENABLED")
    monkeypatch.setenv("ANYTHINGLLM_RADAR_IDS", "radar-1")
    allowed = ResearchAssistantBody(operation="guide_section", body="Article", summaryId="radar-1")
    assert _anythingllm_enabled_for(allowed)
    assert not _anythingllm_enabled_for(allowed.model_copy(update={"summary_id": "radar-2"}))
    monkeypatch.setenv("ANYTHINGLLM_WORKSPACE", "")
    assert not _anythingllm_enabled_for(allowed)
