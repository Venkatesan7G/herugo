-- Herugo's database. Applied by `db-init` (python -m app.migrate) on every
-- `docker compose up`; every statement is safe to run again.
--
-- What's here is what Redis held before, now kept across restarts: records of
-- encrypted files (never a key that opens them), jobs, and counters.
-- UNLOGGED tables skip the write-ahead log and are emptied after a crash: fine for
-- counters, and what we want for wrapped job keys.

CREATE TABLE IF NOT EXISTS files (
    id          text PRIMARY KEY,                   -- 128 random bits, base64url
    kind        text NOT NULL CHECK (kind IN ('share', 'job', 'result')),
    state       text NOT NULL CHECK (state IN ('uploading', 'ready', 'blocked')),
    parts       int  NOT NULL CHECK (parts > 0),
    header      text NOT NULL,                      -- nonce prefix
    meta        text NOT NULL,                      -- name, size, type: encrypted in the browser
    salt        text NOT NULL DEFAULT '',           -- passphrase salt, if any
    lifetime    int  NOT NULL,                      -- seconds, counted from upload complete
    expires     timestamptz NOT NULL,               -- link stops working and the purge deletes it
    max_dl      int  NOT NULL DEFAULT 0,
    opened      int  NOT NULL DEFAULT 0,            -- downloads started
    up_hash     text NOT NULL DEFAULT '',           -- sha256 of the upload token
    manage_hash text NOT NULL DEFAULT '',           -- sha256 of the manage token
    created     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS files_expires ON files (expires);

-- Which encrypted parts have arrived (the bytes are in object storage).
CREATE TABLE IF NOT EXISTS file_parts (
    file_id text NOT NULL REFERENCES files (id) ON DELETE CASCADE,
    n       int  NOT NULL,
    PRIMARY KEY (file_id, n)
);

-- One row per visitor per file: three different visitors take a link down,
-- one visitor reporting three times doesn't.
CREATE TABLE IF NOT EXISTS reports (
    file_id text NOT NULL,
    visitor text NOT NULL,                          -- daily-salted hash, never an IP
    reason  text NOT NULL,
    at      timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (file_id, visitor)
);

-- The job queue. The worker takes jobs with FOR UPDATE SKIP LOCKED and is woken by
-- NOTIFY jobs. kid = which worker's public key the browser wrapped the file key to.
CREATE TABLE IF NOT EXISTS jobs (
    id      text PRIMARY KEY,
    file_id text NOT NULL,
    op      text NOT NULL,
    lang    text NOT NULL DEFAULT 'eng',
    kid     text NOT NULL,
    status  text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'working', 'done', 'failed')),
    result  text NOT NULL DEFAULT '',
    error   text NOT NULL DEFAULT '',
    rid     text NOT NULL DEFAULT '',               -- request id of the API call that queued it
    created timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS jobs_queue ON jobs (kid, created) WHERE status = 'queued';

-- Wrapped job keys: deleted the moment the worker reads them, or after 10 minutes.
-- Wrapped to a key that exists only in that worker's memory, so a copy is useless
-- once read or once the worker restarts.
CREATE UNLOGGED TABLE IF NOT EXISTS job_keys (
    job_id  text PRIMARY KEY,
    wrapped text NOT NULL,
    expires timestamptz NOT NULL
);

-- Workers announce their public key here every 30 s.
CREATE UNLOGGED TABLE IF NOT EXISTS workers (
    kid  text PRIMARY KEY,
    pub  text NOT NULL,
    seen timestamptz NOT NULL DEFAULT now()
);

-- Rate-limit counters: key = bucket + salted visitor hash, window = hour or day number.
CREATE UNLOGGED TABLE IF NOT EXISTS counters (
    key     text   NOT NULL,
    window_ bigint NOT NULL,
    count   int    NOT NULL DEFAULT 0,
    expires timestamptz NOT NULL,
    PRIMARY KEY (key, window_)
);

-- Daily salt for visitor hashes; yesterday's is deleted, so days can't be linked.
CREATE UNLOGGED TABLE IF NOT EXISTS salts (
    day  date PRIMARY KEY,
    salt text NOT NULL
);

-- Proof-of-work challenges already used (each solves one request).
CREATE UNLOGGED TABLE IF NOT EXISTS pow_used (
    sig     text PRIMARY KEY,
    expires timestamptz NOT NULL
);

-- Server secrets made on first start (e.g. the key that signs proof-of-work challenges).
CREATE TABLE IF NOT EXISTS settings (
    name  text PRIMARY KEY,
    value text NOT NULL
);
