-- Lock every table in the public schema behind row-level security.
--
-- Why: Supabase publishes the public schema through its web API. Without
-- row-level security, anyone holding the project's public API key can read,
-- change or delete bookings, leads, gift cards, prices and accounts. Supabase's
-- security advisor has flagged this weekly ("rls_disabled_in_public",
-- Nov 10, Nov 24 and Dec 1 2026).
--
-- Why no access rules (policies): this app never uses that web API. Every read
-- and write goes through Prisma on the server, connected as the role that owns
-- these tables, and the owner is not subject to row-level security (we do NOT
-- use FORCE ROW LEVEL SECURITY). With security on and no policies, the web
-- API's public and signed-in roles see zero rows and cannot insert, update or
-- delete anything.

-- 1) Every table that exists now, found by query rather than by name, so a
--    table added by an earlier migration is never missed. This includes
--    Prisma's own _prisma_migrations bookkeeping table.
DO $$
DECLARE
  t record;
BEGIN
  FOR t IN
    SELECT tablename FROM pg_tables WHERE schemaname = 'public'
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t.tablename);
  END LOOP;
END
$$;

-- 2) Tables created later (by future migrations) get the same lock
--    automatically, so a new table can never ship open. This is the pattern
--    Supabase documents for its own projects. The function never raises: if it
--    could not lock a table it warns instead, so it can never block a deploy.
CREATE OR REPLACE FUNCTION public.lock_new_public_tables()
RETURNS event_trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  cmd record;
BEGIN
  FOR cmd IN
    SELECT * FROM pg_event_trigger_ddl_commands()
    WHERE command_tag IN ('CREATE TABLE', 'CREATE TABLE AS', 'SELECT INTO')
      AND object_type IN ('table', 'partitioned table')
      AND schema_name = 'public'
  LOOP
    BEGIN
      EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', cmd.object_identity);
    EXCEPTION WHEN OTHERS THEN
      RAISE WARNING 'Could not lock new table %: %', cmd.object_identity, SQLERRM;
    END;
  END LOOP;
END
$$;

-- The function is only for the trigger; nobody calls it through the web API.
REVOKE ALL ON FUNCTION public.lock_new_public_tables() FROM PUBLIC;
DO $$
DECLARE
  r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON FUNCTION public.lock_new_public_tables() FROM %I', r);
    END IF;
  END LOOP;
END
$$;

-- Creating an event trigger needs elevated rights. Supabase grants them to the
-- owner role; if a database does not, skip it with a notice rather than fail
-- the deploy (step 1 above still locks every current table).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_event_trigger WHERE evtname = 'lock_new_public_tables') THEN
    CREATE EVENT TRIGGER lock_new_public_tables
      ON ddl_command_end
      WHEN TAG IN ('CREATE TABLE', 'CREATE TABLE AS', 'SELECT INTO')
      EXECUTE FUNCTION public.lock_new_public_tables();
  END IF;
EXCEPTION WHEN insufficient_privilege THEN
  RAISE NOTICE 'Skipped automatic lock for future tables: %', SQLERRM;
END
$$;
