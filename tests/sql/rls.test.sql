-- Assertions on supabase-rls.sql. Run by tests/sql/run.sh against a
-- throwaway database. Any failed assertion raises and stops the script.
\set ON_ERROR_STOP on
\set QUIET on
\pset tuples_only on
\pset format unaligned

CREATE SCHEMA IF NOT EXISTS t;
GRANT USAGE ON SCHEMA t TO authenticated, anon, service_role;

CREATE OR REPLACE FUNCTION t.ok(cond boolean, label text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF cond IS NOT TRUE THEN RAISE EXCEPTION 'FAIL: %', label; END IF;
  RAISE NOTICE 'ok - %', label;
END $$;

-- Runs a statement that must fail with an error whose message matches pattern.
CREATE OR REPLACE FUNCTION t.throws(stmt text, pattern text, label text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  BEGIN
    EXECUTE stmt;
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM ~* pattern THEN RAISE NOTICE 'ok - %', label; RETURN; END IF;
    RAISE EXCEPTION 'FAIL: % (unexpected error: %)', label, SQLERRM;
  END;
  RAISE EXCEPTION 'FAIL: % (no error raised)', label;
END $$;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA t TO authenticated, anon, service_role;

CREATE OR REPLACE FUNCTION t.as_user(uid text) RETURNS void LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claim.sub', uid, false);
$$;
GRANT EXECUTE ON FUNCTION t.as_user(text) TO authenticated, anon, service_role;

\set E1 '''00000000-0000-0000-0000-0000000000e1'''
\set E2 '''00000000-0000-0000-0000-0000000000e2'''
\set A1 '''00000000-0000-0000-0000-0000000000a1'''
\set A2 '''00000000-0000-0000-0000-0000000000a2'''

-- ── 1. Clean-up of legacy duplicates ──
SELECT t.ok((SELECT count(*) FROM swipes WHERE swiper_id = :E1 AND swiped_id = :A1) = 1, 'duplicate swipes collapsed');
SELECT t.ok((SELECT action FROM swipes WHERE swiper_id = :E1 AND swiped_id = :A1) = 'like', 'most recent swipe kept');
SELECT t.ok((SELECT count(*) FROM matches WHERE LEAST(user1_id,user2_id) = LEAST(:E1::uuid, :A2::uuid) AND GREATEST(user1_id,user2_id) = GREATEST(:E1::uuid, :A2::uuid)) = 1, 'duplicate matches collapsed');
SELECT t.ok((SELECT count(*) FROM messages) = 2, 'messages of the removed duplicate kept');
SELECT t.ok((SELECT count(DISTINCT match_id) FROM messages) = 1, 'messages re-attached to the kept match');
SELECT t.ok((SELECT count(*) FROM agreements WHERE entrepreneur_id = :E1 AND investor_id = :A2) = 1, 'one agreement per match');
SELECT t.ok((SELECT count(*) FROM matches WHERE user1_id = '00000000-0000-0000-0000-0000000000a3' AND user2_id = '00000000-0000-0000-0000-0000000000e3') = 1,
  'likes already mutual before the script get one match, even after two runs');
SELECT t.ok((SELECT count(*) FROM agreements WHERE entrepreneur_id = '00000000-0000-0000-0000-0000000000e3' AND investor_id = '00000000-0000-0000-0000-0000000000a3') = 1,
  'the caught-up match gets its agreement');
SELECT t.ok((SELECT entrepreneur_signed IS FALSE AND investor_signed IS FALSE FROM agreements LIMIT 1), 'new signature columns default to false');

-- ── 2. Profiles: Premium and role can't be self-assigned ──
SET ROLE authenticated;
SELECT t.as_user(:E1);
UPDATE profiles SET is_premium = true, premium_plan = 'entrepreneur', user_type = 'investisseur', name = 'Nouveau nom' WHERE id = :E1;
RESET ROLE;
SELECT t.ok((SELECT is_premium IS NOT TRUE AND premium_plan IS NULL AND user_type = 'entrepreneur' AND name = 'Nouveau nom' FROM profiles WHERE id = :E1),
  'client update keeps is_premium/premium_plan/user_type, applies other fields');

SET ROLE authenticated;
SELECT t.as_user('00000000-0000-0000-0000-0000000000f1');
INSERT INTO profiles (id, name, user_type, is_premium) VALUES ('00000000-0000-0000-0000-0000000000f1', 'Nouveau', 'entrepreneur', true);
SELECT t.throws($$INSERT INTO profiles (id, name, user_type) VALUES ('00000000-0000-0000-0000-0000000000f2', 'X', 'admin')$$, 'row-level security|Type de profil', 'invalid user_type refused');
RESET ROLE;
SELECT t.ok((SELECT is_premium IS FALSE FROM profiles WHERE id = '00000000-0000-0000-0000-0000000000f1'), 'client insert cannot start as Premium');

SET ROLE service_role;
UPDATE profiles SET is_premium = true WHERE id = '00000000-0000-0000-0000-0000000000f1';
RESET ROLE;
SELECT t.ok((SELECT is_premium FROM profiles WHERE id = '00000000-0000-0000-0000-0000000000f1'), 'service role (Stripe webhook) can grant Premium');

-- ── 2b. Investor verification: only the server can grant it ──
SELECT t.ok((SELECT bool_and(verification_status = 'pending' AND verified_at IS NULL) FROM profiles), 'nobody is verified after the migration');
SET ROLE authenticated;
SELECT t.as_user(:A1);
UPDATE profiles SET verification_status = 'verified', verified_at = now(), location = 'Paris' WHERE id = :A1;
RESET ROLE;
SELECT t.ok((SELECT verification_status = 'pending' AND verified_at IS NULL AND location = 'Paris' FROM profiles WHERE id = :A1),
  'investor cannot verify themselves by update');
SET ROLE authenticated;
SELECT t.as_user('00000000-0000-0000-0000-0000000000f3');
INSERT INTO profiles (id, name, user_type, verification_status, verified_at)
  VALUES ('00000000-0000-0000-0000-0000000000f3', 'Faux', 'investisseur', 'verified', now());
INSERT INTO profiles (id, name, user_type, verification_status)
  VALUES ('00000000-0000-0000-0000-0000000000f3', 'Faux', 'investisseur', 'verified')
  ON CONFLICT (id) DO UPDATE SET verification_status = excluded.verification_status, verified_at = now();
RESET ROLE;
SELECT t.ok((SELECT verification_status = 'pending' AND verified_at IS NULL FROM profiles WHERE id = '00000000-0000-0000-0000-0000000000f3'),
  'investor cannot verify themselves by insert or upsert');
SET ROLE authenticated;
SELECT t.as_user(:A2);
UPDATE profiles SET verification_status = 'verified' WHERE id = :A1;
RESET ROLE;
SELECT t.ok((SELECT verification_status FROM profiles WHERE id = :A1) = 'pending', 'investor cannot verify someone else');

SET ROLE service_role;
UPDATE profiles SET verification_status = 'verified', verified_at = now() WHERE id = :A1;
SELECT t.throws($$UPDATE profiles SET verification_status = 'verified' WHERE id = '00000000-0000-0000-0000-0000000000e1'$$, 'im_profiles_verification_check', 'an entrepreneur can never be verified');
SELECT t.throws($$UPDATE profiles SET verification_status = 'autre' WHERE id = '00000000-0000-0000-0000-0000000000a1'$$, 'im_profiles_verification_check', 'unknown status refused');
RESET ROLE;
SELECT t.ok((SELECT verification_status FROM profiles WHERE id = :A1) = 'verified', 'service role (admin API) can verify an investor');

SET ROLE authenticated;
SELECT t.as_user(:A1);
UPDATE profiles SET bio = 'Nouvelle bio', location = 'Lyon' WHERE id = :A1;
SELECT t.ok((SELECT verification_status = 'verified' AND verified_at IS NOT NULL FROM profiles WHERE id = :A1), 'editing bio or location keeps the badge');
RESET ROLE;
-- Each reviewed field, changed alone, sends the investor back to pending
DO $$
DECLARE col text;
BEGIN
  FOREACH col IN ARRAY ARRAY['name', 'investor_type', 'ticket_min', 'ticket_max'] LOOP
    UPDATE profiles SET verification_status = 'verified', verified_at = now() WHERE id = '00000000-0000-0000-0000-0000000000a1';
    PERFORM set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000a1', false);
    SET LOCAL ROLE authenticated;
    EXECUTE format('UPDATE profiles SET %I = %L, verification_status = %L WHERE id = auth.uid()', col, 'modifié', 'verified');
    RESET ROLE;
    PERFORM t.ok((SELECT verification_status = 'pending' AND verified_at IS NULL FROM profiles WHERE id = '00000000-0000-0000-0000-0000000000a1'),
      'changing ' || col || ' removes the badge');
  END LOOP;
END $$;
SELECT t.as_user('');

-- ── 3. Swipes: mutual like creates match + blank agreement ──
SET ROLE authenticated;
SELECT t.as_user(:A1);
SELECT t.ok((SELECT count(*) FROM swipes WHERE swiped_id = :A1) = 1, 'likes received are visible to the person liked');
INSERT INTO swipes (swiper_id, swiped_id, action) VALUES (:A1, :E1, 'like');
SELECT t.ok((SELECT count(*) FROM matches WHERE LEAST(user1_id,user2_id) = LEAST(:E1::uuid, :A1::uuid) AND GREATEST(user1_id,user2_id) = GREATEST(:E1::uuid, :A1::uuid)) = 1,
  'mutual like creates the match');
SELECT t.ok((SELECT count(*) FROM agreements a JOIN matches m ON m.id = a.match_id
             WHERE a.entrepreneur_id = :E1 AND a.investor_id = :A1 AND NOT a.entrepreneur_signed AND NOT a.investor_signed) = 1,
  'match gets an unsigned NDA with correct roles');
SELECT t.throws($$INSERT INTO swipes (swiper_id, swiped_id, action) VALUES ('00000000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-0000000000a1', 'like')$$, 'soi-même', 'self swipe refused');
SELECT t.throws($$INSERT INTO swipes (swiper_id, swiped_id, action) VALUES ('00000000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-0000000000e2', 'love')$$, 'invalide', 'unknown action refused');
SELECT t.throws($$INSERT INTO swipes (swiper_id, swiped_id, action) VALUES ('00000000-0000-0000-0000-0000000000e2', '00000000-0000-0000-0000-0000000000a1', 'like')$$, 'row-level security', 'cannot swipe on behalf of someone else');
-- Re-swipe via upsert (the app's code path) works and does not duplicate
INSERT INTO swipes (swiper_id, swiped_id, action) VALUES (:A1, :E2, 'pass')
  ON CONFLICT (swiper_id, swiped_id) DO UPDATE SET action = excluded.action;
INSERT INTO swipes (swiper_id, swiped_id, action) VALUES (:A1, :E2, 'like')
  ON CONFLICT (swiper_id, swiped_id) DO UPDATE SET action = excluded.action;
SELECT t.ok((SELECT count(*) FROM swipes WHERE swiper_id = :A1 AND swiped_id = :E2) = 1, 'upsert re-swipe keeps a single row');
RESET ROLE;

SET ROLE authenticated;
SELECT t.as_user(:E2);
SELECT t.ok((SELECT count(*) FROM swipes WHERE swiped_id = :E2) = 1, 'received like visible');
INSERT INTO swipes (swiper_id, swiped_id, action) VALUES (:E2, :A2, 'pass');
RESET ROLE;
SET ROLE authenticated;
SELECT t.as_user(:A2);
SELECT t.ok((SELECT count(*) FROM swipes WHERE swiped_id = :A2) = 0, 'received passes stay invisible');
RESET ROLE;

-- ── 4. Matches: no match without a mutual like ──
SET ROLE authenticated;
SELECT t.as_user(:E2);
SELECT t.throws($$INSERT INTO matches (user1_id, user2_id) VALUES ('00000000-0000-0000-0000-0000000000a2', '00000000-0000-0000-0000-0000000000e2')$$, 'row-level security', 'client cannot force a match');
RESET ROLE;

-- ── 5a. Agreements: a third party gets nothing ──
SELECT id AS agr, match_id AS mat FROM agreements WHERE entrepreneur_id = :E1 AND investor_id = :A1 \gset
CREATE TEMP TABLE before_attack AS SELECT * FROM agreements;

SET ROLE authenticated;
SELECT t.as_user(:E2);
SELECT t.ok((SELECT count(*) FROM agreements WHERE id = :'agr') = 0, 'outsider cannot read the agreement');
SELECT t.ok((SELECT count(*) FROM matches WHERE id = :'mat') = 0, 'outsider cannot read the match');
UPDATE agreements SET entrepreneur_signed = true;
UPDATE agreements SET investor_signed = true WHERE id = :'agr';
DELETE FROM agreements;
SELECT t.throws(format($$INSERT INTO agreements (match_id, entrepreneur_id, investor_id) VALUES (%L, %L, %L)$$, :'mat', :E2, :A1),
  'sans match', 'outsider cannot attach an agreement to someone else''s match');
SELECT t.ok(NOT im_mutual_like(:E1, :A1), 'outsider cannot learn who liked whom');
RESET ROLE;

SET ROLE anon;
SELECT t.as_user('');
SELECT t.ok((SELECT count(*) FROM agreements) = 0, 'anonymous visitor cannot read agreements');
UPDATE agreements SET entrepreneur_signed = true, investor_signed = true;
DELETE FROM agreements;
SELECT t.throws(format($$SELECT im_match_unlocked(%L)$$, :'mat'), 'permission denied', 'anonymous visitor cannot query the signature state');
SELECT t.throws(format($$SELECT im_mutual_like(%L, %L)$$, :E1, :A1), 'permission denied', 'anonymous visitor cannot query likes');
RESET ROLE;
SELECT t.ok(NOT EXISTS ((TABLE agreements EXCEPT TABLE before_attack) UNION ALL (TABLE before_attack EXCEPT TABLE agreements)),
  'agreements are untouched after outsider and anonymous attacks');

-- The investor cannot sign for the entrepreneur either, nor delete the agreement
SET ROLE authenticated;
SELECT t.as_user(:A1);
SELECT t.throws(format($$UPDATE agreements SET entrepreneur_signed = true WHERE id = %L$$, :'agr'),
  'propre signature', 'investor cannot sign for the entrepreneur');
SELECT t.throws(format($$UPDATE agreements SET investor_signed = NULL WHERE id = %L$$, :'agr'),
  'retirée', 'signature cannot be set to NULL (legacy "signed" state)');
SELECT t.throws(format($$UPDATE agreements SET entrepreneur_id = %L WHERE id = %L$$, :A1, :'agr'),
  'propre signature', 'cannot swap the parties');
DELETE FROM agreements WHERE id = :'agr';
SELECT t.ok((SELECT count(*) FROM agreements WHERE id = :'agr') = 1, 'a party cannot delete the agreement');
RESET ROLE;

-- ── 5b. Agreements: only your own signature ──
SET ROLE authenticated;
SELECT t.as_user(:E1);
SELECT t.throws($$UPDATE agreements SET entrepreneur_signed = true, investor_signed = true WHERE entrepreneur_id = '00000000-0000-0000-0000-0000000000e1' AND investor_id = '00000000-0000-0000-0000-0000000000a1'$$,
  'propre signature', 'cannot sign for the other party');
SELECT t.throws($$UPDATE agreements SET terms = '{"amount":"1"}' WHERE entrepreneur_id = '00000000-0000-0000-0000-0000000000e1' AND investor_id = '00000000-0000-0000-0000-0000000000a1'$$,
  'propre signature', 'cannot change terms');
SELECT t.throws($$UPDATE agreements SET agreement_hash = 'x', signed_at = now() WHERE entrepreneur_id = '00000000-0000-0000-0000-0000000000e1' AND investor_id = '00000000-0000-0000-0000-0000000000a1'$$,
  'propre signature', 'cannot forge hash / signature date');
SELECT t.throws($$INSERT INTO messages (match_id, sender_id, content) SELECT match_id, '00000000-0000-0000-0000-0000000000e1', 'avant signature' FROM agreements WHERE investor_id = '00000000-0000-0000-0000-0000000000a1'$$,
  'row-level security', 'no message before both signatures');
UPDATE agreements SET entrepreneur_signed = true WHERE entrepreneur_id = :E1 AND investor_id = :A1;
SELECT t.ok((SELECT entrepreneur_signed AND NOT investor_signed FROM agreements WHERE entrepreneur_id = :E1 AND investor_id = :A1), 'party can sign, for itself only');
SELECT t.throws($$UPDATE agreements SET entrepreneur_signed = false WHERE entrepreneur_id = '00000000-0000-0000-0000-0000000000e1' AND investor_id = '00000000-0000-0000-0000-0000000000a1'$$,
  'retirée', 'signature cannot be withdrawn');
SELECT t.throws($$INSERT INTO messages (match_id, sender_id, content) SELECT match_id, '00000000-0000-0000-0000-0000000000e1', 'une seule signature' FROM agreements WHERE investor_id = '00000000-0000-0000-0000-0000000000a1'$$,
  'row-level security', 'no message with a single signature');
RESET ROLE;

SET ROLE authenticated;
SELECT t.as_user(:A1);
UPDATE agreements SET investor_signed = true WHERE entrepreneur_id = :E1 AND investor_id = :A1;
INSERT INTO messages (match_id, sender_id, content) SELECT match_id, :A1, 'Bonjour !' FROM agreements WHERE entrepreneur_id = :E1 AND investor_id = :A1;
SELECT t.ok((SELECT count(*) FROM messages WHERE sender_id = :A1 AND content = 'Bonjour !') = 1, 'message allowed once both signed');
SELECT t.throws(format($$INSERT INTO messages (match_id, sender_id, content) SELECT match_id, %L, repeat('x', 2001) FROM agreements WHERE investor_id = %L$$, :A1, :A1),
  'row-level security', 'message over 2000 characters refused');
SELECT t.throws(format($$INSERT INTO messages (match_id, sender_id, content) SELECT match_id, %L, '   ' FROM agreements WHERE investor_id = %L$$, :A1, :A1),
  'row-level security', 'blank message refused');
SELECT t.throws(format($$INSERT INTO messages (match_id, sender_id, content) SELECT match_id, %L, 'usurpation' FROM agreements WHERE investor_id = %L$$, :E1, :A1),
  'row-level security', 'cannot send as the other party');
RESET ROLE;

SET ROLE authenticated;
SELECT t.as_user(:E2);
SELECT t.ok(NOT im_match_unlocked(:'mat'), 'outsider cannot learn that the agreement is signed');
SELECT t.throws(format($$INSERT INTO messages (match_id, sender_id, content) VALUES (%L, %L, 'intrus')$$, :'mat', :E2),
  'row-level security', 'outsider cannot write in the chat');
SELECT t.as_user(:A1);
SELECT t.ok(im_match_unlocked(:'mat'), 'a party still sees its agreement as signed');
RESET ROLE;

-- Declared amount: written by the API only, read by the two parties only
SET ROLE service_role;
UPDATE agreements SET type = 'ncnda', terms = '{"amount":"400 000 €","amount_eur":400000,"commission_eur":12000}'
 WHERE entrepreneur_id = :E1 AND investor_id = :A1;
RESET ROLE;
SET ROLE authenticated;
SELECT t.as_user(:A1);
SELECT t.ok((SELECT terms->>'amount_eur' FROM agreements WHERE entrepreneur_id = :E1 AND investor_id = :A1) = '400000', 'party reads the declared amount');
SELECT t.throws($$UPDATE agreements SET terms = jsonb_set(terms, '{amount_eur}', '1') WHERE investor_id = '00000000-0000-0000-0000-0000000000a1'$$,
  'propre signature', 'party cannot rewrite the declared amount');
SELECT t.as_user(:E2);
SELECT t.ok((SELECT count(*) FROM agreements WHERE entrepreneur_id = :E1 AND investor_id = :A1) = 0, 'outsider cannot read the declared amount');
UPDATE agreements SET terms = '{"amount":"1"}' WHERE entrepreneur_id = :E1 AND investor_id = :A1;
RESET ROLE;
SELECT t.ok((SELECT terms->>'amount_eur' FROM agreements WHERE entrepreneur_id = :E1 AND investor_id = :A1) = '400000', 'outsider cannot declare an amount');

-- Client-created agreement (fallback path) is always blank
SET ROLE authenticated;
SELECT t.as_user(:E1);
SELECT t.throws($$INSERT INTO agreements (match_id, entrepreneur_id, investor_id) VALUES (gen_random_uuid(), '00000000-0000-0000-0000-0000000000e1', '00000000-0000-0000-0000-0000000000a2')$$,
  'sans match', 'agreement without a match refused');
RESET ROLE;
DELETE FROM agreements WHERE entrepreneur_id = :E1 AND investor_id = :A2;
SET ROLE authenticated;
SELECT t.as_user(:E1);
INSERT INTO agreements (match_id, entrepreneur_id, investor_id, entrepreneur_signed, investor_signed, agreement_hash, type, terms)
  SELECT id, :E1, :A2, true, true, 'forged', 'ncnda', '{"amount":"1"}' FROM matches
  WHERE LEAST(user1_id,user2_id) = LEAST(:E1::uuid, :A2::uuid) AND GREATEST(user1_id,user2_id) = GREATEST(:E1::uuid, :A2::uuid);
SELECT t.ok((SELECT NOT entrepreneur_signed AND NOT investor_signed AND agreement_hash IS NULL AND type = 'nda' AND terms = '{}'::jsonb
             FROM agreements WHERE entrepreneur_id = :E1 AND investor_id = :A2), 'client-inserted agreement is forced blank');
RESET ROLE;

-- ── 6. Daily quota for free accounts ──
SET ROLE authenticated;
SELECT t.as_user(:E2);
-- E2 already has 0 likes today; like 10 of the generated investors
INSERT INTO swipes (swiper_id, swiped_id, action)
  SELECT :E2, ('00000000-0000-0000-0001-' || lpad(g::text, 12, '0'))::uuid, 'like' FROM generate_series(1, 10) g;
SELECT t.throws($$INSERT INTO swipes (swiper_id, swiped_id, action) VALUES ('00000000-0000-0000-0000-0000000000e2', '00000000-0000-0000-0001-000000000011', 'like')$$,
  'SWIPE_LIMIT_REACHED', '11th like of the day refused for free account');
SELECT t.throws($$INSERT INTO swipes (swiper_id, swiped_id, action) VALUES ('00000000-0000-0000-0000-0000000000e2', '00000000-0000-0000-0001-000000000011', 'super')$$,
  'SWIPE_LIMIT_REACHED', 'super like counts in the quota');
INSERT INTO swipes (swiper_id, swiped_id, action) VALUES (:E2, '00000000-0000-0000-0001-000000000011', 'pass');
SELECT t.ok(true, 'passes are never limited');
SELECT t.throws($$UPDATE swipes SET action = 'like' WHERE swiper_id = '00000000-0000-0000-0000-0000000000e2' AND swiped_id = '00000000-0000-0000-0001-000000000011'$$,
  'SWIPE_LIMIT_REACHED', 'turning a pass into a like counts in the quota');
RESET ROLE;
UPDATE profiles SET is_premium = true WHERE id = :E2;
SET ROLE authenticated;
SELECT t.as_user(:E2);
INSERT INTO swipes (swiper_id, swiped_id, action) VALUES (:E2, '00000000-0000-0000-0001-000000000012', 'like');
SELECT t.ok(true, 'Premium account is not limited');
RESET ROLE;

-- ── 7. Two fictitious accounts, step by step ──
\set ALICE '''00000000-0000-0000-0000-0000000000e4'''
\set BASILE '''00000000-0000-0000-0000-0000000000a4'''
INSERT INTO profiles (id, name, user_type) VALUES (:ALICE, 'Alice (test)', 'entrepreneur'), (:BASILE, 'Basile (test)', 'investisseur');

SET ROLE authenticated;
SELECT t.as_user(:ALICE);
INSERT INTO swipes (swiper_id, swiped_id, action) VALUES (:ALICE, :BASILE, 'like')
  ON CONFLICT (swiper_id, swiped_id) DO UPDATE SET action = excluded.action;
SELECT t.ok((SELECT count(*) FROM matches) = 0, 'one-way like: no match for Alice');
SELECT t.throws(format('INSERT INTO matches (user1_id, user2_id) VALUES (%L, %L)', :BASILE, :ALICE),
  'row-level security', 'one-way like: Alice cannot create the match herself');
SELECT t.as_user(:BASILE);
SELECT t.ok((SELECT count(*) FROM matches) = 0, 'one-way like: no match for Basile');
INSERT INTO swipes (swiper_id, swiped_id, action) VALUES (:BASILE, :ALICE, 'pass')
  ON CONFLICT (swiper_id, swiped_id) DO UPDATE SET action = excluded.action;
SELECT t.ok((SELECT count(*) FROM matches) = 0, 'like + pass: no match');
INSERT INTO swipes (swiper_id, swiped_id, action) VALUES (:BASILE, :ALICE, 'super')
  ON CONFLICT (swiper_id, swiped_id) DO UPDATE SET action = excluded.action;
SELECT t.ok((SELECT count(*) FROM matches) = 1, 'mutual like: Basile sees exactly one match');
SELECT id AS basile_match FROM matches \gset
SELECT t.as_user(:ALICE);
SELECT t.ok((SELECT count(*) FROM matches) = 1, 'mutual like: Alice sees exactly one match');
SELECT t.ok((SELECT id FROM matches) = :'basile_match', 'both see the same match');
-- Liking again, or the app's fallback insert, never adds a second one
INSERT INTO swipes (swiper_id, swiped_id, action) VALUES (:ALICE, :BASILE, 'super')
  ON CONFLICT (swiper_id, swiped_id) DO UPDATE SET action = excluded.action;
SELECT t.throws(format('INSERT INTO matches (user1_id, user2_id) VALUES (%L, %L)', :ALICE, :BASILE),
  'matches_pair_key', 'second match refused, even in the other order');
SELECT t.ok((SELECT count(*) FROM matches) = 1, 'still exactly one match');
SELECT t.as_user('00000000-0000-0000-0000-0000000000f1');
SELECT t.ok((SELECT count(*) FROM matches) = 0, 'a third account sees nothing');
RESET ROLE;

SELECT t.ok(true, 'ALL SQL TESTS PASSED');
