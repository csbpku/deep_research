"""Fact-review worker orchestration and research draft factory helpers."""

from __future__ import annotations

import asyncio
import hashlib
import json
import os
import uuid
from collections.abc import Awaitable, Callable, Mapping
from contextlib import suppress
from dataclasses import replace
from datetime import datetime, timezone
from typing import Any, cast

import structlog

from ai_engine.adapters.base import AdapterSource
from ai_engine.evidence_reconciliation import research_revision_hash
from ai_engine.job_runner.models import JobSnapshot, ReviewWorkItem
from ai_engine.job_runner.store import JobStore
from ai_engine.llm.config import resolve_spec
from ai_engine.llm.token_budget import (
    TokenBudgetExceeded,
    TokenBudgetUnavailable,
    bind_budget_user,
)
from ai_engine.research_summary import derive_research_summary
from ai_engine.reviewer import ClaimVerdict
from ai_engine.server.deps import _clip_db_text, _json_int, server_attr
from ai_engine.settings import settings

DraftFactory = Callable[
    [JobSnapshot, tuple[AdapterSource, ...], str, dict[str, object] | None],
    Awaitable[str | None],
]


def _review_source_snapshot_hash(sources: tuple[AdapterSource, ...]) -> str:
    """Hash the exact evidence metadata handed to a fact reviewer."""
    payload = [
        {
            "canonicalKey": source.canonical_key[:512],
            "sourceRef": source.source_ref,
            "title": _clip_db_text(source.title, 300),
            "snippet": _clip_db_text(source.snippet, 12000),
        }
        for source in sorted(sources, key=lambda item: item.canonical_key)
    ]
    return hashlib.sha256(
        json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")
    ).hexdigest()


def _fact_review_timeout_seconds(report_chars: int = 0) -> int:
    """Bound one independent review attempt scaled to report length."""
    base = settings.research.fact_review_timeout_base_seconds
    scaled = base + max(0, report_chars) // 30
    return min(max(scaled, 30), 1500)


def _fact_review_heartbeat_seconds(store: JobStore) -> float:
    """Use the store's lease cadence without coupling the worker to DB types."""
    configured = getattr(store, "_review_heartbeat_seconds", 15)
    try:
        return max(5.0, float(configured))
    except (TypeError, ValueError):
        return 15.0


async def _review_heartbeat_loop(store: JobStore, work: ReviewWorkItem) -> None:
    """Keep an active review claim alive; expiry remains crash recovery."""
    review_logger = structlog.get_logger("ai_engine.fact_review")
    while True:
        await asyncio.sleep(_fact_review_heartbeat_seconds(store))
        try:
            renewed = await store.heartbeat_review(work)
        except Exception:  # pragma: no cover - defensive worker boundary
            review_logger.warning(
                "ai-engine.fact-review.heartbeat_failed",
                exc_info=True,
                review_run_id=work.review_run_id,
            )
            return
        if not renewed:
            review_logger.warning(
                "ai-engine.fact-review.lease_lost",
                review_run_id=work.review_run_id,
            )
            return


def _claims_from_review_inventory(
    checkpoints: Mapping[str, object],
) -> tuple[ClaimVerdict, ...]:
    """Recover settled batch rows and unresolved inventory claim rows."""
    from ai_engine.reviewer import _parse_review_payload

    phase_payload = checkpoints.get("adjudicating")
    if not isinstance(phase_payload, dict):
        return ()
    raw_inventory = phase_payload.get("inventory")
    if not isinstance(raw_inventory, list):
        return ()
    settled_by_id: dict[str, ClaimVerdict] = {}
    raw_settled = phase_payload.get("settled_claims")
    if isinstance(raw_settled, list):
        parsed_settled = _parse_review_payload({"claims": raw_settled})
        settled_by_id = {
            claim.claim_id: claim
            for claim in parsed_settled.claims
            if claim.claim_id
        }
    claims: list[ClaimVerdict] = []
    for raw in raw_inventory:
        if not isinstance(raw, dict):
            continue
        claim_id = raw.get("claim_id")
        claim_text = raw.get("claim")
        if (
            not isinstance(claim_id, str)
            or not claim_id.strip()
            or not isinstance(claim_text, str)
            or not claim_text.strip()
        ):
            continue
        claim_type = raw.get("claim_type")
        if claim_type not in {"external_fact", "research_process", "interpretation", "citation_relationship"}:
            claim_type = "external_fact"
        risk = raw.get("risk")
        if risk not in {"high", "medium", "low", "opinion"}:
            risk = "medium"
        is_fact = claim_type == "external_fact" and risk != "opinion"
        settled = settled_by_id.get(claim_id.strip())
        if settled is not None:
            claims.append(ClaimVerdict(
                claim_id=claim_id.strip(),
                claim=claim_text.strip(),
                risk=cast(Any, risk),
                verdict=settled.verdict,
                evidence=settled.evidence,
                correction=settled.correction,
                reason=settled.reason,
                judgment_status=settled.judgment_status,
                execution_error_code=settled.execution_error_code,
                location=settled.location,
                claim_type=cast(Any, claim_type),
            ))
            continue
        claims.append(ClaimVerdict(
            claim_id=claim_id.strip(),
            claim=claim_text.strip(),
            risk=cast(Any, risk),
            verdict="unverified" if is_fact else "not_applicable",
            evidence=None,
            reason=(
                "审核在逐条判断证据前中断；这条声明已被识别，但尚未判断为真或假。"
                if is_fact
                else "这条内容属于研究过程、观点或引用关系，不进入事实发布门禁。"
            ),
            judgment_status="not_judged" if is_fact else "settled",
            execution_error_code="review_interrupted" if is_fact else None,
            claim_type=cast(Any, claim_type),
        ))
    return tuple(claims)


def _claim_evidence_relation(value: Mapping[str, object] | ClaimVerdict) -> str:
    """Reduce a claim to the evidence relation used for second-opinion diffing."""
    judgment_status = (
        value.judgment_status if isinstance(value, ClaimVerdict) else value.get("judgment_status")
    )
    if judgment_status in {"not_judged", "execution_failed", "disputed"}:
        return "unsettled"
    verdict = value.verdict if isinstance(value, ClaimVerdict) else value.get("verdict")
    evidence = value.evidence if isinstance(value, ClaimVerdict) else value.get("evidence")
    has_excerpt = bool(
        evidence.excerpt.strip()
        if hasattr(evidence, "excerpt") and isinstance(evidence.excerpt, str)
        else isinstance(evidence, dict) and isinstance(evidence.get("excerpt"), str) and evidence.get("excerpt", "").strip()
    )
    normalized = str(verdict or "").lower()
    if normalized in {"supported", "verified", "pass"} and has_excerpt:
        return "supported"
    if normalized in {"contradicted", "conflict", "correctable"}:
        return "contradicted"
    return "unverified"


async def _review_one_item(store: JobStore, work: ReviewWorkItem) -> None:
    """Run one claim review and commit only the review snapshot."""
    from ai_engine.reviewer import (
        DefaultResearchReviewer,
        ReviewResult,
        _citation_ledger,
    )
    review_logger = structlog.get_logger("ai_engine.fact_review")
    heartbeat_task = asyncio.create_task(
        _review_heartbeat_loop(store, work),
        name=f"fact-review-heartbeat-{work.review_run_id or work.job_id}",
    )

    try:
        checkpoint_review = getattr(store, "checkpoint_review", None)
        workflow_checkpoints: dict[str, object] = {}
        phase_order = {
            "inventorying": 0,
            "adjudicating": 1,
            "matching": 2,
            "conflict_check": 3,
        }

        async def checkpoint(payload: dict[str, object]) -> None:
            phase = payload.get("phase")
            previous_phase = workflow_checkpoints.get("phase")
            current_rank = phase_order.get(phase) if isinstance(phase, str) else None
            previous_rank = phase_order.get(previous_phase) if isinstance(previous_phase, str) else None
            if current_rank is not None and previous_rank is not None and current_rank < previous_rank:
                workflow_checkpoints.update({
                    key: value for key, value in payload.items() if key != "phase"
                })
                return
            workflow_checkpoints.update(payload)
            if phase == previous_phase and phase != "adjudicating":
                return
            if not callable(checkpoint_review):
                return
            try:
                await checkpoint_review(work, payload)
            except Exception:  # pragma: no cover - diagnostic boundary
                review_logger.warning(
                    "ai-engine.fact-review.checkpoint_failed",
                    exc_info=True,
                    review_run_id=work.review_run_id,
                    phase=payload.get("phase"),
                )

        captured_sources = [
            source for source in work.sources
            if isinstance(source.snippet, str) and source.snippet.strip()
        ]
        await checkpoint({
            "phase": "inventorying",
            "inventory": {
                "report_chars": len(work.report),
                "source_count": len(work.sources),
                "captured_source_count": len(captured_sources),
                "source_snapshot_hash": work.source_snapshot_hash,
            },
        })

        async def review_progress(phase: str, payload: dict[str, object]) -> None:
            previous = workflow_checkpoints.get(phase)
            merged = dict(previous) if isinstance(previous, dict) else {}
            merged.update({key: value for key, value in payload.items() if key != "settled_claims_delta"})
            delta = payload.get("settled_claims_delta")
            if isinstance(delta, list):
                settled = merged.get("settled_claims")
                by_id = {
                    str(item.get("claim_id")): item for item in settled
                    if isinstance(item, dict) and item.get("claim_id")
                } if isinstance(settled, list) else {}
                by_id.update({str(item.get("claim_id")): item for item in delta
                              if isinstance(item, dict) and item.get("claim_id")})
                merged["settled_claims"] = list(by_id.values())
            await checkpoint({"phase": phase, **{phase: payload}})
            workflow_checkpoints[phase] = merged

        timeout_fn = cast(
            Callable[[int], int],
            server_attr("_fact_review_timeout_seconds", _fact_review_timeout_seconds),
        )
        try:
            reviewer_llm = os.environ.get("FACT_REVIEWER_LLM")
            if work.review_mode == "evidence_challenge":
                reviewer_llm = os.environ.get("FACT_CHALLENGE_REVIEWER_LLM") or reviewer_llm
            reviewer = DefaultResearchReviewer(
                llm_spec=resolve_spec("utility", explicit=reviewer_llm),
            )
            if work.review_mode == "evidence_challenge" and work.target_claim:
                target = work.target_claim
                target_claim_id = target.get("claim_id")
                target_claim_text = target.get("claim")
                target_risk = target.get("risk")
                if not isinstance(target_claim_id, str) or not isinstance(target_claim_text, str):
                    raise ValueError("evidence challenge target claim is incomplete")
                if target_risk not in {"high", "medium", "low", "opinion"}:
                    target_risk = "medium"
                with bind_budget_user(work.requester_id):
                    result = await asyncio.wait_for(
                        reviewer.challenge_support(
                            work.report,
                            work.sources,
                            work.topic,
                            report_type=work.report_type,
                            claim_id=target_claim_id,
                            claim=target_claim_text,
                            risk=cast(Any, target_risk),
                            phase_callback=review_progress,
                        ),
                        timeout=timeout_fn(len(work.report)),
                    )
                if result.claims:
                    challenged = result.claims[0]
                    previous_relation = _claim_evidence_relation(target)
                    second_relation = _claim_evidence_relation(challenged)
                    if (
                        previous_relation != "unsettled"
                        and second_relation != "unsettled"
                        and previous_relation != second_relation
                    ):
                        challenged = replace(
                            challenged,
                            judgment_status="disputed",
                            execution_error_code=None,
                            reason="原审核与独立复核对这条声明的证据关系不一致；系统不会替你判定真伪。",
                        )
                        result = replace(
                            result,
                            status="needs_revision",
                            claims=(challenged,),
                            error=None,
                            error_code=None,
                            coverage_status="complete",
                        )
            else:
                with bind_budget_user(work.requester_id):
                    result = await asyncio.wait_for(
                        reviewer.review(
                            work.report,
                            work.sources,
                            work.topic,
                            report_type=work.report_type,
                            phase_callback=review_progress,
                        ),
                        timeout=timeout_fn(len(work.report)),
                    )
        except asyncio.TimeoutError:
            checkpoint_claims = _claims_from_review_inventory(workflow_checkpoints)
            result = ReviewResult(
                "review_unavailable",
                claims=(*checkpoint_claims, *_citation_ledger(work.report, work.sources)),
                error="事实审核超时，已保留待核验状态",
                error_code="timeout",
                attempts=work.attempts,
                coverage_status="insufficient",
            )
        except Exception as exc:  # pragma: no cover - defensive worker boundary
            review_logger.warning(
                "ai-engine.fact-review.failed",
                exc_info=True,
                job_id=work.job_id,
                error_type=type(exc).__name__,
            )
            checkpoint_claims = _claims_from_review_inventory(workflow_checkpoints)
            budget_exceeded = isinstance(exc, TokenBudgetExceeded)
            budget_unavailable = isinstance(exc, TokenBudgetUnavailable)
            result = ReviewResult(
                "review_unavailable",
                claims=(*checkpoint_claims, *_citation_ledger(work.report, work.sources)),
                error=(
                    str(exc)
                    if budget_exceeded
                    else "额度核验暂不可用，本轮审核已暂停；请稍后重试。"
                    if budget_unavailable
                    else f"{type(exc).__name__}: reviewer unavailable"
                ),
                error_code=(
                    "AI_QUOTA_EXCEEDED"
                    if budget_exceeded
                    else "AI_ENGINE_UNAVAILABLE"
                    if budget_unavailable
                    else "provider_unavailable"
                ),
                attempts=work.attempts,
                coverage_status="insufficient",
            )

        await checkpoint({
            "phase": "matching",
            "matching": {
                "claim_count": len(result.claims),
                "evidence_binding_repaired_count": result.evidence_binding_repaired_count,
                "completed_at": datetime.now(timezone.utc).isoformat(),
            },
        })
        await checkpoint({
            "phase": "conflict_check",
            "conflict_check": {
                "claim_count": len(result.claims),
                "factual_claim_count": result.factual_claim_count,
                "contradicted_count": result.contradicted_count,
                "unverified_count": result.unverified_count,
                "not_judged_count": result.not_judged_count,
                "execution_failed_claim_count": result.execution_failed_claim_count,
                "disputed_count": result.disputed_count,
                "completed_at": datetime.now(timezone.utc).isoformat(),
            },
        })
        details = result.to_dict()
        details.update(workflow_checkpoints)
        details["phase"] = "completed"
        details["attempts"] = work.attempts
        details["error_code"] = result.error_code
        details["review_mode"] = work.review_mode
        if work.review_mode == "evidence_challenge":
            details["review_strategy"] = "independent_second_opinion"
            details["challenge_model_configured"] = bool(os.environ.get("FACT_CHALLENGE_REVIEWER_LLM"))
        await store.complete_review(work, details)
    finally:
        heartbeat_task.cancel()
        with suppress(asyncio.CancelledError):
            await heartbeat_task


def _make_draft_factory(store: JobStore) -> DraftFactory:
    """Build a draft_factory appropriate for DbJobStore vs InMemoryJobStore."""
    from ai_engine.job_runner.db_store import DbJobStore as _Db

    if isinstance(store, _Db):

        async def _factory(
            snapshot: JobSnapshot,
            sources: tuple[AdapterSource, ...],
            output_text: str,
            review_details: dict[str, object] | None = None,
        ) -> str | None:
            assert isinstance(store, _Db)
            new_id = str(uuid.uuid5(uuid.NAMESPACE_URL, f"deep-research:ai-job:{snapshot.job_id}"))
            body = output_text.strip()
            origin_sha256 = hashlib.sha256(body.encode("utf-8")).hexdigest()
            summary_fields = derive_research_summary(body)
            summary_values = {key: summary_fields[key] or None for key in ("background", "conclusion", "risks")}
            revision_sha256 = research_revision_hash({
                "title": snapshot.topic[:300], "body": body, **summary_values, "tags": [],
            })
            sql = (
                'INSERT INTO "researches" '
                '("id", "type", "status", "title", "body", "background", "conclusion", "risks", "authorId", "creationMethod", '
                ' "reviewStatus", "reviewAttempts", "reviewSummary", "reviewClaims", "reviewDetails", "reviewedAt", '
                ' "aiAssisted", "originContentSha256", "createdAt", "updatedAt") '
                "VALUES (%s, 'research', 'draft', %s, %s, %s, %s, %s, %s, 'ai_research', %s, %s, %s::jsonb, %s::jsonb, %s::jsonb, NULL, true, %s, now(), now()) "
                'ON CONFLICT ("id") DO NOTHING'
            )
            review_status = review_details.get("status") if review_details else None
            review_attempts = _json_int(review_details.get("attempts", 0)) if review_details else 0
            review_summary = (
                {
                    "corrected_count": review_details.get("corrected_count", 0),
                    "unverified_count": review_details.get("unverified_count", 0),
                    "not_judged_count": review_details.get("not_judged_count", 0),
                    "execution_failed_claim_count": review_details.get("execution_failed_claim_count", 0),
                    "disputed_count": review_details.get("disputed_count", 0),
                    "contradicted_count": review_details.get("contradicted_count", 0),
                    "factual_claim_count": review_details.get("factual_claim_count", 0),
                    "citation_count": review_details.get("citation_count", 0),
                    "citation_pending_count": review_details.get("citation_pending_count", 0),
                    "evidence_binding_repaired_count": review_details.get("evidence_binding_repaired_count", 0),
                    "coverage_status": review_details.get("coverage_status", "complete"),
                    "review_outcome": review_details.get("review_outcome"),
                }
                if review_details
                else None
            )
            review_claims = review_details.get("claims", []) if review_details else []
            snapshot_hash_fn = cast(
                Callable[[tuple[AdapterSource, ...]], str],
                server_attr("_review_source_snapshot_hash", _review_source_snapshot_hash),
            )
            async with store.pool.connection() as conn:
                async with conn.transaction():
                    await conn.execute(
                        sql,
                        (
                            new_id,
                            snapshot.topic[:300],
                            body,
                            summary_values["background"],
                            summary_values["conclusion"],
                            summary_values["risks"],
                            snapshot.requester_id,
                            review_status,
                            review_attempts,
                            json.dumps(review_summary, ensure_ascii=False) if review_summary is not None else None,
                            json.dumps(review_claims, ensure_ascii=False),
                            json.dumps(review_details, ensure_ascii=False) if review_details is not None else None,
                            origin_sha256,
                        ),
                    )
                    for source in sources:
                        await conn.execute(
                            'INSERT INTO "research_sources" '
                            '("researchId", "sourceRef", "canonicalKey", "title", "description", "createdAt") '
                            'VALUES (%s, %s::jsonb, %s, %s, %s, now()) '
                            'ON CONFLICT ("researchId", "canonicalKey") DO UPDATE SET '
                            '"title" = EXCLUDED."title", "description" = EXCLUDED."description"',
                            (
                                new_id,
                                json.dumps(source.source_ref, ensure_ascii=False),
                                source.canonical_key[:512],
                                _clip_db_text(source.title, 300),
                                _clip_db_text(source.snippet, 1000),
                            ),
                        )
                    if snapshot.report_type != "summary_brief":
                        review_id = str(
                            uuid.uuid5(
                                uuid.NAMESPACE_URL,
                                f"deep-research:ai-job:{snapshot.job_id}:review:1",
                            )
                        )
                        await conn.execute(
                            'INSERT INTO "research_review_runs" '
                            '("id", "researchId", "aiResearchJobId", "revisionHash", '
                            ' "sourceSnapshotHash", "policyVersion", "executionStatus", '
                            ' "attempt", "details", "triggeredBy", "createdAt") '
                            'VALUES (%s, %s, %s, %s, %s, %s, \'queued\', 0, %s::jsonb, \'system\', now()) '
                            'ON CONFLICT ("id") DO NOTHING',
                            (
                                review_id,
                                new_id,
                                snapshot.job_id,
                                revision_sha256,
                                snapshot_hash_fn(sources),
                                "fact-review-v1",
                                json.dumps(
                                    {
                                        "phase": "queued",
                                        "sourceSnapshotFormat": "canonical-v1",
                                        "status": "queued",
                                        "attempts": 0,
                                    },
                                    ensure_ascii=False,
                                ),
                            ),
                        )
            return new_id

        return _factory

    async def _in_memory_factory(
        snapshot: JobSnapshot,
        sources: tuple[AdapterSource, ...],
        output_text: str,
        review_details: dict[str, object] | None = None,
    ) -> str | None:
        from ai_engine.job_runner.db_store import _drafts_for_tests

        new_id = str(uuid.uuid5(uuid.NAMESPACE_URL, f"deep-research:ai-job:{snapshot.job_id}"))
        _drafts_for_tests[new_id] = {
            "topic": snapshot.topic,
            "requester_id": snapshot.requester_id,
            "sources": len(sources),
            "body": output_text,
            **{key: value or None for key, value in derive_research_summary(output_text).items()},
            "review": review_details or {},
        }
        return new_id

    return _in_memory_factory
