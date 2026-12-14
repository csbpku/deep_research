"""Provider-neutral text generation for Anthropic and OpenAI-compatible APIs."""

from __future__ import annotations

import asyncio
import os
import random
import re
import time
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager
from dataclasses import dataclass
from typing import Any, Literal, cast

from openai.types.chat import ChatCompletionMessageParam
import structlog

from ai_engine.llm.config import (
    LlmPurpose,
    LlmRoute,
    fallback_spec as configured_fallback_spec,
    minimax_reasoning_effort,
    parse_spec,
    resolve_route,
)
from ai_engine.llm.priority import PrioritySlots, interactive_call, is_interactive
from ai_engine.llm.work_budget import WorkBudgetExceeded, reserve_attempt
from ai_engine.llm.runtime_policy import LiveModelCallsDisabled, ensure_live_calls_allowed
from ai_engine.llm.usage_audit import LlmUsageAttempt, record_llm_usage
from ai_engine.llm.provider_quota import (
    ProviderQuotaExhausted, active_quota_error, remember_quota_error, require_quota_available,
)
from ai_engine.text_chunking import count_text_tokens
from ai_engine.llm.token_budget import (
    TokenBudgetError,
    TokenBudgetExceeded,
    current_budget_task,
    estimate_call_tokens,
    release_llm_tokens,
    reserve_llm_tokens,
    settle_llm_tokens,
)

LlmTier = Literal["light", "heavy"]
_SECRET_RE = re.compile(r"(?:sk|key|token)[-_][A-Za-z0-9._-]{8,}", re.IGNORECASE)
_client_cache: dict[tuple[asyncio.AbstractEventLoop, type[Any], str, str, str], Any] = {}
_loop_semaphores: dict[
    tuple[asyncio.AbstractEventLoop, int],
    PrioritySlots,
] = {}
_circuit_failures: dict[str, tuple[int, float]] = {}
_circuit_lock = asyncio.Lock()
_logger = structlog.get_logger("ai_engine.llm")


def _retry_backoff_seconds(retry_index: int) -> float:
    """Exponential backoff before the next provider attempt.

    Retrying a saturated provider immediately converts a transient 529/timeout
    into a second concurrent failure, so every retryable attempt waits first.
    The delay is bounded and jittered to keep parallel workers from
    re-colliding on the same retry tick.
    """
    base = max(0.0, float(os.environ.get("LLM_RETRY_BACKOFF_SECONDS", "1.5")))
    if base <= 0:
        return 0.0
    ceiling = max(base, float(os.environ.get("LLM_RETRY_BACKOFF_MAX_SECONDS", "12")))
    delay = min(ceiling, base * (2 ** max(0, retry_index)))
    return float(delay * (0.5 + random.random() / 2))


async def _await_retry_backoff(retry_index: int) -> None:
    delay = _retry_backoff_seconds(retry_index)
    if delay > 0:
        await asyncio.sleep(delay)


@dataclass(slots=True, frozen=True)
class TextGenerationResult:
    text: str
    input_tokens: int
    output_tokens: int
    requested_model: str
    actual_model: str | None
    provider: str
    finish_reason: str | None = None
    truncated: bool = False
    response_id: str | None = None


class ReasoningStreamFilter:
    """Incrementally remove provider reasoning markup from a text stream.

    Reasoning tags can be split across provider chunks.  Keep a small pending
    suffix so a partial ``<think>`` marker is never shown to the reader, and
    drop an unterminated reasoning block when the provider closes the stream.
    """

    _OPEN = re.compile(r"<(think|analysis|reasoning)(?:\s[^>]*)?>", re.IGNORECASE)
    _CLOSE = re.compile(r"</(think|analysis|reasoning)\s*>", re.IGNORECASE)
    # The longest marker we need to keep intact is ``</think>``. A small
    # suffix gives the UI an early first delta while still handling split tags.
    _PENDING_LIMIT = 24

    def __init__(self) -> None:
        self._pending = ""
        self._reasoning_tag: str | None = None

    def feed(self, value: str) -> str:
        self._pending += value
        output: list[str] = []
        while self._pending:
            if self._reasoning_tag is not None:
                closing = self._CLOSE.search(self._pending)
                if closing is None:
                    # Do not retain an unbounded private reasoning response.
                    self._pending = self._pending[-self._PENDING_LIMIT:]
                    break
                self._pending = self._pending[closing.end():]
                self._reasoning_tag = None
                continue

            opening = self._OPEN.search(self._pending)
            if opening is not None:
                output.append(self._pending[:opening.start()])
                self._pending = self._pending[opening.end():]
                self._reasoning_tag = opening.group(1).lower()
                continue

            safe_length = len(self._pending) - self._PENDING_LIMIT
            if safe_length <= 0:
                break
            output.append(self._pending[:safe_length])
            self._pending = self._pending[safe_length:]
            break
        return "".join(output)

    def finish(self) -> str:
        if self._reasoning_tag is not None:
            self._pending = ""
            return ""
        value = self._pending
        self._pending = ""
        return value


def _llm_spec(tier: LlmTier, explicit: str | None) -> str:
    purpose: LlmPurpose = "research" if tier == "heavy" else "utility"
    # Keep the vendor-qualified spec for the provider-neutral client.  The
    # wire protocol is a separate concern: MiniMax/DeepSeek both speak the
    # OpenAI protocol, but must retain their vendor identity for credentials,
    # endpoint selection, audit, and fallback routing.
    return resolve_route(purpose, spec=explicit, tier=tier).spec


def _parse_spec(spec: str) -> tuple[str, str]:
    return parse_spec(spec)


def _credentials(provider: str, tier: LlmTier, model: str = "") -> tuple[str, str | None]:
    purpose: LlmPurpose = "research" if tier == "heavy" else "utility"
    route = resolve_route(purpose, spec=f"{provider}:{model}", tier=tier)
    key = route.api_key
    if not key or key.startswith("local-"):
        key = f"sk-placeholder-for-{route.vendor}-compatible-proxy"
    return key, route.base_url


def llm_is_configured(llm_spec: str | None = None, *, tier: LlmTier = "light") -> bool:
    """Return whether the selected provider has a key or explicit endpoint."""
    provider, _ = _parse_spec(_llm_spec(tier, llm_spec))
    prefix = provider.upper()
    if tier == "heavy":
        return bool(
            os.environ.get(f"{prefix}_API_KEY_HEAVY")
            or os.environ.get(f"{prefix}_BASE_URL_HEAVY")
            or os.environ.get(f"{prefix}_API_KEY")
            or os.environ.get(f"{prefix}_BASE_URL")
        )
    return bool(
        os.environ.get(f"{prefix}_API_KEY")
        or os.environ.get(f"{prefix}_BASE_URL")
        or os.environ.get(f"{prefix}_API_KEY_HEAVY")
        or os.environ.get(f"{prefix}_BASE_URL_HEAVY")
    )


def _llm_semaphore() -> PrioritySlots:
    loop = asyncio.get_running_loop()
    concurrency = max(1, int(os.environ.get("RADAR_LLM_CONCURRENCY", "8")))
    key = (loop, concurrency)
    semaphore = _loop_semaphores.get(key)
    if semaphore is None:
        semaphore = PrioritySlots(concurrency)
        _loop_semaphores[key] = semaphore
    return semaphore


@asynccontextmanager
async def _provider_slot(route: LlmRoute) -> AsyncIterator[None]:
    async with _llm_semaphore().slot(interactive_call.get()):
        await require_quota_available(route)
        try:
            yield
        except Exception as error:
            if is_quota_exhausted_error(error) and not isinstance(error, TokenBudgetError):
                # Publish before releasing the slot or awaiting usage/budget
                # persistence, otherwise queued requests can slip through.
                await remember_quota_error(route, error)
            raise


def _cached_client(
    client_type: type[Any],
    *,
    provider: str,
    api_key: str,
    base_url: str | None,
) -> Any:
    loop = asyncio.get_running_loop()
    key = (loop, client_type, provider, api_key, base_url or "")
    client = _client_cache.get(key)
    if client is None:
        # Retries belong to this layer so we can audit and order them before
        # fallback.  The SDK's hidden retries otherwise blur attempt_count.
        client = client_type(api_key=api_key, base_url=base_url)
        if hasattr(client, "max_retries"):
            client.max_retries = 0
        _client_cache[key] = client
    return client


def sanitize_llm_error(exc: BaseException) -> str:
    """Return a short provider error without leaking credentials."""
    text = _SECRET_RE.sub("[redacted]", str(exc))
    return f"{type(exc).__name__}: {text[:300]}"


def is_quota_error(exc: BaseException) -> bool:
    """Whether a provider rejected the call because its allowance is exhausted."""
    if isinstance(exc, ProviderQuotaExhausted):
        return True
    if getattr(exc, "status_code", None) in {402, 429}:
        return True
    detail = str(exc).lower()
    return any(
        marker in detail
        for marker in (
            "insufficient_quota",
            "quota exceeded",
            "usage limit",
            "rate limit",
            "rate_limit",
            "credit balance",
        )
    )


# Billing-exhaustion wording only. Generic "quota exceeded" text is avoided on
# purpose: several providers use it for transient per-minute limits, and those
# must keep the normal retry/fallback path instead of stopping a sync run.
_QUOTA_EXHAUSTED_MARKERS = (
    "insufficient_quota",
    "exceeded your current quota",
    "credit balance",
    "insufficient balance",
    "billing_hard_limit_reached",
    "billing_not_active",
    "token plan 用量上限",
    "m plan 用量上限",
    "token plan usage limit",
    "m plan usage limit",
)


def _is_quota_exhausted_single(exc: BaseException) -> bool:
    if isinstance(exc, ProviderQuotaExhausted):
        return True
    if getattr(exc, "status_code", None) == 402:
        return True
    # A local token cap cannot recover inside the same sync run either, so it
    # stops the run the same way provider billing exhaustion does.
    if isinstance(exc, TokenBudgetExceeded):
        return True
    body = getattr(exc, "body", None)
    if isinstance(body, dict):
        for detail in (body, body.get("error"), body.get("base_resp")):
            if isinstance(detail, dict) and any(
                str(detail.get(field)) == "2056" for field in ("code", "status_code")
            ):
                return True
    detail = str(exc).lower()
    return any(marker in detail for marker in _QUOTA_EXHAUSTED_MARKERS)


def is_quota_exhausted_error(exc: BaseException) -> bool:
    """Whether the account allowance is exhausted (billing), not a transient rate limit.

    Unlike ``is_quota_error``, a plain HTTP 429 or ``rate limit`` text does not
    match: those recover on their own and must not stop a sync run. The cause
    chain is walked because research and radar callers may wrap provider errors.
    """
    current: BaseException | None = exc
    seen: set[int] = set()
    for _ in range(4):
        if current is None or id(current) in seen:
            return False
        seen.add(id(current))
        if _is_quota_exhausted_single(current):
            return True
        current = current.__cause__ or current.__context__
    return False


def is_provider_policy_error(exc: BaseException) -> bool:
    """Whether the provider rejected this request for a model policy reason.

    MiniMax currently reports input safety rejection as HTTP 422 with a
    ``new_sensitive`` marker. This is not fixed by retrying the same model,
    but a configured fallback model may still be able to answer the request.
    Keep the match narrow so unrelated validation errors remain non-retryable.
    """
    if getattr(exc, "status_code", None) != 422:
        return False
    detail = str(exc).lower()
    return "new_sensitive" in detail or "input sensitive" in detail


def is_retryable_llm_error(exc: BaseException) -> bool:
    """Whether a configured fallback model may recover this provider failure."""
    if isinstance(exc, (WorkBudgetExceeded, LiveModelCallsDisabled)):
        return False
    # The provider SDK can surface a dropped streaming/socket write as a
    # built-in transport exception rather than an HTTP error. It is safe to
    # retry these boundedly; classifying them as INTERNAL makes long research
    # jobs fail after collecting useful evidence instead of trying the
    # configured fallback or returning a retryable service-unavailable state.
    if isinstance(exc, (ConnectionError, TimeoutError)):
        return True
    if is_quota_error(exc):
        return True
    if is_provider_policy_error(exc):
        return True
    # MiniMax uses HTTP 529 for overloaded clusters. Treat it like the other
    # transient provider 5xx responses so the configured fallback can answer
    # short utility jobs instead of making every topic worker drop coverage.
    if getattr(exc, "status_code", None) in {408, 409, 500, 502, 503, 504, 529}:
        return True
    detail = f"{type(exc).__name__}: {exc}".lower()
    return any(
        marker in detail
        for marker in (
            "apiconnectionerror",
            "apitimeouterror",
            "connecterror",
            "connection error",
            "internalservererror",
            "proxy_error",
            "upstream request failed",
            "client error (connect)",
            "service unavailable",
            "gateway timeout",
        )
    )


def _fallback_spec(primary_spec: str) -> str | None:
    candidate = configured_fallback_spec()
    return candidate if candidate and candidate != primary_spec else None


async def _with_token_reservation(
    *,
    operation: str,
    user_prompt: str,
    system_prompt: str | None,
    max_tokens: int,
    budget_user_id: str | None,
    call: Callable[[], Awaitable[TextGenerationResult]],
    consumed_estimate: Callable[[], tuple[int, int]] | None = None,
    estimated_tokens: int | None = None,
) -> TextGenerationResult:
    """Reserve, run, settle.

    ``consumed_estimate`` (streaming only) returns estimated
    ``(input_tokens, output_tokens)`` already spent when the call fails. When
    output deltas were delivered the provider has billed them, so that part is
    settled (or recorded) instead of releasing the whole reservation as zero.
    """
    ensure_live_calls_allowed()
    original_call = call
    estimate = estimated_tokens if estimated_tokens is not None else estimate_call_tokens(
        user_prompt=user_prompt, system_prompt=system_prompt, max_output_tokens=max_tokens,
    )

    async def metered_call() -> TextGenerationResult:
        with reserve_attempt(estimate) as attempt:
            try:
                lane_token = interactive_call.set(is_interactive(operation))
                try:
                    result = await original_call()
                finally:
                    interactive_call.reset(lane_token)
            except BaseException:
                if consumed_estimate is not None:
                    inp, out = consumed_estimate()
                    if out > 0:
                        attempt.record(inp, out)
                raise
            attempt.record(result.input_tokens, result.output_tokens)
            return result

    budget_task = current_budget_task()
    if budget_task is not None:
        await budget_task.ensure_reserved()
        try:
            result = await metered_call()
        except BaseException:
            if consumed_estimate is not None:
                spent_in, spent_out = consumed_estimate()
                if spent_out > 0:
                    budget_task.record(spent_in, spent_out)
            raise
        budget_task.record(result.input_tokens, result.output_tokens)
        return result

    reservation = await reserve_llm_tokens(
        operation=operation,
        requested_tokens=estimate,
        user_id=budget_user_id,
    )
    try:
        result = await metered_call()
    except BaseException:
        if reservation is not None:
            spent_in, spent_out = consumed_estimate() if consumed_estimate else (0, 0)
            try:
                if spent_out > 0:
                    await asyncio.shield(
                        settle_llm_tokens(
                            reservation,
                            min(spent_in + spent_out, reservation.reserved_tokens),
                        )
                    )
                else:
                    await asyncio.shield(release_llm_tokens(reservation))
            except Exception:
                # Expiry recovery releases a reservation if cleanup is interrupted.
                pass
        raise
    if reservation is not None:
        actual_tokens = result.input_tokens + result.output_tokens
        await settle_llm_tokens(
            reservation,
            actual_tokens if actual_tokens > 0 else reservation.reserved_tokens,
        )
    return result


async def generate_text(
    *,
    user_prompt: str,
    system_prompt: str | None = None,
    llm_spec: str | None = None,
    tier: LlmTier = "light",
    max_tokens: int = 1024,
    timeout: float = 60.0,
    disable_thinking: bool = False,
    operation: str = "llm.generate_text",
    request_id: str | None = None,
    budget_user_id: str | None = None,
    single_attempt: bool = False,
    retry_attempts: int | None = None,
    max_input_tokens: int | None = None,
) -> TextGenerationResult:
    """Generate text with explicit retry -> fallback ordering.

    ``LLM_RETRY_ATTEMPTS`` is the number of retries for each model (default 1).
    Non-retryable configuration/authentication errors go straight to the
    caller; deterministic degradation remains a business-level decision.
    Budgeted maintenance can request one provider attempt without transport
    retries or fallback, so every paid attempt is reserved by its caller.
    A stage with its own deadline can override same-route retries while
    preserving the configured fallback route.
    """
    estimated_input = count_text_tokens(user_prompt) + count_text_tokens(system_prompt or "")
    _logger.info(
        "llm.request_prepared", operation=operation, request_id=request_id,
        prompt_chars=len(user_prompt) + len(system_prompt or ""),
        input_tokens_estimate=estimated_input, max_output_tokens=max_tokens,
    )
    if max_input_tokens is not None and estimated_input > max_input_tokens:
        raise ValueError(f"LLM input budget exceeded: {estimated_input} > {max_input_tokens}")
    primary_spec = _llm_spec(tier, llm_spec)
    fallback_spec = None if single_attempt else _fallback_spec(primary_spec)
    retry_count = 0 if single_attempt else max(
        0,
        retry_attempts if retry_attempts is not None
        else int(os.environ.get("LLM_RETRY_ATTEMPTS", "1")),
    )
    routes = [primary_spec]
    if fallback_spec:
        routes.append(fallback_spec)
    last_error: BaseException | None = None
    total_attempts = 0

    for route_index, route_spec in enumerate(routes):
        used_fallback = route_index > 0
        purpose: LlmPurpose = "research" if tier == "heavy" else "utility"
        route = resolve_route(
            purpose,
            spec=route_spec,
            tier=tier,
        )
        quota_error = await active_quota_error(route)
        if quota_error is not None:
            last_error = quota_error
            continue
        if await _circuit_is_open(route.endpoint_key):
            last_error = RuntimeError(f"LLM endpoint circuit open: {route.endpoint_key}")
            continue
        for retry_index in range(retry_count + 1):
            total_attempts += 1
            started_at = time.monotonic()
            try:
                result = await _with_token_reservation(
                    estimated_tokens=max(1, estimated_input + max(0, max_tokens)),
                    operation=operation,
                    user_prompt=user_prompt,
                    system_prompt=system_prompt,
                    max_tokens=max_tokens,
                    budget_user_id=budget_user_id,
                    call=lambda: _generate_text_once(
                        llm_spec=route_spec,
                        user_prompt=user_prompt,
                        system_prompt=system_prompt,
                        tier=tier,
                        max_tokens=max_tokens,
                        timeout=timeout,
                        disable_thinking=disable_thinking,
                    ),
                )
            except ProviderQuotaExhausted as error:
                # Rechecked after waiting for the provider semaphore. No API
                # request was sent, so do not record a fictitious paid attempt.
                last_error = error
                break
            except Exception as error:
                last_error = error
                retryable = not isinstance(error, TokenBudgetError) and is_retryable_llm_error(error)
                hard_quota = is_quota_exhausted_error(error) and not isinstance(error, TokenBudgetError)
                if hard_quota:
                    await remember_quota_error(route, error)
                circuit_state = await _circuit_failure(
                    route.endpoint_key,
                    retryable=retryable,
                )
                await _record_failure(
                    operation=operation,
                    user_id=budget_user_id,
                    request_id=request_id,
                    llm_spec=route_spec,
                    fallback_spec=fallback_spec,
                    used_fallback=used_fallback,
                    error=error,
                    started_at=started_at,
                    primary_model=primary_spec,
                    fallback_reason=(
                        _fallback_reason(error) if used_fallback else None
                    ),
                    attempt_count=total_attempts,
                    endpoint=route.base_url,
                    circuit_state=circuit_state,
                )
                if hard_quota:
                    break
                if not retryable:
                    raise
                if retry_index < retry_count:
                    await _await_retry_backoff(retry_index)
                continue
            await _circuit_success(route.endpoint_key)
            await _record_success(
                operation=operation,
                user_id=budget_user_id,
                request_id=request_id,
                result=result,
                fallback_spec=fallback_spec,
                used_fallback=used_fallback,
                started_at=started_at,
                primary_model=primary_spec,
                fallback_reason=(
                    _fallback_reason(last_error) if used_fallback and last_error else None
                ),
                attempt_count=total_attempts,
                endpoint=route.base_url,
                circuit_state="closed",
            )
            return result

    if last_error is not None:
        raise last_error
    raise RuntimeError("no usable LLM route configured")


async def generate_vision(
    *,
    user_prompt: str,
    system_prompt: str | None,
    image_media_type: str,
    image_base64: str,
    llm_spec: str | None = None,
    max_tokens: int = 4096,
    timeout: float = 90.0,
    operation: str = "llm.generate_vision",
    request_id: str | None = None,
    budget_user_id: str | None = None,
    on_delta: Callable[[str], Awaitable[None]] | None = None,
) -> TextGenerationResult:
    """Generate text grounded in a browser-supplied image, with normal routing and audit."""
    if image_media_type not in {"image/png", "image/jpeg", "image/webp"}:
        raise ValueError("unsupported image media type")
    vision_estimate = count_text_tokens(user_prompt) + count_text_tokens(system_prompt or "")
    emitted_parts: list[str] = []

    async def emit(value: str) -> None:
        if value and on_delta is not None:
            emitted_parts.append(value)
            await on_delta(value)

    def consumed_estimate() -> tuple[int, int]:
        return (vision_estimate + 1536,
                count_text_tokens("".join(emitted_parts))) if emitted_parts else (0, 0)

    primary_spec = _llm_spec("light", llm_spec)
    fallback_spec = _fallback_spec(primary_spec)
    routes = [primary_spec] + ([fallback_spec] if fallback_spec else [])
    retry_count = max(0, int(os.environ.get("LLM_RETRY_ATTEMPTS", "1")))
    total_attempts = 0
    last_error: BaseException | None = None

    for route_index, route_spec in enumerate(routes):
        used_fallback = route_index > 0
        route = resolve_route("utility", spec=route_spec, tier="light")
        quota_error = await active_quota_error(route)
        if quota_error is not None:
            last_error = quota_error
            continue
        if await _circuit_is_open(route.endpoint_key):
            last_error = RuntimeError(f"LLM endpoint circuit open: {route.endpoint_key}")
            continue
        for retry_index in range(retry_count + 1):
            total_attempts += 1
            started_at = time.monotonic()
            try:
                result = await _with_token_reservation(
                    estimated_tokens=max(1, vision_estimate + max(0, max_tokens + 1536)),
                    operation=operation,
                    # Image payload tokens are provider-specific. Reserve a
                    # conservative fixed allowance without counting base64 as text.
                    user_prompt=user_prompt,
                    system_prompt=system_prompt,
                    max_tokens=max_tokens + 1536,
                    budget_user_id=budget_user_id,
                    consumed_estimate=consumed_estimate,
                    call=lambda: _stream_text_once(
                        llm_spec=route_spec, user_prompt=user_prompt, system_prompt=system_prompt,
                        tier="light", max_tokens=max_tokens, timeout=timeout, disable_thinking=True,
                        emit=emit, image_media_type=image_media_type, image_base64=image_base64,
                    ) if on_delta is not None else _generate_vision_once(
                        llm_spec=route_spec,
                        user_prompt=user_prompt,
                        system_prompt=system_prompt,
                        image_media_type=image_media_type,
                        image_base64=image_base64,
                        max_tokens=max_tokens,
                        timeout=timeout,
                    ),
                )
            except ProviderQuotaExhausted as error:
                if emitted_parts:
                    raise
                last_error = error
                break
            except Exception as error:
                last_error = error
                retryable = not isinstance(error, TokenBudgetError) and is_retryable_llm_error(error)
                hard_quota = is_quota_exhausted_error(error) and not isinstance(error, TokenBudgetError)
                if hard_quota:
                    await remember_quota_error(route, error)
                circuit_state = await _circuit_failure(route.endpoint_key, retryable=retryable)
                await _record_failure(
                    operation=operation,
                    user_id=budget_user_id,
                    request_id=request_id,
                    llm_spec=route_spec,
                    fallback_spec=fallback_spec,
                    used_fallback=used_fallback,
                    error=error,
                    started_at=started_at,
                    primary_model=primary_spec,
                    fallback_reason=_fallback_reason(error) if used_fallback else None,
                    attempt_count=total_attempts,
                    endpoint=route.base_url,
                    circuit_state=circuit_state,
                )
                if hard_quota:
                    if emitted_parts:
                        raise
                    break
                if emitted_parts or not retryable:
                    raise
                if retry_index < retry_count:
                    await _await_retry_backoff(retry_index)
                continue
            await _circuit_success(route.endpoint_key)
            await _record_success(
                operation=operation,
                user_id=budget_user_id,
                request_id=request_id,
                result=result,
                fallback_spec=fallback_spec,
                used_fallback=used_fallback,
                started_at=started_at,
                primary_model=primary_spec,
                fallback_reason=_fallback_reason(last_error) if used_fallback and last_error else None,
                attempt_count=total_attempts,
                endpoint=route.base_url,
                circuit_state="closed",
            )
            return result

    if last_error is not None:
        raise last_error
    raise RuntimeError("no usable vision LLM route configured")


async def _generate_vision_once(
    *,
    llm_spec: str,
    user_prompt: str,
    system_prompt: str | None,
    image_media_type: str,
    image_base64: str,
    max_tokens: int,
    timeout: float,
) -> TextGenerationResult:
    route = resolve_route("utility", spec=llm_spec, tier="light")
    provider = route.vendor
    model = route.model
    api_key = route.api_key
    if not api_key or api_key.startswith("local-"):
        api_key = f"sk-placeholder-for-{provider}-compatible-proxy"

    if route.protocol == "anthropic":
        from anthropic import AsyncAnthropic

        client = _cached_client(
            AsyncAnthropic,
            provider=provider,
            api_key=api_key,
            base_url=route.base_url,
        )
        kwargs: dict[str, Any] = {
            "model": model,
            "max_tokens": max_tokens,
            "messages": [{
                "role": "user",
                "content": [
                    {"type": "text", "text": user_prompt},
                    {"type": "image", "source": {
                        "type": "base64",
                        "media_type": image_media_type,
                        "data": image_base64,
                    }},
                ],
            }],
            "timeout": timeout,
        }
        if system_prompt:
            kwargs["system"] = system_prompt
        effort = minimax_reasoning_effort(model)
        if effort:
            kwargs["extra_body"] = {"output_config": {"effort": effort}}
        async with _provider_slot(route):
            response = await client.messages.create(**kwargs)
        text = "".join(
            block.text
            for block in response.content
            if getattr(block, "type", None) == "text" and hasattr(block, "text")
        ).strip()
        usage = getattr(response, "usage", None)
        finish_reason = str(getattr(response, "stop_reason", "") or "") or None
        return TextGenerationResult(
            text=text,
            input_tokens=int(getattr(usage, "input_tokens", 0) or 0),
            output_tokens=int(getattr(usage, "output_tokens", 0) or 0),
            requested_model=model,
            actual_model=str(getattr(response, "model", "") or "") or None,
            provider=provider,
            finish_reason=finish_reason,
            truncated=finish_reason == "max_tokens",
        )

    from openai import AsyncOpenAI

    client = _cached_client(
        AsyncOpenAI,
        provider=provider,
        api_key=api_key,
        base_url=route.base_url,
    )
    messages: list[Any] = []
    if system_prompt:
        messages.append({"role": "system", "content": system_prompt})
    messages.append({
        "role": "user",
        "content": [
            {"type": "text", "text": user_prompt},
            {"type": "image_url", "image_url": {
                "url": f"data:{image_media_type};base64,{image_base64}",
                "detail": "high",
            }},
        ],
    })
    async with _provider_slot(route):
        response = await client.chat.completions.create(
            model=model,
            messages=messages,
            timeout=timeout,
            **_openai_generation_options(provider, model, max_tokens),
        )
    choice = response.choices[0] if response.choices else None
    content = choice.message.content if choice is not None else ""
    text = "".join(
        str(getattr(part, "text", "") or "")
        for part in content
    ).strip() if isinstance(content, list) else str(content or "").strip()
    usage = getattr(response, "usage", None)
    finish_reason = str(getattr(choice, "finish_reason", "") or "") or None
    return TextGenerationResult(
        text=text,
        input_tokens=int(getattr(usage, "prompt_tokens", 0) or 0),
        output_tokens=int(getattr(usage, "completion_tokens", 0) or 0),
        requested_model=model,
        actual_model=str(getattr(response, "model", "") or "") or None,
        provider=provider,
        finish_reason=finish_reason,
        truncated=finish_reason in {"length", "max_tokens"},
    )


async def stream_text(
    *,
    user_prompt: str,
    system_prompt: str | None = None,
    llm_spec: str | None = None,
    tier: LlmTier = "light",
    max_tokens: int = 1024,
    timeout: float = 60.0,
    disable_thinking: bool = False,
    operation: str = "llm.stream_text",
    request_id: str | None = None,
    on_delta: Callable[[str], Awaitable[None]],
    budget_user_id: str | None = None,
) -> TextGenerationResult:
    """Stream provider output while preserving the normal routing policy.

    A route may be retried or replaced by the configured fallback only before
    the first visible delta.  Once text has reached the caller, replaying the
    prompt would duplicate output, so the original error is surfaced instead.
    """
    if os.environ.get("LLM_STREAMING_DISABLED", "0").lower() in {"1", "true", "yes", "on"}:
        raise NotImplementedError("streaming disabled by provider capability configuration")
    primary_spec = _llm_spec(tier, llm_spec)
    fallback_spec = _fallback_spec(primary_spec)
    retry_count = max(0, int(os.environ.get("LLM_RETRY_ATTEMPTS", "1")))
    routes = [primary_spec] + ([fallback_spec] if fallback_spec else [])
    emitted = False
    emitted_parts: list[str] = []
    last_error: BaseException | None = None
    total_attempts = 0

    async def emit(value: str) -> None:
        nonlocal emitted
        if not value:
            return
        emitted = True
        emitted_parts.append(value)
        await on_delta(value)

    prompt_estimate = count_text_tokens(user_prompt) + count_text_tokens(system_prompt or "")

    def consumed_estimate() -> tuple[int, int]:
        if not emitted_parts:
            return (0, 0)
        return (prompt_estimate, count_text_tokens("".join(emitted_parts)))

    for route_index, route_spec in enumerate(routes):
        used_fallback = route_index > 0
        purpose: LlmPurpose = "research" if tier == "heavy" else "utility"
        route = resolve_route(purpose, spec=route_spec, tier=tier)
        quota_error = await active_quota_error(route)
        if quota_error is not None:
            last_error = quota_error
            continue
        if await _circuit_is_open(route.endpoint_key):
            last_error = RuntimeError(f"LLM endpoint circuit open: {route.endpoint_key}")
            continue
        for retry_index in range(retry_count + 1):
            total_attempts += 1
            started_at = time.monotonic()
            try:
                result = await _with_token_reservation(
                    operation=operation,
                    user_prompt=user_prompt,
                    system_prompt=system_prompt,
                    max_tokens=max_tokens,
                    budget_user_id=budget_user_id,
                    consumed_estimate=consumed_estimate,
                    estimated_tokens=max(1, prompt_estimate + max(0, max_tokens)),
                    call=lambda: _stream_text_once(
                        llm_spec=route_spec,
                        user_prompt=user_prompt,
                        system_prompt=system_prompt,
                        tier=tier,
                        max_tokens=max_tokens,
                        timeout=timeout,
                        disable_thinking=disable_thinking,
                        emit=emit,
                    ),
                )
            except asyncio.CancelledError:
                raise
            except ProviderQuotaExhausted as error:
                if emitted:
                    raise
                last_error = error
                break
            except Exception as error:
                last_error = error
                retryable = not isinstance(error, TokenBudgetError) and is_retryable_llm_error(error)
                hard_quota = is_quota_exhausted_error(error) and not isinstance(error, TokenBudgetError)
                if hard_quota:
                    await remember_quota_error(route, error)
                circuit_state = await _circuit_failure(route.endpoint_key, retryable=retryable)
                await _record_failure(
                    operation=operation,
                    user_id=budget_user_id,
                    request_id=request_id,
                    llm_spec=route_spec,
                    fallback_spec=fallback_spec,
                    used_fallback=used_fallback,
                    error=error,
                    started_at=started_at,
                    primary_model=primary_spec,
                    fallback_reason=_fallback_reason(error) if used_fallback else None,
                    attempt_count=total_attempts,
                    endpoint=route.base_url,
                    circuit_state=circuit_state,
                )
                if hard_quota:
                    if emitted:
                        raise
                    break
                if emitted or not retryable:
                    raise
                if retry_index < retry_count:
                    await _await_retry_backoff(retry_index)
                continue
            await _circuit_success(route.endpoint_key)
            await _record_success(
                operation=operation,
                user_id=budget_user_id,
                request_id=request_id,
                result=result,
                fallback_spec=fallback_spec,
                used_fallback=used_fallback,
                started_at=started_at,
                primary_model=primary_spec,
                fallback_reason=_fallback_reason(last_error) if used_fallback and last_error else None,
                attempt_count=total_attempts,
                endpoint=route.base_url,
                circuit_state="closed",
            )
            return result
    if last_error is not None:
        raise last_error
    raise RuntimeError("no usable LLM route configured")


def _fallback_reason(error: BaseException) -> str:
    if is_provider_policy_error(error):
        return "provider_policy_block"
    if is_quota_error(error):
        return "quota_or_rate_limit"
    if getattr(error, "status_code", None) in {500, 502, 503, 504, 529}:
        return "provider_5xx"
    return "connection_or_timeout"


async def _circuit_is_open(endpoint: str) -> bool:
    if os.environ.get("LLM_CIRCUIT_ENABLED", "true").lower() == "false":
        return False
    threshold = max(1, int(os.environ.get("LLM_CIRCUIT_FAILURE_THRESHOLD", "3")))
    cooldown = max(1, int(os.environ.get("LLM_CIRCUIT_COOLDOWN_SECONDS", "45")))
    async with _circuit_lock:
        failures, opened_at = _circuit_failures.get(endpoint, (0, 0.0))
        if failures < threshold:
            return False
        if time.monotonic() - opened_at < cooldown:
            return True
        # Half-open: allow one probe and count subsequent failures afresh.
        _circuit_failures[endpoint] = (0, 0.0)
        return False


async def _circuit_failure(endpoint: str, *, retryable: bool) -> str:
    if os.environ.get("LLM_CIRCUIT_ENABLED", "true").lower() == "false":
        return "disabled"
    threshold = max(1, int(os.environ.get("LLM_CIRCUIT_FAILURE_THRESHOLD", "3")))
    async with _circuit_lock:
        failures, opened_at = _circuit_failures.get(endpoint, (0, 0.0))
        if retryable:
            failures += 1
        state = "open" if failures >= threshold else "closed"
        _circuit_failures[endpoint] = (
            failures,
            time.monotonic() if state == "open" else opened_at,
        )
        return state


async def _circuit_success(endpoint: str) -> None:
    async with _circuit_lock:
        _circuit_failures.pop(endpoint, None)


def _openai_generation_options(
    provider: str, model: str, max_tokens: int, *,
    tier: LlmTier = "light", disable_thinking: bool = False,
) -> dict[str, Any]:
    if disable_thinking and provider == "openai" and model.casefold() in {"gpt-5.1", "gpt-5.2", "gpt-5.4"}:
        return {"max_completion_tokens": max_tokens, "reasoning_effort": "none"}
    if provider == "gemini":
        lower = model.casefold()
        if lower.startswith("gemini-3"):
            gemini_effort = "minimal" if tier == "light" or disable_thinking else "low"
            return {"max_tokens": max_tokens, "reasoning_effort": gemini_effort}
        if lower.startswith("gemini-2.5-flash"):
            gemini_effort = "none" if disable_thinking else "low"
            return {"max_tokens": max_tokens, "reasoning_effort": gemini_effort}
        if lower.startswith("gemini-2.5-pro"):
            return {"max_tokens": max_tokens, "reasoning_effort": "low"}
        return {"max_tokens": max_tokens}
    effort = minimax_reasoning_effort(model, tier=tier, disable_thinking=disable_thinking)
    if effort:
        return {"max_completion_tokens": max_tokens, "reasoning_effort": effort}
    if provider == "minimax" and model.casefold() == "minimax-m3":
        options: dict[str, Any] = {"max_completion_tokens": max_tokens}
        if disable_thinking:
            options["extra_body"] = {"thinking": {"type": "disabled"}}
        return options
    return {"max_tokens": max_tokens}


async def _generate_text_once(
    *,
    llm_spec: str,
    user_prompt: str,
    system_prompt: str | None,
    tier: LlmTier,
    max_tokens: int,
    timeout: float,
    disable_thinking: bool,
) -> TextGenerationResult:
    purpose: LlmPurpose = "research" if tier == "heavy" else "utility"
    route = resolve_route(purpose, spec=llm_spec, tier=tier)
    provider = route.vendor
    model = route.model
    api_key = route.api_key
    if not api_key or api_key.startswith("local-"):
        api_key = f"sk-placeholder-for-{provider}-compatible-proxy"
    base_url = route.base_url
    wire_provider = route.protocol

    if wire_provider == "anthropic":
        from anthropic import AsyncAnthropic

        anthropic_client = _cached_client(
            AsyncAnthropic,
            provider=provider,
            api_key=api_key,
            base_url=base_url,
        )
        kwargs: dict[str, Any] = {
            "model": model,
            "max_tokens": max_tokens,
            "messages": [{"role": "user", "content": user_prompt}],
            "timeout": timeout,
        }
        if system_prompt:
            kwargs["system"] = system_prompt
        effort = minimax_reasoning_effort(model, tier=tier, disable_thinking=disable_thinking)
        if effort:
            kwargs["extra_body"] = {"output_config": {"effort": effort}}
        elif disable_thinking:
            kwargs["thinking"] = {"type": "disabled"}
        async with _provider_slot(route):
            message = await anthropic_client.messages.create(**kwargs)
        text = "".join(
            block.text
            for block in message.content
            if getattr(block, "type", None) == "text" and hasattr(block, "text")
        ).strip()
        usage = getattr(message, "usage", None)
        return TextGenerationResult(
            text=text,
            input_tokens=int(getattr(usage, "input_tokens", 0) or 0),
            output_tokens=int(getattr(usage, "output_tokens", 0) or 0),
            requested_model=model,
            actual_model=str(getattr(message, "model", "") or "") or None,
            provider=provider,
            finish_reason=str(getattr(message, "stop_reason", "") or "") or None,
            truncated=getattr(message, "stop_reason", None) == "max_tokens",
            response_id=getattr(message, "id", None),
        )

    from openai import AsyncOpenAI

    openai_client = _cached_client(
        AsyncOpenAI,
        provider=provider,
        api_key=api_key,
        base_url=base_url,
    )
    messages: list[ChatCompletionMessageParam] = []
    if system_prompt:
        messages.append({"role": "system", "content": system_prompt})
    messages.append({"role": "user", "content": user_prompt})
    completion_kwargs: dict[str, Any] = {
        "model": model,
        "messages": messages,
        "timeout": timeout,
    }
    completion_kwargs.update(_openai_generation_options(
        provider, model, max_tokens, tier=tier, disable_thinking=disable_thinking,
    ))
    async with _provider_slot(route):
        response = await openai_client.chat.completions.create(**completion_kwargs)
    choice = response.choices[0] if response.choices else None
    content = choice.message.content if choice is not None else ""
    if isinstance(content, list):
        text = "".join(
            str(getattr(part, "text", "") or "")
            for part in content
        ).strip()
    else:
        text = str(content or "").strip()
    usage = getattr(response, "usage", None)
    return TextGenerationResult(
        text=text,
        input_tokens=int(getattr(usage, "prompt_tokens", 0) or 0),
        output_tokens=int(getattr(usage, "completion_tokens", 0) or 0),
        requested_model=model,
        actual_model=str(getattr(response, "model", "") or "") or None,
        provider=provider,
        finish_reason=str(getattr(choice, "finish_reason", "") or "") or None,
        truncated=getattr(choice, "finish_reason", None) in {"length", "max_tokens"},
        response_id=getattr(response, "id", None),
    )


async def _stream_text_once(
    *,
    llm_spec: str,
    user_prompt: str,
    system_prompt: str | None,
    tier: LlmTier,
    max_tokens: int,
    timeout: float,
    disable_thinking: bool,
    emit: Callable[[str], Awaitable[None]],
    image_media_type: str | None = None,
    image_base64: str | None = None,
) -> TextGenerationResult:
    """Run one provider stream and emit only user-facing text deltas."""
    purpose: LlmPurpose = "research" if tier == "heavy" else "utility"
    route = resolve_route(purpose, spec=llm_spec, tier=tier)
    provider = route.vendor
    model = route.model
    api_key = route.api_key
    if not api_key or api_key.startswith("local-"):
        api_key = f"sk-placeholder-for-{provider}-compatible-proxy"
    base_url = route.base_url
    wire_provider = route.protocol
    reasoning_filter = ReasoningStreamFilter()
    output_parts: list[str] = []
    input_tokens = 0
    output_tokens = 0
    finish_reason: str | None = None

    async def accept(value: str) -> None:
        visible = reasoning_filter.feed(value)
        if visible:
            output_parts.append(visible)
            await emit(visible)

    if wire_provider == "anthropic":
        from anthropic import AsyncAnthropic

        client = _cached_client(
            AsyncAnthropic,
            provider=provider,
            api_key=api_key,
            base_url=base_url,
        )
        kwargs: dict[str, Any] = {
            "model": model,
            "max_tokens": max_tokens,
            "messages": [{"role": "user", "content": [
                {"type": "text", "text": user_prompt},
                {"type": "image", "source": {"type": "base64", "media_type": image_media_type, "data": image_base64}},
            ] if image_base64 else user_prompt}],
            "timeout": timeout,
        }
        if system_prompt:
            kwargs["system"] = system_prompt
        effort = minimax_reasoning_effort(model, tier=tier, disable_thinking=disable_thinking)
        if effort:
            kwargs["extra_body"] = {"output_config": {"effort": effort}}
        elif disable_thinking:
            kwargs["thinking"] = {"type": "disabled"}
        async with _provider_slot(route):
            async with client.messages.stream(**kwargs) as stream:
                async for text in stream.text_stream:
                    await accept(str(text))
                try:
                    final = await stream.get_final_message()
                except Exception:  # pragma: no cover - SDK compatibility
                    final = None
        usage = getattr(final, "usage", None)
        input_tokens = int(getattr(usage, "input_tokens", 0) or 0)
        output_tokens = int(getattr(usage, "output_tokens", 0) or 0)
        finish_reason = str(getattr(final, "stop_reason", "") or "") or None
        actual_model = str(getattr(final, "model", "") or "") or None
    else:
        from openai import AsyncOpenAI

        client = _cached_client(
            AsyncOpenAI,
            provider=provider,
            api_key=api_key,
            base_url=base_url,
        )
        messages: list[ChatCompletionMessageParam] = []
        if system_prompt:
            messages.append({"role": "system", "content": system_prompt})
        messages.append(cast(Any, {"role": "user", "content": [
            {"type": "text", "text": user_prompt},
            {"type": "image_url", "image_url": {"url": f"data:{image_media_type};base64,{image_base64}", "detail": "high"}},
        ] if image_base64 else user_prompt}))
        async with _provider_slot(route):
            # Ask every OpenAI-protocol endpoint for a final usage chunk so the
            # budget settles real tokens; callers fall back to the reservation
            # estimate when a provider omits it.
            stream_kwargs: dict[str, Any] = {
                "stream_options": {"include_usage": True}
            }
            response = await client.chat.completions.create(
                model=model,
                messages=messages,
                **_openai_generation_options(
                    provider, model, max_tokens, tier=tier, disable_thinking=disable_thinking,
                ),
                timeout=timeout,
                stream=True,
                **stream_kwargs,
            )
            async for chunk in response:
                choices = getattr(chunk, "choices", None) or []
                if choices:
                    choice = choices[0]
                    delta = getattr(choice, "delta", None)
                    content = getattr(delta, "content", None)
                    if isinstance(content, str) and content:
                        await accept(content)
                    reason = getattr(choice, "finish_reason", None)
                    if reason:
                        finish_reason = str(reason)
                usage = getattr(chunk, "usage", None)
                if usage is not None:
                    input_tokens = int(getattr(usage, "prompt_tokens", 0) or 0)
                    output_tokens = int(getattr(usage, "completion_tokens", 0) or 0)
        actual_model = str(getattr(response, "model", "") or "") or None

    tail = reasoning_filter.finish()
    if tail:
        output_parts.append(tail)
        await emit(tail)
    text = "".join(output_parts).strip()
    return TextGenerationResult(
        text=text,
        input_tokens=input_tokens,
        output_tokens=output_tokens,
        requested_model=model,
        actual_model=actual_model,
        provider=provider,
        finish_reason=finish_reason,
        truncated=finish_reason in {"length", "max_tokens"},
    )


async def _record_success(
    *,
    operation: str,
    request_id: str | None,
    user_id: str | None,
    result: TextGenerationResult,
    fallback_spec: str | None,
    used_fallback: bool,
    started_at: float,
    primary_model: str,
    fallback_reason: str | None,
    attempt_count: int,
    endpoint: str | None,
    circuit_state: str,
) -> None:
    truncated = result.truncated or result.finish_reason in {"length", "max_tokens"}
    _logger.info(
        "llm.response_usage", operation=operation, request_id=request_id,
        provider_response_id=result.response_id, provider=result.provider,
        input_tokens=result.input_tokens, output_tokens=result.output_tokens,
    )
    await record_llm_usage(
        LlmUsageAttempt(
            operation=operation,
            request_id=request_id,
            user_id=user_id,
            provider=result.provider,
            requested_model=result.requested_model,
            actual_model=result.actual_model,
            fallback_model=fallback_spec,
            used_fallback=used_fallback,
            status="degraded" if truncated else "succeeded",
            error_kind="truncated_response" if truncated else None,
            error_message=(
                f"finish_reason={result.finish_reason or 'unknown'}; "
                f"output_tokens={result.output_tokens}"
                if truncated
                else None
            ),
            input_tokens=result.input_tokens,
            output_tokens=result.output_tokens,
            latency_ms=int((time.monotonic() - started_at) * 1000),
            primary_model=primary_model,
            fallback_reason=fallback_reason,
            attempt_count=attempt_count,
            final_model=result.requested_model,
            endpoint=endpoint,
            circuit_state=circuit_state,
            degraded=truncated,
        )
    )


async def _record_failure(
    *,
    operation: str,
    request_id: str | None,
    user_id: str | None,
    llm_spec: str,
    fallback_spec: str | None,
    used_fallback: bool,
    error: BaseException,
    started_at: float,
    primary_model: str,
    fallback_reason: str | None,
    attempt_count: int,
    endpoint: str | None,
    circuit_state: str,
) -> None:
    provider, model = _parse_spec(llm_spec)
    await record_llm_usage(
        LlmUsageAttempt(
            operation=operation,
            request_id=request_id,
            user_id=user_id,
            provider=provider,
            requested_model=model,
            fallback_model=fallback_spec,
            used_fallback=used_fallback,
            status="failed",
            error_kind="quota" if is_quota_error(error) else type(error).__name__,
            error_message=sanitize_llm_error(error),
            latency_ms=int((time.monotonic() - started_at) * 1000),
            primary_model=primary_model,
            fallback_reason=fallback_reason,
            attempt_count=attempt_count,
            final_model=None,
            endpoint=endpoint,
            circuit_state=circuit_state,
        )
    )
