from __future__ import annotations

import pytest

from tools.benchmark_budget import configure_limits, quota_snapshot


def payload(*, five: str = '6%', weekly: str = '4%', status: int = 1) -> dict:
    return {'base_resp': {'status_code': 0}, 'model_remains': [{
        'current_interval_used_percent': five, 'current_weekly_used_percent': weekly,
        'current_interval_status': status, 'current_weekly_status': status,
        'end_time': 1, 'weekly_end_time': 2,
    }]}


def test_subscription_stop_is_conservative_and_checks_both_windows() -> None:
    assert quota_snapshot(payload())[0]['five_hour_used_percent'] == 6
    for values in ({'five': '85%'}, {'weekly': '99%'}, {'status': 0}):
        with pytest.raises(RuntimeError):
            quota_snapshot(payload(**values))
    with pytest.raises(RuntimeError):
        quota_snapshot({'base_resp': {'status_code': 0}})


def test_phase_and_daily_limits_cannot_exceed_authorization(monkeypatch: pytest.MonkeyPatch) -> None:
    for key in ('LLM_ALLOW_LIVE_CALLS', 'LLM_RUNTIME_ENV', 'LLM_TOKEN_BUDGET_PLATFORM_DAILY_LIMIT',
                'LLM_TOKEN_BUDGET_USER_LIMIT', 'LLM_TOKEN_BUDGET_USER_PERIOD_DAYS', 'LLM_USAGE_AUDIT_ENABLED'):
        monkeypatch.delenv(key, raising=False)
    for limit in (0, -1, 3_000_001):
        with pytest.raises(ValueError):
            configure_limits(limit)
    configure_limits(3_000_000)
    import os
    assert os.environ['LLM_TOKEN_BUDGET_USER_LIMIT'] == '3000000'
    assert os.environ['LLM_TOKEN_BUDGET_USER_PERIOD_DAYS'] == '36500'
