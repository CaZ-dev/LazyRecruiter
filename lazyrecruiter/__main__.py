"""Run with:  python -m lazyrecruiter            (dashboard + bot)
         or:  python -m lazyrecruiter --once     (single poll, no web server; good for cron)"""
import argparse
import asyncio
import logging
import os


def main() -> None:
    p = argparse.ArgumentParser(prog="lazyrecruiter")
    p.add_argument("--once", action="store_true", help="poll every board once and exit")
    p.add_argument("--test-telegram", action="store_true", help="send a test message and exit")
    p.add_argument("--host", default=os.environ.get("HOST", "127.0.0.1"))
    p.add_argument("--port", type=int, default=int(os.environ.get("PORT", 8000)))
    args = p.parse_args()

    if args.once or args.test_telegram:
        import httpx

        from .config import load_config
        from .db import DB
        from .poller import Poller

        logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
        cfg = load_config()
        poller = Poller(cfg, DB(cfg.database))
        if args.test_telegram:
            async def test():
                async with httpx.AsyncClient(timeout=30) as c:
                    await poller.telegram.send(c, "✅ LazyRecruiter is connected.")
            asyncio.run(test())
        else:
            asyncio.run(poller.run_once())
        return

    import uvicorn

    uvicorn.run("lazyrecruiter.app:app", host=args.host, port=args.port)


if __name__ == "__main__":
    main()
