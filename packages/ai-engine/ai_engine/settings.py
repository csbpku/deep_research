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
    def radar_enrichment_recovery_enabled(self) -> bool:
        return os.environ.get("RADAR_ENRICHMENT_RECOVERY_ENABLED", "1") == "1"

    @property
    def llm_recovery_enabled(self) -> bool:
        return os.environ.get("LLM_RECOVERY_ENABLED", "1") == "1"

    @property
    def radar_render_review_enabled(self) -> bool:
        return os.environ.get("RADAR_RENDER_REVIEW_ENABLED", "1") == "1"

    @property
    def radar_review_reconciliation_enabled(self) -> bool:
        return os.environ.get("RADAR_REVIEW_RECONCILIATION_ENABLED", "1") == "1"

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
    def llm_recovery_interval_seconds(self) -> float:
        return env_float("LLM_RECOVERY_INTERVAL_SECONDS", 600.0, min_value=300.0)

    @property
    def llm_recovery_limit(self) -> int:
        return env_int("LLM_RECOVERY_LIMIT", 50, min_value=1)

    @property
    def enrichment_recovery_interval_seconds(self) -> float:
        return env_float("RADAR_ENRICHMENT_RECOVERY_INTERVAL_SECONDS", 60.0, min_value=30.0)

    @property
    def enrichment_concurrency(self) -> int:
        return env_int("RADAR_ENRICHMENT_CONCURRENCY", 2, min_value=1)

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


class AppSettings:
    """Top-level grouped settings facade."""

    def __init__(self) -> None:
        self.api = ApiSettings()
        self.workers = WorkerSettings()
        self.research = ResearchBudgetSettings()


settings = AppSettings()

__all__ = [
    "ApiSettings",
    "AppSettings",
    "ResearchBudgetSettings",
    "WorkerSettings",
    "env_bool",
    "env_float",
    "env_int",
    "env_str",
    "settings",
]
