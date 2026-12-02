import type { Env, Job } from "./types";
import { chunk, external } from "./util";

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export const telegramEnabled = (env: Env) => !!(env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID);

export async function sendTelegram(env: Env, text: string): Promise<void> {
  if (!telegramEnabled(env)) return;
  const r = await fetch(external(env, `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text, parse_mode: "HTML", disable_web_page_preview: true }),
  });
  if (!r.ok) throw new Error(`Telegram HTTP ${r.status}: ${(await r.text()).slice(0, 200)}`);
}

/** One message per 10 jobs, so a burst of openings doesn't hit Telegram's rate limit. */
export async function alertJobs(env: Env, jobs: Job[]): Promise<void> {
  const parts = chunk(jobs, 10);
  for (const [i, part] of parts.entries()) {
    const lines = i === 0 ? [`🆕 <b>${jobs.length} new matching job${jobs.length === 1 ? "" : "s"}</b>`] : [];
    for (const j of part) {
      lines.push(
        `\n<b>${esc(j.title)}</b>\n🏢 ${esc(j.company)} · 📍 ${esc(j.location || "n/a")}\n<a href="${esc(j.url)}">Apply</a>`,
      );
    }
    await sendTelegram(env, lines.join("\n"));
  }
}
