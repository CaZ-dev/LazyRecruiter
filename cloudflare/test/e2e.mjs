// End-to-end test: runs the real Worker locally (wrangler dev + local D1) against
// fake job boards, a fake Telegram API and a fake Cloudflare Access key server.
// Run: npm test
import { spawn, execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";

const FAKE_PORT = 8799, WORKER_PORT = 8788;
const W = `http://127.0.0.1:${WORKER_PORT}`;
const TEAM = "team.cloudflareaccess.com", AUD = "test-aud";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- fake outside world ----------
const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "k1", alg: "RS256", use: "sig" };
const otherKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
const b64u = (b) => Buffer.from(b).toString("base64url");
function jwt(claims, key = privateKey) {
  const h = b64u(JSON.stringify({ alg: "RS256", kid: "k1", typ: "JWT" }));
  const p = b64u(JSON.stringify(claims));
  return `${h}.${p}.${b64u(sign("sha256", Buffer.from(`${h}.${p}`), key))}`;
}
const now = () => Math.floor(Date.now() / 1000);
const good = jwt({ aud: [AUD], iss: `https://${TEAM}`, email: "Me@Example.com", exp: now() + 3600, iat: now() });

const state = { round: 0, telegram: [] };
const fake = createServer((req, res) => {
  const send = (code, body) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(body)); };
  const u = req.url;
  const extra = state.round >= 1;
  if (u === `/${TEAM}/cdn-cgi/access/certs`) return send(200, { keys: [jwk] });
  if (u.startsWith("/boards-api.greenhouse.io/v1/boards/acme/jobs")) {
    const jobs = [{ id: 1, title: "Backend Engineer", location: { name: "Remote - India" }, absolute_url: "https://x/1", updated_at: "2026-11-01T00:00:00Z" }];
    if (extra) {
      jobs.push({ id: 2, title: "Senior Software Engineer", location: { name: "Bengaluru" }, absolute_url: "https://x/2", first_published: "2026-11-30T00:00:00Z" });
      jobs.push({ id: 3, title: "Account Executive", location: { name: "Remote" }, absolute_url: "https://x/3" });
      jobs.push({ id: 4, title: "Evil <script> Engineer", location: { name: "Remote" }, absolute_url: "javascript:alert(1)" });
    }
    return send(200, { jobs });
  }
  if (u.startsWith("/api.lever.co/v0/postings/beta")) {
    return send(200, extra ? [] : [{ id: "a", text: "Data Scientist", hostedUrl: "https://l/a", categories: { location: "London" }, workplaceType: "remote", createdAt: 1764460800000 }]);
  }
  if (u.startsWith("/api.ashbyhq.com/posting-api/job-board/gamma")) {
    if (extra) return send(500, {});
    return send(200, { jobs: [{ id: "z", title: "Engineering Intern", location: "Remote", jobUrl: "https://a/z" }] });
  }
  if (u.startsWith("/api.telegram.org/botTESTTOKEN/sendMessage")) {
    let body = ""; req.on("data", (c) => (body += c));
    req.on("end", () => { state.telegram.push(JSON.parse(body)); send(200, { ok: true }); });
    return;
  }
  send(404, { error: "fake: unknown " + u });
});
await new Promise((r) => fake.listen(FAKE_PORT, "127.0.0.1", r));

// ---------- worker ----------
const persist = mkdtempSync(join(tmpdir(), "lr-d1-"));
const wr = (args, opts = {}) => execFileSync("npx", ["wrangler", ...args], { stdio: "pipe", encoding: "utf8", ...opts });
wr(["d1", "migrations", "apply", "lazyrecruiter", "--local", "--persist-to", persist]);
const sql = (q) => wr(["d1", "execute", "lazyrecruiter", "--local", "--persist-to", persist, "--command", q]);

const vars = {
  DEV_MODE: "true", DEV_API_BASE: `http://127.0.0.1:${FAKE_PORT}`,
  ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD, BOARDS_PER_RUN: "10",
  TELEGRAM_BOT_TOKEN: "TESTTOKEN", TELEGRAM_CHAT_ID: "123",
};
const dev = spawn("npx", ["wrangler", "dev", "--test-scheduled", "--port", String(WORKER_PORT), "--ip", "127.0.0.1",
  "--persist-to", persist, ...Object.entries(vars).flatMap(([k, v]) => ["--var", `${k}:${v}`])],
  { stdio: ["ignore", "pipe", "pipe"], detached: true });
let log = ""; dev.stdout.on("data", (d) => (log += d)); dev.stderr.on("data", (d) => (log += d));

const call = (path, { token = good, method = "GET", body, headers = {} } = {}) =>
  fetch(W + path, {
    method,
    headers: { ...(token ? { "Cf-Access-Jwt-Assertion": token } : {}), ...(body ? { "Content-Type": "application/json" } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
async function waitFor(fn, what, ms = 20000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { try { if (await fn()) return; } catch {} await sleep(300); }
  throw new Error("timed out waiting for " + what);
}
const status = async () => (await call("/api/status")).json();
const cron = () => fetch(`${W}/__scheduled?cron=*+*+*+*+*`);

let passed = 0;
const check = (cond, msg) => { assert.ok(cond, msg); passed++; };

try {
  await waitFor(async () => (await fetch(W + "/api/me")).status > 0, "worker to start", 60000);

  // --- access control ---
  check((await call("/api/me", { token: null })).status === 401, "no token -> 401");
  check((await call("/", { token: null })).status === 401, "dashboard page needs login too");
  check((await call("/app.js", { token: null })).status === 401, "static files need login too");
  check((await call("/api/me", { token: "garbage" })).status === 401, "garbage token -> 401");
  check((await call("/api/me", { token: jwt({ aud: [AUD], iss: `https://${TEAM}`, email: "x@y.z", exp: now() + 60 }, otherKey) })).status === 401, "forged signature -> 401");
  check((await call("/api/me", { token: jwt({ aud: ["other"], iss: `https://${TEAM}`, email: "x@y.z", exp: now() + 60 }) })).status === 401, "wrong audience -> 401");
  check((await call("/api/me", { token: jwt({ aud: [AUD], iss: `https://${TEAM}`, email: "x@y.z", exp: now() - 120 }) })).status === 401, "expired -> 401");
  check((await call("/api/me", { token: jwt({ aud: [AUD], iss: "https://evil.cloudflareaccess.com", email: "x@y.z", exp: now() + 60 }) })).status === 401, "wrong issuer -> 401");
  const me = await call("/api/me");
  check(me.status === 200 && (await me.json()).email === "me@example.com", "valid token -> email");
  const page = await call("/");
  check(page.status === 200 && page.headers.get("content-security-policy")?.includes("frame-ancestors 'none'"), "page served with CSP");
  check((await call("/api/refresh", { method: "POST", headers: { Origin: "https://evil.example" } })).status === 403, "cross-site POST blocked");

  // --- settings ---
  const bad = await call("/api/settings", { method: "PUT", body: { poll_interval_minutes: 10, companies: { greenhouse: ["../etc"] }, filters: {} } });
  check(bad.status === 400 && (await bad.json()).error.includes("valid"), "bad company name rejected");
  const settings = {
    poll_interval_minutes: 10,
    companies: { greenhouse: ["acme"], lever: ["beta"], ashby: ["gamma"] },
    filters: { include_keywords: ["engineer", "data scientist"], exclude_keywords: ["intern"], locations: ["remote", "india", "bengaluru"] },
  };
  check((await call("/api/settings", { method: "PUT", body: settings, headers: { Origin: W } })).status === 200, "settings saved");
  check((await (await call("/api/settings")).json()).companies.lever[0] === "beta", "settings read back");

  // --- first sync: store, don't alert ---
  await cron();
  await waitFor(async () => (await status()).boards.every((b) => b.last_ok), "first sync");
  let s = await status();
  check(s.open_jobs === 3 && s.matched_jobs === 2, `first sync stored 3 jobs, 2 matching (got ${s.open_jobs}/${s.matched_jobs})`);
  check(state.telegram.length === 0, "no alerts on first sync");

  // --- new jobs appear, one board drops a job, one board errors ---
  state.round = 1;
  const v0 = (await (await call("/api/version")).json()).version;
  check((await call("/api/refresh", { method: "POST" })).status === 200, "check now accepted");
  await waitFor(async () => (await status()).boards.find((b) => b.key === "ashby:gamma").last_error, "second run");
  await waitFor(async () => state.telegram.length === 1, "telegram alert");
  const text = state.telegram[0].text;
  check(text.includes("Senior Software Engineer") && !text.includes("Account Executive"), "alert has the matching new job only");
  check(!text.includes("Evil") && !text.includes("javascript:"), "javascript: links dropped");
  check(state.telegram[0].chat_id === "123", "alert sent to configured chat");
  const all = await (await call("/api/jobs?closed=true&matched=false")).json();
  check(all.find((j) => j.title === "Data Scientist")?.closed === 1, "removed job marked closed");
  check((await (await call("/api/version")).json()).version > v0, "version bumped so dashboards reload");
  const matched = await (await call("/api/jobs?matched=true")).json();
  check(matched.map((j) => j.title).sort().join("|") === "Backend Engineer|Senior Software Engineer", "matches-only list");
  check((await (await call("/api/jobs?q=account")).json()).length === 1, "search works");
  check((await call("/api/refresh", { method: "POST" })).status === 429, "check-now cooldown");

  // --- unchanged boards: no duplicate alerts ---
  sql("UPDATE boards SET last_checked = 0");
  const before = (await (await call("/api/version")).json()).version;
  await cron();
  await waitFor(async () => (await status()).boards.find((b) => b.key === "greenhouse:acme").last_ok > Date.now() - 5000, "third run");
  await sleep(500);
  check(state.telegram.length === 1, "no duplicate alert");
  check((await (await call("/api/version")).json()).version === before, "unchanged board -> no job writes");

  // --- changing filters re-evaluates stored jobs ---
  await call("/api/settings", { method: "PUT", body: { ...settings, filters: { ...settings.filters, include_keywords: ["account"] } } });
  s = await status();
  check(s.matched_jobs === 1, `filters re-applied (got ${s.matched_jobs})`);
  check((await call("/api/test-telegram", { method: "POST" })).status === 200 && state.telegram.length === 2, "test alert");

  console.log(`\nall ${passed} checks passed`);
} catch (e) {
  console.error(`\nFAILED after ${passed} checks:`, e.message, "\n--- worker log (tail) ---\n", log.slice(-3000));
  process.exitCode = 1;
} finally {
  try { process.kill(-dev.pid); } catch {}
  fake.close();
  rmSync(persist, { recursive: true, force: true });
}
