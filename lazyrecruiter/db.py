import os
import sqlite3
from datetime import datetime, timezone

from .models import Job

SCHEMA = """
CREATE TABLE IF NOT EXISTS jobs (
    uid        TEXT PRIMARY KEY,
    source     TEXT NOT NULL,
    company    TEXT NOT NULL,
    title      TEXT NOT NULL,
    location   TEXT NOT NULL,
    url        TEXT NOT NULL,
    posted_at  TEXT,
    first_seen TEXT NOT NULL,
    last_seen  TEXT NOT NULL,
    matched    INTEGER NOT NULL DEFAULT 0,
    closed     INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS jobs_first_seen ON jobs(first_seen DESC);
CREATE TABLE IF NOT EXISTS boards (
    key        TEXT PRIMARY KEY,   -- source:company
    last_ok    TEXT,
    last_error TEXT,
    job_count  INTEGER
);
"""


def now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


class DB:
    def __init__(self, path: str):
        if path != ":memory:" and not os.path.exists(path):
            # Create the file readable by its owner only (it holds password hashes).
            os.close(os.open(path, os.O_CREAT | os.O_WRONLY, 0o600))
        self.conn = sqlite3.connect(path, check_same_thread=False)
        self.conn.row_factory = sqlite3.Row
        self.conn.executescript(SCHEMA)

    def board_seen_before(self, key: str) -> bool:
        row = self.conn.execute("SELECT last_ok FROM boards WHERE key=?", (key,)).fetchone()
        return bool(row and row["last_ok"])

    def upsert_jobs(self, board_key: str, jobs: list[Job], matched: dict[str, bool]) -> list[Job]:
        """Store jobs; return the ones not seen before. Jobs that vanished are marked closed."""
        ts = now()
        existing = {
            r["uid"]
            for r in self.conn.execute(
                "SELECT uid FROM jobs WHERE source||':'||company = ?", (board_key,)
            )
        }
        new = [j for j in jobs if j.uid not in existing]
        with self.conn:
            for j in jobs:
                self.conn.execute(
                    """INSERT INTO jobs (uid, source, company, title, location, url, posted_at,
                                         first_seen, last_seen, matched, closed)
                       VALUES (?,?,?,?,?,?,?,?,?,?,0)
                       ON CONFLICT(uid) DO UPDATE SET
                         title=excluded.title, location=excluded.location, url=excluded.url,
                         last_seen=excluded.last_seen, matched=excluded.matched, closed=0""",
                    (j.uid, j.source, j.company, j.title, j.location, j.url, j.posted_at,
                     ts, ts, int(matched[j.uid])),
                )
            current = {j.uid for j in jobs}
            gone = existing - current
            self.conn.executemany("UPDATE jobs SET closed=1 WHERE uid=?", [(u,) for u in gone])
            self.conn.execute(
                """INSERT INTO boards (key, last_ok, last_error, job_count) VALUES (?,?,NULL,?)
                   ON CONFLICT(key) DO UPDATE SET last_ok=excluded.last_ok, last_error=NULL,
                                                  job_count=excluded.job_count""",
                (board_key, ts, len(jobs)),
            )
        return new

    def record_error(self, board_key: str, error: str) -> None:
        with self.conn:
            self.conn.execute(
                """INSERT INTO boards (key, last_error) VALUES (?,?)
                   ON CONFLICT(key) DO UPDATE SET last_error=excluded.last_error""",
                (board_key, f"{now()} {error}"[:500]),
            )

    def list_jobs(self, matched_only: bool, include_closed: bool, q: str, limit: int) -> list[dict]:
        sql = "SELECT * FROM jobs WHERE 1=1"
        args: list = []
        if matched_only:
            sql += " AND matched=1"
        if not include_closed:
            sql += " AND closed=0"
        if q:
            sql += " AND (title LIKE ? OR company LIKE ? OR location LIKE ?)"
            args += [f"%{q}%"] * 3
        sql += " ORDER BY first_seen DESC, posted_at DESC LIMIT ?"
        args.append(limit)
        return [dict(r) for r in self.conn.execute(sql, args)]

    def boards(self) -> list[dict]:
        return [dict(r) for r in self.conn.execute("SELECT * FROM boards ORDER BY key")]

    def stats(self) -> dict:
        r = self.conn.execute(
            """SELECT COUNT(*) AS open_jobs, COALESCE(SUM(matched),0) AS matched_jobs
               FROM jobs WHERE closed=0"""
        ).fetchone()
        return dict(r)
