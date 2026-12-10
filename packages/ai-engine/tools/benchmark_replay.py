"""Offline exact pipeline replay from real native research recordings."""
from __future__ import annotations

import asyncio
import hashlib
import importlib.util
import sys
from pathlib import Path
import base64
import json
import os
from dataclasses import asdict
from typing import Any


async def replay_native(transcript: dict[str, Any], recording_dir: Path | None = None) -> None:
    if recording_dir is not None and transcript.get('source_snapshot'):
        path = (recording_dir / transcript['source_snapshot']).resolve()
        if not path.is_relative_to(recording_dir.resolve()):
            raise ValueError('Source snapshot escaped recording directory')
        if hashlib.sha256(path.read_bytes()).hexdigest() != transcript['implementation_sha256']:
            raise ValueError('Source snapshot hash mismatch')
        import ai_engine.adapters as package
        spec = importlib.util.spec_from_file_location('ai_engine.adapters.direct', path)
        assert spec is not None and spec.loader is not None
        module = importlib.util.module_from_spec(spec)
        sys.modules[spec.name] = module
        spec.loader.exec_module(module)
        setattr(package, 'direct', module)
    from ai_engine.adapters import direct
    from ai_engine.adapters.base import AdapterSource, ResearchRequest
    from ai_engine.fetcher.safe_fetch import FetchedDocument
    from ai_engine.llm.client import TextGenerationResult
    if transcript['kind'] != 'research' or transcript['variant'] != 'native':
        raise ValueError('A native pipeline recording is required')
    remaining = list(transcript['attempts'])
    names = ('generate_text', 'stream_text', 'safe_fetch', '_search')
    originals = tuple(getattr(direct, name) for name in names)
    original_limits = {key: os.environ.get(key) for key in
                       ('LLM_TOKEN_BUDGET_USER_LIMIT', 'LLM_TOKEN_BUDGET_PLATFORM_DAILY_LIMIT')}

    async def model(kind: str, **kwargs: Any) -> Any:
        from tools.benchmark_native_research import digest
        if not remaining:
            raise AssertionError('Replay attempted an unrecorded model call')
        saved = remaining.pop(0)
        prompt_hash = digest({key: value for key, value in kwargs.items()
                              if key not in {'on_delta', 'request_id', 'budget_user_id'}})
        if saved['kind'] != kind or saved['prompt_hash'] != prompt_hash:
            raise AssertionError('Replay prompt differs from the real provider request')
        if kind == 'stream':
            for delta in saved['deltas']:
                await kwargs['on_delta'](delta['text'])
        return TextGenerationResult(**saved['result'])

    async def generate(**kwargs: Any) -> Any:
        return await model('generate', **kwargs)

    async def stream(**kwargs: Any) -> Any:
        return await model('stream', **kwargs)

    async def fetch(url: str) -> FetchedDocument:
        row = transcript['transport']['captures'][url]
        if 'error_type' in row:
            raise RuntimeError('Recorded transport failure: '+row['error_type'])
        doc = {**row['document'], 'content': base64.b64decode(row['document']['content'])}
        return FetchedDocument(**doc)

    async def search(query: str, domains: tuple[str, ...]) -> list[AdapterSource]:
        return [AdapterSource(**row) for row in transcript['transport']['searches'][json.dumps([query, domains])]]

    for name, fn in zip(names, (generate, stream, fetch, search)):
        setattr(direct, name, fn)
    try:
        for key in original_limits:
            os.environ[key] = '0'  # Offline replay cannot make SDK/network calls.
        adapter = direct.DirectResearchAdapter()
        spec = transcript['input']
        request = ResearchRequest(**{**spec, 'job_id': transcript['id'], 'request_id': transcript['id'],
                                     'source_refs': tuple(spec.get('source_refs', []))})
        await adapter.submit(request)
        task = adapter._jobs[request.job_id].task
        assert task is not None
        await asyncio.wait_for(task, 30)
        actual = asdict(await adapter.get_status(request.job_id))
        expected = transcript['result']
        for field in ('status', 'output_text', 'cost', 'sources', 'error_code'):
            # JSON normalizes tuples in dataclasses, preserving values/order.
            if json.loads(json.dumps(actual[field])) != expected[field]:
                raise AssertionError('Pipeline replay mismatch: '+field)
        if remaining:
            raise AssertionError('Recording contains unused model attempts')
        print(json.dumps({'pipeline_replayed': True, 'model_calls': len(transcript['attempts']),
                          'captures': len(transcript['transport']['captures']), 'status': actual['status']}))
    finally:
        for name, fn in zip(names, originals):
            setattr(direct, name, fn)
        for key, value in original_limits.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value
