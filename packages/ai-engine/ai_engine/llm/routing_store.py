"""Small, atomic routing overrides shared by processes on one deployment.

Only model identifiers are stored here. Credentials and endpoints stay in the
server environment. A dedicated Docker volume preserves overrides on upgrade.
"""
from __future__ import annotations

import fcntl
import json
import os
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field

RoutingSlot = Literal["research", "utility", "translation", "fallback"]


class RoutingUnavailable(ValueError):
    pass


class RoutingConflict(ValueError):
    pass


class RoutingState(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    revision: int = Field(default=0, ge=0)
    routes: dict[RoutingSlot, str | None] = Field(default_factory=dict)
    updatedAt: str | None = None
    updatedBy: str | None = None


def config_path() -> Path | None:
    value = os.environ.get("LLM_ROUTING_CONFIG_PATH", "").strip()
    return Path(value) if value else None


def read_routing() -> RoutingState:
    path = config_path()
    if path is None:
        return RoutingState()
    try:
        with path.open("rb") as handle:
            data = handle.read(16385)
        if len(data) > 16384:
            raise RoutingUnavailable("模型配置过大，请检查服务端配置文件")
        state = RoutingState.model_validate_json(data)
        # Null is reserved for explicitly disabling fallback. Corrupt config
        # fails closed rather than silently reverting to a paid default.
        if any(value is None and slot != "fallback" for slot, value in state.routes.items()):
            raise RoutingUnavailable("模型配置无效，请检查服务端配置文件")
        return state
    except FileNotFoundError:
        return RoutingState()
    except RoutingUnavailable:
        raise
    except (OSError, ValueError) as exc:
        raise RoutingUnavailable("无法读取模型配置，请检查服务端配置文件") from exc


def write_routing(routes: dict[RoutingSlot, str | None], revision: int, actor: UUID) -> RoutingState:
    path = config_path()
    if path is None:
        raise RoutingUnavailable("服务端未启用模型配置存储")
    path.parent.mkdir(parents=True, exist_ok=True)
    # A stable lock file is required: locking the replaced JSON inode would
    # allow a second process to overwrite a newer revision.
    with path.with_suffix(".lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        current = read_routing()
        if current.revision != revision:
            raise RoutingConflict("模型配置已被其他管理员修改，请刷新后重试")
        state = RoutingState(
            revision=revision + 1, routes=routes,
            updatedAt=datetime.now(timezone.utc).isoformat(), updatedBy=str(actor),
        )
        name: str | None = None
        try:
            with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as handle:
                name = handle.name
                json.dump(state.model_dump(), handle, ensure_ascii=False)
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(name, path)
            name = None
            directory = os.open(path.parent, os.O_RDONLY)
            try:
                os.fsync(directory)
            finally:
                os.close(directory)
        finally:
            if name is not None:
                Path(name).unlink(missing_ok=True)
        return state
