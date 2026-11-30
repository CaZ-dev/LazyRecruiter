"""LazyRecruiter command line.

  python -m lazyrecruiter                     run the bot + dashboard
  python -m lazyrecruiter once                poll every board once and exit (for cron)
  python -m lazyrecruiter test-telegram       send a test Telegram message
  python -m lazyrecruiter user add NAME       create a dashboard user (2FA on by default)
  python -m lazyrecruiter user list
  python -m lazyrecruiter user remove NAME
  python -m lazyrecruiter user passwd NAME    change a password (signs them out everywhere)
  python -m lazyrecruiter user reset-2fa NAME new 2FA secret (or --disable)
  python -m lazyrecruiter user logout-all [NAME]
"""
import argparse
import asyncio
import getpass
import logging
import os
import sys
from datetime import datetime


def _ask_password() -> str:
    pw = getpass.getpass("Password (12+ characters): ")
    if pw != getpass.getpass("Repeat password: "):
        sys.exit("Passwords don't match.")
    return pw


def _show_2fa(username: str, secret: str) -> None:
    from .auth import totp_uri

    print("\nTwo-factor login is ON for this user.")
    print("In Google Authenticator / 1Password / Authy, add an account manually with this key:\n")
    print(f"    {' '.join(secret[i:i + 4] for i in range(0, len(secret), 4))}\n")
    print(f"Or paste this link into an app that accepts otpauth links:\n    {totp_uri(secret, username)}\n")
    print("Share this key only with the person who owns the account, privately.")


def user_cmd(args) -> None:
    from .auth import Auth
    from .config import load_config
    from .db import DB

    cfg = load_config()
    auth = Auth(DB(cfg.database).conn, cfg.security.session_days)
    try:
        if args.action == "add":
            secret = auth.add_user(args.name, _ask_password(), with_2fa=not args.no_2fa)
            print(f"User {args.name.lower()!r} created.")
            if secret:
                _show_2fa(args.name.lower(), secret)
            else:
                print("Warning: 2FA is off. Anyone with the password can sign in.")
        elif args.action == "list":
            users = auth.list_users()
            if not users:
                print("No users yet.  python -m lazyrecruiter user add <name>")
            for u in users:
                created = datetime.fromtimestamp(u["created_at"]).strftime("%Y-%m-%d")
                print(f"{u['username']:<20} 2FA {'on ' if u['has_2fa'] else 'OFF'}  "
                      f"{u['active_sessions']} active session(s)  created {created}")
        elif args.action == "remove":
            auth.remove_user(args.name)
            print(f"Removed {args.name!r} and ended their sessions.")
        elif args.action == "passwd":
            auth.set_password(args.name, _ask_password())
            print("Password changed. That user has been signed out everywhere.")
        elif args.action == "reset-2fa":
            secret = auth.reset_2fa(args.name, enable=not args.disable)
            if secret:
                _show_2fa(args.name, secret)
            else:
                print("2FA disabled for that user.")
        elif args.action == "logout-all":
            n = auth.logout_everywhere(args.name)
            print(f"Ended {n} session(s).")
    except ValueError as e:
        sys.exit(str(e))


def main() -> None:
    p = argparse.ArgumentParser(prog="python -m lazyrecruiter", description="Job alerts + dashboard")
    sub = p.add_subparsers(dest="cmd")

    run = sub.add_parser("run", help="run the bot and dashboard (default)")
    run.add_argument("--host", default=os.environ.get("HOST", "127.0.0.1"))
    run.add_argument("--port", type=int, default=int(os.environ.get("PORT", 8000)))
    sub.add_parser("once", help="poll all boards once and exit")
    sub.add_parser("test-telegram", help="send a test Telegram message")

    u = sub.add_parser("user", help="manage dashboard users")
    usub = u.add_subparsers(dest="action", required=True)
    a = usub.add_parser("add"); a.add_argument("name"); a.add_argument("--no-2fa", action="store_true")
    usub.add_parser("list")
    for name in ("remove", "passwd"):
        usub.add_parser(name).add_argument("name")
    r = usub.add_parser("reset-2fa"); r.add_argument("name"); r.add_argument("--disable", action="store_true")
    usub.add_parser("logout-all").add_argument("name", nargs="?")

    args = p.parse_args()
    cmd = args.cmd or "run"

    if cmd == "user":
        return user_cmd(args)

    if cmd in ("once", "test-telegram"):
        import httpx

        from .config import load_config
        from .db import DB
        from .poller import Poller

        logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
        cfg = load_config()
        poller = Poller(cfg, DB(cfg.database))
        if cmd == "test-telegram":
            async def test():
                async with httpx.AsyncClient(timeout=30) as c:
                    await poller.telegram.send(c, "✅ LazyRecruiter is connected.")
            asyncio.run(test())
        else:
            asyncio.run(poller.run_once())
        return

    # run
    from .auth import Auth
    from .config import load_config
    from .db import DB

    cfg = load_config()
    if not Auth(DB(cfg.database).conn).has_users():
        sys.exit("No dashboard users yet. Create yours first:\n  python -m lazyrecruiter user add <name>")
    host = getattr(args, "host", os.environ.get("HOST", "127.0.0.1"))
    port = getattr(args, "port", int(os.environ.get("PORT", 8000)))
    if host not in ("127.0.0.1", "localhost", "::1"):
        print(f"Warning: listening on {host} exposes the dashboard to the network. "
              "Prefer 127.0.0.1 behind an HTTPS reverse proxy (see README).", file=sys.stderr)

    import uvicorn

    # proxy_headers: trust X-Forwarded-For only from a proxy on this machine.
    uvicorn.run("lazyrecruiter.app:app", host=host, port=port, proxy_headers=True,
                forwarded_allow_ips="127.0.0.1", server_header=False)


if __name__ == "__main__":
    main()
