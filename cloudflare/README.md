# LazyRecruiter on Cloudflare (no server)

Everything runs on Cloudflare, with no server to rent or maintain:

| Part | Cloudflare service |
|---|---|
| Checks job boards every few minutes | **Workers** + **Cron Triggers** |
| Database | **D1** (SQLite) |
| Dashboard | **Workers static assets** |
| Login (only people you allow) | **Cloudflare Access** (email code or Google login) |
| Alerts | Telegram, sent from the Worker |

```
You → https://jobs.yourdomain.com → Cloudflare Access (are you on the list?) → Worker → D1
                                                         every minute: cron → Worker → job boards → D1 → Telegram
```

**Cost:** free plan, plus your domain (~$10 a year). See [Limits](#limits-and-cost).

---

## Before you start

- A **Cloudflare account** with **your domain added** (buy one in Cloudflare → Domain Registration, or point an existing domain's nameservers to Cloudflare).
- **Node.js 20+** on your computer (nodejs.org).
- A **Telegram bot**: in Telegram, message **@BotFather** → `/newbot` → copy the token. Then send your bot any message, open `https://api.telegram.org/bot<TOKEN>/getUpdates` and copy the number in `"chat":{"id": ...}`.

## Deploy (about 15 minutes)

All commands run in this `cloudflare/` folder.

**1. Install and log in**
```bash
npm install
npx wrangler login
```

**2. Create the database**
```bash
npx wrangler d1 create lazyrecruiter
```
Copy the `database_id` it prints into `wrangler.jsonc` (replace `PASTE-DATABASE-ID-HERE`), then create the tables:
```bash
npm run db:migrate
```

**3. Choose the address.** In `wrangler.jsonc`, change `jobs.example.com` to the subdomain you want, e.g. `jobs.yourdomain.com`.

**4. Set up the login (Cloudflare Access).** In the Cloudflare dashboard, open **Zero Trust**. The first time, pick a team name and the **Free** plan; it may ask for a card even for the free plan.
1. **Access → Applications → Add an application → Self-hosted.**
2. Name: `LazyRecruiter`. Application domain: `jobs.yourdomain.com` (same as step 3).
3. Add a policy: **Action: Allow**, **Include → Emails**, then enter your email and those of anyone you want to let in.
4. Login method: **One-time PIN** (a code is emailed to them) is on by default; you can also add Google.
5. Save. Open the application again and copy the **Application Audience (AUD) Tag**.
6. Find your team domain under **Settings → Custom Pages** (it looks like `yourteam.cloudflareaccess.com`).

Put both in `wrangler.jsonc`:
```jsonc
"ACCESS_TEAM_DOMAIN": "yourteam.cloudflareaccess.com",
"ACCESS_AUD": "the-long-aud-tag",
```

**5. Add Telegram (stored encrypted, never in the code)**
```bash
npx wrangler secret put TELEGRAM_BOT_TOKEN
npx wrangler secret put TELEGRAM_CHAT_ID
```
(If wrangler says the Worker doesn't exist yet, run step 6 first, then this, then deploy again.)

**6. Deploy**
```bash
npm run deploy
```

**7. Use it.** Open `https://jobs.yourdomain.com`, enter your email, then the code you're sent.
1. Click **Settings**, list the companies you want to watch and your keywords and locations, then **Save**.
2. Click **Send test alert** to check Telegram works.
3. On your phone, use **Add to Home Screen** so it opens like an app.

The first check of each company quietly saves the jobs that are already open. After that, you get a Telegram alert for each new matching job.

---

## Day to day

| Task | How |
|---|---|
| Change companies or filters | Dashboard → **Settings** (no redeploy) |
| Give someone access | Zero Trust → Access → Applications → LazyRecruiter → policy → add their email |
| Remove someone | Delete their email from the policy. To end their current session right away: Zero Trust → My Team → Users → revoke. |
| Find a company's name | Open a job on its careers site: `jobs.lever.co/acme/...` → `acme` under Lever (same idea for Greenhouse and Ashby). Failing names show under **companies** on the dashboard. |
| Watch logs | `npx wrangler tail`, or the Worker's **Logs** tab in the dashboard |
| Update the code | `git pull && npm install && npm run db:migrate && npm run deploy` |
| Restore the database | D1 **Time Travel** can roll back to an earlier point: `npx wrangler d1 time-travel restore lazyrecruiter --timestamp=...` |

## Security

- **Two locks on every request.**
  - **Lock 1: Cloudflare Access.** It stops anyone whose email isn't on your list before they reach the app.
  - **Lock 2: the Worker's own check.** The Worker checks Access's signed login token itself (signature, audience, issuer, expiry), so a request that somehow bypassed Access is still refused.
  - **Fails closed:** if Access isn't configured, the app refuses everything.
- **No back door.** The `*.workers.dev` and preview addresses are turned off, so the app is only reachable on your Access-protected domain. Static files are behind the login too.
- **Optional extra allow-list:** set `ALLOWED_EMAILS` in `wrangler.jsonc` (comma-separated) and the Worker also rejects anyone not on it, even if the Access policy is loosened by mistake.
- **Browser protections:**
  - Strict Content-Security-Policy: no inline scripts, and the page can't be framed.
  - Cross-site POSTs are blocked.
  - Job data is escaped, and only `http(s)` job links are accepted.
- **Secrets stay out of the code:** Telegram details are Worker secrets, not in the code or config.

## Limits and cost

This is from Cloudflare's free-plan limits as of this writing; check the current numbers on Cloudflare's pricing pages.

| | Free plan | This app uses (≈10 companies) |
|---|---|---|
| Worker requests | 100,000 / day | ~1,440 cron runs + your dashboard visits |
| CPU per run | 10 ms | Small: each run checks only `BOARDS_PER_RUN` companies (default 3) |
| D1 rows read | 5 million / day | Low: unchanged boards cost one read per check |
| D1 rows written | 100,000 / day | Low: only new, closed or reopened jobs are written |
| D1 storage | 5 GB | A few MB |
| Access users | 50 | You + friends |

- **If the logs show "exceeded CPU" errors:** lower `BOARDS_PER_RUN` to `1` or `2`.
- **If you watch many companies (50+):** upgrade to **Workers Paid** (about $5 a month), which raises every limit far beyond what this app needs.

Each company is checked about every `poll_interval_minutes` (Settings), as long as `BOARDS_PER_RUN × interval` ≥ the number of companies. For example, 3 per run × 10 minutes covers 30 companies.

## Local development

```bash
cp .dev.vars.example .dev.vars        # DEV_FAKE_EMAIL skips Access on localhost only
npm run db:migrate:local
npm run dev                           # http://localhost:8787
curl "http://localhost:8787/__scheduled?cron=*+*+*+*+*"   # trigger a check by hand
```

Tests: `npm test` runs the real Worker locally against fake job boards, a fake Telegram and a fake Access server (29 checks: login, security, alerts, closed jobs, settings).
