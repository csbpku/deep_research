"""Score-First radar ordering without changing Distilled 5.1 semantics."""
from __future__ import annotations

from typing import Any

import pytest

from ai_engine.adapters.fake import FakeAdapter
from ai_engine.adapters.base import AdapterStatus, CostMetrics
from ai_engine.radar.distilled_scorer import compute_score
from ai_engine.radar.sync_runner import run_radar_sync
from tests.test_radar_sync import _Pool, _candidate, _safe_fetch, _source


def _score(tier: str) -> Any:
    values = (
        {
            "信息增量": 1,
            "分析深度": 1,
            "可行动性": 1,
            "事实可信度": 1,
            "时效性": 1,
            "表达质量": 1,
            "综合信号": 0,
            "direct_relevance": 0,
            "relevance_evidence": "",
        }
        if tier == "noise"
        else {
            "信息增量": 2,
            "分析深度": 2,
            "可行动性": 2,
            "事实可信度": 2,
            "时效性": 2,
            "表达质量": 2,
            "综合信号": 1,
            "direct_relevance": 1,
            "relevance_evidence": "证据描述了工程机制和实践边界",
        }
    )
    return compute_score(values, source_type="rss")


async def test_score_first_skips_brief_for_noise(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import ai_engine.radar.sync_runner as runner

    seen: list[str] = []

    async def score(title: str, content: str, **kwargs: Any) -> Any:
        seen.append("score")
        return _score("noise")

    async def direct_brief(item: dict[str, Any], **kwargs: Any) -> AdapterStatus:
        seen.append("brief")
        raise AssertionError("noise must never call brief")

    monkeypatch.setattr(runner, "_generate_brief_direct", direct_brief)
    await run_radar_sync(
        _Pool([_source()]),
        adapter=FakeAdapter(),
        fetchers={"rss": lambda config: _one_candidate()},
        document_fetcher=_safe_fetch,
        # Default generator, patched scorer and direct brief: production
        # Score-First ordering is exercised end to end.
        distilled_scorer=score,
    )
    assert seen == ["score"]


async def test_score_first_brief_uses_same_context_and_accurate_tokens(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import ai_engine.radar.sync_runner as runner

    captured: dict[str, Any] = {}
    scorer_calls: list[str] = []

    async def scorer(title: str, content: str, **kwargs: Any) -> Any:
        captured["score_content"] = content
        scorer_calls.append(content)
        return _score("skim")

    async def brief(item: dict[str, Any], **kwargs: Any) -> AdapterStatus:
        captured["brief_item"] = item
        return AdapterStatus(
            job_id="brief",
            status="succeeded",
            current_step="write",
            attempts=1,
            sources=(),
            output_text="基于同一份已抓取证据的导读，说明机制、限制与适用边界。",
            cost=CostMetrics(17, 9, 0, 0),
        )

    monkeypatch.setattr(runner, "_generate_brief_direct", brief)
    result = await run_radar_sync(
        _Pool([_source()]),
        adapter=FakeAdapter(),
        fetchers={"rss": lambda config: _one_candidate()},
        document_fetcher=_safe_fetch,
        distilled_scorer=scorer,
    )
    assert scorer_calls
    assert captured["brief_item"]["snippet"]
    assert result.runs[0].token_input_total == 17
    assert result.runs[0].token_output_total == 9


async def test_score_first_reuses_bounded_shared_evidence(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import ai_engine.radar.sync_runner as runner
    from ai_engine.radar.shared_evidence import SharedEvidence

    captured: dict[str, Any] = {}
    monkeypatch.setenv("RADAR_READING_MODE", "browser")
    shared = SharedEvidence(
        text="selected evidence packet",
        is_excerpt=True,
        source_chunks=4,
        selected_chunks=3,
    )

    async def prepare(title: str, content: str, **kwargs: Any) -> SharedEvidence:
        del title, content, kwargs
        return shared

    async def scorer(title: str, content: str, **kwargs: Any) -> Any:
        del title, content
        captured["score_evidence"] = kwargs["source_evidence"]
        return _score("skim")

    async def brief(item: dict[str, Any], **kwargs: Any) -> AdapterStatus:
        del kwargs
        captured["brief_item"] = item
        return AdapterStatus(
            job_id="brief",
            status="succeeded",
            current_step="write",
            attempts=1,
            sources=(),
            output_text="使用评分阶段同一份有界证据生成导读。",
            cost=CostMetrics(5, 3, 0, 0),
        )

    monkeypatch.setattr(runner, "prepare_shared_evidence", prepare)
    monkeypatch.setattr(runner, "_generate_brief_direct", brief)
    await run_radar_sync(
        _Pool([_source()]),
        adapter=FakeAdapter(),
        fetchers={"rss": lambda config: _one_candidate()},
        document_fetcher=_safe_fetch,
        distilled_scorer=scorer,
    )
    assert captured["score_evidence"] == shared.text
    assert captured["brief_item"]["snippet"] == shared.text
    assert captured["brief_item"]["reuse_context"] is True


async def test_score_first_does_not_add_shared_evidence_in_enriched_mode(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import ai_engine.radar.sync_runner as runner

    calls: list[str] = []
    monkeypatch.setenv("RADAR_READING_MODE", "enriched")

    async def prepare(*args: Any, **kwargs: Any) -> Any:
        del args, kwargs
        calls.append("prepare")
        raise AssertionError("enriched mode must not add shared-evidence calls")

    async def scorer(title: str, content: str, **kwargs: Any) -> Any:
        del title, content, kwargs
        return _score("skim")

    monkeypatch.setattr(runner, "prepare_shared_evidence", prepare)
    await run_radar_sync(
        _Pool([_source()]),
        adapter=FakeAdapter(),
        fetchers={"rss": lambda config: _one_candidate()},
        document_fetcher=_safe_fetch,
        distilled_scorer=scorer,
    )
    assert calls == []


async def test_fusion_flag_keeps_explicit_experiment_reachable(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import ai_engine.radar.sync_runner as runner
    import ai_engine.radar.distilled_scorer as distilled

    seen: list[str] = []

    async def fused(*args: Any, **kwargs: Any) -> Any:
        del args, kwargs
        seen.append("fused")
        return type("Fused", (), {
            "score": _score("skim"),
            "brief": "融合路径在显式实验开关下生成了非噪声导读。",
            "input_tokens": 31,
            "output_tokens": 17,
        })()

    async def scorer(*args: Any, **kwargs: Any) -> Any:
        seen.append("score")
        raise AssertionError("fusion must own scoring when explicitly enabled")

    async def brief(*args: Any, **kwargs: Any) -> Any:
        seen.append("brief")
        raise AssertionError("fusion must own brief generation")

    monkeypatch.setenv("RADAR_FUSED_SCORE_BRIEF", "1")
    monkeypatch.setattr(distilled, "score_and_brief_with_llm", fused)
    monkeypatch.setattr(runner, "_generate_brief_direct", brief)
    result = await run_radar_sync(
        _Pool([_source()]),
        adapter=FakeAdapter(),
        fetchers={"rss": lambda config: _one_candidate()},
        document_fetcher=_safe_fetch,
        distilled_scorer=distilled.score_with_llm,
    )
    assert seen == ["fused"]
    assert result.runs[0].total_new == 1
    assert result.runs[0].token_input_total == 31
    assert result.runs[0].token_output_total == 17


async def _one_candidate() -> list[Any]:
    return [_candidate()]
