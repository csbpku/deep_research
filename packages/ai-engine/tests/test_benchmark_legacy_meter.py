from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from tools import benchmark_legacy_meter as meter


async def test_legacy_sdk_has_fail_closed_reservation_and_exact_usage(monkeypatch: pytest.MonkeyPatch) -> None:
    from openai.resources.chat.completions import AsyncCompletions
    sdk = AsyncMock(return_value=SimpleNamespace(
        usage=SimpleNamespace(prompt_tokens=11, completion_tokens=7), model='fixture',
        choices=[SimpleNamespace(message=SimpleNamespace(content='real output'))],
    ))
    monkeypatch.setattr(AsyncCompletions, 'create', sdk)
    reserve, settle, audit = AsyncMock(return_value='hold'), AsyncMock(), AsyncMock()
    monkeypatch.setattr(meter, 'reserve_llm_tokens', reserve)
    monkeypatch.setattr(meter, 'settle_llm_tokens', settle)
    monkeypatch.setattr(meter, 'record_llm_usage', audit)
    rows: list = []
    restore = meter.install_meter('request', rows.append)
    client = SimpleNamespace(_client=SimpleNamespace(max_retries=2))
    try:
        await AsyncCompletions.create(client, model='fixture', messages=[{'role': 'user', 'content': 'hello'}], max_tokens=12)
        settle.assert_awaited_once_with('hold', 18)
        assert rows[0]['result']['output_tokens'] == 7
        assert client._client.max_retries == 0
        sdk.reset_mock()
        reserve.side_effect = RuntimeError('PG down')
        with pytest.raises(RuntimeError, match='PG down'):
            await AsyncCompletions.create(client, model='fixture', messages=[], max_tokens=12)
        sdk.assert_not_awaited()
    finally:
        restore()


async def test_shared_client_is_not_double_metered_and_unknown_stream_is_refused(monkeypatch: pytest.MonkeyPatch) -> None:
    from openai.resources.chat.completions import AsyncCompletions
    sdk = AsyncMock(return_value='shared result')
    monkeypatch.setattr(AsyncCompletions, 'create', sdk)
    reserve = AsyncMock()
    monkeypatch.setattr(meter, 'reserve_llm_tokens', reserve)
    restore = meter.install_meter('request', lambda _: None)
    try:
        token = meter.shared_client_call.set(True)
        try:
            assert await AsyncCompletions.create(None, model='fixture') == 'shared result'
        finally:
            meter.shared_client_call.reset(token)
        reserve.assert_not_awaited()
        with pytest.raises(RuntimeError, match='unmetered stream'):
            await AsyncCompletions.create(None, model='fixture', stream=True)
    finally:
        restore()


@pytest.mark.parametrize('async_parse', [False, True])
async def test_legacy_sdk_raw_response_is_parsed_for_usage_but_preserved_for_langchain(
    monkeypatch: pytest.MonkeyPatch, async_parse: bool,
) -> None:
    from openai.resources.chat.completions import AsyncCompletions
    parsed = SimpleNamespace(usage=SimpleNamespace(prompt_tokens=19, completion_tokens=5),
        model='fixture', choices=[SimpleNamespace(message=SimpleNamespace(content='output'))])
    raw = SimpleNamespace(parse=AsyncMock(return_value=parsed) if async_parse else lambda: parsed)
    monkeypatch.setattr(AsyncCompletions, 'create', AsyncMock(return_value=raw))
    monkeypatch.setattr(meter, 'reserve_llm_tokens', AsyncMock(return_value='hold'))
    settle = AsyncMock()
    monkeypatch.setattr(meter, 'settle_llm_tokens', settle)
    monkeypatch.setattr(meter, 'record_llm_usage', AsyncMock())
    restore = meter.install_meter('request', lambda _: None)
    try:
        result = await AsyncCompletions.create(SimpleNamespace(_client=SimpleNamespace(max_retries=2)),
            model='fixture', messages=[], max_tokens=32)
        assert result is raw
        settle.assert_awaited_once_with('hold', 24)
    finally:
        restore()
