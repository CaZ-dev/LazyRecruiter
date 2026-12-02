const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const NEW_HOURS = 24;
const POLL_SECONDS = 30;

function ago(t) {
  if (!t) return "";
  const s = (Date.now() - new Date(t).getTime()) / 1000;
  if (s < 60) return "just now";
  if (s < 3600) return Math.floor(s / 60) + "m ago";
  if (s < 86400) return Math.floor(s / 3600) + "h ago";
  return Math.floor(s / 86400) + "d ago";
}

// Every API call goes through here. 401 = Access session ended: reload to sign in again.
let reloading = false;
async function api(url, opts = {}) {
  const r = await fetch(url, { credentials: "same-origin", ...opts });
  if (r.status === 401 && !reloading) {
    reloading = true;
    location.reload();
    throw new Error("signed out");
  }
  if (r.status === 403 && !opts.method) {
    $("list").innerHTML = '<div class="empty">This account isn\'t allowed to use this dashboard.</div>';
    throw new Error("forbidden");
  }
  return r;
}

try {
  const saved = JSON.parse(localStorage.getItem("lr-filters") || "{}");
  if ("matched" in saved) $("matched").checked = saved.matched;
  if ("closed" in saved) $("closed").checked = saved.closed;
} catch {}

async function loadJobs() {
  const params = new URLSearchParams({ matched: $("matched").checked, closed: $("closed").checked, q: $("q").value });
  try { localStorage.setItem("lr-filters", JSON.stringify({ matched: $("matched").checked, closed: $("closed").checked })); } catch {}
  const jobs = await (await api("/api/jobs?" + params)).json();
  if (!jobs.length) {
    $("list").innerHTML = '<div class="empty">No jobs here yet. The first check of each company stores the openings that already exist; new ones show up here and on Telegram.</div>';
    return;
  }
  $("list").innerHTML = jobs.map((j) => {
    const isNew = Date.now() - j.first_seen < NEW_HOURS * 3600e3;
    return `<div class="job${j.closed ? " closed" : ""}">
      <div><a class="title" href="${esc(j.url)}" target="_blank" rel="noopener noreferrer">${esc(j.title)}</a>
        ${isNew ? '<span class="tag new">NEW</span>' : ""}
        ${j.matched ? '<span class="tag match">match</span>' : ""}
        ${j.closed ? '<span class="tag closed">closed</span>' : ""}</div>
      <div class="meta">${esc(j.company)} · ${esc(j.location || "n/a")} · ${esc(j.source)}</div>
      <div class="side">seen ${ago(j.first_seen)}${j.posted_at ? "<br>posted " + ago(j.posted_at) : ""}</div>
    </div>`;
  }).join("");
}

async function loadStatus() {
  const s = await (await api("/api/status")).json();
  const failing = s.boards.filter((b) => b.last_error);
  const pending = s.boards.filter((b) => !b.last_ok && !b.last_error).length;
  $("stats").innerHTML =
    `<span><b>${s.open_jobs}</b> open · <b>${s.matched_jobs}</b> matching · last check ${s.last_run ? ago(s.last_run) : "pending"} · every ${s.poll_interval_minutes} min</span>` +
    (s.telegram_enabled ? "" : ' <span class="warn">· Telegram not set up</span>') +
    `<details><summary>${s.boards.length} companies${pending ? ` · ${pending} not checked yet` : ""}${failing.length ? ` · <span class="warn">${failing.length} failing</span>` : ""}</summary>
      <table>${s.boards.map((b) => `<tr><td>${esc(b.key)}</td><td>${b.job_count ?? "–"} jobs</td>
        <td class="${b.last_error ? "warn" : ""}">${b.last_error ? esc(b.last_error) : b.last_ok ? "ok " + ago(b.last_ok) : "waiting"}</td></tr>`).join("")}</table>
    </details>`;
}

const refreshAll = () => Promise.all([loadJobs(), loadStatus()]);

// Live view: ask every 30 s whether anything changed (1 tiny database read);
// reload the list only when it did. Pauses while the tab is hidden.
let version = null;
async function poll() {
  if (document.hidden) return;
  try {
    const v = await (await api("/api/version")).json();
    $("dot").classList.add("on");
    $("liveText").textContent = "live";
    if (v.version !== version) {
      const first = version === null;
      version = v.version;
      await refreshAll();
      if (!first) document.title = "• LazyRecruiter";
    } else {
      loadStatus().catch(() => {});
    }
  } catch {
    $("dot").classList.remove("on");
    $("liveText").textContent = "offline";
  }
}
setInterval(poll, POLL_SECONDS * 1000);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) { document.title = "LazyRecruiter"; poll(); }
});

let t;
$("q").addEventListener("input", () => { clearTimeout(t); t = setTimeout(loadJobs, 250); });
$("matched").addEventListener("change", loadJobs);
$("closed").addEventListener("change", loadJobs);
$("refresh").addEventListener("click", async () => {
  const b = $("refresh");
  b.disabled = true;
  const r = await api("/api/refresh", { method: "POST" });
  const data = await r.json();
  b.textContent = r.ok ? "Checking…" : data.error || "Try later";
  setTimeout(() => { b.disabled = false; b.textContent = "Check now"; poll(); }, 8000);
});

api("/api/me").then((r) => r.json()).then((u) => { $("who").textContent = u.email; }).catch(() => {});

// ---------- settings ----------
const list = (s) => s.split(/[,\n]/).map((x) => x.trim()).filter(Boolean);
const msg = (text, kind = "") => { $("settingsMsg").textContent = text; $("settingsMsg").className = "msg " + kind; };

$("openSettings").addEventListener("click", async () => {
  msg("");
  const s = await (await api("/api/settings")).json();
  for (const src of ["greenhouse", "lever", "ashby"]) $("s_" + src).value = (s.companies[src] || []).join(", ");
  $("s_include").value = s.filters.include_keywords.join(", ");
  $("s_exclude").value = s.filters.exclude_keywords.join(", ");
  $("s_locations").value = s.filters.locations.join(", ");
  $("s_interval").value = s.poll_interval_minutes;
  $("settings").showModal();
});
$("cancelSettings").addEventListener("click", () => $("settings").close());
$("settingsForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const body = {
    poll_interval_minutes: Number($("s_interval").value),
    companies: { greenhouse: list($("s_greenhouse").value), lever: list($("s_lever").value), ashby: list($("s_ashby").value) },
    filters: { include_keywords: list($("s_include").value), exclude_keywords: list($("s_exclude").value), locations: list($("s_locations").value) },
  };
  $("saveSettings").disabled = true;
  try {
    const r = await api("/api/settings", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const data = await r.json();
    if (!r.ok) return msg(data.error || "Couldn't save.", "err");
    $("settings").close();
    poll();
  } finally {
    $("saveSettings").disabled = false;
  }
});
$("testTelegram").addEventListener("click", async () => {
  msg("Sending…");
  const r = await api("/api/test-telegram", { method: "POST" });
  const data = await r.json();
  msg(r.ok ? "Sent! Check Telegram." : data.error || "Failed.", r.ok ? "ok" : "err");
});

poll();
