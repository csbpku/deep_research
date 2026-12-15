"""Technical radar synchronization runner.

Each enabled source owns one ``radar_sync_runs`` row. Source and candidate
failures are isolated, and the source run records counts/cost without ever
publishing candidates automatically.
"""

from __future__ import annotations

from ai_engine.blocking import run_blocking

import asyncio
import html as _html
import hashlib
import inspect
import json
import logging
import math
import os
import re as _re
import socket
import time
import uuid
from collections import Counter
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from datetime import date, datetime, timezone
from typing import Any, cast
from urllib.parse import urlsplit

from ai_engine.radar.diagnostic_policy import (
    close_scored_pending, deleted_publication, deterministic_retry_blocked, retire_duplicate_pending,
    record_noise_disposition, skipped_noise_publication,
    close_excerpt_pending, excerpt_publication_decided, lock_excerpt_publication,
    publication_identity,
)
from ai_engine.radar.noise_policy import confirmed_noise
from ai_engine.radar.admin_alerts import emit_admin_alert
from ai_engine.radar.brief_kind import TYPED_BRIEF_TAG, radar_brief_kind
from ai_engine.radar.brief_quality import is_unavailable_brief
from ai_engine.adapters.base import AdapterStatus, CostMetrics, ResearchEngineAdapter, build_adapter
from ai_engine.contracts.errors import ERROR_CODES
from ai_engine.contracts.states import AI_JOB_STATUS
from ai_engine.llm.client import is_quota_exhausted_error
from ai_engine.llm.work_budget import WorkBudgetExceeded, budgeted, current_work_budget
from ai_engine.radar.shared_evidence import prepare_shared_evidence
from ai_engine.fetcher.safe_fetch import (
    FetchedDocument,
    SafeFetchError,
    UpstreamHttpError,
    raise_for_document_status,
    safe_fetch,
)
from ai_engine.ingestion.pipeline import _generate_brief, canonicalize_url
from ai_engine.markdown_pipeline import normalize_markdown
from ai_engine.text_chunking import count_text_tokens
from ai_engine.radar.models import RadarCandidate, RadarSource
from ai_engine.radar.candidate_filter import filter_candidate
from ai_engine.radar.pipeline import normalize_candidate, score_candidate
from ai_engine.radar.enrichment_contract import (
    effective_tier,
    enrichment_review_reset_assignments,
    initial_enrichment_status,
)
from ai_engine.radar.runtime_flags import (
    browser_reading_mode_enabled,
    radar_enrichment_enabled,
)
from ai_engine.radar.source_manager import SourceFetcher, fetch_source, load_enabled_sources
from ai_engine.fetcher.html_markdown import _infer_title, html_to_markdown

logger = logging.getLogger("ai_engine.radar.sync_runner")
BriefGenerator = Callable[..., Awaitable[Any]]
SafeFetcher = Callable[..., Awaitable[FetchedDocument]]
DistilledScorerFn = Callable[..., Awaitable[Any]]
EmbeddingScorerFn = Any  # BatchEmbeddingScorer or None

# Legacy server-side reading persistence cap; transient extraction has its
# own larger limit and the browser-reading mode does not store source text.
ORIGINAL_MARKDOWN_MAX_BYTES = 256 * 1024
# Keep the transient extraction bounded by the fetch layer's default 2 MiB
# response limit, not by the smaller legacy persistence column budget.
TRANSIENT_MARKDOWN_MAX_CHARS = 2 * 1024 * 1024
# A radar detail should provide enough context for a reading decision. Keep
# this below the prompt target so a slightly terse but still useful answer is
# not discarded in favor of raw source text.
MIN_BRIEF_OUTPUT_CHARS = 160
MIN_JUDGEMENT_OUTPUT_CHARS = 30
MIN_LIMITED_SCORE_CONTENT_CHARS = 300
MIN_FULL_SCORE_CONTENT_CHARS = 1_000

# Feature flag: when false, sync behaves as Week 9 (no capture, no UI).
DEEPDIVE_ENABLED = os.environ.get("RADAR_DEEPDIVE_ENABLED", "true").lower() in (
    "1", "true", "yes", "on",
)


# Bound concurrent source runs. Candidate-level concurrency and the shared
# LLM semaphore apply additional limits inside each source.
RADAR_SOURCE_CONCURRENCY = int(os.environ.get("RADAR_SOURCE_CONCURRENCY", "5"))
RADAR_CANDIDATE_CONCURRENCY = int(
    os.environ.get("RADAR_CANDIDATE_CONCURRENCY", "3")
)
RADAR_FETCH_RETRIES = max(0, int(os.environ.get("RADAR_FETCH_RETRIES", "2")))
RADAR_FETCH_RETRY_BACKOFF_SECONDS = max(
    0.0, float(os.environ.get("RADAR_FETCH_RETRY_BACKOFF_SECONDS", "0.5"))
)
# A successful HTTP response can still be an empty page or bot-verification
# shell. Give that content one bounded retry before routing it to governance.
RADAR_CONTENT_RETRIES = max(0, int(os.environ.get("RADAR_CONTENT_RETRIES", "1")))
RADAR_CONTENT_RETRY_BACKOFF_SECONDS = max(
    0.0, float(os.environ.get("RADAR_CONTENT_RETRY_BACKOFF_SECONDS", "1.0"))
)
RADAR_SOURCE_RETRIES = max(0, int(os.environ.get("RADAR_SOURCE_RETRIES", "2")))
RADAR_SOURCE_MAX_CONSECUTIVE_FAILURES = max(
    1, int(os.environ.get("RADAR_SOURCE_MAX_CONSECUTIVE_FAILURES", "5"))
)
RADAR_SOURCE_RETRY_BACKOFF_SECONDS = max(
    0.0, float(os.environ.get("RADAR_SOURCE_RETRY_BACKOFF_SECONDS", "10"))
)
RADAR_RATE_LIMIT_RETRY_BACKOFF_SECONDS = max(
    0.0, float(os.environ.get("RADAR_RATE_LIMIT_RETRY_BACKOFF_SECONDS", "60"))
)
RADAR_ENRICHMENT_RETRIES = max(
    0, int(os.environ.get("RADAR_ENRICHMENT_RETRIES", "2"))
)
RADAR_RUN_LEASE_SECONDS = max(
    60, int(os.environ.get("RADAR_RUN_LEASE_SECONDS", "900"))
)
# Brief generation retry policy mirrors agents-radar/src/report.ts:
# HTTP 429 gets up to 3 retries with 5s/10s/20s backoff.
_BRIEF_RATE_LIMIT_RETRIES = 3
_BRIEF_RATE_LIMIT_BACKOFF = (5.0, 10.0, 20.0)

# Pages that are too short, or bot-verification shells, are not useful
# LLM brief material. Product Hunt is the common case: safe_fetch often
# lands on a Cloudflare "Just a moment..." page.
_LOW_QUALITY_MARKERS = (
    "just a moment",
    "enable javascript and cookies",
    "challenge-platform",
    "verify you are human",
    "checking your browser",
    "attention required! | cloudflare",
    "performance & security by cloudflare",
    "cf-chl-",
    "access denied",
)

_CONTENT_FETCH_FAILURE_CODE = "CONTENT_FETCH_FAILED"

# These sources provide a meaningful title/snippet in their API response.
# A blocked detail page must not turn an otherwise usable signal into a hard
# candidate failure.
_SNIPPET_FALLBACK_SOURCE_TYPES = {
    "github", "github_trending",
    "hackernews", "producthunt", "reddit", "lobsters", "devto",
    "huggingface_models", "vendor_news", "rss",
}


def _classify_original_kind(source_type: str, url: str) -> str:
    """Map (source_type, url) to a deep-dive renderer discriminator.

    Why a free-form string and not a Prisma enum: the radar daily currently
    captures ``content_origin`` (web|rss|api|manual) but we cannot tell an
    arxiv abstract from a Hacker News link from a GitHub README from those
    four values. The deep-dive renderer paths diverge widely per source type
    (zread.ai-style for repos, Lumi-style for arxiv, plain markdown for
    prose blogs) so we need a richer discriminator.
    """
    if source_type == "vendor_changelog" and urlsplit(url).fragment:
        # A page fetch drops the fragment and would replace this entry with the whole changelog.
        return "vendor_changelog_entry"
    u = (url or "").lower()
    if "arxiv.org/abs/" in u or "huggingface.co/papers/" in u or source_type in ("arxiv", "huggingface_papers"):
        return "arxiv"
    if source_type in ("github", "github_trending") or "github.com" in u:
        if _re.search(r"github\.com/[^/]+/[^/]+/issues/\d+(?:/|$)", u):
            return "github_issue"
        if _re.search(r"github\.com/[^/]+/[^/]+/pull/\d+(?:/|$)", u):
            return "github_pr"
        if "/releases/tag/" in u:
            return "github_release"
        # repo root: github.com/{owner}/{repo} (optionally trailing slash)
        # Tracked-repo digests append ?digest=YYYY-MM-DD; strip the query so
        # the deep-dive renderer still treats them as repo pages.
        if _GITHUB_REPO_RE.match(u.split("?", 1)[0]):
            return "github_repo"
        return "github_other"
    if source_type == "rss" or source_type == "devto":
        return "rss"
    return "web_share"


def _arxiv_id_from_url(url: str) -> str | None:
    """Extract a modern arXiv identifier from arXiv or HF Daily Papers URLs."""
    import re as _re

    match = _re.search(
        r"(?:arxiv\.org/(?:abs|html)/|huggingface\.co/papers/)([0-9]{4}\.[0-9]{4,5}(?:v[0-9]+)?)",
        (url or "").lower(),
    )
    return match.group(1) if match else None


def _preferred_document_urls(url: str, source_type: str) -> list[str]:
    """Prefer rendered arXiv HTML while retaining a safe source fallback."""
    arxiv_id = _arxiv_id_from_url(url)
    if not arxiv_id and source_type not in ("arxiv", "huggingface_papers"):
        return [url]
    candidates = [
        f"https://arxiv.org/html/{arxiv_id}" if arxiv_id else "",
        f"https://ar5iv.labs.arxiv.org/html/{arxiv_id}" if arxiv_id else "",
        f"https://arxiv.org/abs/{arxiv_id}" if arxiv_id else "",
        url,
    ]
    return list(dict.fromkeys(candidate for candidate in candidates if candidate))


@dataclass(slots=True, frozen=True)
class SourceRunResult:
    run_id: str
    source_id: str
    status: str
    total_fetched: int
    total_new: int
    total_skipped: int
    total_failed: int
    token_input_total: int
    token_output_total: int
    cost_usd: float
    error_code: str | None = None
    fallback_count: int = 0
    skipped_existing: int = 0
    skipped_rule_noise: int = 0
    skipped_distilled_noise: int = 0
    skipped_conflict: int = 0


@dataclass(slots=True, frozen=True)
class RadarSyncResult:
    batch_id: str
    runs: tuple[SourceRunResult, ...]
    quota_stopped: bool = False


@dataclass(slots=True, frozen=True)
class RadarPipelineResult:
    """One complete radar task: sync, scoring and enrichment."""

    sync: RadarSyncResult
    enriched_count: int
    enrichment_elapsed_ms: int
    enrichment_error: str | None = None

    @property
    def quota_stopped(self) -> bool:
        return self.sync.quota_stopped


def _host(value: str) -> str:
    return (urlsplit(value).hostname or "").lower()


_GITHUB_REPO_RE = _re.compile(r"https?://(?:www\.)?github\.com/[^/]+/[^/]+/?$")


def _cost_usd(cost: CostMetrics) -> float:
    return round(cost.cost_cents / 100.0, 6)


def _safe_error_code(exc: BaseException) -> str:
    """Map an exception raised in the source / candidate path to a contract code.

    Preserves the caller-visible root cause instead of collapsing every
    failure into ``AI_ENGINE_UNAVAILABLE``. We surface:
    - ``SafeFetchError`` codes (URL_FETCH_*, URL_REDIRECT_LIMIT) verbatim
    - ``asyncio.TimeoutError`` / ``TimeoutError`` → ``WORKER_TIMEOUT``
    - ``ValueError`` → ``VALIDATION_FAILED``
    - ``httpx.HTTPError`` → ``URL_FETCH_TIMEOUT`` (TimeoutException) or
      ``URL_FETCH_NETWORK`` (connect, TLS, protocol; security policy
      rejections are surfaced by ``SafeFetchError`` as BLOCKED)
    - ``RuntimeError`` raised by ``ingestion.sources.fetch_arxiv`` (prefix
      ``arxiv_*``) → specific codes so dashboards can split transport,
      upstream HTTP, rate-limit, and parse failures
    - anything else → ``AI_ENGINE_UNAVAILABLE`` (genuine unknown)
    """
    if isinstance(exc, SafeFetchError):
        return exc.code
    explicit_code = getattr(exc, "error_code", None)
    if isinstance(explicit_code, str) and (explicit_code in ERROR_CODES
                                         or explicit_code == "REPAIR_SUMMARY_UNAVAILABLE"):
        return explicit_code
    if isinstance(exc, socket.gaierror):
        return "URL_FETCH_DNS"
    if isinstance(exc, (asyncio.TimeoutError, TimeoutError)):
        return "WORKER_TIMEOUT"
    if isinstance(exc, ValueError):
        return "VALIDATION_FAILED"
    # A database outage is an infrastructure failure, not an LLM outage.
    # Keep it distinct so the scheduler can stop retry amplification and the
    # admin surface can point at the actual dependency.
    try:
        import psycopg
        if isinstance(exc, psycopg.OperationalError):
            return "DATABASE_UNAVAILABLE"
    except ImportError:
        pass
    # httpx errors surface from safe_fetch wrappers + the arxiv fetcher.
    # We import lazily to avoid pulling httpx into sync_runner tests.
    import httpx as _httpx

    if isinstance(exc, _httpx.HTTPStatusError):
        response = exc.response
        remaining = response.headers.get("x-ratelimit-remaining", "").strip()
        if response.status_code == 429 or (
            response.status_code == 403 and remaining == "0"
        ):
            return "UPSTREAM_RATE_LIMITED"
    if isinstance(exc, _httpx.TimeoutException):
        return "URL_FETCH_TIMEOUT"
    if isinstance(exc, (_httpx.ConnectError, _httpx.ConnectTimeout,
                        _httpx.NetworkError, _httpx.RemoteProtocolError)):
        return "URL_FETCH_NETWORK"
    if isinstance(exc, _httpx.HTTPError):
        return "URL_FETCH_NETWORK"
    # fetch_arxiv classifies its own failures with leading ``arxiv_*`` tags.
    msg = str(exc) or ""
    if msg.startswith("arxiv_"):
        tag = msg.split(":", 1)[0]
        # Translate the arxiv-specific tags to the public contract codes
        # so dashboards / alerts can group by HTTP-style semantics.
        if tag == "arxiv_timeout":
            return "WORKER_TIMEOUT"
        if tag == "arxiv_rate_limited":
            return "UPSTREAM_RATE_LIMITED"
        if tag == "arxiv_too_large":
            return "URL_FETCH_TOO_LARGE"
        if tag == "arxiv_network":
            return "URL_FETCH_NETWORK"
        if tag == "arxiv_http_error":
            return "UPSTREAM_HTTP_ERROR"
        if tag == "arxiv_decode_failed":
            return "URL_FETCH_NETWORK"
        if tag in {"arxiv_parse_failed", "arxiv_empty_response"}:
            # Body-level failures: most likely upstream schema change.
            return "VALIDATION_FAILED"
        # Unknown arxiv_* tag — fall through to default.
    return "AI_ENGINE_UNAVAILABLE"


class _BriefGenerationError(RuntimeError):
    """Preserve the adapter's public error code through candidate handling."""

    def __init__(self, error_code: str, message: str) -> None:
        super().__init__(message)
        self.error_code = error_code


def _error_domain(exc: BaseException, fallback: str = "") -> str:
    """Return a query-free host for persisted failure diagnostics."""
    if isinstance(exc, SafeFetchError) and exc.host:
        return exc.host.lower()
    try:
        request = getattr(exc, "request", None)
    except RuntimeError:
        # httpx exposes ``request`` as a property that raises when a synthetic
        # transport exception was created without attaching a request.
        request = None
    request_url = getattr(request, "url", None)
    request_host = getattr(request_url, "host", None)
    if request_host:
        return str(request_host).lower()
    return fallback.lower()


def _source_domain(source: RadarSource) -> str:
    for key in ("feedUrl", "url", "sitemapUrl", "sitemap_url"):
        value = str(source.config.get(key) or "").strip()
        if value:
            return _host(value)
    return ""


_RETRYABLE_HTTP_STATUSES = frozenset({408, 425, 429, 500, 502, 503, 504})
_RETRYABLE_ERROR_CODES = frozenset(
    {"URL_FETCH_DNS", "URL_FETCH_TIMEOUT", "UPSTREAM_RATE_LIMITED", "URL_FETCH_NETWORK"}
)


def _is_retryable_transport_error(exc: BaseException) -> bool:
    """Classify retryability by exception type / HTTP status, never by message text.

    Wrapped exceptions are followed through ``__cause__`` / ``__context__`` so a
    source adapter that re-raises with a stable prefix keeps the verdict.
    """
    import httpx as _httpx

    seen: set[int] = set()
    current: BaseException | None = exc
    while current is not None and id(current) not in seen:
        seen.add(id(current))
        if isinstance(current, UpstreamHttpError):
            return current.status in _RETRYABLE_HTTP_STATUSES or (
                current.code == "UPSTREAM_RATE_LIMITED"
            )
        if isinstance(current, SafeFetchError):
            return current.code in _RETRYABLE_ERROR_CODES
        if isinstance(current, socket.gaierror):
            return True
        if isinstance(current, _httpx.HTTPStatusError):
            response = current.response
            if response.status_code in _RETRYABLE_HTTP_STATUSES:
                return True
            if (
                response.status_code == 403
                and response.headers.get("x-ratelimit-remaining", "").strip() == "0"
            ):
                return True
            return False
        if isinstance(current, (_httpx.TimeoutException, _httpx.ConnectError,
                                _httpx.NetworkError, _httpx.RemoteProtocolError)):
            return True
        if getattr(current, "error_code", None) in _RETRYABLE_ERROR_CODES:
            return True
        current = current.__cause__ or current.__context__
    return False


def _is_retryable_source_result(result: SourceRunResult) -> bool:
    """Return whether a failed/partial source is likely to recover on retry."""
    if result.status not in {"partial", "failed"}:
        return False
    # Explicit upstream blocks are policy decisions, not transient failures.
    return result.error_code not in {
        "URL_FETCH_BLOCKED",
        "CONTENT_TYPE_REJECTED",
        "UPSTREAM_AUTH_REQUIRED",
        "WEWE_AUTH_CONFIG_INVALID",
        "MODEL_WORK_BUDGET_EXCEEDED",
        "DATABASE_UNAVAILABLE",
    }


def _retryable_latest_source_ids(
    results: list[SourceRunResult],
) -> set[str]:
    """Return retryable sources based only on each source's latest run."""
    latest: dict[str, SourceRunResult] = {}
    for result in results:
        latest[result.source_id] = result
    return {
        source_id
        for source_id, result in latest.items()
        if _is_retryable_source_result(result)
    }


def _can_use_snippet_fallback(source: RadarSource, candidate: RadarCandidate) -> bool:
    return (
        source.source_type in _SNIPPET_FALLBACK_SOURCE_TYPES
        and not (candidate.feed_snippet_from_content and not _usable_feed_excerpt(source, candidate))
        and len(candidate.snippet.strip()) >= 200
    )


def _can_use_candidate_metadata_fallback(
    source: RadarSource,
    candidate: RadarCandidate,
) -> bool:
    """Keep a source candidate when its detail page is incomplete.

    A source adapter's title/snippet is still useful evidence for a later
    retry. It must not be passed to the final relevance scorer as if it were
    the full article, but it should remain visible as a pending candidate.
    Verification shells and empty snippets stay in governance instead.
    """
    if candidate.feed_snippet_from_content and not _usable_feed_excerpt(source, candidate):
        return False
    snippet = candidate.snippet.strip()
    if len(snippet) < 20:
        return False
    lowered = snippet.lower()
    return not any(
        marker in lowered
        for marker in (
            *_LOW_QUALITY_MARKERS,
            "prove your humanity",
            "complete the challenge",
            "all rights reserved",
        )
    )


# Multiple publishers can write unrelated articles beneath these hosts, so an
# exact host match alone does not establish an original publication identity.
_SHARED_FEED_HOSTS = frozenset({
    "medium.com", "substack.com", "wordpress.com", "blogspot.com",
    "github.io", "github.com", "reddit.com", "news.ycombinator.com", "t.me",
})


def _feed_identity_host(value: str) -> str:
    try:
        parsed = urlsplit(value)
        if parsed.scheme not in {"http", "https"} or not parsed.hostname:
            return ""
        host = parsed.hostname.rstrip(".").lower()
        return host[4:] if host.startswith("www.") else host
    except ValueError:
        return ""


def _usable_feed_excerpt(source: RadarSource, candidate: RadarCandidate) -> str:
    """Return only bounded, source-supplied RSS evidence, never a challenge."""
    if source.source_type != "rss" or candidate.content_origin != "rss":
        return ""
    if not _candidate_display_title(candidate.title, source) or len(candidate.title) > 300:
        return ""
    configured_host = _feed_identity_host(str(source.config.get("feedUrl") or ""))
    article_host = _feed_identity_host(candidate.url)
    final_feed_host = candidate.feed_source_host.rstrip(".").lower()
    if final_feed_host.startswith("www."):
        final_feed_host = final_feed_host[4:]
    if (
        not configured_host or configured_host in _SHARED_FEED_HOSTS
        or configured_host != final_feed_host or configured_host != article_host
    ):
        return ""
    text = candidate.feed_excerpt.strip()[:18_000]
    if len(_clean_content(text)) < MIN_LIMITED_SCORE_CONTENT_CHARS:
        return ""
    if _is_low_quality_content(text) or _content_fetch_failure_reason(text, "rss", candidate.title):
        return ""
    return text


def _candidate_display_title(title: str, source: RadarSource) -> str:
    """Normalize the feed title identically for persistence and race checks."""
    candidate_title = _html.unescape(title or "").strip()
    if str(source.config.get("vendor") or "").lower() == "anthropic":
        candidate_title = _re.sub(r"\s*\\\s*anthropic\s*$", "", candidate_title, flags=_re.IGNORECASE).strip()
    if candidate_title.casefold() in {"untitled", "(no title)", "no title"}:
        return ""
    return candidate_title


def _feed_excerpt_allowed_after_fetch_error(exc: Exception) -> bool:
    """Never use feed fallback to evade access, safety or rate-limit failures."""
    import httpx

    seen: set[int] = set()
    current: BaseException | None = exc
    while current is not None and id(current) not in seen:
        seen.add(id(current))
        if isinstance(current, SafeFetchError):
            if current.code in {
                "URL_FETCH_BLOCKED", "CONTENT_TYPE_REJECTED", "URL_REDIRECT_LIMIT",
                "URL_FETCH_TOO_LARGE", "UPSTREAM_RATE_LIMITED", "UPSTREAM_AUTH_REQUIRED",
            }:
                return False
            if isinstance(current, UpstreamHttpError) and current.status not in {500, 502, 503, 504}:
                return False
        if isinstance(current, httpx.HTTPStatusError) and current.response.status_code in {401, 403, 429}:
            return False
        current = current.__cause__ or current.__context__
    if isinstance(exc, SourceNotFoundError):
        return True
    if isinstance(exc, UpstreamHttpError):
        return exc.status in {500, 502, 503, 504}
    return _is_retryable_transport_error(exc)


def _accepts_keyword(fn: Any, keyword: str) -> bool:
    """Maintain compatibility with injected pre-provenance scorers."""
    try:
        parameters = inspect.signature(fn).parameters
    except (TypeError, ValueError):
        return False
    return keyword in parameters or any(
        parameter.kind == inspect.Parameter.VAR_KEYWORD
        for parameter in parameters.values()
    )


def _can_use_github_repo_metadata_fallback(
    source: RadarSource,
    candidate: RadarCandidate,
) -> bool:
    """Keep GitHub repo candidates when the detail page is blocked.

    GitHub Trending already gives us a meaningful repository description,
    stars and language. A failed fetch of github.com should not discard that
    source-level signal; it should enter the candidate queue with the
    metadata clearly treated as a fallback context.
    """
    return (
        source.source_type in {"github", "github_trending"}
        and _classify_original_kind(source.source_type, candidate.url) == "github_repo"
        and _can_use_candidate_metadata_fallback(source, candidate)
    )


def _is_github_repo_candidate(
    source: RadarSource,
    candidate: RadarCandidate,
) -> bool:
    """Return whether a candidate is a repository root, not an issue/release.

    Curated repositories must receive one Distilled decision even when the
    GitHub HTML page is unavailable.  The API description and structured repo
    signals are still valid triage evidence; issue/PR/release pages are not.
    """
    return (
        source.source_type in {"github", "github_trending"}
        and _classify_original_kind(source.source_type, candidate.url) == "github_repo"
    )


def _best_content_body(
    interpretation: str,
    markdown: str,
    snippet: str,
) -> str:
    """Choose a reviewable body without hiding fetched content behind a terse brief."""
    brief = interpretation.strip()
    raw = markdown.strip()
    source_snippet = snippet.strip()
    if len(brief) >= MIN_BRIEF_OUTPUT_CHARS:
        return brief[:2000]
    if len(raw) >= 200:
        return raw[:2000]
    return (brief or raw or source_snippet)[:2000]


def _strip_reasoning_markup(value: str) -> str:
    """Remove provider reasoning markup before persisting a radar brief."""
    cleaned = str(value or "").strip()
    cleaned = _re.sub(
        r"<think[^>]*>.*?</think[^>]*>",
        "",
        cleaned,
        flags=_re.IGNORECASE | _re.DOTALL,
    )
    return _re.sub(
        r"<think[^>]*>[\s\S]*$",
        "",
        cleaned,
        flags=_re.IGNORECASE,
    ).strip()


async def _with_transport_retries(
    operation: Callable[[], Awaitable[Any]],
    *,
    run_id: str,
    source_id: str,
    domain: str,
) -> Any:
    """Retry transient source/page transport failures with bounded backoff."""
    for attempt in range(RADAR_FETCH_RETRIES + 1):
        try:
            return await operation()
        except Exception as exc:
            if attempt >= RADAR_FETCH_RETRIES or not _is_retryable_transport_error(exc):
                raise
            wait_seconds = RADAR_FETCH_RETRY_BACKOFF_SECONDS * (2 ** attempt)
            logger.warning(
                "ai-engine.radar.transport_retry",
                extra={
                    "request_id": run_id,
                    "source_id": source_id,
                    "domain": _error_domain(exc, domain),
                    "error_code": _safe_error_code(exc),
                    "error_type": type(exc).__name__,
                    "attempt": attempt + 1,
                    "wait_seconds": wait_seconds,
                },
            )
            if wait_seconds:
                await asyncio.sleep(wait_seconds)


class SourceNotFoundError(SafeFetchError):
    """A confirmed 404/410; reuse the existing upstream error contract."""


async def _fetch_document_with_content_retries(
    document_fetcher: SafeFetcher,
    *,
    url: str,
    source_type: str,
    run_id: str,
    source_id: str,
    domain: str,
) -> tuple[FetchedDocument, str]:
    """Fetch and extract a page, retrying successful-but-empty responses once."""
    last_error: Exception | None = None
    for document_url in _preferred_document_urls(url, source_type):
        for attempt in range(RADAR_CONTENT_RETRIES + 1):
            try:
                async def _fetch_checked(target: str = document_url) -> FetchedDocument:
                    doc = await document_fetcher(target)
                    if doc.status not in (404, 410):
                        # 403/429/5xx error pages are failures, not content.
                        raise_for_document_status(doc, host=domain)
                    return doc

                fetched = await _with_transport_retries(
                    _fetch_checked,
                    run_id=run_id,
                    source_id=source_id,
                    domain=domain,
                )
                if fetched.status in (404, 410):
                    raise SourceNotFoundError('UPSTREAM_HTTP_ERROR', 'Source returned HTTP 404/410', host=domain)
            except Exception as exc:
                last_error = exc
                # A rendered arXiv mirror can be unavailable for a new or
                # malformed paper; continue to arXiv HTML/abstract/original.
                break
            raw_html = fetched.content.decode("utf-8", errors="replace")
            markdown = (await run_blocking(_extract_article_content, raw_html, document_url, source_type))
            if not _is_low_quality_content(markdown) or attempt >= RADAR_CONTENT_RETRIES:
                return fetched, markdown
            wait_seconds = RADAR_CONTENT_RETRY_BACKOFF_SECONDS * (attempt + 1)
            logger.warning(
                "ai-engine.radar.content_retry",
                extra={
                    "request_id": run_id,
                    "source_id": source_id,
                    "domain": domain,
                    "attempt": attempt + 1,
                    "wait_seconds": wait_seconds,
                    "status": fetched.status,
                    "content_length": len(markdown),
                },
            )
            if wait_seconds:
                await asyncio.sleep(wait_seconds)
        if last_error is None:
            continue
    if last_error is not None:
        raise last_error
    raise RuntimeError("content retry loop exhausted")


def _format_failure_summary(
    failures: Counter[tuple[str, str, str]],
    *,
    prefix: str,
) -> str:
    """Build a compact aggregate suitable for ``radar_sync_runs.errorMessage``."""
    parts: list[str] = []
    for (error_code, error_type, domain), count in failures.most_common():
        location = f"@{domain}" if domain else ""
        parts.append(f"{error_type}/{error_code}{location} x{count}")
    return f"{prefix}: " + "; ".join(parts)


async def _create_run(pool: Any, source: RadarSource, triggered_by: str) -> str:
    run_id = str(uuid.uuid4())
    async with pool.connection() as conn:
        await conn.execute(
            'INSERT INTO "radar_sync_runs" '
            '("id", "sourceId", "triggeredBy", "status", "startedAt", "createdAt", '
            '"lockedBy", "heartbeatAt", "leaseExpiresAt") '
            "VALUES (%s, %s, %s, 'running', now(), now(), %s, now(), "
            "now() + (%s || ' seconds')::interval)",
            (
                run_id,
                source.id,
                triggered_by,
                f"radar:{run_id}",
                RADAR_RUN_LEASE_SECONDS,
            ),
        )
        await conn.commit()
    return run_id


async def _heartbeat_run(pool: Any, run_id: str) -> None:
    async with pool.connection() as conn:
        await conn.execute(
            'UPDATE "radar_sync_runs" SET "heartbeatAt" = now(), '
            '"leaseExpiresAt" = now() + (%s || \' seconds\')::interval '
            'WHERE "id" = %s AND "status" = \'running\'',
            (RADAR_RUN_LEASE_SECONDS, run_id),
        )
        await conn.commit()


async def _finish_run(
    pool: Any,
    *,
    run_id: str,
    status: str,
    total_fetched: int,
    total_new: int,
    total_skipped: int,
    total_failed: int,
    fallback_count: int,
    skipped_existing: int,
    skipped_rule_noise: int,
    skipped_distilled_noise: int,
    skipped_conflict: int,
    token_input_total: int,
    token_output_total: int,
    cost_usd: float,
    elapsed_ms: int,
    error_code: str | None,
    error_message: str | None,
) -> None:
    newly_paused: tuple[str, str] | None = None
    async with pool.connection() as conn:
        await conn.execute(
            'UPDATE "radar_sync_runs" SET "status" = %s, "totalFetched" = %s, '
            '"totalNew" = %s, "totalSkipped" = %s, "totalFailed" = %s, '
            '"tokenInputTotal" = %s, "tokenOutputTotal" = %s, "costUsd" = %s, '
            '"elapsedMs" = %s, "errorCode" = %s, "errorMessage" = %s, '
            '"fallbackCount" = %s, "skippedExisting" = %s, '
            '"skippedRuleNoise" = %s, "skippedDistilledNoise" = %s, '
            '"skippedConflict" = %s, '
            '"completedAt" = now(), "lockedBy" = NULL, "leaseExpiresAt" = NULL, '
            '"heartbeatAt" = NULL WHERE "id" = %s',
            (
                status,
                total_fetched,
                total_new,
                total_skipped,
                total_failed,
                token_input_total,
                token_output_total,
                cost_usd,
                elapsed_ms,
                error_code,
                error_message[:500] if error_message else None,
                fallback_count,
                skipped_existing,
                skipped_rule_noise,
                skipped_distilled_noise,
                skipped_conflict,
                run_id,
            ),
        )
        await conn.execute(
            'UPDATE "radar_sources" SET "lastSyncAt" = now(), "updatedAt" = now() '
            'WHERE "id" = (SELECT "sourceId" FROM "radar_sync_runs" WHERE "id" = %s)',
            (run_id,),
        )
        # Source health is deliberately stricter than candidate diagnostics.
        # A partial run with some usable candidates is not a source outage and
        # must not trip the circuit breaker because one item timed out. Only a
        # fully failed run, or a partial run that fetched nothing, increments
        # the streak. A clean run resets it and reopens an auto-paused source.
        if status == "completed":
            await conn.execute(
                'UPDATE "radar_sources" SET '
                '"consecutiveFailures" = 0, '
                '"lastErrorCode" = NULL, '
                '"lastErrorMessage" = NULL, '
                '"lastErrorAt" = NULL, '
                '"autoPausedAt" = NULL, '
                '"autoPauseReason" = NULL, '
                '"updatedAt" = now() '
                'WHERE "id" = (SELECT "sourceId" FROM "radar_sync_runs" WHERE "id" = %s)',
                (run_id,),
            )
        elif error_code and (
            status == "failed"
            or (status == "partial" and total_fetched == 0 and error_code != "AI_QUOTA_EXCEEDED")
        ):
            cursor = await conn.execute(
                'UPDATE "radar_sources" SET '
                '"consecutiveFailures" = "consecutiveFailures" + 1, '
                '"lastErrorCode" = %s, '
                '"lastErrorMessage" = %s, '
                '"lastErrorAt" = now(), '
                '"autoPausedAt" = CASE WHEN "consecutiveFailures" + 1 >= '
                f'{RADAR_SOURCE_MAX_CONSECUTIVE_FAILURES} THEN COALESCE("autoPausedAt", now()) '
                'ELSE "autoPausedAt" END, '
                '"autoPauseReason" = CASE WHEN "consecutiveFailures" + 1 >= '
                f'{RADAR_SOURCE_MAX_CONSECUTIVE_FAILURES} THEN COALESCE("autoPauseReason", %s) '
                'ELSE "autoPauseReason" END, '
                '"updatedAt" = now() '
                'WHERE "id" = (SELECT "sourceId" FROM "radar_sync_runs" WHERE "id" = %s) '
                'RETURNING "name", "consecutiveFailures"',
                (
                    error_code,
                    error_message[:500] if error_message else None,
                    error_message[:500] if error_message else error_code,
                    run_id,
                ),
            )
            pause_row = await cursor.fetchone()
            if pause_row and int(pause_row["consecutiveFailures"]) >= RADAR_SOURCE_MAX_CONSECUTIVE_FAILURES:
                # Alerts from the threshold onward. A source re-enabled without a
                # counter reset would otherwise never alert again; repeats are
                # limited by the admin alert dedup window.
                newly_paused = (str(pause_row["name"]), error_code)
        elif error_code and status == "partial":
            # Preserve the last observed candidate-level error for diagnosis,
            # but do not change the source-level failure streak.
            await conn.execute(
                'UPDATE "radar_sources" SET '
                '"lastErrorCode" = %s, "lastErrorMessage" = %s, '
                '"lastErrorAt" = now(), "updatedAt" = now() '
                'WHERE "id" = (SELECT "sourceId" FROM "radar_sync_runs" WHERE "id" = %s)',
                (error_code, error_message[:500] if error_message else None, run_id),
            )
        await conn.commit()
    if newly_paused is not None:
        source_name, last_code = newly_paused
        emit_admin_alert(
            f"radar.auto_paused:{source_name}",
            "雷达来源已自动暂停",
            [
                f"来源 {source_name} 连续失败 {RADAR_SOURCE_MAX_CONSECUTIVE_FAILURES} 次，已暂停自动同步。",
                f"最近错误码：{last_code}",
                f"运行：{run_id}",
            ],
        )


def _truncate_utf8(text: str, max_bytes: int) -> str:
    """Cut ``text`` to at most ``max_bytes`` UTF-8 bytes on a character boundary."""
    encoded = text.encode("utf-8")
    if len(encoded) <= max_bytes:
        return text
    return encoded[:max_bytes].decode("utf-8", errors="ignore")


def _stored_original(markdown: str) -> tuple[str, int, str]:
    """Return (stored_text, byte_length, sha256) describing what is actually stored."""
    stored = _truncate_utf8(markdown, ORIGINAL_MARKDOWN_MAX_BYTES)
    raw = stored.encode("utf-8")
    return stored, len(raw), hashlib.sha256(raw).hexdigest()


async def _existing_candidate(
    pool: Any, canonical_url: str, *, legacy_page_url: str | None = None,
    legacy_entry_url: str | None = None,
) -> dict[str, Any] | None:
    async with pool.connection() as conn:
        fields = 'id,status,tags' if browser_reading_mode_enabled() else 'id,status,body,"originalMarkdown",tags'
        query = f'SELECT {fields} FROM "summaries" WHERE "canonicalUrl" = %s'
        params: tuple[str, ...] = (canonical_url,)
        if legacy_page_url and legacy_entry_url:
            query += ' OR ("canonicalUrl" = %s AND "url" = %s)'
            params += (legacy_page_url, legacy_entry_url)
        row = await (
            await conn.execute(query + ' LIMIT 1', params)
        ).fetchone()
    return dict(row) if row else None


async def _prefetch_browser_candidates(pool: Any, source: RadarSource, candidates: list[RadarCandidate]) -> dict[str, dict[str, Any]]:
    """Positive-only metadata cache, including archived tombstones.

    Misses still use the fresh narrow lookup. No body/Markdown is read and a
    concurrent deletion can only defer this discovery, never resurrect a row.
    """
    urls: set[str] = set()
    for candidate in candidates:
        try:
            urls.add(normalize_candidate(candidate, source_type=source.source_type).canonical_url)
            if source.source_type == "vendor_changelog" and urlsplit(candidate.url).fragment:
                urls.add(canonicalize_url(candidate.url))
        except ValueError:
            continue  # Existing per-candidate error/diagnostic handling owns this.
    result: dict[str, dict[str, Any]] = {}
    ordered = sorted(urls)
    async with pool.connection() as connection:
        for offset in range(0, len(ordered), 200):
            rows = await (await connection.execute(
                'SELECT "id", "status", "tags", "url", "canonicalUrl" FROM "summaries" WHERE "canonicalUrl"=ANY(%s)',
                (ordered[offset:offset+200],),
            )).fetchall()
            result.update((str(row['canonicalUrl']), dict(row)) for row in rows)
    return result


def _needs_content_retry(row: dict[str, Any]) -> bool:
    content = str(row.get("originalMarkdown") or row.get("body") or "")
    return _is_low_quality_content(content)


async def _retry_existing_summary_content(
    pool: Any,
    *,
    summary_id: str,
    candidate: RadarCandidate,
    canonical_url: str,
    source: RadarSource,
    run_id: str,
    document_fetcher: SafeFetcher,
    generate_brief: BriefGenerator,
    adapter: ResearchEngineAdapter,
    timeout_seconds: float,
) -> bool:
    """Replace a bot-check placeholder when a later fetch gets real content."""
    try:
        fetched, markdown = await _fetch_document_with_content_retries(
            document_fetcher,
            url=candidate.url,
            source_type=source.source_type,
            run_id=run_id,
            source_id=source.id,
            domain=_host(candidate.url),
        )
    except Exception:
        return False
    if _is_low_quality_content(markdown):
        return False
    interpretation = ""
    try:
        brief = await _generate_brief_with_retry(
            generate_brief,
            adapter,
            {"title": candidate.title, "snippet": markdown},
            canonical_url,
            timeout_seconds=timeout_seconds,
        )
        if brief.status == AI_JOB_STATUS["SUCCEEDED"] and brief.output_text:
            interpretation = _strip_reasoning_markup(brief.output_text)[:2000]
    except Exception:
        pass
    body = _best_content_body(interpretation, markdown, candidate.snippet)
    stored_markdown, stored_bytes, stored_sha256 = _stored_original(markdown)
    async with pool.connection() as conn:
        await conn.execute(
            'UPDATE "summaries" SET "title" = %s, "body" = %s, '
            '"interpretation" = %s, "originalMarkdown" = %s, '
            '"originalFetchedAt" = now(), "originalBytes" = %s, '
            '"originalSha256" = %s, "summaryDate" = CURRENT_DATE, '
            '"publishedAt" = %s, "syncRunId" = %s, '
            f'{enrichment_review_reset_assignments()}, '
            '"updatedAt" = now() '
            'WHERE "id" = %s',
            (
                candidate.title[:300], body, interpretation or None,
                stored_markdown, stored_bytes, stored_sha256,
                candidate.published_at or datetime.now(timezone.utc),
                run_id, summary_id,
            ),
        )
        await conn.commit()
    return True


async def _noise_has_references(pool: Any, canonical_url: str) -> bool:
    # Research/chat URLs and manually pinned repositories can predate a radar
    # row. Preserve those discoveries even if their initial score is noise.
    from ai_engine.radar.governance import protected_ids

    async with pool.connection() as conn:
        return bool(await protected_ids(conn, [{'id': str(uuid.uuid5(uuid.NAMESPACE_URL, canonical_url)),
                                                 'canonicalUrl': canonical_url}], stop_after_first=True))


async def _source_excerpt_noise_pending(
    pool: Any, source: RadarSource, candidate: RadarCandidate, canonical_url: str,
) -> bool:
    """Avoid repeat model calls while a limited-evidence verdict is unresolved.

    The original is fetched on every eligible source run before this check, so
    an accessible original can still be assessed. Matching includes publication
    identity to avoid blocking new content at a reused URL.
    """
    async with pool.connection() as conn:
        row = await (await conn.execute(
            'SELECT id FROM radar_sync_diagnostics WHERE "sourceId"=%s '
            'AND "canonicalUrl"=%s AND "reasonCode"=\'SOURCE_EXCERPT_NOISE_PENDING\' '
            "AND status='pending' AND \"distilledScore\"->>'publicationIdentity'=%s LIMIT 1",
            (source.id, canonical_url[:2048], publication_identity(candidate.title, candidate.published_at)),
        )).fetchone()
    return row is not None


async def _record_sync_diagnostic(
    pool: Any,
    *,
    source: RadarSource,
    run_id: str,
    candidate: RadarCandidate,
    canonical_url: str,
    kind: str,
    reason_code: str,
    reason_message: str | None = None,
    error_type: str | None = None,
    error_domain: str | None = None,
    distilled: Any | None = None,
    body: str | None = None,
    markdown: str | None = None,
    feed_excerpt_fallback: bool = False,
) -> None:
    """Persist a reviewable record for candidates that never become summaries."""
    redact_feed_excerpt = feed_excerpt_fallback or candidate.feed_snippet_from_content or bool(
        candidate.feed_excerpt and markdown == candidate.feed_excerpt.strip()[:18_000]
    )
    if redact_feed_excerpt:
        # Feed evidence is deliberately transient in *both* reader modes.
        # Diagnostics store a short metadata field only, never this content.
        markdown = None
        body = ""
    original_markdown = None
    original_kind = None
    if markdown and DEEPDIVE_ENABLED and not browser_reading_mode_enabled():
        original_kind = _classify_original_kind(source.source_type, candidate.url)
        original_markdown = _truncate_utf8(markdown, ORIGINAL_MARKDOWN_MAX_BYTES)
    distilled_payload = None
    distilled_tier = None
    if distilled is not None and not getattr(distilled, "is_default", False):
        distilled_payload = json.dumps(distilled.to_dict(), ensure_ascii=False)
        distilled_tier = getattr(distilled, "tier", None)
    elif reason_code in {"SOURCE_FEED_EXCERPT", "SOURCE_EXCERPT_NOISE_PENDING"}:
        # A publication identity is a deduplication token, not an accepted
        # score and not a confirmed-noise disposition.
        distilled_payload = json.dumps({
            "publicationIdentity": publication_identity(candidate.title, candidate.published_at)
        })
    diagnostic_body = "" if redact_feed_excerpt else (
        (candidate.snippet or "")[:2000]
        if browser_reading_mode_enabled()
        else (body if body is not None else candidate.snippet or "")[:64_000]
    )
    diagnostic_tags = list(candidate.tags)
    if browser_reading_mode_enabled() and "external_reading" not in diagnostic_tags:
        diagnostic_tags.append("external_reading")
    try:
        async with pool.connection() as conn:
            if reason_code in {"SOURCE_FEED_EXCERPT", "SOURCE_EXCERPT_NOISE_PENDING"}:
                await lock_excerpt_publication(conn, source.id, canonical_url[:2048],
                                               candidate.title, candidate.published_at)
                if await excerpt_publication_decided(conn, source.id, canonical_url[:2048],
                                                     candidate.title, candidate.published_at,
                                                     _candidate_display_title(candidate.title, source)):
                    await conn.commit()
                    return
                await close_excerpt_pending(conn, source.id, canonical_url[:2048],
                                            candidate.title, candidate.published_at, reason_code)
            else:
                await retire_duplicate_pending(conn, source.id, canonical_url[:2048], reason_code,
                                               kind, original_markdown, diagnostic_body)
            await conn.execute(
                'INSERT INTO "radar_sync_diagnostics" '
                '("id", "runId", "sourceId", "kind", "title", "url", '
                '"canonicalUrl", "body", "originalMarkdown", "originalKind", '
                '"contentOrigin", "publishedAt", "tags", "reasonCode", '
                '"reasonMessage", "errorType", "errorDomain", "distilledScore", '
                '"distilledTier", "createdAt", "updatedAt") '
                "VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, "
                "%s::text[], %s, %s, %s, %s, %s::jsonb, %s, now(), now())",
                (
                    str(uuid.uuid4()),
                    run_id,
                    source.id,
                    kind,
                    (candidate.title or "Untitled")[:300],
                    candidate.url[:2048],
                    canonical_url[:2048],
                    diagnostic_body,
                    original_markdown,
                    original_kind,
                    candidate.content_origin,
                    candidate.published_at,
                    diagnostic_tags,
                    reason_code,
                    (reason_message or "")[:500] or None,
                    error_type,
                    error_domain,
                    distilled_payload,
                    distilled_tier,
                ),
            )
            await conn.commit()
    except Exception:
        if reason_code in {"SOURCE_FEED_EXCERPT", "SOURCE_EXCERPT_NOISE_PENDING"}:
            raise
        # Diagnostics must never turn a source-level skip into a source failure.
        logger.warning(
            "ai-engine.radar.diagnostic_write_failed",
            extra={"request_id": run_id, "source_id": source.id, "kind": kind},
        )


async def _insert_candidate(
    pool: Any,
    *,
    candidate: RadarCandidate,
    canonical_url: str,
    stored_url: str | None = None,
    original_kind_override: str | None = None,
    fetched: FetchedDocument,
    markdown: str,
    interpretation: str,
    source: RadarSource,
    run_id: str,
    score: Any,
    cost: CostMetrics,
    extra_tags: tuple[str, ...] = (),
    distilled: Any | None = None,
    limited_score: bool = False,
    metadata_only_fallback: bool = False,
    feed_excerpt_fallback: bool = False,
) -> bool:
    stored_url = stored_url or candidate.url
    candidate_title = _candidate_display_title(candidate.title, source)
    title = candidate_title or _infer_title(fetched, markdown)

    merged_tags = list(candidate.tags) + list(extra_tags)
    external_reading = browser_reading_mode_enabled()
    if not external_reading and _is_fetch_failure_shell(
        markdown,
        source_type=source.source_type,
        url=stored_url,
    ):
        merged_tags.append("fetch_failed_shell")
    # HN-aggregator / Reddit-news stubs are a known source of fetch-partial
    # noise (the upstream article is paywalled). Tag them here so the scorer
    # and admin queue can short-circuit to the noise tier without a brief LLM
    # call, and ops can drop them in bulk via tag filter.
    if _is_paywall_stub(markdown):
        merged_tags.append("paywall_stub")
    persisted_distilled = (
        distilled if distilled is not None and not distilled.is_default else None
    )
    durable_enrichment_status = None if browser_reading_mode_enabled() else initial_enrichment_status(
        persisted_distilled.tier if persisted_distilled is not None else None
    )
    scored_target_tier = (
        persisted_distilled.tier if persisted_distilled is not None else None
    )
    deliverable_tier = effective_tier(
        scored_target_tier,
        enrichment_ready=False,
        external_reading=browser_reading_mode_enabled(),
    )
    if persisted_distilled is not None:
        if deliverable_tier:
            merged_tags.append(f"tier_{deliverable_tier}")
        if persisted_distilled.veto:
            merged_tags.append(f"veto_{persisted_distilled.veto}")
        if persisted_distilled.risk_flag:
            merged_tags.append(f"risk_{persisted_distilled.risk_flag}")
        if persisted_distilled.suspected_repost:
            merged_tags.append("risk_suspected_repost")
        merged_tags.append(f"profile_{persisted_distilled.profile_id}")
    # Prefer a substantive AI brief, but never hide a fetched article behind a
    # terse one-line model response when the configured mode caches originals.
    body = (
        (interpretation or candidate.title).strip()[:2000]
        if external_reading
        else (interpretation or candidate.title).strip()[:2000]
        if feed_excerpt_fallback
        else _best_content_body(
            interpretation, markdown, candidate.snippet
        )
    )
    content_sha256 = hashlib.sha256(markdown.encode("utf-8")).hexdigest()
    published_at = candidate.published_at

    # Phase 0 deep-dive: persist original markdown + classifier metadata.
    # 64KB cap keeps the Postgres row under TOAST threshold and the chat
    # seed snapshot (50KB cap) safely bounded. Skipped entirely when the
    # feature flag is off (Week 9 parity).
    original_markdown: str | None = None
    original_kind: str | None = None
    original_bytes: int | None = None
    original_sha256: str | None = None
    if DEEPDIVE_ENABLED:
        # ``originalKind`` describes the shape of the source (repository,
        # paper, issue, article).  It is not a cache marker: browser reading
        # mode only decides whether the full text stays on this side, so the
        # kind must still be recorded or the platform cannot tell a
        # repository from a web page and hides repository-only entry points.
        original_kind = (
            original_kind_override
            or _classify_original_kind(source.source_type, stored_url)
        )
        if not browser_reading_mode_enabled() and not feed_excerpt_fallback:
            # Truncate on a UTF-8 boundary and describe exactly what is stored.
            original_markdown, original_bytes, original_sha256 = _stored_original(markdown)

    async with pool.connection() as conn:
        async with conn.transaction():
            if not metadata_only_fallback and not feed_excerpt_fallback and persisted_distilled is not None:
                await lock_excerpt_publication(conn, source.id, canonical_url[:2048],
                                               candidate.title, candidate.published_at)
            row = await (
                await conn.execute(
                    'INSERT INTO "summaries" '
                    '("id", "title", "body", "url", "canonicalUrl", "source", '
                    '"contentOrigin", "summaryDate", "publishedAt", "contentSha256", '
                    '"ingestionTokenCount", "tags", "status", "relevanceScore", '
                    '"timelinessScore", "sourceQualityScore", "scoreVersion", '
                    '"scoreReason", "distilledScore", "distilledTotal", "distilledTier", '
                    '"distilledTargetTier", '
                    '"distilledProfile", "interpretation", "syncRunId", '
                    '"originalMarkdown", "originalKind", "originalFetchedAt", '
                    '"originalBytes", "originalSha256", '
                    '"createdAt", "updatedAt", "enrichmentStatus", '
                    '"enrichmentNextRetryAt") '
                    "VALUES (%s, %s, %s, %s, %s, 'daily', %s, %s, %s, %s, %s, %s::text[], "
                    "'candidate', %s, %s, %s, %s, %s, %s::jsonb, %s, %s, %s, %s, %s, %s, %s, "
                    "%s, CASE WHEN %s THEN now() ELSE NULL END, %s, %s, now(), now(), %s, "
                    "CASE WHEN %s = 'pending' THEN now() ELSE NULL END) "
                    'ON CONFLICT ("canonicalUrl") DO NOTHING RETURNING "id"',
                    (
                        str(uuid.uuid4()),
                        title[:300],
                        body,
                        stored_url[:2048],
                        canonical_url,
                        candidate.content_origin,
                        date.today(),
                        published_at,
                        content_sha256,
                        cost.token_input_total + cost.token_output_total,
                        merged_tags,
                        score.relevance,
                        score.timeliness,
                        score.source_quality,
                        score.version,
                        _build_score_reason(
                            score,
                            persisted_distilled,
                            limited_score=limited_score,
                            markdown=markdown,
                            source_type=source.source_type,
                            url=stored_url,
                            external_reading=external_reading,
                            metadata_only_fallback=metadata_only_fallback,
                            feed_excerpt_fallback=feed_excerpt_fallback,
                        ),
                        (
                            json.dumps(persisted_distilled.to_dict(), ensure_ascii=False)
                            if persisted_distilled is not None
                            else None
                        ),
                        (
                            persisted_distilled.tier_score
                            if persisted_distilled is not None
                            and persisted_distilled.tier_score is not None
                            else persisted_distilled.total
                            if persisted_distilled is not None
                            else None
                        ),
                        deliverable_tier,
                        scored_target_tier
                        if scored_target_tier in {"collection", "deep_read"}
                        else None,
                        persisted_distilled.profile if persisted_distilled is not None else None,
                        interpretation[:2000],
                        run_id,
                        original_markdown,
                        original_kind,
                        original_markdown is not None,
                        original_bytes,
                        original_sha256,
                        durable_enrichment_status,
                        durable_enrichment_status,
                    ),
                )
            ).fetchone()
            if row is not None:
                await close_scored_pending(conn, str(dict(row)["id"]))
                if not metadata_only_fallback and not feed_excerpt_fallback and persisted_distilled is not None:
                    # Only a newly fetched original with the same source and
                    # publication identity resolves an old excerpt verdict.
                    for reason in ("SOURCE_FEED_EXCERPT", "SOURCE_EXCERPT_NOISE_PENDING"):
                        await close_excerpt_pending(conn, source.id, canonical_url[:2048],
                                                    candidate.title, candidate.published_at, reason)
    return row is not None


def _build_score_reason(
    score: Any,
    distilled: Any | None,
    *,
    limited_score: bool = False,
    markdown: str = "",
    source_type: str | None = None,
    url: str | None = None,
    external_reading: bool = False,
    metadata_only_fallback: bool = False,
    feed_excerpt_fallback: bool = False,
) -> str:
    """Return the reason for the score that the UI actually displays."""
    reason = ""
    if distilled is not None and not distilled.is_default:
        from ai_engine.radar.distilled_scorer import build_distilled_score_reason

        reason = build_distilled_score_reason(distilled)
    else:
        reason = str(score.reason or "")[:500]
    if feed_excerpt_fallback and distilled is not None:
        reason = (
            "RSS 来源片段初筛：未核实完整原文，评分仅供发现排序；请打开原文复核。"
            + reason
        )[:500]
    elif metadata_only_fallback and distilled is not None:
        reason = (
            "来源摘要初筛：本次仅依据来源摘要或有限证据，评分仅供发现排序；请打开原文复核。"
            + reason
        )[:500]
    elif limited_score and external_reading and distilled is not None:
        reason = (
            "原文可用内容较短，评分仅供初筛；请打开原文复核。"
            + reason
        )[:500]
    elif limited_score and distilled is not None:
        reason = (
            "低置信度初筛：正文不足1000字符，仅用于排序和是否值得继续抓取。"
            + reason
        )[:500]
    shell_label = None if external_reading else _shell_content_label(
        markdown,
        source_type=source_type,
        url=url,
    )
    if shell_label:
        reason = (
            "抓取失败: "
            + shell_label
            + " | "
            + (reason or "")
        )[:500]
    return reason


_NAV_NOISE_PATTERNS = [
    "Skip to main content", "Skip to content", "Log in", "Sign in",
    "Try ChatGPT", "Try ChatGPT (opens in a new window)",
    "Navigation menu", "Search", "Create account", "Close",
    "Add reaction", "Like Unicorn", "Jump to Comments",
    "Powered by Algolia", "Back to Articles",
]


def _clean_content(text: str, min_len: int = 200) -> str:
    """Remove navigation noise. Returns empty string if too short after cleaning."""
    if not text or len(text) < min_len:
        return ""
    cleaned = text
    for pattern in _NAV_NOISE_PATTERNS:
        cleaned = cleaned.replace(pattern, "")
    import re as _re
    cleaned = _re.sub(r"\s+", " ", cleaned).strip()
    if len(cleaned) < min_len:
        return ""
    return cleaned


def _github_repo_signals(candidate: RadarCandidate, markdown: str) -> dict[str, Any]:
    """Combine source metadata with cheap, auditable README evidence."""
    signals = dict(candidate.repo_signals)
    if not signals and not markdown:
        return {}
    text = markdown or ""
    lowered = text.lower()
    inferred = {
        "readmeChars": len(text),
        "technicalDensity": round(
            sum(1 for token in (
                "tree-sitter", "mcp", "api", "benchmark", "test", "ci",
                "github action", "docker", "deploy", "latency", "token",
            ) if token in lowered) / max(1, len(text) / 1000),
            4,
        ),
        "hasBenchmark": bool(_re.search(r"benchmark|evaluation|\beval\b|performance|latency", lowered)),
        "hasCiAction": bool(_re.search(r"github action|github/workflows|ci/cd|continuous integration", lowered)),
        "hasTests": bool(_re.search(r"\btests?\b|pytest|unit test|test suite", lowered)),
        "hasArchitecture": bool(_re.search(r"architecture|tree-sitter|ast|graph|pipeline|incremental", lowered)),
    }
    for key, value in inferred.items():
        if isinstance(value, bool):
            signals[key] = bool(signals.get(key)) or value
        elif key not in signals:
            signals[key] = value
    return signals


def _is_low_quality_content(text: str) -> bool:
    """Detect content too short to summarize or blocked by a bot check.

    When this returns True the sync runner skips the brief LLM entirely
    and stores the raw snippet instead, so Cloudflare/verification pages
    never get a hallucinated interpretation.
    """
    if not text or len(text.strip()) < 200:
        return True
    lowered = text.lower()
    return any(marker in lowered for marker in _LOW_QUALITY_MARKERS)


# HN-aggregator / Reddit-news paywall stubs land in our fetcher as a one-line
# string like "HN submission | 46 points | 8 comments" because the upstream
# article (NYT / Economist / Gates Notes) is behind a paywall. Tagging them
# `paywall_stub` lets ops spot them in candidate queues and lets the scorer
# short-circuit to the noise tier before spending a brief LLM call.
_PAYWALL_STUB_PATTERN = _re.compile(
    r"^(?:hn\s+submission|reddit\s+homepage)\s*\|\s*\d+\s*points?\s*\|\s*\d+\s*comments?\s*$",
    _re.IGNORECASE,
)


def _is_paywall_stub(text: str | None) -> bool:
    """Return True for one-line aggregator stubs whose real article is paywalled."""
    if not text:
        return False
    return bool(_PAYWALL_STUB_PATTERN.match(text.strip()))


def _scoreability(content: str) -> str | None:
    """Classify content before scoring.

    ``limited`` is useful for abstracts and short release notes: it may be
    enough for triage, but is not equivalent to a full article. ``full`` is
    the 1,000-character quality gate. Shells and very short captures remain
    unscorable.
    """
    stripped = content.strip()
    if len(stripped) < MIN_LIMITED_SCORE_CONTENT_CHARS:
        return None
    if (
        _is_low_quality_content(stripped[:2_000])
        and len(stripped) < MIN_FULL_SCORE_CONTENT_CHARS
    ):
        return None
    return (
        "full"
        if len(stripped) >= MIN_FULL_SCORE_CONTENT_CHARS
        else "limited"
    )


def _shell_content_label(
    text: str,
    *,
    source_type: str | None = None,
    url: str | None = None,
) -> str | None:
    """Classify a fetched page as a known fetch-failure shell.

    Returns a short Chinese label suitable for prefixing ``scoreReason`` so
    the UI can distinguish "real noise" from "fetch failure noise". Returns
    ``None`` when the text does not match a known shell pattern.

    GitHub READMEs are real content even when they mention sponsor or
    promotional phrases, so the shell heuristic does not apply to them.
    """
    lowered = (text or "").lower()
    if not lowered:
        return None
    if (
        (source_type or "").startswith("github")
        or (url or "").find("github.com/") >= 0
    ):
        return None
    if any(
        marker in lowered
        for marker in (
            "prove your humanity",
            "verifying your browser",
            "complete the check below",
            "just a moment",
            "enable javascript and cookies",
            "attention required! | cloudflare",
            "are you a robot",
        )
    ):
        return "反爬验证页"
    if any(
        marker in lowered
        for marker in (
            "mark by airtop",
            "vibe automation for marketers",
            "wispr flow",
        )
    ):
        return "推广/重定向页"
    if "article url:" in lowered and "comments url:" in lowered:
        return "仅拿到评论壳"
    if any(
        marker in lowered
        for marker in (
            "未找到页面",
            "404 not found",
            "page not found",
        )
    ):
        return "源站 404"
    if "lobste.rs score:" in lowered:
        return "只有 Lobsters 评分壳"
    return None


def _is_fetch_failure_shell(
    text: str,
    *,
    source_type: str | None = None,
    url: str | None = None,
) -> bool:
    return (
        _shell_content_label(text, source_type=source_type, url=url)
        is not None
    )


def _content_fetch_failure_reason(
    text: str,
    source_type: str,
    title: str = "",
) -> str | None:
    """Identify a fetched page shell, not a genuinely short article."""
    normalized = " ".join((text or "").split())
    lowered = normalized.lower()
    if not normalized:
        return None
    if "prove your humanity" in lowered or "complete the challenge" in lowered:
        return "bot_challenge"
    if source_type == "reddit" and lowered in {
        "reddit",
        "reddit - prove your humanity",
    }:
        return "reddit_empty_detail"
    if (
        "enable javascript and cookies to continue" in lowered
        or "checking your browser before accessing" in lowered
        or "attention required! | cloudflare" in lowered
        or "performance & security by cloudflare" in lowered
        or "challenge-platform" in lowered
        or "cf-chl-" in lowered
    ):
        return "javascript_or_cloudflare_challenge"
    if source_type == "producthunt" and len(normalized) < 800 and "promoted" in lowered:
        title_tokens = {
            token.lower()
            for token in _re.findall(r"[A-Za-z0-9]{4,}", title or "")
        }
        if title_tokens and not any(token in lowered for token in title_tokens):
            return "producthunt_wrong_page_shell"
    return None


def _is_rate_limited_brief(brief: Any | None = None, exc: BaseException | None = None) -> bool:
    if exc is not None:
        text = str(exc)
    else:
        text = " ".join(
            str(getattr(brief, key, "") or "")
            for key in ("error_code", "error_message")
        )
    lowered = text.lower()
    return (
        "429" in lowered
        or "too many requests" in lowered
        or "rate limit" in lowered
        or "ratelimit" in lowered
    )


_QUOTA_EXHAUSTED_CODE = "AI_QUOTA_EXCEEDED"
_MODEL_QUOTA_STOPPED_CODE = "MODEL_QUOTA_STOPPED"
_MODEL_QUOTA_STOPPED_MESSAGE = "模型额度已耗尽，本轮停止后续模型调用；该条目未处理，下一轮自动重试。"


class _ModelQuotaCircuit:
    """Run-wide stop switch for account-level model quota exhaustion.

    A transient rate limit is retried by the LLM client. An exhausted allowance
    will not recover inside the run, so once tripped every remaining candidate
    is deferred instead of spending more failing calls.
    """

    def __init__(self) -> None:
        self.tripped = False

    def trip(self) -> None:
        self.tripped = True


def _is_quota_exhausted_brief(
    *,
    brief: Any | None = None,
    exc: BaseException | None = None,
) -> bool:
    if exc is not None:
        if getattr(exc, "error_code", None) == _QUOTA_EXHAUSTED_CODE:
            return True
        return is_quota_exhausted_error(exc)
    return getattr(brief, "error_code", None) == _QUOTA_EXHAUSTED_CODE


async def _generate_brief_with_retry(
    generate_brief: BriefGenerator,
    adapter: ResearchEngineAdapter,
    item: dict[str, Any],
    canonical_url: str,
    *,
    timeout_seconds: float,
    context_max_chars: int | None = None,
) -> Any:
    """Retry transient failures within one shared generation deadline."""
    last: Any = None
    deadline = time.monotonic() + timeout_seconds
    for attempt in range(_BRIEF_RATE_LIMIT_RETRIES + 1):
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            break
        delay = (
            _BRIEF_RATE_LIMIT_BACKOFF[attempt]
            if attempt < len(_BRIEF_RATE_LIMIT_BACKOFF)
            else 0.0
        )
        try:
            brief = await generate_brief(
                adapter,
                item,
                canonical_url,
                timeout_seconds=remaining,
                context_max_chars=context_max_chars,
            )
            if getattr(brief, "error_code", None) == WorkBudgetExceeded.error_code:
                raise WorkBudgetExceeded("radar", getattr(brief, "error_message", None))
            if (brief.status == AI_JOB_STATUS["SUCCEEDED"] and brief.output_text
                    and is_unavailable_brief(_strip_reasoning_markup(brief.output_text))):
                raise _BriefGenerationError(
                    "REPAIR_SUMMARY_UNAVAILABLE",
                    "摘要模型只返回了来源不可用或仅凭标题推断的说明，未生成有效摘要",
                )
            if brief.status == AI_JOB_STATUS["FAILED"] and _is_retryable_brief_failure(brief=brief):
                last = brief
                if delay <= 0 or deadline - time.monotonic() <= delay:
                    break
                logger.info(
                    "ai-engine.radar.brief_retry",
                    extra={"attempt": attempt + 1, "delay_s": delay},
                )
                await asyncio.sleep(delay)
                continue
            return brief
        except Exception as exc:
            last = exc
            if _is_retryable_brief_failure(exc=exc):
                if delay <= 0 or deadline - time.monotonic() <= delay:
                    break
                logger.info(
                    "ai-engine.radar.brief_retry",
                    extra={"attempt": attempt + 1, "delay_s": delay},
                )
                await asyncio.sleep(delay)
                continue
            raise
    if isinstance(last, BaseException):
        raise last
    if last is None:
        raise _BriefGenerationError("WORKER_TIMEOUT", "Radar brief generation deadline exhausted")
    return last


async def _generate_brief_direct(
    item: dict[str, Any],
    *,
    timeout_seconds: float,
) -> AdapterStatus:
    """Generate one radar brief through the shared LLM client.

    Browser/manual sources already contain a source snapshot, so this path does
    not submit another adapter job or poll for status. The prompt and typed
    brief contract are shared with DirectResearchAdapter.summary_brief.
    """
    from ai_engine.adapters.brief import generate_summary_brief

    brief = await generate_summary_brief(
        title=str(item.get("title") or "Untitled"),
        context=str(item.get("snippet") or ""),
        brief_kind=(
            str(item["brief_kind"])
            if isinstance(item.get("brief_kind"), str)
            else None
        ),
        context_is_source_excerpt=item.get("context_is_source_excerpt") is True,
        context_is_evidence=item.get("context_is_evidence") is True,
        reuse_context=item.get("reuse_context") is True,
        timeout_seconds=timeout_seconds,
        request_id=str(item.get("request_id") or "") or None,
    )
    return AdapterStatus(
        job_id=str(item.get("canonical_url") or "radar-brief"),
        status=cast(Any, AI_JOB_STATUS["SUCCEEDED"]),
        current_step="write",
        attempts=1,
        sources=(),
        output_text=brief.text,
        cost=CostMetrics(
            brief.input_tokens,
            brief.output_tokens,
            0,
            0,
        ),
    )


def _is_retryable_brief_failure(
    *,
    brief: Any | None = None,
    exc: BaseException | None = None,
) -> bool:
    if _is_quota_exhausted_brief(brief=brief, exc=exc):
        return False
    text = str(exc) if exc is not None else " ".join(
        str(getattr(brief, key, "") or "")
        for key in ("error_code", "error_message")
    )
    lowered = text.lower()
    if "llm input budget exceeded" in lowered:
        return False
    return _is_rate_limited_brief(brief=brief, exc=exc) or any(
        marker in lowered
        for marker in (
            "ai_engine_unavailable",
            "worker_timeout",
            "upstream_status_502",
            "upstream_status_503",
            "internalservererror",
            "apitimeout",
            "proxy_error",
        )
    )


def _strip_html_tags(html: str) -> str:
    """Strip HTML tags and collapse whitespace."""
    import re as _re
    text = _re.sub(r"<script[^>]*>.*?</script>", " ", html, flags=_re.DOTALL)
    text = _re.sub(r"<style[^>]*>.*?</style>", " ", text, flags=_re.DOTALL)
    text = _re.sub(r"<nav[^>]*>.*?</nav>", " ", text, flags=_re.DOTALL)
    text = _re.sub(r"<footer[^>]*>.*?</footer>", " ", text, flags=_re.DOTALL)
    text = _re.sub(r"<header[^>]*>.*?</header>", " ", text, flags=_re.DOTALL)
    text = _re.sub(r"<aside[^>]*>.*?</aside>", " ", text, flags=_re.DOTALL)
    text = _re.sub(r"<[^>]+>", " ", text)
    text = _re.sub(r"&nbsp;", " ", text)
    text = _re.sub(r"&amp;", "&", text)
    text = _re.sub(r"&lt;", "<", text)
    text = _re.sub(r"&gt;", ">", text)
    text = _re.sub(r"&quot;", '"', text)
    text = _re.sub(r"&#39;", "'", text)
    text = _re.sub(r"\s+", " ", text).strip()
    return text


def _extract_article_content(
    html: str,
    url: str,
    source_type: str,
    *,
    max_chars: int = TRANSIENT_MARKDOWN_MAX_CHARS,
) -> str:
    """Extract clean article text from HTML, optimized per source type.

    Each source type has a different page structure. We try to extract
    the main content block, not the entire page with nav/sidebar/footer.
    Falls back to html_to_markdown (whole page) if extraction fails.
    """
    import re as _re

    # Prefer a real article extractor for prose pages. The previous fallback
    # stripped tags with regexes, which preserved text but destroyed headings,
    # paragraphs, and lists. Trafilatura returns Markdown with those blocks
    # intact. If extraction fails, source-specific parsers below still provide
    # safe fallbacks for arXiv and GitHub.
    try:
        from ai_engine.radar.structured_html import structured_html_to_markdown

        structured = structured_html_to_markdown(html, url)
        if len(structured.strip()) >= 200:
            return normalize_markdown(structured)[:max_chars]
    except Exception as exc:  # structure recovery is an enhancement, never a sync blocker
        logger.debug("structured HTML extraction failed", extra={"url": url[:2048], "error": str(exc)})

    try:
        import trafilatura

        extracted = trafilatura.extract(
            html,
            url=url,
            output_format="markdown",
            include_comments=False,
            include_tables=True,
            include_links=True,
            favor_precision=True,
        )
        if extracted and len(extracted.strip()) >= 200:
            return normalize_markdown(extracted)[:max_chars]
    except Exception as exc:  # extraction is an enhancement, never a sync blocker
        logger.debug("trafilatura extraction failed", extra={"url": url[:2048], "error": str(exc)})

    # ── ArXiv: extract abstract from <blockquote class="abstract"> ──
    if source_type == "arxiv" or "arxiv.org/abs/" in url:
        m = _re.search(
            r'<blockquote[^>]*class="[^"]*abstract[^"]*"[^>]*>(.*?)</blockquote>',
            html, _re.DOTALL | _re.IGNORECASE,
        )
        if m:
            abstract = _strip_html_tags(m.group(1))
            if len(abstract) > 50:
                return normalize_markdown(abstract)[:max_chars]

    # ── GitHub: extract README article content ──
    if source_type in ("github", "github_trending") or "github.com" in url:
        # Try <article> tag (GitHub wraps README in <article class="markdown-body">)
        m = _re.search(
            r'<article[^>]*class="[^"]*markdown-body[^"]*"[^>]*>(.*?)</article>',
            html, _re.DOTALL | _re.IGNORECASE,
        )
        if m:
            readme = _strip_html_tags(m.group(1))
            if len(readme) > 100:
                return normalize_markdown(readme)[:max_chars]
        # Fallback: try <div id="readme">
        m = _re.search(r'<div[^>]*id="readme"[^>]*>(.*?)</div>\s*</div>',
                        html, _re.DOTALL | _re.IGNORECASE)
        if m:
            readme = _strip_html_tags(m.group(1))
            if len(readme) > 100:
                return normalize_markdown(readme)[:max_chars]

    # ── Dev.to: extract <div id="article-body"> ──
    if source_type == "devto" or "dev.to" in url:
        m = _re.search(
            r'<div[^>]*id="article-body"[^>]*>(.*?)</div>\s*</div>',
            html, _re.DOTALL | _re.IGNORECASE,
        )
        if m:
            body = _strip_html_tags(m.group(1))
            if len(body) > 100:
                return normalize_markdown(body)[:max_chars]

    # ── Generic: strip nav/header/footer/aside, then extract <main> or <article> ──
    # Try <main> tag first
    m = _re.search(r"<main[^>]*>(.*?)</main>", html, _re.DOTALL | _re.IGNORECASE)
    if m:
        body = _strip_html_tags(m.group(1))
        if len(body) > 100:
            return normalize_markdown(body)[:max_chars]
    # Try <article> tag
    m = _re.search(r"<article[^>]*>(.*?)</article>", html, _re.DOTALL | _re.IGNORECASE)
    if m:
        body = _strip_html_tags(m.group(1))
        if len(body) > 100:
            return normalize_markdown(body)[:max_chars]
    # Last resort: strip known noise sections from full page
    cleaned = _strip_html_tags(html)
    if len(cleaned) > 200:
        return normalize_markdown(cleaned)[:max_chars]
    # Absolute fallback: original html_to_markdown
    return normalize_markdown(html_to_markdown(html))[:max_chars]


def _snippet_document(url: str, snippet: str) -> FetchedDocument:
    """Build a document from source-provided text without a second HTTP fetch."""
    content = snippet.strip().encode("utf-8")
    return FetchedDocument(
        url=url,
        final_ip="",
        status=200,
        headers={"content-type": "text/plain"},
        content=content,
        content_type="text/plain",
        elapsed_ms=0,
        redirect_count=0,
    )


@budgeted("radar_source")
async def _run_source(
    pool: Any,
    *,
    source: RadarSource,
    triggered_by: str,
    adapter: ResearchEngineAdapter,
    fetchers: dict[str, SourceFetcher] | None,
    document_fetcher: SafeFetcher,
    generate_brief: BriefGenerator,
    generation_timeout_seconds: float,
    distilled_scorer: DistilledScorerFn | None = None,
    monitor: Any | None = None,
    embedding_scorer: EmbeddingScorerFn | None = None,
    candidate_concurrency: int | None = None,
    quota_circuit: _ModelQuotaCircuit | None = None,
) -> SourceRunResult:
    quota_circuit = quota_circuit or _ModelQuotaCircuit()
    run_id = await _create_run(pool, source, triggered_by)
    started = time.monotonic()
    total_fetched = total_new = total_skipped = total_failed = 0
    fallback_count = 0
    skipped_existing = 0
    skipped_rule_noise = 0
    skipped_distilled_noise = 0
    skipped_conflict = 0
    quota_deferred = 0
    quota_tripped_here = False
    budget_deferred = 0
    token_in = token_out = 0
    cost_usd = 0.0
    first_error_code: str | None = None
    candidate_failures: Counter[tuple[str, str, str]] = Counter()
    unavailable_hosts: set[str] = set()
    unavailable_hosts_lock = asyncio.Lock()
    source_diagnostic: tuple[str, str] | None = None
    try:
        candidates = await _with_transport_retries(
            lambda: fetch_source(source, fetchers=fetchers),
            run_id=run_id,
            source_id=source.id,
            domain=_source_domain(source),
        )
        await _heartbeat_run(pool, run_id)
        total_fetched = len(candidates)
        raw_diagnostic = source.config.get("_wewe_refresh_diagnostic")
        source_diagnostic = (
            raw_diagnostic
            if isinstance(raw_diagnostic, tuple)
            and len(raw_diagnostic) == 2
            and all(isinstance(value, str) for value in raw_diagnostic)
            else next(
                (candidate.source_diagnostic for candidate in candidates if candidate.source_diagnostic),
                None,
            )
        )
        prefetched = await _prefetch_browser_candidates(pool, source, candidates) if browser_reading_mode_enabled() else {}
        candidate_semaphore = asyncio.Semaphore(
            max(1, candidate_concurrency or RADAR_CANDIDATE_CONCURRENCY)
        )

        @budgeted("radar_article")
        async def _process_candidate(raw_candidate: RadarCandidate) -> None:
            nonlocal total_new, total_skipped, total_failed
            nonlocal fallback_count, skipped_existing, skipped_rule_noise
            nonlocal skipped_distilled_noise, skipped_conflict
            nonlocal quota_deferred, quota_tripped_here, budget_deferred
            nonlocal token_in, token_out, cost_usd, first_error_code

            feed_excerpt_fallback = False
            async with candidate_semaphore:
                try:
                    normalized = normalize_candidate(raw_candidate, source_type=source.source_type)
                    markdown = ""
                    legacy_page_url = (
                        canonicalize_url(raw_candidate.url)
                        if source.source_type == "vendor_changelog" and urlsplit(raw_candidate.url).fragment
                        else None
                    )
                    existing = prefetched.get(normalized.canonical_url)
                    if existing is None and legacy_page_url:
                        legacy = prefetched.get(legacy_page_url)
                        if legacy and legacy.get("url") == raw_candidate.url:
                            existing = legacy
                    if existing is None:
                        existing = await _existing_candidate(
                            pool, normalized.canonical_url,
                            legacy_page_url=legacy_page_url,
                            legacy_entry_url=raw_candidate.url if legacy_page_url else None,
                        )
                    if existing is not None:
                        existing_id = str(existing["id"])
                        if str(existing.get("status") or "") == "archived":
                            # Archived rows are tombstones: never re-fetch, re-brief,
                            # re-score or resurrect them (INSERT would DO NOTHING anyway).
                            total_skipped += 1
                            skipped_existing += 1
                            return
                        # In browser mode the URL is the reading source. An
                        # old candidate that still has a pending enrichment
                        # state must not cause the new sync to fetch its body
                        # as a side effect of merely rediscovering it.
                        if (
                            not browser_reading_mode_enabled()
                            and _needs_content_retry(existing)
                            and not quota_circuit.tripped
                        ):
                            await _retry_existing_summary_content(
                                pool,
                                summary_id=existing_id,
                                candidate=raw_candidate,
                                canonical_url=normalized.canonical_url,
                                source=source,
                                run_id=run_id,
                                document_fetcher=document_fetcher,
                                generate_brief=generate_brief,
                                adapter=adapter,
                                timeout_seconds=generation_timeout_seconds,
                            )
                        total_skipped += 1
                        skipped_existing += 1
                        return

                    if await deterministic_retry_blocked(pool, source.id, normalized.canonical_url,
                                                         raw_candidate.title, raw_candidate.published_at):
                        total_skipped += 1
                        return

                    if await deleted_publication(pool, source.id, normalized.canonical_url,
                                                 raw_candidate.title, raw_candidate.published_at):
                        total_skipped += 1
                        skipped_existing += 1
                        return

                    if await skipped_noise_publication(pool, source.id, normalized.canonical_url,
                                                       raw_candidate.title, raw_candidate.published_at):
                        total_skipped += 1
                        skipped_distilled_noise += 1
                        return

                    # Heuristic score (for admin-queue sort only) + noise-pattern filter.
                    score = score_candidate(normalized, source_type=source.source_type)
                    filter_result = filter_candidate(normalized, score, source.source_type)
                    if not filter_result.keep:
                        await _record_sync_diagnostic(
                            pool,
                            source=source,
                            run_id=run_id,
                            candidate=raw_candidate,
                            canonical_url=normalized.canonical_url,
                            kind="filtered",
                            reason_code="RULE_NOISE",
                            reason_message=filter_result.reason,
                            body=normalized.snippet,
                        )
                        total_skipped += 1
                        skipped_rule_noise += 1
                        return

                    entry_snapshot = (
                        source.source_type == "vendor_changelog"
                        and bool(urlsplit(raw_candidate.url).fragment)
                    )
                    if entry_snapshot and not raw_candidate.snippet.strip():
                        await _record_sync_diagnostic(
                            pool, source=source, run_id=run_id, candidate=raw_candidate,
                            canonical_url=normalized.canonical_url, kind="filtered",
                            reason_code="CHANGELOG_ENTRY_BODY_UNAVAILABLE",
                            reason_message="未取得该条更新的正文，不能使用整页内容替代",
                        )
                        total_skipped += 1
                        return
                    abstract_first = (
                        browser_reading_mode_enabled() and source.source_type == "arxiv"
                        and len(raw_candidate.snippet.strip()) >= MIN_LIMITED_SCORE_CONTENT_CHARS
                    )
                    metadata_only_fallback = entry_snapshot or abstract_first
                    feed_excerpt_fallback = False
                    document_host = _host(raw_candidate.url)
                    # Browser discovery prefers the official arXiv abstract.
                    # Other originals stay transient and feed a shared bounded
                    # evidence extraction, never a persisted full-text cache.
                    async with unavailable_hosts_lock:
                        host_unavailable = document_host in unavailable_hosts
                    if host_unavailable:
                        total_skipped += 1
                        await _record_sync_diagnostic(
                            pool,
                            source=source,
                            run_id=run_id,
                            candidate=raw_candidate,
                            canonical_url=normalized.canonical_url,
                            kind="filtered",
                            reason_code="HOST_CIRCUIT_OPEN",
                            reason_message="同一主机前序抓取失败，后续候选跳过重试",
                            body=normalized.snippet,
                        )
                        logger.info(
                            "ai-engine.radar.host_circuit_open",
                            extra={
                                "request_id": run_id,
                                "source_id": source.id,
                                "domain": document_host,
                            },
                        )
                        return
                    try:
                        if entry_snapshot or abstract_first:
                            markdown = raw_candidate.snippet.strip()[:8000]
                            fetched = _snippet_document(raw_candidate.url, markdown)
                        else:
                            fetched, markdown = await _fetch_document_with_content_retries(
                                document_fetcher,
                                url=raw_candidate.url,
                                source_type=source.source_type,
                                run_id=run_id,
                                source_id=source.id,
                                domain=document_host,
                            )
                    except Exception as fetch_exc:
                        feed_excerpt = _usable_feed_excerpt(source, raw_candidate)
                        if (source.source_type == "rss"
                                and (raw_candidate.feed_excerpt or raw_candidate.feed_snippet_from_content)
                                and not _feed_excerpt_allowed_after_fetch_error(fetch_exc)):
                            # Do not downgrade a safety rejection, rate limit,
                            # authentication error or unsupported content type
                            # into a successful discovery through feed evidence.
                            raise
                        if feed_excerpt:
                            fallback_count += 1
                            metadata_only_fallback = True
                            feed_excerpt_fallback = True
                            markdown = feed_excerpt
                            fetched = _snippet_document(raw_candidate.url, markdown)
                            await _record_sync_diagnostic(
                                pool, source=source, run_id=run_id,
                                candidate=raw_candidate,
                                canonical_url=normalized.canonical_url,
                                kind="filtered", reason_code="SOURCE_FEED_EXCERPT",
                                reason_message=(
                                    "原文读取失败，仅以 RSS 来源片段初筛；"
                                    f"失败代码：{_safe_error_code(fetch_exc)}"
                                ),
                                error_type=type(fetch_exc).__name__,
                                error_domain=document_host,
                                feed_excerpt_fallback=True,
                            )
                        elif (
                            _can_use_snippet_fallback(source, raw_candidate)
                            or _can_use_candidate_metadata_fallback(source, raw_candidate)
                        ):
                            fallback_count += 1
                            metadata_only_fallback = True
                            markdown = raw_candidate.snippet.strip()[:8000]
                            fetched = _snippet_document(
                                raw_candidate.url, markdown
                            )
                            logger.info(
                                "ai-engine.radar.snippet_transport_fallback",
                                extra={
                                    "request_id": run_id,
                                    "source_id": source.id,
                                    "error_code": _safe_error_code(fetch_exc),
                                    "domain": document_host,
                                },
                            )
                        else:
                            if _is_retryable_transport_error(fetch_exc):
                                async with unavailable_hosts_lock:
                                    unavailable_hosts.add(document_host)
                            raise
                    raw_content = markdown or normalized.snippet
                    content_failure_reason = _content_fetch_failure_reason(
                        raw_content,
                        source.source_type,
                        normalized.title,
                    )
                    if (source.source_type == "rss" and raw_candidate.feed_excerpt
                            and content_failure_reason in {"bot_challenge", "javascript_or_cloudflare_challenge"}):
                        raise SafeFetchError("URL_FETCH_BLOCKED", "Original source returned an access challenge", host=document_host)
                    if (
                        content_failure_reason
                        and not _can_use_candidate_metadata_fallback(
                            source,
                            raw_candidate,
                        )
                    ):
                        fallback_count += 1
                        await _record_sync_diagnostic(
                            pool,
                            source=source,
                            run_id=run_id,
                            candidate=raw_candidate,
                            canonical_url=normalized.canonical_url,
                            kind="filtered",
                            reason_code=_CONTENT_FETCH_FAILURE_CODE,
                            reason_message=(
                                f"正文抓取失败：{content_failure_reason}"
                            ),
                            error_type="ContentFetchFailure",
                            error_domain=_host(raw_candidate.url),
                            body=raw_content,
                            markdown=markdown,
                        )
                        total_skipped += 1
                        return
                    low_quality = _is_low_quality_content(raw_content)
                    if (source.source_type == "rss" and raw_candidate.feed_excerpt
                            and any(marker in raw_content.lower() for marker in _LOW_QUALITY_MARKERS)):
                        raise SafeFetchError("URL_FETCH_BLOCKED", "Original source returned an access challenge", host=document_host)
                    brief: Any = None
                    interpretation = ""
                    short_entry = (
                        entry_snapshot and 20 <= len(raw_content.strip()) < 200
                        and not any(marker in raw_content.lower() for marker in _LOW_QUALITY_MARKERS)
                    )
                    if short_entry:
                        low_quality = False
                        interpretation = raw_content.strip()
                    if low_quality:
                        # Page fetch landed on a bot check (Cloudflare etc.) or a
                        # too-short shell. Any fallback path counts as 1 fallback
                        # regardless of whether we use the snippet as LLM context.
                        fallback_count += 1
                        # A fetched shell is not the source document. Fall back
                        # to source metadata only when it is independently useful;
                        # otherwise keep a diagnostic without the fetched body.
                        snippet_clean = normalized.snippet.strip()
                        feed_excerpt = (
                            _usable_feed_excerpt(source, raw_candidate)
                            if not content_failure_reason else ""
                        )
                        use_metadata_fallback = _can_use_candidate_metadata_fallback(
                            source, raw_candidate
                        )
                        if raw_candidate.feed_snippet_from_content and not feed_excerpt:
                            snippet_clean = ""
                        if feed_excerpt:
                            metadata_only_fallback = True
                            feed_excerpt_fallback = True
                            markdown = feed_excerpt
                            raw_content = feed_excerpt
                            brief_context = feed_excerpt
                            low_quality = False
                            await _record_sync_diagnostic(
                                pool, source=source, run_id=run_id,
                                candidate=raw_candidate,
                                canonical_url=normalized.canonical_url,
                                kind="filtered", reason_code="SOURCE_FEED_EXCERPT",
                                reason_message="原网页正文不可用，仅以 RSS 来源片段初筛。",
                                error_domain=document_host,
                                feed_excerpt_fallback=True,
                            )
                        elif (
                            use_metadata_fallback
                            or (
                                len(snippet_clean) >= 200
                                and not any(
                                    m in snippet_clean.lower()
                                    for m in _LOW_QUALITY_MARKERS
                                )
                            )
                        ):
                            metadata_only_fallback = True
                            logger.info(
                                "ai-engine.radar.low_quality_page_use_snippet",
                                extra={
                                    "request_id": run_id,
                                    "source_id": source.id,
                                    "title": normalized.title[:200],
                                    "url": normalized.url[:2048],
                                    "metadata_only": use_metadata_fallback,
                                },
                            )
                            # A sufficiently long source snippet is an explicit
                            # fallback, so it can still go through brief + score.
                            markdown = snippet_clean
                            raw_content = snippet_clean
                            brief_context = snippet_clean
                            low_quality = False
                        else:
                            logger.info(
                                "ai-engine.radar.low_quality_skip",
                                extra={
                                    "request_id": run_id,
                                    "source_id": source.id,
                                    "title": normalized.title[:200],
                                    "url": normalized.url[:2048],
                                },
                            )
                            await _record_sync_diagnostic(
                                pool,
                                source=source,
                                run_id=run_id,
                                candidate=raw_candidate,
                                canonical_url=normalized.canonical_url,
                                kind="filtered",
                                reason_code="LOW_QUALITY",
                                reason_message="抓取内容不足以完成评分或解读",
                                body=markdown or normalized.snippet,
                                markdown=markdown,
                            )
                            total_skipped += 1
                            return
                    else:
                        brief_context = markdown or normalized.snippet

                    if (metadata_only_fallback or (browser_reading_mode_enabled()
                            and count_text_tokens(brief_context) > 18000)) and await _source_excerpt_noise_pending(
                        pool, source, raw_candidate, normalized.canonical_url,
                    ):
                        # Keep retrying the original on later syncs without
                        # paying to score the same incomplete evidence again.
                        total_skipped += 1
                        return

                    github_repo_candidate = _is_github_repo_candidate(
                        source,
                        raw_candidate,
                    )
                    # The discovery URL is the identity of this candidate.
                    # A body may mention a GitHub repository, but that does
                    # not make the article and repository the same radar item.
                    # Keeping this URL stable makes the pre-fetch duplicate
                    # check and the database unique key use the same identity.
                    persisted_candidate_url = normalized.canonical_url
                    scoring_source_type = (
                        "github" if github_repo_candidate else source.source_type
                    )
                    if quota_circuit.tripped:
                        total_skipped += 1
                        quota_deferred += 1
                        await _record_sync_diagnostic(
                            pool,
                            source=source,
                            run_id=run_id,
                            candidate=raw_candidate,
                            canonical_url=persisted_candidate_url,
                            kind="filtered",
                            reason_code=_MODEL_QUOTA_STOPPED_CODE,
                            reason_message=_MODEL_QUOTA_STOPPED_MESSAGE,
                            body=normalized.snippet,
                        )
                        return
                    brief_kind = radar_brief_kind(
                        scoring_source_type,
                        persisted_candidate_url,
                        github_repo_candidate=github_repo_candidate,
                    )
                    from ai_engine.radar.distilled_scorer import score_and_brief_with_llm, score_with_llm
                    fusion_content = _clean_content(raw_content)
                    fusion_candidate = (
                        os.environ.get("RADAR_FUSED_SCORE_BRIEF", "0").lower() in {"1", "true"}
                        and distilled_scorer is score_with_llm
                        and generate_brief is _generate_brief
                        and _scoreability(fusion_content) is not None
                        and count_text_tokens(fusion_content) <= 6000
                    )
                    shared = None
                    brief_generated = False
                    fused_score = None
                    item = {
                        "title": normalized.title,
                        "snippet": shared.text if shared is not None else brief_context,
                        "context_is_source_snapshot": entry_snapshot or shared is not None,
                        "context_is_evidence": shared is not None,
                        "context_is_source_excerpt": metadata_only_fallback,
                        "brief_kind": brief_kind,
                        "canonical_url": persisted_candidate_url,
                        "request_id": run_id,
                    }
                    # 低质量 fallback（snippet 路径）已直接用 snippet 作 interpretation，跳过 LLM
                    # Default production uses Score-First below. Injected
                    # generators remain before scoring so legacy unit seams
                    # and experiments can preserve their historical behavior.
                    score_first = (
                        generate_brief is _generate_brief
                        and not fusion_candidate
                    )
                    if not low_quality and not short_entry and not score_first:
                        try:
                            if fusion_candidate:
                                from ai_engine.scoring.scoring_profiles import profile_for_source_url
                                fused_profile, _ = profile_for_source_url(scoring_source_type, persisted_candidate_url)
                                fused = await score_and_brief_with_llm(
                                    normalized.title, _clean_content(raw_content),
                                    brief_kind=brief_kind, profile=fused_profile,
                                    source_type=scoring_source_type, url=persisted_candidate_url,
                                    published_at=normalized.published_at,
                                    structured_signals=(
                                        _github_repo_signals(raw_candidate, raw_content) if github_repo_candidate else None
                                    ),
                                    content_is_source_excerpt=metadata_only_fallback,
                                    source_evidence=shared.text if shared is not None and shared.source_chunks > 1 else None,
                                )
                                fused_score = fused.score
                                brief = AdapterStatus(
                                    job_id=normalized.canonical_url, status="succeeded", current_step="write",
                                    attempts=1, sources=(), output_text=fused.brief,
                                    cost=CostMetrics(fused.input_tokens, fused.output_tokens, 0, 0),
                                )
                            else:
                                brief = await _generate_brief_with_retry(
                                    generate_brief,
                                    adapter,
                                    item,
                                    normalized.canonical_url,
                                    timeout_seconds=generation_timeout_seconds,
                                    context_max_chars=None,
                                )
                            token_in += brief.cost.token_input_total
                            token_out += brief.cost.token_output_total
                            cost_usd += _cost_usd(brief.cost)
                            if brief.status != AI_JOB_STATUS["SUCCEEDED"] or not brief.output_text:
                                brief_code = str(
                                    getattr(brief, "error_code", None)
                                    or "AI_ENGINE_UNAVAILABLE"
                                )
                                brief_message = str(
                                    getattr(brief, "error_message", None)
                                    or f"brief generation ended in {brief.status}"
                                )
                                raise _BriefGenerationError(
                                    brief_code,
                                    brief_message,
                                )
                            interpretation = _strip_reasoning_markup(brief.output_text)
                            brief_generated = True
                            if len(interpretation) < MIN_JUDGEMENT_OUTPUT_CHARS:
                                logger.warning(
                                    "ai-engine.radar.brief_output_short",
                                    extra={
                                        "request_id": run_id,
                                        "source_id": source.id,
                                        "title": normalized.title[:200],
                                        "output_length": len(interpretation),
                                        "content_length": len(raw_content),
                                    },
                                )
                                # A terse model answer is not a useful summary;
                                # let the captured article become the visible body.
                                interpretation = ""
                        except Exception as brief_exc:
                            if isinstance(brief_exc, WorkBudgetExceeded):
                                raise
                            if _is_quota_exhausted_brief(exc=brief_exc):
                                quota_tripped_here = True
                                quota_circuit.trip()
                            if quota_circuit.tripped:
                                total_skipped += 1
                                quota_deferred += 1
                                await _record_sync_diagnostic(
                                    pool,
                                    source=source,
                                    run_id=run_id,
                                    candidate=raw_candidate,
                                    canonical_url=persisted_candidate_url,
                                    kind="filtered",
                                    reason_code=_MODEL_QUOTA_STOPPED_CODE,
                                    reason_message=_MODEL_QUOTA_STOPPED_MESSAGE,
                                    body=normalized.snippet,
                                )
                                return
                            if not (
                                _can_use_snippet_fallback(source, raw_candidate)
                                or _can_use_candidate_metadata_fallback(
                                    source, raw_candidate
                                )
                                or len(raw_content.strip()) >= 200
                            ):
                                raise
                            fallback_count += 1
                            brief = None
                            interpretation = ""
                            if _safe_error_code(brief_exc) == "REPAIR_SUMMARY_UNAVAILABLE":
                                await _record_sync_diagnostic(
                                    pool, source=source, run_id=run_id, candidate=raw_candidate,
                                    canonical_url=persisted_candidate_url, kind="filtered",
                                    reason_code="REPAIR_SUMMARY_UNAVAILABLE",
                                    reason_message="摘要模型仅返回来源不可用或标题推断说明；保留来源证据待补齐",
                                    body=markdown or normalized.snippet, markdown=markdown,
                                    feed_excerpt_fallback=feed_excerpt_fallback,
                                )
                            logger.info(
                                "ai-engine.radar.snippet_brief_fallback",
                                extra={
                                    "request_id": run_id,
                                    "source_id": source.id,
                                    "error_code": _safe_error_code(brief_exc),
                                },
                            )
                    # Distilled 7-dimension LLM scoring (Stage 2)
                    distilled_result = None
                    scoreability = None
                    # A curated GitHub repository still needs one score when
                    # its HTML page is blocked.  In that case the API
                    # description + repo_signals are the only available
                    # evidence, so skip the generic brief but do not skip the
                    # tier decision.
                    if distilled_scorer is not None:
                        if quota_circuit.tripped:
                            total_skipped += 1
                            quota_deferred += 1
                            await _record_sync_diagnostic(
                                pool,
                                source=source,
                                run_id=run_id,
                                candidate=raw_candidate,
                                canonical_url=persisted_candidate_url,
                                kind="filtered",
                                reason_code=_MODEL_QUOTA_STOPPED_CODE,
                                reason_message=_MODEL_QUOTA_STOPPED_MESSAGE,
                                body=normalized.snippet,
                            )
                            return
                        from ai_engine.scoring.scoring_profiles import profile_for_source_url

                        # Use the same source-and-URL routing as later scoring
                        # and repair. A mixed news/RSS feed can contain first-
                        # party engineering docs without making every article
                        # in that feed an engineering article. The chosen
                        # profile is persisted with the resulting score.
                        profile, _ = profile_for_source_url(
                            scoring_source_type, persisted_candidate_url,
                        )
                        cleaned = _clean_content(raw_content)
                        scoreability = _scoreability(cleaned)
                        if github_repo_candidate and scoreability is None:
                            repo_context = "\n".join(
                                part for part in (
                                    f"GitHub 仓库：{normalized.title}",
                                    f"仓库可见描述：{normalized.snippet.strip()}",
                                    "页面正文不可用；请仅依据仓库描述与结构化证据，"
                                    "对工程价值和适用范围做保守评分。",
                                )
                                if part.strip()
                            )
                            cleaned = repo_context
                            scoreability = "limited"
                        elif metadata_only_fallback and scoreability is not None:
                            # Source-provided abstracts/descriptions can support
                            # discovery triage, but are never evidence of a full
                            # article regardless of their character count.
                            scoreability = "limited"
                        if fused_score is not None:
                            distilled_result = fused_score
                        elif github_repo_candidate or scoreability is not None:
                            if (
                                browser_reading_mode_enabled()
                                and not low_quality
                                and not short_entry
                            ):
                                prepared = await prepare_shared_evidence(
                                    normalized.title,
                                    cleaned,
                                    is_excerpt=metadata_only_fallback,
                                )
                                if prepared.is_excerpt:
                                    metadata_only_fallback = True
                                if len(prepared.text) < len(cleaned):
                                    shared = prepared
                                logger.info(
                                    "ai-engine.radar.shared_evidence",
                                    extra={
                                        "request_id": run_id,
                                        "url": persisted_candidate_url,
                                        "source_chunks": prepared.source_chunks,
                                        "selected_chunks": prepared.selected_chunks,
                                        "is_excerpt": prepared.is_excerpt,
                                    },
                                )
                            scorer_kwargs: dict[str, Any] = dict(
                                profile=profile,
                                source_type=scoring_source_type,
                                url=persisted_candidate_url,
                                published_at=normalized.published_at,
                                structured_signals=(
                                    _github_repo_signals(raw_candidate, raw_content)
                                    if github_repo_candidate
                                    else None
                                ),
                            )
                            if metadata_only_fallback and _accepts_keyword(
                                distilled_scorer, "content_is_source_excerpt"
                            ):
                                scorer_kwargs["content_is_source_excerpt"] = True
                            if shared is not None and _accepts_keyword(
                                distilled_scorer, "source_evidence"
                            ):
                                scorer_kwargs["source_evidence"] = shared.text
                            distilled_result = await distilled_scorer(
                                normalized.title,
                                cleaned,
                                **scorer_kwargs,
                            )
                            if shared is not None:
                                item["snippet"] = shared.text
                                item["context_is_evidence"] = True
                                item["reuse_context"] = True
                                item["context_is_source_excerpt"] = (
                                    metadata_only_fallback
                                )
                                item["context_is_source_snapshot"] = True
                        else:
                            from ai_engine.radar.distilled_scorer import default_score
                            distilled_result = default_score(profile)
                        if getattr(distilled_result, "quota_exhausted", False):
                            quota_tripped_here = True
                            quota_circuit.trip()
                        if distilled_result.is_default:
                            fallback_count += 1
                        if monitor is not None:
                            monitor.record(distilled_result)
                        if distilled_result.is_default:
                            await _record_sync_diagnostic(
                                pool,
                                source=source,
                                run_id=run_id,
                                candidate=raw_candidate,
                                canonical_url=normalized.canonical_url,
                                kind="filtered",
                                reason_code="PENDING_SCORE",
                                reason_message="评分未完成，已保留在数据库等待治理",
                                body=_best_content_body(
                                    interpretation, markdown, normalized.snippet
                                ),
                                markdown=markdown,
                                feed_excerpt_fallback=feed_excerpt_fallback,
                            )
                    extra_tags_list = ["pr_soft"] if filter_result.is_pr else []
                    if browser_reading_mode_enabled():
                        extra_tags_list.append("external_reading")
                    if abstract_first:
                        extra_tags_list.append("evidence_source_abstract")
                    elif shared is not None and shared.is_excerpt:
                        extra_tags_list.append("evidence_source_excerpt")
                    if feed_excerpt_fallback:
                        extra_tags_list.append("evidence_feed_excerpt")
                    if brief_kind is not None and brief_generated and interpretation:
                        # Records which prompt shape produced the persisted 导读.
                        extra_tags_list.append(TYPED_BRIEF_TAG)
                    if metadata_only_fallback and not browser_reading_mode_enabled():
                        extra_tags_list.append("content_pending")
                        if source.source_type in {"github", "github_trending"}:
                            extra_tags_list.append("github_content_pending")
                    # Confirmed noise never enters summaries. A minimal identity
                    # receipt prevents rediscovery from paying for the same work.
                    if ((feed_excerpt_fallback or abstract_first
                            or (shared is not None and shared.selected_chunks < shared.source_chunks))
                            and distilled_result is not None
                            and not getattr(distilled_result, "is_default", False)
                            and getattr(distilled_result, "tier", None) == "noise"):
                        # Incomplete source evidence cannot establish that the
                        # publication as a whole is noise. Do not create an
                        # irreversible noise receipt or a noise summary row.
                        await _record_sync_diagnostic(
                            pool, source=source, run_id=run_id,
                            candidate=raw_candidate, canonical_url=persisted_candidate_url,
                            kind="filtered", reason_code="SOURCE_EXCERPT_NOISE_PENDING",
                            reason_message="有限来源证据不足以将全文判为噪声；保留待显式全文核验。",
                            markdown=markdown,
                            feed_excerpt_fallback=feed_excerpt_fallback,
                        )
                        total_skipped += 1
                        return
                    if (distilled_result is not None and confirmed_noise(distilled_result.to_dict())
                            and not await _noise_has_references(pool, persisted_candidate_url)):
                        await record_noise_disposition(pool, source.id, run_id, raw_candidate,
                                                       persisted_candidate_url)
                        total_skipped += 1
                        skipped_distilled_noise += 1
                        return

                    products_brief = (
                        score_first
                        and fused_score is None
                        and distilled_result is not None
                        and not getattr(distilled_result, "is_default", False)
                        and getattr(distilled_result, "tier", None) != "noise"
                    )
                    if products_brief and not low_quality and not short_entry:
                        try:
                            brief = await _generate_brief_direct(
                                item,
                                timeout_seconds=generation_timeout_seconds,
                            )
                            token_in += brief.cost.token_input_total
                            token_out += brief.cost.token_output_total
                            cost_usd += _cost_usd(brief.cost)
                            interpretation = _strip_reasoning_markup(
                                brief.output_text or ""
                            )
                            brief_generated = bool(interpretation)
                            if len(interpretation) < MIN_JUDGEMENT_OUTPUT_CHARS:
                                logger.warning(
                                    "ai-engine.radar.brief_output_short",
                                    extra={
                                        "request_id": run_id,
                                        "source_id": source.id,
                                        "title": normalized.title[:200],
                                        "output_length": len(interpretation),
                                        "content_length": len(raw_content),
                                    },
                                )
                                interpretation = ""
                                brief_generated = False
                        except Exception as brief_exc:
                            if isinstance(brief_exc, WorkBudgetExceeded):
                                raise
                            if _is_quota_exhausted_brief(exc=brief_exc):
                                quota_tripped_here = True
                                quota_circuit.trip()
                            if not (
                                _can_use_snippet_fallback(source, raw_candidate)
                                or _can_use_candidate_metadata_fallback(
                                    source, raw_candidate
                                )
                                or len(raw_content.strip()) >= 200
                            ):
                                raise
                            fallback_count += 1
                            brief = None
                            interpretation = ""
                            logger.info(
                                "ai-engine.radar.snippet_brief_fallback",
                                extra={
                                    "request_id": run_id,
                                    "source_id": source.id,
                                    "error_code": _safe_error_code(brief_exc),
                                },
                            )

                    # Unassessable/default results remain unresolved candidates;
                    # source failures and zero dimensions do not establish noise.
                    if (
                        distilled_result is not None
                        and brief is not None
                        and getattr(distilled_result, "tier", None) == "noise"
                        and not getattr(distilled_result, "is_default", False)
                        and not getattr(distilled_result, "quota_exhausted", False)
                    ):
                        logger.info(
                            "ai-engine.radar.noise_skipped",
                            extra={
                                "request_id": run_id,
                                "source_id": source.id,
                                "title": normalized.title[:200],
                                "url": normalized.url[:2048],
                            },
                        )
                        dimension_scores = getattr(distilled_result, "dimension_scores", {}) or {}
                        if getattr(distilled_result, "veto", None):
                            noise_reason_code = "DISTILLED_HARD_VETO"
                        elif dimension_scores and all(
                            value == 0 for value in dimension_scores.values()
                        ):
                            noise_reason_code = "DISTILLED_UNASSESSABLE"
                        else:
                            noise_reason_code = "DISTILLED_NOISE"
                        await _record_sync_diagnostic(
                            pool,
                            source=source,
                            run_id=run_id,
                            candidate=raw_candidate,
                            canonical_url=persisted_candidate_url,
                            kind="filtered",
                            reason_code=noise_reason_code,
                            reason_message=getattr(distilled_result, "weak_point", None),
                            distilled=distilled_result,
                            body=_best_content_body(
                                interpretation, markdown, normalized.snippet
                            ),
                            markdown=markdown,
                        )
                        total_skipped += 1
                        skipped_distilled_noise += 1
                        return

                    referenced_confirmed_noise = (
                        distilled_result is not None
                        and not getattr(distilled_result, "is_default", False)
                        and confirmed_noise(distilled_result.to_dict())
                        and await _noise_has_references(pool, persisted_candidate_url)
                    )
                    if (
                        score_first
                        and referenced_confirmed_noise
                        and not interpretation
                        and not low_quality
                        and not short_entry
                    ):
                        try:
                            brief = await _generate_brief_direct(
                                item,
                                timeout_seconds=generation_timeout_seconds,
                            )
                            token_in += brief.cost.token_input_total
                            token_out += brief.cost.token_output_total
                            cost_usd += _cost_usd(brief.cost)
                            interpretation = _strip_reasoning_markup(
                                brief.output_text or ""
                            )
                            brief_generated = bool(interpretation)
                        except Exception as brief_exc:
                            if isinstance(brief_exc, WorkBudgetExceeded):
                                raise
                            if _is_quota_exhausted_brief(exc=brief_exc):
                                quota_tripped_here = True
                                quota_circuit.trip()
                            brief = None
                            interpretation = ""
                            fallback_count += 1
                            logger.info(
                                "ai-engine.radar.snippet_brief_fallback",
                                extra={
                                    "request_id": run_id,
                                    "source_id": source.id,
                                    "error_code": _safe_error_code(brief_exc),
                                    "protected_reference_noise": True,
                                },
                            )
                    if (
                        distilled_result is not None
                        and not getattr(distilled_result, "is_default", False)
                        and getattr(distilled_result, "tier", None) == "noise"
                        and not referenced_confirmed_noise
                        and not getattr(distilled_result, "quota_exhausted", False)
                    ):
                        # Default Score-First path: no brief call was made.
                        total_skipped += 1
                        skipped_distilled_noise += 1
                        return

                    inserted = await _insert_candidate(
                        pool,
                        candidate=raw_candidate,
                        canonical_url=persisted_candidate_url,
                        stored_url=persisted_candidate_url,
                        original_kind_override=(
                            "github_repo" if github_repo_candidate else None
                        ),
                        fetched=fetched,
                        markdown=markdown,
                        interpretation=interpretation,
                        source=source,
                        run_id=run_id,
                        score=score,
                        cost=(
                            brief.cost
                            if brief is not None
                            else CostMetrics(0, 0, 0, 0)
                        ),
                        extra_tags=tuple(extra_tags_list),
                        distilled=distilled_result,
                        limited_score=(
                            metadata_only_fallback
                            or scoreability == "limited"
                        ),
                        metadata_only_fallback=metadata_only_fallback,
                        feed_excerpt_fallback=feed_excerpt_fallback,
                    )
                    if inserted:
                        total_new += 1
                    else:
                        total_skipped += 1
                        skipped_conflict += 1
                    logger.info(
                        "ai-engine.radar.candidate_processed",
                        extra={
                            "request_id": run_id,
                            "source_id": source.id,
                            "domain": _host(fetched.url),
                            "status": fetched.status,
                            "bytes_read": len(fetched.content),
                            "elapsed_ms": fetched.elapsed_ms,
                            "redirects": fetched.redirect_count,
                        },
                    )
                except WorkBudgetExceeded as exc:
                    budget_deferred += 1
                    total_skipped += 1
                    await _record_sync_diagnostic(
                        pool, source=source, run_id=run_id, candidate=raw_candidate,
                        canonical_url=normalize_candidate(raw_candidate, source_type=source.source_type).canonical_url,
                        kind="filtered", reason_code=exc.error_code,
                        reason_message=f"{exc}; no automatic replay in this pipeline",
                        body=raw_candidate.snippet,
                    )
                except Exception as exc:
                    total_failed += 1
                    error_code = _safe_error_code(exc)
                    error_domain = _error_domain(exc, _host(raw_candidate.url))
                    first_error_code = first_error_code or error_code
                    candidate_failures[(
                        error_code,
                        type(exc).__name__,
                        error_domain,
                    )] += 1
                    logger.warning(
                        "ai-engine.radar.candidate_failed",
                        extra={
                            "request_id": run_id,
                            "source_id": source.id,
                            "domain": error_domain,
                            "error_code": error_code,
                            "error_type": type(exc).__name__,
                        },
                    )
                    try:
                        diagnostic_url = normalize_candidate(
                            raw_candidate, source_type=source.source_type,
                        ).canonical_url
                    except Exception:
                        diagnostic_url = raw_candidate.url
                    await _record_sync_diagnostic(
                        pool,
                        source=source,
                        run_id=run_id,
                        candidate=raw_candidate,
                        canonical_url=diagnostic_url,
                        kind="failed",
                        reason_code=error_code,
                        reason_message=str(exc)[:500],
                        error_type=type(exc).__name__,
                        error_domain=error_domain,
                        body=raw_candidate.snippet,
                        feed_excerpt_fallback=feed_excerpt_fallback,
                    )
                finally:
                    await _heartbeat_run(pool, run_id)

        # Avoid duplicate model work for the same publication within one
        # source run. This in-process lock is not a cross-process reservation.
        publication_locks: dict[str, asyncio.Lock] = {}

        async def _serial_publication(candidate: RadarCandidate) -> None:
            try:
                url = normalize_candidate(candidate, source_type=source.source_type).canonical_url
            except ValueError:
                await _process_candidate(candidate)
                return
            key = f"{url}:{publication_identity(candidate.title, candidate.published_at)}"
            lock = publication_locks.setdefault(key, asyncio.Lock())
            async with lock:
                await _process_candidate(candidate)

        await asyncio.gather(*(_serial_publication(candidate) for candidate in candidates))
        run_status = "partial" if total_failed else "completed"
        error_message = (
            _format_failure_summary(candidate_failures, prefix="candidate failures")
            if total_failed
            else None
        )
        if quota_tripped_here or quota_deferred:
            # Only a source that deferred work or tripped the circuit is incomplete.
            # A healthy source that merely ran while another source tripped stays clean.
            # "partial" neither resets nor extends the source failure streak.
            run_status = "partial"
            first_error_code = first_error_code or _QUOTA_EXHAUSTED_CODE
            error_message = (
                f"{error_message}; {_MODEL_QUOTA_STOPPED_MESSAGE}"
                if error_message
                else _MODEL_QUOTA_STOPPED_MESSAGE
            )
        if budget_deferred:
            run_status = "partial"
            first_error_code = WorkBudgetExceeded.error_code
            error_message = f"{budget_deferred} candidates deferred by model work budget"
        if source_diagnostic is not None:
            diagnostic_code, diagnostic_message = source_diagnostic
            first_error_code = first_error_code or diagnostic_code
            error_message = diagnostic_message
            if run_status == "completed":
                run_status = "partial"
    except Exception as exc:
        total_failed = max(1, total_failed)
        first_error_code = _safe_error_code(exc)
        run_status = "failed"
        source_failure = Counter({(
            first_error_code,
            type(exc).__name__,
            _error_domain(exc, _source_domain(source)),
        ): 1})
        error_message = _format_failure_summary(
            source_failure,
            prefix="source failure",
        )
        source_detail = str(exc)
        if source_detail.startswith("arxiv_"):
            error_message = f"{error_message}; detail={source_detail[:160]}"
        logger.warning(
            "ai-engine.radar.source_failed source_id=%s source_type=%s error_code=%s error_type=%s detail=%s",
            source.id,
            source.source_type,
            first_error_code,
            type(exc).__name__,
            source_detail[:160] if source_detail.startswith("arxiv_") else "omitted",
        )
    usage = current_work_budget("radar_source")
    if usage is not None and usage.calls:
        # Includes scoring, evidence, truncations and paid chunks of failures.
        token_in, token_out = usage.input_tokens, usage.output_tokens
        logger.info(
            "ai-engine.radar.work_usage",
            extra={"request_id": run_id, "calls": usage.calls,
                   "charged_tokens": usage.charged_tokens,
                   "input_tokens": token_in, "output_tokens": token_out},
        )
    elapsed_ms = int((time.monotonic() - started) * 1000)
    await _finish_run(
        pool,
        run_id=run_id,
        status=run_status,
        total_fetched=total_fetched,
        total_new=total_new,
        total_skipped=total_skipped,
        total_failed=total_failed,
        fallback_count=fallback_count,
        skipped_existing=skipped_existing,
        skipped_rule_noise=skipped_rule_noise,
        skipped_distilled_noise=skipped_distilled_noise,
        skipped_conflict=skipped_conflict,
        token_input_total=token_in,
        token_output_total=token_out,
        cost_usd=round(cost_usd, 6),
        elapsed_ms=elapsed_ms,
        error_code=first_error_code,
        error_message=error_message,
    )
    return SourceRunResult(
        run_id=run_id,
        source_id=source.id,
        status=run_status,
        total_fetched=total_fetched,
        total_new=total_new,
        total_skipped=total_skipped,
        total_failed=total_failed,
        token_input_total=token_in,
        token_output_total=token_out,
        cost_usd=round(cost_usd, 6),
        error_code=first_error_code,
        fallback_count=fallback_count,
        skipped_existing=skipped_existing,
        skipped_rule_noise=skipped_rule_noise,
        skipped_distilled_noise=skipped_distilled_noise,
        skipped_conflict=skipped_conflict,
    )


@budgeted("radar_run")
async def run_radar_sync(
    pool: Any,
    *,
    triggered_by: str = "cron",
    source_ids: set[str] | None = None,
    adapter: ResearchEngineAdapter | None = None,
    fetchers: dict[str, SourceFetcher] | None = None,
    document_fetcher: SafeFetcher = safe_fetch,
    generate_brief: BriefGenerator = _generate_brief,
    generation_timeout_seconds: float | None = None,
    distilled_scorer: DistilledScorerFn | None = None,
    monitor: Any | None = None,
    embedding_scorer: EmbeddingScorerFn | None = None,
    source_concurrency: int | None = None,
    candidate_concurrency: int | None = None,
    include_auto_paused: bool = False,
) -> RadarSyncResult:
    """Run all enabled sources independently and return source-level results."""

    if triggered_by not in {"cron", "admin"}:
        raise ValueError("triggered_by must be cron or admin")
    if generation_timeout_seconds is None:
        try:
            generation_timeout_seconds = float(os.environ.get("RADAR_BRIEF_TIMEOUT_SECONDS", "300"))
        except ValueError:
            generation_timeout_seconds = 300.0
        if not math.isfinite(generation_timeout_seconds):
            generation_timeout_seconds = 300.0
        generation_timeout_seconds = max(60.0, min(generation_timeout_seconds, 900.0))
    sources = await load_enabled_sources(
        pool,
        source_ids=source_ids,
        include_auto_paused=include_auto_paused,
    )
    engine = adapter or build_adapter()
    batch_id = str(uuid.uuid4())
    source_semaphore = asyncio.Semaphore(max(1, source_concurrency or RADAR_SOURCE_CONCURRENCY))
    quota_circuit = _ModelQuotaCircuit()

    async def _run_bounded(source: RadarSource) -> SourceRunResult:
        async with source_semaphore:
            return await _run_source(
                pool,
                source=source,
                triggered_by=triggered_by,
                adapter=engine,
                fetchers=fetchers,
                document_fetcher=document_fetcher,
                generate_brief=generate_brief,
                generation_timeout_seconds=generation_timeout_seconds,
                distilled_scorer=distilled_scorer,
                monitor=monitor,
                embedding_scorer=embedding_scorer,
                candidate_concurrency=candidate_concurrency,
                quota_circuit=quota_circuit,
            )

    results = await asyncio.gather(
        *(_run_bounded(source) for source in sources)
    )
    return RadarSyncResult(
        batch_id=batch_id,
        runs=tuple(results),
        quota_stopped=quota_circuit.tripped,
    )


@budgeted("radar_run")
async def run_radar_pipeline(
    pool: Any,
    *,
    target_date: date | None = None,
    **sync_kwargs: Any,
) -> RadarPipelineResult:
    """Run sync, post-processing and enrichment.

    Enrichment only sees summaries inserted by this sync's source-run IDs.
    Later-stage failures do not roll back successfully persisted earlier
    stages; they are returned for reporting and can be retried independently.
    """
    sync_result = await run_radar_sync(pool, **sync_kwargs)
    if sync_result.quota_stopped:
        # The model allowance is gone for this run. Retries, missing-score
        # backfill and enrichment would only spend the same exhausted allowance;
        # deferred candidates are picked up by the next sync.
        logger.warning(
            "ai-engine.radar.model_quota_stopped",
            extra={"batch_id": sync_result.batch_id},
        )
        return RadarPipelineResult(
            sync=sync_result,
            enriched_count=0,
            enrichment_elapsed_ms=0,
            enrichment_error=None,
        )
    all_runs = list(sync_result.runs)
    quota_stopped = False
    triggered_by = str(sync_kwargs.get("triggered_by", "cron"))
    # Retry only the sources that failed or were partial. Successful sources
    # are never re-fetched, so a flaky upstream cannot duplicate the whole
    # daily batch. The retry creates its own run record for observability.
    if RADAR_SOURCE_RETRIES > 0:
        for attempt in range(RADAR_SOURCE_RETRIES):
            retry_source_ids = _retryable_latest_source_ids(all_runs)
            if not retry_source_ids:
                break
            if any(
                result.error_code in {"UPSTREAM_RATE_LIMITED", "AI_ENGINE_UNAVAILABLE"}
                for result in all_runs
                if result.source_id in retry_source_ids
            ):
                delay = RADAR_RATE_LIMIT_RETRY_BACKOFF_SECONDS * (attempt + 1)
            else:
                delay = RADAR_SOURCE_RETRY_BACKOFF_SECONDS * (attempt + 1)
            if delay:
                await asyncio.sleep(delay)
            retry_result = await run_radar_sync(
                pool,
                **{
                    **sync_kwargs,
                    "source_ids": retry_source_ids,
                },
            )
            all_runs.extend(retry_result.runs)
            if retry_result.quota_stopped:
                quota_stopped = True
                break
    sync_result = RadarSyncResult(
        batch_id=sync_result.batch_id,
        runs=tuple(all_runs),
        quota_stopped=quota_stopped,
    )
    if sync_result.quota_stopped or not radar_enrichment_enabled():
        # A retry can exhaust the allowance too. Keep the stop signal for
        # operator alerts and skip all remaining model-dependent stages.
        # Browser mode deliberately stops after discovery and metadata-based
        # ordering. The original URL remains the reading source; no automatic
        # article/Zread fetch, enrichment, or post-enrichment review is queued.
        return RadarPipelineResult(
            sync=sync_result,
            enriched_count=0,
            enrichment_elapsed_ms=0,
            enrichment_error=None,
        )

    started = time.monotonic()
    try:
        from ai_engine.radar.candidate_postprocessor import (
            score_missing_candidates,
        )
        from ai_engine.radar.enrichment_worker import run_enrichment_for_pending

        total_new = sum(run.total_new for run in sync_result.runs)
        await score_missing_candidates(
            pool,
            limit=max(20, total_new),
        )
        enriched_count = 0
        enrichment_attempts = RADAR_ENRICHMENT_RETRIES if triggered_by == "cron" else 0
        enrichment_limit = max(50, total_new) if triggered_by == "cron" else max(1, total_new)
        enrichment_started_at = datetime.now(timezone.utc)
        for attempt in range(enrichment_attempts + 1):
            enriched_count += await run_enrichment_for_pending(
                pool,
                limit=enrichment_limit,
                sync_run_ids=tuple(run.run_id for run in sync_result.runs),
            )
            if attempt < RADAR_ENRICHMENT_RETRIES:
                await asyncio.sleep(2.0 * (attempt + 1))
        # Enrichment can replace a pending/short source capture with the real
        # article. Only score after that replacement; otherwise the fallback
        # snippet can be incorrectly persisted as tier=noise.
        if enriched_count > 0:
            await score_missing_candidates(
                pool,
                limit=max(20, enriched_count),
                sync_run_ids=tuple(run.run_id for run in sync_result.runs),
                original_fetched_since=enrichment_started_at,
                rescore=True,
            )
        enrichment_error = None
    except Exception as exc:
        enriched_count = 0
        enrichment_error = f"{type(exc).__name__}: {str(exc)[:200]}"
        logger.warning(
            "ai-engine.radar.enrichment_stage_failed",
            extra={"error_type": type(exc).__name__},
        )
    enrichment_elapsed_ms = int((time.monotonic() - started) * 1000)
    return RadarPipelineResult(
        sync=sync_result,
        enriched_count=enriched_count,
        enrichment_elapsed_ms=enrichment_elapsed_ms,
        enrichment_error=enrichment_error,
    )


async def retry_radar_run(
    pool: Any,
    run_id: str,
    *,
    adapter: ResearchEngineAdapter | None = None,
    fetchers: dict[str, SourceFetcher] | None = None,
    document_fetcher: SafeFetcher = safe_fetch,
    generate_brief: BriefGenerator = _generate_brief,
    distilled_scorer: DistilledScorerFn | None = None,
    monitor: Any | None = None,
    embedding_scorer: EmbeddingScorerFn | None = None,
    candidate_concurrency: int | None = None,
) -> RadarSyncResult:
    async with pool.connection() as conn:
        row = await (
            await conn.execute(
                'SELECT "sourceId" FROM "radar_sync_runs" WHERE "id" = %s ',
                (run_id,),
            )
        ).fetchone()
    if row is None:
        raise LookupError("retryable radar run not found")
    source_id = str(cast(dict[str, Any], row)["sourceId"])
    return await run_radar_sync(
        pool,
        triggered_by="admin",
        source_ids={source_id},
        include_auto_paused=True,
        adapter=adapter,
        fetchers=fetchers,
        document_fetcher=document_fetcher,
        generate_brief=generate_brief,
        distilled_scorer=distilled_scorer,
        monitor=monitor,
        embedding_scorer=embedding_scorer,
        candidate_concurrency=candidate_concurrency,
    )


__all__ = [
    "RadarPipelineResult",
    "RadarSyncResult",
    "SourceRunResult",
    "retry_radar_run",
    "run_radar_pipeline",
    "run_radar_sync",
]
