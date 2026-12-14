from __future__ import annotations

import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from types import SimpleNamespace
from uuid import UUID

import httpx
import pytest

from ai_engine.llm.client import _openai_generation_options, generate_text
from ai_engine.llm.config import fallback_spec, resolve_primary_and_fallback, resolve_route, resolve_spec
from ai_engine.llm.routing_store import RoutingConflict, RoutingUnavailable, read_routing, write_routing
from ai_engine.server.app import app

ACTOR = UUID("00000000-0000-4000-8000-000000000001")
AUTH = {"x-internal-token": "test-only-ai-engine-token"}


@pytest.fixture(autouse=True)
def routing_env(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    monkeypatch.setenv("LLM_ROUTING_CONFIG_PATH", str(tmp_path / "config" / "routes.json"))
    for key in list(__import__("os").environ):
        if any(part in key.upper() for part in ("API_KEY", "BASE_URL", "PROTOCOL")):
            monkeypatch.delenv(key, raising=False)
    monkeypatch.setenv("UTILITY_LLM", "minimax:old-utility")
    monkeypatch.setenv("RESEARCH_LLM", "minimax:old-research")
    monkeypatch.setenv("TRANSLATION_LLM", "minimax:old-translation")
    monkeypatch.setenv("FALLBACK_LLM", "deepseek:paid-fallback")
    monkeypatch.setenv("MINIMAX_API_KEY", "secret-minimax-key")
    monkeypatch.setenv("OPENROUTER_API_KEY", "secret-openrouter-key")
    monkeypatch.setenv("GEMINI_API_KEY", "secret-gemini-key")


async def call(method: str = "GET", body: object = None, *, auth: bool = True) -> httpx.Response:
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
        return await client.request(method, "/internal/llm-routing", json=body, headers=AUTH if auth else {})


async def save(routes: dict[str, str | None], revision: int = 0) -> httpx.Response:
    return await call("PUT", {"revision": revision, "routes": routes, "actorId": str(ACTOR)})


async def test_internal_auth_on_reads_and_writes() -> None:
    assert (await call(auth=False)).status_code == 403
    assert (await call("PUT", {}, auth=False)).status_code == 403
    assert read_routing().revision == 0


async def test_read_exposes_status_without_credentials_or_urls() -> None:
    response = await call()
    assert response.status_code == 200
    data = response.json()
    assert data["effective"]["utility"] == "minimax:old-utility"
    assert data["editable"]
    assert "secret-" not in response.text
    assert "api.minimaxi.com" not in response.text


async def test_save_switches_new_calls_and_disabled_fallback_survives_reset() -> None:
    response = await save({"utility": "gemini:gemini-3.1-flash-lite", "fallback": None})
    assert response.status_code == 200, response.text
    assert resolve_spec("utility") == "gemini:gemini-3.1-flash-lite"
    assert resolve_spec("research") == "minimax:old-research"
    assert fallback_spec() == ""
    assert response.json()["defaults"]["utility"] == "minimax:old-utility"
    assert response.json()["effective"]["utility"] == "gemini:gemini-3.1-flash-lite"
    assert resolve_primary_and_fallback("utility")[1] is None
    # Another interpreter reads the same selection: no process-local env hack.
    result = subprocess.run([sys.executable, "-c", "from ai_engine.llm.config import fallback_spec; print(repr(fallback_spec()))"],
                            check=True, capture_output=True, text=True)
    assert result.stdout.strip() == "''"
    assert (await save({}, revision=1)).status_code == 200
    assert resolve_spec("utility") == "minimax:old-utility"
    assert fallback_spec() == "deepseek:paid-fallback"


async def test_free_model_cannot_inherit_paid_fallback_even_after_previously_disabled() -> None:
    assert (await save({"fallback": None})).status_code == 200
    response = await save({"utility": "openrouter:openrouter/free"}, revision=1)
    assert response.status_code == 400
    assert read_routing().revision == 1
    assert (await save({"utility": "openrouter:openrouter/free", "fallback": None}, revision=1)).status_code == 200


async def test_explicit_free_fallback_and_translation_slot() -> None:
    result = await save({"translation": "openrouter:google/gemma-4-31b-it:free", "fallback": "openrouter:openrouter/free"})
    assert result.status_code == 200, result.text
    assert resolve_spec("translation") == "openrouter:google/gemma-4-31b-it:free"
    assert resolve_route("translation", spec="minimax:explicit-image").model == "explicit-image"


@pytest.mark.parametrize("routes", [
    {"utility": None}, {"utility": "http://127.0.0.1/"}, {"utility": "unknown:model"},
    {"utility": "groq:unconfigured"}, {"utility": "gemini:a model"},
])
async def test_bad_or_unconfigured_routes_do_not_replace_existing(routes: dict[str, str | None]) -> None:
    response = await save(routes)
    assert response.status_code == 400
    assert read_routing().revision == 0
    assert resolve_spec("utility") == "minimax:old-utility"


async def test_unknown_fields_and_endpoint_injection_rejected() -> None:
    response = await call("PUT", {"revision": 0, "routes": {}, "actorId": str(ACTOR), "apiKey": "must-not-store"})
    assert response.status_code == 422
    response = await save({"baseUrl": "http://127.0.0.1/"})
    assert response.status_code == 422


async def test_stale_write_does_not_overwrite_saved_selection() -> None:
    assert (await save({"utility": "gemini:first"})).status_code == 200
    assert (await save({"utility": "gemini:stale"})).status_code == 409
    assert resolve_spec("utility") == "gemini:first"


def test_concurrent_writers_cannot_lose_update() -> None:
    def write(_: int) -> bool:
        try:
            write_routing({"fallback": None}, 0, ACTOR)
            return True
        except RoutingConflict:
            return False
    with ThreadPoolExecutor(max_workers=4) as pool:
        assert sum(pool.map(write, range(8))) == 1
    assert read_routing().revision == 1


async def test_corrupt_file_fails_closed_and_storage_is_optional(monkeypatch: pytest.MonkeyPatch) -> None:
    from ai_engine.llm.routing_store import config_path
    path = config_path()
    assert path is not None
    path.parent.mkdir(parents=True)
    path.write_text("invalid-json")
    with pytest.raises(RoutingUnavailable):
        resolve_spec("utility")
    assert (await call()).status_code == 503
    monkeypatch.delenv("LLM_ROUTING_CONFIG_PATH")
    response = await call()
    assert not response.json()["editable"]
    assert (await save({})).status_code == 503


@pytest.mark.parametrize(("vendor", "base_url"), [
    ("gemini", "https://generativelanguage.googleapis.com/v1beta/openai"),
    ("groq", "https://api.groq.com/openai/v1"),
    ("openrouter", "https://openrouter.ai/api/v1"),
])
async def test_new_provider_uses_own_credentials_and_openai_transport(
    monkeypatch: pytest.MonkeyPatch, vendor: str, base_url: str,
) -> None:
    captured: dict[str, object] = {}
    class Completions:
        async def create(self, **kwargs: object) -> object:
            captured.update(kwargs)
            return SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(content="ok"), finish_reason="stop")],
                                   usage=SimpleNamespace(prompt_tokens=10, completion_tokens=2), model="test")
    class Client:
        def __init__(self, **kwargs: object) -> None:
            captured["client"] = kwargs
            self.chat = SimpleNamespace(completions=Completions())
    monkeypatch.setenv(f"{vendor.upper()}_API_KEY", f"{vendor}-test-key")
    monkeypatch.setattr("openai.AsyncOpenAI", Client)
    result = await generate_text(llm_spec=f"{vendor}:test", user_prompt="hello", single_attempt=True)
    assert result.provider == vendor
    assert captured["client"] == {"api_key": f"{vendor}-test-key", "base_url": base_url}
    assert result.input_tokens == 10


def test_gemini_reasoning_is_bounded_for_utility_and_research() -> None:
    assert _openai_generation_options("gemini", "gemini-3.1-flash-lite", 100)["reasoning_effort"] == "minimal"
    assert _openai_generation_options("gemini", "gemini-3.8-flash", 100, tier="heavy")["reasoning_effort"] == "low"
    assert _openai_generation_options("gemini", "gemini-2.5-flash-lite", 100, disable_thinking=True)["reasoning_effort"] == "none"


async def test_directory_only_reads_models_and_never_changes_minimax(monkeypatch: pytest.MonkeyPatch) -> None:
    from ai_engine.server import model_routing as module
    requests: list[httpx.Request] = []
    def handle(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        return httpx.Response(200, json={"data": [
            {"id": "MiniMax-M3.1-Flash", "display_name": "MiniMax M3.1 Flash", "private_key": "must-not-leak"},
            {"id": "bad id"}, {"id": "MiniMax-M3.1-Flash"},
        ]})
    original = httpx.AsyncClient
    monkeypatch.setattr(module, "AsyncClient", lambda **kw: original(transport=httpx.MockTransport(handle), **kw))
    async with original(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
        result = await client.get("/internal/llm-routing/directory?provider=minimax&slot=utility", headers=AUTH)
    assert result.status_code == 200, result.text
    assert result.json()["models"] == [{"id": "MiniMax-M3.1-Flash", "label": "MiniMax-M3.1-Flash"}]
    assert [(request.method, request.url.path) for request in requests] == [("GET", "/v1/models")]
    assert requests[0].headers["authorization"] == "Bearer secret-minimax-key"
    assert "secret-" not in result.text and "must-not-leak" not in result.text
    assert resolve_spec("utility") == "minimax:old-utility" and read_routing().revision == 0


async def test_directory_uses_heavy_pair_and_never_forwards_secrets_on_redirect(monkeypatch: pytest.MonkeyPatch) -> None:
    from ai_engine.server import model_routing as module
    monkeypatch.setenv("GEMINI_API_KEY_HEAVY", "secret-heavy-gemini")
    monkeypatch.setenv("GEMINI_BASE_URL_HEAVY", "https://heavy.test/v1")
    requests: list[httpx.Request] = []
    def handle(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        return httpx.Response(302, headers={"location": "https://untrusted.test/"}, text="secret-heavy-gemini")
    original = httpx.AsyncClient
    monkeypatch.setattr(module, "AsyncClient", lambda **kw: original(transport=httpx.MockTransport(handle), **kw))
    async with original(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
        result = await client.get("/internal/llm-routing/directory?provider=gemini&slot=research", headers=AUTH)
    assert result.status_code == 502
    assert len(requests) == 1 and requests[0].url.host == "heavy.test"
    assert requests[0].headers["authorization"] == "Bearer secret-heavy-gemini"
    assert "secret-" not in result.text


async def test_directory_requires_auth_and_configured_provider_and_rejects_arbitrary_targets() -> None:
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
        assert (await client.get("/internal/llm-routing/directory?provider=minimax&slot=utility")).status_code == 403
        assert (await client.get("/internal/llm-routing/directory?provider=groq&slot=utility", headers=AUTH)).status_code == 400
        assert (await client.get("/internal/llm-routing/directory?provider=http://localhost&slot=utility", headers=AUTH)).status_code == 422


@pytest.mark.parametrize("status", [401, 429, 500])
async def test_directory_errors_do_not_expose_provider_body(monkeypatch: pytest.MonkeyPatch, status: int) -> None:
    from ai_engine.server import model_routing as module
    original = httpx.AsyncClient
    monkeypatch.setattr(module, "AsyncClient", lambda **kw: original(
        transport=httpx.MockTransport(lambda request: httpx.Response(status, text="secret-api-key")), **kw))
    async with original(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
        response = await client.get("/internal/llm-routing/directory?provider=minimax&slot=utility", headers=AUTH)
    assert response.status_code in {400, 429, 502}
    assert "secret-api-key" not in response.text
