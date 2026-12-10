"""Research engine adapter layer.

Exposes a single Protocol — `ResearchEngineAdapter` — that workers call
regardless of whether the implementation is ``fake`` or the native ``direct``
engine. Business code never depends on a vendor SDK data shape.

Subpackages:
- ai_engine.adapters.base           — Protocol + Pydantic DTOs
- ai_engine.adapters.fake           — deterministic in-memory implementation
- ai_engine.adapters.direct — native asynchronous research engine

The factory `build_adapter()` reads `AI_ENGINE_ADAPTER` (default: direct) so
tests and CI can opt into `fake` with zero API keys.
"""

from __future__ import annotations

from typing import TYPE_CHECKING

from ai_engine.adapters.base import (
    AdapterCancelOutcome,
    AdapterHealth,
    AdapterSource,
    AdapterStatus,
    CostMetrics,
    ResearchEngineAdapter,
    ResearchRequest,
    build_adapter,
)

# Keep concrete engines lazy. Importing ``ai_engine.adapters`` is part of the
# FastAPI startup path, while radar-only workers do not need research imports.
if TYPE_CHECKING:
    from ai_engine.adapters.direct import DirectResearchAdapter


def __getattr__(name: str) -> object:
    if name == "DirectResearchAdapter":
        from ai_engine.adapters.direct import DirectResearchAdapter

        return DirectResearchAdapter
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")

__all__ = [
    "AdapterCancelOutcome",
    "AdapterHealth",
    "AdapterSource",
    "AdapterStatus",
    "CostMetrics",
    "DirectResearchAdapter",
    "ResearchEngineAdapter",
    "ResearchRequest",
    "build_adapter",
]
