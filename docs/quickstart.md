# Quickstart: from clean clone to tenant isolation evidence

Two paths. Path A takes one command after `pnpm install` and is what you show a
reviewer or a prospective customer. Path B sets up a persistent development
database and the reference HTTP API.

Requirements: Node.js >= 22.18, pnpm 10 (`corepack enable`), and PostgreSQL 16
(the `docker compose` service below, or any local PostgreSQL 16 you can throw away).

## Path A: one-command isolation demo (about 2 minutes)

```bash
git clone https://github.com/kauand3v/tenentis-os && cd tenentis-os
pnpm install --frozen-lockfile

# Throwaway PostgreSQL 16 on 127.0.0.1:54329 (skip if you have your own)
export TENENTIS_PG_SUPERUSER_PASSWORD=local-only-$(openssl rand -hex 8)
docker compose up -d postgres

export TENENTIS_DEMO_DATABASE_ADMIN_URL="postgres://postgres:${TENENTIS_PG_SUPERUSER_PASSWORD}@127.0.0.1:54329/postgres"
pnpm demo:isolation          # add --json for machine-readable output
```

What it does: creates a uniquely named database, bootstraps the four
least-privilege roles with random passwords, applies the migrations, starts the
reference API on a random local port, provisions two synthetic tenants, runs
real HTTP requests and raw SQL against them, prints one PASS/FAIL line per
property with the observed evidence, and drops the database. Exit code 0 means
every property held.

Properties shown: own-tenant reads for A and B; cross-tenant route, read,
update, delete and insert blocked; spoofed `X-Tenant-Id` headers ignored;
missing and malformed tenant context fail closed; revoked memberships rejected
on the next request; one shared pooled connection alternating tenants without
leaking context, and a connection poisoned with session-level context destroyed;
application and authorization roles without superuser, `BYPASSRLS`, ownership,
`SET ROLE` or RLS-disabling ability.

Caveat: PostgreSQL roles are cluster-wide, so the disposable mode resets the
passwords of the `tenentis_*` roles on that server. Use a throwaway server.
Non-local hosts are refused.

The full security gate (more cases, 165+ tests) is `pnpm test:tenant`; see below.

## Path B: persistent development setup with the reference API

```bash
cp .env.example .env     # replace EVERY placeholder; keep the per-role passwords consistent
set -a; . ./.env; set +a
docker compose up -d postgres
pnpm install --frozen-lockfile
pnpm db:bootstrap        # privileged, once per database
pnpm db:migrate          # as tenentis_migrator
pnpm dev:seed            # two synthetic tenants (prints their ids)
pnpm dev:serve           # http://127.0.0.1:3000, dev token verifier only
```

Try it (`TOKEN_A` is the first token in `TENENTIS_DEV_TOKENS`, mapped to `alice`):

```bash
curl -s -H "authorization: Bearer $TOKEN_A" -H 'content-type: application/json' \
  -d '{"displayName":"First contact"}' http://127.0.0.1:3000/v1/tenants/<acme-id>/contacts
curl -s -H "authorization: Bearer $TOKEN_A" http://127.0.0.1:3000/v1/tenants/<globex-id>/contacts   # 403
```

You can also run the demo against this database instead of a disposable one:
with `TENENTIS_APP_DATABASE_URL`, `TENENTIS_AUTHZ_DATABASE_URL` and
`TENENTIS_ADMIN_DATABASE_URL` set (and `TENENTIS_DEMO_DATABASE_ADMIN_URL`
unset), `pnpm demo:isolation` adds two more synthetic tenants and reports.

## Security gate

```bash
export TENENTIS_TEST_DATABASE_ADMIN_URL="postgres://postgres:${TENENTIS_PG_SUPERUSER_PASSWORD}@127.0.0.1:54329/postgres"
pnpm test               # typecheck + unit + tenant security gate on real PostgreSQL
```

## Common failures

| Message | Cause | Fix |
|---|---|---|
| `demo:isolation: set TENENTIS_DEMO_DATABASE_ADMIN_URL ... (missing: ...)` | No database configured | Set the admin URL (Path A) or the three role URLs (Path B) |
| `cannot connect with TENENTIS_DEMO_DATABASE_ADMIN_URL (... ECONNREFUSED ...)` | PostgreSQL is not running or the port differs | `docker compose up -d postgres`; check `TENENTIS_PG_PORT` |
| `PostgreSQL 16 or newer is required` | Older server | Use the compose service (`postgres:16-alpine`) |
| `refusing to create a disposable database on non-local host` | Admin URL points to a remote server | Intentional: use a local throwaway server |
| `pool "app" must connect as tenentis_app, got ...` | Wrong URL in a role variable | Each `TENENTIS_*_DATABASE_URL` must use its own role |
| `TENENTIS_TEST_DATABASE_ADMIN_URL is required` | Security gate run without a server | Export it as above |

## Not included (by design, today)

No production authentication (the bundled `StaticTokenVerifier` is
development-only and refuses `NODE_ENV=production`; an OIDC adapter is not
implemented), no deployment configuration, no backups or monitoring. See
`docs/commercial/product-readiness.md`.
