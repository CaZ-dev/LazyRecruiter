import asyncio
import json
import logging
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, Request
from fastapi.responses import FileResponse, StreamingResponse

from .config import load_config
from .db import DB
from .poller import Poller

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")

cfg = load_config()
db = DB(cfg.database)
poller = Poller(cfg, db)
STATIC = Path(__file__).parent / "static"


@asynccontextmanager
async def lifespan(_: FastAPI):
    task = asyncio.create_task(poller.loop())
    yield
    task.cancel()


app = FastAPI(title="LazyRecruiter", lifespan=lifespan)


@app.get("/")
def index():
    return FileResponse(STATIC / "index.html")


@app.get("/api/jobs")
def jobs(matched: bool = False, closed: bool = False, q: str = "", limit: int = 500):
    return db.list_jobs(matched_only=matched, include_closed=closed, q=q.strip(), limit=min(limit, 2000))


@app.get("/api/status")
def status():
    return {
        **db.stats(),
        "last_run": poller.last_run,
        "poll_interval_minutes": cfg.poll_interval_minutes,
        "telegram_enabled": poller.telegram.enabled,
        "boards": db.boards(),
    }


@app.post("/api/refresh")
async def refresh():
    asyncio.create_task(poller.run_once())
    return {"ok": True}


@app.get("/api/stream")
async def stream(request: Request):
    """Server-Sent Events: the dashboard reloads its list when a poll finishes."""
    q: asyncio.Queue = asyncio.Queue(maxsize=20)
    poller.subscribers.add(q)

    async def gen():
        try:
            yield "retry: 5000\n\n"
            while not await request.is_disconnected():
                try:
                    event = await asyncio.wait_for(q.get(), timeout=15)
                    yield f"data: {json.dumps(event)}\n\n"
                except asyncio.TimeoutError:
                    yield ": keep-alive\n\n"
        finally:
            poller.subscribers.discard(q)

    return StreamingResponse(gen(), media_type="text/event-stream")
