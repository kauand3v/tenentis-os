#!/bin/sh
# PgBouncer for LOCAL DEVELOPMENT AND TESTS (docker compose --profile pgbouncer).
#
# Transaction pooling in front of one PostgreSQL server. Clients authenticate
# with SCRAM using the server's own role secrets, looked up through auth_query
# by the auth user. Here the auth user is the local superuser for simplicity;
# in production use a dedicated, minimal role and a SECURITY DEFINER lookup
# function (see docs/pgbouncer.md).
set -eu

: "${PGBOUNCER_UPSTREAM_HOST:?PGBOUNCER_UPSTREAM_HOST is required}"
: "${PGBOUNCER_AUTH_PASSWORD:?PGBOUNCER_AUTH_PASSWORD is required}"

CONF_DIR=/tmp/pgbouncer
mkdir -p "$CONF_DIR"
umask 077

cat > "$CONF_DIR/pgbouncer.ini" <<EOF
[databases]
* = host=${PGBOUNCER_UPSTREAM_HOST} port=5432

[pgbouncer]
listen_addr = 0.0.0.0
listen_port = 6432
auth_type = scram-sha-256
auth_file = ${CONF_DIR}/userlist.txt
auth_user = postgres
auth_query = SELECT usename, passwd FROM pg_shadow WHERE usename = \$1
pool_mode = transaction
max_client_conn = 200
default_pool_size = 10
; Tenentis sends no custom startup parameters; nothing to ignore.
ignore_startup_parameters =
server_reset_query =
admin_users = postgres
EOF

printf '"postgres" "%s"\n' "$PGBOUNCER_AUTH_PASSWORD" > "$CONF_DIR/userlist.txt"

exec /usr/bin/pgbouncer "$CONF_DIR/pgbouncer.ini"
