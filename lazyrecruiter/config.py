import os
from dataclasses import dataclass, field
from pathlib import Path

import yaml


@dataclass
class Filters:
    include_keywords: list[str] = field(default_factory=list)
    exclude_keywords: list[str] = field(default_factory=list)
    locations: list[str] = field(default_factory=list)


@dataclass
class Security:
    # Send the login cookie only over HTTPS. Keep true in production (behind Caddy etc).
    # Browsers treat http://localhost as secure, so local use still works.
    cookie_secure: bool = True
    session_days: int = 7


@dataclass
class Config:
    poll_interval_minutes: int
    database: str
    filters: Filters
    companies: dict[str, list[str]]
    telegram_token: str | None
    telegram_chat_id: str | None
    security: Security = field(default_factory=Security)


def _load_dotenv(path: Path) -> None:
    """Minimal .env loader so we don't need an extra dependency."""
    if not path.exists():
        return
    for line in path.read_text().splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        os.environ.setdefault(key.strip(), value.strip().strip('"').strip("'"))


def load_config(path: str | None = None) -> Config:
    _load_dotenv(Path(".env"))
    path = path or os.environ.get("LAZYRECRUITER_CONFIG", "config.yaml")
    if not Path(path).exists():
        raise SystemExit(f"Config file {path!r} not found. Copy config.example.yaml to config.yaml.")
    raw = yaml.safe_load(Path(path).read_text()) or {}
    f = raw.get("filters") or {}
    sec = raw.get("security") or {}
    return Config(
        poll_interval_minutes=int(raw.get("poll_interval_minutes", 10)),
        database=raw.get("database", "jobs.db"),
        filters=Filters(
            include_keywords=[k.lower() for k in f.get("include_keywords") or []],
            exclude_keywords=[k.lower() for k in f.get("exclude_keywords") or []],
            locations=[k.lower() for k in f.get("locations") or []],
        ),
        companies={k: list(v or []) for k, v in (raw.get("companies") or {}).items()},
        telegram_token=os.environ.get("TELEGRAM_BOT_TOKEN") or None,
        telegram_chat_id=os.environ.get("TELEGRAM_CHAT_ID") or None,
        security=Security(
            cookie_secure=bool(sec.get("cookie_secure", True)),
            session_days=int(sec.get("session_days", 7)),
        ),
    )
