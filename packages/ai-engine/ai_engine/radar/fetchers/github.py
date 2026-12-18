"""GitHub radar source fetcher.

GitHub is a fixed HTTPS API host, so source discovery calls the GitHub API
itself. Candidate page content is fetched later by the shared ``safe_fetch``
pipeline.
"""

from __future__ import annotations

from ai_engine.http_pool import pooled_client

import asyncio
import os
from collections.abc import Mapping
from datetime import datetime, timezone
from typing import Any

import httpx

from ai_engine.radar.models import RadarCandidate

_GITHUB_API = "https://api.github.com"


def _parse_timestamp(value: object) -> datetime | None:
    if not isinstance(value, str) or not value:
        return None
    try:
        return datetime.fromisoformat(value.replace("Z", "+00:00")).astimezone(timezone.utc)
    except ValueError:
        return None


def _headers(token: str | None) -> dict[str, str]:
    result = {
        "Accept": "application/vnd.github+json",
        "User-Agent": "deep-research-radar/0.1",
        "X-GitHub-Api-Version": "2022-11-28",
    }
    if token:
        result["Authorization"] = f"Bearer {token}"
    return result


def _repo_candidate(repo: Mapping[str, Any]) -> RadarCandidate | None:
    url = repo.get("html_url")
    name = repo.get("full_name") or repo.get("name")
    if not isinstance(url, str) or not url or not isinstance(name, str) or not name:
        return None
    description = repo.get("description")
    stars = repo.get("stargazers_count")
    snippet = str(description or "").strip()
    if isinstance(stars, int):
        snippet = f"{snippet}\nGitHub stars: {stars}".strip()
    return RadarCandidate(
        title=name[:300],
        url=url,
        snippet=snippet[:2000],
        published_at=_parse_timestamp(repo.get("pushed_at") or repo.get("updated_at")),
        content_origin="api",
        tags=("github", "repository"),
        source_quality_hint=0.85,
        repo_signals={
            "stars": stars if isinstance(stars, int) else None,
            "forks": int(repo["forks_count"]) if isinstance(repo.get("forks_count"), int) else None,
            "openIssues": int(repo["open_issues_count"]) if isinstance(repo.get("open_issues_count"), int) else None,
        },
    )


def _release_candidate(repo_name: str, release: Mapping[str, Any]) -> RadarCandidate | None:
    url = release.get("html_url")
    name = release.get("name") or release.get("tag_name")
    if not isinstance(url, str) or not url or not isinstance(name, str) or not name:
        return None
    body = release.get("body")
    return RadarCandidate(
        title=f"{repo_name} · {name}"[:300],
        url=url,
        snippet=str(body or "").strip()[:2000],
        published_at=_parse_timestamp(release.get("published_at") or release.get("created_at")),
        content_origin="api",
        tags=("github", "release"),
        source_quality_hint=0.9,
    )


async def fetch_github(
    config: Mapping[str, Any],
    *,
    client: httpx.AsyncClient | None = None,
    token: str | None = None,
    timeout: float = 15.0,
) -> list[RadarCandidate]:
    """Fetch configured organizations, repositories, or release feeds.

    Supported config shape: ``orgs``, ``repos`` and
    ``type=trending|stars|releases``. ``trending`` and ``stars`` both use the
    documented repository listing/search surfaces; they are discovery modes,
    not scraping of github.com/trending.
    """

    mode = str(config.get("type") or "trending").lower()
    if mode not in {"trending", "stars", "releases", "repos"}:
        raise ValueError("GitHub source type must be trending, stars, releases, or repos")

    orgs = [str(item).strip() for item in config.get("orgs", []) if str(item).strip()]
    repos = [str(item).strip() for item in config.get("repos", []) if str(item).strip()]
    if not orgs and not repos:
        raise ValueError("GitHub source requires at least one org or repo")

    owns_client = client is None
    http_client = client or pooled_client(
        timeout=timeout,
        headers=_headers(token or os.getenv("GH_TOKEN")),
        follow_redirects=True,
    )
    # Validate all names before issuing requests, then keep concurrency bounded
    # independently of the number of configured organizations/repositories.
    if any(repo.count("/") != 1 for repo in repos):
        raise ValueError("GitHub repo must use owner/name format")
    semaphore = asyncio.Semaphore(3)

    async def fetch_one(name: str, *, organization: bool) -> list[RadarCandidate]:
        if organization:
            path = f"/orgs/{name}/repos"
            params = {"sort": "updated", "direction": "desc", "per_page": "30"}
        elif mode == "releases":
            path = f"/repos/{name}/releases"
            params = {"per_page": "20"}
        else:
            path = f"/repos/{name}"
            params = {}
        async with semaphore:
            response = await http_client.get(f"{_GITHUB_API}{path}", params=params)
            response.raise_for_status()
            payload = response.json()
        plural = organization or mode == "releases"
        if not isinstance(payload, list if plural else dict):
            raise ValueError("GitHub response has an invalid shape")
        rows = payload if plural else [payload]
        result: list[RadarCandidate] = []
        for raw in rows:
            if not isinstance(raw, dict):
                continue
            candidate = (
                _release_candidate(name, raw)
                if not organization and mode == "releases" else _repo_candidate(raw)
            )
            if candidate is not None:
                result.append(candidate)
        return result

    tasks = [asyncio.create_task(fetch_one(org, organization=True)) for org in orgs]
    tasks.extend(asyncio.create_task(fetch_one(repo, organization=False)) for repo in repos)
    try:
        # gather preserves configured source order; failures keep the prior
        # fail-the-source contract rather than silently losing a repository.
        groups = await asyncio.gather(*tasks)
        candidates = [candidate for group in groups for candidate in group]
    finally:
        for task in tasks:
            if not task.done():
                task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        if owns_client:
            await http_client.aclose()

    if mode == "stars":
        candidates.sort(
            key=lambda candidate: next(
                (
                    int(line.rsplit(":", 1)[-1].strip())
                    for line in candidate.snippet.splitlines()
                    if line.startswith("GitHub stars:")
                ),
                0,
            ),
            reverse=True,
        )
    return candidates


__all__ = ["fetch_github"]
