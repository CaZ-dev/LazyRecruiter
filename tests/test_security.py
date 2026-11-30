"""Checks that the dashboard is locked down. Run: python tests/test_security.py"""
import os
import sys
import tempfile
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

TMP = Path(tempfile.mkdtemp())
(TMP / "config.yaml").write_text(
    f"database: {TMP / 'test.db'}\ncompanies: {{}}\nsecurity:\n  cookie_secure: false\n")
os.environ["LAZYRECRUITER_CONFIG"] = str(TMP / "config.yaml")

from fastapi.testclient import TestClient  # noqa: E402

from lazyrecruiter import app as appmod  # noqa: E402
from lazyrecruiter.auth import _totp_at, check_totp, hash_password, verify_password  # noqa: E402

ORIGIN = {"Origin": "http://testserver"}
PW = "correct horse battery"


def client():
    return TestClient(appmod.app, follow_redirects=False)


def login(c, user, pw, code="", headers=ORIGIN):
    return c.post("/api/login", json={"username": user, "password": pw, "code": code}, headers=headers)


def test_all():
    auth = appmod.auth
    secret = auth.add_user("alice", PW, with_2fa=True)
    auth.add_user("bob", PW, with_2fa=False)
    assert os.stat(TMP / "test.db").st_mode & 0o077 == 0, "db must be owner-only"

    # password hashing
    h = hash_password("x" * 12)
    assert verify_password("x" * 12, h) and not verify_password("y" * 12, h)
    try:
        auth.add_user("carol", "short", False); raise AssertionError("short password accepted")
    except ValueError:
        pass

    c = client()
    # everything is locked without a session
    assert c.get("/").status_code == 303 and c.get("/").headers["location"] == "/login"
    for path in ("/api/jobs", "/api/status", "/api/me", "/api/stream", "/static/app.js"):
        assert c.get(path).status_code in (401, 303), path
    assert c.post("/api/refresh", headers=ORIGIN).status_code == 401
    assert c.get("/docs").status_code in (303, 404) and c.get("/openapi.json").status_code in (303, 404)
    assert c.get("/static/../config.py").status_code in (303, 404)
    # login page and its assets are public, with security headers
    r = c.get("/login")
    assert r.status_code == 200
    assert "frame-ancestors 'none'" in r.headers["content-security-policy"]
    assert r.headers["x-frame-options"] == "DENY" and r.headers["cache-control"] == "no-store"
    assert c.get("/static/login.js").status_code == 200

    # wrong password / unknown user give the same answer
    assert login(c, "alice", "wrong password!").status_code == 401
    assert login(c, "nobody", PW).json()["error"] == login(c, "alice", "nope nope nope").json()["error"]
    # 2FA: password alone isn't enough
    r = login(c, "alice", PW)
    assert r.status_code == 401 and r.json()["error"] == login(c, "alice", "nope nope nope").json()["error"]
    assert login(c, "alice", PW, "000000").status_code == 401
    # cross-site login attempt is blocked
    assert login(c, "bob", PW, headers={"Origin": "https://evil.example"}).status_code == 403

    # (those were 5 failures for alice: the limiter would now block her, so start fresh)
    appmod.per_account.failures.clear(); appmod.per_ip.failures.clear()
    # success with a valid code
    code = _totp_at(secret, int(time.time() // 30))
    r = login(c, "alice", PW, code)
    assert r.status_code == 200, r.text
    cookie = r.headers["set-cookie"].lower()
    assert "httponly" in cookie and "samesite=strict" in cookie
    assert c.get("/api/me").json() == {"username": "alice"}
    assert c.get("/").status_code == 200 and c.get("/api/jobs").status_code == 200
    # code can't be replayed
    c2 = client()
    assert login(c2, "alice", PW, code).status_code == 401

    # CSRF: a logged-in browser tricked into a cross-site POST is refused
    assert c.post("/api/refresh", headers={"Origin": "https://evil.example"}).status_code == 403
    assert c.post("/api/refresh", headers=ORIGIN).status_code == 200
    assert c.post("/api/refresh", headers=ORIGIN).status_code == 429  # cooldown

    # session token is stored hashed, not in plain text
    token = c.cookies.get("lr_session")
    assert not appmod.db.conn.execute("SELECT 1 FROM sessions WHERE token_hash=?", (token,)).fetchone()
    # forged token is rejected
    c3 = client(); c3.cookies.set("lr_session", "forged-token")
    assert c3.get("/api/me").status_code == 401

    # removing a user kills their session immediately
    c4 = client()
    assert login(c4, "bob", PW).status_code == 200 and c4.get("/api/me").status_code == 200
    auth.remove_user("bob")
    assert c4.get("/api/me").status_code == 401

    # logout ends the session server-side (old cookie no longer works)
    assert c.post("/api/logout", headers=ORIGIN).status_code == 200
    c5 = client(); c5.cookies.set("lr_session", token)
    assert c5.get("/api/me").status_code == 401

    # brute force: locked out after 5 wrong tries, even with the right password after
    c6 = client()
    for _ in range(5):
        login(c6, "alice", "wrong wrong wrong")
    assert login(c6, "alice", PW, _totp_at(secret, int(time.time() // 30) + 1)).status_code == 429

    # TOTP checker accepts ±1 step and rejects reuse
    now = time.time(); step = int(now // 30)
    assert check_totp(secret, _totp_at(secret, step - 1), 0, now) == step - 1
    assert check_totp(secret, _totp_at(secret, step), step, now) is None
    print("all security checks passed")


if __name__ == "__main__":
    test_all()
