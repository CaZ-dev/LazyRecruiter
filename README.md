# LazyRecruiter

Watches company job boards, sends **Telegram alerts** for new openings that match your filters, and shows them on a **live dashboard**.

It reads the public job feeds that companies publish through **Greenhouse, Lever and Ashby**, the systems most tech companies use for hiring. There's no LinkedIn scraping, so nothing can get your account banned, and jobs usually show up here before they reach LinkedIn.

## Two ways to run it

| | **Cloudflare, no server** ([`cloudflare/`](cloudflare/README.md)) | **Your own server** (this page) |
|---|---|---|
| Runs on | Cloudflare Workers + D1 database | Any Ubuntu/Debian machine |
| Cost | Free plan + domain (~$10/yr) | Server (~$4–7/mo) |
| Maintenance | None | OS updates, backups |
| Login | Cloudflare Access (email code / Google) | Built-in accounts + 2FA |
| Settings | Edited in the dashboard | `config.yaml` |

**For Cloudflare, follow [cloudflare/README.md](cloudflare/README.md).** The rest of this page covers the server version.

## Quick install on a server (Ubuntu/Debian)

```bash
git clone -b claude/linkedin-scraper-alerts-p844gx https://github.com/CaZ-dev/LazyRecruiter
cd LazyRecruiter && sudo bash deploy/install.sh
```

The script installs everything into `/opt/lazyrecruiter`, then:
- connects Telegram (it finds your chat ID for you)
- creates your login with 2FA
- runs the bot as a background service
- optionally sets up private access through Tailscale or a domain over HTTPS, plus a firewall

To update later: `git pull`, then run the script again. Your settings and data are kept.

## Manual setup (about 5 minutes)

```bash
python3 -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
cp config.example.yaml config.yaml   # pick companies, keywords, locations
cp .env.example .env                 # add your Telegram details
```

**Create your login** (the dashboard won't start until a user exists):
```bash
python -m lazyrecruiter user add yourname
```
It asks for a password (12+ characters) and shows a **2FA key**. Add it to Google Authenticator, 1Password or Authy ("enter a setup key").

**Telegram:**
1. In Telegram, message **@BotFather** → `/newbot` → copy the token into `TELEGRAM_BOT_TOKEN`.
2. Send any message to your new bot.
3. Open `https://api.telegram.org/bot<TOKEN>/getUpdates` and copy `"chat":{"id": ...}` into `TELEGRAM_CHAT_ID`.
4. Check it: `python -m lazyrecruiter test-telegram`

## Run

```bash
python -m lazyrecruiter                 # bot + dashboard at http://127.0.0.1:8000
python -m lazyrecruiter once            # poll once and exit (for cron)
python -m lazyrecruiter test-telegram   # check Telegram works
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

## Who can access it

Only people you create accounts for. **There is no sign-up page**: accounts can only be made by someone with shell access to the server.

```bash
python -m lazyrecruiter user add friend        # share the password + 2FA key with them privately
python -m lazyrecruiter user list              # who has access, 2FA status, active sessions
python -m lazyrecruiter user remove friend     # access ends immediately, even mid-session
python -m lazyrecruiter user passwd yourname   # change password (signs out all devices)
python -m lazyrecruiter user reset-2fa yourname  # lost phone? get a new 2FA key
python -m lazyrecruiter user logout-all        # sign everyone out everywhere
```

Telegram alerts only go to the chat ID in `.env`. To alert several people, add the bot to a private Telegram group and use the group's chat ID.

### What protects the dashboard

| Threat | Protection |
|---|---|
| Stolen or guessed password | **2FA** (authenticator app code) on by default; 12+ character passwords, hashed with **scrypt** |
| Brute-force guessing | Locked after **5 wrong tries per account** (20 per IP) for 15 minutes; failures are logged with the IP. Every failure gets the same message, so attackers can't tell which part was wrong. |
| Stolen database file | Only password hashes and **hashed** session tokens are stored. The file is owner-readable only (`600`). |
| Session theft | Random 256-bit tokens in an `HttpOnly`, `Secure`, `SameSite=Strict`, `__Host-` cookie (JavaScript can't read it, it's HTTPS-only, and it's never sent from other sites); expires after 7 days; revoked instantly on logout, password change or user removal |
| Cross-site request forgery | `SameSite=Strict` cookie **plus** an Origin check on every POST |
| Script injection (XSS) | All job data is escaped; strict **Content-Security-Policy** (no inline scripts) |
| Clickjacking, sniffing, leaks | `frame-ancestors 'none'`, `X-Frame-Options`, `nosniff`, `no-referrer`, HSTS, `no-store` caching |
| Discovery | API docs disabled, server header removed, `noindex`; only the login page is reachable without a session |
| Snooping on the network | Listens on `127.0.0.1` only. Reach it through HTTPS (below). |

## Deploying securely

Run it on any always-on Linux machine (a $5 VPS or a Raspberry Pi). Pick **one**:

**Option A: private network only (most secure).** Install [Tailscale](https://tailscale.com) on the server and on your devices (and those of anyone you invite). Run `tailscale serve --bg 8000` on the server. The dashboard gets an HTTPS address that only devices on your Tailscale network can reach, so it's invisible to the internet, and the app's login still applies on top.

**Option B: public HTTPS URL.** Use [Caddy](https://caddyserver.com), which handles HTTPS certificates automatically:
1. Point a domain (e.g. `jobs.yourdomain.com`) at the server.
2. Edit and install `deploy/Caddyfile`.
3. Open only ports 22, 80 and 443 in the firewall: `sudo ufw allow OpenSSH && sudo ufw allow 80,443/tcp && sudo ufw enable`

For either option, run the app as a sandboxed service that restarts on failure, using `deploy/lazyrecruiter.service` (install steps are inside the file).

**Server checklist:** log in with SSH keys and turn off password SSH logins; enable automatic security updates (`unattended-upgrades`); `chmod 600 .env`; never commit `.env`, `config.yaml` or `jobs.db` (they're already in `.gitignore`); back up `jobs.db` somewhere private.

Only set `cookie_secure: false` if you knowingly serve the dashboard over plain HTTP on a trusted network. Otherwise logins only work over HTTPS or on `localhost`.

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

Tests (no network needed): `python tests/test_offline.py` and `python tests/test_security.py`.
