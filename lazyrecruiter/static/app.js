const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const NEW_HOURS = 24;

function ago(iso) {
  if (!iso) return "";
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  if (s < 60) return "just now";
  if (s < 3600) return Math.floor(s / 60) + "m ago";
  if (s < 86400) return Math.floor(s / 3600) + "h ago";
  return Math.floor(s / 86400) + "d ago";
}

// Remember filter choices per browser.
try {
  const saved = JSON.parse(localStorage.getItem("lr-filters") || "{}");
  if ("matched" in saved) $("matched").checked = saved.matched;
  if ("closed" in saved) $("closed").checked = saved.closed;
} catch {}

async function loadJobs() {
  const params = new URLSearchParams({
    matched: $("matched").checked, closed: $("closed").checked, q: $("q").value,
  });
  try { localStorage.setItem("lr-filters", JSON.stringify({matched: $("matched").checked, closed: $("closed").checked})); } catch {}
  const jobs = await (await api("/api/jobs?" + params)).json();
  if (!jobs.length) {
    $("list").innerHTML = '<div class="empty">No jobs yet. The first check stores existing openings; new ones show up here and on Telegram.</div>';
    return;
  }
  $("list").innerHTML = jobs.map(j => {
    const isNew = (Date.now() - new Date(j.first_seen).getTime()) < NEW_HOURS * 3600e3;
    return `<div class="job${j.closed ? " closed" : ""}">
      <div><a class="title" href="${esc(j.url)}" target="_blank" rel="noopener">${esc(j.title)}</a>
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
  const failing = s.boards.filter(b => b.last_error);
  $("stats").innerHTML =
    `<span><b>${s.open_jobs}</b> open · <b>${s.matched_jobs}</b> matching · last check ${s.last_run ? ago(s.last_run) : "pending"} · every ${s.poll_interval_minutes} min</span>` +
    (s.telegram_enabled ? "" : ' <span class="warn">· Telegram not configured</span>') +
    `<details><summary>${s.boards.length} boards${failing.length ? ` · <span class="warn">${failing.length} failing</span>` : ""}</summary>
      <table>${s.boards.map(b => `<tr><td>${esc(b.key)}</td><td>${b.job_count ?? "–"} jobs</td>
        <td class="${b.last_error ? "warn" : ""}">${b.last_error ? esc(b.last_error) : "ok " + ago(b.last_ok)}</td></tr>`).join("")}</table>
    </details>`;
}

const refreshAll = () => Promise.all([loadJobs(), loadStatus()]).catch(console.error);

// Every API call goes through here: a 401 means the session ended, so go to login.
async function api(url, opts) {
  const r = await fetch(url, { credentials: "same-origin", ...opts });
  if (r.status === 401) { location.href = "/login"; throw new Error("signed out"); }
  return r;
}

$("logout").addEventListener("click", async () => {
  await fetch("/api/logout", { method: "POST", credentials: "same-origin" });
  location.href = "/login";
});
api("/api/me").then(r => r.json()).then(u => { $("who").textContent = u.username; }).catch(() => {});

let t;
$("q").addEventListener("input", () => { clearTimeout(t); t = setTimeout(loadJobs, 250); });
$("matched").addEventListener("change", loadJobs);
$("closed").addEventListener("change", loadJobs);
$("refresh").addEventListener("click", async () => {
  $("refresh").disabled = true; $("refresh").textContent = "Checking…";
  const r = await api("/api/refresh", { method: "POST" });
  if (!r.ok) $("refresh").textContent = (await r.json()).error || "Try later";
  setTimeout(() => { $("refresh").disabled = false; $("refresh").textContent = "Check now"; }, 4000);
});

function connect() {
  const es = new EventSource("/api/stream");
  es.onopen = () => { $("dot").classList.add("on"); $("liveText").textContent = "live"; };
  es.onerror = () => {
    $("dot").classList.remove("on"); $("liveText").textContent = "reconnecting…";
    // If the reconnect failed because the session expired, go to the login page.
    api("/api/me").catch(() => {});
  };
  es.addEventListener("logout", () => { es.close(); location.href = "/login"; });
  es.onmessage = (e) => {
    const ev = JSON.parse(e.data);
    refreshAll();
    if (ev.matched > 0) document.title = `(${ev.matched}) LazyRecruiter`;
  };
}
document.addEventListener("visibilitychange", () => { if (!document.hidden) document.title = "LazyRecruiter"; });
setInterval(loadStatus, 60000); // keep "x min ago" fresh
refreshAll();
connect();
