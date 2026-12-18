"""Opt-in private recording harness for the native research adapter.

Executing ``record`` may make paid provider calls. Keep recordings and the
credential file outside version control. The public CI gate is the deterministic
offline suite in ``tests/test_direct_research_golden.py``.
"""
from __future__ import annotations

import argparse
import asyncio
import hashlib
import json
import os
import resource
import sys
import time
import uuid
from dataclasses import asdict
from pathlib import Path
from typing import Any
from collections.abc import Callable
from urllib.parse import urlsplit

from psycopg.rows import dict_row
from psycopg_pool import AsyncConnectionPool


def load_model_env(path: Path) -> None:
    permitted = ('OPENAI_', 'ANTHROPIC_', 'MINIMAX_', 'DEEPSEEK_', 'RESEARCH_LLM', 'UTILITY_LLM', 'FALLBACK_LLM',
                 'BRIEF_LLM', 'TAVILY_', 'RETRIEVER', 'REPORT_', 'LLM_FALLBACK_LLM', 'LLM_ROUTE_')
    for line in path.read_text().splitlines():
        if not line.strip() or line.lstrip().startswith('#') or '=' not in line:
            continue
        key, value = line.split('=', 1)
        key = key.strip()
        if key.upper().startswith(permitted):
            os.environ[key] = value.strip().strip('"').strip("'")


def validate_database() -> str:
    dsn = os.environ.get('DATABASE_URL', '')
    parsed = urlsplit(dsn)
    if parsed.hostname != '127.0.0.1' or parsed.path != '/perf_p21_live_ledger':
        raise ValueError('Live recordings require isolated localhost/perf_p21_live_ledger')
    return dsn


def digest(value: object) -> str:
    return hashlib.sha256(json.dumps(value, ensure_ascii=False, sort_keys=True).encode()).hexdigest()


async def record(args: argparse.Namespace) -> None:
    from ai_engine.llm import client, token_budget
    from ai_engine.llm.db_runtime import LlmDbRuntime, bind_llm_runtime
    from ai_engine.llm.usage_audit import UsageAuditWriter
    from ai_engine.http_pool import close_http_pool, start_http_pool

    dsn = validate_database()
    load_model_env(args.env_file)
    from tools.benchmark_budget import PHASE_USER, configure_limits, initialize_phase, check_subscription
    from ai_engine.llm.token_budget import bind_budget_user
    configure_limits(args.daily_limit)
    quota_before = await check_subscription()
    spec = json.loads(args.input.read_text())
    identifier = str(uuid.uuid4())
    attempts: list[dict[str, Any]] = []
    original_generate, original_stream = client.generate_text, client.stream_text
    original_client_release = getattr(client, 'release_llm_tokens')
    original_task_release = token_budget.release_llm_tokens

    async def charge_unknown(reservation: token_budget.TokenReservation) -> None:
        await token_budget.settle_llm_tokens(reservation, reservation.reserved_tokens)

    # Recording-only conservative handling; production quota code is unchanged.
    setattr(client, 'release_llm_tokens', charge_unknown)
    token_budget.release_llm_tokens = charge_unknown

    async def generate(**kwargs: Any) -> Any:
        kwargs["request_id"] = identifier
        started = time.perf_counter()
        result = await original_generate(**kwargs)
        attempts.append({'kind': 'generate', 'prompt_hash': digest({
            key: value for key, value in kwargs.items() if key not in {'request_id', 'budget_user_id'}
        }), 'elapsed_ms': (time.perf_counter() - started) * 1000, 'result': asdict(result)})
        return result

    async def stream(**kwargs: Any) -> Any:
        kwargs["request_id"] = identifier
        started = time.perf_counter()
        deltas: list[dict[str, object]] = []
        emit = kwargs['on_delta']

        async def delta(value: str) -> None:
            deltas.append({'elapsed_ms': (time.perf_counter() - started) * 1000, 'text': value})
            await emit(value)
        kwargs['on_delta'] = delta
        result = await original_stream(**kwargs)
        attempts.append({'kind': 'stream', 'prompt_hash': digest({
            key: value for key, value in kwargs.items() if key not in {'on_delta', 'request_id', 'budget_user_id'}
        }), 'elapsed_ms': (time.perf_counter() - started) * 1000,
            'deltas': deltas, 'result': asdict(result)})
        return result

    client.generate_text, client.stream_text = generate, stream
    pool = AsyncConnectionPool(dsn, min_size=1, max_size=4, kwargs={'row_factory': dict_row}, open=False)
    await pool.open()
    await pool.wait()
    async with pool.connection() as conn:
        await initialize_phase(conn)
    writer = UsageAuditWriter(pool)
    runtime = LlmDbRuntime(pool, writer)
    http_pool = start_http_pool()
    started = time.perf_counter()
    output: dict[str, Any] = {'kind': args.kind, 'id': identifier, 'input_hash': digest(spec), 'quota_before': quota_before}
    def no_io_restore() -> None:
        pass
    restore_io: Callable[[], None] = no_io_restore
    try:
        with bind_llm_runtime(runtime), bind_budget_user(PHASE_USER):
            if args.kind == 'radar':
                from ai_engine.radar.scoring.distilled_scorer import score_and_brief_with_llm, score_with_llm
                from ai_engine.scoring.scoring_profiles import profile_for_source_url
                profile, _ = profile_for_source_url(spec.get('source_type', 'rss'), spec.get('url'))
                common = {'profile': profile, 'source_type': spec.get('source_type', 'rss'),
                          'url': spec.get('url')}
                if args.variant == 'native':
                    from ai_engine.radar.scoring.brief_kind import radar_brief_kind
                    common['brief_kind'] = radar_brief_kind(spec.get('source_type', 'rss'), spec['url'])
                    fused_result = await score_and_brief_with_llm(spec['title'], spec['content'], **common)
                else:
                    from ai_engine.radar.scoring.brief_kind import radar_brief_kind
                    from ai_engine.radar.scoring.shared_evidence import prepare_shared_evidence
                    from ai_engine.adapters.brief import generate_summary_brief
                    shared = await prepare_shared_evidence(spec['title'], spec['content'], is_excerpt=False)
                    brief_result = await generate_summary_brief(
                        title=spec['title'],
                        context=shared.text,
                        brief_kind=radar_brief_kind(
                            spec.get('source_type', 'rss'),
                            spec['url'],
                        ),
                        context_is_source_excerpt=shared.is_excerpt,
                        context_is_evidence=True,
                        timeout_seconds=180,
                        reuse_context=True,
                    )
                    output['brief'] = brief_result.text
                    score_result = await score_with_llm(
                        spec['title'], spec['content'], raise_on_error=True,
                        source_evidence=shared.text if shared.source_chunks > 1 else None,
                        content_is_source_excerpt=shared.is_excerpt, **common,
                    )
                output['result'] = asdict(fused_result if args.variant == 'native' else score_result)
            elif args.kind == 'review':
                from ai_engine.adapters.base import AdapterSource
                from ai_engine.reviewer import DefaultResearchReviewer
                if args.variant == 'baseline':
                    if args.baseline_root is None:
                        raise ValueError('Review baseline requires --baseline-root exact archived source')
                    import importlib.util
                    module_spec = importlib.util.spec_from_file_location(
                        'p21_baseline_reviewer', args.baseline_root / 'packages/ai-engine/ai_engine/reviewer.py',
                    )
                    assert module_spec is not None and module_spec.loader is not None
                    module = importlib.util.module_from_spec(module_spec)
                    sys.modules[module_spec.name] = module
                    module_spec.loader.exec_module(module)
                    reviewer_class = module.DefaultResearchReviewer
                else:
                    reviewer_class = DefaultResearchReviewer
                sources = tuple(AdapterSource(**source) for source in spec['sources'])
                checkpoints: list[dict[str, object]] = []

                async def progress(phase: str, payload: dict[str, object]) -> None:
                    checkpoints.append({'phase': phase, 'payload': payload})
                review_result = await reviewer_class().review(
                    spec['report'], sources, spec['topic'], phase_callback=progress,
                )
                output['result'] = review_result.to_dict()
                output['checkpoints'] = checkpoints
                output['checkpoint_count'] = len(checkpoints)
                output['checkpoint_bytes'] = sum(len(json.dumps(item, ensure_ascii=False).encode()) for item in checkpoints)
            else:
                from ai_engine.adapters.base import ResearchRequest, build_adapter
                async with pool.connection() as conn:
                    await conn.execute(
                        '''INSERT INTO ai_research_jobs(id,"requesterId",topic,status,"updatedAt")
                           VALUES(%s,%s,%s,'running',now())''',
                        (identifier, PHASE_USER, spec['topic'][:200]),
                    )
                adapter = build_adapter('direct')
                if args.variant == 'native':
                    from ai_engine.adapters import direct
                    output['input'] = spec
                    source = Path(direct.__file__).read_bytes()
                    source_hash = hashlib.sha256(source).hexdigest()
                    snapshot = Path('source-variants') / source_hash / 'direct.py'
                    target = args.output.parent / snapshot
                    target.parent.mkdir(parents=True, exist_ok=True)
                    if not target.exists():
                        target.write_bytes(source)
                    output['implementation_sha256'] = source_hash
                    output['source_snapshot'] = str(snapshot)
                    captures: dict[str, Any] = {}
                    searches: dict[str, Any] = {}
                    output['transport'] = {'captures': captures, 'searches': searches}
                    original_fetch, original_search = getattr(direct, 'safe_fetch'), direct._search

                    async def fetch(url: str) -> Any:
                        doc = await original_fetch(url)
                        value = asdict(doc)
                        artifact = args.output.parent / 'transport' / (
                            hashlib.sha256(url.encode()).hexdigest() + '.bin'
                        )
                        artifact.parent.mkdir(parents=True, exist_ok=True)
                        artifact.write_bytes(doc.content)
                        captures[url] = {
                            'document': {
                                **value,
                                'contentSha256': hashlib.sha256(doc.content).hexdigest(),
                                'contentPath': str(artifact.relative_to(args.output.parent)),
                            },
                        }
                        return doc

                    async def search(query: str, domains: tuple[str, ...]) -> Any:
                        rows = await original_search(query, domains)
                        searches[json.dumps([query, domains])] = [asdict(row) for row in rows]
                        return rows

                    setattr(direct, 'safe_fetch', fetch)
                    direct._search = search

                    def restore_native_io() -> None:
                        setattr(direct, 'safe_fetch', original_fetch)
                        direct._search = original_search
                    restore_io = restore_native_io
                elif args.variant == 'baseline':
                    if args.baseline_root is None:
                        raise ValueError(
                            'Research baseline requires --baseline-root exact archived source'
                        )
                    import importlib.util
                    baseline_path = (
                        args.baseline_root
                        / 'packages/ai-engine/ai_engine/adapters/gpt_researcher.py'
                    )
                    module_spec = importlib.util.spec_from_file_location(
                        'p21_baseline_gpt_researcher',
                        baseline_path,
                    )
                    assert module_spec is not None and module_spec.loader is not None
                    module = importlib.util.module_from_spec(module_spec)
                    sys.modules[module_spec.name] = module
                    module_spec.loader.exec_module(module)
                    adapter = module.GptResearcherAdapter()

                request = ResearchRequest(**{**spec, 'job_id': identifier, 'request_id': identifier,
                                             'source_refs': tuple(spec.get('source_refs', []))})
                await adapter.submit(request)
                while True:
                    status = await adapter.get_status(identifier)
                    if status.status in {'succeeded', 'partial', 'failed', 'cancelled'}:
                        output['result'] = asdict(status)
                        break
                    await asyncio.sleep(0.1)
    except Exception as exc:
        # Preserve completed attempts when a budget/provider gate stops a run.
        output['error_type'] = type(exc).__name__
        from ai_engine.llm.client import sanitize_llm_error
        output['error'] = sanitize_llm_error(exc)
    finally:
        await writer.close()
        output.update(wall_ms=(time.perf_counter() - started) * 1000,
                      max_rss_mib=resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / ((1024 * 1024) if sys.platform == 'darwin' else 1024),
                      attempts=attempts, variant=args.variant, audit_dropped=writer.dropped)
        async with pool.connection() as conn:
            events = await (await conn.execute(
                '''SELECT operation, count(*) AS attempts,
                          COALESCE(sum("inputTokens"),0) AS input_tokens,
                          COALESCE(sum("outputTokens"),0) AS output_tokens
                   FROM llm_usage_events WHERE "requestId" = %s
                   GROUP BY operation''', (identifier,),
            )).fetchall()
            output['audit_totals'] = events
            if args.kind == 'research':
                job = await (await conn.execute(
                    'SELECT "tokenInputTotal","tokenOutputTotal" FROM ai_research_jobs WHERE id=%s',
                    (identifier,),
                )).fetchone()
                output['job_token_ledger'] = job
                # The benchmark never creates or publishes a Research draft.
                # Its adapter outcome is recorded separately above.
                await conn.execute(
                    "UPDATE ai_research_jobs SET status='cancelled' WHERE id=%s", (identifier,),
                )
        try:
            output['quota_after'] = await check_subscription()
        except Exception as exc:
            output['quota_check_error'] = type(exc).__name__
        await close_http_pool(http_pool)
        await pool.close()
        client.generate_text, client.stream_text = original_generate, original_stream
        restore_io()
        setattr(client, 'release_llm_tokens', original_client_release)
        token_budget.release_llm_tokens = original_task_release
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(json.dumps(output, ensure_ascii=False, indent=2, default=str))
    print(json.dumps({key: output.get(key) for key in ['kind', 'id', 'wall_ms', 'error_type', 'audit_dropped']}))


def replay(args: argparse.Namespace) -> None:
    """Validate a saved real provider transcript; never invent absent responses."""
    transcript = json.loads(args.input.read_text())
    if transcript.get('transport'):
        from tools.benchmark_replay import replay_native
        asyncio.run(replay_native(transcript, args.input.parent))
        return
    if not transcript.get('attempts'):
        raise ValueError('Recording has no real provider attempts')
    for attempt in transcript['attempts']:
        result = attempt['result']
        if result['input_tokens'] <= 0 or result['output_tokens'] <= 0:
            raise ValueError('Recording has no actual provider token usage')
        if attempt['kind'] == 'stream' and ''.join(delta['text'] for delta in attempt['deltas']) != result['text']:
            raise ValueError('Stream transcript does not reproduce provider output')
    print(json.dumps({'replayed_attempts': len(transcript['attempts']),
                      'input_tokens': sum(item['result']['input_tokens'] for item in transcript['attempts']),
                      'output_tokens': sum(item['result']['output_tokens'] for item in transcript['attempts'])}))


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('mode', choices=['record', 'replay'])
    parser.add_argument('--kind', choices=['research', 'radar', 'review'], default='radar')
    parser.add_argument('--variant', choices=['native', 'baseline'], default='native',
                        help='baseline preserves legacy provider requests and meters the SDK boundary')
    parser.add_argument('--input', type=Path, required=True)
    parser.add_argument('--output', type=Path)
    parser.add_argument('--env-file', type=Path)
    parser.add_argument('--baseline-root', type=Path)
    parser.add_argument('--daily-limit', type=int, default=3000000)
    args = parser.parse_args()
    if args.mode == 'record':
        if args.output is None or args.env_file is None:
            parser.error('record requires --output and --env-file')
        asyncio.run(record(args))
    else:
        replay(args)


if __name__ == '__main__':
    main()
