"""Deterministic protocol/grounding regressions; not a semantic golden A/B."""
from __future__ import annotations

import asyncio
import os
from dataclasses import replace
from typing import Any

import pytest

from ai_engine.adapters import direct
from ai_engine.adapters import brief as brief_module
from ai_engine.adapters.base import ResearchEngineAdapter, ResearchRequest, build_adapter
from ai_engine.llm.client import TextGenerationResult
from ai_engine.fetcher.safe_fetch import FetchedDocument


def request(**changes: Any) -> ResearchRequest:
    return replace(ResearchRequest(
        job_id='native-fixture', request_id='native-fixture', topic='PostgreSQL vacuum',
        context='Explain safe behavior', report_type='research_report',
        source_policy='only_user_sources', source_refs=tuple(
            {'type': 'research', 'value': f'item-{i}', 'resolvedTitle': f'Captured {i}',
             'resolvedSnippet': f'Verified source passage {i}: PostgreSQL vacuum reclaims space for reuse.'}
            for i in range(3)
        ),
    ), **changes)


def result(text: str, *, truncated: bool = False) -> TextGenerationResult:
    return TextGenerationResult(text, 100, 20, 'fixture', 'fixture', 'fake', truncated=truncated)


async def finished(adapter: direct.DirectResearchAdapter, req: ResearchRequest) -> Any:
    await adapter.submit(req)
    task = adapter._jobs[req.job_id].task
    assert task is not None
    await asyncio.wait_for(task, 2)
    return await adapter.get_status(req.job_id)


async def test_factory_protocol_and_no_process_environment_mutation(monkeypatch: pytest.MonkeyPatch) -> None:
    adapter = build_adapter('direct')
    assert isinstance(adapter, ResearchEngineAdapter)
    before = dict(os.environ)

    async def stream(**kwargs: Any) -> TextGenerationResult:
        await kwargs['on_delta']('Grounded finding [S1].')
        return result('Grounded finding [S1].')

    monkeypatch.setattr(direct, 'stream_text', stream)
    status = await finished(adapter, request())
    assert status.status == 'succeeded'
    assert status.cost.token_input_total == 100
    assert status.cost.token_output_total == 20
    assert dict(os.environ) == before


@pytest.mark.parametrize('count,expected', [(2, 'failed'), (3, 'partial')])
async def test_partial_threshold_counts_only_captured_sources(
    monkeypatch: pytest.MonkeyPatch, count: int, expected: str,
) -> None:
    async def fail(**kwargs: Any) -> TextGenerationResult:
        raise RuntimeError('provider unavailable')
    monkeypatch.setattr(direct, 'stream_text', fail)
    req = request(source_refs=request().source_refs[:count])
    status = await finished(direct.DirectResearchAdapter(), req)
    assert status.status == expected
    assert status.error_code


async def test_full_16k_response_is_kept_when_continuing(monkeypatch: pytest.MonkeyPatch) -> None:
    calls: list[dict[str, Any]] = []
    prefix = '事实依据 [S1]。' * 4000

    async def stream(**kwargs: Any) -> TextGenerationResult:
        calls.append(kwargs)
        chunk = prefix if len(calls) == 1 else '\n## 证据缺口\n尚未确认其他条件。'
        await kwargs['on_delta'](chunk)
        return result(chunk, truncated=len(calls) == 1)
    monkeypatch.setattr(direct, 'stream_text', stream)
    status = await finished(direct.DirectResearchAdapter(), request())
    assert status.status == 'succeeded'
    assert len(calls) == 2
    assert calls[0]['system_prompt'] == calls[1]['system_prompt']
    assert status.output_text.count('事实依据') == 4000
    assert '证据缺口' in status.output_text
    assert status.cost.token_output_total == 40


async def test_cancel_interrupts_live_request(monkeypatch: pytest.MonkeyPatch) -> None:
    entered = asyncio.Event()
    stopped = asyncio.Event()

    async def stream(**kwargs: Any) -> TextGenerationResult:
        entered.set()
        try:
            await asyncio.Event().wait()
        finally:
            stopped.set()
        raise AssertionError('unreachable')
    monkeypatch.setattr(direct, 'stream_text', stream)
    adapter = direct.DirectResearchAdapter()
    req = request()
    await adapter.submit(req)
    await asyncio.wait_for(entered.wait(), 1)
    outcome = await adapter.cancel(req.job_id)
    assert outcome.was_running
    assert stopped.is_set()
    assert (await adapter.get_status(req.job_id)).status == 'cancelled'


async def test_terminal_direct_jobs_are_pruned() -> None:
    adapter = direct.DirectResearchAdapter()
    adapter._jobs["live"] = direct._Job(request(), status="running")
    for index in range(40):
        adapter._jobs[f"done-{index}"] = direct._Job(
            request(),
            status="succeeded",
            finished_at=float(index),
        )

    original_env = dict(os.environ)
    os.environ["ADAPTER_JOB_MAX_RETAINED"] = "5"
    os.environ["ADAPTER_JOB_TTL_SECONDS"] = "3600"
    try:
        async def complete(job: direct._Job) -> None:
            job.status = "succeeded"

        original_run = adapter._run
        adapter._run = complete  # type: ignore[method-assign]
        await adapter.submit(request(job_id="prune-trigger"))
    finally:
        adapter._run = original_run  # type: ignore[method-assign]
        os.environ.clear()
        os.environ.update(original_env)

    assert "live" in adapter._jobs
    assert len(adapter._jobs) <= 7


async def test_search_dedup_and_single_capture_pass(monkeypatch: pytest.MonkeyPatch) -> None:
    captured_urls: list[str] = []

    async def plan(**kwargs: Any) -> TextGenerationResult:
        return result('{"queries":["postgres vacuum","postgres vacuum"],"gap_queries":["postgres vacuum"]}')

    async def search(query: str, domains: tuple[str, ...]) -> list[Any]:
        return [direct._source('https://postgresql.org/docs/a?utm_source=search'),
                direct._source('https://postgresql.org/docs/a'),
                direct._source('https://postgresql.org/docs/b')]

    async def fetch(url: str) -> FetchedDocument:
        captured_urls.append(url)
        # Only transport is faked. Extraction and evidence filtering are real.
        return FetchedDocument(url=url, final_ip="93.184.216.34", headers={}, status=200,
            content_type='text/html', content=b'<article><h1>Vacuum</h1><p>PostgreSQL vacuum reclaims dead tuples for reuse in the same table.</p></article>',
            elapsed_ms=1)

    async def stream(**kwargs: Any) -> TextGenerationResult:
        assert '原文摘录' in kwargs['system_prompt']
        await kwargs['on_delta']('Space is reusable [S1].')
        return result('Space is reusable [S1].')

    monkeypatch.setattr(direct, 'generate_text', plan)
    monkeypatch.setattr(direct, '_search', search)
    monkeypatch.setattr(direct, 'safe_fetch', fetch)
    monkeypatch.setattr(direct, 'stream_text', stream)
    status = await finished(direct.DirectResearchAdapter(), request(source_refs=(), source_policy='prefer_user_sources'))
    assert status.status == 'succeeded'
    assert len(captured_urls) == 2
    assert len(set(captured_urls)) == 2
    assert all(source.evidence_status == 'fetched' for source in status.sources)
    assert status.cost.search_count == 1


async def test_discovered_urls_never_satisfy_failure_threshold(monkeypatch: pytest.MonkeyPatch) -> None:
    async def plan(**kwargs: Any) -> TextGenerationResult:
        return result('{"queries":["postgres vacuum"],"gap_queries":[]}')

    async def search(*args: Any) -> list[Any]:
        return [direct._source(f'https://example.org/{i}') for i in range(4)]

    async def fetch(*args: Any) -> Any:
        raise RuntimeError('fetch unavailable')
    monkeypatch.setattr(direct, 'generate_text', plan)
    monkeypatch.setattr(direct, '_search', search)
    monkeypatch.setattr(direct, 'safe_fetch', fetch)
    status = await finished(direct.DirectResearchAdapter(), request(source_refs=(), source_policy='prefer_user_sources'))
    assert status.status == 'failed'
    assert len(status.sources) == 4
    assert all(source.evidence_status == 'discovered' for source in status.sources)


async def test_explicit_duckduckgo_does_not_send_to_tavily(monkeypatch: pytest.MonkeyPatch) -> None:
    import ddgs
    called: list[str] = []

    class Search:
        def __init__(self, **kwargs: Any) -> None:
            pass

        def text(self, query: str, **kwargs: Any) -> list[dict[str, str]]:
            called.append(kwargs['backend'])
            return [{'href': 'https://example.org/captured', 'title': 'Captured'}]
    monkeypatch.setenv('RETRIEVER', 'duckduckgo')
    monkeypatch.setenv('TAVILY_API_KEY', 'fixture-not-a-real-key')
    monkeypatch.setattr(ddgs, 'DDGS', Search)
    rows = await direct._search('research query', ())
    assert called == ['bing']
    assert len(rows) == 1
    assert rows[0].evidence_status == 'discovered'


async def test_brief_captures_url_and_rejects_missing_required_source(monkeypatch: pytest.MonkeyPatch) -> None:
    seen: list[str] = []

    async def fetch(url: str) -> FetchedDocument:
        seen.append(url)
        return FetchedDocument(url=url, final_ip='93.184.216.34', headers={}, status=200,
            content_type='text/html', content=b'<article><p>A unique captured statement about space reuse and table locks.</p></article>', elapsed_ms=1)

    async def stream(**kwargs: Any) -> TextGenerationResult:
        assert 'unique captured statement' in kwargs['user_prompt']
        await kwargs['on_delta']('Faithful source summary.')
        return result('Faithful source summary.')
    monkeypatch.setattr(direct, 'safe_fetch', fetch)
    monkeypatch.setattr(brief_module, 'stream_text', stream)
    req = request(report_type='summary_brief', context=None, source_refs=(
        {'type': 'url', 'value': 'https://example.org/source', 'required': True},
    ))
    status = await finished(direct.DirectResearchAdapter(), req)
    assert status.status == 'succeeded'
    assert seen == ['https://example.org/source']

    async def fail(url: str) -> FetchedDocument:
        raise RuntimeError('unreachable')
    monkeypatch.setattr(direct, 'safe_fetch', fail)
    status = await finished(direct.DirectResearchAdapter(), req)
    assert status.status == 'failed'
    assert not status.output_text


async def test_long_brief_reads_every_chunk_including_tail(monkeypatch: pytest.MonkeyPatch) -> None:
    seen: list[str] = []
    monkeypatch.setenv('RADAR_BRIEF_CHUNK_TOKENS', '512')

    async def generate(**kwargs: Any) -> TextGenerationResult:
        seen.append(kwargs['user_prompt'])
        marker = 'TAIL_FACT' if 'TAIL_FACT' in kwargs['user_prompt'] else 'covered section'
        return result(marker)

    async def stream(**kwargs: Any) -> TextGenerationResult:
        assert 'TAIL_FACT' in kwargs['user_prompt']
        await kwargs['on_delta']('Whole article summary including tail.')
        return result('Whole article summary including tail.')
    monkeypatch.setattr(brief_module, 'generate_text', generate)
    monkeypatch.setattr(brief_module, 'stream_text', stream)
    status = await finished(direct.DirectResearchAdapter(), request(
        report_type='summary_brief', source_refs=(), context=('paragraph evidence. '*400)+'TAIL_FACT',
    ))
    assert status.status == 'succeeded'
    assert len(seen) > 1
    assert any('TAIL_FACT' in prompt for prompt in seen)


async def test_official_repair_uses_slots_for_missing_product(monkeypatch: pytest.MonkeyPatch) -> None:
    seen: list[str] = []
    adapter = direct.DirectResearchAdapter()
    req = request(topic='Compare official Claude Gemini ChatGPT deep research workflows', source_refs=(), source_policy='prefer_user_sources')
    job = direct._Job(req)
    for i in range(10):
        source = direct._source(f'https://anthropic.com/discovered/{i}')
        assert source is not None
        job.sources[source.canonical_key] = source
    for host in ('anthropic.com', 'openai.com'):
        for i in range(3):
            source = direct._source(f'https://{host}/captured/{i}')
            assert source is not None
            job.sources[source.canonical_key] = replace(source, evidence_status='fetched', snippet='captured evidence')
    for i in range(3):
        source = direct._source(f'https://ai.google.dev/grounding/{i}')
        assert source is not None
        job.sources[source.canonical_key] = source

    async def fetch(url: str) -> FetchedDocument:
        seen.append(url)
        return FetchedDocument(url=url, final_ip='93.184.216.34', headers={}, status=200,
            content_type='text/html', content=b'<article><p>Grounded public evidence about research API citations and safety.</p></article>', elapsed_ms=1)
    monkeypatch.setattr(direct, 'safe_fetch', fetch)
    await adapter._capture(job, 3)
    assert len(seen) == 3
    assert all(url.startswith('https://ai.google.dev/') for url in seen)


async def test_single_pass_memo_keeps_five_section_contract_and_inline_citations(monkeypatch: pytest.MonkeyPatch) -> None:
    from ai_engine.decision_memo import is_valid_decision_memo
    memo = '# 决策备忘\n\n## 问题\n如何安全使用？\n\n## 建议\n先验证 [S1]。\n\n## 关键声明\n1. 证据限定空间重用 [S1]。\n\n## 风险与未确认\n尚未确认并发成本。\n\n## 下一步验证\n在副本验证锁行为。'
    calls = 0

    async def stream(**kwargs: Any) -> TextGenerationResult:
        nonlocal calls
        calls += 1
        await kwargs['on_delta'](memo)
        return result(memo)
    monkeypatch.setattr(direct, 'stream_text', stream)
    status = await finished(direct.DirectResearchAdapter(), request(report_type='decision_memo'))
    assert status.status == 'succeeded'
    assert calls == 1
    assert is_valid_decision_memo(status.output_text)
    assert '## 参考文献' not in status.output_text


async def test_single_pass_web_brief_rejects_oversized_artifact_without_trimming_evidence(monkeypatch: pytest.MonkeyPatch) -> None:
    body = '# 来源简报\n\n## 决策摘要\n' + '事实依据。'*1000 + '\n## 关键发现\n有证据 [S1]。\n## 风险与限制\n未确认。\n## 下一步行动\n验证。\n## 结构化推荐\n暂不定案。'

    async def stream(**kwargs: Any) -> TextGenerationResult:
        await kwargs['on_delta'](body)
        return result(body)
    monkeypatch.setattr(direct, 'stream_text', stream)
    status = await finished(direct.DirectResearchAdapter(), request(report_type='web_brief', report_length='brief'))
    assert status.status == 'partial'
    assert status.output_text == body  # Failed validation never silently deletes paragraphs.


async def test_comparison_matrix_dedupes_rows_and_keeps_plain_citations(monkeypatch: pytest.MonkeyPatch) -> None:
    matrix = (
        '# 对比矩阵\n\n'
        '## 对比矩阵\n'
        '| 维度 | 方案 A | 方案 B |\n'
        '| --- | --- | --- |\n'
        '| 延迟 | 低 [S1] | 高 [S1] |\n'
        '| 延迟 | 低 [S1] | 高 [S1] |\n'
    )

    async def fetch(url: str) -> FetchedDocument:
        return FetchedDocument(
            url=url, final_ip='93.184.216.34', headers={}, status=200,
            content_type='text/html',
            content=b'<article><p>PostgreSQL vacuum reclaims dead tuples for reuse in the same table.</p></article>',
            elapsed_ms=1,
        )

    async def stream(**kwargs: Any) -> TextGenerationResult:
        await kwargs['on_delta'](matrix)
        return result(matrix)

    monkeypatch.setattr(direct, 'safe_fetch', fetch)
    monkeypatch.setattr(direct, 'stream_text', stream)
    web_refs = tuple(
        {'type': 'url', 'value': f'https://postgresql.org/docs/{i}', 'resolvedTitle': f'Captured {i}'}
        for i in range(3)
    )
    status = await finished(
        direct.DirectResearchAdapter(),
        request(report_type='comparison_matrix', objective='compare', source_refs=web_refs),
    )
    assert status.status == 'succeeded'
    assert status.output_text is not None
    assert status.output_text.count('| 延迟 |') == 1
    assert '[S1]' in status.output_text


async def test_learning_path_fills_answer_boundary_and_enforces_budget(monkeypatch: pytest.MonkeyPatch) -> None:
    from ai_engine.learning_path import MAX_CHARS, is_valid_learning_path

    filler = '这是扩展解释。' * 400
    path = (
        '# 学习路径\n\n'
        '## 90 秒回答\n用 30 分钟掌握核心机制 [S1]。\n\n'
        '## 概念图\n| 概念 | 作用 | 常见误区 |\n| --- | --- | --- |\n| MVCC | 多版本并发控制 [S1] | 误以为不产生死元组 |\n\n'
        f'## 分层解释\n1. 先理解快照隔离 [S1]。\n\n{filler}\n\n'
        '## 可运行示例\n```sql\nBEGIN; SELECT 1;\n```\n预期输出：返回 1 [S1]。\n\n'
        '## 常见误区\n长事务会阻塞死元组回收 [S1]。\n\n'
        '## 自检\n'
        '1. 为什么旧版本不能立即回收？\n答案要点：旧快照仍可能读取旧版本 [S1]。\n'
        '2. 长事务为什么会阻塞清理？\n答案要点：本轮未确认。\n'
    )

    async def fetch(url: str) -> FetchedDocument:
        return FetchedDocument(
            url=url, final_ip='93.184.216.34', headers={}, status=200,
            content_type='text/html',
            content=b'<article><p>Long transactions hold back the vacuum horizon and block dead tuple cleanup.</p></article>',
            elapsed_ms=1,
        )

    async def stream(**kwargs: Any) -> TextGenerationResult:
        await kwargs['on_delta'](path)
        return result(path)

    monkeypatch.setattr(direct, 'safe_fetch', fetch)
    monkeypatch.setattr(direct, 'stream_text', stream)
    web_refs = tuple(
        {'type': 'url', 'value': f'https://postgresql.org/docs/{i}', 'resolvedTitle': f'Captured {i}'}
        for i in range(3)
    )
    status = await finished(
        direct.DirectResearchAdapter(),
        request(report_type='learning_path', objective='learn', source_refs=web_refs),
    )
    assert status.status == 'succeeded'
    assert status.output_text is not None
    assert is_valid_learning_path(status.output_text)
    assert len(status.output_text) <= MAX_CHARS + 500
    assert '[S1]' in status.output_text

