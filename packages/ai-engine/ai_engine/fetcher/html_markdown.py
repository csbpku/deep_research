"""Safe HTML-to-Markdown conversion and title extraction helpers."""

from __future__ import annotations

import re

from ai_engine.fetcher.safe_fetch import FetchedDocument
from ai_engine.markdown_pipeline import normalize_markdown


def _strip_dangerous_html(text: str) -> str:
    """Lightweight Markdown-only HTML sanitiser.

    Removes <script>/<style>/<iframe>/<object>/<embed>, inline on* event
    handlers, and dangerous javascript:/data: URLs before conversion so raw
    active HTML is never persisted.
    """
    for tag in ("script", "style", "iframe", "object", "embed"):
        pattern = re.compile(
            rf"<\s*{tag}\b[^>]*>.*?<\s*/\s*{tag}\s*>",
            flags=re.DOTALL | re.IGNORECASE,
        )
        text = pattern.sub("", text)
        text = re.sub(
            rf"<\s*{tag}\b[^>]*>",
            "",
            text,
            flags=re.IGNORECASE,
        )
    text = re.sub(
        r"\s+on[a-z]+\s*=\s*(?:\"[^\"]*\"|'[^']*'|[^\s>]+)",
        "",
        text,
        flags=re.IGNORECASE,
    )
    text = re.sub(
        r'(?:href|src|xlink:href)\s*=\s*"(?:javascript|data):[^"]*"',
        "",
        text,
        flags=re.IGNORECASE,
    )
    return text


def html_to_markdown(html: str) -> str:
    """Convert fetched HTML to safe, structured Markdown.

    A structure-preserving DOM converter is preferred for article pages.
    Trafilatura remains a fallback for malformed or unusual pages.
    """
    safe = _strip_dangerous_html(html)
    try:
        from ai_engine.radar.structured_html import structured_html_to_markdown

        structured = structured_html_to_markdown(safe)
        if len(structured.strip()) >= 40:
            return normalize_markdown(structured)
    except Exception:
        pass
    try:
        import trafilatura

        extracted = trafilatura.extract(
            safe,
            output_format="markdown",
            include_comments=False,
            include_tables=True,
            include_links=True,
            favor_precision=True,
        )
        if extracted and len(extracted.strip()) >= 40:
            return normalize_markdown(extracted)
    except Exception:
        pass

    text = (
        safe.replace("&nbsp;", " ")
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", '"')
        .replace("&#39;", "'")
    )
    text = re.sub(r"<[^>]+>", " ", text)
    return normalize_markdown(re.sub(r"\s+", " ", text).strip())


def _infer_title(doc: FetchedDocument, body_md: str) -> str:
    """Extract a reasonable title from <title> tag or first non-empty line."""
    raw = doc.content.decode("utf-8", errors="replace")
    m = re.search(r"<title[^>]*>(.*?)</title>", raw, flags=re.DOTALL | re.IGNORECASE)
    if m:
        title = re.sub(r"\s+", " ", m.group(1)).strip()
        return title[:300]
    first = body_md.strip().splitlines()
    if first:
        return first[0][:300]
    return "Untitled"
