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
