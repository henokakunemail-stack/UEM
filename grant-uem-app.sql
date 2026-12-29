-- Hand the app's own database to the dedicated non-superuser role.
-- Run as a superuser against uem_app:
--   psql -h 127.0.0.1 -U postgres -d uem_app -f grant-uem-app.sql
--
-- ALTER DATABASE ... OWNER TO (run against the `postgres` maintenance db) grants
-- database-level rights but NOT table ownership, and CREATE on a schema does not
-- imply USAGE. Without all three the app connects successfully and then fails on its
-- first query with "relation does not exist".

GRANT USAGE, CREATE ON SCHEMA public TO uem_app;

-- Sequences back the SERIAL primary keys. Without this, inserts succeed until the
-- sequence is reached and then fail with "permission denied for sequence".
GRANT ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public TO uem_app;

-- Reassign the existing tables so the app role owns what it reads and writes.
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT tablename FROM pg_tables WHERE schemaname = 'public' LOOP
    EXECUTE format('ALTER TABLE public.%I OWNER TO uem_app', r.tablename);
  END LOOP;
END $$;

-- Default privileges, so tables the app creates later (migrations) are owned by it too.
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO uem_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO uem_app;