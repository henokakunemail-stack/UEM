-- Retention prunes by outcome time, and these two tables had no index on the
-- column the predicate names. Every other retention target is already covered
-- (audit_log by idx_audit_created, the rest by 0006), so a prune on these was a
-- full scan of a table that grows with every deployment and every patch.
CREATE INDEX IF NOT EXISTS idx_dt_finished ON deployment_targets(finished_at);
CREATE INDEX IF NOT EXISTS idx_pt_applied  ON patch_targets(applied_at);