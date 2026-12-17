# Local development setup

Requirements: Node.js >= 22.18, pnpm 10, and either Docker (for the bundled
PostgreSQL 16) or any disposable PostgreSQL 16 server you control.

```bash
cp .env.example .env               # replace every placeholder value
set -a; . ./.env; set +a           # load it into your shell
docker compose up -d postgres      # PostgreSQL 16 on 127.0.0.1:54329
pnpm install --frozen-lockfile

pnpm db:bootstrap                  # roles, grants, schema (privileged, once)
pnpm db:migrate                    # apply migrations as tenentis_migrator

pnpm typecheck
pnpm test:unit
pnpm test:tenant                   # security gate: creates and drops its own database
```

`pnpm test:tenant` needs `TENENTIS_TEST_DATABASE_ADMIN_URL` (a privileged URL
on a disposable server). It refuses non-local hosts unless
`TENENTIS_TEST_ALLOW_REMOTE_DB=1`. Role names are cluster-wide and bootstrap
resets their passwords, so after running the tests re-run `pnpm db:bootstrap`
before using the dev database, and do not run two test runs against the same
server at once.

## Try the API

```bash
pnpm dev:seed      # prints two tenant ids (acme -> alice, globex -> bob)
pnpm dev:serve     # http://127.0.0.1:3000, uses TENENTIS_DEV_TOKENS

curl -H "authorization: Bearer <alice token>" \
     http://127.0.0.1:3000/v1/tenants/<acme id>/contacts
curl -XPOST -H "authorization: Bearer <alice token>" -H 'content-type: application/json' \
     -d '{"displayName":"Ada"}' http://127.0.0.1:3000/v1/tenants/<acme id>/contacts
curl -H "authorization: Bearer <alice token>" \
     http://127.0.0.1:3000/v1/tenants/<globex id>/contacts      # 403
```

The dev server uses `StaticTokenVerifier`, which refuses to start with
`NODE_ENV=production`. Production needs a real `PrincipalVerifier` (e.g. OIDC).
