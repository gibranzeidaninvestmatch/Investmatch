-- ═══════════════════════════════════════════════════════════════════
-- InvestMatch — Sécurité de la base (RLS, contraintes, triggers)
-- À exécuter dans Supabase > SQL Editor (en entier).
--
-- Le script est IDEMPOTENT : on peut le relancer sans risque, il remplace
-- les policies / fonctions / triggers par leur dernière version.
--
-- Principe : le navigateur utilise la clé "anon" et peut appeler la base
-- directement (console du navigateur). Toute règle métier qui compte
-- (matchs, signatures, Premium, quota de swipes, accès au chat) doit donc
-- être vérifiée ICI, pas seulement dans app.html.
--
-- Les fonctions serverless (api/*.js) utilisent SUPABASE_SERVICE_KEY :
-- elles contournent le RLS et ne sont pas bridées par les triggers "guard".
-- ═══════════════════════════════════════════════════════════════════

BEGIN;

-- ─────────────────────────────────────────
-- 0. COLONNES UTILISÉES PAR L'APPLICATION
-- (ajoutées seulement si elles manquent)
-- ─────────────────────────────────────────
ALTER TABLE profiles   ADD COLUMN IF NOT EXISTS is_premium             boolean DEFAULT false;
ALTER TABLE profiles   ADD COLUMN IF NOT EXISTS premium_plan           text;
ALTER TABLE profiles   ADD COLUMN IF NOT EXISTS stripe_customer_id     text;
ALTER TABLE profiles   ADD COLUMN IF NOT EXISTS stripe_subscription_id text;
ALTER TABLE profiles   ADD COLUMN IF NOT EXISTS premium_since          timestamptz;
ALTER TABLE profiles   ADD COLUMN IF NOT EXISTS created_at             timestamptz DEFAULT now();
-- Vérification des investisseurs : 'pending' tant que l'admin n'a pas validé.
-- Tous les comptes existants démarrent donc sans badge.
ALTER TABLE profiles   ADD COLUMN IF NOT EXISTS verification_status    text NOT NULL DEFAULT 'pending';
ALTER TABLE profiles   ADD COLUMN IF NOT EXISTS verified_at            timestamptz;
ALTER TABLE profiles   DROP CONSTRAINT IF EXISTS im_profiles_verification_check;
ALTER TABLE profiles   ADD CONSTRAINT im_profiles_verification_check CHECK (
  verification_status = 'pending'
  OR (verification_status = 'verified' AND user_type IS NOT DISTINCT FROM 'investisseur')
);

ALTER TABLE swipes     ADD COLUMN IF NOT EXISTS created_at             timestamptz DEFAULT now();
ALTER TABLE matches    ADD COLUMN IF NOT EXISTS created_at             timestamptz DEFAULT now();
ALTER TABLE messages   ADD COLUMN IF NOT EXISTS created_at             timestamptz DEFAULT now();

ALTER TABLE agreements ADD COLUMN IF NOT EXISTS type                   text DEFAULT 'nda';
ALTER TABLE agreements ADD COLUMN IF NOT EXISTS terms                  jsonb DEFAULT '{}'::jsonb;
ALTER TABLE agreements ADD COLUMN IF NOT EXISTS entrepreneur_signed    boolean DEFAULT false;
ALTER TABLE agreements ADD COLUMN IF NOT EXISTS investor_signed        boolean DEFAULT false;
ALTER TABLE agreements ADD COLUMN IF NOT EXISTS agreement_hash         text;
ALTER TABLE agreements ADD COLUMN IF NOT EXISTS signed_at              timestamptz;

-- ─────────────────────────────────────────
-- 1. DÉDOUBLONNAGE + CONTRAINTES D'UNICITÉ
-- ─────────────────────────────────────────

-- 1a. Un seul swipe par paire (le plus récent est conservé).
--     Sans cette contrainte, upsert() créait des doublons à chaque re-swipe.
DELETE FROM swipes s
USING (
  SELECT ctid, row_number() OVER (
    PARTITION BY swiper_id, swiped_id ORDER BY created_at DESC NULLS LAST, ctid DESC
  ) AS rn
  FROM swipes
) d
WHERE s.ctid = d.ctid AND d.rn > 1;

CREATE UNIQUE INDEX IF NOT EXISTS swipes_swiper_swiped_key ON swipes (swiper_id, swiped_id);

-- 1b. Un seul match par paire, quel que soit l'ordre (user1, user2).
--     Les messages et accords des doublons sont rattachés au match conservé.
DO $$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT m.id AS dup_id, k.keep_id
    FROM matches m
    JOIN (
      SELECT DISTINCT ON (LEAST(user1_id, user2_id), GREATEST(user1_id, user2_id))
             LEAST(user1_id, user2_id) AS a, GREATEST(user1_id, user2_id) AS b, id AS keep_id
      FROM matches
      ORDER BY LEAST(user1_id, user2_id), GREATEST(user1_id, user2_id), created_at NULLS LAST, id
    ) k ON k.a = LEAST(m.user1_id, m.user2_id) AND k.b = GREATEST(m.user1_id, m.user2_id)
    WHERE m.id <> k.keep_id
  LOOP
    UPDATE messages SET match_id = r.keep_id WHERE match_id = r.dup_id;
    IF EXISTS (SELECT 1 FROM agreements WHERE match_id = r.keep_id) THEN
      DELETE FROM agreements WHERE match_id = r.dup_id;
    ELSE
      UPDATE agreements SET match_id = r.keep_id WHERE match_id = r.dup_id;
    END IF;
    DELETE FROM matches WHERE id = r.dup_id;
  END LOOP;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS matches_pair_key
  ON matches (LEAST(user1_id, user2_id), GREATEST(user1_id, user2_id));

-- 1c. Un seul accord par match (le plus avancé est conservé).
DELETE FROM agreements a
USING (
  SELECT ctid, row_number() OVER (
    PARTITION BY match_id
    ORDER BY (COALESCE(entrepreneur_signed, false)::int + COALESCE(investor_signed, false)::int) DESC,
             (agreement_hash IS NOT NULL) DESC,
             signed_at DESC NULLS LAST,
             ctid
  ) AS rn
  FROM agreements
) d
WHERE a.ctid = d.ctid AND d.rn > 1;

CREATE UNIQUE INDEX IF NOT EXISTS agreements_match_id_key ON agreements (match_id);

-- 1d. Index utiles aux requêtes de l'app
CREATE INDEX IF NOT EXISTS swipes_swiped_id_idx   ON swipes (swiped_id);
CREATE INDEX IF NOT EXISTS messages_match_created ON messages (match_id, created_at DESC);

-- ─────────────────────────────────────────
-- 2. FONCTIONS UTILITAIRES
-- ─────────────────────────────────────────

-- Vrai quand la requête vient d'un client (clé anon + JWT utilisateur).
-- Faux pour le service role (API serverless), le SQL Editor et les fonctions
-- SECURITY DEFINER ci-dessous (qui s'exécutent en tant que propriétaire).
-- ⚠️ Ne l'appeler que depuis des fonctions SECURITY INVOKER.
CREATE OR REPLACE FUNCTION public.im_is_client()
RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT current_user IN ('authenticated', 'anon');
$$;

-- Les deux fonctions suivantes lisent des lignes que le RLS cache, et Supabase
-- expose toute fonction du schéma public via /rest/v1/rpc. Elles ne répondent
-- donc « vrai » qu'à une personne concernée (auth.uid() est NULL pour le
-- service role et le SQL Editor), et le rôle anon ne peut pas les appeler.

-- Les deux personnes se sont likées (like ou super like) l'une l'autre.
CREATE OR REPLACE FUNCTION public.im_mutual_like(a uuid, b uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT (auth.uid() IS NULL OR auth.uid() IN (a, b))
     AND EXISTS (SELECT 1 FROM swipes WHERE swiper_id = a AND swiped_id = b AND action IN ('like', 'super'))
     AND EXISTS (SELECT 1 FROM swipes WHERE swiper_id = b AND swiped_id = a AND action IN ('like', 'super'));
$$;

-- L'accord du match est signé par les deux parties (ou accord "legacy" signé
-- avant l'ajout des colonnes booléennes).
CREATE OR REPLACE FUNCTION public.im_match_unlocked(p_match_id uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (
    SELECT 1 FROM agreements a
    WHERE a.match_id = p_match_id
      AND (auth.uid() IS NULL OR auth.uid() IN (a.entrepreneur_id, a.investor_id))
      AND (
        (a.entrepreneur_signed IS TRUE AND a.investor_signed IS TRUE)
        OR (a.signed_at IS NOT NULL AND a.entrepreneur_signed IS NULL AND a.investor_signed IS NULL)
      )
  );
$$;

REVOKE EXECUTE ON FUNCTION public.im_mutual_like(uuid, uuid), public.im_match_unlocked(uuid) FROM PUBLIC, anon;
GRANT  EXECUTE ON FUNCTION public.im_mutual_like(uuid, uuid), public.im_match_unlocked(uuid) TO authenticated, service_role;

-- ─────────────────────────────────────────
-- 3. PROFILES
-- ─────────────────────────────────────────
ALTER TABLE profiles ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "profiles_select_authenticated" ON profiles;
CREATE POLICY "profiles_select_authenticated" ON profiles FOR SELECT TO authenticated USING (true);

DROP POLICY IF EXISTS "profiles_update_own" ON profiles;
CREATE POLICY "profiles_update_own" ON profiles FOR UPDATE TO authenticated
  USING (auth.uid() = id) WITH CHECK (auth.uid() = id);

DROP POLICY IF EXISTS "profiles_insert_own" ON profiles;
CREATE POLICY "profiles_insert_own" ON profiles FOR INSERT TO authenticated WITH CHECK (auth.uid() = id);

DROP POLICY IF EXISTS "profiles_delete_own" ON profiles;
CREATE POLICY "profiles_delete_own" ON profiles FOR DELETE TO authenticated USING (auth.uid() = id);

-- Un client ne peut pas s'offrir le Premium ni changer de rôle :
-- ces colonnes ne sont écrites que par le webhook Stripe (service role).
-- Il ne peut pas non plus se déclarer vérifié : seul /api/verify-investor
-- (service role, réservé à l'admin) écrit verification_status. Si un
-- investisseur vérifié change ce que l'admin a contrôlé (nom, type, ticket),
-- il repasse en attente : sinon le badge couvrirait des données non vérifiées.
CREATE OR REPLACE FUNCTION public.im_profiles_guard()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT public.im_is_client() THEN RETURN NEW; END IF;

  IF TG_OP = 'INSERT' THEN
    NEW.is_premium := false;
    NEW.premium_plan := NULL;
    NEW.stripe_customer_id := NULL;
    NEW.stripe_subscription_id := NULL;
    NEW.premium_since := NULL;
    NEW.verification_status := 'pending';
    NEW.verified_at := NULL;
    IF NEW.user_type IS NULL OR NEW.user_type NOT IN ('entrepreneur', 'investisseur') THEN
      RAISE EXCEPTION 'Type de profil invalide.' USING ERRCODE = 'check_violation';
    END IF;
  ELSE
    NEW.is_premium := OLD.is_premium;
    NEW.premium_plan := OLD.premium_plan;
    NEW.stripe_customer_id := OLD.stripe_customer_id;
    NEW.stripe_subscription_id := OLD.stripe_subscription_id;
    NEW.premium_since := OLD.premium_since;
    NEW.user_type := OLD.user_type;  -- les accords en dépendent
    IF (NEW.name, NEW.investor_type, NEW.ticket_min, NEW.ticket_max)
       IS DISTINCT FROM (OLD.name, OLD.investor_type, OLD.ticket_min, OLD.ticket_max) THEN
      NEW.verification_status := 'pending';
      NEW.verified_at := NULL;
    ELSE
      NEW.verification_status := OLD.verification_status;
      NEW.verified_at := OLD.verified_at;
    END IF;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS im_profiles_guard ON profiles;
CREATE TRIGGER im_profiles_guard BEFORE INSERT OR UPDATE ON profiles
  FOR EACH ROW EXECUTE FUNCTION public.im_profiles_guard();

-- ─────────────────────────────────────────
-- 4. SWIPES
-- ─────────────────────────────────────────
ALTER TABLE swipes ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "swipes_select_own" ON swipes;
CREATE POLICY "swipes_select_own" ON swipes FOR SELECT TO authenticated USING (auth.uid() = swiper_id);

-- Voir qui m'a liké (section "Ils vous ont liké" + notification temps réel).
-- Les "pass" reçus restent invisibles.
DROP POLICY IF EXISTS "swipes_select_received" ON swipes;
CREATE POLICY "swipes_select_received" ON swipes FOR SELECT TO authenticated
  USING (auth.uid() = swiped_id AND action IN ('like', 'super'));

DROP POLICY IF EXISTS "swipes_insert_own" ON swipes;
CREATE POLICY "swipes_insert_own" ON swipes FOR INSERT TO authenticated WITH CHECK (auth.uid() = swiper_id);

-- Re-swiper (ex. "pass" puis "like" depuis la liste des likes reçus)
DROP POLICY IF EXISTS "swipes_update_own" ON swipes;
CREATE POLICY "swipes_update_own" ON swipes FOR UPDATE TO authenticated
  USING (auth.uid() = swiper_id) WITH CHECK (auth.uid() = swiper_id);

DROP POLICY IF EXISTS "swipes_delete_own" ON swipes;
CREATE POLICY "swipes_delete_own" ON swipes FOR DELETE TO authenticated USING (auth.uid() = swiper_id);

-- Validation + quota gratuit (10 likes / super likes par jour, heure de Paris).
-- Le quota n'était appliqué que dans le navigateur.
CREATE OR REPLACE FUNCTION public.im_swipes_guard()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_today_start timestamptz;
  v_count int;
  v_premium boolean;
BEGIN
  IF NEW.action IS NULL OR NEW.action NOT IN ('like', 'pass', 'super') THEN
    RAISE EXCEPTION 'Action de swipe invalide.' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.swiper_id = NEW.swiped_id THEN
    RAISE EXCEPTION 'Impossible de se swiper soi-même.' USING ERRCODE = 'check_violation';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NEW.swiper_id IS DISTINCT FROM OLD.swiper_id OR NEW.swiped_id IS DISTINCT FROM OLD.swiped_id THEN
      RAISE EXCEPTION 'Un swipe ne peut pas changer de destinataire.' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.action IS DISTINCT FROM OLD.action THEN NEW.created_at := now(); END IF;
  END IF;

  IF public.im_is_client()
     AND NEW.action IN ('like', 'super')
     AND (TG_OP = 'INSERT' OR OLD.action NOT IN ('like', 'super')) THEN
    SELECT COALESCE(is_premium, false) INTO v_premium FROM profiles WHERE id = NEW.swiper_id;
    IF NOT COALESCE(v_premium, false) THEN
      v_today_start := date_trunc('day', now() AT TIME ZONE 'Europe/Paris') AT TIME ZONE 'Europe/Paris';
      SELECT count(*) INTO v_count FROM swipes
       WHERE swiper_id = NEW.swiper_id
         AND action IN ('like', 'super')
         AND created_at >= v_today_start;
      IF v_count >= 10 THEN
        RAISE EXCEPTION 'SWIPE_LIMIT_REACHED' USING ERRCODE = 'P0001',
          HINT = 'Limite quotidienne de likes atteinte. Passez Premium pour des likes illimités.';
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS im_swipes_guard ON swipes;
CREATE TRIGGER im_swipes_guard BEFORE INSERT OR UPDATE ON swipes
  FOR EACH ROW EXECUTE FUNCTION public.im_swipes_guard();

-- Like réciproque → création automatique du match (côté base, donc même si
-- l'autre personne n'a pas le droit de lire mes swipes).
-- Le verrou par paire traite les deux likes l'un après l'autre : sans lui, deux
-- likes envoyés au même instant ne se voient pas (transactions non validées) et
-- aucun des deux ne crée le match. Il est libéré à la fin de la transaction.
CREATE OR REPLACE FUNCTION public.im_swipes_create_match()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NEW.action NOT IN ('like', 'super') THEN RETURN NULL; END IF;

  -- Instruction séparée : la vérification qui suit relit la base après l'attente.
  PERFORM pg_advisory_xact_lock(hashtextextended(
    LEAST(NEW.swiper_id, NEW.swiped_id)::text || GREATEST(NEW.swiper_id, NEW.swiped_id)::text, 0));

  IF public.im_mutual_like(NEW.swiper_id, NEW.swiped_id) THEN
    INSERT INTO matches (user1_id, user2_id)
    VALUES (LEAST(NEW.swiper_id, NEW.swiped_id), GREATEST(NEW.swiper_id, NEW.swiped_id))
    ON CONFLICT DO NOTHING;
  END IF;
  RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS im_swipes_create_match ON swipes;
CREATE TRIGGER im_swipes_create_match AFTER INSERT OR UPDATE OF action ON swipes
  FOR EACH ROW EXECUTE FUNCTION public.im_swipes_create_match();

-- ─────────────────────────────────────────
-- 5. MATCHES
-- ─────────────────────────────────────────
ALTER TABLE matches ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "matches_select_participant" ON matches;
CREATE POLICY "matches_select_participant" ON matches FOR SELECT TO authenticated
  USING (auth.uid() = user1_id OR auth.uid() = user2_id);

-- Les matchs sont créés par le trigger ci-dessus. Un client peut en créer un
-- (secours) UNIQUEMENT si les deux likes existent : impossible de "matcher"
-- quelqu'un qui ne vous a pas liké.
DROP POLICY IF EXISTS "matches_insert_participant" ON matches;
DROP POLICY IF EXISTS "matches_insert_mutual" ON matches;
CREATE POLICY "matches_insert_mutual" ON matches FOR INSERT TO authenticated
  WITH CHECK (
    (auth.uid() = user1_id OR auth.uid() = user2_id)
    AND public.im_mutual_like(user1_id, user2_id)
  );

-- Nouveau match → accord NDA vierge (aucune signature).
CREATE OR REPLACE FUNCTION public.im_matches_create_agreement()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  t1 text; t2 text;
BEGIN
  SELECT user_type INTO t1 FROM profiles WHERE id = NEW.user1_id;
  SELECT user_type INTO t2 FROM profiles WHERE id = NEW.user2_id;
  IF t1 = 'entrepreneur' AND t2 = 'investisseur' THEN
    INSERT INTO agreements (match_id, entrepreneur_id, investor_id, type, terms, entrepreneur_signed, investor_signed)
    VALUES (NEW.id, NEW.user1_id, NEW.user2_id, 'nda', '{}'::jsonb, false, false)
    ON CONFLICT DO NOTHING;
  ELSIF t1 = 'investisseur' AND t2 = 'entrepreneur' THEN
    INSERT INTO agreements (match_id, entrepreneur_id, investor_id, type, terms, entrepreneur_signed, investor_signed)
    VALUES (NEW.id, NEW.user2_id, NEW.user1_id, 'nda', '{}'::jsonb, false, false)
    ON CONFLICT DO NOTHING;
  END IF;
  RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS im_matches_create_agreement ON matches;
CREATE TRIGGER im_matches_create_agreement AFTER INSERT ON matches
  FOR EACH ROW EXECUTE FUNCTION public.im_matches_create_agreement();

-- Rattrapage : likes déjà réciproques restés sans match avant ce script (le
-- trigger ne voit que les nouveaux swipes). Relançable : un match existant est
-- ignoré. L'accord vierge est créé par le trigger ci-dessus.
INSERT INTO matches (user1_id, user2_id)
SELECT s.swiper_id, s.swiped_id
FROM swipes s
JOIN swipes r ON r.swiper_id = s.swiped_id AND r.swiped_id = s.swiper_id
JOIN profiles p1 ON p1.id = s.swiper_id
JOIN profiles p2 ON p2.id = s.swiped_id
WHERE s.swiper_id < s.swiped_id
  AND s.action IN ('like', 'super') AND r.action IN ('like', 'super')
ON CONFLICT DO NOTHING;

-- ─────────────────────────────────────────
-- 6. AGREEMENTS
-- ─────────────────────────────────────────
ALTER TABLE agreements ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "agreements_select_participant" ON agreements;
CREATE POLICY "agreements_select_participant" ON agreements FOR SELECT TO authenticated
  USING (auth.uid() = entrepreneur_id OR auth.uid() = investor_id);

DROP POLICY IF EXISTS "agreements_insert_participant" ON agreements;
CREATE POLICY "agreements_insert_participant" ON agreements FOR INSERT TO authenticated
  WITH CHECK (auth.uid() = entrepreneur_id OR auth.uid() = investor_id);

DROP POLICY IF EXISTS "agreements_update_participant" ON agreements;
CREATE POLICY "agreements_update_participant" ON agreements FOR UPDATE TO authenticated
  USING (auth.uid() = entrepreneur_id OR auth.uid() = investor_id)
  WITH CHECK (auth.uid() = entrepreneur_id OR auth.uid() = investor_id);

-- Avant : n'importe quelle partie pouvait écrire entrepreneur_signed = true ET
-- investor_signed = true, changer le montant (terms) ou le hash.
-- Désormais un client peut seulement :
--   • créer l'accord vierge d'un match dont il fait partie ;
--   • passer SA PROPRE signature de false à true.
-- Tout le reste (type, terms, hash, date) est réservé à l'API (service role).
CREATE OR REPLACE FUNCTION public.im_agreements_guard()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_flag text;
  v_uid uuid := auth.uid();
BEGIN
  IF NOT public.im_is_client() THEN RETURN NEW; END IF;

  IF TG_OP = 'INSERT' THEN
    IF NOT EXISTS (
      SELECT 1 FROM matches m
      WHERE m.id = NEW.match_id
        AND LEAST(m.user1_id, m.user2_id) = LEAST(NEW.entrepreneur_id, NEW.investor_id)
        AND GREATEST(m.user1_id, m.user2_id) = GREATEST(NEW.entrepreneur_id, NEW.investor_id)
    ) THEN
      RAISE EXCEPTION 'Accord sans match correspondant.' USING ERRCODE = 'check_violation';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM profiles WHERE id = NEW.entrepreneur_id AND user_type = 'entrepreneur')
       OR NOT EXISTS (SELECT 1 FROM profiles WHERE id = NEW.investor_id AND user_type = 'investisseur') THEN
      RAISE EXCEPTION 'Rôles de l''accord invalides.' USING ERRCODE = 'check_violation';
    END IF;
    NEW.type := 'nda';
    NEW.terms := '{}'::jsonb;
    NEW.entrepreneur_signed := false;
    NEW.investor_signed := false;
    NEW.agreement_hash := NULL;
    NEW.signed_at := NULL;
    RETURN NEW;
  END IF;

  -- UPDATE
  IF v_uid = OLD.entrepreneur_id THEN v_flag := 'entrepreneur_signed';
  ELSIF v_uid = OLD.investor_id THEN v_flag := 'investor_signed';
  ELSE RAISE EXCEPTION 'Accès refusé.' USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF (to_jsonb(NEW) - v_flag) IS DISTINCT FROM (to_jsonb(OLD) - v_flag) THEN
    RAISE EXCEPTION 'Seule votre propre signature peut être modifiée.' USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- Seule transition permise : → true. NULL est refusé aussi, car deux
  -- signatures NULL + une date signifient « ancien accord signé des deux côtés ».
  IF (to_jsonb(NEW) -> v_flag) IS DISTINCT FROM (to_jsonb(OLD) -> v_flag)
     AND (to_jsonb(NEW) ->> v_flag)::boolean IS NOT TRUE THEN
    RAISE EXCEPTION 'Une signature ne peut pas être retirée.' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS im_agreements_guard ON agreements;
CREATE TRIGGER im_agreements_guard BEFORE INSERT OR UPDATE ON agreements
  FOR EACH ROW EXECUTE FUNCTION public.im_agreements_guard();

-- ─────────────────────────────────────────
-- 7. MESSAGES
-- ─────────────────────────────────────────
ALTER TABLE messages ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "messages_select_participant" ON messages;
CREATE POLICY "messages_select_participant" ON messages FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM matches m
      WHERE m.id = match_id AND (m.user1_id = auth.uid() OR m.user2_id = auth.uid())
    )
  );

-- Avant : on pouvait écrire sans avoir signé l'accord (le verrou n'existait
-- que dans l'interface). Désormais : participant + accord signé des deux côtés
-- + message de 1 à 2000 caractères.
DROP POLICY IF EXISTS "messages_insert_own" ON messages;
DROP POLICY IF EXISTS "messages_insert_signed" ON messages;
CREATE POLICY "messages_insert_signed" ON messages FOR INSERT TO authenticated
  WITH CHECK (
    auth.uid() = sender_id
    AND char_length(btrim(content)) BETWEEN 1 AND 2000
    AND EXISTS (
      SELECT 1 FROM matches m
      WHERE m.id = match_id AND (m.user1_id = auth.uid() OR m.user2_id = auth.uid())
    )
    AND public.im_match_unlocked(match_id)
  );

-- ─────────────────────────────────────────
-- 8. TEMPS RÉEL
-- Les notifications (nouveau match, like, signature, message) passent par
-- Supabase Realtime : les tables doivent être dans la publication.
-- ─────────────────────────────────────────
DO $$
DECLARE t text;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
    FOREACH t IN ARRAY ARRAY['matches', 'swipes', 'agreements', 'messages'] LOOP
      IF NOT EXISTS (
        SELECT 1 FROM pg_publication_tables
        WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = t
      ) THEN
        EXECUTE format('ALTER PUBLICATION supabase_realtime ADD TABLE public.%I', t);
      END IF;
    END LOOP;
  END IF;
END $$;

COMMIT;

-- ─────────────────────────────────────────
-- NOTES
-- ─────────────────────────────────────────
-- • Vérification après exécution : voir docs/CORRECTIONS.md, section
--   « Vérifier la base ».
-- • La limite de 3 likes reçus visibles pour les comptes gratuits reste une
--   limite d'affichage : la policy swipes_select_received permet techniquement
--   à un compte gratuit de lister tous ses likes reçus via l'API.
