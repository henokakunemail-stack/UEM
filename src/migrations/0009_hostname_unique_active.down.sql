-- Reverse of 0009: drop the active-hostname uniqueness guard.
DROP INDEX IF EXISTS idx_computers_hostname_active;
