-- Jobs seen on any board. uid = source:company:id
CREATE TABLE jobs (
  uid        TEXT PRIMARY KEY,
  source     TEXT NOT NULL,
  company    TEXT NOT NULL,
  title      TEXT NOT NULL,
  location   TEXT NOT NULL,
  url        TEXT NOT NULL,
  posted_at  TEXT,
  first_seen INTEGER NOT NULL,          -- ms since epoch
  matched    INTEGER NOT NULL DEFAULT 0,
  closed     INTEGER NOT NULL DEFAULT 0
);
-- Indexes match the dashboard's queries so D1 reads only the rows it returns.
CREATE INDEX jobs_open    ON jobs (closed, first_seen DESC);
CREATE INDEX jobs_matched ON jobs (matched, closed, first_seen DESC);
CREATE INDEX jobs_board   ON jobs (source, company);

-- One row per watched board. fingerprint = hash of its job list, so an
-- unchanged board costs one read and one write per check.
CREATE TABLE boards (
  key          TEXT PRIMARY KEY,        -- source:company
  last_checked INTEGER NOT NULL DEFAULT 0,
  last_ok      INTEGER,
  last_error   TEXT,
  job_count    INTEGER,
  fingerprint  TEXT
);

-- Settings edited from the dashboard (companies + filters), stored as JSON.
CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);

-- Counters: 'version' changes whenever jobs change, so the dashboard reloads only then.
CREATE TABLE meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL);
INSERT INTO meta (key, value) VALUES ('version', 0), ('last_run', 0);
