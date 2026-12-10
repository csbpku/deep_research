"""Vendor-independent evidence, official coverage and output contracts.

These rules are shared unchanged with the legacy adapter during golden A/B.
No vendor SDK or process-wide environment mutation belongs in this module.
"""
from __future__ import annotations

import logging
import os
import re
from dataclasses import replace
from typing import Iterable, cast
from urllib.parse import parse_qs, parse_qsl, unquote, urlencode, urlsplit, urlunsplit

from ai_engine.adapters.base import AdapterSource
from ai_engine.contracts.states import AI_JOB_STEP, AiJobStep
from ai_engine.fetcher.ai_source_urls import _html_to_text
from ai_engine.untrusted_text import (
    EXTERNAL_INSTRUCTION_MARKER as _EXTERNAL_INSTRUCTION_MARKER,
    sanitize_external_instruction_text as _sanitize_external_instruction_text,
)

logger = logging.getLogger(__name__)

_COMPARISON_TOPIC_MARKERS = re.compile(
    r"(?:\b(?:compare|comparison|versus|vs|against|trade[- ]?offs?|"
    r"differences?|choices?|pros?\s+(?:and|&)\s+cons?)\b|"
    r"比较|对比|取舍|区别|差异|选择)",
    re.IGNORECASE,
)

_PRODUCT_CAPABILITY_SIGNALS = re.compile(
    r"(?:\b(?:deep\s+research|research\s+process|workflow|feature|capabilit(?:y|ies)|"
    r"product|experience|design)\b|研究|调研|流程|功能|能力|体验|设计|产品)",
    re.IGNORECASE,
)

def _has_explicit_comparison(topic: str | None, context: str | None = None) -> bool:
    """Detect a decision/comparison contract beyond named products.

    The Web planner stores confirmed comparison options in ``context`` while
    the legacy V1 path often keeps them only in the question, including
    ``vs`` / ``versus``. Both paths need the same decision-oriented report
    structure; otherwise a generic infrastructure comparison is silently
    treated as an open-ended summary.
    """
    text = f"{topic or ''}\n{context or ''}"
    if _COMPARISON_TOPIC_MARKERS.search(text):
        return True
    return bool(re.search(r"(?im)^\s*-\s*研究目标：\s*decide\b", text))

_OFFICIAL_RESEARCH_DOMAINS = {
    "claude": (
        "docs.anthropic.com",
        "platform.claude.com",
        "support.anthropic.com",
        "anthropic.com",
    ),
    "gemini": (
        "support.google.com",
        "blog.google",
        "deepmind.google",
        "ai.google.dev",
    ),
    "chatgpt": (
        "help.openai.com",
        "openai.com",
        "platform.openai.com",
        "developers.openai.com",
    ),
}

_OFFICIAL_RESEARCH_SEEDS = {
    "claude": (
        ("https://www.anthropic.com/engineering/multi-agent-research-system", "Anthropic · multi-agent research system"),
        ("https://platform.claude.com/docs/en/agents-and-tools/tool-use/overview", "Claude · tool use and agent loop"),
        ("https://support.anthropic.com/en/articles/11088861-using-research-on-claude", "Claude · using research"),
        ("https://docs.anthropic.com/en/docs/build-with-claude/citations", "Claude · citations"),
    ),
    "gemini": (
        ("https://ai.google.dev/gemini-api/docs/deep-research", "Gemini · Deep Research API"),
        ("https://ai.google.dev/gemini-api/docs/grounding", "Gemini · grounding with Google Search"),
    ),
    "chatgpt": (
        # These entry points were captured successfully in the admin runs on
        # 2026-09-02. Keep them as a bounded first-party baseline because
        # search engines often rank third-party comparisons above OpenAI's
        # own documentation for generic feature queries.
        ("https://help.openai.com/articles/10500283-deepresearch-faq", "ChatGPT · Deep research in ChatGPT"),
        ("https://developers.openai.com/cookbook/examples/deep_research_api/introduction_to_deep_research_api", "OpenAI · Deep Research API cookbook"),
        ("https://developers.openai.com/api/docs/guides/background", "OpenAI · background mode"),
        ("https://developers.openai.com/api/docs/models/o3-deep-research", "OpenAI · o3-deep-research model"),
    ),
}

_OFFICIAL_MIN_CAPTURED_SOURCES = 3

_SOURCE_SNIPPET_MAX_CHARS = 12000

_TRACKING_QUERY_KEYS = {
    "amp",
    "asuniq",
    "bhlid",
    "campaign",
    "category",
    "dates",
    "dclid",
    "feature",
    "fbclid",
    "gclid",
    "hl",
    "igshid",
    "lang",
    "locale",
    "mc_cid",
    "mc_eid",
    "mkt_tok",
    "msclkid",
    "ocid",
    "ref",
    "ref_",
    "referrer",
    "rd",
    "si",
    "src",
    "source",
    "trk",
    "trkcampaign",
    "_bhlid",
    "subjects",
}

_UNUSABLE_SOURCE_SNIPPET_MARKERS = (
    "enable javascript and cookies to continue",
    "checking your browser",
    "just a moment...",
    "access denied",
    "captcha",
    # A fetch can return HTTP 200 for a branded error page. Treat these as
    # discovered leads, not inspectable evidence, so a missing page cannot
    # satisfy a research-quality or product-coverage floor.
    "error 404",
    "page not found",
    "página no encontrada",
    "seite nicht gefunden",
    "页面不存在",
    "页面未找到",
)

def _usable_source_snippet(snippet: str | None) -> str | None:
    """Return an inspectable excerpt, excluding common anti-bot placeholders.

    A non-empty scraper response is not automatically evidence: protected
    pages frequently return a short challenge document with HTTP 200. Keep
    the URL as a discovered source, but do not present that boilerplate as
    something that supports a conclusion.
    """
    if not isinstance(snippet, str):
        return None
    raw_clean = snippet[:_SOURCE_SNIPPET_MAX_CHARS]
    if not raw_clean.strip():
        return None
    sanitized, instruction_flagged = _sanitize_external_instruction_text(raw_clean)
    clean = " ".join(sanitized.split())
    if instruction_flagged:
        # A page containing only an instruction is not evidence. Preserve a
        # URL-only discovery instead of letting the redaction marker satisfy
        # an option/dimension coverage cell.
        substantive = clean.replace(_EXTERNAL_INSTRUCTION_MARKER, " ").strip()
        if len(substantive) < 40:
            return None
    lowered = clean.casefold()
    if any(marker in lowered for marker in _UNUSABLE_SOURCE_SNIPPET_MARKERS):
        return None
    return clean

def _is_tracking_query_key(key: str) -> bool:
    normalized = key.casefold().lstrip("?")
    return (
        normalized in _TRACKING_QUERY_KEYS
        or normalized.startswith("utm_")
        or normalized.startswith("__hs")
        or normalized.endswith("_page")
    )

def _canonicalize_web_url(value: str) -> str:
    """Return a stable identity for one web page, without losing meaningful query data.

    Search providers commonly emit the same page with fragments, ``www``
    variants, AMP/tracking parameters, and different query ordering. Those
    variants are not independent evidence. Keep business parameters (for
    example ``id=...`` or ``q=...``), but remove only well-known attribution
    keys so a canonical URL remains safe to open and cite.
    """
    raw = value.strip()
    try:
        parsed = urlsplit(raw)
        hostname = parsed.hostname
        if parsed.scheme.lower() not in {"http", "https"} or not hostname:
            return raw
        host = hostname.lower().removeprefix("www.")
        try:
            port = parsed.port
        except ValueError:
            return raw
        default_port = (parsed.scheme.lower() == "http" and port == 80) or (
            parsed.scheme.lower() == "https" and port == 443
        )
        netloc = host
        if port is not None and not default_port:
            netloc = f"{netloc}:{port}"
        path = parsed.path or "/"
        if path != "/":
            path = path.rstrip("/") or "/"
        query_pairs = [
            (key, item)
            for key, item in parse_qsl(parsed.query, keep_blank_values=True)
            if not _is_tracking_query_key(key)
        ]
        query_pairs.sort()
        return urlunsplit(
            (parsed.scheme.lower(), netloc, path, urlencode(query_pairs), "")
        )
    except ValueError:
        return raw

def _source_url(source: AdapterSource) -> str | None:
    ref = source.source_ref if isinstance(source.source_ref, dict) else {}
    value = ref.get("value")
    return value.strip() if isinstance(value, str) and _is_web_source_url(value) else None

def _normalize_adapter_source(source: AdapterSource) -> AdapterSource:
    """Normalize URL identity and href together before any merge or count."""
    url = _source_url(source)
    if url is None:
        return source
    canonical = _canonicalize_web_url(url)
    ref = dict(source.source_ref)
    ref["value"] = canonical
    safe_snippet = _usable_source_snippet(source.snippet)
    if safe_snippet is not None and _EXTERNAL_INSTRUCTION_MARKER in safe_snippet:
        ref["externalContentWarning"] = True
    if canonical == source.canonical_key and url == canonical and safe_snippet == source.snippet and ref == source.source_ref:
        return source
    return replace(source, source_ref=ref, canonical_key=canonical, snippet=safe_snippet)

def _official_query_domains(topic: str, context: str | None = None) -> tuple[str, ...]:
    """Infer a first-party boundary for explicit or capability comparisons.

    A user does not need to write the word "official" to ask which product
    actually supports a workflow. When two or more named products are being
    compared on capabilities, first-party material is the only safe baseline
    for product behavior. Broader benchmark or market questions still need an
    explicit official/docs signal before this function narrows the web scope.
    """
    normalized = f"{topic}\n{context or ''}".lower()
    explicit_official_request = any(
        marker in normalized
        for marker in ("official", "documentation", "docs", "官方", "文档")
    )
    product_markers = (
        ("claude", "anthropic"),
        ("gemini",),
        ("chatgpt", "openai"),
    )
    named_products = sum(
        1 for markers in product_markers if any(marker in normalized for marker in markers)
    )
    capability_comparison = (
        named_products >= 2
        and bool(_COMPARISON_TOPIC_MARKERS.search(normalized))
        and bool(_PRODUCT_CAPABILITY_SIGNALS.search(normalized))
    )
    if not explicit_official_request and not capability_comparison:
        return ()
    domains: list[str] = []
    for product, product_domains in _OFFICIAL_RESEARCH_DOMAINS.items():
        if product in normalized or (
            product == "chatgpt" and "openai" in normalized
        ):
            domains.extend(product_domains)
    return tuple(dict.fromkeys(domains))

def _official_source_seeds(topic: str, context: str | None = None) -> tuple[tuple[str, str], ...]:
    """Return verified first-party anchors for an explicit official comparison.

    Seeds are deliberately separate from ``source_refs``: they are system
    anchors, not a claim that the user supplied or approved individual URLs.
    They are still fetched through the same safe fetcher and only captured
    bodies can enter the report or evidence ledger.
    """
    normalized = f"{topic}\n{context or ''}".lower()
    official_request = bool(_official_query_domains(topic, context))
    if not official_request:
        return ()
    products = []
    if "claude" in normalized or "anthropic" in normalized:
        products.append("claude")
    if "gemini" in normalized:
        products.append("gemini")
    if "chatgpt" in normalized or "openai" in normalized:
        products.append("chatgpt")
    return tuple(seed for product in products for seed in _OFFICIAL_RESEARCH_SEEDS[product])

def _official_seed_sources(topic: str, context: str | None = None) -> list[AdapterSource]:
    return [
        AdapterSource(
            source_ref={"type": "url", "value": _canonicalize_web_url(url)},
            canonical_key=_canonicalize_web_url(url),
            title=title,
            snippet=None,
            score=1.0,
            step_captured=cast("AiJobStep", AI_JOB_STEP["SEARCH"]),
            is_accessible=True,
            evidence_status="discovered",
        )
        for url, title in _official_source_seeds(topic, context)
    ]

def _official_source_coverage(
    topic: str,
    sources: Iterable[AdapterSource],
    context: str | None = None,
) -> dict[str, dict[str, object]]:
    """Summarize first-party coverage without equating discovery with proof."""
    if not _official_query_domains(topic, context):
        return {}
    normalized = f"{topic}\n{context or ''}".lower()
    products = (
        ("claude", "Claude", ("claude", "anthropic")),
        ("gemini", "Gemini", ("gemini",)),
        ("chatgpt", "ChatGPT / OpenAI", ("chatgpt", "openai")),
    )
    expected = [item for item in products if any(marker in normalized for marker in item[2])]
    coverage: dict[str, dict[str, object]] = {}
    for key, label, _ in expected:
        domains = set(_OFFICIAL_RESEARCH_DOMAINS[key])
        discovered_keys: set[str] = set()
        captured_keys: set[str] = set()
        for source in sources:
            ref = source.source_ref if isinstance(source.source_ref, dict) else {}
            value = ref.get("value")
            if ref.get("type") != "url" or not isinstance(value, str):
                continue
            host = (urlsplit(value).hostname or "").lower().removeprefix("www.")
            if host not in {domain.removeprefix("www.") for domain in domains}:
                continue
            key_value = _canonicalize_web_url(value)
            discovered_keys.add(key_value)
            if source.evidence_status == "fetched" and (source.snippet or "").strip():
                captured_keys.add(key_value)
        discovered = len(discovered_keys)
        captured = len(captured_keys)
        coverage[key] = {
            "label": label,
            "discovered": discovered,
            "captured": captured,
            "requiredCaptured": _OFFICIAL_MIN_CAPTURED_SOURCES,
            "status": (
                "covered"
                if captured >= _OFFICIAL_MIN_CAPTURED_SOURCES
                else "partial"
                if captured > 0
                else "pending"
                if discovered > 0
                else "missing"
            ),
        }
    return coverage

def _official_lane_queries(topic: str, context: str | None = None) -> list[dict[str, str]]:
    """Build atomic first-pass lanes across products and evidence dimensions.

    The recursive pass remains adaptive: it is generated from each lane's
    findings and follow-up questions. These deterministic lanes establish a
    product-level coverage floor before the tree follows evidence gaps. The
    first pass intentionally groups related dimensions into three research
    lanes; the second pass can then deepen whichever group is still weak.
    """
    normalized = f"{topic}\n{context or ''}".lower()
    if not _official_query_domains(topic, context):
        return []

    products: list[str] = []
    if "claude" in normalized or "anthropic" in normalized:
        products.append("Claude Research (Anthropic)")
    if "gemini" in normalized:
        products.append("Gemini Deep Research (Google)")
    if "chatgpt" in normalized or "openai" in normalized:
        products.append("ChatGPT Deep Research (OpenAI)")
    if not products:
        return []

    # Six evidence dimensions are grouped into three decision lanes. Each
    # product is therefore searched from three independent angles in the first
    # pass: scope/input, research/evidence, and lifecycle/output. This keeps a
    # comparison balanced without multiplying every small UI capability into
    # a separate expensive agent run; the adaptive pass can deepen the weak
    # lane after it has actual evidence.
    clusters = (
        (
            "研究前后：计划、范围与输入",
            "research planning, editable plan, user control, source scope, input sources, connected sources, and research boundaries",
        ),
        (
            "研究中：检索、工具与证据",
            "iterative search, reading loop, parallel agents, tools, citations, provenance, and inspectable evidence",
        ),
        (
            "研究后与交付：后台、追问、版本与导出",
            "background execution, interruption, progress, completion notification, follow-up, verification, revision, version history, sharing, output format, and export",
        ),
    )
    lanes: list[dict[str, str]] = []
    for product in products:
        product_key = "claude" if "Claude" in product else "gemini" if "Gemini" in product else "chatgpt"
        product_domains = _OFFICIAL_RESEARCH_DOMAINS[product_key]
        domain_hint = " OR ".join(f"site:{domain}" for domain in product_domains[:3])
        for label, search_terms in clusters:
            lanes.append(
                {
                    "query": (
                        f"{product} official documentation {search_terms}; {domain_hint}; "
                        "prefer first-party sources and return distinct pages"
                    ),
                    "researchGoal": (
                        f"核验 {product} 的「{label}」；只使用该产品官方原文，"
                        "缺失时记录证据缺口，不用其他产品的资料替代。"
                    ),
                }
            )
    return lanes

def _is_web_source_url(value: object) -> bool:
    """Return whether a source can be opened as a public web URL.

    Search providers can return opaque grounding handles (for example
    ``CAES…`` identifiers) alongside normal links.  They are useful inside a
    provider response but are not evidence a reader can inspect, so they must
    never enter our source ledger or source count.
    """
    if not isinstance(value, str) or not value.strip():
        return False
    parsed = urlsplit(value.strip())
    return parsed.scheme in {"http", "https"} and bool(parsed.netloc)

def _captured_sources(sources: Iterable[AdapterSource]) -> list[AdapterSource]:
    """Return only sources with an inspectable body excerpt.

    Discovery is useful for progress, but it is not evidence. Keep this
    predicate next to the source counter so report references, link
    validation, and reviewer input cannot accidentally drift back to URL-only
    entries.
    """
    return [
        source
        for source in sources
        if source.evidence_status == "fetched" and _usable_source_snippet(source.snippet)
    ]

def _extract_source_body(html: str, url: str) -> str:
    """Extract the readable body used by the evidence ledger.

    A raw tag strip is safe but not useful for modern documentation sites:
    their first several thousand characters are often global navigation,
    language menus, and cookie controls.  That noise was enough to make a
    fetched page look like evidence while hiding the paragraph that actually
    supports a conclusion.  Prefer the project's existing article extractor
    and keep the old strip as a deterministic fallback for small or malformed
    documents.
    """
    try:
        from ai_engine.radar.structured_html import structured_html_to_markdown

        extracted = structured_html_to_markdown(html, url)
        if extracted.strip():
            return extracted
    except Exception:  # noqa: BLE001 - keep the conservative fallback below
        logger.debug("structured source body extraction failed", exc_info=True)

    # Prefer the project's structure-aware extractor for documentation and
    # article pages.  It removes page chrome from the selected article root;
    # trafilatura remains the fallback for sites whose markup has no usable
    # article/main container.
    try:
        import trafilatura

        fallback_extracted = trafilatura.extract(
            html,
            url=url,
            output_format="markdown",
            include_comments=False,
            include_tables=True,
            include_links=True,
            favor_precision=True,
        )
        if isinstance(fallback_extracted, str) and fallback_extracted.strip():
            return fallback_extracted
    except Exception:  # noqa: BLE001 - extraction must not fail a research run
        logger.debug("source body extraction failed", exc_info=True)

    return _html_to_text(html)

_REFERENCE_HEADING_RE = re.compile(
    r"(?im)^#{1,6}\s*(?:参考文献|参考资料|参考来源|References?|Sources?)\s*[:：]?\s*$"
)

def _strip_reference_section(report: str) -> str:
    """Remove any trailing reference section so we can rebuild it deterministically."""
    match = _REFERENCE_HEADING_RE.search(report)
    if not match:
        return report.strip()
    return report[:match.start()].rstrip()

def _url_source_label(url: str) -> str:
    parsed = urlsplit(url)
    host = parsed.netloc.lower().removeprefix("www.")
    if host in {"youtube.com", "youtu.be"}:
        video_id = parse_qs(parsed.query).get("v", [""])[0]
        if not video_id and parsed.path.strip("/"):
            video_id = parsed.path.strip("/").split("/")[-1]
        return f"YouTube 视频（{video_id}）" if video_id else "YouTube 视频"
    if host in {"arxiv.org", "openreview.net", "chatpaper.com"}:
        parts = [unquote(part) for part in parsed.path.split("/") if part]
        query_identifier = parse_qs(parsed.query).get("id", [""])[0]
        identifier = query_identifier or (parts[-1] if parts else host)
        return f"{host}（{identifier}）"
    parts = [unquote(part) for part in parsed.path.split("/") if part]
    slug = parts[-1] if parts else host
    slug = re.sub(r"\.(?:html?|pdf)$", "", slug, flags=re.IGNORECASE)
    slug = re.sub(r"[-_]+", " ", slug).strip()
    return f"{host}：{slug}" if slug else host

def _format_source_lines(
    sources: list[AdapterSource],
    *,
    include_excerpts: bool = False,
    excerpt_chars: int = 900,
    max_chars: int | None = None,
) -> str:
    """Format captured sources for prompts or the final bibliography.

    Excerpts are opt-in because the final bibliography should stay compact;
    the bounded claim-repair pass explicitly opts in so the repair model can
    reason from text that was actually captured in this run.
    """
    sources = _captured_sources(sources)
    title_counts: dict[str, int] = {}
    for source in sources:
        title = (source.title or "").strip()
        if title:
            title_counts[title] = title_counts.get(title, 0) + 1

    lines: list[str] = []
    for index, source in enumerate(sources, start=1):
        ref = source.source_ref if isinstance(source.source_ref, dict) else {}
        url = ref.get("value")
        title, _ = _sanitize_external_instruction_text((source.title or "").strip())
        if (
            (not title or title_counts.get(title, 0) > 1)
            and isinstance(url, str)
        ):
            title = _url_source_label(url)
        title = title or source.canonical_key or "来源"
        if isinstance(url, str) and url.startswith(("http://", "https://")):
            line = f"{index}. [{title}]({url})"
        elif isinstance(url, str):
            line = f"{index}. {title} ({url})"
        else:
            line = f"{index}. {title}"
        if include_excerpts:
            excerpt = _usable_source_snippet(source.snippet)
            if excerpt:
                line += f"\n   原文摘录：{excerpt[:max(120, excerpt_chars)]}"
        candidate = "\n".join((*lines, line))
        if max_chars is not None and lines and len(candidate) > max_chars:
            break
        lines.append(line)
    return "\n".join(lines)

def _append_references(
    report: str,
    sources: list[AdapterSource],
    *,
    report_type: str | None = None,
) -> str:
    if report_type in {"web_brief", "learning_path", "comparison_matrix"}:
        # These artifacts bind every claim inline with [S#]; a trailing
        # bibliography duplicates that evidence and breaks the page contract.
        return _strip_reference_section(report)
    captured_sources = _captured_sources(sources)
    if not captured_sources:
        return report
    body = _strip_reference_section(report)
    return f"{body.rstrip()}\n\n## 参考文献\n\n{_format_source_lines(captured_sources)}"

def _report_budget(name: str, default: int, minimum: int, maximum: int) -> int:
    try:
        value = int(os.environ.get(name, str(default)))
    except (TypeError, ValueError):
        value = default
    return min(max(value, minimum), maximum)

def _format_evidence_packet(
    sources: list[AdapterSource],
    *,
    excerpt_chars: int | None = None,
    max_chars: int | None = None,
) -> str:
    """Render captured evidence with stable ids for report writing.

    Raw URLs are a weak citation protocol: a model can copy a nearby seed URL,
    add a locale path, or otherwise produce a plausible link that is not in
    the final evidence ledger. Stable ids make the report writer choose from
    the bounded packet; the adapter materializes those ids into real links
    after generation.
    """
    if excerpt_chars is None:
        excerpt_chars = _report_budget("REPORT_EVIDENCE_EXCERPT_CHARS", 12000, 120, 12000)
    if max_chars is None:
        max_chars = _report_budget("REPORT_EVIDENCE_MAX_CHARS", 120000, 24000, 500000)
    lines: list[str] = []
    captured = _captured_sources(sources)
    # Reserve space for every citation before allocating excerpt space. A
    # prefix-only packet used to silently exclude later captured sources.
    headers: list[str] = []
    for index, source in enumerate(captured, start=1):
        ref = source.source_ref if isinstance(source.source_ref, dict) else {}
        location = str(ref.get("value") or source.canonical_key)[:260]
        title, _ = _sanitize_external_instruction_text(" ".join((source.title or "来源").split()))
        headers.append(f"[S{index}] {title[:140]}\n来源地址：{location}\n原文摘录：")
    available = max_chars - sum(len(header) + 2 for header in headers)
    per_source = min(excerpt_chars, max(0, available // max(1, len(captured))))
    for header, source in zip(headers, captured, strict=True):
        excerpt = _usable_source_snippet(source.snippet)
        line = (
            f"{header}{excerpt[:per_source] if excerpt else '(没有保存原文摘录)'}"
        )
        lines.append(line)
    return "\n\n".join(lines)

def _materialize_evidence_citations(
    report: str,
    sources: list[AdapterSource],
    *,
    compact: bool = False,
    plain_matrix: bool = False,
) -> str:
    """Turn writer-produced evidence ids into deterministic Markdown links.

    ``plain_matrix`` keeps only the ``[S#]`` label. It is named for the
    comparison matrix, where a full link makes a cell unreadable, and is also
    used for the learning path: its opening and concept table are dense, and a
    ten-character label is the maximum they can carry.
    """
    captured = _captured_sources(sources)
    if not captured:
        return report

    def replace(match: re.Match[str]) -> str:
        raw_index = match.group("index") or match.group("full_index")
        index = int(raw_index)
        if index < 1 or index > len(captured):
            return "（来源编号未匹配）"
        source = captured[index - 1]
        ref = source.source_ref if isinstance(source.source_ref, dict) else {}
        value = ref.get("value")
        title = " ".join((source.title or f"来源 S{index}").split())[:120]
        if isinstance(value, str) and _is_web_source_url(value):
            if plain_matrix:
                return f"[S{index}]"
            label = f"S{index}" if compact else title
            return f"[{label}]({value})"
        return f"（{title}，来源 S{index}）"

    # Accept the compact form we ask the model to use and a full-width variant
    # that Chinese writers occasionally emit. Do not interpret arbitrary
    # numeric bracket text as a citation.
    materialized = re.sub(
        r"(?:\[S(?P<index>\d+)\](?!\()|【S(?P<full_index>\d+)】)",
        replace,
        report,
    )
    # Adjacent citations such as [S1][S2] otherwise render as one run of
    # concatenated titles with no visual separation.
    return re.sub(r"\]\((https?://[^)\s]+)\)\[", r"](\1) [", materialized)

def _intent_report_contract(objective: str) -> str | None:
    """Return the artifact shape for a non-comparison research intent.

    The evidence rules are shared; only the reader's job changes. Calling this
    out explicitly keeps "learn" from turning into a procurement memo and
    "investigate" from turning into a generic best-practices essay.
    """
    if objective == "learn":
        return (
            "这是学习型调研，不是采购建议或选型报告。必须输出完整 Markdown 中文教程，并按以下顺序组织：\n"
            "1. `## 一句话回答`：用 2-3 句话说明它是什么、解决什么问题；\n"
            "2. `## 心智模型`：列出 5-7 个核心概念及它们之间的关系，先用直觉解释再给术语；\n"
            "3. `## 分层解释`：从最小可用例子出发，逐层解释工作原理、关键机制和为什么这样设计；\n"
            "4. `## 可运行示例`：给出能直接执行或复现的最小代码/命令，并解释每一步；\n"
            "5. `## 边界与常见误区`：说明什么时候不适用、容易误解的点，以及错误使用会发生什么；\n"
            "6. `## 覆盖检查`：用表格只列研究计划中的必答问题，标记‘有证据 / 未知 / 冲突’，并给出 [S#] 或说明缺口；完成标准不要混进表格；\n"
            "7. `## 自检`：先逐条写‘完成标准：已满足/未满足’，再给出 3 个由浅入深的问题；每题必须紧跟‘答案要点：’和至少一句答案，不能只写问题；\n"
            "8. `## 一手来源与下一步`：列出官方文档、源码或规范，并给出一个最小的下一步练习。\n"
            "每个事实性判断尽量紧邻 [S#]；行内引用只写 [S#]，完整链接放到参考来源；没有直接证据就写‘本轮未确认’。不要堆砌链接，"
            "不要用大段产品对比替代机制解释。\n"
        )
    if objective == "investigate":
        return (
            "这是机制分析，不是产品推荐。必须输出完整 Markdown 中文分析，并按以下顺序组织：\n"
            "1. `## 现象与范围`：描述要解释的现象、发生条件和已知事实；\n"
            "2. `## 竞争假设`：列出 2-4 个能解释现象的假设，说明每个假设的预测；\n"
            "3. `## 证据`：分别列出支持/反对每个假设的直接证据，标 [S#]；每个假设最多 3 条支持、2 条限制，每条一句，同一来源不要重复挂；版本差异用表格而不是长段落；\n"
            "4. `## 判别性证据`：指出哪些证据能区分假设，哪些只是共同背景；\n"
            "5. `## 结论与置信度`：第一行写 `**结论性质：**`，说明当前证据能支持到什么程度（条件性结论 / 可定位单一根因），再给最可信解释、适用条件和置信度；\n"
            "6. `## 剩余不确定性`：最多 3 个未排除假设、最多 3 个最小验证实验，按判别力排序，每条一句；\n"
            "7. `## 覆盖检查`：用表格逐行列出研究计划中的每个必答问题，标记‘有证据 / 未知 / 冲突’，并给出 [S#] 或说明缺口。\n"
            "不要把相关当因果，不要用‘最佳实践’替代机制解释。没有直接证据就写‘本轮未确认’。"
            "行内引用只写 [S#]，完整链接放在参考来源；同一段不要重复挂同一编号。\n"
        )
    if objective == "explore":
        return (
            "这是主题概览，不是决策报告。必须输出完整 Markdown 中文地图，并按以下顺序组织：\n"
            "1. `## 一句话概览`：这个主题是什么、为什么现在值得关注；\n"
            "2. `## 主题地图`：按 3-5 个分支组织关键概念、参与者和典型做法；\n"
            "3. `## 关键问题`：列出进入这个主题必须先回答的 4-6 个问题；\n"
            "4. `## 主要方向与分歧`：说明不同路线/阵营的差异和各自适用条件；\n"
            "5. `## 证据缺口`：明确哪些判断只有二手资料或尚未确认；\n"
            "6. `## 下一步阅读`：给出按难度排序的一手来源和最小实践；\n"
            "7. `## 覆盖检查`：用表格逐行列出研究计划中的每个必答问题，标记‘有证据 / 未知 / 冲突’，并给出 [S#] 或说明缺口。\n"
            "概览不是罗列，不要为了覆盖而堆链接；每个分支至少给出一条可核对证据。\n"
        )
    return None

def _report_output_contract(
    topic: str | None = None,
    *,
    report_type: str = "research_report",
    context: str | None = None,
    report_length: str = "standard",
    objective: str | None = None,
) -> str:
    """Describe the smallest useful report, independent of a vendor prompt.

    A deep crawl is only valuable if the reader receives a decision surface.
    The contract is intentionally explicit: the writer may be concise, but it
    cannot replace synthesis with a source dump or silently fill an evidence
    gap from model memory.
    """
    normalized_type = str(report_type or "research_report").strip().lower()
    normalized_objective = str(objective).strip().lower() if objective else ""
    official_comparison = bool(topic and _official_lane_queries(topic, context))
    generic_comparison = _has_explicit_comparison(topic, context)

    if normalized_type == "learning_path":
        return (
            "这是学习路径，不是研究报告，也不是压缩后的长文。目标 2,400 字、最多 3,200 字，"
            "必须输出完整 Markdown，并严格按以下顺序组织：\n"
            "1. `## 90 秒回答`：只输出三行，每行以固定前缀开头——"
            "`- 是什么：`、`- 什么时候用：`、`- 什么时候不要用：`；第三行必须写成‘当 … 时不要…’或直接禁止动作，不能拿‘VACUUM 不归还空间’这类局限冒充边界；**先检查来源摘要里是否有明确的条件句**（如‘任何阻止 xmin 推进的因素…都会使清理无法进行’），有就引用并写进第三行；确实没有才写‘本轮未确认’；每行一句，不复述概念图，"
            "不写‘本节已压缩’之类的过程说明；\n"
            "2. `## 概念图`：用 Markdown 表格列出 4–6 个核心概念（4–6 行是硬要求，少于 4 行视为未完成；每格可以短，但不能少行）；`关系` 列必须说明它与其他概念如何关联，不能写‘-’‘相关’这类占位说法；不写长段落；\n"
            "3. `## 分层解释`：从已知到未知分三层，每层 1–2 段、合计不超过 850 字，三个 `###` 小标题都必须有正文；必须解释机制而不是罗列结论；\n"
            "4. `## 可运行示例`：给一个最小、可复制运行的例子，并说明预期输出（健康结果长什么样、异常结果长什么样）；没有实际运行过就写‘本轮未确认’，不要编造输出；\n"
            "5. `## 常见误区`：列 3 条，每条写‘误区 → 实际情况’，并在句末带 `[S#]`；至少一条必须说明什么情况下不应该使用它；\n"
            "6. `## 自检`：给 3 个能自查理解的问题，附一句话答案要点。\n"
            "重要事实在句末用 `[S#]`；没有证据就写‘本轮未确认’。"
            "不要写采购建议、不要给唯一推荐、不要输出参考文献章节。\n"
        )

    if normalized_type == "comparison_matrix":
        return (
            "这是对比矩阵，不是决策备忘，也不是完整报告。必须输出完整 Markdown，"
            "并严格按以下顺序组织：\n"
            "1. `# 对比主题`；\n"
            "2. `## 对比结论`：只在证据支持时给出条件性结论；不要给唯一推荐，不要写‘建议选择’；\n"
            "3. `## 对比矩阵`：Markdown 表格，每个候选方案只占一行，列是用户关心的决策维度；不要为同一方案按维度重复建行；"
            "每格必须是‘结论 + [S#]’、‘未知’或‘冲突’，禁止用推断填空；每格不超过 60 字、最多一句，长解释放到矩阵之外；\n"
            "4. `## 权重敏感性`：说明哪些约束或权重变化会改变结论，至少给出两组不同前提；\n"
            "5. `## 适用条件`：分别写每个方案在什么条件下更合适；\n"
            "6. `## 未知与冲突`：列出无法从证据得出的格子及原因；\n"
            "7. `## 下一步验证`：给出能区分方案的最小实验或核查动作。\n"
            "不要输出‘推荐方案/置信度’字段；对比的目标是把差异和不确定性讲清楚。"
            "不要输出参考文献章节，系统会从证据账本补上。\n"
        )

    if normalized_type == "slides":
        from ai_engine.contracts.artifacts import extract_slide_limit

        slide_count = extract_slide_limit(f"{topic or ''}\n{context or ''}", fallback=0)
        page_instruction = (
            f"总共 {slide_count} 页；封面和收尾页计入总页数，不额外增加参考文献页。\n"
            if slide_count else ""
        )
        comparison = official_comparison or generic_comparison
        comparison_hint = (
            "对于多产品比较，按产品和决策维度组织页面，确保每个产品都有单独的事实页；"
            if comparison
            else "围绕用户问题组织页面，不要为了凑页数拆分同一个判断。"
        )
        return (
            "这是 Slides 提纲，不是长篇研究报告。必须输出完整 Markdown，并严格使用以下格式：\n"
            "`# 演示标题`，随后是 `## Slide 1: 页面标题`、`## Slide 2: 页面标题` 等按顺序编号的页面。\n"
            "演示标题与页面标题是格式占位，必须替换为具体主题和本页判断，不得照抄占位词或整段用户指令。\n"
            "每页只承载一个核心判断或一个必要的过渡；每页最多 3 条短要点；每条尽量不超过 32 个中文字符；"
            "不要写长段落，不要把完整来源列表塞进页面。重要判断在对应要点末尾使用证据编号（如 [S2]）；"
            "没有直接证据就写‘本轮未确认’，不要用常识补全。最后一页必须是‘证据缺口与下一步’或等价标题，"
            "明确哪些结论仍需核验以及下一步动作。不要输出参考文献章节，系统会从证据账本补上。\n"
            f"{comparison_hint}{page_instruction}\n"
        )

    if normalized_type == "web_brief":
        comparison = official_comparison or generic_comparison
        learning = normalized_objective == "learn" or bool(re.search(
            r"学习|了解|入门|\blearn\b|\blearning\b",
            f"{topic or ''}\n{context or ''}",
            re.IGNORECASE,
        ))
        comparison_hint = (
            "如果是多产品比较，关键发现中必须保留可扫描的对比结构，并逐项标出‘本轮未确认’；\n"
            if comparison
            else "如果问题不是比较题，不要强行生成对比表；优先突出判断、依据、限制和行动。\n"
        )
        summary_instruction = (
            "此节写学习概览与入门顺序，不是采购建议"
            if learning else "先给出 3-6 条可扫描判断"
        )
        learning_instruction = (
            "用户目标是学习：重点解释概念、工作原理、如何上手与使用边界；"
            "下一步给出最小学习练习，结构化推荐给出学习路径。"
            "不要把学习问题改写成采购、预算或企业部署决策。\n"
            if learning else ""
        )
        length_hint = {
            "brief": "全文控制在 900 个中文字符以内（不含参考文献），详细报告不超过 250 字；只保留支撑判断所必需的内容。",
            "standard": "全文控制在 1800 个中文字符以内（不含参考文献）。",
            "deep": "全文控制在 3600 个中文字符以内（不含参考文献）。",
        }.get(report_length, "全文控制在 1800 个中文字符以内（不含参考文献）。")
        return (
            "这是独立的网页简报，不是 Slides，也不能用 Slides 的页面标记组织内容。必须输出完整 Markdown，"
            f"{length_hint}"
            "并按以下顺序组织：\n"
            "1. `# 标题`；\n"
            f"2. `## 决策摘要`：{summary_instruction}；\n"
            "3. `## 关键发现`：按主题展开已确认事实；\n"
            "4. `## 风险与限制`：列出证据不足、冲突和适用条件；\n"
            "5. `## 下一步行动`：给出可执行且可验证的动作；\n"
            "6. `## 详细报告`：补充解释、方法和限定条件；\n"
            "7. `## 证据缺口`：明确哪些重要问题不能从本轮资料推出。\n"
            "8. `## 结构化推荐`：必须逐行提供‘推荐方案：’、‘适用前提：’、‘不推荐条件：’、‘置信度：’、‘未确认风险：’、‘下一步验证动作：’。字段缺一不可；没有证据时明确写未确认。\n"
            "正文是阅读页面的事实来源：不要使用 `Slide N` 标记，不要输出思考过程或参考文献章节；"
            "重要判断尽量紧邻证据编号（如 [S2]），没有直接证据就写‘本轮未确认’。\n"
            f"{comparison_hint}{learning_instruction}"
        )

    intent_contract = _intent_report_contract(normalized_objective)
    if intent_contract:
        return intent_contract

    if official_comparison:
        return (
            "这是一个多产品能力对比。必须输出完整 Markdown 中文报告，并按以下顺序组织：\n"
            "1. `## 决策摘要`：给出 3-6 条最重要判断，逐条标注‘事实’、‘推断’或‘建议’；\n"
            "2. `## 研究范围与方法`：说明本轮实际查了哪些资料、资料边界和证据限制；\n"
            "3. `## 对比矩阵`：用表格比较每个被点名产品，至少覆盖研究计划与范围、检索与工具、来源与引用、后台执行、追问与修订、结果与导出；每个单元格没有直接证据就写‘本轮未确认’；\n"
            "4. `## 分产品发现`：分别说明 Claude、Gemini、ChatGPT / OpenAI 的已确认事实和不能确认的部分；\n"
            "5. `## 证据覆盖与冲突`：说明哪些判断有原文支持，哪些来源不足或相互冲突；\n"
            "6. `## 未确认项`：列出不能从已抓取正文推出的关键问题；\n"
            "7. `## 对本项目的建议`：只基于前述事实和明确推断给出取舍；\n"
            "8. `## 下一步行动`：给出可执行、可验证的下一步。\n"
            "9. `## 结构化推荐`：必须逐行提供‘推荐方案：’、‘适用前提：’、‘不推荐条件：’、‘置信度：’、‘未确认风险：’、‘下一步验证动作：’。字段缺一不可；没有证据时明确写未确认。\n"
        )
    if generic_comparison:
        confirmed_context = " ".join(str(context or "").split())[:400]
        context_hint = (
            f"用户确认的维度与约束：{confirmed_context}。对比矩阵和后续发现必须覆盖这些维度；"
            if confirmed_context
            else ""
        )
        return (
            "这是一个明确的方案/路径对比。必须输出完整 Markdown 中文报告，并按以下顺序组织：\n"
            f"{context_hint}\n"
            "1. `## 决策摘要`：先给出当前证据支持的选型结论；如果证据不足，明确写‘暂不能定案’以及缺什么；\n"
            "2. `## 研究范围与方法`：列出本轮实际覆盖的每个方案、资料边界和证据限制；\n"
            "3. `## 对比矩阵`：逐项比较用户点名的方案，使用用户问题和研究方案中适用的决策维度；每个单元格没有直接证据就写‘本轮未确认’；\n"
            "4. `## 分方案发现`：分别说明每个方案的事实、优势、限制和适用前提，不能用一方资料替代另一方；\n"
            "5. `## 取舍与结论`：把事实、基于事实的推断和建议分开，明确结论适用的前提；\n"
            "6. `## 证据覆盖与未确认项`：指出哪一方或哪一个关键维度没有可核对正文，不能把未查到当成没有；\n"
            "7. `## 下一步行动`：给出最小成本、可执行且能区分两种方案的验证动作。\n"
            "8. `## 结构化推荐`：必须逐行提供‘推荐方案：’、‘适用前提：’、‘不推荐条件：’、‘置信度：’、‘未确认风险：’、‘下一步验证动作：’。字段缺一不可；没有证据时明确写未确认。\n"
        )
    return (
        "必须输出完整 Markdown 中文报告，并按以下顺序组织：\n"
        "1. `## 决策摘要`：先给出结论和适用条件；\n"
        "2. `## 研究范围与方法`：说明资料边界、检索方式和证据限制；\n"
        "3. `## 关键发现`：按主题整理已确认事实；\n"
        "4. `## 证据覆盖与未确认项`：明确证据缺口、冲突和不能推出的结论；\n"
        "5. `## 建议与下一步行动`：区分事实、推断和建议，并给出可验证动作。\n"
    )

def _resolved_internal_sources(
    source_refs: tuple[dict[str, str | bool], ...],
) -> list[AdapterSource]:
    sources: list[AdapterSource] = []
    for ref in source_refs:
        kind = ref.get("type")
        value = ref.get("value")
        snippet = ref.get("resolvedSnippet")
        if kind not in {"summary", "research"} or not isinstance(value, str):
            continue
        if not isinstance(snippet, str) or not snippet.strip():
            continue
        source_ref: dict[str, str | bool] = {"type": kind, "value": value}
        if isinstance(ref.get("required"), bool):
            source_ref["required"] = ref["required"]
        if ref.get("auto") is True:
            source_ref["auto"] = True
        sources.append(
            _normalize_adapter_source(AdapterSource(
                source_ref=source_ref,
                canonical_key=value,
                title=str(ref.get("resolvedTitle") or value),
                snippet=snippet,
                score=1.0,
                step_captured=cast("AiJobStep", AI_JOB_STEP["SEARCH"]),
                is_accessible=True,
            ))
        )
    return sources
