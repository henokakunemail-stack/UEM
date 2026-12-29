-- Inverse of 0002_agent_cadence.sql.
--
-- ALTER TABLE ... DROP COLUMN is the one shape sqlite and postgres agree on, which
-- is why the up-migration chose ADD COLUMN in the first place. The defaults are
-- dropped with the columns rather than preserved, because nothing in the codebase
-- reads them once the columns are gone.
--
-- ponytail: DROP COLUMN loses the data in those columns. Rolling a schema back past
-- 0002 is a schema decision, not a data-preserving one -- take a pg_dump first. The
-- runner refuses to do this by default if it would reach 0001.

ALTER TABLE agents DROP COLUMN last_software_at;
ALTER TABLE agents DROP COLUMN last_inventory_at;

ALTER TABLE computers DROP COLUMN software_interval_s;
ALTER TABLE computers DROP COLUMN inventory_interval_s;
