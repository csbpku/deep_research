"""Server package — FastAPI app, lifespan, middlewares, and router assembly."""

from __future__ import annotations

import asyncio
import logging
import uuid
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager

import structlog
from dotenv import load_dotenv
from fastapi import FastAPI, Request, Response
from fastapi.responses import JSONResponse

from ai_engine.adapters.base import build_adapter
from ai_engine.adapters.fake import FakeAdapter
from ai_engine.contracts.errors import AdapterError
from ai_engine.job_runner.store import build_store
from ai_engine.llm.client import generate_text, generate_vision, stream_text  # noqa: F401
from ai_engine.llm.config import config_snapshot
from ai_engine.llm.db_runtime import LlmDbRuntime, bind_llm_runtime, install_llm_runtime
from ai_engine.llm.routing_store import RoutingUnavailable
from ai_engine.llm.token_budget import (
    TokenBudgetExceeded,
    TokenBudgetUnavailable,
    reserve_llm_token_task,  # noqa: F401
)
from ai_engine.llm.usage_audit import UsageAuditWriter
from ai_engine.radar.governance.governance_endpoint import router as governance_router
from ai_engine.radar.sync_endpoint import router as radar_router
from ai_engine.radar.topics.topic_endpoint import router as topic_router
from ai_engine.server.deps import (  # noqa: F401
    _BACKGROUND_TASKS,
    _adapter_singleton,
    _ai_job_max_concurrency,
    _clip_db_text,
    _error_response,
    _http_error,
    _http_error_with_details,
    _internal_service_auth_failure,
    _is_idempotency_replay,
    _iso,
    _json_int,
    _json_str,
    _merge_auto_radar_refs,
    _parse_status_filter,
    _research_deliverable_status,
    _run_gate,
    _safe_structlog,
    _store_get_row,
    _store_singleton,
    register_app,
)
from ai_engine.server.model_routing import router as model_routing_router
from ai_engine.server.personal_knowledge import router as personal_knowledge_router
from ai_engine.server.research_chat import router as research_chat_router
from ai_engine.server.review_orchestrator import (  # noqa: F401
    _claim_evidence_relation,
    _claims_from_review_inventory,
    _fact_review_heartbeat_seconds,
    _fact_review_timeout_seconds,
    _make_draft_factory,
    _review_heartbeat_loop,
    _review_one_item,
    _review_source_snapshot_hash,
)
from ai_engine.server.routers.assistant import (  # noqa: F401
    AssistantSelection,
    ReadingAnswerTruncatedError,
    ResearchAssistantBody,
    _anythingllm_enabled_for,
    _anythingllm_guide,
    _anythingllm_usage,
    _extract_json_object,
    _extract_verbatim_answer_quotes,
    _generate_full_draft_operation,
    _generate_full_page_answer,
    _reading_answer_payload,
    _reading_answer_token_limit,
    _reading_warnings,
    _strip_reasoning_blocks,
    research_assistant,
    research_assistant_stream,
    router as assistant_router,
)
from ai_engine.server.routers.health import (  # noqa: F401
    HealthResponse,
    _health_payload,
    health_alias,
    healthz,
    preflight,
    router as health_router,
)
from ai_engine.server.routers.jobs import (  # noqa: F401
    CancelAiJobResponse,
    ListAiJobsItem,
    ListAiJobsResponse,
    SubmitAiJobBody,
    SubmitAiJobResponse,
    _background_run,
    _run_ai_job_once,
    _spawn_background_run,
    cancel_ai_job,
    get_ai_job,
    list_ai_jobs,
    router as jobs_router,
    submit_ai_job,
)
from ai_engine.server.routers.reading import (  # noqa: F401
    ReaderImageAnswerBody,
    ReaderImageTranslationBody,
    ReaderSearchBody,
    ReaderVisionTurn,
    _reader_image_wire,
    _reading_answer_image,
    _validate_reader_image,
    reader_search,
    reading_answer_image,
    reading_answer_image_proxy,
    reading_translate_image,
    reading_translate_image_proxy,
    reading_translate_stream,
    reading_translation_profile,
    router as reading_router,
)
from ai_engine.server.routers.shares import (  # noqa: F401
    ShareSubmitResponse,
    ShareUrlRequest,
    router as shares_router,
    submit_share,
)
from ai_engine.server.workers import (
    RADAR_DEFAULT_TIER_MINUTES as _RADAR_DEFAULT_TIER_MINUTES,  # noqa: F401
    build_worker_specs,
    radar_polling_interval_minutes as _radar_polling_interval_minutes,  # noqa: F401
    radar_tiered_sync_loop as _radar_tiered_sync_loop,  # noqa: F401
    seconds_until_next_radar_window as _seconds_until_next_radar_window,  # noqa: F401
    share_submission_worker_loop as _share_submission_worker_loop,
    start_background_workers,
    stop_background_workers,
)
from ai_engine.settings import settings

load_dotenv()

logger = logging.getLogger("ai_engine.server")
structlog.configure(
    processors=[
        structlog.processors.add_log_level,
        structlog.processors.TimeStamper(fmt="iso"),
        structlog.processors.JSONRenderer(),
    ],
    wrapper_class=structlog.make_filtering_bound_logger(logging.INFO),
)


@asynccontextmanager
async def _lifespan(app_instance: FastAPI) -> AsyncIterator[None]:
    structlog.get_logger("ai_engine.server").info(
        "ai-engine.boot",
        extra={"adapter": settings.api.adapter},
    )
    from ai_engine.blocking import parser_scheduler
    from ai_engine.http_pool import close_http_pool, start_http_pool
    from ai_engine.job_runner.db_store import DbJobStore

    http_pool = start_http_pool()
    store = build_store()
    app_instance.state.job_store = store
    worker_tasks: list[asyncio.Task[None]] = []
    audit_writer: UsageAuditWriter | None = None
    reset_llm_runtime: Callable[[], None] | None = None
    app_instance.state.adapter = build_adapter()
    if isinstance(store, DbJobStore):
        await store.open()
        app_instance.state.db_pool = store.pool
        audit_writer = UsageAuditWriter(store.pool)
        await audit_writer.start()
        llm_runtime = LlmDbRuntime(store.pool, audit_writer)
        app_instance.state.llm_db_runtime = llm_runtime
        reset_llm_runtime = install_llm_runtime(llm_runtime)
        app_instance.state.radar_sync_lock = asyncio.Lock()
        from ai_engine.job_runner.wakeups import WorkerWakeups

        app_instance.state.import_store = store.table_view("content_import_jobs")
        wakeups = WorkerWakeups(
            store.dsn,
            pool=store.pool,
            import_stale_seconds=app_instance.state.import_store.stale_heartbeat_seconds,
        )
        app_instance.state.worker_wakeups = wakeups
        await wakeups.start()
        worker_specs = build_worker_specs(
            app_instance,
            run_ai_job_once=_run_ai_job_once,
            review_one_item=_review_one_item,
            share_submission_worker_loop=lambda inst: _share_submission_worker_loop(inst),
        )
        worker_tasks = start_background_workers(worker_specs)

    with parser_scheduler():
        try:
            yield
        finally:
            await stop_background_workers(worker_tasks)
            try:
                if audit_writer is not None:
                    await audit_writer.close()
            finally:
                app_instance.state.llm_db_runtime = None
                if reset_llm_runtime is not None:
                    reset_llm_runtime()
                try:
                    if isinstance(store, DbJobStore):
                        await wakeups.close()
                finally:
                    try:
                        await close_http_pool(http_pool)
                    finally:
                        if isinstance(store, DbJobStore):
                            await store.close()
    structlog.get_logger("ai_engine.server").info("ai-engine.shutdown")


def _api_documentation_enabled() -> bool:
    return settings.api.openapi_enabled


_api_docs_enabled = _api_documentation_enabled()
app = FastAPI(
    title="Deep Research AI Engine",
    version="0.1.0",
    lifespan=_lifespan,
    openapi_url="/openapi.json" if _api_docs_enabled else None,
    docs_url="/docs" if _api_docs_enabled else None,
    redoc_url=None,
)
register_app(app)


@app.middleware("http")
async def _bind_llm_database_runtime(
    request: Request,
    call_next: Callable[[Request], Awaitable[Response]],
) -> Response:
    with bind_llm_runtime(getattr(request.app.state, "llm_db_runtime", None)):
        return await call_next(request)


@app.exception_handler(TokenBudgetExceeded)
async def _token_budget_exceeded_handler(
    request: Request, exc: TokenBudgetExceeded
) -> JSONResponse:
    return JSONResponse(
        status_code=429,
        content={
            "code": "AI_QUOTA_EXCEEDED",
            "message": str(exc),
            "details": exc.details(),
            "requestId": getattr(request.state, "request_id", None),
        },
    )


@app.exception_handler(TokenBudgetUnavailable)
async def _token_budget_unavailable_handler(
    request: Request, exc: TokenBudgetUnavailable
) -> JSONResponse:
    logger.error("ai-engine.llm.token_budget_unavailable", exc_info=exc)
    return JSONResponse(
        status_code=503,
        content={
            "code": "AI_ENGINE_UNAVAILABLE",
            "message": "额度核验暂不可用，已暂停新的模型调用，请稍后重试。",
            "requestId": getattr(request.state, "request_id", None),
        },
    )


@app.middleware("http")
async def request_context_middleware(request: Request, call_next):  # type: ignore[no-untyped-def]
    request_id = request.headers.get("x-request-id") or str(uuid.uuid4())
    request.state.request_id = request_id
    try:
        log = structlog.get_logger("ai_engine.http")
    except Exception:  # pragma: no cover - third-party logging configuration
        log = None
    started = asyncio.get_event_loop().time()
    try:
        auth_failure = _internal_service_auth_failure(request)
        response = auth_failure or await call_next(request)
    except AdapterError as exc:
        elapsed_ms = int((asyncio.get_event_loop().time() - started) * 1000)
        _safe_structlog(
            log,
            "error",
            "ai-engine.error",
            request_id=request_id,
            route=request.url.path,
            method=request.method,
            latency_ms=elapsed_ms,
            error_code=exc.code,
            error_message=exc.message,
        )
        return _error_response(exc, request_id)
    except Exception as exc:  # pragma: no cover — defensive
        elapsed_ms = int((asyncio.get_event_loop().time() - started) * 1000)
        _safe_structlog(
            log,
            "exception",
            "ai-engine.unhandled",
            request_id=request_id,
            route=request.url.path,
            latency_ms=elapsed_ms,
        )
        import sys
        import traceback as _tb

        print(f"[UNHANDLED {request_id}] {type(exc).__name__}: {exc}", file=sys.stderr)
        _tb.print_exception(type(exc), exc, exc.__traceback__, file=sys.stderr)
        return JSONResponse(
            status_code=500,
            content={
                "code": "INTERNAL",
                "message": "internal server error",
                "requestId": request_id,
            },
        )
    elapsed_ms = int((asyncio.get_event_loop().time() - started) * 1000)
    _safe_structlog(
        log,
        "info",
        "ai-engine.request",
        request_id=request_id,
        route=request.url.path,
        method=request.method,
        status=response.status_code,
        latency_ms=elapsed_ms,
    )
    response.headers["x-request-id"] = request_id
    return response


app.include_router(health_router)
app.include_router(reading_router)
app.include_router(assistant_router)
app.include_router(jobs_router)
app.include_router(shares_router)
app.include_router(model_routing_router)
app.include_router(governance_router)
app.include_router(radar_router)
app.include_router(topic_router)
app.include_router(research_chat_router)
app.include_router(personal_knowledge_router)

try:
    logger.info("ai-engine.llm.routes", extra={"routes": config_snapshot()})
except RoutingUnavailable:
    logger.error("ai-engine.llm.routes_unavailable")


__all__ = ["app", "build_adapter", "build_store", "FakeAdapter"]
