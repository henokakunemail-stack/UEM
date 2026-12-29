-- Two dead columns/tables go, and remote_sessions gains the one column that lets a
-- sweep exist at all.
--
-- 1. remote_sessions.created_at -- new.
--    A session was inserted with status='requested' and no timestamp of any kind
--    (alerts.js inserts computer_id/admin_id/mode/consent/session_token/notes and
--    nothing else). Nothing could ever tell how old a pending request was, so nothing
--    could expire one: 'requested' accumulated forever. The sweep needs the age, and
--    there is no other column that carries it. Nullable so existing rows migrate
--    cleanly; the sweep treats NULL as "age unknown, leave it alone" rather than
--    guessing and mass-expiring rows it cannot date.
--
-- 2. consent_token -- removed.
--    Added by 0005 as the token proving a consent answer came from the target machine.
--    Five references to it exist in this repo and every one is in SQL: the migration
--    itself, its down file, and this comment. No .js file reads or writes it, no index
--    is ever queried by application code, and consented_at -- the value 0005's comment
--    calls the real gate -- is what remote.js:consentSatisfied actually enforces.
--    So this column cost a write per session and two indexes, and enforced nothing.
--
-- 3. logon_scripts -- removed.
--    Defined in 0001, never queried, no route reads or writes it, 0 rows. The only
--    mention outside the migration is a comment in directory-sync.js listing which
--    tables a directory delete cascades through.

ALTER TABLE remote_sessions ADD COLUMN created_at TEXT;

-- The sweep's hot predicate: open sessions, oldest first.
CREATE INDEX IF NOT EXISTS idx_rs_status_created ON remote_sessions(status, created_at);

DROP INDEX IF EXISTS idx_rs_computer_token;
DROP INDEX IF EXISTS idx_rs_consent_token;

-- Plain DROP COLUMN, no IF EXISTS: sqlite parses ALTER TABLE ... DROP COLUMN IF
-- EXISTS as a syntax error, and the migration runner applies the same file to both
-- drivers. 0005's down file notes the same thing.
ALTER TABLE remote_sessions DROP COLUMN consent_token;

DROP TABLE IF EXISTS logon_scripts;