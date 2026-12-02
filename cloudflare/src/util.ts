import type { Env } from "./types";

/** In tests, outside APIs are redirected to a local fake server. */
export function external(env: Env, url: string): string {
  if (env.DEV_MODE === "true" && env.DEV_API_BASE) {
    const u = new URL(url);
    return `${env.DEV_API_BASE}/${u.host}${u.pathname}${u.search}`;
  }
  return url;
}

export async function sha256(text: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function bumpVersion(env: Env): Promise<void> {
  await env.DB.prepare("UPDATE meta SET value = value + 1 WHERE key = 'version'").run();
}

export function chunk<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}
