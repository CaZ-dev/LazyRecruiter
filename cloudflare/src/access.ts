/**
 * Verifies the Cloudflare Access login token (a signed JWT) on every request.
 *
 * Access already blocks anyone not on your allow-list before they reach the Worker.
 * Checking the token here as well means that if a request ever arrives some other
 * way (a misconfigured route, Access switched off by mistake), it's still refused.
 */
import type { Env } from "./types";
import { external } from "./util";

interface Jwk extends JsonWebKey { kid: string }
let keyCache: { team: string; fetched: number; keys: Map<string, CryptoKey> } | null = null;
const KEY_TTL = 60 * 60 * 1000;

function b64urlDecode(s: string): Uint8Array {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4);
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}
const decodeJson = (s: string) => JSON.parse(new TextDecoder().decode(b64urlDecode(s)));

async function signingKey(env: Env, kid: string): Promise<CryptoKey | undefined> {
  const team = env.ACCESS_TEAM_DOMAIN;
  const fresh = keyCache && keyCache.team === team && Date.now() - keyCache.fetched < KEY_TTL;
  if (!fresh || !keyCache!.keys.has(kid)) {
    const r = await fetch(external(env, `https://${team}/cdn-cgi/access/certs`));
    if (!r.ok) throw new Error(`Access certs HTTP ${r.status}`);
    const { keys } = (await r.json()) as { keys: Jwk[] };
    const map = new Map<string, CryptoKey>();
    for (const k of keys) {
      map.set(k.kid, await crypto.subtle.importKey("jwk", k, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]));
    }
    keyCache = { team, fetched: Date.now(), keys: map };
  }
  return keyCache!.keys.get(kid);
}

function cookie(req: Request, name: string): string | null {
  const m = (req.headers.get("Cookie") ?? "").match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`));
  return m ? m[1] : null;
}

export type AccessResult = { ok: true; email: string } | { ok: false; status: number; reason: string };

export async function verifyAccess(req: Request, env: Env): Promise<AccessResult> {
  const host = new URL(req.url).hostname;
  const local = host === "localhost" || host === "127.0.0.1";
  if (env.DEV_MODE === "true" && local && env.DEV_FAKE_EMAIL) return { ok: true, email: env.DEV_FAKE_EMAIL };

  // Fail closed if Access isn't configured yet.
  if (!env.ACCESS_AUD || env.ACCESS_AUD.startsWith("PASTE") || !env.ACCESS_TEAM_DOMAIN || env.ACCESS_TEAM_DOMAIN.startsWith("yourteam")) {
    return { ok: false, status: 503, reason: "Cloudflare Access isn't configured for this app yet (see README)." };
  }
  const token = req.headers.get("Cf-Access-Jwt-Assertion") ?? cookie(req, "CF_Authorization");
  if (!token) return { ok: false, status: 401, reason: "Not signed in through Cloudflare Access." };

  try {
    const [h, p, sig] = token.split(".");
    if (!h || !p || !sig) throw new Error("malformed token");
    const header = decodeJson(h);
    if (header.alg !== "RS256" || typeof header.kid !== "string") throw new Error("unexpected algorithm");
    const key = await signingKey(env, header.kid);
    if (!key) throw new Error("unknown signing key");
    const valid = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64urlDecode(sig), new TextEncoder().encode(`${h}.${p}`));
    if (!valid) throw new Error("bad signature");

    const claims = decodeJson(p);
    const now = Math.floor(Date.now() / 1000);
    const aud: string[] = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!aud.includes(env.ACCESS_AUD)) throw new Error("wrong audience");
    if (claims.iss !== `https://${env.ACCESS_TEAM_DOMAIN}`) throw new Error("wrong issuer");
    if (typeof claims.exp !== "number" || claims.exp < now - 30) throw new Error("expired");
    if (typeof claims.nbf === "number" && claims.nbf > now + 30) throw new Error("not yet valid");

    const email = String(claims.email ?? "").toLowerCase();
    if (!email) throw new Error("no email in token");
    const allowed = (env.ALLOWED_EMAILS ?? "").split(",").map((e) => e.trim().toLowerCase()).filter(Boolean);
    if (allowed.length && !allowed.includes(email)) return { ok: false, status: 403, reason: "This account isn't allowed." };
    return { ok: true, email };
  } catch (e) {
    console.warn("access token rejected:", String(e));
    return { ok: false, status: 401, reason: "Sign-in expired or invalid. Reload the page to sign in again." };
  }
}
