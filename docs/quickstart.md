# Quickstart: from clean clone to tenant isolation evidence

Requirements: Node.js >= 22.18 with Corepack, Docker with Compose v2.

```bash
git clone https://github.com/kauand3v/tenentis-os && cd tenentis-os
corepack enable
pnpm install --frozen-lockfile
pnpm env:init                      # .env with random local-only credentials
set -a; . ./.env; set +a
docker compose up -d --wait        # postgres :54329 (dev), postgres-test :54330 (throwaway)
```

## Path A: one-command isolation demo

```bash
pnpm demo:isolation                # add --json for machine-readable output
```

It uses `TENENTIS_DEMO_DATABASE_ADMIN_URL` (the `postgres-test` server):
creates a uniquely named database, bootstraps the four least-privilege roles
with random passwords, applies the migrations, starts the reference API on a
random local port, provisions two synthetic tenants, runs real HTTP requests
and raw SQL against them, prints one PASS/FAIL line per property with the
observed evidence, and drops the database. Exit code 0 means all 13 properties
held.

Properties shown: own-tenant reads for A and B; cross-tenant route, read,
update, delete and insert blocked; spoofed `X-Tenant-Id` headers ignored;
missing and malformed tenant context fail closed; revoked memberships rejected
on the next request; one shared pooled connection alternating tenants without
leaking context, and a connection poisoned with session-level context
scrubbed and discarded; application and authorization roles without superuser,
`BYPASSRLS`, ownership, `SET ROLE` or RLS-disabling ability.

PostgreSQL roles are cluster-wide, so disposable mode resets the passwords of
the `tenentis_*` roles on that server; use a throwaway server (`postgres-test`
is one). Non-local hosts are refused. PostgreSQL 14 or newer is required.

The full security gate (128 integration tests) is `pnpm test:tenant`.

## Path B: the reference API in containers (optionally through PgBouncer)

```bash
export TENENTIS_API_DB_HOST=pgbouncer TENENTIS_API_DB_PORT=6432   # omit both to connect directly
docker compose --profile app --profile pgbouncer up -d --build --wait
./scripts/smoke-api.sh             # 11 checks: production refusal, health, 401, create, list, cross-tenant 403/404, spoofed header
```

The `setup` container runs bootstrap, migrations and the idempotent seed (tenants
`acme` and `globex`; `alice` owns acme, `bob` owns globex) and is the only
container that sees the superuser URL. The `api` container gets only the app
and authz URLs. Tokens for alice and bob are the first two entries in
`TENENTIS_DEV_TOKENS`.

```bash
TOKEN_ALICE=$(echo "$TENENTIS_DEV_TOKENS" | cut -d, -f1 | cut -d: -f1)
curl -s -H "authorization: Bearer $TOKEN_ALICE" -H 'content-type: application/json' \
  -d '{"displayName":"First contact"}' http://127.0.0.1:3000/v1/tenants/<acme id>/contacts      # 201
curl -s -H "authorization: Bearer $TOKEN_ALICE" http://127.0.0.1:3000/v1/tenants/<globex id>/contacts   # 403
```

Get the ids with
`docker compose --profile app run --rm --no-deps -T setup node src/cli/seed-dev.ts`.

## Path C: on the host

```bash
pnpm db:bootstrap && pnpm db:migrate && pnpm dev:seed && pnpm dev:serve
```

You can also run the demo against the development database instead of a
disposable one: with `TENENTIS_APP_DATABASE_URL`, `TENENTIS_AUTHZ_DATABASE_URL`
and `TENENTIS_ADMIN_DATABASE_URL` set and `TENENTIS_DEMO_DATABASE_ADMIN_URL`
unset, `pnpm demo:isolation` adds two more synthetic tenants and reports.

## Security gate

```bash
pnpm test               # typecheck, lint, unit, security gate on postgres-test
```

## Common failures

See `docs/troubleshooting.md`.

## Not included

The quickstart runs with `NODE_ENV=development` (from `.env` and the compose file)
and uses `StaticTokenVerifier`, which is refused in production. To use an identity provider, see `docs/authentication.md`.
There is no deployment configuration, no backups or monitoring. See
`docs/deployment.md`.
