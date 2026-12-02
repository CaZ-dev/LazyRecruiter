/** Public job-board APIs that companies publish on purpose. No scraping, no login. */
import type { Env, Job, Source } from "./types";
import { external } from "./util";

type Raw = Record<string, any>;
type RawJob = { id: string; title: string; location: string; url: string; posted_at: string | null };

async function getJson(env: Env, url: string): Promise<any> {
  const r = await fetch(external(env, url), {
    headers: { "User-Agent": "LazyRecruiter/1.0 (personal job alerts)", Accept: "application/json" },
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

const withRemote = (loc: string, remote: boolean) =>
  remote && !loc.toLowerCase().includes("remote") ? `${loc} (Remote)`.trim() : loc;

const fetchers: Record<Source, (env: Env, company: string) => Promise<RawJob[]>> = {
  async greenhouse(env, company) {
    const data = await getJson(env, `https://boards-api.greenhouse.io/v1/boards/${company}/jobs`);
    return (data.jobs ?? []).map((j: Raw) => ({
      id: String(j.id),
      title: j.title ?? "",
      location: j.location?.name ?? "",
      url: j.absolute_url ?? "",
      posted_at: j.first_published ?? j.updated_at ?? null,
    }));
  },
  async lever(env, company) {
    const data = await getJson(env, `https://api.lever.co/v0/postings/${company}?mode=json`);
    return (Array.isArray(data) ? data : []).map((j: Raw) => {
      const cats = j.categories ?? {};
      const loc = cats.location || (cats.allLocations ?? []).join(", ");
      return {
        id: String(j.id),
        title: j.text ?? "",
        location: withRemote(loc ?? "", j.workplaceType === "remote"),
        url: j.hostedUrl ?? "",
        posted_at: j.createdAt ? new Date(j.createdAt).toISOString() : null,
      };
    });
  },
  async ashby(env, company) {
    const data = await getJson(env, `https://api.ashbyhq.com/posting-api/job-board/${company}`);
    return (data.jobs ?? [])
      .filter((j: Raw) => j.isListed !== false)
      .map((j: Raw) => ({
        id: String(j.id),
        title: j.title ?? "",
        location: withRemote(j.location ?? "", !!j.isRemote),
        url: j.jobUrl ?? "",
        posted_at: j.publishedAt ?? null,
      }));
  },
};

export async function fetchBoard(env: Env, source: Source, company: string): Promise<Job[]> {
  const rows = await fetchers[source](env, company);
  // Only keep http(s) links so a bad feed can't inject javascript: URLs into the dashboard.
  return rows
    .filter((j) => /^https?:\/\//i.test(j.url))
    .map((j) => ({
      uid: `${source}:${company}:${j.id}`,
      source,
      company,
      title: String(j.title).slice(0, 300),
      location: String(j.location).slice(0, 300),
      url: String(j.url).slice(0, 1000),
      posted_at: j.posted_at ? String(j.posted_at).slice(0, 40) : null,
    }));
}
