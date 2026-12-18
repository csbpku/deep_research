"""Tests for centralized live runtime settings."""

from __future__ import annotations

import pytest

from ai_engine.settings import env_bool, env_float, env_int, env_str, settings


def test_settings_defaults(monkeypatch: pytest.MonkeyPatch) -> None:
    for key in (
        "AI_ENGINE_ADAPTER",
        "AI_ENGINE_OPENAPI_ENABLED",
        "AI_JOB_MAX_CONCURRENCY",
        "LLM_RECOVERY_INTERVAL_SECONDS",
        "LLM_RECOVERY_LIMIT",
        "RADAR_ENRICHMENT_RECOVERY_INTERVAL_SECONDS",
        "RADAR_ENRICHMENT_CONCURRENCY",
        "FACT_REVIEW_TIMEOUT_SECONDS",
        "SHARE_WORKER_ENABLED",
        "RADAR_TICK_SECONDS",
    ):
        monkeypatch.delenv(key, raising=False)

    assert settings.api.adapter == "direct"
    assert settings.api.openapi_enabled is False
    assert settings.research.ai_job_max_concurrency == 2
    assert settings.research.fact_review_timeout_base_seconds == 300
    assert settings.workers.share_worker_enabled is True
    assert settings.workers.llm_recovery_interval_seconds == 600.0
    assert settings.workers.llm_recovery_limit == 50
    assert settings.workers.enrichment_recovery_interval_seconds == 60.0
    assert settings.workers.enrichment_concurrency == 2
    assert settings.workers.radar_tick_seconds == 60.0


def test_settings_read_live_monkeypatch_and_clamp(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("AI_ENGINE_ADAPTER", "fake")
    monkeypatch.setenv("AI_ENGINE_OPENAPI_ENABLED", "true")
    monkeypatch.setenv("AI_JOB_MAX_CONCURRENCY", "0")
    monkeypatch.setenv("LLM_RECOVERY_INTERVAL_SECONDS", "12")
    monkeypatch.setenv("LLM_RECOVERY_LIMIT", "-5")
    monkeypatch.setenv("RADAR_ENRICHMENT_RECOVERY_INTERVAL_SECONDS", "5")
    monkeypatch.setenv("RADAR_ENRICHMENT_CONCURRENCY", "invalid")
    monkeypatch.setenv("RADAR_TICK_SECONDS", "2")
    monkeypatch.setenv("SHARE_WORKER_ENABLED", "0")

    assert settings.api.adapter == "fake"
    assert settings.api.openapi_enabled is True
    assert settings.research.ai_job_max_concurrency == 1
    assert settings.workers.llm_recovery_interval_seconds == 300.0
    assert settings.workers.llm_recovery_limit == 1
    assert settings.workers.enrichment_recovery_interval_seconds == 30.0
    assert settings.workers.enrichment_concurrency == 2
    assert settings.workers.radar_tick_seconds == 15.0
    assert settings.workers.share_worker_enabled is False


def test_env_helpers_handle_invalid_and_whitespace(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("TEST_STR", "  ")
    monkeypatch.setenv("TEST_BOOL_ON", "ON")
    monkeypatch.setenv("TEST_BOOL_BAD", "maybe")
    monkeypatch.setenv("TEST_INT", "not-an-int")
    monkeypatch.setenv("TEST_FLOAT", "42.5")

    assert env_str("TEST_STR", "fallback") == "fallback"
    assert env_bool("TEST_BOOL_ON", False) is True
    assert env_bool("TEST_BOOL_BAD", True) is True
    assert env_int("TEST_INT", 7, min_value=3) == 7
    assert env_float("TEST_FLOAT", 1.0, max_value=10.0) == 10.0
