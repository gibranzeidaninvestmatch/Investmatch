-- Data as it could exist before the migration: duplicates everywhere.
INSERT INTO profiles (id, name, user_type) VALUES
  ('00000000-0000-0000-0000-0000000000e1', 'Entrepreneur 1', 'entrepreneur'),
  ('00000000-0000-0000-0000-0000000000e2', 'Entrepreneur 2', 'entrepreneur'),
  ('00000000-0000-0000-0000-0000000000a1', 'Investisseur 1', 'investisseur'),
  ('00000000-0000-0000-0000-0000000000a2', 'Investisseur 2', 'investisseur');
INSERT INTO profiles (id, name, user_type)
  SELECT ('00000000-0000-0000-0001-' || lpad(g::text, 12, '0'))::uuid, 'Inv ' || g, 'investisseur'
  FROM generate_series(1, 12) g;

-- Duplicate swipes (upsert without a unique constraint)
INSERT INTO swipes (swiper_id, swiped_id, action, created_at) VALUES
  ('00000000-0000-0000-0000-0000000000e1', '00000000-0000-0000-0000-0000000000a1', 'pass', now() - interval '2 days'),
  ('00000000-0000-0000-0000-0000000000e1', '00000000-0000-0000-0000-0000000000a1', 'like', now() - interval '1 day');

-- Same pair matched twice, in both orders, each with messages / agreements
INSERT INTO matches (id, user1_id, user2_id, created_at) VALUES
  ('10000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-0000000000e1', '00000000-0000-0000-0000-0000000000a2', now() - interval '3 days'),
  ('10000000-0000-0000-0000-000000000002', '00000000-0000-0000-0000-0000000000a2', '00000000-0000-0000-0000-0000000000e1', now() - interval '2 days');
INSERT INTO agreements (match_id, entrepreneur_id, investor_id) VALUES
  ('10000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-0000000000e1', '00000000-0000-0000-0000-0000000000a2'),
  ('10000000-0000-0000-0000-000000000002', '00000000-0000-0000-0000-0000000000e1', '00000000-0000-0000-0000-0000000000a2');
INSERT INTO messages (match_id, sender_id, content) VALUES
  ('10000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-0000000000e1', 'hello'),
  ('10000000-0000-0000-0000-000000000002', '00000000-0000-0000-0000-0000000000a2', 'bonjour');

-- Two people who already like each other but never got a match (old bug)
INSERT INTO profiles (id, name, user_type) VALUES
  ('00000000-0000-0000-0000-0000000000e3', 'Entrepreneur 3', 'entrepreneur'),
  ('00000000-0000-0000-0000-0000000000a3', 'Investisseur 3', 'investisseur');
INSERT INTO swipes (swiper_id, swiped_id, action) VALUES
  ('00000000-0000-0000-0000-0000000000e3', '00000000-0000-0000-0000-0000000000a3', 'like'),
  ('00000000-0000-0000-0000-0000000000a3', '00000000-0000-0000-0000-0000000000e3', 'super');
