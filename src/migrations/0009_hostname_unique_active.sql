-- One active computer per hostname, case- and whitespace-insensitive.
--
-- enroll used to INSERT unconditionally, so a machine that re-enrolled (reinstall,
-- cloned image, reused enrollment token) left the old row active next to the new one:
-- two agents heartbeating, two rows in the console, policy/deployment targets split.
-- The partial predicate keeps the history: a decommissioned row never blocks a fresh
-- enrollment under the same name.
--
-- PRECONDITION: this index fails if duplicate active rows already exist. Run
-- `node scripts/dedupe-hostnames.mjs --apply` before `migrate up` on a database that
-- predates this migration. The script reports what it would decommission first.
CREATE UNIQUE INDEX IF NOT EXISTS idx_computers_hostname_active
  ON computers(lower(trim(hostname)))
  WHERE decommissioned_at IS NULL;
