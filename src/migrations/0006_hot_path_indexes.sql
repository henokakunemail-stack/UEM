-- Indexes for filters the hot paths actually use.
--
-- Every index here was added because a query in the running code filters on the
-- column and no index covers it, so each was a sequential scan whose cost grows with
-- the fleet. None of them are speculative.

-- Three paths delete every session belonging to a user: password reset by admin,
-- password change by self, and deactivation. sessions had an index on expires_at
-- only, so each of those was a full scan of a table that grows with logins.
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

-- `decommissioned_at IS NULL` appears in 13 queries across alerts, deploy, policies
-- and metrics — it is the implicit "this machine is still real" filter on nearly
-- every fleet query, and none of them had an index to support it.
CREATE INDEX IF NOT EXISTS idx_computers_active ON computers(decommissioned_at);
CREATE INDEX IF NOT EXISTS idx_computers_status ON computers(status);

-- Retention prunes by finish time. The existing indexes are keyed on the columns the
-- agent polls by, none of which help a "delete everything older than N days" scan.
CREATE INDEX IF NOT EXISTS idx_jq_finished ON job_queue(finished_at);
CREATE INDEX IF NOT EXISTS idx_sr_finished ON script_runs(finished_at);
CREATE INDEX IF NOT EXISTS idx_dsr_started  ON directory_sync_runs(started_at);

-- The compliance report filters by rule and orders by evaluation time.
CREATE INDEX IF NOT EXISTS idx_pe_rule ON policy_evaluations(rule_id);
CREATE INDEX IF NOT EXISTS idx_pe_evaluated ON policy_evaluations(evaluated_at);