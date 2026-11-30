import html
import logging

import httpx

from .models import Job

log = logging.getLogger(__name__)

MAX_PER_MESSAGE = 10  # bundle alerts so a big batch doesn't hit Telegram's rate limit


class Telegram:
    def __init__(self, token: str | None, chat_id: str | None):
        self.token, self.chat_id = token, chat_id
        if not self.enabled:
            log.warning("TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID not set: alerts are disabled.")

    @property
    def enabled(self) -> bool:
        return bool(self.token and self.chat_id)

    async def send(self, client: httpx.AsyncClient, text: str) -> None:
        if not self.enabled:
            return
        r = await client.post(
            f"https://api.telegram.org/bot{self.token}/sendMessage",
            json={"chat_id": self.chat_id, "text": text, "parse_mode": "HTML",
                  "disable_web_page_preview": True},
        )
        if r.status_code != 200:
            log.error("Telegram send failed: %s %s", r.status_code, r.text[:200])

    async def alert_jobs(self, client: httpx.AsyncClient, jobs: list[Job]) -> None:
        for i in range(0, len(jobs), MAX_PER_MESSAGE):
            chunk = jobs[i : i + MAX_PER_MESSAGE]
            lines = [f"🆕 <b>{len(jobs)} new matching job{'s' if len(jobs) != 1 else ''}</b>"] if i == 0 else []
            for j in chunk:
                lines.append(
                    f"\n<b>{html.escape(j.title)}</b>\n"
                    f"🏢 {html.escape(j.company)} · 📍 {html.escape(j.location or 'n/a')}\n"
                    f'<a href="{html.escape(j.url, quote=True)}">Apply</a>'
                )
            await self.send(client, "\n".join(lines))
