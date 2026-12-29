-- Row level security on every table.
--
-- The app talks to Postgres from the server only, as the role that owns the
-- tables, which RLS does not restrict. Supabase also publishes the `public`
-- schema through its Data API (PostgREST) to the `anon` and `authenticated`
-- roles, whose key ships in Supabase's client libraries. Before this
-- migration no table had RLS, so anyone with the project's anon key could
-- read and write every table through that API.
--
-- This turns RLS on for every table, adds a policy that denies those two
-- roles everything, and takes away their table and function privileges.
-- The roles exist only on Supabase; elsewhere (local, CI, tests) only RLS is
-- switched on. tests/rls.test.ts fails if a later table is left without it.
DO $$
DECLARE
  t text;
  has_api_roles boolean := EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon')
                       AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated');
BEGIN
  FOR t IN SELECT tablename FROM pg_tables WHERE schemaname = 'public' LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    IF has_api_roles THEN
      EXECUTE format('DROP POLICY IF EXISTS no_data_api ON public.%I', t);
      EXECUTE format('CREATE POLICY no_data_api ON public.%I AS RESTRICTIVE FOR ALL TO anon, authenticated USING (false) WITH CHECK (false)', t);
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM anon, authenticated', t);
    END IF;
  END LOOP;
  IF has_api_roles THEN
    REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM anon, authenticated;
    REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public FROM anon, authenticated;
    -- Tables made later by the same role start closed too.
    ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM anon, authenticated;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM anon, authenticated;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE EXECUTE ON FUNCTIONS FROM anon, authenticated;
  END IF;
END $$;
