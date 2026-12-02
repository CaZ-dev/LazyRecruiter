export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  ACCESS_TEAM_DOMAIN: string;
  ACCESS_AUD: string;
  ALLOWED_EMAILS?: string;
  BOARDS_PER_RUN?: string;
  TELEGRAM_BOT_TOKEN?: string; // secret
  TELEGRAM_CHAT_ID?: string; // secret
  // Local development only; ignored unless the request is to localhost.
  DEV_MODE?: string;
  DEV_FAKE_EMAIL?: string;
  DEV_API_BASE?: string; // send outside API calls to a local fake server (tests)
}

export const SOURCES = ["greenhouse", "lever", "ashby"] as const;
export type Source = (typeof SOURCES)[number];

export interface Job {
  uid: string;
  source: Source;
  company: string;
  title: string;
  location: string;
  url: string;
  posted_at: string | null;
}

export interface Settings {
  poll_interval_minutes: number;
  companies: Record<Source, string[]>;
  filters: { include_keywords: string[]; exclude_keywords: string[]; locations: string[] };
}
