import asyncio
import logging

import httpx

from .config import Config
from .db import DB, now
from .filters import matches
from .models import Job
from .notifier import Telegram
from .sources import FETCHERS

log = logging.getLogger(__name__)

CONCURRENCY = 8


class Poller:
    def __init__(self, cfg: Config, db: DB):
        self.cfg, self.db = cfg, db
        self.telegram = Telegram(cfg.telegram_token, cfg.telegram_chat_id)
        self.subscribers: set[asyncio.Queue] = set()  # live dashboard connections
        self.last_run: str | None = None
        self._lock = asyncio.Lock()

    def _broadcast(self, event: dict) -> None:
        for q in list(self.subscribers):
            try:
                q.put_nowait(event)
            except asyncio.QueueFull:
                pass

    async def _poll_board(self, client, sem, source: str, company: str) -> list[Job]:
        key = f"{source}:{company}"
        async with sem:
            try:
                jobs = await FETCHERS[source](client, company)
            except Exception as e:  # one broken board must not stop the others
                log.warning("%s failed: %s", key, e)
                self.db.record_error(key, repr(e))
                return []
        first_time = not self.db.board_seen_before(key)
        flags = {j.uid: matches(j, self.cfg.filters) for j in jobs}
        new = self.db.upsert_jobs(key, jobs, flags)
        if first_time:
            # First sync of a board: store its backlog quietly instead of sending
            # hundreds of alerts for jobs that were already open.
            log.info("%s: first sync, stored %d jobs without alerting", key, len(jobs))
            return []
        if new:
            log.info("%s: %d new jobs", key, len(new))
        return new

    async def run_once(self) -> bool:
        """Run one poll cycle. Returns False if a cycle was already running."""
        if self._lock.locked():
            return False
        async with self._lock:
            await self._run()
        return True

    async def _run(self) -> None:
        sem = asyncio.Semaphore(CONCURRENCY)
        headers = {"User-Agent": "LazyRecruiter/1.0 (personal job alerts)"}
        async with httpx.AsyncClient(timeout=30, headers=headers, follow_redirects=True) as client:
            tasks = [
                self._poll_board(client, sem, source, company)
                for source, companies in self.cfg.companies.items()
                if source in FETCHERS
                for company in companies
            ]
            results = await asyncio.gather(*tasks)
            new_jobs = [j for batch in results for j in batch]
            matched = [j for j in new_jobs if matches(j, self.cfg.filters)]
            if matched:
                await self.telegram.alert_jobs(client, matched)
        self.last_run = now()
        self._broadcast({"type": "refresh", "new": len(new_jobs), "matched": len(matched)})

    async def loop(self) -> None:
        unknown = set(self.cfg.companies) - set(FETCHERS)
        if unknown:
            log.warning("Ignoring unknown job boards in config: %s", ", ".join(sorted(unknown)))
        while True:
            try:
                await self.run_once()
            except Exception:
                log.exception("Poll cycle failed")
            await asyncio.sleep(self.cfg.poll_interval_minutes * 60)
