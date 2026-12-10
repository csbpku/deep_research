"""Recording-only PG metering for legacy LangChain's OpenAI SDK boundary.

Preserves provider messages/response and writer settings. Shared client calls
are already metered and bypass this bridge. Streaming/embeddings are refused:
no unmetered legacy endpoint is allowed in a benchmark process.
"""
from __future__ import annotations

import contextvars
import inspect
import time
from collections.abc import Callable
from typing import Any

from ai_engine.llm.token_budget import reserve_llm_tokens, settle_llm_tokens
from ai_engine.llm.usage_audit import LlmUsageAttempt, record_llm_usage
from ai_engine.text_chunking import count_text_tokens

shared_client_call: contextvars.ContextVar[bool] = contextvars.ContextVar('benchmark_shared_call', default=False)


def install_meter(request_id: str, record: Callable[[dict[str, Any]], None]) -> Callable[[], None]:
    from openai.resources.chat.completions import AsyncCompletions
    from openai.resources.embeddings import AsyncEmbeddings
    original = AsyncCompletions.create
    original_embeddings = AsyncEmbeddings.create

    async def deny_embeddings(*args: Any, **kwargs: Any) -> Any:
        raise RuntimeError('Benchmark legacy embeddings are not metered; refused')

    async def create(self: Any, *args: Any, **kwargs: Any) -> Any:
        if shared_client_call.get():
            return await original(self, *args, **kwargs)
        if kwargs.get('stream'):
            raise RuntimeError('Legacy recording expected nonstreaming SDK; refused unmetered stream')
        # The legacy compatibility layer uses this exact OpenAI wire route.
        # Disable SDK hidden retries: each recorded request is one attempt.
        self._client.max_retries = 0
        messages = kwargs.get('messages', [])
        estimated = count_text_tokens(str(messages)) + int(kwargs.get('max_tokens') or 32000)
        hold = await reserve_llm_tokens(operation='benchmark.legacy.sdk', requested_tokens=estimated)
        started = time.perf_counter()
        actual = estimated  # Unknown/failed consumption is conservatively charged.
        try:
            response = await original(self, *args, **kwargs)
            parsed = response
            if not hasattr(parsed, 'usage') and hasattr(parsed, 'parse'):
                parsed = parsed.parse()
                if inspect.isawaitable(parsed):
                    parsed = await parsed
            usage = parsed.usage
            if usage is None:
                raise RuntimeError('Legacy provider omitted token usage; recording stopped')
            inp, out = int(usage.prompt_tokens), int(usage.completion_tokens)
            actual = inp + out
            await record_llm_usage(LlmUsageAttempt(
                operation='research.legacy.sdk', provider='minimax', requested_model=kwargs['model'],
                actual_model=parsed.model, request_id=request_id,
                input_tokens=inp, output_tokens=out, latency_ms=int((time.perf_counter()-started)*1000),
            ))
            record({'kind': 'legacy_sdk', 'elapsed_ms': (time.perf_counter()-started)*1000,
                    'messages': messages, 'result': {'text': parsed.choices[0].message.content or '',
                    'input_tokens': inp, 'output_tokens': out, 'requested_model': kwargs['model'],
                    'actual_model': parsed.model}})
            return response
        finally:
            if hold is not None:
                await settle_llm_tokens(hold, actual)

    setattr(AsyncCompletions, 'create', create)
    setattr(AsyncEmbeddings, 'create', deny_embeddings)

    def restore() -> None:
        setattr(AsyncCompletions, 'create', original)
        setattr(AsyncEmbeddings, 'create', original_embeddings)
    return restore
