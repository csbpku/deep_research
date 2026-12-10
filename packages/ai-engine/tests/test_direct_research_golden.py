"""Deterministic golden gates for the three production research shapes.

The replayable transport fixtures keep the tests offline while exercising the
real Direct pipeline: planning, search dedupe, capture, extraction, evidence
IDs, writer continuation, artifact validation, and source accounting.
"""
from __future__ import annotations

import asyncio
import re
from dataclasses import replace
from typing import Any
from urllib.parse import urlsplit

import pytest

from ai_engine.adapters import direct
from ai_engine.adapters.base import ResearchRequest
from ai_engine.fetcher.safe_fetch import FetchedDocument
from ai_engine.job_runner.runner import run_once
from ai_engine.job_runner.store import InMemoryJobStore, make_job_snapshot
from ai_engine.llm.client import TextGenerationResult


def _text(value: str, input_tokens: int = 120) -> TextGenerationResult:
    return TextGenerationResult(
        text=value,
        input_tokens=input_tokens,
        output_tokens=40,
        requested_model="golden",
        actual_model="golden",
        provider="fake",
    )


def _request(case: str) -> ResearchRequest:
    common = dict(
        job_id=f"golden-{case}",
        request_id=f"golden-{case}",
        source_policy="prefer_user_sources",
        source_refs=(),
        timeout_seconds=5,
        max_urls_to_scrape=6,
        report_length="deep",
    )
    if case == "comparison":
        return ResearchRequest(
            topic="Compare official Claude, Gemini and OpenAI deep research APIs",
            context="Build a decision matrix for citations, grounding and asynchronous tasks.",
            report_type="comparison_matrix",
            objective="decide",
            **common,
        )
    if case == "learning":
        return ResearchRequest(
            topic="Learn PostgreSQL MVCC for production application developers",
            context="Explain the mechanism, common mistakes and a small runnable example.",
            report_type="learning_path",
            objective="learn",
            **common,
        )
    return ResearchRequest(
        topic="Investigate PostgreSQL vacuum lock contention",
        context="Explain competing causes and produce a deep technical report.",
        report_type="research_report",
        objective="investigate",
        **common,
    )


def _sources(case: str) -> dict[str, tuple[str, str]]:
    if case == "comparison":
        return {
            "https://docs.anthropic.com/en/docs/agents": (
                "Claude research API documentation",
                "Claude official documentation describes asynchronous research workflows, "
                "tool use, citations, grounding and operational limits.",
            ),
            "https://ai.google.dev/gemini-api/docs/grounding": (
                "Gemini grounding documentation",
                "Gemini official grounding documentation describes citations, search tools, "
                "quota limits and asynchronous deep research behavior.",
            ),
            "https://platform.openai.com/docs/guides/tools": (
                "OpenAI research tools documentation",
                "OpenAI official documentation describes research tools, citations, grounding, "
                "asynchronous tasks and response limits.",
            ),
        }
    if case == "learning":
        return {
            "https://www.postgresql.org/docs/current/mvcc.html": (
                "PostgreSQL MVCC",
                "PostgreSQL official documentation explains tuple visibility, transaction IDs, "
                "snapshots, row versions and vacuum limitations.",
            ),
            "https://www.postgresql.org/docs/current/routine-vacuuming.html": (
                "PostgreSQL routine vacuuming",
                "PostgreSQL official documentation explains dead tuples, xmin, long-running "
                "transactions and why cleanup can be blocked.",
            ),
        }
    return {
        "https://www.postgresql.org/docs/current/routine-vacuuming.html": (
            "PostgreSQL routine vacuuming",
            "Long transactions can prevent vacuum from removing tuples still visible to a snapshot.",
        ),
        "https://www.postgresql.org/docs/current/explicit-locking.html": (
            "PostgreSQL explicit locking",
            "Lock conflicts can make maintenance wait or fail under concurrent application traffic.",
        ),
        "https://www.postgresql.org/docs/current/runtime-config-autovacuum.html": (
            "PostgreSQL autovacuum configuration",
            "Autovacuum scheduling and cost settings change how promptly dead tuples are reclaimed.",
        ),
    }


def _writer(case: str) -> str:
    if case == "comparison":
        return (
            "# 对比主题\n\n## 对比结论\n条件性结论 [S1][S2][S3]。\n\n"
            "## 对比矩阵\n| 方案 | 引用 | 异步 | 限制 |\n|---|---|---|---|\n"
            "| Claude | 支持 [S1] | 支持 [S1] | 有配额 [S1] |\n"
            "| Gemini | 支持 [S2] | 支持 [S2] | 有配额 [S2] |\n"
            "| OpenAI | 支持 [S3] | 支持 [S3] | 有配额 [S3] |\n\n"
            "## 权重敏感性\n证据变化会改变结论 [S1][S2]。\n\n"
            "## 适用条件\n三者都适用于已核验的公开文档 [S1][S2][S3]。\n\n"
            "## 未知与冲突\n运行限制需要持续核对 [S1][S2][S3]。\n\n"
            "## 下一步验证\n分别执行最小任务并比较引用 [S1][S2][S3]。"
        )
    if case == "learning":
        return (
            "## 90 秒回答\n- 是什么：MVCC 用多个行版本提供快照一致性 [S1]。\n"
            "- 什么时候用：需要读写并发时使用 [S1]。\n"
            "- 什么时候不要用：不要让长事务长期占用可见快照 [S2]。\n\n"
            "## 概念图\n| 概念 | 关系 |\n|---|---|\n"
            "| 事务 ID | 决定可见性 [S1] |\n| 快照 | 固定可见事务范围 [S1] |\n"
            "| 行版本 | 保存更新前后的元组 [S1] |\n| Vacuum | 回收不可见元组 [S2] |\n\n"
            "## 分层解释\n### 基础\n事务读取同一快照 [S1]。\n\n"
            "### 机制\n可见性由事务 ID 和快照共同决定 [S1]。\n\n"
            "### 运维\n长事务会阻止清理 [S2]。\n\n"
            "## 可运行示例\n```sql\nSELECT xmin, xmax FROM posts;\n```\n"
            "**预期输出：** 返回每行的版本边界 [S1]。\n\n"
            "## 常见误区\n误区 → 实际情况：VACUUM 不能突破可见性规则 [S2]。\n\n"
            "## 自检\n1. 快照是什么？\n答案要点：固定的可见事务范围 [S1]。"
        )
    return (
        "# PostgreSQL vacuum lock contention\n\n## 现象与范围\n生产维护可能出现等待 [S1][S2][S3]。\n\n"
        "## 竞争假设\n1. 长事务阻止回收 [S1]。\n2. 锁冲突阻塞维护 [S2]。\n3. 调度配置延迟回收 [S3]。\n\n"
        "## 证据\n官方文档分别支持三种机制 [S1][S2][S3]。\n\n"
        "## 判别性证据\n检查快照与锁等待可以区分原因 [S1][S2]。\n\n"
        "## 结论与置信度\n**结论性质：** 条件性结论，取决于事务和锁状态 [S1][S2]。\n\n"
        "## 剩余不确定性\n需要现场指标确认 [S3]。\n\n"
        "## 覆盖检查\n| 问题 | 状态 |\n|---|---|\n| 根因 | 有证据 [S1][S2] |"
    )


async def _run_golden(case: str) -> Any:
    source_map = _sources(case)
    original = {
        name: getattr(direct, name)
        for name in ("generate_text", "stream_text", "safe_fetch", "_search")
    }

    async def search(query: str, domains: tuple[str, ...]) -> list[Any]:
        rows = [direct._source(url) for url in source_map]
        return [row for row in rows if row is not None]

    async def fetch(url: str) -> FetchedDocument:
        # Official repair may select stable seed URLs that are not in the
        # compact fixture map. Serve them as first-party docs without
        # changing the adapter's repair policy.
        title, body = source_map.get(
            url,
            (
                url,
                "Official documentation describes citations, grounding, "
                "asynchronous work, quotas and operational limits.",
            ),
        )
        return FetchedDocument(
            url=url,
            final_ip="93.184.216.34",
            headers={"content-type": "text/html"},
            status=200,
            content_type="text/html",
            content=(
                "<html><head><title>"
                + title
                + "</title></head><body><main><article><h1>"
                + title
                + "</h1><p>"
                + body
                + "</p></article></main></body></html>"
            ).encode(),
            elapsed_ms=1,
        )

    async def generate(**kwargs: Any) -> TextGenerationResult:
        return _text('{"queries":["official deep research docs"],"gap_queries":[]}')

    async def stream(**kwargs: Any) -> TextGenerationResult:
        await kwargs["on_delta"](_writer(case))
        return _text(_writer(case), input_tokens=300)

    direct._search = search
    direct.safe_fetch = fetch
    direct.generate_text = generate
    direct.stream_text = stream
    try:
        adapter = direct.DirectResearchAdapter()
        req = _request(case)
        await adapter.submit(req)
        task = adapter._jobs[req.job_id].task
        assert task is not None
        await asyncio.wait_for(task, 3)
        return await adapter.get_status(req.job_id), req
    finally:
        for name, value in original.items():
            setattr(direct, name, value)


@pytest.mark.parametrize("case", ["comparison", "learning", "investigation"])
async def test_direct_golden_cases_meet_grounding_and_accounting(case: str) -> None:
    status, request = await _run_golden(case)
    assert status.status == "succeeded"
    assert status.output_text
    assert status.error_code is None
    assert status.cost.token_input_total > 0
    assert status.cost.token_output_total > 0
    assert len([source for source in status.sources if source.evidence_status == "fetched"]) >= (
        3 if case == "comparison" else 2
    )

    captured = [source for source in status.sources if source.evidence_status == "fetched"]
    refs = re.findall(r"\[S(\d+)\]", status.output_text)
    if not refs:
        refs = re.findall(
            r"\[[^\]]+\]\((https?://[^)]+)\)",
            status.output_text,
        )
    assert refs
    if refs and refs[0].isdigit():
        assert all(1 <= int(index) <= len(captured) for index in refs)
    urls = (
        refs
        if refs and refs[0].startswith("http")
        else re.findall(r"https?://[^\s)\]]+", status.output_text)
    )
    official = {
        (urlsplit(source.canonical_key).hostname or "").removeprefix("www.")
        for source in captured
    }
    assert official
    assert all(
        any((urlsplit(url).hostname or "").removeprefix("www.") == host for host in official)
        for url in urls
    )

    if case == "comparison":
        assert "## 对比矩阵" in status.output_text
        assert "推荐方案" not in status.output_text
    elif case == "learning":
        from ai_engine.learning_path import is_valid_learning_path

        assert is_valid_learning_path(status.output_text)
    else:
        assert "## 竞争假设" in status.output_text
        assert "**结论性质：**" in status.output_text
    assert request.report_type in {"comparison_matrix", "learning_path", "research_report"}


@pytest.mark.parametrize("captured,expected", [(2, "failed"), (3, "partial")])
async def test_direct_partial_threshold_contract(captured: int, expected: str) -> None:
    req = replace(
        _request("investigation"),
        source_policy="only_user_sources",
        source_refs=tuple(
            {
                "type": "research",
                "value": f"golden-{index}",
                "resolvedTitle": f"Source {index}",
                "resolvedSnippet": "Official source evidence about PostgreSQL vacuum locks.",
            }
            for index in range(captured)
        ),
    )

    async def fail(**kwargs: Any) -> TextGenerationResult:
        raise RuntimeError("writer unavailable")

    original = direct.stream_text
    direct.stream_text = fail
    try:
        adapter = direct.DirectResearchAdapter()
        await adapter.submit(req)
        task = adapter._jobs[req.job_id].task
        assert task is not None
        await asyncio.wait_for(task, 2)
        status = await adapter.get_status(req.job_id)
    finally:
        direct.stream_text = original
    assert status.status == expected
    assert status.error_code


async def test_direct_runner_updates_nonzero_token_ledger(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    source_map = _sources("investigation")
    original = {
        name: getattr(direct, name)
        for name in ("generate_text", "stream_text", "safe_fetch", "_search")
    }

    async def search(query: str, domains: tuple[str, ...]) -> list[Any]:
        return [direct._source(url) for url in source_map]

    async def fetch(url: str) -> FetchedDocument:
        title, body = source_map.get(
            url,
            (
                url,
                "Official PostgreSQL documentation describes vacuum visibility, "
                "locking, autovacuum scheduling and operational limits.",
            ),
        )
        return FetchedDocument(
            url=url,
            final_ip="93.184.216.34",
            headers={"content-type": "text/html"},
            status=200,
            content_type="text/html",
            content=f"<article><h1>{title}</h1><p>{body}</p></article>".encode(),
            elapsed_ms=1,
        )

    async def generate(**kwargs: Any) -> TextGenerationResult:
        return _text('{"queries":["postgres vacuum official"],"gap_queries":[]}')

    async def stream(**kwargs: Any) -> TextGenerationResult:
        await kwargs["on_delta"](_writer("investigation"))
        return _text(_writer("investigation"), input_tokens=300)

    direct._search = search
    direct.safe_fetch = fetch
    direct.generate_text = generate
    direct.stream_text = stream
    backend = "memory"
    store = InMemoryJobStore()
    monkeypatch.setenv("JOB_RUNNER_BACKEND", backend)
    try:
        snapshot = make_job_snapshot(
            topic="Investigate PostgreSQL vacuum lock contention",
            report_type="research_report",
            source_policy="prefer_user_sources",
            report_length="deep",
        )
        await store.enqueue(snapshot)
        acquired = await store.acquire_next_job("golden-worker")
        assert acquired is not None
        lease, running = acquired
        outcome = await run_once(
            store=store,
            adapter=direct.DirectResearchAdapter(),
            lease=lease,
            snapshot=running,
        )
    finally:
        for name, value in original.items():
            setattr(direct, name, value)

    assert outcome.final_status == "succeeded"
    assert outcome.cost.token_input_total > 0
    assert outcome.cost.token_output_total > 0
    row = store.get_row(snapshot.job_id)
    assert row is not None
    assert row.last_token_in > 0
    assert row.last_token_out > 0
