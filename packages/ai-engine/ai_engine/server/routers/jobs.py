"""AI research job submission, status polling, listing, cancellation, and runner dispatch."""

from __future__ import annotations

import asyncio
import os
import uuid
from typing import Annotated, Any, cast

import structlog
from fastapi import APIRouter, Depends, Path, Query, Request, status
from pydantic import BaseModel, Field

from ai_engine.adapters.base import ResearchEngineAdapter
from ai_engine.contracts.errors import AdapterError
from ai_engine.contracts.states import ReportType, SourcePolicy
from ai_engine.job_runner.models import JobSnapshot
from ai_engine.job_runner.runner import run_one_available_job
from ai_engine.job_runner.store import JobStore, make_job_snapshot
from ai_engine.server.deps import (
    _adapter_singleton,
    _http_error,
    _http_error_with_details,
    _is_idempotency_replay,
    _iso,
    _parse_status_filter,
    _research_deliverable_status,
    _run_gate,
    _store_get_row,
    _store_singleton,
    server_attr,
    track_background_task,
)
from ai_engine.server.review_orchestrator import _make_draft_factory
from ai_engine.settings import settings

router = APIRouter()


class SubmitAiJobBody(BaseModel):
    """Mirrors ``packages/shared/src/schemas.ts CreateAiJobInput``."""

    job_id: str = Field(default_factory=lambda: str(uuid.uuid4()))
    requester_id: str = Field(default="00000000-0000-0000-0000-000000000001")
    topic: str = Field(min_length=2, max_length=200)
    context: str | None = Field(default=None, max_length=128000)
    report_type: ReportType = Field(default="research_report")
    source_policy: SourcePolicy = Field(default="prefer_user_sources")
    report_length: str = Field(default="standard")
    max_urls_to_scrape: int | None = Field(default=None, ge=5, le=48)
    source_refs: list[dict[str, str | bool]] = Field(default_factory=list, max_length=10)
    idempotency_key: str | None = Field(default=None, max_length=64)


class SubmitAiJobResponse(BaseModel):
    job_id: str
    status: str
    topic: str | None = None
    final_status: str | None = None
    current_step: str | None = None
    sources_count: int = 0
    partial_sources_count: int = 0
    failed_sources_count: int = 0
    error_stage: str | None = None
    draft_research_id: str | None = None
    report_type: str | None = None
    output_text: str | None = None
    token_input_total: int = 0
    token_output_total: int = 0
    cost_cents: int = 0
    search_count: int = 0
    error_code: str | None = None
    error_message: str | None = None
    error_details: dict[str, object] | None = None
    request_id: str | None = None
    started_at: str | None = None
    created_at: str | None = None
    completed_at: str | None = None
    is_inferred: bool = False
    review: dict[str, object] | None = None
    research_progress: dict[str, object] | None = None


class CancelAiJobResponse(BaseModel):
    job_id: str
    was_queued: bool
    was_running: bool


class ListAiJobsItem(BaseModel):
    job_id: str
    topic: str
    status: str
    current_step: str | None = None
    report_type: str
    report_length: str = "standard"
    has_report: bool = False
    captured_sources_count: int = 0
    deliverable_status: str = "none"
    source_policy: str
    source_refs: list[dict[str, object]] = Field(default_factory=list)
    token_input_total: int = 0
    token_output_total: int = 0
    cost_cents: int = 0
    draft_research_id: str | None = None
    published_research_id: str | None = None
    error_code: str | None = None
    error_message: str | None = None
    error_details: dict[str, object] | None = None
    review_status: str | None = None
    created_at: str | None = None
    updated_at: str | None = None
    completed_at: str | None = None


class ListAiJobsResponse(BaseModel):
    items: list[ListAiJobsItem]
    total: int
    limit: int
    offset: int


async def _run_ai_job_once(
    store: JobStore,
    adapter: ResearchEngineAdapter,
    worker_id: str,
) -> Any:
    async with _run_gate():
        return await run_one_available_job(
            store=store,
            adapter=adapter,
            worker_id=worker_id,
            draft_factory=_make_draft_factory(store),
        )


def _spawn_background_run(
    *,
    store: JobStore,
    adapter: ResearchEngineAdapter,
    job_id: str,
    request_id: str | None,
) -> asyncio.Task[None]:
    task = asyncio.create_task(
        _background_run(
            store=store, adapter=adapter, job_id=job_id, request_id=request_id
        ),
        name=f"ai-job-run-{job_id}",
    )
    return track_background_task(task)


async def _background_run(
    *,
    store: JobStore,
    adapter: ResearchEngineAdapter,
    job_id: str,
    request_id: str | None,
) -> None:
    log = structlog.get_logger("ai_engine.runner")
    try:
        async with _run_gate():
            outcome = await run_one_available_job(
                store=store,
                adapter=adapter,
                worker_id=f"ai-run-{os.getpid()}-{uuid.uuid4().hex[:8]}",
                draft_factory=_make_draft_factory(store),
            )
        if outcome is None:
            log.warning(
                "ai-engine.background.no_job",
                request_id=request_id,
                job_id=job_id,
            )
        else:
            log.info(
                "ai-engine.background.done",
                request_id=request_id,
                job_id=outcome.job_id,
                final_status=outcome.final_status,
                current_step=outcome.current_step,
                cost_cents=outcome.cost.cost_cents,
            )
    except Exception as exc:
        log.exception(
            "ai-engine.background.unhandled",
            request_id=request_id,
            job_id=job_id,
            error_type=type(exc).__name__,
            error_message=str(exc)[:300],
        )


@router.post(
    "/api/ai/jobs",
    response_model=SubmitAiJobResponse,
    status_code=status.HTTP_202_ACCEPTED,
)
async def submit_ai_job(
    body: SubmitAiJobBody,
    request: Request,
    store: Annotated[JobStore, Depends(_store_singleton)],
) -> SubmitAiJobResponse:
    if body.source_policy == "only_user_sources" and not body.source_refs:
        raise _http_error(
            "AI_INVALID_SOURCE_POLICY",
            "only_user_sources requires at least one source_ref",
        )

    resolved_source_refs: tuple[dict[str, str | bool], ...] = tuple(body.source_refs)
    from ai_engine.job_runner.db_store import DbJobStore

    if isinstance(store, DbJobStore):
        try:
            resolved_source_refs = await store.resolve_internal_source_refs(
                body.source_refs,
                requester_id=body.requester_id,
            )
        except AdapterError as exc:
            raise _http_error(exc.code, exc.message) from exc

    if body.idempotency_key:
        existing = await store.find_by_idempotency_key(
            body.requester_id, body.idempotency_key
        )
        if _is_idempotency_replay(existing, body.job_id):
            assert existing is not None
            snap = existing.snapshot
            return SubmitAiJobResponse(
                job_id=snap.job_id,
                status=snap.status,
                final_status=snap.status if snap.status in {"succeeded", "failed", "partial", "cancelled"} else None,
                current_step=snap.current_step,
                sources_count=len(snap.source_refs),
                token_input_total=0,
                token_output_total=0,
                cost_cents=0,
                search_count=0,
                error_code=None,
                error_message=None,
                request_id=getattr(request.state, "request_id", None),
            )

    user_limit = settings.research.budget_user_daily
    team_limit = settings.research.budget_team_daily

    snapshot = make_job_snapshot(
        topic=body.topic,
        requester_id=body.requester_id,
        report_type=body.report_type,
        source_policy=body.source_policy,
        report_length=body.report_length,
        max_urls_to_scrape=body.max_urls_to_scrape,
    )
    snapshot = type(snapshot)(
        job_id=body.job_id,
        requester_id=snapshot.requester_id,
        topic=snapshot.topic,
        context=body.context,
        report_type=snapshot.report_type,
        source_policy=snapshot.source_policy,
        report_length=snapshot.report_length,
        max_urls_to_scrape=snapshot.max_urls_to_scrape,
        status=snapshot.status,
        current_step=snapshot.current_step,
        attempts=snapshot.attempts,
        idempotency_key=body.idempotency_key,
        source_refs=resolved_source_refs,
    )
    exceeded = await store.enqueue_with_quota(
        snapshot, user_limit=user_limit, team_limit=team_limit
    )
    if exceeded is not None:
        raise _http_error_with_details(
            "AI_QUOTA_EXCEEDED",
            "个人今日 AI 调研配额已用完"
            if exceeded.scope == "user"
            else "团队今日 AI 调研配额已用完",
            {"scope": exceeded.scope, "used": exceeded.used, "limit": exceeded.limit},
        )
    if isinstance(store, DbJobStore):
        await store.persist_source_refs(body.job_id, resolved_source_refs)

    adapter = server_attr("_adapter_singleton", _adapter_singleton)()
    job_id = body.job_id
    request_id = getattr(request.state, "request_id", None)
    spawn_fn = server_attr("_spawn_background_run", _spawn_background_run)
    spawn_fn(
        store=store,
        adapter=adapter,
        job_id=job_id,
        request_id=request_id,
    )

    return SubmitAiJobResponse(
        job_id=job_id,
        status="queued",
        final_status=None,
        current_step=None,
        sources_count=0,
        token_input_total=0,
        token_output_total=0,
        cost_cents=0,
        search_count=0,
        error_code=None,
        error_message=None,
        request_id=request_id,
    )


@router.get("/api/ai/jobs", response_model=ListAiJobsResponse)
async def list_ai_jobs(
    request: Request,
    store: Annotated[JobStore, Depends(_store_singleton)],
    requester_id: Annotated[str, Query(min_length=36, max_length=36)],
    status: Annotated[str | None, Query()] = None,
    limit: Annotated[int, Query(ge=1, le=100)] = 50,
    offset: Annotated[int, Query(ge=0)] = 0,
) -> ListAiJobsResponse:
    del request
    rows = await store.list_jobs(
        requester_id=requester_id,
        status_filter=_parse_status_filter(status),
        limit=limit,
        offset=offset,
    )
    total = await store.count_jobs(
        requester_id=requester_id,
        status_filter=_parse_status_filter(status),
    )

    items: list[ListAiJobsItem] = []
    for view in rows:
        snap = view.snapshot
        output_text = getattr(view, "output_text", None)
        draft_research_id = getattr(view, "draft_research_id", None)
        draft_research_body = getattr(view, "draft_research_body", None)
        items.append(
            ListAiJobsItem(
                job_id=snap.job_id,
                topic=snap.topic,
                status=snap.status,
                current_step=snap.current_step,
                report_type=snap.report_type,
                report_length=snap.report_length,
                has_report=bool(output_text or draft_research_id),
                captured_sources_count=len(getattr(view, "last_sources", ())),
                deliverable_status=_research_deliverable_status(
                    output_text or draft_research_body,
                    draft_research_id,
                ),
                source_policy=snap.source_policy,
                source_refs=[cast(dict[str, object], dict(ref)) for ref in snap.source_refs],
                token_input_total=getattr(view, "last_token_in", 0),
                token_output_total=getattr(view, "last_token_out", 0),
                cost_cents=getattr(view, "last_cost_cents", 0),
                draft_research_id=draft_research_id,
                published_research_id=getattr(view, "published_research_id", None),
                error_code=getattr(view, "last_error_code", None),
                error_message=getattr(view, "last_error_message", None),
                error_details=getattr(view, "last_error_details", None),
                review_status=(
                    getattr(view, "review_details", {}).get("status")
                    if isinstance(getattr(view, "review_details", None), dict)
                    and isinstance(getattr(view, "review_details", {}).get("status"), str)
                    else None
                ),
                created_at=_iso(getattr(view, "created_at", None)),
                updated_at=_iso(getattr(view, "updated_at", None)),
                completed_at=_iso(getattr(view, "completed_at", None)),
            )
        )
    return ListAiJobsResponse(
        items=items,
        total=total,
        limit=limit,
        offset=offset,
    )


@router.get("/api/ai/jobs/{job_id}", response_model=SubmitAiJobResponse)
async def get_ai_job(
    job_id: Annotated[str, Path(min_length=1)],
    request: Request,
    store: Annotated[JobStore, Depends(_store_singleton)],
) -> SubmitAiJobResponse:
    row: Any = await _store_get_row(store, job_id)
    if row is None:
        raise _http_error("AI_JOB_NOT_FOUND", f"job {job_id} not found")
    snap: JobSnapshot = row.snapshot
    last_sources = getattr(row, "last_sources", ())
    last_failed_sources = getattr(row, "last_failed_sources", ())
    persisted_review = getattr(row, "review_details", None)
    research_progress = (
        persisted_review.get("research_progress")
        if isinstance(persisted_review, dict)
        and isinstance(persisted_review.get("research_progress"), dict)
        else None
    )
    is_inferred = snap.status == "succeeded" and len(last_sources) == 0
    error_stage = snap.current_step if snap.status in ("failed", "partial") else None
    return SubmitAiJobResponse(
        job_id=snap.job_id,
        status="stored",
        topic=snap.topic,
        final_status=snap.status,
        current_step=snap.current_step,
        sources_count=len(last_sources),
        partial_sources_count=len(last_sources),
        failed_sources_count=len(last_failed_sources),
        error_stage=error_stage,
        draft_research_id=getattr(row, "draft_research_id", None),
        report_type=snap.report_type,
        output_text=getattr(row, "output_text", None),
        token_input_total=getattr(row, "last_token_in", 0),
        token_output_total=getattr(row, "last_token_out", 0),
        cost_cents=getattr(row, "last_cost_cents", 0),
        search_count=len(last_sources),
        error_code=getattr(row, "last_error_code", None),
        error_message=getattr(row, "last_error_message", None),
        error_details=getattr(row, "last_error_details", None),
        request_id=getattr(request.state, "request_id", None),
        started_at=_iso(getattr(row, "started_at", None)),
        created_at=_iso(getattr(row, "created_at", None)),
        completed_at=_iso(getattr(row, "completed_at", None)),
        is_inferred=is_inferred,
        review=persisted_review,
        research_progress=research_progress,
    )


@router.post("/api/ai/jobs/{job_id}/cancel", response_model=CancelAiJobResponse)
async def cancel_ai_job(
    job_id: Annotated[str, Path(min_length=1)],
    store: Annotated[JobStore, Depends(_store_singleton)],
) -> CancelAiJobResponse:
    row = await _store_get_row(store, job_id)
    if row is None:
        raise _http_error("AI_JOB_NOT_FOUND", f"job {job_id} not found")
    current_status = row.snapshot.status
    if current_status not in {"queued", "running"}:
        raise _http_error(
            "AI_JOB_NOT_CANCELLABLE",
            f"job {job_id} is already {current_status}",
        )

    previous_status = await store.cancel_job(job_id)
    if previous_status is None:
        raise _http_error(
            "AI_JOB_NOT_CANCELLABLE",
            f"job {job_id} changed state before cancellation",
        )

    adapter = server_attr("_adapter_singleton", _adapter_singleton)()
    if previous_status == "running":
        try:
            await adapter.cancel(job_id)
        except AdapterError as exc:
            structlog.get_logger("ai_engine.cancel").warning(
                "ai-engine.cancel.adapter_missed",
                job_id=job_id,
                error_code=exc.code,
            )
    return CancelAiJobResponse(
        job_id=job_id,
        was_queued=previous_status == "queued",
        was_running=previous_status == "running",
    )
