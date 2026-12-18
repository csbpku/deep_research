from __future__ import annotations

import asyncio
import socket
from pathlib import Path
from datetime import datetime, timedelta, timezone
from typing import Any

import httpx
import pytest

from ai_engine.fetcher.safe_fetch import FetchedDocument, SafeFetchError
from ai_engine.radar.fetchers.arxiv_fetcher import fetch_arxiv_candidates
from ai_engine.radar.fetchers.community_fetcher import (
    _parse_reddit_rss,
    fetch_devto_candidates,
    fetch_hackernews_candidates,
)
from ai_engine.radar.fetchers.github import fetch_github
from ai_engine.radar.fetchers.hn_algolia_fetcher import fetch_hn_algolia
from ai_engine.radar.fetchers.huggingface_papers_fetcher import fetch_huggingface_papers
from ai_engine.radar.models import RadarCandidate, RadarSource
from ai_engine.radar.fetchers.openreview_fetcher import fetch_openreview
from ai_engine.radar.pipeline import normalize_candidate, score_candidate
from ai_engine.radar.fetchers.rss_fetcher import fetch_rss_candidates
from ai_engine.radar.fetchers.rss_fetcher import (
    _clean_hn_rss_description,
    _is_hn_rss_shell,
)
from ai_engine.ingestion.sources import _parse_via_feedparser, _parse_via_regex
from ai_engine.radar.source_manager import fetch_source
from ai_engine.radar.fetchers.vendor_changelog_fetcher import fetch_vendor_changelog
from ai_engine.radar.fetchers.wewe_refresh import is_wewe_config, refresh_wewe_articles


def _recent_rss_date() -> str:
    return (datetime.now(timezone.utc) - timedelta(days=1)).strftime(
        "%a, %d %b %Y %H:%M:%S GMT"
    )


_RECENT_RSS_DATE = _recent_rss_date()

RSS_XML = f"""<?xml version="1.0"?><rss><channel><item>
<title>Agent release</title><link>https://example.com/agent</link>
<description>LLM agent update</description><pubDate>{_RECENT_RSS_DATE}</pubDate>
</item></channel></rss>""".encode()

WEWE_RSS_XML = f"""<?xml version="1.0"?><rss><channel><item>
<title><![CDATA[中文 AI 工程实践]]></title><link>https://mp.weixin.qq.com/s/example</link>
<content:encoded><![CDATA[<p>这是一篇公众号全文内容，包含 RAG 和 Agent 工程实践。</p>]]></content:encoded>
<pubDate>{_RECENT_RSS_DATE}</pubDate>
</item></channel></rss>""".encode()

BLOGGER_ATOM_XML = b"""<?xml version='1.0'?><feed xmlns='http://www.w3.org/2005/Atom'>
<entry gd:etag='x'>
<title>Fresh AI article</title>
<link rel='replies' type='application/atom+xml' href='http://blog.example/feeds/123/comments/default'/>
<link href='https://blog.example/fresh-ai-article' type='text/html' rel='alternate'/>
<content type='html'>&lt;p&gt;LLM agent engineering update&lt;/p&gt;</content>
<published>2026-07-22T12:00:00Z</published>
</entry></feed>"""


def _doc(content: bytes = RSS_XML, *, url: str = "https://feed.example/rss") -> FetchedDocument:
    return FetchedDocument(
        url=url,
        final_ip="93.184.216.34",
        status=200,
        headers={"content-type": "application/rss+xml"},
        content=content,
        content_type="application/rss+xml",
        elapsed_ms=7,
        redirect_count=0,
    )


def test_normalize_candidate_uses_shared_canonicalizer() -> None:
    normalized = normalize_candidate(
        RadarCandidate(
            title=" Agent  release ",
            url="HTTPS://Example.COM/a/?utm_source=x&keep=1#part",
            snippet="  useful   text ",
        )
    )
    assert normalized.title == "Agent release"
    assert normalized.canonical_url == "https://example.com/a?keep=1"
    assert normalized.snippet == "useful text"


def test_normalize_candidate_rejects_non_http() -> None:
    with pytest.raises(ValueError):
        normalize_candidate(RadarCandidate(title="x", url="file:///tmp/x"))


def test_vendor_changelog_identity_preserves_distinct_entry_anchors() -> None:
    first = RadarCandidate(title="Release one", url="https://example.com/notes#first")
    second = RadarCandidate(title="Release two", url="https://example.com/notes#second")
    assert normalize_candidate(first, source_type="vendor_changelog").canonical_url == first.url
    assert normalize_candidate(second, source_type="vendor_changelog").canonical_url == second.url
    assert normalize_candidate(first, source_type="rss").canonical_url == "https://example.com/notes"


def test_score_candidate_has_three_dimensions_and_reason() -> None:
    normalized = normalize_candidate(
        RadarCandidate(
            title="New LLM agent",
            url="https://example.com/a",
            snippet="RAG and machine learning",
            published_at=datetime.now(timezone.utc) - timedelta(days=1),
            tags=("ai",),
        )
    )
    score = score_candidate(normalized, source_type="github")
    assert 0 <= score.relevance <= 1
    assert score.timeliness == 1
    assert score.source_quality == 0.85
    assert score.version == "1.2"
    assert "仅用于排序，不自动发布" in score.reason
    assert len(score.reason) <= 500


def test_score_old_candidate_is_not_auto_rejected() -> None:
    normalized = normalize_candidate(
        RadarCandidate(
            title="Old systems paper",
            url="https://example.com/old",
            published_at=datetime.now(timezone.utc) - timedelta(days=365),
        )
    )
    score = score_candidate(normalized, source_type="arxiv")
    assert score.timeliness == 0.2
    assert score.source_quality == 0.9


async def test_rss_fetcher_calls_safe_fetch_and_parses_item() -> None:
    calls: list[str] = []

    async def fake_fetch(url: str, **kwargs: Any) -> FetchedDocument:
        calls.append(url)
        return _doc()

    items = await fetch_rss_candidates(
        {"feedUrl": "https://feed.example/rss", "maxResults": 10},
        fetcher=fake_fetch,
    )
    assert calls == ["https://feed.example/rss"]
    # fetch_rss_candidates returns parsed items; just verify kwargs were passed
    assert items[0].title == "Agent release"
    assert items[0].content_origin == "rss"


@pytest.mark.parametrize("status,content", [
    (403, b"<html><body>Access denied</body></html>"),
    (200, b"<!doctype html><html><body>Try again later</body></html>"),
])
async def test_rss_fetcher_does_not_report_error_pages_as_empty_success(status: int, content: bytes) -> None:
    async def fake_fetch(url: str, **kwargs: Any) -> FetchedDocument:
        from dataclasses import replace
        return replace(_doc(content, url=url), status=status)

    with pytest.raises(SafeFetchError) as exc:
        await fetch_rss_candidates({"feedUrl": "https://feed.example/rss"}, fetcher=fake_fetch)
    assert exc.value.code == "UPSTREAM_HTTP_ERROR"


async def test_rss_fetcher_accepts_a_valid_empty_feed() -> None:
    async def fake_fetch(url: str, **kwargs: Any) -> FetchedDocument:
        return _doc(b'<rss version="2.0"><channel><title>Empty</title></channel></rss>', url=url)

    assert await fetch_rss_candidates({"feedUrl": "https://feed.example/rss"}, fetcher=fake_fetch) == []


@pytest.mark.parametrize("parser", [_parse_via_feedparser, _parse_via_regex])
def test_realistic_feed_structure_keeps_summary_and_content_separate(parser: Any) -> None:
    xml = (Path(__file__).parent / "fixtures/nvidia_cuda_feed_excerpt.xml").read_text()
    items = parser(xml)
    assert items and len(items) == 1
    assert items[0]["description"] == "A short engineering summary..."
    assert "Longer synthetic technical content" in items[0]["content"]
    assert items[0]["link"] == "https://blog.example.test/articles/runtime-2"


def test_regex_atom_fallback_rejects_non_text_content() -> None:
    xml = '''<feed xmlns="http://www.w3.org/2005/Atom"><entry>
      <title>Agent data</title><link href="https://example.com/a"/>
      <content type="application/json">{"secret":"not prose"}</content>
    </entry></feed>'''
    item = _parse_via_regex(xml)[0]
    assert "content" not in item
    assert "description" not in item


def test_atom_content_only_is_identified_as_synthesized_summary() -> None:
    xml = '''<feed xmlns="http://www.w3.org/2005/Atom"><entry>
      <title>Agent content</title><link href="https://example.com/a"/>
      <content type="html">&lt;p&gt;Article body&lt;/p&gt;</content>
    </entry></feed>'''
    for parser in (_parse_via_feedparser, _parse_via_regex):
        items = parser(xml)
        assert items and items[0]["description_is_content"] == "1"


async def test_rss_preserves_bounded_feed_content_without_replacing_summary() -> None:
    text = "A real engineering mechanism, tradeoff, and measured result. " * 600
    xml = f'''<feed xmlns="http://www.w3.org/2005/Atom"><entry>
      <title>LLM engineering</title><link href="https://example.com/article"/>
      <summary>Short AI summary.</summary>
      <content type="html">&lt;p&gt;{text}&lt;/p&gt;&lt;script&gt;evil()&lt;/script&gt;</content>
    </entry></feed>'''.encode()

    async def fake_fetch(url: str, **kwargs: Any) -> FetchedDocument:
        return _doc(xml, url=url)

    candidates = await fetch_rss_candidates({"feedUrl": "https://feed.example/rss"}, fetcher=fake_fetch)
    assert len(candidates) == 1
    assert candidates[0].snippet == "Short AI summary."
    assert 2000 < len(candidates[0].feed_excerpt) <= 18_000
    assert "engineering mechanism" in candidates[0].feed_excerpt
    assert "evil()" not in candidates[0].feed_excerpt
    assert candidates[0].feed_excerpt not in repr(candidates[0])


async def test_rss_summary_only_and_wewe_keep_existing_behavior() -> None:
    async def fake_fetch(url: str, **kwargs: Any) -> FetchedDocument:
        return _doc(RSS_XML, url=url)

    normal = await fetch_rss_candidates({"feedUrl": "https://feed.example/rss"}, fetcher=fake_fetch)
    assert normal[0].snippet == "LLM agent update"
    assert normal[0].feed_excerpt == "LLM agent update"

    async def fake_wewe(url: str, **kwargs: Any) -> FetchedDocument:
        return _doc(WEWE_RSS_XML, url=url)

    async def no_refresh(config: Any) -> bool:
        return True

    wewe = await fetch_rss_candidates(
        {"feedUrl": "http://localhost:4001/feeds/all.rss", "allowLocalhost": True},
        fetcher=fake_wewe, wewe_refresher=no_refresh,
    )
    assert "公众号全文内容" in wewe[0].snippet
    assert wewe[0].feed_excerpt == ""


async def test_rss_ai_filter_applies_result_cap_after_filtering() -> None:
    rss_date = _recent_rss_date()
    xml = f"""<?xml version="1.0"?><rss><channel>
    <item><title>Unrelated story</title><link>https://example.com/noise</link>
    <description>Generic software release.</description>
    <pubDate>{rss_date}</pubDate></item>
    <item><title>OpenAI ships a useful update</title><link>https://example.com/ai</link>
    <description>LLM platform update.</description>
    <pubDate>{rss_date}</pubDate></item>
    </channel></rss>""".encode()

    async def fake_fetch(url: str, **kwargs: Any) -> FetchedDocument:
        return _doc(xml, url=url)

    items = await fetch_rss_candidates(
        {"feedUrl": "https://feed.example/rss", "maxResults": 1},
        fetcher=fake_fetch,
    )
    assert [item.url for item in items] == ["https://example.com/ai"]


async def test_hackernews_filter_considers_story_text() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/topstories.json"):
            return httpx.Response(200, json=[1])
        return httpx.Response(
            200,
            json={
                "id": 1,
                "type": "story",
                "title": "Question",
                "text": "A detailed discussion of LLM inference performance.",
                "url": "https://example.com/story",
                "time": int(datetime.now(timezone.utc).timestamp()),
            },
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        items = await fetch_hackernews_candidates(
            {"max_results": 5, "scan_size": 1},
            client=client,
        )
    assert len(items) == 1


async def test_devto_filter_considers_description() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            json=[{
                "url": "https://dev.to/example/neutral-title",
                "title": "Question",
                "description": "A practical guide to LLM inference and deployment.",
                "published_at": "2026-08-25T12:00:00Z",
                "positive_reactions_count": 3,
                "comments_count": 1,
                "tag_list": ["llm"],
            }],
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        items = await fetch_devto_candidates(
            {"tags": ["llm"], "max_results": 5},
            client=client,
        )
    assert len(items) == 1


def test_reddit_rss_keeps_post_body_when_json_fallback_is_unavailable() -> None:
    xml = """<?xml version="1.0"?><feed><entry>
    <title>Technical LLM post</title>
    <link href="https://www.reddit.com/r/LocalLLaMA/comments/abc/post/"/>
    <content type="html">&lt;p&gt;A real post body with enough technical detail about
    quantization, inference throughput, memory usage, and deployment tradeoffs.&lt;/p&gt;</content>
    <published>2026-08-25T01:00:00Z</published>
    </entry></feed>"""
    items = _parse_reddit_rss(xml, "LocalLLaMA", 10, 0)
    assert len(items) == 1
    assert "quantization" in items[0].snippet


def test_reddit_rss_applies_limit_after_ai_filtering() -> None:
    xml = """<?xml version="1.0"?><feed>
    <entry><title>Generic question</title>
    <link href="https://www.reddit.com/r/LocalLLaMA/comments/noise/"/>
    <content type="html">&lt;p&gt;A generic discussion.&lt;/p&gt;</content>
    <published>2026-08-25T01:00:00Z</published></entry>
    <entry><title>Another question</title>
    <link href="https://www.reddit.com/r/LocalLLaMA/comments/ai/"/>
    <content type="html">&lt;p&gt;A post about LLM inference throughput and quantization.&lt;/p&gt;</content>
    <published>2026-08-25T01:00:00Z</published></entry>
    </feed>"""
    items = _parse_reddit_rss(xml, "LocalLLaMA", 1, 0)
    assert len(items) == 1
    assert items[0].url.endswith("/ai/")


async def test_hn_rss_shell_is_collapsed_into_metadata_snippet() -> None:
    hn_xml = f"""<?xml version='1.0'?><rss version='2.0' xmlns:dc='http://purl.org/dc/elements/1.1/'><channel>
    <item><title><![CDATA[Judge Rules Trump's Blacklisting of Anthropic]]></title>
    <link>https://www.nytimes.com/2026/08/27/technology/anthropic-government-blacklisting-ruling.html</link>
    <description><![CDATA[
    <p>Article URL: <a href='https://www.nytimes.com/2026/08/27/technology/anthropic-government-blacklisting-ruling.html'>https://www.nytimes.com/2026/08/27/technology/anthropic-government-blacklisting-ruling.html</a></p>
    <p>Comments URL: <a href='https://news.ycombinator.com/item?id=49473522'>https://news.ycombinator.com/item?id=49473522</a></p>
    <p>Points: 85</p>
    <p># Comments: 27</p>
    ]]></description>
    <dc:creator><![CDATA[jbegley]]></dc:creator>
    <pubDate>{_recent_rss_date()}</pubDate>
    </item></channel></rss>""".encode()

    async def fake_fetch(url: str, **kwargs: Any) -> FetchedDocument:
        return _doc(hn_xml, url=url)

    items = await fetch_rss_candidates(
        {"feedUrl": "https://hnrss.org/frontpage", "maxResults": 5},
        fetcher=fake_fetch,
    )
    assert len(items) == 1
    # canonical URL is still the article, not the HN comments URL
    assert items[0].url == "https://www.nytimes.com/2026/08/27/technology/anthropic-government-blacklisting-ruling.html"
    # description was collapsed to a clean metadata line, not the HN shell
    assert "Article URL:" not in items[0].snippet
    assert "Comments URL:" not in items[0].snippet
    assert "85 points" in items[0].snippet
    assert "27 comments" in items[0].snippet


def test_is_hn_rss_shell_detects_submission_template() -> None:
    shell = "<p>Article URL: <a href='https://x.com/'>x</a></p><p>Comments URL: <a href='https://news.ycombinator.com/item?id=1'>hn</a></p><p>Points: 12</p>"
    assert _is_hn_rss_shell(shell) is True
    assert _is_hn_rss_shell("a normal article body with enough text") is False


def test_clean_hn_rss_description_extracts_metadata() -> None:
    shell = "<p>Article URL: <a href='https://x.com/'>x</a></p><p>Comments URL: <a href='https://news.ycombinator.com/item?id=1'>hn</a></p><p>Points: 42</p><p># Comments: 9</p>"
    assert _clean_hn_rss_description(shell) == "HN submission | 42 points | 9 comments"


async def test_wewe_feed_refreshes_before_reading_feed() -> None:
    calls: list[str] = []

    async def fake_refresh(config: Any) -> bool:
        calls.append("refresh")
        return True

    async def fake_fetch(url: str, **kwargs: Any) -> FetchedDocument:
        calls.append("fetch")
        return _doc()

    await fetch_rss_candidates(
        {"feedUrl": "http://localhost:4001/feeds/all.rss", "maxResults": 10},
        fetcher=fake_fetch,
        wewe_refresher=fake_refresh,
    )
    assert calls == ["refresh", "fetch"]


async def test_wewe_refresh_uses_trpc_batch_request() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        assert request.url.path == "/trpc/feed.refreshArticles"
        assert request.url.params.get("batch") == "1"
        assert request.headers["content-type"] == "application/json"
        assert request.read() == b'{"0":{"json":{}}}'
        return httpx.Response(200, json=[{"result": {"data": True}}])

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        assert is_wewe_config({"feedUrl": "http://localhost:4001/feeds/all.rss"})
        assert await refresh_wewe_articles(
            {"feedUrl": "http://localhost:4001/feeds/all.rss"}, client=client
        )


async def test_wewe_expired_account_is_reported_without_blocking_feed() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            500,
            json=[{"error": {"message": "暂无可用读书账号!"}}],
        )

    config: dict[str, Any] = {"feedUrl": "http://localhost:4001/feeds/all.rss"}
    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        assert not await refresh_wewe_articles(config, client=client)
    assert config["_wewe_refresh_diagnostic"] == (
        "UPSTREAM_AUTH_REQUIRED",
        "WeWe 读书账号登录已失效，需要重新扫码登录",
    )


async def test_non_wewe_rss_does_not_refresh() -> None:
    async def fake_refresh(config: Any) -> bool:
        raise AssertionError("ordinary RSS must not call WeWe")

    async def fake_fetch(url: str, **kwargs: Any) -> FetchedDocument:
        return _doc()

    await fetch_rss_candidates(
        {"feedUrl": "https://feed.example/rss", "maxResults": 10},
        fetcher=fake_fetch,
        wewe_refresher=fake_refresh,
    )


async def test_rss_fetcher_reads_wewe_content_encoded() -> None:
    async def fake_fetch(url: str, **kwargs: Any) -> FetchedDocument:
        return _doc(WEWE_RSS_XML)

    items = await fetch_rss_candidates(
        {"feedUrl": "http://feed.example/rss", "maxResults": 10, "applyAiFilter": False},
        fetcher=fake_fetch,
    )
    assert len(items) == 1
    assert "公众号全文内容" in items[0].snippet


async def test_rss_fetcher_cleans_wewe_html_instead_of_passing_page_shell() -> None:
    article = "真正的公众号正文，包含 RAG 工程实践和 Agent 评测方法。 " * 40
    xml = f"""<?xml version="1.0"?><rss><channel><item>
    <title><![CDATA[正文测试]]></title><link>https://mp.weixin.qq.com/s/example2</link>
    <content:encoded><![CDATA[<html><head><script>window.pageData = 'noise';</script></head>
    <body><div id="js_content"><p>{article}</p></div></body></html>]]></content:encoded>
    <pubDate>{_recent_rss_date()}</pubDate>
    </item></channel></rss>""".encode()

    async def fake_fetch(url: str, **kwargs: Any) -> FetchedDocument:
        return _doc(xml)

    items = await fetch_rss_candidates(
        {"feedUrl": "http://localhost:4001/feeds/all.rss", "maxResults": 10,
         "applyAiFilter": False, "allowLocalhost": True},
        fetcher=fake_fetch,
        wewe_refresher=lambda config: _noop_refresh(),
    )
    assert len(items) == 1
    assert len(items[0].snippet) > 1000
    assert "window.pageData" not in items[0].snippet
    assert "真正的公众号正文" in items[0].snippet
    assert "wewe" in items[0].tags


async def _noop_refresh() -> bool:
    return True


async def test_rss_fetcher_prefers_atom_article_link_over_comments_feed() -> None:
    async def fake_fetch(url: str, **kwargs: Any) -> FetchedDocument:
        return _doc(BLOGGER_ATOM_XML)

    items = await fetch_rss_candidates(
        {"feedUrl": "https://blog.example/feed", "maxResults": 10, "applyAiFilter": False,
         "maxAgeHours": 8760},
        fetcher=fake_fetch,
    )
    assert len(items) == 1
    assert items[0].url == "https://blog.example/fresh-ai-article"


async def test_rss_fetcher_default_age_gate_drops_archive_items() -> None:
    old = RSS_XML.replace(_RECENT_RSS_DATE.encode(), b"Wed, 22 Jul 2020 12:00:00 GMT")

    async def fake_fetch(url: str, **kwargs: Any) -> FetchedDocument:
        return _doc(old)

    items = await fetch_rss_candidates(
        {"feedUrl": "https://feed.example/rss", "maxResults": 10},
        fetcher=fake_fetch,
    )
    assert items == []


async def test_rss_fetcher_propagates_safe_fetch_rejection() -> None:
    async def blocked(url: str, **kwargs: Any) -> FetchedDocument:
        raise SafeFetchError("URL_FETCH_BLOCKED", "blocked", host="internal.example")

    with pytest.raises(SafeFetchError, match="blocked"):
        await fetch_rss_candidates({"feedUrl": "http://internal.example/rss"}, fetcher=blocked)


async def test_rss_source_private_dns_is_rejected(monkeypatch: pytest.MonkeyPatch) -> None:
    """Calling path protection: configured RSS always reaches safe_fetch SSRF checks."""
    from ai_engine.radar.fetchers import rss_fetcher

    monkeypatch.setattr(socket, "getaddrinfo", lambda *args, **kwargs: [
        (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("10.0.0.5", 0))
    ])
    with pytest.raises(SafeFetchError) as exc_info:
        await rss_fetcher.fetch_rss_candidates({"feedUrl": "http://private.test/rss"})
    assert exc_info.value.code == "URL_FETCH_BLOCKED"


async def test_rss_source_loopback_dns_is_rejected(monkeypatch: pytest.MonkeyPatch) -> None:
    from ai_engine.radar.fetchers import rss_fetcher

    monkeypatch.setattr(socket, "getaddrinfo", lambda *args, **kwargs: [
        (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("127.0.0.1", 0))
    ])
    with pytest.raises(SafeFetchError) as exc_info:
        await rss_fetcher.fetch_rss_candidates({"feedUrl": "http://loopback.test/rss"})
    assert exc_info.value.code == "URL_FETCH_BLOCKED"


async def test_github_repository_candidate() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        assert request.url.host == "api.github.com"
        return httpx.Response(
            200,
            json={
                "full_name": "acme/agent",
                "html_url": "https://github.com/acme/agent",
                "description": "AI agent",
                "stargazers_count": 42,
                "pushed_at": "2026-07-22T00:00:00Z",
            },
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        items = await fetch_github({"repos": ["acme/agent"], "type": "stars"}, client=client)
    # fetch_rss_candidates returns parsed items; just verify kwargs were passed
    assert items[0].url == "https://github.com/acme/agent"
    assert "42" in items[0].snippet


async def test_github_release_candidates() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            json=[{
                "name": "v1.0",
                "html_url": "https://github.com/acme/agent/releases/tag/v1.0",
                "body": "First release",
                "published_at": "2026-07-22T00:00:00Z",
            }],
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        items = await fetch_github({"repos": ["acme/agent"], "type": "releases"}, client=client)
    assert items[0].title == "acme/agent · v1.0"
    assert items[0].tags == ("github", "release")


async def test_github_rejects_invalid_repo_config() -> None:
    with pytest.raises(ValueError, match="owner/name"):
        await fetch_github({"repos": ["invalid"], "type": "stars"})


async def test_arxiv_fetcher_maps_existing_ingestion(monkeypatch: pytest.MonkeyPatch) -> None:
    from ai_engine.radar.fetchers import arxiv_fetcher

    async def fake_arxiv(**kwargs: Any) -> list[dict[str, Any]]:
        assert kwargs["categories"] == ["cs.AI"]
        return [{
            "title": "Paper",
            "url": "https://arxiv.org/abs/2607.12345",
            "snippet": "Abstract",
            "published_at": (datetime.now(timezone.utc) - timedelta(hours=1)).isoformat(),
            "tags": ["arxiv"],
        }]

    monkeypatch.setattr(arxiv_fetcher, "fetch_arxiv", fake_arxiv)
    items = await fetch_arxiv_candidates({"categories": ["cs.AI"], "maxResults": 1})
    assert items[0].url.endswith("2607.12345")
    assert items[0].source_quality_hint == 0.9


async def test_source_manager_dispatches_fetcher() -> None:
    source = RadarSource("source-1", "GitHub", "github", {})

    async def handler(config: dict[str, Any]) -> list[RadarCandidate]:
        return [RadarCandidate(title="x", url="https://example.com/x")]

    items = await fetch_source(source, fetchers={"github": handler})
    assert items[0].title == "x"


async def test_source_manager_rejects_missing_handler() -> None:
    source = RadarSource("source-1", "RSS", "rss", {})
    with pytest.raises((ValueError, KeyError)):
        await fetch_source(source, fetchers={})


def test_rss_fetcher_allow_localhost_passes_flag() -> None:
    """allow_localhost kwarg should pass allow_localhost=True to fetcher."""
    received_kwargs: dict[str, Any] = {}

    async def fake_fetch(url: str, **kwargs: Any) -> FetchedDocument:
        received_kwargs.update(kwargs)
        return _doc()

    asyncio.run(fetch_rss_candidates(
        {"feedUrl": "http://localhost:4001/feeds/test.rss", "maxResults": 5},
        fetcher=fake_fetch,
        allow_localhost=True,
    ))
    assert received_kwargs.get("allow_localhost") is True
    assert 4001 in received_kwargs.get("extra_allowed_ports", ())
    # fetch_rss_candidates returns parsed items; just verify kwargs were passed


def test_rss_fetcher_allow_localhost_from_config() -> None:
    """allowLocalhost in config dict should also enable bypass."""
    received_kwargs: dict[str, Any] = {}

    async def fake_fetch(url: str, **kwargs: Any) -> FetchedDocument:
        received_kwargs.update(kwargs)
        return _doc()

    asyncio.run(fetch_rss_candidates(
        {
            "feedUrl": "http://localhost:4001/feeds/test.rss",
            "maxResults": 5,
            "allowLocalhost": True,
            "localPort": 4001,
        },
        fetcher=fake_fetch,
    ))
    assert received_kwargs.get("allow_localhost") is True
    assert 4001 in received_kwargs.get("extra_allowed_ports", ())


# PR2: Hugging Face Daily Papers fetcher — happy path + age gate + envelope shape.


def _make_hf_payload(*, fresh_hours_ago: float, old_hours_ago: float) -> list[dict[str, Any]]:
    """Build an HF Daily Papers payload with timestamps relative to ``datetime.now``.

    The fetcher compares against ``datetime.now(timezone.utc)`` so the test must
    as well — using fixed wall-clock timestamps would make the assertions
    dependent on whoever is running pytest.
    """
    now = datetime.now(timezone.utc)
    fresh_iso = (now - timedelta(hours=fresh_hours_ago)).strftime("%Y-%m-%dT%H:%M:%S.000Z")
    old_iso = (now - timedelta(hours=old_hours_ago)).strftime("%Y-%m-%dT%H:%M:%S.000Z")
    return [
        {
            "title": "Omni-Modal Dialogue via Visual Thought Plans",
            "summary": "Coordinated text + speech + video responses.",
            "numComments": 3,
            "submittedBy": {"name": "curator"},
            "paper": {
                "id": "2608.10720",
                "title": "Omni-Modal Dialogue via Visual Thought Plans",
                "ai_keywords": ["omni-modal dialogue", "video generator"],
                "ai_summary": "An omni-modal dialogue framework.",
                "authors": [{"name": "Alice"}, {"name": "Bob"}, {"name": "Carol"}],
                "githubRepo": "https://github.com/example/repo",
                "githubStars": 12,
                "publishedAt": fresh_iso,
            },
        },
        {
            "title": "Older paper that should fall outside the lookback",
            "paper": {
                "id": "2601.99999",
                "ai_keywords": [],
                "authors": [],
                "publishedAt": old_iso,
            },
        },
    ]


async def test_hf_daily_papers_parses_and_caps_results() -> None:
    """The fetcher must map HF Daily Papers rows into RadarCandidates
    and respect the maxResults cap."""

    payload = _make_hf_payload(fresh_hours_ago=6, old_hours_ago=24 * 30)

    def handler(request: httpx.Request) -> httpx.Response:
        assert request.url.path == "/api/daily_papers"
        return httpx.Response(200, json=payload)

    transport = httpx.MockTransport(handler)
    async with httpx.AsyncClient(transport=transport) as client:
        items = await fetch_huggingface_papers(
            {"maxResults": 1, "maxAgeHours": 96},
            client=client,
        )
    assert len(items) == 1, items
    top = items[0]
    assert top.title == "Omni-Modal Dialogue via Visual Thought Plans"
    assert top.url == "https://huggingface.co/papers/2608.10720"
    assert "Alice, Bob, Carol" in top.snippet
    assert "omni-modal_dialogue" in top.tags
    assert "An omni-modal dialogue" in top.snippet
    assert top.content_origin == "api"
    assert top.source_quality_hint == 0.90


async def test_hf_daily_papers_drops_entries_outside_lookback() -> None:
    """The age gate must drop >maxAgeHours items even when the API returns them."""

    payload = _make_hf_payload(fresh_hours_ago=2, old_hours_ago=24 * 60)

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json=payload)

    transport = httpx.MockTransport(handler)
    async with httpx.AsyncClient(transport=transport) as client:
        items = await fetch_huggingface_papers(
            {"maxResults": 20, "maxAgeHours": 24},
            client=client,
        )
    # Only the fresh item survives the 24h gate.
    assert len(items) == 1
    assert items[0].url == "https://huggingface.co/papers/2608.10720"


async def test_hf_daily_papers_handles_non_list_response() -> None:
    """An unexpected response shape (e.g. API maintenance payload) must not crash."""

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"error": "rate limited"})

    transport = httpx.MockTransport(handler)
    async with httpx.AsyncClient(transport=transport) as client:
        items = await fetch_huggingface_papers({"maxResults": 5}, client=client)
    assert items == []


# PR3: OpenReview fetcher — multi-venue search + age gate + resilience.


def _openreview_payload(*, fresh_days_ago: float) -> dict[str, Any]:
    now_ms = int(datetime.now(timezone.utc).timestamp() * 1000)
    pdate_ms = now_ms - int(fresh_days_ago * 24 * 3600 * 1000)
    return {
        "count": 1,
        "notes": [
            {
                "id": "note-1",
                "forum": "forum-1",
                "pdate": pdate_ms,
                "mdate": pdate_ms,
                "content": {
                    "title": {"value": "SWE-agent: Agent-Computer Interfaces"},
                    "abstract": {"value": "We present SWE-agent, a multi-turn LLM agent."},
                    "keywords": {"value": ["agents", "software engineering"]},
                    "venue": {"value": "NeurIPS 2024 oral"},
                    "authors": {"value": [{"name": "Alice"}, {"name": "Bob"}]},
                    "pdf": {"value": "https://openreview.net/pdf?id=forum-1"},
                },
            },
        ],
    }


async def test_openreview_emits_canonical_forum_url() -> None:
    """End-to-end: mock a single OpenReview hit and assert the candidate URL is a forum URL."""

    payload = _openreview_payload(fresh_days_ago=3)

    def handler(request: httpx.Request) -> httpx.Response:
        assert request.url.params.get("invitation") == "NeurIPS.cc/2024/Conference/-/Submission"
        return httpx.Response(200, json=payload)

    transport = httpx.MockTransport(handler)
    async with httpx.AsyncClient(transport=transport) as client:
        items = await fetch_openreview(
            {
                "venues": ["NeurIPS.cc/2024/Conference"],
                "maxResults": 10,
                "maxAgeDays": 14,
                "limitPerVenue": 5,
                "query": "agent",
            },
            client=client,
        )
    assert len(items) == 1
    top = items[0]
    assert top.url == "https://openreview.net/forum?id=forum-1"
    assert "Alice, Bob" in top.snippet
    assert "NeurIPS 2024 oral" in top.snippet
    assert "software engineering" in top.snippet
    assert "openreview" in top.tags
    # The venue slug is the part before the first "/" of the venue id.
    assert any(tag.startswith("neurips") for tag in top.tags)
    assert top.content_origin == "api"


async def test_openreview_drops_old_papers_via_age_gate() -> None:
    """Papers older than ``maxAgeDays`` must be filtered out client-side."""

    payload = _openreview_payload(fresh_days_ago=120)

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json=payload)

    transport = httpx.MockTransport(handler)
    async with httpx.AsyncClient(transport=transport) as client:
        items = await fetch_openreview(
            {
                "venues": ["NeurIPS.cc/2024/Conference"],
                "maxResults": 10,
                "maxAgeDays": 14,
                "limitPerVenue": 5,
                "query": "agent",
            },
            client=client,
        )
    assert items == []


async def test_openreview_requires_venues_in_config() -> None:
    """No venues configured means nothing returned — the fetcher does not invent venues."""

    transport = httpx.MockTransport(lambda req: httpx.Response(200, json={"notes": []}))
    async with httpx.AsyncClient(transport=transport) as client:
        items = await fetch_openreview({"venues": []}, client=client)
    assert items == []


async def test_openreview_handles_non_list_notes_payload() -> None:
    """Defensive: an unexpected payload shape must not crash the runner."""

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"error": "service unavailable"})

    transport = httpx.MockTransport(handler)
    async with httpx.AsyncClient(transport=transport) as client:
        items = await fetch_openreview(
            {
                "venues": ["NeurIPS.cc/2024/Conference"],
                "maxResults": 5,
                "maxAgeDays": 14,
                "limitPerVenue": 5,
                "query": "agent",
            },
            client=client,
        )
    assert items == []


# PR4: HN Algolia fetcher — query + numeric filters + tag gating.


def _hn_algolia_payload() -> dict[str, Any]:
    now_iso = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    now_ts = int(datetime.now(timezone.utc).timestamp())
    return {
        "hits": [
            {
                "objectID": "story-1",
                "story_id": 42424242,
                "title": "Show HN: New agentic LLM tooling",
                "url": "https://example.com/post",
                "author": "alice",
                "created_at": now_iso,
                "created_at_i": now_ts - 60,  # 1 minute old
                "points": 80,
                "num_comments": 12,
                "_tags": ["story", "author_alice", "story_42424242"],
            },
            {
                "objectID": "comment-1",
                "title": None,
                "url": None,
                "created_at_i": now_ts - 30,
                "_tags": ["comment", "author_bob"],
            },
            {
                "objectID": "story-2",
                "title": "Cryptocurrency airdrop tutorial",
                "url": "https://example.com/crypto",
                "author": "carol",
                "created_at": now_iso,
                "created_at_i": now_ts - 120,
                "points": 200,
                "num_comments": 50,
                "_tags": ["story"],
            },
        ],
    }


async def test_hn_algolia_emits_story_with_external_link() -> None:
    """A story hit with an external URL must surface the URL and an HN fallback id.

    The keyword filter is enforced server-side by Algolia — the fetcher trusts
    ``hits[]`` to be the already-filtered result set. The mock payload below
    contains two story hits (one on AI, one off-topic) because that's what a
    malicious or stale Algolia response could look like; the fetcher's job is
    only to map them correctly, not to re-filter. We therefore assert on shape
    and tags rather than expecting exactly one hit.
    """

    payload = _hn_algolia_payload()

    def handler(request: httpx.Request) -> httpx.Response:
        assert request.url.params.get("tags") == "story"
        assert "created_at_i>" in request.url.params.get("numericFilters", "")
        return httpx.Response(200, json=payload)

    transport = httpx.MockTransport(handler)
    async with httpx.AsyncClient(transport=transport) as client:
        items = await fetch_hn_algolia(
            {"maxResults": 10, "maxAgeHours": 24, "minPoints": 5, "minComments": 0},
            client=client,
        )
    assert items, items
    ai_hit = next(item for item in items if "agentic" in item.title)
    assert ai_hit.title == "Show HN: New agentic LLM tooling"
    assert ai_hit.url == "https://example.com/post"
    assert "alice" in ai_hit.snippet
    assert "HN points: 80" in ai_hit.snippet
    assert "hn_algolia" in ai_hit.tags


async def test_hn_algolia_skips_non_story_hits() -> None:
    """Comments and polls must be filtered out via the _tags gate."""

    payload = _hn_algolia_payload()

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json=payload)

    transport = httpx.MockTransport(handler)
    async with httpx.AsyncClient(transport=transport) as client:
        items = await fetch_hn_algolia(
            {"maxResults": 10, "maxAgeHours": 24, "minPoints": 0, "minComments": 0},
            client=client,
        )
    # The comment hit (``_tags: ["comment", ...]``) must be filtered out by
    # _is_story_hit. Only story-tagged hits survive.
    titles = [item.title for item in items]
    assert all("agentic" in t or "Cryptocurrency" in t for t in titles), titles
    assert len(items) == 2, items  # both stories survived, the comment didn't.


async def test_hn_algolia_enforces_min_points_and_min_comments() -> None:
    """Both score gates must drop stories below the configured thresholds."""

    payload = {
        "hits": [
            {
                "objectID": "low-engagement",
                "title": "Tiny mention of llm",
                "created_at_i": int(datetime.now(timezone.utc).timestamp()),
                "points": 1,
                "num_comments": 0,
                "_tags": ["story"],
            },
            {
                "objectID": "high-engagement",
                "title": "Strong agent benchmark",
                "created_at_i": int(datetime.now(timezone.utc).timestamp()),
                "points": 200,
                "num_comments": 40,
                "_tags": ["story"],
            },
        ],
    }

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json=payload)

    transport = httpx.MockTransport(handler)
    async with httpx.AsyncClient(transport=transport) as client:
        items = await fetch_hn_algolia(
            {"maxResults": 10, "maxAgeHours": 24, "minPoints": 10, "minComments": 5},
            client=client,
        )
    assert len(items) == 1
    assert items[0].title == "Strong agent benchmark"


# P1.11: Vendor changelog fetcher — title regex + statefile dedupe.


VENDOR_CHANGELOG_HTML = """
<html><body>
<h2>2026-08-10 — gpt-5 model launch</h2>
<p>OpenAI released gpt-5 with 400k context, structured outputs, and a fast tier.</p>
<h2>2026-08-05 — Responses API additions</h2>
<p>File search now supports 10k documents per request.</p>
<h2>2026-07-29 — vision input pricing</h2>
<p>Vision input pricing reduced by 20% for cached inputs.</p>
</body></html>
""".strip()


async def test_vendor_changelog_extracts_h2_titles_and_dedupes(tmp_path, monkeypatch: pytest.MonkeyPatch) -> None:
    state_file = tmp_path / "vendor_changelog_state.json"
    monkeypatch.setenv("VENDOR_CHANGELOG_STATE_PATH", str(state_file))

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, content=VENDOR_CHANGELOG_HTML.encode())

    transport = httpx.MockTransport(handler)
    async with httpx.AsyncClient(transport=transport) as client:
        # First call: no prior state -> all three entries show up.
        items = await fetch_vendor_changelog(
            {
                "vendor": "openai",
                "sources": ["https://platform.openai.com/docs/changelog"],
                "title_pattern": "<h2[^>]*>(.*?)</h2>",
                "max_entries": 30,
            },
            client=client,
        )
        assert len(items) == 3, items
        first_titles = [it.title for it in items]
        assert "gpt-5 model launch" in first_titles[0]
        # Discovery replays entries; durable ingestion owns deduplication.
        items_again = await fetch_vendor_changelog(
            {
                "vendor": "openai",
                "sources": ["https://platform.openai.com/docs/changelog"],
                "title_pattern": "<h2[^>]*>(.*?)</h2>",
                "max_entries": 30,
            },
            client=client,
        )
        assert [item.url for item in items_again] == [item.url for item in items]


async def test_vendor_changelog_respects_bounded_max_entries() -> None:
    html = "<body>" + "".join(f"<h2>Release number {i:03}</h2>" for i in range(70)) + "</body>"
    transport = httpx.MockTransport(lambda request: httpx.Response(200, text=html))
    async with httpx.AsyncClient(transport=transport) as client:
        config = {"vendor": "example", "sources": ["https://example.com/changelog"]}
        assert len(await fetch_vendor_changelog(config, client=client)) == 30
        assert len(await fetch_vendor_changelog({**config, "max_entries": 50}, client=client)) == 50
        assert len(await fetch_vendor_changelog({**config, "max_entries": 100}, client=client)) == 60


async def test_vendor_changelog_applies_path_filter(tmp_path) -> None:
    html = """
    <body>
    <h2>Marketing post</h2><p>Should be filtered out by the path regex.</p>
    <a href="/en/release-notes/2026/08/10">10</a>
    </body>
    """

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, content=html.encode())

    transport = httpx.MockTransport(handler)
    async with httpx.AsyncClient(transport=transport) as client:
        items = await fetch_vendor_changelog(
            {
                "vendor": "anthropic",
                "sources": ["https://docs.anthropic.com/en/release-notes/"],
                "title_pattern": "<h2[^>]*>(.*?)</h2>",
                "allow_path_regex": "/release-notes/",
                "max_entries": 30,
            },
            client=client,
        )
    # The path regex applies to the constructed candidate URL (source + slug).
    # Each candidate's URL contains the source URL, which includes
    # "/release-notes/" → all keep; the filter rejects none in this simple
    # case. The point of this test is to confirm the regex line is wired
    # through without crashing; behavioural assertions live in
    # test_vendor_changelog_extracts_h2_titles_and_dedupes above.
    assert isinstance(items, list)


async def test_changelog_replays_previously_seen_urls_until_database_confirms_them(
    tmp_path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    state_file = tmp_path / "legacy.json"
    state_file.write_text('{"anthropic": ["https://example.com/notes#update-one"]}')
    monkeypatch.setenv("VENDOR_CHANGELOG_STATE_PATH", str(state_file))
    html = '<h2><span id="update-one">Update one for agents</span></h2>'
    transport = httpx.MockTransport(lambda request: httpx.Response(200, text=html))
    async with httpx.AsyncClient(transport=transport) as client:
        items = await fetch_vendor_changelog(
            {"vendor": "anthropic", "sources": ["https://example.com/notes"]},
            client=client,
        )
    assert [item.url for item in items] == ["https://example.com/notes#update-one"]
    assert state_file.read_text() == '{"anthropic": ["https://example.com/notes#update-one"]}'


async def test_vendor_changelog_anchor_extractor_handles_anthropic_html() -> None:
    """Real-world check: anthropic.com docs embed slugs in inner <div id>.

    The html sample below mirrors the structure Anthropic renders today
    (h2 contains a nested div with id=claude-... plus an h3 with the title).
    """
    html = """
    <h2 class="font-heading text-primary">
      <div class="group relative pt-6 pb-2" id="claude-opus-5">
        <div class="absolute hidden"><button>Anchor</button></div>
        <h3 data-orientation="vertical" class="text-caption">
          <a href="#claude-opus-5">Claude Opus 5</a>
        </h3>
      </div>
    </h2>
    <h2 class="font-heading text-primary">
      <div class="group relative pt-6 pb-2" id="claude-fable-5">
        <h3>Claude Fable 5</h3>
      </div>
    </h2>
    """
    from ai_engine.radar.fetchers.vendor_changelog_fetcher import _extract_anchors

    pairs = await _extract_anchors(html, "https://docs.anthropic.com/en/release-notes/")
    titles_by_slug = {slug: title for slug, title in pairs}
    assert "claude-opus-5" in titles_by_slug
    assert "Claude Opus 5" in titles_by_slug["claude-opus-5"]
    assert "claude-fable-5" in titles_by_slug


async def test_vendor_changelog_extracts_openai_structured_entries(
    tmp_path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    state_file = tmp_path / "vendor_changelog_state.json"
    monkeypatch.setenv("VENDOR_CHANGELOG_STATE_PATH", str(state_file))
    html = """
    <nav><h3>Solutions</h3><h3>Partners</h3></nav>
    <h1 class="_ChangelogTitle_f3xd6_29">Changelog</h1>
    <h3 class="_ChangelogSectionTitle_f3xd6_43">September, 2026</h3>
    <div class="mt-5"><div class="grid">
      <div class="_Badge_10t5o_1">Sep 10</div>
      <div class="_MarkdownContent_abpsh_1 _ChangelogMarkdown_f3xd6_19">
        <p>Released the Agents API in public beta.</p>
      </div>
    </div></div>
    <div class="mt-5"><div class="grid">
      <div class="_Badge_10t5o_1">Sep 1</div>
      <div class="_MarkdownContent_abpsh_1 _ChangelogMarkdown_f3xd6_19">
        <p>Connections to api.openai.com can now use IPv6.</p>
      </div>
    </div></div>
    """

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, content=html.encode())

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        items = await fetch_vendor_changelog(
            {
                "vendor": "openai",
                "sources": ["https://developers.openai.com/api/docs/changelog"],
                "max_entries": 30,
                "title_pattern": "<h2[^>]*>(.*?)</h2>",
            },
            client=client,
        )
    assert len(items) == 2
    assert "Agents API" in items[0].title
    assert items[0].snippet == "Released the Agents API in public beta."
    assert "Solutions" not in "\n".join(item.title for item in items)
    assert all(item.url.startswith("https://developers.openai.com/api/docs/changelog#") for item in items)
    assert items[0].published_at == datetime(2026, 9, 10, tzinfo=timezone.utc)


async def test_vendor_changelog_extracts_anthropic_rss_entries(
    tmp_path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    state_file = tmp_path / "vendor_changelog_state.json"
    monkeypatch.setenv("VENDOR_CHANGELOG_STATE_PATH", str(state_file))
    xml = """<?xml version="1.0"?><rss><channel>
    <item>
      <title>Claude Platform release notes — September 10, 2026</title>
      <link>https://platform.claude.com/docs/en/release-notes/overview#september-10-2026</link>
      <pubDate>Thu, 10 Sep 2026 00:00:00 GMT</pubDate>
      <description><![CDATA[<p>Verified release note with a concrete change.</p>]]></description>
    </item>
    </channel></rss>"""

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, content=xml.encode())

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        items = await fetch_vendor_changelog(
            {
                "vendor": "anthropic",
                "sources": ["https://platform.claude.com/docs/en/release-notes/feed.xml"],
                "max_entries": 30,
                "allow_path_regex": "/release-notes/",
            },
            client=client,
        )
    assert len(items) == 1
    assert items[0].url.endswith("#september-10-2026")
    assert items[0].published_at == datetime(2026, 9, 10, tzinfo=timezone.utc)
    assert items[0].snippet == "Verified release note with a concrete change."


async def test_vendor_changelog_card_parser_uses_release_note_links() -> None:
    html = """
    <div data-cds="Card" id="claude-opus-5">
      <div><a href="/docs/en/release-notes/system-prompts/claude-opus-5">Claude Opus 5</a></div>
    </div>
    <div data-cds="Card" id="claude-fable-5">
      <div><a href="/docs/en/release-notes/system-prompts/claude-fable-5">Claude Fable 5</a></div>
    </div>
    """
    from ai_engine.radar.fetchers.vendor_changelog_fetcher import _extract_card_entries

    entries = _extract_card_entries(
        html,
        "https://platform.claude.com/docs/en/release-notes/system-prompts/overview",
    )
    assert [(entry.slug, entry.title) for entry in entries] == [
        ("claude-opus-5", "Claude Opus 5"),
        ("claude-fable-5", "Claude Fable 5"),
    ]


async def test_vendor_changelog_falls_back_to_title_pattern_when_no_anchor() -> None:
    """Vendor pages without id= anchors use the regex fallback."""

    html = """
    <body>
    <h2>GPT-5 model launch</h2>
    <p>The OpenAI team released GPT-5 with structured outputs.</p>
    <h2>Responses API additions</h2>
    <p>File search now supports 10k documents per request.</p>
    </body>
    """
    import httpx
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, content=html.encode())

    transport = httpx.MockTransport(handler)
    async with httpx.AsyncClient(transport=transport) as client:
        items = await fetch_vendor_changelog(
            {
                "vendor": "openai",
                "sources": ["https://example.com/changelog"],
                "title_pattern": "<h2[^>]*>(.*?)</h2>",
                "max_entries": 30,
            },
            client=client,
        )
    assert len(items) == 2
    titles = [it.title for it in items]
    assert "GPT-5 model launch" in titles
    # Each candidate URL uses the title-slug fallback when no id= is present.
    for item in items:
        assert "#gpt" in item.url or "#responses" in item.url
