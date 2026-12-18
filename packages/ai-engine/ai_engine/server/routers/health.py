"""Health check and preflight endpoints."""

from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Depends, Request, Response, status
from pydantic import BaseModel

from ai_engine.job_runner.store import JobStore
from ai_engine.server.deps import _adapter_singleton, _store_singleton, server_attr
from ai_engine.settings import settings

router = APIRouter()


class HealthResponse(BaseModel):
    status: str
    adapter: str
    jobs_in_memory: int
    request_id: str


@router.get("/health/preflight")
async def preflight(force: bool = False) -> dict[str, object]:
    from ai_engine.server.preflight import research_preflight

    return dict(await research_preflight(server_attr("_adapter_singleton", _adapter_singleton)(), force=force))


@router.get("/health")
async def health_alias(
    request: Request,
    store: Annotated[JobStore, Depends(_store_singleton)],
) -> dict[str, str]:
    return await _health_payload(request, store)


@router.get("/healthz")
async def healthz(
    request: Request,
    response: Response,
    store: Annotated[JobStore, Depends(_store_singleton)],
) -> dict[str, str]:
    payload = await _health_payload(request, store)
    if payload["status"] != "ok":
        response.status_code = status.HTTP_503_SERVICE_UNAVAILABLE
    return payload


async def _health_payload(request: Request, store: JobStore) -> dict[str, str]:
    del store
    adapter = server_attr("_adapter_singleton", _adapter_singleton)()
    health = await adapter.health()
    token_configured = bool(settings.api.internal_service_token)
    status_text = "ok" if health.ok and token_configured else "degraded"
    return {
        "status": status_text,
        "adapter": health.adapter_name,
        "jobs_in_memory": health.details.get("jobs_in_memory", "0"),
        "internal_token_configured": "true" if token_configured else "false",
        "request_id": getattr(request.state, "request_id", ""),
    }
