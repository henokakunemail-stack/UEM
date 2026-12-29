-- Migration 0004: directory sync (LDAP/AD) sources and run history.
--
-- Directory users already live in ad_users from 0001. What is missing is anything
-- that says WHERE they came from and whether they are still there: a hand-written
-- row cannot be told apart from a synced one, so "this user vanished from AD"
-- is indistinguishable from "this user was typed in by hand". That distinction is
-- what makes disable-on-missing safe.
--
-- Users are NEVER deleted by a sync. A user disabled here may still own assets,
-- group memberships and logon script assignments, and the FK from those tables
-- would either cascade-delete real history or block the sync outright.

-- One configured directory server. bind_password_enc holds the AES-GCM ciphertext;
-- the plaintext only ever exists in memory between the request body and this
-- column, and is never returned by any route.
CREATE TABLE IF NOT EXISTS directory_sources (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  name                 TEXT NOT NULL,
  url                  TEXT NOT NULL,          -- ldaps://dc1.corp.local:636
  bind_dn              TEXT,
  bind_password_enc    TEXT,                   -- v1:<iv b64u>:<tag b64u>:<ct b64u>, or NULL
  base_dn              TEXT NOT NULL,
  user_filter          TEXT NOT NULL DEFAULT '(objectClass=person)',
  verify_tls           INTEGER NOT NULL DEFAULT 1,
  ca_path              TEXT,
  enabled              INTEGER NOT NULL DEFAULT 1,
  page_size            INTEGER NOT NULL DEFAULT 500,
  max_entries           INTEGER NOT NULL DEFAULT 50000,
  timeout_ms           INTEGER NOT NULL DEFAULT 10000,
  last_sync_at         TEXT,
  last_status          TEXT,                   -- ok | error | preview
  last_error           TEXT,
  last_duration_ms     INTEGER,
  last_inserted        INTEGER NOT NULL DEFAULT 0,
  last_updated         INTEGER NOT NULL DEFAULT 0,
  last_disabled        INTEGER NOT NULL DEFAULT 0,
  created_by           INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at           TEXT NOT NULL,
  updated_at           TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_dsrc_enabled ON directory_sources(enabled);

-- One row per completed sync. Kept rather than overwriting the source's counters
-- so an operator can answer "when did the console last agree with the domain"
-- after the fact, and so a bad diff can be traced to the run that produced it.
CREATE TABLE IF NOT EXISTS directory_sync_runs (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id     INTEGER NOT NULL REFERENCES directory_sources(id) ON DELETE CASCADE,
  started_at    TEXT NOT NULL,
  finished_at   TEXT,
  mode          TEXT NOT NULL DEFAULT 'apply',   -- apply | preview
  status        TEXT NOT NULL DEFAULT 'running',  -- running | ok | error
  entries_read  INTEGER NOT NULL DEFAULT 0,
  inserted      INTEGER NOT NULL DEFAULT 0,
  updated       INTEGER NOT NULL DEFAULT 0,
  disabled      INTEGER NOT NULL DEFAULT 0,
  unchanged     INTEGER NOT NULL DEFAULT 0,
  truncated     INTEGER NOT NULL DEFAULT 0,
  duration_ms   INTEGER,
  error         TEXT,
  detail        TEXT,          -- JSON diff summary, one bounded sample per bucket
  initiated_by  INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_dsr_source ON directory_sync_runs(source_id, started_at);

-- Provenance: which source last wrote this ad_users row. A NULL source_id is a
-- manually created row, and a sync must leave those alone.
ALTER TABLE ad_users ADD COLUMN source_id INTEGER REFERENCES directory_sources(id) ON DELETE SET NULL;
ALTER TABLE ad_users ADD COLUMN last_seen_sync_at TEXT;