"""Local-only transport fixture: real image validation, deterministic model output.

Never use this entry point for a deployment. It deliberately replaces the
paid vision call so heap pressure measures the actual BFF/engine transport.
"""
from __future__ import annotations

import asyncio
import os
from typing import Any


def main() -> None:
    if os.environ.get("READER_TRANSPORT_FIXTURE") != "1" or os.environ.get("LLM_RUNTIME_ENV") != "test":
        raise RuntimeError("transport fixture requires explicit test-only environment")
    if not os.environ.get("INTERNAL_SERVICE_TOKEN", "").startswith("perf-p12-"):
        raise RuntimeError("transport fixture requires a dedicated local credential")

    from ai_engine.server import app as module
    from ai_engine.llm.client import TextGenerationResult
    import uvicorn

    async def vision(**kwargs: Any) -> TextGenerationResult:
        await asyncio.sleep(.5)
        text = '{"hasReadableText":false,"confidence":0.96,"regions":[],"note":"local transport fixture"}'
        if kwargs.get("operation") == "reading.answer_image":
            text = '{"answer":"Local transport fixture.","evidence":[]}'
        if kwargs.get("on_delta") is not None:
            await kwargs["on_delta"](text)
        return TextGenerationResult(text, 1, 1, "transport-fixture", "transport-fixture", "openai", finish_reason="stop")

    setattr(module, "generate_vision", vision)
    uvicorn.run(module.app, host="0.0.0.0", port=int(os.environ.get("PORT", "4000")))


if __name__ == "__main__":
    main()
