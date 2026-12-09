from __future__ import annotations

from typing import Any

import pytest

from ai_engine.llm import token_budget, usage_audit
from ai_engine.llm.usage_audit import LlmUsageAttempt, _resolve_user_id, record_llm_usage

ALICE = "11111111-1111-4111-8111-111111111111"
BOB = "22222222-2222-4222-8222-222222222222"


class _FakeConnection:
    statements: list[tuple[str, tuple[object, ...] | None]] = []
    fail: bool = False

    @classmethod
    async def connect(cls, _dsn: str) -> "_FakeConnection":
        return cls()

    async def __aenter__(self) -> "_FakeConnection":
        return self

    async def __aexit__(self, *_exc: object) -> None:
        return None

    async def execute(self, sql: str, params: tuple[object, ...] | None = None) -> None:
        if type(self).fail:
            raise RuntimeError("db down")
        type(self).statements.append((sql, params))

    async def commit(self) -> None:
        return None


@pytest.fixture(autouse=True)
def _reset_fake(monkeypatch: pytest.MonkeyPatch) -> None:
    _FakeConnection.statements = []
    _FakeConnection.fail = False
    monkeypatch.setattr(usage_audit.psycopg, "AsyncConnection", _FakeConnection)
    monkeypatch.setenv("DATABASE_URL", "postgresql://user:pass@localhost:5432/db")
    monkeypatch.delenv("LLM_USAGE_AUDIT_ENABLED", raising=False)


def _attempt(**overrides: Any) -> LlmUsageAttempt:
    base: dict[str, Any] = {
        "operation": "reading.translate",
        "provider": "anthropic",
        "requested_model": "deepseek-v4-flash",
    }
    base.update(overrides)
    return LlmUsageAttempt(**base)


def test_resolve_user_id_accepts_uuid_and_rejects_placeholders() -> None:
    assert _resolve_user_id(ALICE) == ALICE
    assert _resolve_user_id("not-a-uuid") is None
    assert _resolve_user_id("") is None
    assert _resolve_user_id(None) is None


def test_resolve_user_id_falls_back_to_the_bound_requester() -> None:
    with token_budget.bind_budget_user(BOB):
        assert _resolve_user_id(None) == BOB
        # An explicit id still wins over the ambient binding.
        assert _resolve_user_id(ALICE) == ALICE


async def test_record_llm_usage_writes_the_attributed_user() -> None:
    await record_llm_usage(_attempt(user_id=ALICE))

    assert len(_FakeConnection.statements) == 1
    sql, params = _FakeConnection.statements[0]
    assert params is not None
    assert params[1] == ALICE
    # The value is resolved through a primary-key lookup so an unknown id
    # degrades to NULL instead of violating the foreign key.
    assert '(SELECT "id" FROM "users" WHERE "id" = %s::uuid)' in sql
    assert sql.count("%s") == len(params)


async def test_record_llm_usage_uses_the_ambient_requester_when_unset() -> None:
    with token_budget.bind_budget_user(BOB):
        await record_llm_usage(_attempt())

    assert _FakeConnection.statements[0][1][1] == BOB


async def test_record_llm_usage_stores_null_for_an_unusable_requester() -> None:
    await record_llm_usage(_attempt(user_id="e2e-placeholder"))

    # The audit row is still written; attribution just stays empty.
    assert len(_FakeConnection.statements) == 1
    assert _FakeConnection.statements[0][1][1] is None


async def test_record_llm_usage_swallows_database_failures() -> None:
    _FakeConnection.fail = True

    await record_llm_usage(_attempt(user_id=ALICE))


async def test_record_llm_usage_respects_the_audit_switch(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("LLM_USAGE_AUDIT_ENABLED", "false")

    await record_llm_usage(_attempt(user_id=ALICE))

    assert _FakeConnection.statements == []
