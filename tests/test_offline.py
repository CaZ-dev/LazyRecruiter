"""Offline end-to-end test: fake board responses, check parsing, dedup, filters and alerts.
Run: python -m pytest tests  (or python tests/test_offline.py)"""
import asyncio
import json
import sys
from pathlib import Path

import httpx

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from lazyrecruiter import poller as poller_mod
from lazyrecruiter.config import Config, Filters
from lazyrecruiter.db import DB
from lazyrecruiter.poller import Poller

STATE = {"round": 0, "telegram": []}


def handler(request: httpx.Request) -> httpx.Response:
    host, path = request.url.host, request.url.path
    extra = STATE["round"] >= 1
    if host == "boards-api.greenhouse.io":
        jobs = [{"id": 1, "title": "Backend Engineer", "location": {"name": "Remote - India"},
                 "absolute_url": "https://x/1", "updated_at": "2026-11-01T00:00:00Z"}]
        if extra:
            jobs.append({"id": 2, "title": "Senior Software Engineer", "location": {"name": "Bengaluru"},
                         "absolute_url": "https://x/2", "first_published": "2026-11-30T00:00:00Z"})
            jobs.append({"id": 3, "title": "Account Executive", "location": {"name": "Remote"},
                         "absolute_url": "https://x/3"})
        return httpx.Response(200, json={"jobs": jobs})
    if host == "api.lever.co":
        jobs = [] if extra else [{"id": "a", "text": "Data Scientist", "hostedUrl": "https://l/a",
                                  "categories": {"location": "London"}, "workplaceType": "remote",
                                  "createdAt": 1764460800000}]
        return httpx.Response(200, json=jobs)
    if host == "api.ashbyhq.com":
        if extra:
            return httpx.Response(500)
        return httpx.Response(200, json={"jobs": [{"id": "z", "title": "Engineering Intern",
                                                   "location": "Remote", "jobUrl": "https://a/z"}]})
    if host == "api.telegram.org":
        STATE["telegram"].append(json.loads(request.content)["text"])
        return httpx.Response(200, json={"ok": True})
    return httpx.Response(404)


def test_end_to_end(tmp_path=None):
    tmp = Path(tmp_path or "/tmp") / "lr_test.db"
    tmp.unlink(missing_ok=True)
    real_client = httpx.AsyncClient
    poller_mod.httpx.AsyncClient = lambda **kw: real_client(transport=httpx.MockTransport(handler), **kw)
    try:
        cfg = Config(10, str(tmp),
                     Filters(["engineer", "data scientist"], ["intern"], ["remote", "india", "bengaluru"]),
                     {"greenhouse": ["acme"], "lever": ["beta"], "ashby": ["gamma"]}, "TOKEN", "123")
        db = DB(cfg.database)
        p = Poller(cfg, db)

        asyncio.run(p.run_once())           # first sync: store backlog, no alerts
        assert STATE["telegram"] == []
        assert db.stats()["open_jobs"] == 3
        assert {j["title"] for j in db.list_jobs(True, False, "", 100)} == {"Backend Engineer", "Data Scientist"}

        STATE["round"] = 1
        asyncio.run(p.run_once())           # 2 new greenhouse jobs, lever job closed, ashby errors
        assert len(STATE["telegram"]) == 1
        msg = STATE["telegram"][0]
        assert "Senior Software Engineer" in msg and "Account Executive" not in msg

        closed = {j["title"] for j in db.list_jobs(False, True, "", 100) if j["closed"]}
        assert closed == {"Data Scientist"}
        assert any(b["last_error"] for b in db.boards() if b["key"] == "ashby:gamma")
        assert db.list_jobs(False, True, "", 100) and len(db.list_jobs(False, True, "Intern", 100)) == 1

        asyncio.run(p.run_once())           # nothing new: no duplicate alerts
        assert len(STATE["telegram"]) == 1
    finally:
        poller_mod.httpx.AsyncClient = real_client
    print("all checks passed")


if __name__ == "__main__":
    test_end_to_end()
