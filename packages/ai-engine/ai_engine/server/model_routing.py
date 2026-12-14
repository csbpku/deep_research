"""Internal control plane for model routing. No secrets or arbitrary URLs."""
from __future__ import annotations

import asyncio
import logging
import json
import re
from typing import Any, Literal
from urllib.parse import urlsplit

import httpx
from httpx import AsyncClient
from uuid import UUID

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, ConfigDict, Field

from ai_engine.llm.config import LlmPurpose, LlmTier, environment_fallback_spec, environment_spec, resolve_route
from ai_engine.llm.routing_store import (
    RoutingConflict, RoutingSlot, RoutingUnavailable, config_path, read_routing, write_routing,
)

router = APIRouter(prefix="/internal/llm-routing", tags=["model-routing"])
logger = logging.getLogger(__name__)
PURPOSES: tuple[LlmPurpose, ...] = ("utility", "research", "translation")
# Suggestions, not claims of account access or guaranteed free capacity.
PRESETS = {
    "minimax": ["MiniMax-M4", "MiniMax-M3.1-Flash"],
    "deepseek": ["deepseek-v4-flash"],
    "gemini": ["gemini-3.1-flash-lite", "gemini-3.5-flash-lite", "gemini-3.8-flash"],
    "groq": ["llama-3.3-70b-versatile", "openai/gpt-oss-120b"],
    "openrouter": ["openrouter/free", "google/gemma-4-31b-it:free", "nvidia/nemotron-3-ultra-550b-a55b:free"],
    "openai": [],
    "anthropic": [],
}


class RoutingUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    revision: int = Field(ge=0)
    routes: dict[RoutingSlot, str | None]
    # Supplied by the authenticated Web BFF; never accepted from its browser body.
    actorId: UUID = Field(strict=False)


def _is_free_route(spec: str) -> bool:
    lower = spec.strip().lower()
    return lower.startswith("openrouter:") and (lower.endswith(":free") or lower == "openrouter:openrouter/free")


def _validate_routes(routes: dict[RoutingSlot, str | None]) -> dict[RoutingSlot, str | None]:
    normalized: dict[RoutingSlot, str | None] = {}
    for slot, spec in routes.items():
        if spec is None:
            if slot == "fallback":
                normalized[slot] = None
                continue
            raise ValueError("只有备用模型可以设为关闭；其他用途请选择模型或环境默认值")
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.:/@+\-]{0,199}", spec):
            raise ValueError("模型名称格式无效，请使用 provider:model 格式")
        purpose: LlmPurpose = "research" if slot == "research" else "utility"
        # Fallback must be available for both heavy and light calls.
        tiers: tuple[LlmTier, ...] = ("light", "heavy") if slot == "fallback" else (
            "heavy" if slot == "research" else "light",
        )
        canonical_spec = spec
        for tier in tiers:
            route = resolve_route(purpose, spec=spec, tier=tier)
            if not route.api_key:
                raise ValueError(f"{route.vendor} 尚未配置对应用途的服务端 API Key")
            canonical_spec = f"{route.vendor}:{route.model}"
        normalized[slot] = canonical_spec
    # Free OpenRouter selections must not silently spend on a paid fallback.
    effective = [normalized.get(purpose, environment_spec(purpose)) for purpose in PURPOSES]
    fallback = normalized.get("fallback", environment_fallback_spec())
    if any(spec and _is_free_route(spec) for spec in effective):
        if fallback and not _is_free_route(fallback):
            raise ValueError("使用 OpenRouter 免费模型时，请关闭备用模型或选择另一个免费模型")
    return normalized


def routing_view() -> dict[str, Any]:
    state = read_routing()
    providers = []
    for vendor, models in PRESETS.items():
        sample = models[0] if models else "configured-model"
        light = resolve_route("utility", spec=f"{vendor}:{sample}")
        heavy = resolve_route("research", spec=f"{vendor}:{sample}", tier="heavy")
        providers.append({
            "id": vendor, "lightConfigured": bool(light.api_key), "heavyConfigured": bool(heavy.api_key),
            "models": [f"{vendor}:{model}" for model in models],
            "credentialEnv": f"{vendor.upper()}_API_KEY",
        })
    return {
        **state.model_dump(), "editable": config_path() is not None,
        "effective": {
            **{purpose: state.routes.get(purpose, environment_spec(purpose)) for purpose in PURPOSES},
            "fallback": state.routes.get("fallback", environment_fallback_spec()) or None,
        },
        "defaults": {
            **{purpose: environment_spec(purpose) for purpose in PURPOSES},
            "fallback": environment_fallback_spec() or None,
        },
        "providers": providers,
    }


@router.get("")
async def get_routing() -> dict[str, Any]:
    try:
        return await asyncio.to_thread(routing_view)
    except (ValueError, OSError) as exc:
        raise HTTPException(status_code=503, detail="无法读取模型配置，请检查服务端配置") from exc


@router.put("")
async def put_routing(body: RoutingUpdate) -> dict[str, Any]:
    try:
        normalized = _validate_routes(body.routes)
        state = await asyncio.to_thread(write_routing, normalized, body.revision, body.actorId)
        logger.info("admin.llm_routing.updated", extra={"actor_id": str(body.actorId), "revision": state.revision})
        return await asyncio.to_thread(routing_view)
    except RoutingConflict as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except (RoutingUnavailable, OSError) as exc:
        raise HTTPException(status_code=503, detail="无法保存模型配置，请检查服务端配置存储") from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


DirectoryProvider = Literal["minimax", "deepseek", "gemini", "groq", "openrouter", "openai", "anthropic"]


@router.get("/directory")
async def model_directory(provider: DirectoryProvider, slot: RoutingSlot = "utility") -> dict[str, Any]:
    """Read metadata with the selected server-side credential. Never infer."""
    route = resolve_route("research" if slot == "research" else "utility",
                          spec=f"{provider}:directory", tier="heavy" if slot == "research" else "light")
    if not route.api_key:
        raise HTTPException(status_code=400, detail="此服务商尚未配置对应用途的服务端凭据")
    base = route.base_url or ("https://api.anthropic.com/v1" if route.protocol == "anthropic"
                              else "https://api.openai.com/v1")
    parsed = urlsplit(base)
    if parsed.scheme not in {"http", "https"} or not parsed.netloc or parsed.username or parsed.password:
        raise HTTPException(status_code=503, detail="模型服务地址配置无效，请检查服务端配置")
    headers = ({"x-api-key": route.api_key, "anthropic-version": "2023-06-01"}
               if route.protocol == "anthropic" else {"authorization": f"Bearer {route.api_key}"})
    models_url = (
        f"{base.rstrip('/')}/v1/models"
        if route.protocol == "anthropic" and parsed.path.rstrip("/") == ""
        else f"{base.rstrip('/')}/models"
    )
    try:
        async with asyncio.timeout(7), AsyncClient(timeout=5, follow_redirects=False) as client:
            async with client.stream("GET", models_url, headers=headers) as response:
                if response.status_code in {401, 403}:
                    raise HTTPException(status_code=400, detail="服务商未接受当前凭据，请检查账号权限")
                if response.status_code == 429:
                    raise HTTPException(status_code=429, detail="模型目录暂时限流，请稍后再试")
                if response.status_code != 200:
                    raise HTTPException(status_code=502, detail="服务商暂未提供可读取的模型目录，可使用建议项或手动填写")
                chunks = bytearray()
                async for chunk in response.aiter_bytes():
                    chunks.extend(chunk)
                    if len(chunks) > 6 * 1024 * 1024:
                        raise HTTPException(status_code=502, detail="模型目录过大，可使用建议项或手动填写")
        payload = json.loads(chunks)
        rows = payload.get("data", payload.get("models")) if isinstance(payload, dict) else None
        if not isinstance(rows, list):
            raise ValueError("invalid directory")
        models: dict[str, dict[str, str]] = {}
        for row in rows[:5000]:
            if not isinstance(row, dict):
                continue
            model_id = row.get("id") or row.get("name")
            if not isinstance(model_id, str):
                continue
            if provider == "gemini":
                model_id = model_id.removeprefix("models/")
            if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.:/@+\-]{0,159}", model_id):
                continue
            name = row.get("display_name") or row.get("displayName") or row.get("name") or model_id
            label = name.strip()[:120] if isinstance(name, str) else model_id
            final_label = (label or model_id)[:120]
            existing = models.get(model_id)
            if existing is None or (existing["label"] == model_id and final_label != model_id):
                models[model_id] = {"id": model_id, "label": final_label}
        return {"provider": provider, "slot": slot, "models": sorted(models.values(), key=lambda item: item["id"])}
    except HTTPException:
        raise
    except (httpx.HTTPError, TimeoutError, ValueError) as exc:
        raise HTTPException(status_code=502, detail="未能读取模型目录，可重试、使用建议项或手动填写") from exc
