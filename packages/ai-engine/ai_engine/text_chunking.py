"""Token-budgeted, structure-aware splitting for transient LLM inputs."""

from __future__ import annotations

import re
import unicodedata
from dataclasses import dataclass


@dataclass(frozen=True, slots=True)
class TextChunk:
    index: int
    start: int
    end: int
    text: str
    section: str


def count_text_tokens(text: str, *, reading_context: bool = False) -> int:
    """Linear offline estimate; monetary reservations stay conservative.

    Reading context routing uses 1.3 tokens/CJK character and four ASCII
    characters/token. This is a routing estimate, never a quota settlement.
    Non-CJK scripts and symbols retain their conservative allowance.
    """
    total = ascii_run = whitespace_run = newlines = cjk = 0
    for char in text:
        if char.isascii() and char.isalnum():
            if whitespace_run:
                total += max(1, newlines)
                whitespace_run = newlines = 0
            ascii_run += 1
            continue
        if ascii_run:
            divisor = 4 if reading_context else 3
            total += (ascii_run + divisor - 1) // divisor
            ascii_run = 0
        if char in " \t\r\n":
            whitespace_run += 1
            newlines += int(char == "\n")
            continue
        if whitespace_run:
            total += max(1, newlines)
            whitespace_run = newlines = 0
        if reading_context and "\u3400" <= char <= "\u9fff":
            cjk += 1
        elif char.isascii() or char.isspace():
            total += 1
        else:
            total += 3 if unicodedata.category(char).startswith("S") else 2
    divisor = 4 if reading_context else 3
    return total + (ascii_run + divisor - 1) // divisor + (max(1, newlines) if whitespace_run else 0) + (cjk * 13 + 9) // 10


def split_text_by_token_budget(text: str, max_tokens: int) -> list[TextChunk]:
    """Split losslessly, preferring Markdown section and paragraph boundaries."""
    if not text:
        return []
    if max_tokens < 3:
        raise ValueError("max_tokens must be at least 3")
    if count_text_tokens(text) <= max_tokens:
        return [TextChunk(1, 0, len(text), text, _section_at(text, 0))]

    chunks: list[TextChunk] = []
    start = 0
    while start < len(text):
        remaining = len(text) - start
        size = min(remaining, max_tokens * 4)
        token_count = count_text_tokens(text[start:start + size])
        while token_count > max_tokens:
            next_size = max(1, int(size * max_tokens / token_count * 0.9))
            size = min(size - 1, next_size) if size > 1 else 1
            token_count = count_text_tokens(text[start:start + size])

        upper = start + size
        end = _preferred_boundary(text, start, upper)
        if count_text_tokens(text[start:end]) > max_tokens:
            end = upper
        if end <= start:
            end = upper

        chunks.append(TextChunk(
            index=len(chunks) + 1,
            start=start,
            end=end,
            text=text[start:end],
            section=_section_at(text, start),
        ))
        start = end

    return chunks


def _preferred_boundary(text: str, start: int, upper: int) -> int:
    if upper >= len(text):
        return len(text)
    floor = start + max(1, (upper - start) * 3 // 5)
    paragraph_boundaries = [
        match.end()
        for match in re.compile(r"\n[ \t]*\n+").finditer(text, floor, upper)
    ]
    if paragraph_boundaries:
        return paragraph_boundaries[-1]
    line_boundaries = [
        match.end()
        for match in re.compile(r"\n").finditer(text, floor, upper)
    ]
    return line_boundaries[-1] if line_boundaries else upper


def _section_at(text: str, offset: int) -> str:
    headings: list[tuple[int, str]] = []
    # Horizontal whitespace only; never classify an unbounded flattened
    # body as a heading or a partial prefix as a new heading.
    heading_re = re.compile(r"(?m)^(#{1,6})[ \t]+([^\r\n]{1,160}?)[ \t]*#*[ \t]*$")
    for match in heading_re.finditer(text):
        if match.start() > offset:
            break
        level = len(match.group(1))
        headings = [item for item in headings if item[0] < level]
        headings.append((level, match.group(2).strip()))
    return " > ".join(title for _level, title in headings)[-160:]
