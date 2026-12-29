-- Per-data-class collection cadence.
--
-- One poll interval for the whole fleet means every machine runs the same expensive
-- inventory every N minutes, forever. Splitting it by data class is what lets a
-- heartbeat be cheap (online/offline, groups) while software inventory — by far the
-- slowest CIM walk — runs hourly. The server pushes the intervals in the heartbeat
-- response, so the cadence can be retuned for one machine without redeploying its
-- agent (tacticalrmm's AgentCheckInConfig).
--
-- ALTER TABLE ... ADD COLUMN is the one migration shape sqlite and postgres agree on
-- without a dialect rewrite, which is why this is a new file and not an edit to 0001.

-- Server-pushed cadence, per machine. Overridable per host: a laptop on battery does
-- not need the same software walk as a build server.
ALTER TABLE computers ADD COLUMN inventory_interval_s INTEGER NOT NULL DEFAULT 1800;
ALTER TABLE computers ADD COLUMN software_interval_s  INTEGER NOT NULL DEFAULT 3600;

-- When each class was last COLLECTED, as opposed to last_seen, which is when the
-- agent last said hello. Deriving "is a software inventory due" from last_seen would
-- mean any heartbeat resets the timer and the walk never runs again.
ALTER TABLE agents ADD COLUMN last_inventory_at TEXT;
ALTER TABLE agents ADD COLUMN last_software_at  TEXT;
