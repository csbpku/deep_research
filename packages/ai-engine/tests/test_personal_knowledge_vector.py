from __future__ import annotations

import pytest

from ai_engine.personal_knowledge_vector import (
    PersonalVectorQuery,
    build_query,
    pgvector_personal_search_enabled,
    vector_literal,
)


def test_pgvector_feature_is_default_off(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("PGVECTOR_PERSONAL_SEARCH_ENABLED", raising=False)
    assert pgvector_personal_search_enabled() is False


def test_query_keeps_owner_scope_in_parameterized_sql() -> None:
    sql, params = build_query(PersonalVectorQuery(
        owner_id="11111111-1111-4111-8111-111111111111",
        query="private notes",
        embedding=(0.125,) * 1536,
        model="text-embedding-test",
    ))
    assert "%s::uuid" in sql
    assert params[0] == "11111111-1111-4111-8111-111111111111"
    assert params[2].startswith("[0.125")


def test_vector_serialization_rejects_invalid_dimensions() -> None:
    with pytest.raises(ValueError):
        vector_literal(())
