-- Inverse of 0004_directory_sync.sql.
--
-- Children before parents: directory_sync_runs and directory_sources are dropped
-- first, then the two provenance columns are removed from ad_users.
--
-- ponytail: ALTER TABLE ... DROP COLUMN works without issue here because the
-- directory_sources column is dropped first, so no dangling FK remains. Both sqlite
-- (3.35+) and postgres support this form, which is why 0004 was written as ALTERs.
--
-- WARNING: this drops directory_sources and directory_sync_runs, so the run history
-- and every configured directory server is gone. The ad_users rows themselves
-- survive -- they are ordinary rows, and only their source_id/last_seen_sync_at
-- columns go. Take a pg_dump first if the sync configuration matters.
--
-- ORDER MATTERS. ad_users.source_id has a foreign key to directory_sources, so the
-- referencing column must be dropped BEFORE its target: dropping the table first
-- fails with "cannot drop table directory_sources because other objects depend on
-- it". Same constraint on both drivers.

ALTER TABLE ad_users DROP COLUMN last_seen_sync_at;
ALTER TABLE ad_users DROP COLUMN source_id;

DROP TABLE IF EXISTS directory_sync_runs;
DROP TABLE IF EXISTS directory_sources;
