-- Minimal stand-in for a Supabase project, used only by the SQL tests.
-- Recreates the roles, auth.uid() and the InvestMatch tables as they were
-- before the security migration (no unique constraints, no new columns).
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN BYPASSRLS; END IF;
END $$;

DROP SCHEMA IF EXISTS auth CASCADE;
CREATE SCHEMA auth;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
  SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
$$;
GRANT USAGE ON SCHEMA auth TO authenticated, anon, service_role;

DROP TABLE IF EXISTS messages, agreements, matches, swipes, profiles CASCADE;

CREATE TABLE profiles (
  id uuid PRIMARY KEY,
  name text, user_type text, emoji text, sector text, amount text, stage text,
  location text, pitch text, bio text, investor_type text, ticket_min text, ticket_max text,
  tags text[]
);
CREATE TABLE swipes (
  id bigserial PRIMARY KEY,
  swiper_id uuid REFERENCES profiles(id) ON DELETE CASCADE,
  swiped_id uuid REFERENCES profiles(id) ON DELETE CASCADE,
  action text,
  created_at timestamptz DEFAULT now()
);
CREATE TABLE matches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user1_id uuid REFERENCES profiles(id) ON DELETE CASCADE,
  user2_id uuid REFERENCES profiles(id) ON DELETE CASCADE,
  created_at timestamptz DEFAULT now()
);
CREATE TABLE agreements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  match_id uuid REFERENCES matches(id) ON DELETE CASCADE,
  entrepreneur_id uuid, investor_id uuid
);
CREATE TABLE messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  match_id uuid REFERENCES matches(id) ON DELETE CASCADE,
  sender_id uuid, content text,
  created_at timestamptz DEFAULT now()
);
GRANT USAGE ON SCHEMA public TO authenticated, anon, service_role;
-- Like Supabase, anon gets the same grants: only RLS and REVOKE hold it back.
GRANT ALL ON ALL TABLES IN SCHEMA public TO authenticated, anon, service_role;
GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO authenticated, anon, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO authenticated, anon, service_role;
