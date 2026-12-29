# Local development setup

Requirements: Node.js >= 22.18 with Corepack (pnpm 10.28), and Docker with
Compose v2, or disposable PostgreSQL 14+ servers you control.

```bash
corepack enable
pnpm install --frozen-lockfile
pnpm env:init                      # .env with random local-only credentials (mode 600)
set -a; . ./.env; set +a           # load it into your shell
docker compose up -d --wait        # postgres (:54329, dev) and postgres-test (:54330, throwaway)

pnpm db:bootstrap                  # roles, grants, schema, role timeouts (privileged, idempotent)
pnpm db:migrate                    # apply migrations as tenentis_migrator

pnpm test                          # typecheck, lint, unit tests, security gate
```

The security gate (`pnpm test:tenant`) and `pnpm demo:isolation` use the
separate `postgres-test` server through `TENENTIS_TEST_DATABASE_ADMIN_URL` and
`TENENTIS_DEMO_DATABASE_ADMIN_URL`. Because PostgreSQL roles are cluster-wide
and the gate resets the `tenentis_*` passwords on the server it uses, keeping it
on its own server means your development database is never affected. Do not run
two gates against the same server at once.

## Try the API

```bash
pnpm dev:seed      # idempotent: tenants acme and globex, alice owns acme, bob owns globex; prints the ids
pnpm dev:serve     # http://127.0.0.1:3000, development token verifier

TOKEN_ALICE=$(echo "$TENENTIS_DEV_TOKENS" | cut -d, -f1 | cut -d: -f1)
curl -H "authorization: Bearer $TOKEN_ALICE" http://127.0.0.1:3000/v1/tenants/<acme id>/contacts
curl -XPOST -H "authorization: Bearer $TOKEN_ALICE" -H 'content-type: application/json' \
     -d '{"displayName":"Ada"}' http://127.0.0.1:3000/v1/tenants/<acme id>/contacts
curl -H "authorization: Bearer $TOKEN_ALICE" http://127.0.0.1:3000/v1/tenants/<globex id>/contacts   # 403
```

Or run everything in containers, including PgBouncer: see the Docker quickstart
in the README.

## Through PgBouncer

```bash
docker compose --profile pgbouncer up -d --wait
TENENTIS_TEST_POOLER_URL=postgres://127.0.0.1:64330 pnpm test:tenant
```

To run the host dev server through PgBouncer, change port 54329 to 64329 in
`TENENTIS_APP_DATABASE_URL` and `TENENTIS_AUTHZ_DATABASE_URL`.

## Before committing

`pnpm test` must pass. `pnpm lint` reports formatting problems and security-rule
findings with file and line; fix them, or for a deliberate exception add
`lint-allow: <reason>` on that line. See `docs/testing.md`.

`.env` sets `NODE_ENV=development`. Without it the commands run in production mode
and refuse a local database without TLS. The dev server uses
`StaticTokenVerifier` by default, which production refuses. To authenticate against an identity provider, see
`docs/authentication.md`.
