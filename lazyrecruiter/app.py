import asyncio
import json
import logging
import time
from contextlib import asynccontextmanager
from pathlib import Path
from urllib.parse import urlsplit

from fastapi import FastAPI, Request
from fastapi.responses import FileResponse, JSONResponse, RedirectResponse, Response, StreamingResponse

from .auth import Auth, RateLimiter
from .config import load_config
from .db import DB
from .poller import Poller

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
log = logging.getLogger("lazyrecruiter.web")

cfg = load_config()
db = DB(cfg.database)
auth = Auth(db.conn, cfg.security.session_days)
poller = Poller(cfg, db)
STATIC = Path(__file__).parent / "static"

# "__Host-" cookies are only accepted by browsers when Secure, path=/ and no domain,
# which stops subdomains or plain-HTTP pages from setting or overwriting them.
COOKIE = "__Host-lr_session" if cfg.security.cookie_secure else "lr_session"

# 5 wrong tries per username+IP, 20 per IP, within 15 minutes.
per_account = RateLimiter(5, 15 * 60)
per_ip = RateLimiter(20, 15 * 60)

MANUAL_REFRESH_COOLDOWN = 60
_last_manual_refresh = 0.0

# Files anyone may load: just what the login page needs.
PUBLIC_STATIC = {"login.js", "style.css"}

SECURITY_HEADERS = {
    "Content-Security-Policy": (
        "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; "
        "connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'"
    ),
    "X-Frame-Options": "DENY",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=(), interest-cohort=()",
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Resource-Policy": "same-origin",
}
if cfg.security.cookie_secure:
    SECURITY_HEADERS["Strict-Transport-Security"] = "max-age=31536000; includeSubDomains"


@asynccontextmanager
async def lifespan(_: FastAPI):
    if not auth.has_users():
        log.error("No users exist yet. Create one first:  python -m lazyrecruiter user add <name>")
    task = asyncio.create_task(poller.loop())
    yield
    task.cancel()


# API docs are turned off: they'd advertise every endpoint to anyone who finds the site.
app = FastAPI(title="LazyRecruiter", lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)


def _client_ip(request: Request) -> str:
    # Behind a reverse proxy on the same machine, uvicorn fills this in from
    # X-Forwarded-For (it trusts only 127.0.0.1 by default).
    return request.client.host if request.client else "unknown"


def _same_origin(request: Request) -> bool:
    """CSRF guard for state-changing requests: the browser's Origin header must
    match the host the request was sent to."""
    origin = request.headers.get("origin")
    if not origin:
        # Browsers always send Origin on POST from scripts; its absence means a non-browser
        # client, which can't ride on a victim's cookies anyway. Fall back to Referer.
        ref = request.headers.get("referer")
        if not ref:
            return True
        origin = ref
    return urlsplit(origin).netloc == request.headers.get("host")


def _is_public(path: str) -> bool:
    if path in ("/login", "/api/login", "/healthz"):
        return True
    return path.startswith("/static/") and path.removeprefix("/static/") in PUBLIC_STATIC


@app.middleware("http")
async def guard(request: Request, call_next):
    path = request.url.path
    if request.method not in ("GET", "HEAD", "OPTIONS") and not _same_origin(request):
        resp: Response = JSONResponse({"error": "cross-origin request blocked"}, status_code=403)
    elif _is_public(path):
        resp = await call_next(request)
    else:
        user = auth.session_user(request.cookies.get(COOKIE))
        if user:
            request.state.user = user
            resp = await call_next(request)
        elif path.startswith("/api/"):
            resp = JSONResponse({"error": "not signed in"}, status_code=401)
        else:
            resp = RedirectResponse("/login", status_code=303)
    for k, v in SECURITY_HEADERS.items():
        resp.headers.setdefault(k, v)
    if path.startswith("/api/") or path in ("/", "/login"):
        resp.headers["Cache-Control"] = "no-store"
    return resp


# ---------- pages & static files ----------

@app.get("/")
async def index():
    return FileResponse(STATIC / "index.html")


@app.get("/login")
async def login_page(request: Request):
    if auth.session_user(request.cookies.get(COOKIE)):
        return RedirectResponse("/", status_code=303)
    return FileResponse(STATIC / "login.html")


@app.get("/static/{name}")
async def static_file(name: str):
    path = (STATIC / name).resolve()
    if path.parent != STATIC.resolve() or not path.is_file() or path.suffix not in (".js", ".css"):
        return JSONResponse({"error": "not found"}, status_code=404)
    return FileResponse(path)


@app.get("/healthz")
async def healthz():
    return {"ok": True}


# ---------- auth ----------

@app.post("/api/login")
async def login(request: Request):
    ip = _client_ip(request)
    try:
        body = await request.json()
        username = str(body.get("username", ""))[:64].strip().lower()
        password = str(body.get("password", ""))[:256]
        code = str(body.get("code", ""))[:12]
    except Exception:
        return JSONResponse({"error": "bad request"}, status_code=400)

    account_key = f"{username}|{ip}"
    if per_ip.blocked(ip) or per_account.blocked(account_key):
        log.warning("login rate-limited ip=%s user=%s", ip, username)
        return JSONResponse({"error": "Too many attempts. Try again in 15 minutes."}, status_code=429)

    # scrypt takes ~50ms; run it off the event loop so the bot keeps working.
    ok, _ = await asyncio.to_thread(auth.authenticate, username, password, code)
    if not ok:
        per_ip.fail(ip)
        per_account.fail(account_key)
        log.warning("failed login ip=%s user=%s", ip, username)
        return JSONResponse({"error": "Wrong username, password or code."}, status_code=401)

    per_account.reset(account_key)
    token = auth.create_session(username, ip, request.headers.get("user-agent"))
    log.info("login ok user=%s ip=%s", username, ip)
    resp = JSONResponse({"ok": True})
    resp.set_cookie(COOKIE, token, max_age=cfg.security.session_days * 86400, path="/",
                    httponly=True, secure=cfg.security.cookie_secure, samesite="strict")
    return resp


@app.post("/api/logout")
async def logout(request: Request):
    auth.end_session(request.cookies.get(COOKIE))
    resp = JSONResponse({"ok": True})
    resp.delete_cookie(COOKIE, path="/", secure=cfg.security.cookie_secure, httponly=True, samesite="strict")
    return resp


@app.get("/api/me")
async def me(request: Request):
    return {"username": request.state.user}


# ---------- data (all behind login via the middleware) ----------

@app.get("/api/jobs")
async def jobs(matched: bool = False, closed: bool = False, q: str = "", limit: int = 500):
    return db.list_jobs(matched_only=matched, include_closed=closed, q=q.strip()[:100],
                        limit=max(1, min(limit, 2000)))


@app.get("/api/status")
async def status():
    return {
        **db.stats(),
        "last_run": poller.last_run,
        "poll_interval_minutes": cfg.poll_interval_minutes,
        "telegram_enabled": poller.telegram.enabled,
        "boards": db.boards(),
    }


@app.post("/api/refresh")
async def refresh():
    global _last_manual_refresh
    wait = MANUAL_REFRESH_COOLDOWN - (time.monotonic() - _last_manual_refresh)
    if wait > 0:
        return JSONResponse({"ok": False, "error": f"Please wait {int(wait)}s."}, status_code=429)
    _last_manual_refresh = time.monotonic()
    asyncio.create_task(poller.run_once())
    return {"ok": True}


@app.get("/api/stream")
async def stream(request: Request):
    """Server-Sent Events: the dashboard reloads its list when a poll finishes.
    The session is re-checked every 15 s, so logging out or removing a user
    also cuts off their live feed."""
    token = request.cookies.get(COOKIE)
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
                    if not auth.session_user(token):
                        yield 'event: logout\ndata: {}\n\n'
                        return
                    yield ": keep-alive\n\n"
        finally:
            poller.subscribers.discard(q)

    return StreamingResponse(gen(), media_type="text/event-stream",
                             headers={"Cache-Control": "no-store", "X-Accel-Buffering": "no"})
