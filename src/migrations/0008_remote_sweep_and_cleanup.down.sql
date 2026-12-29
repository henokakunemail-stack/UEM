-- Reverse of 0008: restore what was dropped, drop what was added. Order matters --
-- the two indexes on consent_token cannot be created until the column is back.

-- Plain ADD/DROP COLUMN, no IF EXISTS on the ALTERs: sqlite parses ALTER TABLE ...
-- DROP COLUMN IF EXISTS as a syntax error. Same constraint as the up file.
ALTER TABLE remote_sessions ADD COLUMN consent_token TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_rs_consent_token ON remote_sessions(consent_token)
  WHERE consent_token IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_rs_computer_token ON remote_sessions(computer_id, consent_token);

DROP INDEX IF EXISTS idx_rs_status_created;

ALTER TABLE remote_sessions DROP COLUMN created_at;

-- Recreated empty, exactly as 0001 defined it. Only the columns and constraints of
-- 0001 are restored -- anything written while it was gone was gone with it, which is
-- the same trade every down migration makes.
CREATE TABLE IF NOT EXISTS logon_scripts (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT NOT NULL,
  script_id   INTEGER REFERENCES scripts(id) ON DELETE SET NULL,
  target_type TEXT NOT NULL DEFAULT 'user',
  target_id   INTEGER,
  created_at  TEXT NOT NULL
);