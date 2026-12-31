#!/usr/bin/env bash
# Runs the SQL security tests against a throwaway PostgreSQL database.
#   PGHOST / PGPORT / PGUSER must point to a server where the user may create
#   databases. The test database is dropped and recreated each run.
# Usage: npm run test:sql   (or: bash tests/sql/run.sh)
set -euo pipefail
cd "$(dirname "$0")"
DB="${IM_TEST_DB:-investmatch_rls_test}"
if ! command -v psql >/dev/null; then echo "psql introuvable : tests SQL ignorés." >&2; exit 1; fi
PGOPTIONS="-c client_min_messages=warning" psql -X -q -d postgres -c "DROP DATABASE IF EXISTS $DB" -c "CREATE DATABASE $DB" >/dev/null
run() { PGOPTIONS="-c client_min_messages=warning" psql -X -q -v ON_ERROR_STOP=1 -d "$DB" "$@"; }
run -f bootstrap.sql >/dev/null
run -f seed-legacy.sql >/dev/null
run -f legacy-rls.sql >/dev/null          # state before the fix
run -f ../../supabase-rls.sql >/dev/null  # migration
run -f ../../supabase-rls.sql >/dev/null  # must be idempotent
PGOPTIONS="-c client_min_messages=notice" psql -X -q -v ON_ERROR_STOP=1 -d "$DB" -f rls.test.sql 2>&1 \
  | sed -e 's/^psql:[^ ]* NOTICE:  //' | grep -v '^$'

# Both people like each other at the same instant: two real connections, each
# holding its transaction open so that neither sees the other's like at first.
P1=00000000-0000-0000-0000-0000000000e5
P2=00000000-0000-0000-0000-0000000000a5
run -c "INSERT INTO profiles (id, name, user_type) VALUES ('$P1', 'Simultané E', 'entrepreneur'), ('$P2', 'Simultané I', 'investisseur')"
like() { # $1 likes $2
  run >/dev/null <<SQL
BEGIN;
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '$1', true);
INSERT INTO swipes (swiper_id, swiped_id, action) VALUES ('$1', '$2', 'like');
SELECT pg_sleep(1);
COMMIT;
SQL
}
like "$P1" "$P2" & first=$!
like "$P2" "$P1" & second=$!
wait "$first"; wait "$second"
seen_by() { run -At -c "SET ROLE authenticated" -c "SET request.jwt.claim.sub = '$1'" -c "SELECT count(*) FROM matches"; }
for person in "$P1" "$P2"; do
  n=$(seen_by "$person")
  if [ "$n" != 1 ]; then echo "FAIL: simultaneous likes: $person sees $n match(es), expected 1" >&2; exit 1; fi
done
echo "ok - simultaneous likes create one match, visible to both"
