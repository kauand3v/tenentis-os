# PgBouncer

Tenentis works behind PgBouncer in **transaction** pooling mode. This page
lists the requirements, the configuration used, and exactly what was verified.

## Why it is safe in transaction mode

| Concern | How the core handles it |
|---|---|
| Tenant context reaching another client | Context is set only with `set_config(name, value, true)` after `BEGIN`; PostgreSQL discards it at `COMMIT`/`ROLLBACK`, before PgBouncer hands the server connection on |
| Startup parameters | Pools send none (PgBouncer rejects unknown ones such as `statement_timeout`). Timeouts are role defaults from bootstrap and are also set per transaction |
| A server connection carrying leaked session state | The core checks before each transaction. If it finds leaked context it clears it on the server (`set_config(..., false)` to empty), commits, destroys the client and fails the operation. Destroying a node-pg client alone would not close PgBouncer's server connection |
| Prepared statements | node-pg uses unnamed statements; verified with `max_prepared_statements` 0 (PgBouncer 1.22) and 200 (1.26) |
| `server_reset_query` | Not relied on (PgBouncer does not run it in transaction mode) |
| Migrations | `pg_advisory_xact_lock` is transaction-scoped, so it works through the pooler |

Statement pooling mode is **not supported**: tenant work is multi-statement
transactions.

## Configuration used

`docker/pgbouncer/entrypoint.sh` writes this for image
`edoburu/pgbouncer:v1.26.1-p0`:

```ini
[databases]
* = host=<upstream> port=5432

[pgbouncer]
listen_addr = 0.0.0.0
listen_port = 6432
pool_mode = transaction
auth_type = scram-sha-256
auth_user = postgres
auth_query = SELECT usename, passwd FROM pg_shadow WHERE usename = $1
default_pool_size = 10
ignore_startup_parameters =
server_reset_query =
```

`auth_query` lets PgBouncer authenticate the `tenentis_*` roles with their
SCRAM secrets from PostgreSQL, so their passwords are never copied into a
userlist. Only the `auth_user` password is in PgBouncer's userlist. In a real
deployment, use a dedicated low-privilege lookup role with a
`SECURITY DEFINER` lookup function instead of the superuser; that is not
provided here.

## Running it

```bash
pnpm env:init && set -a; . ./.env; set +a
docker compose --profile pgbouncer up -d --wait          # pgbouncer :64329, pgbouncer-test :64330

# Gate with runtime roles through PgBouncer
TENENTIS_TEST_POOLER_URL=postgres://127.0.0.1:64330 pnpm test:tenant

# API through PgBouncer
export TENENTIS_API_DB_HOST=pgbouncer TENENTIS_API_DB_PORT=6432
docker compose --profile app --profile pgbouncer up -d --build --wait

# Inspect
PGPASSWORD=$TENENTIS_PG_SUPERUSER_PASSWORD psql -h 127.0.0.1 -p 64329 -U postgres pgbouncer -c 'SHOW POOLS'
```

## What was verified

| Check | Result |
|---|---|
| Security gate, runtime roles through PgBouncer 1.22 (Ubuntu package, transaction mode) | 100/100 (before the OIDC tests were added) |
| Security gate through compose `pgbouncer-test` (1.26.1) | all pass, in CI job `pgbouncer` |
| `pnpm assurance gate` with `TENENTIS_ASSURANCE_POOLER_URL` (1.26.1) | 120 of 120 scenarios held, 9 of them through PgBouncer; run locally, not yet in CI |
| `SHOW CONFIG` | `pool_mode = transaction`, `max_prepared_statements = 200` on 1.26 |
| API through PgBouncer | smoke test 10/10; `SHOW POOLS` shows `tenentis_app` and `tenentis_authz` clients; CI job `docker-quickstart` |
| Bootstrap, then 4 concurrent `db:migrate` runners through PgBouncer | each migration applied exactly once; a rerun is a no-op |
| Poisoned server connection | scrubbed; the next client on the same server connection sees no tenant context (test `context-pooling`) |

Two bugs were found by this verification and fixed: pools passed timeout
startup parameters (PgBouncer refused the connection), and a poisoned server
connection stayed poisoned behind PgBouncer (every later request failed closed
with an error).

## Not verified

Session pooling mode, PgBouncer versions other than 1.22 and 1.26, other
poolers (Odyssey, PgCat, RDS Proxy, Supabase Supavisor), TLS between the
application and PgBouncer, and load or throughput.
