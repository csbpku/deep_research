"""Tests for live runtime settings centralization and bounds enforcement."""

from __future__ import annotations

import pytest

from ai_engine.settings import AppSettings, settings


def test_settings_defaults_and_live_overrides(monkeypatch: pytest.MonkeyPatch) -> None:
    keys = [
        "AI_ENGINE_ADAPTER",
        "AI_ENGINE_OPENAPI_ENABLED",
        "INTERNAL_SERVICE_TOKEN",
        "ANYTHINGLLM_URL",
        "ANYTHINGLLM_API_KEY",
        "ANYTHINGLLM_WORKSPACE",
        "ANYTHINGLLM_RADAR_IDS",
        "ANYTHINGLLM_MAX_OUTPUT_TOKENS",
        "ANYTHINGLLM_PERSONAL_KNOWLEDGE_ENABLED",
        "KNOWLEDGE_INDEX_LEASE_SECONDS",
        "KNOWLEDGE_INDEX_WORKER_POLL_SECONDS",
        "RESEARCH_ASSISTANT_LLM",
        "READING_VISION_LLM",
        "READER_ANSWER_DIRECT_TOKENS",
        "READER_ANSWER_CHUNK_TOKENS",
        "RESEARCH_ASSISTANT_CHUNK_TOKENS",
        "RESEARCH_ASSISTANT_REWRITE_OUTPUT_TOKENS",
        "LLM_RETRY_ATTEMPTS",
        "LLM_RETRY_BACKOFF_SECONDS",
        "LLM_RETRY_BACKOFF_MAX_SECONDS",
        "LLM_STREAMING_DISABLED",
        "LLM_CIRCUIT_ENABLED",
        "LLM_CIRCUIT_FAILURE_THRESHOLD",
        "LLM_CIRCUIT_COOLDOWN_SECONDS",
        "RADAR_LLM_CONCURRENCY",
        "AI_JOB_MAX_CONCURRENCY",
        "BUDGET_USER_DAILY",
        "BUDGET_TEAM_DAILY",
    ]
    for key in keys:
        monkeypatch.delenv(key, raising=False)

    fresh = AppSettings()
    assert fresh.api.adapter == "direct"
    assert fresh.api.openapi_enabled is False
    assert fresh.api.internal_service_token == ""
    assert fresh.anythingllm.personal_knowledge_enabled is False
    assert fresh.anythingllm.max_output_tokens == 8192
    assert fresh.anythingllm.knowledge_index_lease_seconds == 300
    assert fresh.anythingllm.knowledge_index_worker_poll_seconds == 2.0
    assert fresh.assistant.research_assistant_llm is None
    assert fresh.assistant.reading_vision_llm is None
    assert fresh.assistant.reader_answer_direct_tokens == 48_000
    assert fresh.assistant.rewrite_output_tokens == 9_000
    assert fresh.llm.retry_attempts == 1
    assert fresh.llm.circuit_enabled is True
    assert fresh.llm.circuit_failure_threshold == 3
    assert fresh.llm.radar_llm_concurrency == 8

    # Live overrides apply without re-instantiation
    monkeypatch.setenv("ANYTHINGLLM_URL", " http://localhost:3001/ ")
    monkeypatch.setenv("ANYTHINGLLM_API_KEY", " secret-key ")
    monkeypatch.setenv("ANYTHINGLLM_PERSONAL_KNOWLEDGE_ENABLED", "true")
    monkeypatch.setenv("ANYTHINGLLM_RADAR_IDS", " id1 , id2 ,, ")
    monkeypatch.setenv("LLM_CIRCUIT_ENABLED", "FALSE")
    monkeypatch.setenv("LLM_RETRY_BACKOFF_SECONDS", "5")
    monkeypatch.setenv("LLM_RETRY_BACKOFF_MAX_SECONDS", "2")
    monkeypatch.setenv("KNOWLEDGE_INDEX_LEASE_SECONDS", "5")
    monkeypatch.setenv("RESEARCH_ASSISTANT_REWRITE_OUTPUT_TOKENS", "100")

    assert settings.anythingllm.url == "http://localhost:3001"
    assert settings.anythingllm.api_key == "secret-key"
    assert settings.anythingllm.personal_knowledge_enabled is True
    assert settings.anythingllm.radar_ids == {"id1", "id2"}
    assert settings.llm.circuit_enabled is False
    assert settings.llm.retry_backoff_seconds == 5.0
    assert settings.llm.retry_backoff_max_seconds == 5.0
    assert settings.anythingllm.knowledge_index_lease_seconds == 60
    assert settings.assistant.rewrite_output_tokens == 6_000
