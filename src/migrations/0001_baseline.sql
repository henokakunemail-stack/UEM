-- Migration 0001: baseline schema.
--
-- Single source of truth. Do NOT add a second schema file; add 0002_*.sql instead.
--
-- Written in portable dialect: the postgres path rewrites AUTOINCREMENT -> SERIAL
-- and the keyword list below is identical in both engines. Avoid sqlite-only
-- functions in DDL (no datetime(), no json_extract, no INSERT OR REPLACE).
--
-- Conventions:
--   * timestamps are TEXT holding ISO8601 UTC — no tz ambiguity across drivers
--   * booleans are INTEGER 0/1 — sqlite has no boolean type
--   * soft delete uses `deleted_at`; hard delete uses ON DELETE CASCADE
--   * join tables use a composite primary key and no surrogate id (fleetdm/fleet:
--     the fastest shape for the bulk inserts these tables actually see)

-- ---------------------------------------------------------------- identity --

CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  username      TEXT NOT NULL UNIQUE,
  pw_hash       TEXT NOT NULL,
  pw_salt       TEXT NOT NULL,
  role          TEXT NOT NULL DEFAULT 'operator',
  display_name  TEXT,
  active        INTEGER NOT NULL DEFAULT 1,
  failed_logins INTEGER NOT NULL DEFAULT 0,
  locked_until  TEXT,
  created_at    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token       TEXT PRIMARY KEY,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at  TEXT NOT NULL,
  created_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);

CREATE TABLE IF NOT EXISTS audit_log (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER,
  username   TEXT,
  action     TEXT NOT NULL,
  target     TEXT,
  detail     TEXT,
  ip         TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_log(created_at);

-- ----------------------------------------------------------------- agents ---
-- Enrollment is token-based and per-agent, not a shared secret: revoking one
-- machine must not require rotating a credential every machine holds.

CREATE TABLE IF NOT EXISTS enrollment_tokens (
  token      TEXT PRIMARY KEY,
  label      TEXT,
  max_uses   INTEGER NOT NULL DEFAULT 1,
  uses       INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT,
  revoked    INTEGER NOT NULL DEFAULT 0,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL
);

-- `agents` is declared below `computers` on purpose: postgres resolves a
-- REFERENCES clause when the referencing table is created, so an out-of-order
-- foreign key is a hard error there even though sqlite happily defers it.

-- -------------------------------------------------------------- inventory --

CREATE TABLE IF NOT EXISTS computers (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  hostname      TEXT NOT NULL,
  fqdn          TEXT,
  ip            TEXT,
  os            TEXT,
  os_version    TEXT,
  os_build      TEXT,
  manufacturer  TEXT,
  model         TEXT,
  serial        TEXT,
  cpu           TEXT,
  ram_mb        INTEGER,
  disk_gb       INTEGER,
  agent_version TEXT,
  facts         TEXT,          -- JSON blob of low-frequency hardware/os facts
  last_seen     TEXT,
  last_user     TEXT,
  status        TEXT NOT NULL DEFAULT 'unknown',
  poll_interval_s INTEGER NOT NULL DEFAULT 300,
  tags          TEXT,          -- JSON array of free-form labels
  notes         TEXT,
  decommissioned_at TEXT,      -- set instead of deleting: history must survive
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_computers_hostname ON computers(hostname);
CREATE INDEX IF NOT EXISTS idx_computers_lastseen ON computers(last_seen);
CREATE INDEX IF NOT EXISTS idx_computers_serial   ON computers(serial);

-- One credential per machine. See the note above: this table is here because
-- `computers` exists, not because it is alphabetically tidy.
CREATE TABLE IF NOT EXISTS agents (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  computer_id   INTEGER REFERENCES computers(id) ON DELETE CASCADE,
  auth_token    TEXT NOT NULL UNIQUE,
  status        TEXT NOT NULL DEFAULT 'active',
  first_seen    TEXT,
  last_seen     TEXT,
  agent_version TEXT,
  created_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agents_computer ON agents(computer_id);

CREATE TABLE IF NOT EXISTS hardware (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  computer_id  INTEGER NOT NULL REFERENCES computers(id) ON DELETE CASCADE,
  kind         TEXT NOT NULL,   -- memory | disk | display | network | bios | motherboard
  manufacturer TEXT,
  model        TEXT,
  serial       TEXT,
  spec         TEXT             -- JSON: capacity_gb, speed_mhz, interface, size
);
CREATE INDEX IF NOT EXISTS idx_hardware_computer ON hardware(computer_id);

-- Three-level software model (fleetdm/fleet): title = the product, software = one
-- released version of it, computer_software = the per-machine join. The title level
-- is what answers "which machines run Chrome at all" and what deployment targets
-- bind to, so a new version does not orphan existing targeting rules.
CREATE TABLE IF NOT EXISTS software_titles (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT NOT NULL,
  publisher  TEXT,
  UNIQUE (name, publisher)
);
CREATE INDEX IF NOT EXISTS idx_softtitles_name ON software_titles(name);

CREATE TABLE IF NOT EXISTS software (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  title_id INTEGER NOT NULL REFERENCES software_titles(id) ON DELETE CASCADE,
  version  TEXT,
  arch     TEXT,
  UNIQUE (title_id, version, arch)
);
CREATE INDEX IF NOT EXISTS idx_software_title ON software(title_id);

CREATE TABLE IF NOT EXISTS computer_software (
  computer_id   INTEGER NOT NULL REFERENCES computers(id) ON DELETE CASCADE,
  software_id   INTEGER NOT NULL REFERENCES software(id) ON DELETE CASCADE,
  install_path  TEXT,
  license_key   TEXT,
  install_date  TEXT,
  PRIMARY KEY (computer_id, software_id)
);
CREATE INDEX IF NOT EXISTS idx_cs_software ON computer_software(software_id);

-- Fleetdm keeps an incrementally maintained per-title install count instead of
-- counting the join table on every catalog page load. CHECK (hosts_count > 0)
-- makes the row disappear when the last machine uninstalls, which is cheaper than
-- leaving a zero row behind to filter.
CREATE TABLE IF NOT EXISTS software_title_counts (
  title_id    INTEGER PRIMARY KEY REFERENCES software_titles(id) ON DELETE CASCADE,
  hosts_count INTEGER NOT NULL,
  CHECK (hosts_count > 0)
);

-- ---------------------------------------------------------- dynamic groups --
-- Membership is derived, never hand-edited. Each group carries its own
-- re-evaluation cadence and the agent reports what it matches; the server
-- reconciles rather than trusting the report.

CREATE TABLE IF NOT EXISTS dynamic_groups (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  name             TEXT NOT NULL UNIQUE,
  description      TEXT,
  criteria         TEXT NOT NULL,   -- JSON {all:[...], any:[...], none:[...]}
  interval_minutes INTEGER NOT NULL DEFAULT 60,
  enabled          INTEGER NOT NULL DEFAULT 1,
  last_evaluated_at TEXT,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS dynamic_group_members (
  group_id    INTEGER NOT NULL REFERENCES dynamic_groups(id) ON DELETE CASCADE,
  computer_id INTEGER NOT NULL REFERENCES computers(id) ON DELETE CASCADE,
  PRIMARY KEY (group_id, computer_id)
);
CREATE INDEX IF NOT EXISTS idx_dgm_computer ON dynamic_group_members(computer_id);

-- ------------------------------------------------------------ job dispatch --
-- The server never opens an inbound connection to an agent; agents pull. A job is
-- claimed on read (pending -> running) so two polls cannot take the same work.
CREATE TABLE IF NOT EXISTS job_queue (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  computer_id  INTEGER NOT NULL REFERENCES computers(id) ON DELETE CASCADE,
  kind         TEXT NOT NULL,   -- script | install | uninstall | patch | reboot | service
  payload      TEXT,
  state        TEXT NOT NULL DEFAULT 'pending', -- pending|running|done|failed|cancelled
  attempts     INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  last_error   TEXT,
  created_at   TEXT NOT NULL,
  run_after    TEXT NOT NULL,
  started_at   TEXT,
  finished_at  TEXT,
  result       TEXT             -- JSON {stdout, stderr, exitCode}
);
CREATE INDEX IF NOT EXISTS idx_jq_poll ON job_queue(computer_id, state, run_after);
CREATE INDEX IF NOT EXISTS idx_jq_state ON job_queue(state, run_after);

-- -------------------------------------------------------------- deployment --

CREATE TABLE IF NOT EXISTS packages (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  title_id     INTEGER REFERENCES software_titles(id) ON DELETE SET NULL,
  name         TEXT NOT NULL,
  filename     TEXT NOT NULL,
  size_bytes   INTEGER NOT NULL,
  sha256       TEXT NOT NULL,
  args         TEXT,
  silent_args  TEXT,
  created_by   INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at   TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_packages_sha ON packages(sha256);

CREATE TABLE IF NOT EXISTS deployments (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  package_id INTEGER NOT NULL REFERENCES packages(id) ON DELETE CASCADE,
  name       TEXT,
  scope_type TEXT NOT NULL DEFAULT 'computer', -- computer | dynamic_group | all
  scope_id   INTEGER,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS deployment_targets (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  deployment_id INTEGER NOT NULL REFERENCES deployments(id) ON DELETE CASCADE,
  computer_id   INTEGER NOT NULL REFERENCES computers(id) ON DELETE CASCADE,
  status        TEXT NOT NULL DEFAULT 'pending', -- pending|installing|success|failed|skipped
  exit_code     INTEGER,
  log           TEXT,
  error         TEXT,
  started_at    TEXT,
  finished_at   TEXT,
  UNIQUE (deployment_id, computer_id)
);
CREATE INDEX IF NOT EXISTS idx_dt_computer ON deployment_targets(computer_id);

-- ------------------------------------------------------------------ patch --

CREATE TABLE IF NOT EXISTS patches (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  kb          TEXT NOT NULL UNIQUE,
  title       TEXT,
  severity    TEXT NOT NULL DEFAULT 'medium', -- critical|high|medium|low
  reboot      INTEGER NOT NULL DEFAULT 1,
  approved    INTEGER NOT NULL DEFAULT 0,
  released_at TEXT,
  created_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS patch_targets (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  patch_id    INTEGER NOT NULL REFERENCES patches(id) ON DELETE CASCADE,
  computer_id INTEGER NOT NULL REFERENCES computers(id) ON DELETE CASCADE,
  status      TEXT NOT NULL DEFAULT 'pending', -- pending|installing|installed|failed|reboot_pending
  kb_before   TEXT,   -- what the machine reported having, so install state is evidence-based
  result      TEXT,
  applied_at  TEXT,
  UNIQUE (patch_id, computer_id)
);
CREATE INDEX IF NOT EXISTS idx_pt_computer ON patch_targets(computer_id);

-- ---------------------------------------------------------------- scripting --

CREATE TABLE IF NOT EXISTS scripts (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT NOT NULL,
  kind       TEXT NOT NULL DEFAULT 'powershell', -- powershell|cmd|batch
  content    TEXT NOT NULL,
  timeout_s  INTEGER NOT NULL DEFAULT 300,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS script_runs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  script_id   INTEGER NOT NULL REFERENCES scripts(id) ON DELETE CASCADE,
  computer_id INTEGER NOT NULL REFERENCES computers(id) ON DELETE CASCADE,
  job_id      INTEGER,
  status      TEXT NOT NULL DEFAULT 'pending', -- pending|running|success|failed|timeout
  stdout      TEXT,
  stderr      TEXT,
  exit_code   INTEGER,
  started_at  TEXT,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_sr_computer ON script_runs(computer_id);
CREATE INDEX IF NOT EXISTS idx_sr_script   ON script_runs(script_id);

-- ----------------------------------------------------------------- policy ---
-- Rudder/Foreman model: a policy is a versioned check template, a rule pins it to
-- a target and a mode, and one evaluation row records the last observed outcome
-- per (rule, machine). Expected and actual are compared as a full outer join by
-- the engine so "never reported" (no_answer) stays distinct from "reported and
-- absent" (missing) and "reported and present but wrong" (unexpected).

CREATE TABLE IF NOT EXISTS policies (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT NOT NULL UNIQUE,
  category    TEXT NOT NULL DEFAULT 'general',
  version     INTEGER NOT NULL DEFAULT 1,
  check_type  TEXT NOT NULL,  -- software_installed | software_version | service | disk_space | registry | custom
  definition  TEXT NOT NULL,  -- JSON, shape depends on check_type
  description TEXT,
  created_by  INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS policy_rules (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  policy_id   INTEGER NOT NULL REFERENCES policies(id) ON DELETE CASCADE,
  target_type TEXT NOT NULL DEFAULT 'dynamic_group', -- computer|dynamic_group|all
  target_id   INTEGER,
  mode        TEXT NOT NULL DEFAULT 'audit',  -- audit|enforce, orthogonal to content
  enabled     INTEGER NOT NULL DEFAULT 1,
  created_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_pr_policy ON policy_rules(policy_id);

-- status_level is the severity rank from Rudder's ordering (lower is worse) and is
-- denormalized next to the status text so a roll-up is a GROUP BY, not a CASE
-- ladder that must be kept in sync with the JS constant.
CREATE TABLE IF NOT EXISTS policy_evaluations (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  rule_id      INTEGER NOT NULL REFERENCES policy_rules(id) ON DELETE CASCADE,
  computer_id  INTEGER NOT NULL REFERENCES computers(id) ON DELETE CASCADE,
  status       TEXT NOT NULL,
  status_level INTEGER NOT NULL,
  reason       TEXT,           -- why, not just what: "Group 'Servers' disabled"
  detail       TEXT,           -- JSON drill-down: component -> value -> expected
  evaluated_at TEXT NOT NULL,
  UNIQUE (rule_id, computer_id)
);
CREATE INDEX IF NOT EXISTS idx_pe_computer ON policy_evaluations(computer_id);

-- --------------------------------------------------------- users & groups --

CREATE TABLE IF NOT EXISTS ad_users (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  dn           TEXT NOT NULL UNIQUE,
  sam          TEXT,
  display_name TEXT,
  mail         TEXT,
  enabled      INTEGER NOT NULL DEFAULT 1,
  synced_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_adusers_sam ON ad_users(sam);

CREATE TABLE IF NOT EXISTS ad_groups (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  dn        TEXT NOT NULL UNIQUE,
  name      TEXT,
  synced_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ad_group_members (
  group_id   INTEGER NOT NULL REFERENCES ad_groups(id) ON DELETE CASCADE,
  ad_user_id INTEGER NOT NULL REFERENCES ad_users(id) ON DELETE CASCADE,
  PRIMARY KEY (group_id, ad_user_id)
);

CREATE TABLE IF NOT EXISTS logon_scripts (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT NOT NULL,
  script_id   INTEGER REFERENCES scripts(id) ON DELETE SET NULL,
  target_type TEXT NOT NULL DEFAULT 'user', -- user | group
  target_id   INTEGER,
  created_at  TEXT NOT NULL
);

-- -------------------------------------------------------- remote control ---

CREATE TABLE IF NOT EXISTS remote_sessions (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  computer_id   INTEGER NOT NULL REFERENCES computers(id) ON DELETE CASCADE,
  admin_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  mode          TEXT NOT NULL DEFAULT 'view',    -- view | control
  consent       TEXT NOT NULL DEFAULT 'unattended', -- unattended | attended
  status        TEXT NOT NULL DEFAULT 'requested', -- requested|denied|active|ended|timeout
  session_token TEXT NOT NULL UNIQUE,
  started_at    TEXT,
  ended_at      TEXT,
  end_reason    TEXT,
  notes         TEXT
);
CREATE INDEX IF NOT EXISTS idx_rs_computer ON remote_sessions(computer_id);
CREATE INDEX IF NOT EXISTS idx_rs_status   ON remote_sessions(status);

-- ----------------------------------------------------------------- alerts ---

CREATE TABLE IF NOT EXISTS alert_rules (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  name         TEXT NOT NULL,
  kind         TEXT NOT NULL,  -- offline | disk_low | agent_old | patch_missing | policy_fail | job_failed
  severity     TEXT NOT NULL DEFAULT 'warning', -- info|warning|critical
  enabled      INTEGER NOT NULL DEFAULT 1,
  config       TEXT,           -- JSON: {threshold, offlineAfterMinutes, scope}
  dedupe_key   TEXT,           -- template, e.g. offline:{computer_id}
  repeat_hours INTEGER NOT NULL DEFAULT 24,
  last_fired_at TEXT,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_alertrules_kind ON alert_rules(kind, enabled);

CREATE TABLE IF NOT EXISTS alerts (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  rule_id     INTEGER REFERENCES alert_rules(id) ON DELETE SET NULL,
  severity    TEXT NOT NULL DEFAULT 'info',
  kind        TEXT NOT NULL,
  message     TEXT NOT NULL,
  computer_id INTEGER REFERENCES computers(id) ON DELETE CASCADE,
  dedupe_key  TEXT,
  acked       INTEGER NOT NULL DEFAULT 0,
  acked_by    INTEGER REFERENCES users(id) ON DELETE SET NULL,
  acked_at    TEXT,
  created_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_alerts_created ON alerts(created_at);
CREATE INDEX IF NOT EXISTS idx_alerts_dedupe  ON alerts(dedupe_key);
CREATE INDEX IF NOT EXISTS idx_alerts_open    ON alerts(acked, created_at);
