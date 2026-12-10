"""Keep concrete research transports out of the lightweight package import path."""

from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path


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
