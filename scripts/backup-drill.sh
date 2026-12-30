#!/usr/bin/env bash
# Backup and restore drill for a LOCAL Tenentis database (docs/backup-and-recovery.md).
#
#   set -a; . ./.env; set +a
#   ./scripts/backup-drill.sh
#
# Dumps the database in TENENTIS_BOOTSTRAP_DATABASE_URL, restores it under a new
# name on the same server, re-runs the bootstrap there, and checks that no row
# and no isolation guarantee was lost. The restored copy is dropped at the end.
set -euo pipefail
cd "$(dirname "$0")/.."

source_url="${TENENTIS_BOOTSTRAP_DATABASE_URL:?superuser URL of the local database is required}"
[[ "$source_url" =~ ^postgres(ql)?://[^/]*@(127\.0\.0\.1|localhost)(:[0-9]+)?/[A-Za-z0-9_]+$ ]] || { echo "refusing: the drill runs only against a local server" >&2; exit 2; }
copy="tenentis_restore_$(od -An -N6 -tx1 /dev/urandom | tr -d ' \n')"
copy_url="${source_url%/*}/$copy"
work="$(mktemp -d)"
trap 'psql -qX "$source_url" -c "DROP DATABASE IF EXISTS $copy WITH (FORCE)" >/dev/null; rm -rf "$work"' EXIT

counts() {
  psql -qXAt -v ON_ERROR_STOP=1 "$1" -c "SELECT format('SELECT %L, count(*) FROM %I.%I;', c.oid::regclass, n.nspname, c.relname)
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'tenentis' AND c.relkind = 'r' ORDER BY 1" | psql -qXAt -v ON_ERROR_STOP=1 "$1"
}
snapshot() { TENENTIS_ASSURANCE_DATABASE_URL="$1" node src/cli/assurance.ts snapshot; }

echo "1. dump"
pg_dump --format=custom --file="$work/backup.dump" "$source_url"
echo "2. restore into $copy"
psql -qX -v ON_ERROR_STOP=1 "$source_url" -c "CREATE DATABASE $copy"
# Client tools 17 and later set transaction_timeout in the first lines, which a server before 17 does not know.
pg_restore --file=- "$work/backup.dump" | sed '1,40{/^SET transaction_timeout = 0;$/d;}' | psql -qX -v ON_ERROR_STOP=1 --single-transaction "$copy_url" >/dev/null
echo "3. bootstrap (connect rights and role timeouts are not part of the dump)"
TENENTIS_BOOTSTRAP_DATABASE_URL="$copy_url" node src/cli/bootstrap.ts
echo "4. compare rows"
counts "$source_url" > "$work/rows.before"
counts "$copy_url" > "$work/rows.after"
diff "$work/rows.before" "$work/rows.after"
sed 's/^/   /' "$work/rows.after"
echo "5. compare isolation guarantees"
snapshot "$source_url" > "$work/before.json"
snapshot "$copy_url" > "$work/after.json"
node src/cli/assurance.ts compare "$work/before.json" "$work/after.json" | tail -n 3
TENENTIS_ASSURANCE_DATABASE_URL="$copy_url" node src/cli/assurance.ts analyze | tail -n 3
echo "6. operational checks"
migrator_url="${TENENTIS_MIGRATOR_DATABASE_URL:?URL of the migrator role is required}"
TENENTIS_MIGRATOR_DATABASE_URL="${migrator_url%/*}/$copy" node src/cli/check.ts
echo "drill passed"
