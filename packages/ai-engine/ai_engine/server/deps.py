"""Shared FastAPI dependencies, auth checks, singleton accessors, and utility helpers."""

from __future__ import annotations

import asyncio
import hmac
import inspect
import logging
import os
import sys
from contextlib import suppress
from datetime import datetime, timezone
from typing import Any, cast

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse

from ai_engine.adapters.base import ResearchEngineAdapter, build_adapter
from ai_engine.contracts.errors import AdapterError, ERROR_CODES, HTTP_STATUS
from ai_engine.contracts.states import AiJobStatus
from ai_engine.job_runner.store import JobRowView, JobStore, build_store
from ai_engine.settings import settings

logger = logging.getLogger("ai_engine.server")

_APP_REF: FastAPI | None = None
_BACKGROUND_TASKS: set[asyncio.Task[None]] = set()
_RUN_GATE: tuple[asyncio.AbstractEventLoop, asyncio.Semaphore, int] | None = None

_VALID_LIST_STATUSES: tuple[AiJobStatus, ...] = (
    "queued",
    "running",
    "partial",
    "succeeded",
    "failed",
    "cancelled",
)


def register_app(app_instance: FastAPI) -> None:
    """Bind the FastAPI app instance so shared singletons can read state/overrides."""
    global _APP_REF
    _APP_REF = app_instance


def _require_app() -> FastAPI:
    if _APP_REF is None:
        raise RuntimeError("FastAPI app has not been registered in ai_engine.server.deps")
    return _APP_REF


def server_attr(name: str, fallback: Any) -> Any:
    """Resolve optional test monkeypatches placed on ``ai_engine.server.app``."""
    server_mod = sys.modules.get("ai_engine.server.app")
    if server_mod is not None and hasattr(server_mod, name):
        return getattr(server_mod, name)
    return fallback


def _json_int(value: object, default: int = 0) -> int:
    if isinstance(value, bool):
        return int(value)
    if isinstance(value, int):
        return value
    if isinstance(value, str):
        try:
            return int(value)
        except ValueError:
            return default
    return default


def _json_str(value: object) -> str | None:
    return value if isinstance(value, str) else None


def _clip_db_text(value: str | None, limit: int) -> str | None:
    """Fit source metadata into the shared Prisma varchar contract."""
    if value is None:
        return None
    if len(value) <= limit:
        return value
    suffix = "…"
    return f"{value[: max(0, limit - len(suffix))].rstrip()}{suffix}"


def _merge_auto_radar_refs(
    auto_refs: tuple[dict[str, str | bool], ...],
    resolved_refs: tuple[dict[str, str | bool], ...],
) -> tuple[dict[str, str | bool], ...]:
    """Append explicitly requested automatic radar context."""
    user_keys = {
        (str(ref.get("type")), str(ref.get("value")))
        for ref in resolved_refs
    }
    auto = tuple(
        ref for ref in auto_refs
        if (str(ref.get("type")), str(ref.get("value"))) not in user_keys
    )
    return resolved_refs + auto


def _is_idempotency_replay(existing: JobRowView | None, requested_job_id: str) -> bool:
    """Distinguish a real replay from the Web BFF's pre-created queue row."""
    if existing is None:
        return False
    snapshot = existing.snapshot
    return snapshot.job_id != requested_job_id or snapshot.status != "queued"


def _research_deliverable_status(
    output_text: str | None,
    draft_research_id: str | None,
) -> str:
    """Return the user-facing deliverable kind for a history row."""
    normalized = " ".join((output_text or "").split())
    if "报告模型没有返回可发布的研究正文" in normalized and "研究结论：待补写" in normalized:
        return "evidence_only"
    if output_text and output_text.strip() or draft_research_id:
        return "report"
    return "none"


def _parse_status_filter(raw: str | None) -> tuple[AiJobStatus, ...] | None:
    """Comma-separated subset of AiJobStatus. None / '' -> no filter."""
    if not raw:
        return None
    out: list[AiJobStatus] = []
    for piece in (p.strip() for p in raw.split(",")):
        if not piece:
            continue
        if piece not in _VALID_LIST_STATUSES:
            raise HTTPException(
                status_code=422,
                detail={"code": "VALIDATION_FAILED", "message": f"unknown status {piece!r}"},
            )
        if piece not in out:
            out.append(piece)
    return tuple(out) if out else None


def _iso(value: datetime | None) -> str | None:
    """ISO-8601 UTC string for the row timestamp; empty string -> None."""
    if value is None:
        return None
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc).isoformat()


async def _store_get_row(store: JobStore, job_id: str) -> Any | None:
    """Read a job row across sync (InMemory) and async (DB) stores."""
    maybe = store.get_row(job_id)
    if inspect.isawaitable(maybe):
        return await maybe
    return maybe


def _internal_service_auth_failure(request: Request) -> JSONResponse | None:
    if request.url.path in {"/health", "/healthz"}:
        return None

    expected = os.environ.get("INTERNAL_SERVICE_TOKEN", "").strip()
    if not expected:
        return JSONResponse(
            status_code=503,
            content={
                "code": "INTERNAL_TOKEN_NOT_CONFIGURED",
                "message": "AI Engine internal service authentication is not configured",
                "requestId": getattr(request.state, "request_id", None),
            },
        )

    provided = request.headers.get("x-internal-token", "")
    if not hmac.compare_digest(provided.encode("utf-8"), expected.encode("utf-8")):
        return JSONResponse(
            status_code=403,
            content={
                "code": "INTERNAL_TOKEN_MISMATCH",
                "message": "AI Engine request is not authorized",
                "requestId": getattr(request.state, "request_id", None),
            },
        )
    return None


def _safe_structlog(log: Any, method_name: str, event: str, **kwargs: Any) -> None:
    """Emit a structured log without allowing logging failures into HTTP."""
    if log is None:
        return
    try:
        getattr(log, method_name)(event, **kwargs)
    except Exception:  # pragma: no cover - logging is best-effort by design
        with suppress(Exception):
            logger.exception("structured logging failed for %s", event)


def _error_response(exc: AdapterError, request_id: str) -> JSONResponse:
    payload: dict[str, Any] = {
        "code": exc.code,
        "message": exc.message,
        "requestId": request_id,
    }
    if exc.details is not None:
        payload["details"] = exc.details
    return JSONResponse(status_code=exc.http_status, content=payload)


def _http_error(code: str, message: str) -> HTTPException:
    """Convert a contract error code into a FastAPI HTTPException."""
    if code not in ERROR_CODES:
        code = "INTERNAL"
    http_status = HTTP_STATUS.get(code, 500)
    return HTTPException(
        status_code=http_status,
        detail={"code": code, "message": message},
    )


def _http_error_with_details(
    code: str, message: str, details: dict[str, object]
) -> HTTPException:
    """Like ``_http_error`` but attaches a `details` object for the BFF."""
    if code not in ERROR_CODES:
        code = "INTERNAL"
    http_status = HTTP_STATUS.get(code, 500)
    return HTTPException(
        status_code=http_status,
        detail={"code": code, "message": message, "details": details},
    )


def _store_singleton() -> JobStore:
    """Return process-level JobStore singleton (honoring FastAPI dependency_overrides)."""
    app_instance = _require_app()
    override = app_instance.dependency_overrides.get(_store_singleton)
    if override is not None:
        return cast(JobStore, override())
    state_store = getattr(app_instance.state, "job_store", None)
    if state_store is not None:
        return cast(JobStore, state_store)
    store = build_store()
    app_instance.state.job_store = store
    return store


def _adapter_singleton() -> ResearchEngineAdapter:
    """Return the process-wide adapter (``app.state.adapter``)."""
    app_instance = _require_app()
    adapter = getattr(app_instance.state, "adapter", None)
    if adapter is None:
        adapter = build_adapter()
        app_instance.state.adapter = adapter
    return cast(ResearchEngineAdapter, adapter)


def _ai_job_max_concurrency() -> int:
    """Max simultaneous research runs in this process (AI_JOB_MAX_CONCURRENCY, default 2)."""
    return settings.research.ai_job_max_concurrency


def _run_gate() -> asyncio.Semaphore:
    """Process-wide semaphore bounding concurrent runs (re-created per event loop)."""
    global _RUN_GATE
    loop = asyncio.get_running_loop()
    limit = _ai_job_max_concurrency()
    if _RUN_GATE is None or _RUN_GATE[0] is not loop or _RUN_GATE[2] != limit:
        _RUN_GATE = (loop, asyncio.Semaphore(limit), limit)
    return _RUN_GATE[1]


def track_background_task(task: asyncio.Task[None]) -> asyncio.Task[None]:
    """Keep a strong reference to a spawned background task until completion."""
    _BACKGROUND_TASKS.add(task)
    task.add_done_callback(_BACKGROUND_TASKS.discard)
    return task
