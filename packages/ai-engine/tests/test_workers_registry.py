"""Tests for the declarative background worker registry."""

from __future__ import annotations

import asyncio
from types import SimpleNamespace

import pytest

from ai_engine.server.workers import (
    WorkerSpec,
    build_worker_specs,
    start_background_workers,
    stop_background_workers,
)


async def _noop_run(*_args: object, **_kwargs: object) -> None:
    return None


def test_build_worker_specs_gates_legacy_enrichment_workers(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    app_stub = SimpleNamespace(state=SimpleNamespace(db_pool=None))
    monkeypatch.setenv("ANYTHINGLLM_PERSONAL_KNOWLEDGE_ENABLED", "0")

    browser_specs = build_worker_specs(
        app_stub,  # type: ignore[arg-type]
        run_ai_job_once=_noop_run,
        review_one_item=_noop_run,
        enrichment_enabled=False,
    )
    browser_enabled = {spec.name: spec.enabled() for spec in browser_specs}
    assert browser_enabled["lease-reaper"] is True
    assert browser_enabled["ai-job-worker"] is True
    assert browser_enabled["radar-enrichment-recovery"] is False
    assert browser_enabled["llm-recovery"] is False
    assert browser_enabled["radar-render-review"] is False
    assert browser_enabled["radar-review-reconciliation"] is False
    assert browser_enabled["personal-knowledge-index-worker"] is False

    enriched_specs = build_worker_specs(
        app_stub,  # type: ignore[arg-type]
        run_ai_job_once=_noop_run,
        review_one_item=_noop_run,
        enrichment_enabled=True,
    )
    enriched_enabled = {spec.name: spec.enabled() for spec in enriched_specs}
    assert enriched_enabled["radar-enrichment-recovery"] is True
    assert enriched_enabled["llm-recovery"] is True
    assert enriched_enabled["radar-render-review"] is True
    assert enriched_enabled["radar-review-reconciliation"] is True


def test_build_worker_specs_respects_individual_disable_flags(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    app_stub = SimpleNamespace(state=SimpleNamespace(db_pool=None))
    monkeypatch.setenv("SHARE_WORKER_ENABLED", "0")
    monkeypatch.setenv("TOPIC_SYNTHESIS_ENABLED", "0")

    specs = build_worker_specs(
        app_stub,  # type: ignore[arg-type]
        run_ai_job_once=_noop_run,
        review_one_item=_noop_run,
        enrichment_enabled=False,
    )
    enabled = {spec.name: spec.enabled() for spec in specs}
    assert enabled["share-submission-worker"] is False
    assert enabled["radar-topic-synthesis"] is False
    assert enabled["fact-review-worker"] is True


@pytest.mark.asyncio
async def test_build_worker_specs_honors_app_share_submission_hook(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import ai_engine.server.app as app_module

    called: list[object] = []

    async def fake_share_loop(app_instance: object) -> None:
        called.append(app_instance)

    app_stub = SimpleNamespace(state=SimpleNamespace(db_pool=None))
    monkeypatch.setattr(app_module, "_share_submission_worker_loop", fake_share_loop)
    specs = build_worker_specs(
        app_stub,  # type: ignore[arg-type]
        run_ai_job_once=_noop_run,
        review_one_item=_noop_run,
        enrichment_enabled=False,
        share_submission_worker_loop=lambda inst: app_module._share_submission_worker_loop(inst),
    )
    share_spec = next(spec for spec in specs if spec.name == "share-submission-worker")
    await share_spec.runner()
    assert called == [app_stub]


@pytest.mark.asyncio
async def test_start_and_stop_background_workers_isolates_failures() -> None:
    cancelled: list[str] = []

    async def healthy() -> None:
        try:
            await asyncio.sleep(60)
        except asyncio.CancelledError:
            cancelled.append("healthy")
            raise

    async def failing_on_cancel() -> None:
        try:
            await asyncio.sleep(60)
        except asyncio.CancelledError:
            cancelled.append("failing")
            raise RuntimeError("boom")

    async def disabled() -> None:
        cancelled.append("disabled")

    specs = [
        WorkerSpec(name="healthy", enabled=lambda: True, runner=healthy),
        WorkerSpec(name="disabled", enabled=lambda: False, runner=disabled),
        WorkerSpec(name="failing", enabled=lambda: True, runner=failing_on_cancel),
    ]
    tasks = start_background_workers(specs)
    assert [t.get_name() for t in tasks] == ["healthy", "failing"]
    await asyncio.sleep(0)
    await stop_background_workers(tasks)
    assert cancelled == ["healthy", "failing"]
