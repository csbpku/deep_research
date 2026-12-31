"""Centralized live runtime settings for the AI Engine service.

Every setting reads ``os.environ`` on property access rather than caching at
import time so unit tests using ``monkeypatch.setenv`` and runtime environment
overrides behave identically without stale module state.
"""

from __future__ import annotations

import os


def env_str(name: str, default: str = "") -> str:
    """Return a stripped environment string or ``default`` when unset/blank."""
    raw = os.environ.get(name)
    if raw is None:
        return default
    stripped = raw.strip()
    return stripped if stripped else default


def env_bool(name: str, default: bool = False) -> bool:
    """Parse common truthy/falsy environment flags cleanly."""
    raw = os.environ.get(name)
    if raw is None:
        return default
    normalized = raw.strip().lower()
    if not normalized:
        return default
    if normalized in {"1", "true", "yes", "on"}:
        return True
    if normalized in {"0", "false", "no", "off"}:
        return False
    return default


def env_int(
    name: str,
    default: int,
    *,
    min_value: int | None = None,
    max_value: int | None = None,
) -> int:
    """Parse an integer environment variable with fallback and optional bounds."""
    try:
        value = int(os.environ.get(name, str(default)))
    except (TypeError, ValueError):
        value = default
    if min_value is not None:
        value = max(min_value, value)
    if max_value is not None:
        value = min(max_value, value)
    return value


def env_float(
    name: str,
    default: float,
    *,
    min_value: float | None = None,
    max_value: float | None = None,
) -> float:
    """Parse a float environment variable with fallback and optional bounds."""
    try:
        value = float(os.environ.get(name, str(default)))
    except (TypeError, ValueError):
        value = default
    if min_value is not None:
        value = max(min_value, value)
    if max_value is not None:
        value = min(max_value, value)
    return value


class ApiSettings:
    """HTTP server identity and internal authentication settings."""

    @property
    def adapter(self) -> str:
        return env_str("AI_ENGINE_ADAPTER", "direct")

    @property
    def openapi_enabled(self) -> bool:
        return env_bool("AI_ENGINE_OPENAPI_ENABLED", False)

    @property
    def internal_service_token(self) -> str:
        return env_str("INTERNAL_SERVICE_TOKEN", "")


class WorkerSettings:
    """Enable flags, polling cadences, and batch bounds for background workers."""

    @property
    def share_worker_enabled(self) -> bool:
        return os.environ.get("SHARE_WORKER_ENABLED", "1") == "1"

    @property
    def ai_job_worker_enabled(self) -> bool:
        return os.environ.get("AI_JOB_WORKER_ENABLED", "1") == "1"

    @property
    def fact_review_worker_enabled(self) -> bool:
        return os.environ.get("FACT_REVIEW_WORKER_ENABLED", "1") == "1"

    @property
    def evidence_reconciliation_enabled(self) -> bool:
        return os.environ.get("EVIDENCE_RECONCILIATION_ENABLED", "1") == "1"

    @property
    def import_worker_enabled(self) -> bool:
        return os.environ.get("IMPORT_WORKER_ENABLED", "1") == "1"

    @property
    def radar_sync_cron_enabled(self) -> bool:
        return os.environ.get("RADAR_SYNC_CRON_ENABLED", "1") == "1"

    @property
    def submission_worker_enabled(self) -> bool:
        return os.environ.get("SUBMISSION_WORKER_ENABLED", "1") == "1"

    @property
    def topic_proposal_enabled(self) -> bool:
        return os.environ.get("TOPIC_PROPOSAL_ENABLED", "1") == "1"

    @property
    def topic_synthesis_enabled(self) -> bool:
        return os.environ.get("TOPIC_SYNTHESIS_ENABLED", "1") == "1"

    @property
    def topic_issue_enabled(self) -> bool:
        return os.environ.get("TOPIC_ISSUE_ENABLED", "1") == "1"

    @property
    def radar_tick_seconds(self) -> float:
        return env_float("RADAR_TICK_SECONDS", 60.0, min_value=15.0)

    @property
    def radar_sync_cron_time(self) -> str:
        return os.environ.get("RADAR_SYNC_CRON_TIME", "08:00")

    @property
    def submission_worker_iterations(self) -> int:
        return env_int("SUBMISSION_WORKER_ITERATIONS", 1, min_value=1)

    @property
    def topic_synthesis_interval_seconds(self) -> float:
        return env_float("TOPIC_SYNTHESIS_INTERVAL_SECONDS", 300.0, min_value=1.0)

    @property
    def topic_issue_interval_seconds(self) -> float:
        return env_float("TOPIC_ISSUE_INTERVAL_SECONDS", 300.0, min_value=1.0)

    @property
    def topic_proposal_cron_time(self) -> str:
        return os.environ.get("TOPIC_PROPOSAL_CRON_TIME", "09:00")


class ResearchBudgetSettings:
    """Concurrency, lease, timeout, and fact-review bounds."""

    @property
    def ai_job_max_concurrency(self) -> int:
        return env_int("AI_JOB_MAX_CONCURRENCY", 2, min_value=1)

    @property
    def budget_user_daily(self) -> int:
        return env_int("BUDGET_USER_DAILY", 0, min_value=0)

    @property
    def budget_team_daily(self) -> int:
        return env_int("BUDGET_TEAM_DAILY", 0, min_value=0)

    @property
    def fact_review_timeout_base_seconds(self) -> int:
        return env_int("FACT_REVIEW_TIMEOUT_SECONDS", 300)

    @property
    def fact_reviewer_llm(self) -> str | None:
        return os.environ.get("FACT_REVIEWER_LLM")

    @property
    def fact_challenge_reviewer_llm(self) -> str | None:
        return os.environ.get("FACT_CHALLENGE_REVIEWER_LLM")


class AnythingLLMSettings:
    """Optional AnythingLLM endpoint, workspace, and personal-index runtime settings."""

    @property
    def guide_enabled(self) -> bool:
        """Only the shared radar guide uses this switch, never the personal index."""
        return (
            env_bool("ANYTHINGLLM_ENABLED", True)
            and bool(self.url)
            and bool(self.api_key)
            and bool(self.workspace)
        )

    @property
    def url(self) -> str:
        return env_str("ANYTHINGLLM_URL", "").rstrip("/")

    @property
    def api_key(self) -> str:
        return env_str("ANYTHINGLLM_API_KEY", "")

    @property
    def workspace(self) -> str:
        return env_str("ANYTHINGLLM_WORKSPACE", "")

    @property
    def radar_ids(self) -> set[str]:
        return {item.strip() for item in env_str("ANYTHINGLLM_RADAR_IDS", "").split(",") if item.strip()}

    @property
    def max_output_tokens(self) -> int:
        return env_int("ANYTHINGLLM_MAX_OUTPUT_TOKENS", 8192)

    @property
    def personal_knowledge_enabled(self) -> bool:
        return (
            env_str("ANYTHINGLLM_PERSONAL_KNOWLEDGE_ENABLED", "0").lower() in {"1", "true", "yes"}
            and bool(self.url)
            and bool(self.api_key)
        )

    @property
    def knowledge_index_lease_seconds(self) -> int:
        return env_int("KNOWLEDGE_INDEX_LEASE_SECONDS", 300, min_value=60)

    @property
    def knowledge_index_worker_poll_seconds(self) -> float:
        return env_float("KNOWLEDGE_INDEX_WORKER_POLL_SECONDS", 2.0, min_value=0.5)


class AssistantSettings:
    """Research assistant and browser-reading model routing and token budgets."""

    @property
    def research_assistant_llm(self) -> str | None:
        return env_str("RESEARCH_ASSISTANT_LLM", "") or None

    @property
    def reading_vision_llm(self) -> str | None:
        return env_str("READING_VISION_LLM", "") or None

    @property
    def reader_answer_direct_tokens(self) -> int:
        return env_int("READER_ANSWER_DIRECT_TOKENS", 48_000, min_value=1_000)

    @property
    def reader_answer_chunk_tokens(self) -> int:
        return env_int("READER_ANSWER_CHUNK_TOKENS", 6_000, min_value=1_000)

    @property
    def chunk_tokens(self) -> int:
        return env_int("RESEARCH_ASSISTANT_CHUNK_TOKENS", 6_000, min_value=1_000)

    @property
    def rewrite_output_tokens(self) -> int:
        return env_int("RESEARCH_ASSISTANT_REWRITE_OUTPUT_TOKENS", 9_000, min_value=6_000)


class LlmClientSettings:
    """Retry, streaming, circuit-breaker, and slot concurrency controls for LLM calls."""

    @property
    def retry_attempts(self) -> int:
        return env_int("LLM_RETRY_ATTEMPTS", 1, min_value=0)

    @property
    def retry_backoff_seconds(self) -> float:
        return env_float("LLM_RETRY_BACKOFF_SECONDS", 1.5, min_value=0.0)

    @property
    def retry_backoff_max_seconds(self) -> float:
        return env_float("LLM_RETRY_BACKOFF_MAX_SECONDS", 12.0, min_value=self.retry_backoff_seconds)

    @property
    def streaming_disabled(self) -> bool:
        return env_bool("LLM_STREAMING_DISABLED", False)

    @property
    def circuit_enabled(self) -> bool:
        return env_str("LLM_CIRCUIT_ENABLED", "true").lower() != "false"

    @property
    def circuit_failure_threshold(self) -> int:
        return env_int("LLM_CIRCUIT_FAILURE_THRESHOLD", 3, min_value=1)

    @property
    def circuit_cooldown_seconds(self) -> int:
        return env_int("LLM_CIRCUIT_COOLDOWN_SECONDS", 45, min_value=1)

    @property
    def radar_llm_concurrency(self) -> int:
        return env_int("RADAR_LLM_CONCURRENCY", 8, min_value=1)


class AppSettings:
    """Top-level grouped settings facade."""

    def __init__(self) -> None:
        self.api = ApiSettings()
        self.workers = WorkerSettings()
        self.research = ResearchBudgetSettings()
        self.anythingllm = AnythingLLMSettings()
        self.assistant = AssistantSettings()
        self.llm = LlmClientSettings()


settings = AppSettings()

__all__ = [
    "AnythingLLMSettings",
    "ApiSettings",
    "AppSettings",
    "AssistantSettings",
    "LlmClientSettings",
    "ResearchBudgetSettings",
    "WorkerSettings",
    "env_bool",
    "env_float",
    "env_int",
    "env_str",
    "settings",
]
