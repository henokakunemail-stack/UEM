DROP INDEX IF EXISTS idx_rs_computer_token;
DROP INDEX IF EXISTS idx_rs_consent_token;

-- SQLite has supported DROP COLUMN since 3.35 and Postgres 16 supports it too, but
-- the down migration is rarely exercised on either; keep it explicit and reversible.
ALTER TABLE remote_sessions DROP COLUMN consent_token;
ALTER TABLE remote_sessions DROP COLUMN consented_at;