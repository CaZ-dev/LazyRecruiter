import { SOURCES, type Env, type Job, type Settings } from "./types";
import { bumpVersion } from "./util";

export const DEFAULT_SETTINGS: Settings = {
  poll_interval_minutes: 10,
  companies: {
    greenhouse: ["stripe", "airbnb", "figma", "databricks", "cloudflare"],
    lever: ["spotify", "palantir"],
    ashby: ["openai", "notion", "ramp"],
  },
  filters: {
    include_keywords: ["engineer", "developer", "data scientist"],
    exclude_keywords: ["intern", "principal", "director"],
    locations: ["remote", "india", "bangalore", "bengaluru"],
  },
};

const SLUG = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const MAX_BOARDS = 100;

export async function loadSettings(env: Env): Promise<Settings> {
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key = 'config'").first<{ value: string }>();
  return row ? (JSON.parse(row.value) as Settings) : DEFAULT_SETTINGS;
}

function words(v: unknown, field: string): string[] {
  if (!Array.isArray(v)) throw new Error(`${field} must be a list`);
  const out = [...new Set(v.map((x) => String(x).trim().toLowerCase()).filter(Boolean))];
  if (out.length > 50) throw new Error(`${field}: at most 50 entries`);
  if (out.some((w) => w.length > 60)) throw new Error(`${field}: entries must be under 60 characters`);
  return out;
}

/** Validates settings sent from the dashboard. Throws with a readable message. */
export function validateSettings(input: unknown): Settings {
  const s = input as Partial<Settings> | null;
  if (!s || typeof s !== "object") throw new Error("Invalid settings");
  const interval = Number(s.poll_interval_minutes);
  if (!Number.isInteger(interval) || interval < 5 || interval > 1440)
    throw new Error("Check interval must be 5 to 1440 minutes");
  const companies = {} as Settings["companies"];
  let total = 0;
  for (const src of SOURCES) {
    const list = words(s.companies?.[src] ?? [], `${src} companies`);
    const bad = list.find((c) => !SLUG.test(c));
    if (bad) throw new Error(`"${bad}" isn't a valid ${src} company name (use the name from its job-board link)`);
    companies[src] = list;
    total += list.length;
  }
  if (total > MAX_BOARDS) throw new Error(`At most ${MAX_BOARDS} companies`);
  return {
    poll_interval_minutes: interval,
    companies,
    filters: {
      include_keywords: words(s.filters?.include_keywords ?? [], "Title keywords"),
      exclude_keywords: words(s.filters?.exclude_keywords ?? [], "Excluded keywords"),
      locations: words(s.filters?.locations ?? [], "Locations"),
    },
  };
}

export function matches(job: Pick<Job, "title" | "location">, f: Settings["filters"]): boolean {
  const title = job.title.toLowerCase();
  const loc = job.location.toLowerCase();
  if (f.include_keywords.length && !f.include_keywords.some((k) => title.includes(k))) return false;
  if (f.exclude_keywords.some((k) => title.includes(k))) return false;
  if (f.locations.length && !f.locations.some((k) => loc.includes(k))) return false;
  return true;
}

/** Saves settings, re-applies filters to stored jobs and closes jobs of removed boards. */
export async function saveSettings(env: Env, s: Settings): Promise<void> {
  const boardKeys = SOURCES.flatMap((src) => s.companies[src].map((c) => `${src}:${c}`));
  const { results } = await env.DB.prepare("SELECT uid, title, location FROM jobs").all<{
    uid: string; title: string; location: string;
  }>();
  const matched = results.filter((j) => matches(j, s.filters)).map((j) => j.uid);
  await env.DB.batch([
    env.DB.prepare("INSERT INTO settings (key, value) VALUES ('config', ?1) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .bind(JSON.stringify(s)),
    env.DB.prepare("UPDATE jobs SET matched = (uid IN (SELECT value FROM json_each(?1)))").bind(JSON.stringify(matched)),
    env.DB.prepare("UPDATE jobs SET closed = 1 WHERE closed = 0 AND source || ':' || company NOT IN (SELECT value FROM json_each(?1))")
      .bind(JSON.stringify(boardKeys)),
    env.DB.prepare("DELETE FROM boards WHERE key NOT IN (SELECT value FROM json_each(?1))").bind(JSON.stringify(boardKeys)),
  ]);
  await bumpVersion(env);
}
