"""Keep concrete research transports out of the lightweight package import path."""

from __future__ import annotations

import logging
import os
import subprocess
import sys
from pathlib import Path

import pytest

from ai_engine.adapters.base import build_adapter
from ai_engine.contracts.errors import AdapterError


def test_adapters_package_does_not_eagerly_import_concrete_engines() -> None:
    package_root = Path(__file__).resolve().parents[1]
    result = subprocess.run(
        [
            sys.executable,
            "-c",
            (
                "import sys; import ai_engine.adapters; "
                "print(any(name in sys.modules for name in "
                "('ai_engine.adapters.direct', 'ai_engine.adapters.fake')))"
            ),
        ],
        cwd=package_root,
        env={**os.environ, "PYTHONPATH": str(package_root)},
        capture_output=True,
        check=True,
        text=True,
    )

    assert result.stdout.strip() == "False"


def test_factory_default_is_direct_without_explicit_environment() -> None:
    package_root = Path(__file__).resolve().parents[1]
    result = subprocess.run(
        [
            sys.executable,
            "-c",
            (
                "from ai_engine.adapters.base import build_adapter; "
                "print(build_adapter().name)"
            ),
        ],
        cwd=package_root,
        env={
            **os.environ,
            "PYTHONPATH": str(package_root),
            "AI_ENGINE_ADAPTER": "",
        },
        capture_output=True,
        check=True,
        text=True,
    )
    assert result.stdout.strip() == "direct"


def test_retired_gpt_researcher_alias_routes_to_direct_with_warning(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    monkeypatch.setenv("AI_ENGINE_ADAPTER", "gpt_researcher")
    with caplog.at_level(logging.WARNING, logger="ai_engine.adapters"):
        adapter = build_adapter()

    assert adapter.name == "direct"
    record = next(
        item for item in caplog.records
        if item.message.startswith("ai-engine.adapter.retired_alias")
    )
    assert record.legacy_adapter == "gpt_researcher"  # type: ignore[attr-defined]
    assert record.replacement_adapter == "direct"  # type: ignore[attr-defined]
    assert "migrate the environment value to direct" in record.message


def test_unknown_adapter_still_fails_closed(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("AI_ENGINE_ADAPTER", "unknown_engine")
    with pytest.raises(AdapterError) as exc_info:
        build_adapter()
    assert exc_info.value.code == "VALIDATION_FAILED"
    assert "unknown_engine" in exc_info.value.message
