from __future__ import annotations
import asyncio
import json
from typing import Any

import httpx
import pytest

from ai_engine.llm.client import TextGenerationResult
from ai_engine.radar.fetchers.community_fetcher import fetch_hackernews_candidates
from ai_engine.radar.fetchers.github import fetch_github
from ai_engine.radar.scoring.distilled_scorer import (
    DIMENSIONS,
    build_user_prompt,
    score_and_brief_with_llm,
)


async def test_hn_stops_outer_batches_when_limit_is_reached() -> None:
    calls = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        if request.url.path.endswith('topstories.json'):
            return httpx.Response(200, json=list(range(500)))
        return httpx.Response(200, json={'type': 'story', 'title': 'LLM inference engineering', 'url': 'https://example.org/llm'})
    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        rows = await fetch_hackernews_candidates({'max_results': 1}, client=client)
    assert len(rows) == 1
    assert calls == 51  # one list and the first bounded batch, never the remaining450


async def test_github_bounds_parallelism_and_keeps_source_order() -> None:
    active = peak = 0

    async def handler(request: httpx.Request) -> httpx.Response:
        nonlocal active, peak
        active += 1
        peak = max(peak, active)
        try:
            await asyncio.sleep(0.01)
            name = '/'.join(request.url.path.split('/')[-2:])
            return httpx.Response(200, json={'full_name': name, 'html_url': f'https://github.com/{name}'})
        finally:
            active -= 1
    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        rows = await fetch_github({'repos': [f'acme/repo{i}' for i in range(7)]}, client=client)
    assert peak == 3
    assert [row.title for row in rows] == [f'acme/repo{i}' for i in range(7)]


async def test_score_and_brief_preserves_scoring_prompt_and_uses_one_call(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    calls: list[dict[str, Any]] = []
    payload: dict[str, Any] = {dimension.name: 2 for dimension in DIMENSIONS}
    payload.update(brief='这份工程文档描述了可验证的机制、条件与使用限制。' * 8,
                   weak_point='', weak_point_evidence='', veto=None, risk_flag=None,
                   suspected_repost=False, direct_relevance=2, relevance_evidence='可验证的工程机制',
                   scope_breadth=2, scope_evidence='可验证的工程机制', validation_breadth=1, implementation_stage=2)

    async def generate(**kwargs: Any) -> TextGenerationResult:
        calls.append(kwargs)
        return TextGenerationResult(json.dumps(payload, ensure_ascii=False), 400, 100, 'fixture', 'fixture', 'fake')
    monkeypatch.setattr('ai_engine.llm.client.generate_text', generate)
    result = await score_and_brief_with_llm('文档', '可验证的工程机制、条件和使用限制。' * 50, brief_kind='engineering')
    assert len(calls) == 1
    from ai_engine.radar.scoring.distilled_scorer import SYSTEM_PROMPT
    assert calls[0]['system_prompt'] == SYSTEM_PROMPT  # Preserve the 5.1 instruction role.
    expected = build_user_prompt(
        '文档',
        '可验证的工程机制、条件和使用限制。' * 50,
    )
    assert calls[0]['user_prompt'].startswith(expected)
    assert calls[0]['user_prompt'][len(expected):].lstrip().startswith(
        '在保持以上评分字段及判定规则完全不变的前提下',
    )
    assert calls[0]['max_tokens'] == 5000
    assert '评分维度与锚点' in calls[0]['user_prompt']
    assert '可验证的工程机制' in calls[0]['user_prompt']
    await score_and_brief_with_llm('文章独特标题', '另一份独特原文的事实与边界。' * 50, brief_kind='engineering')
    expected_second = build_user_prompt(
        '文章独特标题',
        '另一份独特原文的事实与边界。' * 50,
    )
    assert calls[1]['user_prompt'].startswith(expected_second)
    assert not result.score.is_default
    assert result.brief == payload['brief']
    assert (result.input_tokens, result.output_tokens) == (400, 100)


def test_evidence_router_keeps_late_cited_source_and_exact_passage() -> None:
    from ai_engine.reviewer import ClaimInventoryItem, _route_batch_evidence
    text = '\n'.join(f'- source_id={i}; title=background; url=https://example.org/{i}\n  摘录：' + ('无关背景说明。' * 1200)
                     for i in range(1, 20))
    quote = 'Vacuum cannot remove tuples that are still visible to an old transaction.'
    text += '\n- source_id=20; title=vacuum; url=https://postgresql.org/docs/vacuum\n  摘录：' + '背景。' * 3000 + quote
    routed = _route_batch_evidence(text, (ClaimInventoryItem('C1', '[S20] Vacuum cannot remove old visible tuples.', 'high', 'external_fact'),))
    assert len(routed) <= 6000
    assert 'source_id=20;' in routed
    assert quote in routed


async def test_review_sliding_pool_starts_next_batch_before_slowest_finishes(monkeypatch: pytest.MonkeyPatch) -> None:
    from ai_engine import reviewer
    from ai_engine.reviewer import ClaimInventoryItem, ClaimVerdict, ReviewResult
    monkeypatch.setenv('FACT_REVIEW_BATCH_SIZE', '2')
    monkeypatch.setenv('FACT_REVIEW_CONCURRENCY', '2')
    slow = asyncio.Event()
    third = asyncio.Event()

    async def adjudicate(**kwargs: Any) -> Any:
        if kwargs['batch_index'] == 1:
            await slow.wait()
        if kwargs['batch_index'] == 3:
            third.set()
        return ReviewResult('needs_revision', claims=tuple(
            ClaimVerdict(item.claim_id, item.claim, item.risk, 'unverified', reason='No captured support')
            for item in kwargs['batch']
        ), coverage_status='complete'), None

    async def emit(phase: str, payload: dict[str, object]) -> None:
        assert 'inventory' not in payload  # sent only once before adjudication
        assert 'settled_claims' not in payload
    monkeypatch.setattr(reviewer, '_adjudicate_batch_with_split', adjudicate)
    inventory = tuple(ClaimInventoryItem(f'C{i}', f'fact{i}', 'medium', 'external_fact') for i in range(8))
    task = asyncio.create_task(reviewer._adjudicate_fact_batches(
        inventory=inventory, source_text='captured text', topic='fixture', report_type='research_report',
        llm_spec=None, inventory_coverage='complete', emit_phase=emit,
    ))
    try:
        await asyncio.wait_for(third.wait(), 1)
        assert not slow.is_set()
    finally:
        slow.set()
    result = await task
    assert [claim.claim_id for claim in result.claims] == [f'C{i}' for i in range(8)]
