#!/usr/bin/env bash
# Failover and point-in-time recovery drill with throwaway containers.
#
#   ./scripts/recovery-drill.sh
#
# Starts its own PostgreSQL 16 primary and a streaming standby, writes through
# the tenant boundary all the time, kills the primary, promotes the standby, and
# reports what was lost and for how long writing was impossible. Then it recovers
# a base backup plus archived WAL to a moment between two writes.
#
# Needs docker, openssl and node. Touches nothing but its own containers and volumes. The
# numbers describe this machine and a tiny database; they are not an RPO or RTO.
set -euo pipefail
cd "$(dirname "$0")/.."

id="tenentis-drill-$(od -An -N4 -tx1 /dev/urandom | tr -d ' \n')"
image=postgres:16-alpine
password="$(openssl rand -hex 24)"
cleanup() { docker rm -f "$id-primary" "$id-standby" "$id-pitr" >/dev/null 2>&1 || true; docker volume rm "$id-standby" "$id-base" "$id-wal" >/dev/null 2>&1 || true; docker network rm "$id" >/dev/null 2>&1 || true; }
trap cleanup EXIT
sql() { docker exec -i -u postgres "$1" psql -qXAt -v ON_ERROR_STOP=1 -c "$2"; }
ready() { for _ in $(seq 60); do docker exec "$1" pg_isready -qU postgres -h 127.0.0.1 && return; sleep 0.5; done; docker logs "$1" | tail -20; exit 1; }
port() { docker port "$1" 5432/tcp | head -1 | sed 's/.*://'; }

echo "1. primary with WAL archive, base backup, streaming standby"
docker network create "$id" >/dev/null
for v in standby base wal; do docker volume create "$id-$v" >/dev/null; done
docker run --rm -v "$id-standby:/s" -v "$id-base:/b" -v "$id-wal:/w" "$image" sh -c 'chown postgres /s /b /w && chmod 700 /s /b /w'
docker run -d --name "$id-primary" --network "$id" -p 127.0.0.1::5432 -e POSTGRES_PASSWORD="$password" -v "$id-standby:/standby" -v "$id-base:/base" -v "$id-wal:/wal" "$image" \
  -c wal_level=replica -c archive_mode=on -c "archive_command=test ! -f /wal/%f && cp %p /wal/%f" -c archive_timeout=5 >/dev/null
ready "$id-primary"
docker exec "$id-primary" sh -c "echo 'host replication postgres samenet scram-sha-256' >> /var/lib/postgresql/data/pg_hba.conf"
sql "$id-primary" "SELECT pg_reload_conf()" >/dev/null
docker exec -u postgres "$id-primary" sh -c "pg_basebackup -D /standby -c fast -X stream -d 'host=/var/run/postgresql user=postgres'"
docker run --rm -u postgres -v "$id-standby:/var/lib/postgresql/data" "$image" sh -c "touch /var/lib/postgresql/data/standby.signal; echo \"primary_conninfo = 'host=$id-primary user=postgres password=$password'\" >> /var/lib/postgresql/data/postgresql.auto.conf"
docker run -d --name "$id-standby" --network "$id" -p 127.0.0.1::5432 -v "$id-standby:/var/lib/postgresql/data" "$image" -c archive_mode=off >/dev/null
ready "$id-standby"

export DRILL_PASSWORD="$password" DRILL_PRIMARY_PORT="$(port "$id-primary")" DRILL_STANDBY_PORT="$(port "$id-standby")" DRILL_ID="$id"
node scripts/recovery-drill.ts prepare
docker exec -u postgres "$id-primary" sh -c "pg_basebackup -D /base -c fast -X none -d 'host=/var/run/postgresql user=postgres'" 2>/dev/null
node scripts/recovery-drill.ts pitr-writes
target="$(sql "$id-primary" "SELECT value FROM public.drill WHERE key = 'target'")"
sql "$id-primary" "SELECT pg_switch_wal()" >/dev/null
for _ in $(seq 30); do [ "$(sql "$id-primary" "SELECT count(*) FROM pg_stat_archiver WHERE last_archived_wal IS NOT NULL AND last_archived_time > (SELECT value FROM public.drill WHERE key = 'after')::timestamptz")" = 1 ] && break; sleep 0.5; done

echo "2. failover while writing"
node scripts/recovery-drill.ts failover

echo "3. recovery to $target, between two writes"
docker run --rm -u postgres -v "$id-base:/var/lib/postgresql/data" "$image" sh -c "touch /var/lib/postgresql/data/recovery.signal"
docker run -d --name "$id-pitr" --network "$id" -p 127.0.0.1::5432 -v "$id-base:/var/lib/postgresql/data" -v "$id-wal:/wal:ro" "$image" \
  -c "restore_command=cp /wal/%f %p" -c "recovery_target_time=$target" -c recovery_target_action=promote -c archive_mode=off >/dev/null
for _ in $(seq 60); do [ "$(sql "$id-pitr" 'SELECT pg_is_in_recovery()' 2>/dev/null)" = f ] && break; sleep 0.5; done
DRILL_PITR_PORT="$(port "$id-pitr")" node scripts/recovery-drill.ts verify-pitr
echo "drill passed"
