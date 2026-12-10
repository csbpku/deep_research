"""Private P2-1 test allowance; uses the production fail-closed PG ledger.

A dedicated identity with a 100-year sliding window bounds the entire phase,
including the 25,484 tokens recorded before this allowance was authorized.
No production policy or schema is changed. Never reset the recording database.
"""
from __future__ import annotations

import os
from typing import Any

import httpx
import psycopg

PHASE_LIMIT = 3_000_000
PRIOR_TOKENS = 25_484
PHASE_USER = 'a70cc21d-7b16-4b40-92dd-aa0000000021'
_BOOTSTRAP = 'a70cc21d-7b16-4b40-92dd-bb0000000021'
STOP_USED_PERCENT = 85.0


def configure_limits(daily_limit: int) -> None:
    if not 0 < daily_limit <= PHASE_LIMIT:
        raise ValueError('P2-1 daily allowance must be positive and at most 3000000')
    os.environ.update(
        LLM_ALLOW_LIVE_CALLS='1', LLM_RUNTIME_ENV='development',
        LLM_TOKEN_BUDGET_PLATFORM_DAILY_LIMIT=str(daily_limit),
        LLM_TOKEN_BUDGET_USER_LIMIT=str(PHASE_LIMIT),
        LLM_TOKEN_BUDGET_USER_PERIOD_DAYS='36500',
        LLM_USAGE_AUDIT_ENABLED='true',
    )


async def initialize_phase(connection: psycopg.AsyncConnection[Any]) -> None:
    # Idempotent, stable bootstrap: restarting the harness cannot reset spend.
    async with connection.transaction():
        # Interrupted/failed requests may have been billed without a final
        # usage response. Never recycle those holds into this phase allowance.
        await connection.execute(
            '''UPDATE llm_token_budget_events SET status='settled',
                "actualTokens"="reservedTokens","settledAt"=now()
                WHERE "userId"=%s AND (status='released' OR
                  (status='reserved' AND "expiresAt"<now()))''', (PHASE_USER,),
        )
        await connection.execute(
            '''INSERT INTO users(id,email,name,"updatedAt") VALUES(%s,%s,%s,now())
               ON CONFLICT(id) DO NOTHING''',
            (PHASE_USER, f'p21-phase-{PHASE_USER}@e2e.local', 'P2-1 phase allowance'),
        )
        await connection.execute(
            '''INSERT INTO llm_token_budget_events
               (id,"userId",operation,"reservedTokens","actualTokens",status,"expiresAt","settledAt")
               VALUES(%s,%s,'benchmark.p21.prior_spend',%s,%s,'settled',now(),now())
               ON CONFLICT(id) DO NOTHING''',
            (_BOOTSTRAP, PHASE_USER, PRIOR_TOKENS, PRIOR_TOKENS),
        )


def quota_snapshot(payload: dict[str, Any]) -> list[dict[str, object]]:
    if payload.get('base_resp', {}).get('status_code') != 0:
        raise RuntimeError('MiniMax quota query failed; recording stopped')
    entries = payload.get('model_remains', [])
    if not entries:
        raise RuntimeError('MiniMax quota query omitted windows; recording stopped')
    result = []
    for row in entries:
        five_hour = float(str(row['current_interval_used_percent']).rstrip('%'))
        weekly = float(str(row['current_weekly_used_percent']).rstrip('%'))
        if not (0 <= five_hour < STOP_USED_PERCENT and 0 <= weekly < STOP_USED_PERCENT):
            raise RuntimeError('MiniMax subscription reached 85% stop threshold')
        if row['current_interval_status'] != 1 or row['current_weekly_status'] != 1:
            raise RuntimeError('MiniMax subscription window unavailable')
        result.append({'five_hour_used_percent': five_hour, 'weekly_used_percent': weekly,
                       'five_hour_resets_ms': row['end_time'], 'weekly_resets_ms': row['weekly_end_time']})
    return result


async def check_subscription() -> list[dict[str, object]]:
    # Exact official read-only endpoint; credential stays in process memory.
    key = next((v for k, v in os.environ.items() if k.lower() == 'minimax_api_key'), '')
    if not key:
        raise RuntimeError('MiniMax quota key missing; recording stopped')
    async with httpx.AsyncClient(timeout=20) as client:
        response = await client.get(
            'https://api.minimax.cn/backend/account/token_plan/remains_percent',
            headers={'Authorization': f'Bearer {key}'},
        )
        response.raise_for_status()
        return quota_snapshot(response.json())
