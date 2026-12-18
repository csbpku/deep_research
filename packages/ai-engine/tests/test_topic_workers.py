"""P1-D 主题聚合 + 综述 worker 守门单测。"""

from __future__ import annotations

from contextlib import asynccontextmanager
from typing import Any

import pytest

from ai_engine.radar.topics.topic_aggregation_worker import ALLOWED_TIERS, _topic_slug
from ai_engine.radar.topics.topic_clustering import (
    build_candidate_clusters,
    is_metadata_tag,
    title_concepts,
)
from ai_engine.radar.topics.topic_proposal_worker import _clean_json, _prompt, _source_key
from ai_engine.radar.topics.topic_synthesis_worker import _build_prompt, _generate_for_topic, _parse_payload
from ai_engine.radar.topics.topic_refresh_worker import (
    _matches_topic,
    _source_key as _refresh_source_key,
    _tier,
    _topic_anchor_tags,
)


# ── metadata tag 过滤 ─────────────────────────────────────────────


@pytest.mark.parametrize(
    "tag",
    [
        "profile_engineering", "profile_paper", "profile_news",
        "tier_deep_read", "tier_skim", "tier_collection",
        "github", "arxiv", "huggingface", "devto", "hackernews",
        "trending", "topic_search",
        "lobsters", "producthunt", "rss", "news",
        "ai", "AI", "llm", "large-language-model", "machinelearning",
        "programming", "opensource", "python", "typescript", "javascript",
        "rust", "golang", "nodejs",
        "brief_typed_v1",
    ],
)
def test_is_metadata_tag_filters_sync_metadata(tag: str) -> None:
    assert is_metadata_tag(tag) is True


@pytest.mark.parametrize(
    "tag",
    [
        "rag", "huggingface-trending", "ai-agent", "mcp",
        "agent-evaluation", "vector-database",
        "深度学习", "扩散模型",
    ],
)
def test_is_metadata_tag_keeps_real_topic_tags(tag: str) -> None:
    assert is_metadata_tag(tag) is False


def test_title_concepts_extracts_concrete_terms() -> None:
    concepts = title_concepts("MCP server goes stateless with vector database")
    assert {"mcp", "vector", "database", "vector database"} <= concepts
    assert "goes" not in concepts


def test_title_concepts_removes_generic_stopwords() -> None:
    assert title_concepts("The AI LLM guide for developers") == set()


def test_build_candidate_clusters_groups_shared_concepts() -> None:
    rows = [
        {"id": "1", "title": "MCP server compliance", "sourceKey": "a.dev", "tags": ["mcp", "brief_typed_v1"]},
        {"id": "2", "title": "MCP stateless update", "sourceKey": "b.dev", "tags": ["mcp", "brief_typed_v1"]},
        {"id": "3", "title": "MCP validation tool", "sourceKey": "c.dev", "tags": ["mcp", "brief_typed_v1"]},
        {"id": "4", "title": "RAG retrieval benchmark", "sourceKey": "d.dev", "tags": ["rag", "brief_typed_v1"]},
        {"id": "5", "title": "RAG memory store", "sourceKey": "e.dev", "tags": ["rag", "brief_typed_v1"]},
        {"id": "6", "title": "RAG evaluation setup", "sourceKey": "f.dev", "tags": ["rag", "brief_typed_v1"]},
    ]
    clusters = build_candidate_clusters(rows)
    assert {cluster["concept"] for cluster in clusters} == {"mcp", "rag"}
    assert all(len(cluster["summary_ids"]) >= 3 for cluster in clusters)
    assert all(len(set(cluster["source_keys"])) >= 2 for cluster in clusters)


def test_build_candidate_clusters_skips_single_source_groups() -> None:
    rows = [
        {"id": str(i), "title": f"MCP note {i}", "sourceKey": "a.dev", "tags": ["mcp"]}
        for i in range(4)
    ]
    assert build_candidate_clusters(rows) == []


@pytest.mark.parametrize("tag", ["evidence_feed_excerpt", "brief_typed_v1"])
def test_processing_metadata_does_not_cluster_unrelated_articles(tag: str) -> None:
    rows = [
        {"id": "1", "title": "Quantum circuits", "sourceKey": "a.dev", "tags": [tag]},
        {"id": "2", "title": "Distributed databases", "sourceKey": "b.dev", "tags": [tag]},
        {"id": "3", "title": "Compiler optimizations", "sourceKey": "c.dev", "tags": [tag]},
    ]
    assert is_metadata_tag(tag)
    assert build_candidate_clusters(rows) == []


def test_build_candidate_clusters_prefers_specific_tag() -> None:
    rows = [
        {"id": str(i), "title": f"ops note {i}", "sourceKey": f"d{i}.dev", "tags": ["devops"]}
        for i in range(5)
    ]
    rows.extend(
        {
            "id": f"m{i}",
            "title": f"MCP server {i}",
            "sourceKey": f"s{i}.dev",
            "tags": ["mcp"],
        }
        for i in range(3)
    )
    clusters = build_candidate_clusters(rows, max_clusters=1)
    assert clusters[0]["concept"] == "mcp"


def test_topic_slug_canonicalizes_case_and_separators() -> None:
    assert _topic_slug(" Agent Evaluation ") == "agent-evaluation"
    assert _topic_slug("MCP / Security") == "mcp-security"


def test_topic_aggregation_only_accepts_deep_read_and_above() -> None:
    assert ALLOWED_TIERS == {"collection", "deep_read"}
    assert "skim" not in ALLOWED_TIERS


def test_existing_topic_refresh_uses_non_metadata_anchor_tags() -> None:
    anchors = _topic_anchor_tags(
        [{"tags": ["mcp", "tier_deep_read", "github", "brief_typed_v1"]}],
        "MCP security",
    )
    assert anchors == {"mcp"}
    assert _matches_topic({"tags": ["mcp", "tier_skim"]}, anchors)
    assert not _matches_topic({"tags": ["rag"]}, anchors)


def test_existing_topic_refresh_falls_back_to_topic_name() -> None:
    anchors = _topic_anchor_tags([], "MCP Security")
    assert anchors == {"mcp", "security"}
    assert _matches_topic({"tags": ["mcp"]}, anchors)


@pytest.mark.parametrize(
    ("count", "expected"),
    [(0, "emerging"), (3, "warming"), (5, "warming"), (6, "hot")],
)
def test_existing_topic_refresh_tier(count: int, expected: str) -> None:
    assert _tier(count) == expected


def test_existing_topic_refresh_source_key_uses_publisher() -> None:
    assert _refresh_source_key("https://github.com/acme/tool", "github_repo") == "github:acme"
    assert _refresh_source_key("https://example.com/article", "rss") == "example.com"


def test_topic_proposal_source_key_uses_publisher_not_content_kind() -> None:
    assert _source_key("https://github.com/acme/tool", "github_repo") == "github:acme"
    assert _source_key("https://example.com/a", "rss") == "example.com"


def test_topic_proposal_payload_accepts_json_fence() -> None:
    assert _clean_json('```json\n{"proposals": []}\n```') == {"proposals": []}


def test_topic_proposal_prompt_prefers_followable_scope() -> None:
    rows = [
        {"id": "1", "title": "MCP server", "sourceKey": "a.dev", "tags": ["mcp"]},
    ]
    prompt = _prompt(rows, cluster_hint="mcp")
    assert "可持续跟踪的研究脉络" in prompt
    assert "不要用某个项目名" in prompt
    assert "通常只生成 1 个主题提议" in prompt
    assert "最多生成 2 个" in prompt


def test_topic_model_inputs_exclude_processing_tags_and_keep_content_tags() -> None:
    row = {
        "id": "1", "title": "MCP server", "sourceKey": "a.dev",
        "tags": ["brief_typed_v1", "evidence_feed_excerpt", "profile_engineering", "tier_deep_read", "mcp"],
        "interpretation": "Concrete engineering evidence.",
    }
    for prompt in (_prompt([row]), _build_prompt("MCP security", [row])):
        for tag in row["tags"][:-1]:
            assert tag not in prompt
        assert "mcp" in prompt
        assert "Concrete engineering evidence." in prompt


# ── topic_synthesis payload 解析 ─────────────────────────────────


def test_parse_payload_strips_code_fence() -> None:
    raw = '```json\n{"tldr": "x", "sections": [], "references": []}\n```'
    out = _parse_payload(raw)
    assert out["tldr"] == "x"
    assert out["sections"] == []


def test_parse_payload_handles_plain_json() -> None:
    raw = '{"tldr": "直接 JSON", "sections": [{"title": "S1", "content": "..."}], "references": []}'
    out = _parse_payload(raw)
    assert out["tldr"] == "直接 JSON"
    assert len(out["sections"]) == 1


def test_parse_payload_raises_on_invalid() -> None:
    with pytest.raises(Exception):
        _parse_payload("not json at all { broken")


@pytest.mark.asyncio
async def test_topic_synthesis_failure_keeps_previous_payload(monkeypatch: pytest.MonkeyPatch) -> None:
    class Cursor:
        def __init__(self, rows: list[dict[str, Any]]) -> None:
            self.rows = rows

        async def fetchone(self) -> dict[str, Any] | None:
            return self.rows[0] if self.rows else None

        async def fetchall(self) -> list[dict[str, Any]]:
            return self.rows

    class Connection:
        def __init__(self) -> None:
            self.sql: list[str] = []

        async def execute(self, sql: str, _params: tuple[Any, ...] = ()) -> Cursor:
            self.sql.append(sql)
            if 'FROM "topics"' in sql:
                return Cursor([{"id": "topic-1", "name": "MCP", "synthesisErrorCode": None}])
            if 'FROM "topic_candidates"' in sql:
                return Cursor([{"id": "summary-1", "title": "MCP update", "interpretation": "signal", "tags": ["mcp"]}])
            return Cursor([])

    class Pool:
        def __init__(self) -> None:
            self.conn = Connection()

        @asynccontextmanager
        async def connection(self):  # type: ignore[no-untyped-def]
            yield self.conn

    async def fail_generate(**_: Any) -> Any:
        raise RuntimeError("provider unavailable")

    pool = Pool()
    monkeypatch.setattr("ai_engine.radar.topics.topic_synthesis_worker.generate_text", fail_generate)
    assert await _generate_for_topic(pool, "topic-1") is False
    failure_updates = [sql for sql in pool.conn.sql if 'UPDATE "topics"' in sql]
    assert failure_updates
    assert '"synthesisErrorCode"' in failure_updates[-1]
    assert '"synthesisPayload"' not in failure_updates[-1]


@pytest.mark.asyncio
async def test_topic_synthesis_failure_preserves_last_success_timestamp(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """失败路径不得覆盖 lastSynthesisSuccessAt；该列只在成功分支更新。"""

    class Cursor:
        async def fetchone(self) -> dict[str, Any] | None:
            return {"id": "topic-1", "name": "MCP", "synthesisErrorCode": None}

        async def fetchall(self) -> list[dict[str, Any]]:
            return []

    class Connection:
        def __init__(self) -> None:
            self.sql: list[str] = []

        async def execute(self, sql: str, _params: tuple[Any, ...] = ()) -> Cursor:
            self.sql.append(sql)
            return Cursor()

    class Pool:
        def __init__(self) -> None:
            self.conn = Connection()

        @asynccontextmanager
        async def connection(self):  # type: ignore[no-untyped-def]
            yield self.conn

    async def fail_generate(**_: Any) -> Any:
        raise RuntimeError("provider unavailable")

    pool = Pool()
    monkeypatch.setattr("ai_engine.radar.topics.topic_synthesis_worker.generate_text", fail_generate)
    assert await _generate_for_topic(pool, "topic-1") is False
    failure_updates = [sql for sql in pool.conn.sql if 'UPDATE "topics"' in sql]
    assert failure_updates
    assert '"lastSynthesisSuccessAt"' not in failure_updates[-1]


@pytest.mark.parametrize(
    "summary,anchors,expected",
    [
        ({"title": "morluto/rea", "body": "Reverse engineer anything with agents"}, {"agent", "agents"}, True),
        ({"title": "repo", "interpretation": "用智能体逆向工程应用"}, {"智能体"}, True),
        ({"title": "repo", "body": "An agentic runtime"}, {"agentic"}, True),
        ({"title": "diagram-design"}, {"rag"}, False),
        ({"title": "Maintain quality"}, {"ai"}, False),
        ({"title": "Claude-Code tool"}, {"claude code"}, True),
        ({"title": "repo", "tags": ["external_reading"]}, {"external_reading"}, False),
    ],
)
def test_topic_matching_uses_saved_evidence_with_term_boundaries(
    summary: dict[str, Any], anchors: set[str], expected: bool,
) -> None:
    assert _matches_topic(summary, anchors) is expected


@pytest.mark.asyncio
@pytest.mark.parametrize("replace_candidate", [False, True])
async def test_refresh_invalidates_synthesis_when_membership_changes_at_same_count(
    replace_candidate: bool,
) -> None:
    from ai_engine.radar.topics.topic_refresh_worker import refresh_existing_topics

    class Cursor:
        def __init__(self, rows: list[dict[str, Any]]) -> None:
            self.rows = rows

        async def fetchall(self) -> list[dict[str, Any]]:
            return self.rows

        async def fetchone(self) -> dict[str, Any] | None:
            return self.rows[0] if self.rows else None

    class Connection:
        update_params: tuple[Any, ...] = ()

        async def execute(self, sql: str, params: tuple[Any, ...] = ()) -> Cursor:
            if 'FROM "topics" t' in sql:
                return Cursor([{"id": "topic", "name": "MCP", "keywords": ["mcp"], "enabled": True, "tags": []}])
            if 'SELECT COUNT(*)' in sql:
                return Cursor([{"count": 1}])
            if 'DELETE FROM' in sql:
                return Cursor([{"id": "old"}] if replace_candidate else [])
            if 'INSERT INTO' in sql:
                return Cursor([{"id": "new"}] if replace_candidate else [])
            if 'UPDATE "topics"' in sql:
                self.update_params = params
                assert '"synthesisInputHash" = CASE WHEN %s THEN NULL' in sql
                assert '"synthesisPayload" =' not in sql
                assert '"synthesisGeneratedAt" =' not in sql
                return Cursor([])
            if 'FROM "summaries" s' in sql:
                return Cursor([{"id": "candidate", "title": "MCP server", "url": "https://example.com/article", "tags": [], "originalKind": None}])
            return Cursor([{"url": "https://example.com/article", "originalKind": None}])

    class Pool:
        conn = Connection()

        @asynccontextmanager
        async def connection(self) -> Any:
            yield self.conn

    pool = Pool()
    result = await refresh_existing_topics(pool)
    assert result["topics_refreshed"] == 1
    assert pool.conn.update_params[0] == 1
    assert pool.conn.update_params[5] == replace_candidate
