# LazyRecruiter

Watches company job boards, sends **Telegram alerts** for new openings that match your filters, and shows them on a **live dashboard**.

It reads the public job feeds that companies publish through **Greenhouse, Lever and Ashby**, the systems most tech companies use for hiring. There's no LinkedIn scraping, so nothing can get your account banned, and jobs usually show up here before they reach LinkedIn.

## Setup (about 5 minutes)

```bash
python3 -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
cp config.example.yaml config.yaml   # pick companies, keywords, locations
cp .env.example .env                 # add your Telegram details
```

**Telegram:**
1. In Telegram, message **@BotFather** → `/newbot` → copy the token into `TELEGRAM_BOT_TOKEN`.
2. Send any message to your new bot.
3. Open `https://api.telegram.org/bot<TOKEN>/getUpdates` and copy `"chat":{"id": ...}` into `TELEGRAM_CHAT_ID`.
4. Check it: `python -m lazyrecruiter --test-telegram`

## Run

```bash
python -m lazyrecruiter                 # bot + dashboard at http://127.0.0.1:8000
python -m lazyrecruiter --once          # poll once and exit (for cron)
python -m lazyrecruiter --host 0.0.0.0  # make the dashboard reachable from other devices
```

The **first check of each company saves its existing openings without alerting**, so you don't get hundreds of messages. After that, you get an alert for every new opening that matches your filters.

## Adding companies

Find the company's careers page and look at the link of any job:

| Job link looks like | Add to `config.yaml` |
|---|---|
| `boards.greenhouse.io/stripe/...` or `job-boards.greenhouse.io/stripe` | `greenhouse: [stripe]` |
| `jobs.lever.co/spotify/...` | `lever: [spotify]` |
| `jobs.ashbyhq.com/openai/...` | `ashby: [openai]` |

If a slug is wrong, the dashboard's **boards** section shows it as failing.

## Dashboard

- Updates live (via Server-Sent Events) whenever a check finishes
- **NEW** badge for jobs first seen in the last 24 hours, **match** badge for jobs that pass your filters
- Search box, a "matches only" toggle and a "show closed" toggle (jobs taken down by the company)
- "Check now" button, plus the health of each board

## Keeping it running

Run it on any always-on machine: a $5 VPS, a Raspberry Pi, Railway or Fly.io. On a VPS, put it under `systemd` or run it in `tmux`. The dashboard has **no login**, so only expose it publicly behind something like Cloudflare Access or Tailscale.

## How it works

```
every N min → fetch all boards concurrently → normalise → SQLite (dedup on source:company:id)
            → new + matches filters → Telegram     → notify dashboard → browser reloads list
```

| File | Role |
|---|---|
| `lazyrecruiter/sources.py` | Greenhouse / Lever / Ashby fetchers. Add new sources here. |
| `lazyrecruiter/poller.py` | Polling loop, first-sync logic, alerts |
| `lazyrecruiter/db.py` | SQLite storage, dedup, closed-job tracking |
| `lazyrecruiter/filters.py` | Keyword and location matching |
| `lazyrecruiter/notifier.py` | Telegram messages (batched, 10 jobs each) |
| `lazyrecruiter/app.py`, `static/index.html` | API and live dashboard |

Test: `python tests/test_offline.py` (no network needed).
