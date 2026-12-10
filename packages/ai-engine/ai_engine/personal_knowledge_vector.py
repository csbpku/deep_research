"""Optional pgvector-backed personal knowledge phrase search.

Nothing in this module is reached unless ``PGVECTOR_PERSONAL_SEARCH_ENABLED``
is explicitly enabled. The default deployable therefore continues to use the
existing outbox/AnythingLLM compatibility path.
"""

from __future__ import annotations

import math
import os
from dataclasses import dataclass
from typing import Any


def pgvector_personal_search_enabled() -> bool:
    return os.environ.get("PGVECTOR_PERSONAL_SEARCH_ENABLED", "0").strip().lower() in {
        "1",
        "true",
        "yes",
        "on",
    }


@dataclass(frozen=True, slots=True)
class PersonalVectorQuery:
    owner_id: str
    query: str
    embedding: tuple[float, ...]
    model: str
    limit: int = 4


def vector_literal(embedding: tuple[float, ...]) -> str:
    if (
        len(embedding) != 1536
        or any(
            not isinstance(value, (int, float))
            or not math.isfinite(float(value))
            or float(value) < -65_504
            or float(value) > 65_504
            for value in embedding
        )
    ):
        raise ValueError("embedding must contain finite numeric values")
    return "[" + ",".join(f"{float(value):.8g}" for value in embedding) + "]"


def build_query(query: PersonalVectorQuery) -> tuple[str, tuple[Any, ...]]:
    """Build parameterized SQL with ownership, type and status in the DB."""
    return (
        """
        SELECT "researchId"
        FROM personal_knowledge_search(
          %s::uuid, %s, %s::halfvec, %s, %s
        )
        """,
        (
            query.owner_id,
            query.query[:2_000],
            vector_literal(query.embedding),
            query.model[:160],
            max(1, min(query.limit, 8)),
        ),
    )


async def search_one(pool: Any, query: PersonalVectorQuery) -> list[str]:
    sql, params = build_query(query)
    async with pool.connection() as conn:
        async with conn.cursor() as cursor:
            await cursor.execute(sql, params)
            rows = await cursor.fetchall()
    return [str(row[0]) for row in rows]
