-- Inverse of 0001_baseline.sql: drop every table the baseline created.
--
-- Children are dropped before parents, in the exact reverse of the create order in
-- 0001. That ordering is load-bearing in two different ways:
--
--   postgres rejects a DROP that would leave a live foreign key pointing at nothing,
--   and sqlite -- with PRAGMA foreign_keys = ON, which this project sets -- raises
--   FOREIGN KEY constraint failed rather than cascading. Dropping in reverse
--   dependency order satisfies both engines without needing CASCADE (which sqlite
--   does not have for tables) or PRAGMA foreign_keys = OFF (which is a no-op inside
--   the transaction the runner wraps each rollback in).
--
-- Indexes need no explicit drop: both engines drop an index with its table.
-- schema_migrations is deliberately NOT dropped -- the runner deletes this version's
-- own row inside the same transaction, and dropping the bookkeeping table would
-- leave the rollback unable to record what it did.
--
-- ponytail: this is destructive by construction. The runner refuses to reach this
-- file without an explicit force flag, and the runbook requires a pg_dump first.

DROP TABLE IF EXISTS alerts;
DROP TABLE IF EXISTS alert_rules;
DROP TABLE IF EXISTS remote_sessions;
DROP TABLE IF EXISTS logon_scripts;
DROP TABLE IF EXISTS ad_group_members;
DROP TABLE IF EXISTS ad_groups;
DROP TABLE IF EXISTS ad_users;
DROP TABLE IF EXISTS policy_evaluations;
DROP TABLE IF EXISTS policy_rules;
DROP TABLE IF EXISTS policies;
DROP TABLE IF EXISTS script_runs;
DROP TABLE IF EXISTS scripts;
DROP TABLE IF EXISTS patch_targets;
DROP TABLE IF EXISTS patches;
DROP TABLE IF EXISTS deployment_targets;
DROP TABLE IF EXISTS deployments;
DROP TABLE IF EXISTS packages;
DROP TABLE IF EXISTS job_queue;
DROP TABLE IF EXISTS dynamic_group_members;
DROP TABLE IF EXISTS dynamic_groups;
DROP TABLE IF EXISTS software_title_counts;
DROP TABLE IF EXISTS computer_software;
DROP TABLE IF EXISTS software;
DROP TABLE IF EXISTS software_titles;
DROP TABLE IF EXISTS hardware;
DROP TABLE IF EXISTS agents;
DROP TABLE IF EXISTS computers;
DROP TABLE IF EXISTS enrollment_tokens;
DROP TABLE IF EXISTS audit_log;
DROP TABLE IF EXISTS sessions;
DROP TABLE IF EXISTS users;
