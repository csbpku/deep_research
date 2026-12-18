"""Share URL submission endpoint (``POST /api/shares``)."""

from __future__ import annotations

import uuid
from typing import Any, cast
from urllib.parse import urlsplit

from fastapi import APIRouter, Request, status
from pydantic import BaseModel, Field

from ai_engine.server.deps import _http_error, _store_singleton, server_attr

router = APIRouter()


class ShareUrlRequest(BaseModel):
    """Mirrors ``packages/shared/src/schemas.ts ShareUrlInput``."""

    url: str = Field(min_length=1, max_length=2048)
    user_note: str | None = Field(default=None, max_length=500, alias="userNote")
    requester_id: str = Field(
        default="00000000-0000-0000-0000-000000000001",
        alias="requesterId",
    )

    model_config = {"populate_by_name": True}


class ShareSubmitResponse(BaseModel):
    summary_id: str
    status: str
    canonical_url: str
    request_id: str | None = None


@router.post(
    "/api/shares",
    response_model=ShareSubmitResponse,
    status_code=status.HTTP_202_ACCEPTED,
)
async def submit_share(
    body: ShareUrlRequest,
    request: Request,
) -> ShareSubmitResponse:
    """Compatibility ingress that queues the frozen share_submissions model."""
    from ai_engine.ingestion.pipeline import canonicalize_url
    from ai_engine.job_runner.db_store import DbJobStore as _Db

    parts = urlsplit(body.url)
    canonical = canonicalize_url(body.url)
    if parts.scheme not in {"http", "https"} or not parts.hostname or not canonical:
        raise _http_error("VALIDATION_FAILED", "url must be an HTTP(S) URL")
    request_id = getattr(request.state, "request_id", None)
    store = server_attr("_store_singleton", _store_singleton)()
    if not isinstance(store, _Db):
        return ShareSubmitResponse(
            summary_id="00000000-0000-0000-0000-000000000099",
            status="pending",
            canonical_url=canonical,
            request_id=request_id,
        )

    submission_id = str(uuid.uuid4())
    async with store.pool.connection() as conn:
        async with conn.transaction():
            existing = await (
                await conn.execute(
                    'SELECT "id", "status" FROM "share_submissions" '
                    'WHERE "submitterId" = %s AND "canonicalUrl" = %s '
                    "AND \"status\" = 'pending' LIMIT 1",
                    (body.requester_id, canonical),
                )
            ).fetchone()
            if existing is not None:
                existing_row = cast(dict[str, Any], existing)
                return ShareSubmitResponse(
                    summary_id=str(existing_row["id"]),
                    status=str(existing_row["status"]),
                    canonical_url=canonical,
                    request_id=request_id,
                )
            await conn.execute(
                'INSERT INTO "share_submissions" '
                '("id", "submitterId", "url", "canonicalUrl", "userNote", '
                '"status", "createdAt", "updatedAt") '
                "VALUES (%s, %s, %s, %s, %s, 'pending', now(), now())",
                (
                    submission_id,
                    body.requester_id,
                    body.url,
                    canonical,
                    body.user_note,
                ),
            )
    return ShareSubmitResponse(
        summary_id=submission_id,
        status="pending",
        canonical_url=canonical,
        request_id=request_id,
    )
