"""Fetchers for public job-board APIs. All of these are official, unauthenticated
feeds that companies publish on purpose, so polling them is allowed."""
from datetime import datetime, timezone

import httpx

from .models import Job


def _ms_to_iso(ms) -> str | None:
    if not ms:
        return None
    return datetime.fromtimestamp(ms / 1000, tz=timezone.utc).isoformat()


async def fetch_greenhouse(client: httpx.AsyncClient, company: str) -> list[Job]:
    r = await client.get(f"https://boards-api.greenhouse.io/v1/boards/{company}/jobs")
    r.raise_for_status()
    return [
        Job(
            source="greenhouse",
            company=company,
            job_id=str(j["id"]),
            title=j.get("title", ""),
            location=(j.get("location") or {}).get("name", "") or "",
            url=j.get("absolute_url", ""),
            posted_at=j.get("first_published") or j.get("updated_at"),
        )
        for j in r.json().get("jobs", [])
    ]


async def fetch_lever(client: httpx.AsyncClient, company: str) -> list[Job]:
    r = await client.get(f"https://api.lever.co/v0/postings/{company}", params={"mode": "json"})
    r.raise_for_status()
    jobs = []
    for j in r.json():
        cats = j.get("categories") or {}
        loc = cats.get("location") or ", ".join(cats.get("allLocations") or [])
        if j.get("workplaceType") == "remote" and "remote" not in loc.lower():
            loc = f"{loc} (Remote)".strip()
        jobs.append(
            Job(
                source="lever",
                company=company,
                job_id=str(j["id"]),
                title=j.get("text", ""),
                location=loc,
                url=j.get("hostedUrl", ""),
                posted_at=_ms_to_iso(j.get("createdAt")),
            )
        )
    return jobs


async def fetch_ashby(client: httpx.AsyncClient, company: str) -> list[Job]:
    r = await client.get(f"https://api.ashbyhq.com/posting-api/job-board/{company}")
    r.raise_for_status()
    jobs = []
    for j in r.json().get("jobs", []):
        if j.get("isListed") is False:
            continue
        loc = j.get("location", "") or ""
        if j.get("isRemote") and "remote" not in loc.lower():
            loc = f"{loc} (Remote)".strip()
        jobs.append(
            Job(
                source="ashby",
                company=company,
                job_id=str(j["id"]),
                title=j.get("title", ""),
                location=loc,
                url=j.get("jobUrl", ""),
                posted_at=j.get("publishedAt"),
            )
        )
    return jobs


FETCHERS = {
    "greenhouse": fetch_greenhouse,
    "lever": fetch_lever,
    "ashby": fetch_ashby,
}
