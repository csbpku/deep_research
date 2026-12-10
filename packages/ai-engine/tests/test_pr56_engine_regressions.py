"""Regression coverage for review lifetimes and the real memo adapter boundary."""
from __future__ import annotations

import asyncio
from types import SimpleNamespace

import httpx
import pytest

from ai_engine import reviewer
from ai_engine.adapters.base import AdapterSource
from ai_engine.llm import token_budget


def _source(*, captured: bool = True) -> AdapterSource:
    url = 'https://example.com/captured' if captured else 'https://example.com/discovered'
    return AdapterSource(
        source_ref={'type': 'url', 'value': url}, canonical_key=url,
        title='Captured docs' if captured else 'Discovery only',
        snippet='Captured passage proves the bounded claim.' if captured else None,
        score=1.0, step_captured='search',
        evidence_status='fetched' if captured else 'discovered',
    )


@pytest.mark.asyncio
@pytest.mark.parametrize('cancel_review', [False, True])
async def test_inventory_failure_awaits_siblings_before_budget_settlement(
    monkeypatch: pytest.MonkeyPatch, cancel_review: bool,
):
    events: list[str] = []
    started = asyncio.Event()
    stopped = asyncio.Event()
    provider_tasks: list[asyncio.Task] = []
    chunks = [SimpleNamespace(index=i, start=i, end=i + 1, text=f'chunk{i}') for i in (1, 2)]

    async def reserve(**_):
        return token_budget.TokenReservation('reservation', 100_000)

    async def release(_):
        events.append('release')
        assert stopped.is_set(), 'budget released while sibling provider request is still alive'

    async def generate(**kwargs):
        provider_tasks.append(asyncio.current_task())
        if 'chunk1' in kwargs['user_prompt']:
            await started.wait()
            if cancel_review:
                await asyncio.Event().wait()
            raise RuntimeError('provider failed')
        started.set()
        try:
            await asyncio.Event().wait()
        finally:
            # Simulate asynchronous SDK cleanup, not just task.cancel().
            await asyncio.sleep(0)
            stopped.set()
            events.append('provider_stopped')

    monkeypatch.setattr(reviewer, 'split_text_by_token_budget', lambda *args: chunks)
    monkeypatch.setattr(reviewer, 'generate_text', generate)
    monkeypatch.setattr(token_budget, 'reserve_llm_tokens', reserve)
    monkeypatch.setattr(token_budget, 'release_llm_tokens', release)
    review_task = asyncio.create_task(
        reviewer.DefaultResearchReviewer().review('plain report', (_source(),), 'topic'),
    )
    if cancel_review:
        await started.wait()
        review_task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await review_task
    else:
        result = await review_task
        assert result.status == 'review_unavailable'
    # Keep the failing baseline run from leaking its intentionally blocked request.
    for task in provider_tasks:
        if not task.done():
            task.cancel()
    await asyncio.gather(*provider_tasks, return_exceptions=True)
    assert events[0] == 'provider_stopped'
    assert events.count('release') == 1
    assert events[-1] == 'release'


@pytest.mark.asyncio
async def test_recursive_adjudication_respects_shared_concurrency(monkeypatch: pytest.MonkeyPatch):
    active = peak = calls = 0
    monkeypatch.setenv('FACT_REVIEW_CONCURRENCY', '3')
    monkeypatch.setenv('FACT_REVIEW_BATCH_SIZE', '6')

    async def generate(**_):
        nonlocal active, peak, calls
        active += 1
        peak = max(peak, active)
        calls += 1
        try:
            await asyncio.sleep(0.001)
            raise ValueError('malformed JSON')
        finally:
            active -= 1

    async def emit(*_):
        pass

    inventory = tuple(reviewer.ClaimInventoryItem(f'C{i}', f'claim {i}', 'medium', 'external_fact')
                      for i in range(18))
    monkeypatch.setattr(reviewer, 'generate_text', generate)
    result = await reviewer._adjudicate_fact_batches(
        inventory=inventory, source_text='captured evidence', topic='topic',
        report_type='research_report', llm_spec=None, inventory_coverage='complete', emit_phase=emit,
    )
    assert calls > 6, 'the fixture must exercise recursive split recovery'
    assert result.coverage_status == 'insufficient'
    assert peak <= 3


@pytest.mark.asyncio
@pytest.mark.parametrize('status', [401, 403, 429])
async def test_auth_and_quota_failures_do_not_split_or_retry(monkeypatch: pytest.MonkeyPatch, status: int):
    calls = 0

    async def generate(**_):
        nonlocal calls
        calls += 1
        response = httpx.Response(status, request=httpx.Request('POST', 'https://provider.example'))
        response.raise_for_status()

    monkeypatch.setattr(reviewer, 'generate_text', generate)
    result, error = await reviewer._adjudicate_batch_with_split(
        batch=tuple(reviewer.ClaimInventoryItem(f'C{i}', f'claim {i}', 'medium', 'external_fact')
                    for i in range(6)),
        batch_index=1, batch_count=1, topic='topic', report_type='research_report',
        source_text='evidence', llm_spec=None,
    )
    assert result is None and error is not None
    assert calls == 1


@pytest.mark.asyncio
async def test_inventory_retries_a_transient_provider_failure(monkeypatch: pytest.MonkeyPatch):
    invocations = 0

    async def generate(**kwargs):
        nonlocal invocations
        if '这是报告全文第' not in kwargs['user_prompt']:
            return SimpleNamespace(text='{"status":"passed","claims":[],"revision_instructions":[]}', truncated=False)
        invocations += 1
        if invocations == 1:
            raise RuntimeError('provider 500')
        return SimpleNamespace(text='{"coverage_status":"complete","claims":[]}', truncated=False)

    monkeypatch.setattr(reviewer, 'generate_text', generate)
    result = await reviewer.DefaultResearchReviewer().review('plain report', (_source(),), 'topic')
    assert result.status == 'passed'
    assert invocations == 2
