import { verifyAccess } from "./access";
import { markAllDue, runChecks } from "./poll";
import { loadSettings, saveSettings, validateSettings } from "./settings";
import { sendTelegram, telegramEnabled } from "./telegram";
import { SOURCES, type Env } from "./types";

const SECURITY_HEADERS: Record<string, string> = {
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; " +
    "frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'",
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
  "X-Robots-Tag": "noindex, nofollow",
};

function withHeaders(resp: Response, extra: Record<string, string> = {}): Response {
  const r = new Response(resp.body, resp);
  for (const [k, v] of Object.entries({ ...SECURITY_HEADERS, ...extra })) r.headers.set(k, v);
  return r;
}

const json = (data: unknown, status = 200) =>
  withHeaders(Response.json(data, { status }), { "Cache-Control": "no-store" });

/** Blocks cross-site form posts / fetches (CSRF) on top of Access's SameSite cookie. */
function sameOrigin(req: Request): boolean {
  const origin = req.headers.get("Origin");
  return !origin || origin === new URL(req.url).origin;
}

let lastManualCheck = 0;

async function api(req: Request, env: Env, ctx: ExecutionContext, email: string): Promise<Response> {
  const url = new URL(req.url);
  const route = `${req.method} ${url.pathname}`;
  const db = env.DB;

  switch (route) {
    case "GET /api/me":
      return json({ email });

    case "GET /api/version": {
      // Cheap call the dashboard makes every 30 s; it reloads the list only if this changed.
      const { results } = await db.prepare("SELECT key, value FROM meta").all<{ key: string; value: number }>();
      return json(Object.fromEntries(results.map((r) => [r.key, r.value])));
    }

    case "GET /api/jobs": {
      const matched = url.searchParams.get("matched") === "true";
      const closed = url.searchParams.get("closed") === "true";
      const q = (url.searchParams.get("q") ?? "").trim().slice(0, 100);
      const limit = Math.max(1, Math.min(1000, Number(url.searchParams.get("limit")) || 300));
      const where: string[] = [];
      const args: unknown[] = [];
      if (matched) where.push("matched = 1");
      if (!closed) where.push("closed = 0");
      if (q) {
        where.push("(title LIKE ? OR company LIKE ? OR location LIKE ?)");
        args.push(`%${q}%`, `%${q}%`, `%${q}%`);
      }
      const sql = `SELECT uid, source, company, title, location, url, posted_at, first_seen, matched, closed FROM jobs
        ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY first_seen DESC LIMIT ?`;
      const { results } = await db.prepare(sql).bind(...args, limit).all();
      return json(results);
    }

    case "GET /api/status": {
      const s = await loadSettings(env);
      const [counts, boards, meta] = await db.batch([
        db.prepare("SELECT COUNT(*) AS open_jobs, COALESCE(SUM(matched), 0) AS matched_jobs FROM jobs WHERE closed = 0"),
        db.prepare("SELECT key, last_ok, last_error, job_count FROM boards"),
        db.prepare("SELECT value FROM meta WHERE key = 'last_run'"),
      ]);
      const byKey = new Map((boards.results as any[]).map((b) => [b.key, b]));
      const configured = SOURCES.flatMap((src) => s.companies[src].map((c) => `${src}:${c}`));
      return json({
        ...(counts.results[0] as object),
        last_run: (meta.results[0] as any)?.value || null,
        poll_interval_minutes: s.poll_interval_minutes,
        telegram_enabled: telegramEnabled(env),
        boards: configured.map((key) => byKey.get(key) ?? { key, last_ok: null, last_error: null, job_count: null }),
      });
    }

    case "GET /api/settings":
      return json(await loadSettings(env));

    case "PUT /api/settings": {
      let s;
      try {
        s = validateSettings(await req.json());
      } catch (e) {
        return json({ error: (e as Error).message }, 400);
      }
      await saveSettings(env, s);
      return json({ ok: true, settings: s });
    }

    case "POST /api/refresh": {
      const wait = 60_000 - (Date.now() - lastManualCheck);
      if (wait > 0) return json({ error: `Please wait ${Math.ceil(wait / 1000)}s.` }, 429);
      lastManualCheck = Date.now();
      await markAllDue(env);
      ctx.waitUntil(runChecks(env).catch((e) => console.error("manual check failed", e)));
      return json({ ok: true, message: "Checking now. All boards are checked over the next few minutes." });
    }

    case "POST /api/test-telegram":
      if (!telegramEnabled(env)) return json({ error: "Telegram isn't set up (see README)." }, 400);
      try {
        await sendTelegram(env, `✅ LazyRecruiter is connected. (sent by ${email})`);
        return json({ ok: true });
      } catch (e) {
        return json({ error: String(e) }, 502);
      }
  }
  return json({ error: "not found" }, 404);
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    if (!["GET", "HEAD"].includes(req.method) && !sameOrigin(req)) {
      return json({ error: "cross-origin request blocked" }, 403);
    }
    const auth = await verifyAccess(req, env);
    if (!auth.ok) {
      if (url.pathname.startsWith("/api/")) return json({ error: auth.reason }, auth.status);
      return withHeaders(new Response(auth.reason, { status: auth.status, headers: { "Content-Type": "text/plain; charset=utf-8" } }));
    }
    if (url.pathname.startsWith("/api/")) {
      try {
        return await api(req, env, ctx, auth.email);
      } catch (e) {
        console.error("api error", url.pathname, e);
        return json({ error: "Server error. Check the Worker logs." }, 500);
      }
    }
    const asset = await env.ASSETS.fetch(req);
    return withHeaders(asset, url.pathname === "/" || url.pathname.endsWith(".html") ? { "Cache-Control": "no-store" } : {});
  },

  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      runChecks(env).then((r) => {
        if (r.checked.length) console.log("checked", r.checked.join(", "), "new matches:", r.newJobs);
      }),
    );
  },
} satisfies ExportedHandler<Env>;
