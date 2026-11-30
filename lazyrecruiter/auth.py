"""Accounts, password hashing, two-factor codes (TOTP), sessions and login rate limiting.

Only stdlib crypto is used:
  * passwords: scrypt with a random salt per user
  * sessions: 256-bit random tokens; only their SHA-256 is stored, so a leaked
    database can't be used to log in
  * 2FA: RFC 6238 TOTP, compatible with Google Authenticator, 1Password, Authy...
"""
import base64
import hashlib
import hmac
import re
import secrets
import sqlite3
import struct
import time
from collections import defaultdict, deque
from urllib.parse import quote

SCRYPT = {"n": 2**14, "r": 8, "p": 1}
MIN_PASSWORD_LEN = 12
USERNAME_RE = re.compile(r"^[a-z0-9_.-]{2,32}$")

SCHEMA = """
CREATE TABLE IF NOT EXISTS users (
    username       TEXT PRIMARY KEY,
    pw_hash        TEXT NOT NULL,
    totp_secret    TEXT,
    totp_last_step INTEGER NOT NULL DEFAULT 0,
    created_at     INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    username   TEXT NOT NULL REFERENCES users(username) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    ip         TEXT,
    user_agent TEXT
);
"""


# ---------- passwords ----------

def hash_password(password: str) -> str:
    salt = secrets.token_bytes(16)
    h = hashlib.scrypt(password.encode(), salt=salt, dklen=32, **SCRYPT)
    b64 = lambda b: base64.b64encode(b).decode()
    return f"scrypt${SCRYPT['n']}${SCRYPT['r']}${SCRYPT['p']}${b64(salt)}${b64(h)}"


def verify_password(password: str, stored: str) -> bool:
    try:
        _, n, r, p, salt, h = stored.split("$")
        expected = base64.b64decode(h)
        got = hashlib.scrypt(password.encode(), salt=base64.b64decode(salt),
                             n=int(n), r=int(r), p=int(p), dklen=len(expected))
        return hmac.compare_digest(got, expected)
    except Exception:
        return False


# Checked against when the username doesn't exist, so the response time doesn't
# reveal which usernames are real.
_DUMMY_HASH = hash_password(secrets.token_hex(16))


# ---------- TOTP (2FA) ----------

def new_totp_secret() -> str:
    return base64.b32encode(secrets.token_bytes(20)).decode().rstrip("=")


def _totp_at(secret: str, step: int) -> str:
    key = base64.b32decode(secret + "=" * (-len(secret) % 8), casefold=True)
    digest = hmac.new(key, struct.pack(">Q", step), hashlib.sha1).digest()
    o = digest[-1] & 0x0F
    return f"{(struct.unpack('>I', digest[o:o + 4])[0] & 0x7FFFFFFF) % 1_000_000:06d}"


def totp_uri(secret: str, username: str) -> str:
    return f"otpauth://totp/LazyRecruiter:{quote(username)}?secret={secret}&issuer=LazyRecruiter"


def check_totp(secret: str, code: str, last_step: int, now: float | None = None) -> int | None:
    """Return the matched time step, or None. Allows ±30 s clock drift and
    rejects codes already used (step <= last_step) to stop replay."""
    code = (code or "").replace(" ", "")
    if not re.fullmatch(r"\d{6}", code):
        return None
    current = int((now or time.time()) // 30)
    for step in (current - 1, current, current + 1):
        if step > last_step and hmac.compare_digest(_totp_at(secret, step), code):
            return step
    return None


# ---------- rate limiting ----------

class RateLimiter:
    """Counts failed logins in a sliding window, in memory."""

    def __init__(self, max_failures: int, window_seconds: int):
        self.max, self.window = max_failures, window_seconds
        self.failures: dict[str, deque] = defaultdict(deque)

    def _trim(self, key: str) -> deque:
        q, cutoff = self.failures[key], time.monotonic() - self.window
        while q and q[0] < cutoff:
            q.popleft()
        return q

    def blocked(self, key: str) -> bool:
        return len(self._trim(key)) >= self.max

    def fail(self, key: str) -> None:
        self._trim(key).append(time.monotonic())

    def reset(self, key: str) -> None:
        self.failures.pop(key, None)


# ---------- users & sessions ----------

def _token_hash(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


class Auth:
    def __init__(self, conn: sqlite3.Connection, session_days: int = 7):
        self.conn = conn
        self.session_ttl = session_days * 86400
        conn.execute("PRAGMA foreign_keys = ON")
        conn.executescript(SCHEMA)

    # --- user management (CLI only; there is deliberately no web sign-up) ---

    def add_user(self, username: str, password: str, with_2fa: bool) -> str | None:
        username = username.strip().lower()
        if not USERNAME_RE.fullmatch(username):
            raise ValueError("Username must be 2-32 characters: a-z, 0-9, _ . -")
        if len(password) < MIN_PASSWORD_LEN:
            raise ValueError(f"Password must be at least {MIN_PASSWORD_LEN} characters.")
        if self.conn.execute("SELECT 1 FROM users WHERE username=?", (username,)).fetchone():
            raise ValueError(f"User {username!r} already exists.")
        secret = new_totp_secret() if with_2fa else None
        with self.conn:
            self.conn.execute(
                "INSERT INTO users (username, pw_hash, totp_secret, created_at) VALUES (?,?,?,?)",
                (username, hash_password(password), secret, int(time.time())),
            )
        return secret

    def set_password(self, username: str, password: str) -> None:
        if len(password) < MIN_PASSWORD_LEN:
            raise ValueError(f"Password must be at least {MIN_PASSWORD_LEN} characters.")
        with self.conn:
            cur = self.conn.execute("UPDATE users SET pw_hash=? WHERE username=?",
                                    (hash_password(password), username))
            if not cur.rowcount:
                raise ValueError(f"No user {username!r}.")
            self.conn.execute("DELETE FROM sessions WHERE username=?", (username,))

    def reset_2fa(self, username: str, enable: bool = True) -> str | None:
        secret = new_totp_secret() if enable else None
        with self.conn:
            cur = self.conn.execute(
                "UPDATE users SET totp_secret=?, totp_last_step=0 WHERE username=?", (secret, username))
            if not cur.rowcount:
                raise ValueError(f"No user {username!r}.")
            self.conn.execute("DELETE FROM sessions WHERE username=?", (username,))
        return secret

    def remove_user(self, username: str) -> None:
        with self.conn:
            self.conn.execute("DELETE FROM sessions WHERE username=?", (username,))
            if not self.conn.execute("DELETE FROM users WHERE username=?", (username,)).rowcount:
                raise ValueError(f"No user {username!r}.")

    def logout_everywhere(self, username: str | None = None) -> int:
        with self.conn:
            if username:
                return self.conn.execute("DELETE FROM sessions WHERE username=?", (username,)).rowcount
            return self.conn.execute("DELETE FROM sessions").rowcount

    def list_users(self) -> list[dict]:
        rows = self.conn.execute(
            """SELECT u.username, u.totp_secret IS NOT NULL AS has_2fa, u.created_at,
                      (SELECT COUNT(*) FROM sessions s WHERE s.username=u.username
                         AND s.expires_at > strftime('%s','now')) AS active_sessions
               FROM users u ORDER BY u.username""").fetchall()
        return [dict(r) for r in rows]

    def has_users(self) -> bool:
        return bool(self.conn.execute("SELECT 1 FROM users LIMIT 1").fetchone())

    # --- login ---

    def authenticate(self, username: str, password: str, code: str) -> tuple[bool, str]:
        """Returns (ok, reason). Every failure is reported the same way ('invalid'), so a
        caller can't learn whether the password alone was right."""
        username = (username or "").strip().lower()
        row = self.conn.execute(
            "SELECT pw_hash, totp_secret, totp_last_step FROM users WHERE username=?", (username,)
        ).fetchone()
        pw_ok = verify_password(password or "", row["pw_hash"] if row else _DUMMY_HASH)
        if not row or not pw_ok:
            return False, "invalid"
        if row["totp_secret"]:
            step = check_totp(row["totp_secret"], code, row["totp_last_step"])
            if step is None:
                return False, "invalid"
            with self.conn:
                self.conn.execute("UPDATE users SET totp_last_step=? WHERE username=?", (step, username))
        return True, "ok"

    def create_session(self, username: str, ip: str | None, user_agent: str | None) -> str:
        token = secrets.token_urlsafe(32)
        now = int(time.time())
        with self.conn:
            self.conn.execute("DELETE FROM sessions WHERE expires_at <= ?", (now,))
            self.conn.execute(
                "INSERT INTO sessions VALUES (?,?,?,?,?,?)",
                (_token_hash(token), username.strip().lower(), now, now + self.session_ttl,
                 ip, (user_agent or "")[:200]),
            )
        return token

    def session_user(self, token: str | None) -> str | None:
        if not token or len(token) > 100:
            return None
        row = self.conn.execute(
            "SELECT username FROM sessions WHERE token_hash=? AND expires_at > ?",
            (_token_hash(token), int(time.time())),
        ).fetchone()
        return row["username"] if row else None

    def end_session(self, token: str | None) -> None:
        if token:
            with self.conn:
                self.conn.execute("DELETE FROM sessions WHERE token_hash=?", (_token_hash(token),))
