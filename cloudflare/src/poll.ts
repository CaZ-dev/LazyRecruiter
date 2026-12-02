/**
 * Checks job boards. Runs every minute from the cron trigger and handles only the
 * few boards that are due, so each run stays small (free plan: ~10 ms CPU per run).
 *
 * D1 cost per check of an unchanged board: 1 read + 1 write (fingerprint match).
 * A changed board: a handful of statements, using json_each() so any number of
 * jobs is written in one statement.
 */
import { loadSettings, matches } from "./settings";
import { alertJobs, telegramEnabled } from "./telegram";
import { SOURCES, type Env, type Job, type Settings, type Source } from "./types";
import { bumpVersion, chunk, sha256 } from "./util";
import { fetchBoard } from "./sources";

interface BoardRow { key: string; last_checked: number; last_ok: number | null; fingerprint: string | null }

export interface RunResult { checked: string[]; newJobs: number; alerted: number; errors: string[] }

/** Check one board. Returns new jobs that match the filters (none on a board's first sync). */
async function checkBoard(env: Env, s: Settings, source: Source, company: string, prev: BoardRow | undefined): Promise<Job[]> {
  const key = `${source}:${company}`;
  const now = Date.now();
  let jobs: Job[];
  try {
    jobs = await fetchBoard(env, source, company);
  } catch (e) {
    await env.DB.prepare(
      `INSERT INTO boards (key, last_checked, last_error) VALUES (?1, ?2, ?3)
       ON CONFLICT(key) DO UPDATE SET last_checked = ?2, last_error = ?3`,
    ).bind(key, now, String(e).slice(0, 300)).run();
    throw new Error(`${key}: ${e}`);
  }

  const fingerprint = await sha256(
    jobs.map((j) => `${j.uid}\t${j.title}\t${j.location}`).sort().join("\n"),
  );
  const boardUpdate = env.DB.prepare(
    `INSERT INTO boards (key, last_checked, last_ok, last_error, job_count, fingerprint) VALUES (?1, ?2, ?2, NULL, ?3, ?4)
     ON CONFLICT(key) DO UPDATE SET last_checked = ?2, last_ok = ?2, last_error = NULL, job_count = ?3, fingerprint = ?4`,
  ).bind(key, now, jobs.length, fingerprint);

  if (prev?.fingerprint === fingerprint) {
    await boardUpdate.run();
    return [];
  }

  const firstSync = !prev?.last_ok;
  const uids = JSON.stringify(jobs.map((j) => j.uid));
  const rows = jobs.map((j) => ({ ...j, matched: matches(j, s.filters) ? 1 : 0 }));

  // Insert jobs we haven't seen; RETURNING tells us exactly which ones are new.
  const inserts = chunk(rows, 200).map((part) =>
    env.DB.prepare(
      `INSERT INTO jobs (uid, source, company, title, location, url, posted_at, first_seen, matched, closed)
       SELECT json_extract(value, '$.uid'), ?2, ?3, json_extract(value, '$.title'), json_extract(value, '$.location'),
              json_extract(value, '$.url'), json_extract(value, '$.posted_at'), ?4, json_extract(value, '$.matched'), 0
       FROM json_each(?1) WHERE true
       ON CONFLICT(uid) DO NOTHING
       RETURNING uid`,
    ).bind(JSON.stringify(part), source, company, now),
  );
  const results = await env.DB.batch<{ uid: string }>([
    ...inserts,
    // Jobs that disappeared from the board are closed; ones that came back are reopened.
    env.DB.prepare(
      `UPDATE jobs SET closed = 1 WHERE source = ?1 AND company = ?2 AND closed = 0
       AND uid NOT IN (SELECT value FROM json_each(?3))`,
    ).bind(source, company, uids),
    env.DB.prepare(
      `UPDATE jobs SET closed = 0 WHERE source = ?1 AND company = ?2 AND closed = 1
       AND uid IN (SELECT value FROM json_each(?3))`,
    ).bind(source, company, uids),
    boardUpdate,
  ]);
  await bumpVersion(env);

  const newUids = new Set(results.slice(0, inserts.length).flatMap((r) => r.results.map((x) => x.uid)));
  if (firstSync) {
    console.log(`${key}: first sync, stored ${jobs.length} jobs without alerting`);
    return [];
  }
  if (newUids.size) console.log(`${key}: ${newUids.size} new jobs`);
  return rows.filter((j) => newUids.has(j.uid) && j.matched).map(({ matched, ...j }) => j);
}

/** Check the boards that are due (or all of `force`). */
export async function runChecks(env: Env, opts: { force?: boolean } = {}): Promise<RunResult> {
  const s = await loadSettings(env);
  const perRun = Math.max(1, Math.min(20, Number(env.BOARDS_PER_RUN) || 3));
  const { results: boardRows } = await env.DB.prepare(
    "SELECT key, last_checked, last_ok, fingerprint FROM boards",
  ).all<BoardRow>();
  const byKey = new Map(boardRows.map((b) => [b.key, b]));
  const now = Date.now();
  const intervalMs = s.poll_interval_minutes * 60_000;

  const due = SOURCES.flatMap((source) => s.companies[source].map((company) => ({ source, company, key: `${source}:${company}` })))
    .map((b) => ({ ...b, prev: byKey.get(b.key) }))
    .filter((b) => opts.force || now - (b.prev?.last_checked ?? 0) >= intervalMs - 30_000)
    .sort((a, b) => (a.prev?.last_checked ?? 0) - (b.prev?.last_checked ?? 0))
    .slice(0, perRun);

  const out: RunResult = { checked: due.map((b) => b.key), newJobs: 0, alerted: 0, errors: [] };
  const settled = await Promise.allSettled(due.map((b) => checkBoard(env, s, b.source, b.company, b.prev)));
  const toAlert: Job[] = [];
  for (const r of settled) {
    if (r.status === "fulfilled") toAlert.push(...r.value);
    else out.errors.push(String(r.reason?.message ?? r.reason));
  }
  if (out.errors.length) console.warn("board errors:", out.errors);

  if (toAlert.length && telegramEnabled(env)) {
    try {
      await alertJobs(env, toAlert);
      out.alerted = toAlert.length;
    } catch (e) {
      out.errors.push(String(e));
      console.error("telegram failed:", e);
    }
  }
  out.newJobs = toAlert.length;
  await env.DB.prepare("UPDATE meta SET value = ?1 WHERE key = 'last_run'").bind(now).run();
  return out;
}

/** "Check now": make every board due so the next runs pick them all up. */
export async function markAllDue(env: Env): Promise<void> {
  await env.DB.prepare("UPDATE boards SET last_checked = 0").run();
}
