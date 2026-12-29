# Testing

```bash
pnpm typecheck      # tsc --strict over src, tests, tools
pnpm lint           # formatting and tenant-security rules
pnpm test:unit      # Vitest project "unit": no database
pnpm test:tenant    # Vitest project "tenant-security": real PostgreSQL
pnpm test:assurance # Vitest project "assurance": real PostgreSQL
pnpm test           # all of the above, in order
```

## Suites

| Project | Files | Tests | Needs |
|---|---|---|---|
| `unit` | `tests/unit/*.test.ts` (10) | 194 | nothing |
| `tenant-security` | `tests/integration/*.test.ts` (14) | 128 | a disposable PostgreSQL 14+ server, `openssl` |
| `assurance` | `tests/assurance/*.test.ts` (4) | 51 | the same server; files run one after another |

Integration files: `tenant-isolation`, `authorization`, `context-pooling`,
`privileges`, `http-boundary`, `oidc`, `migrations`, `isolation-evidence`,
`request-log`, `lost-connection`, `database-failure`, `server-robustness`,
`security-boundary`.

The `assurance` project breaks a disposable schema on purpose and checks that
the tools report it. What each suite covers:
[isolation-test-matrix.md](isolation-test-matrix.md).

OIDC tests use `tests/support/oidc-issuer.ts`, a loopback issuer that serves
discovery and JWKS over HTTP and signs tokens with real keys. No external
provider or network access is needed.

## How the security gate gets a database

`tests/support/global-setup.ts`, using `TENENTIS_TEST_DATABASE_ADMIN_URL`:

1. refuses non-local hosts unless `TENENTIS_TEST_ALLOW_REMOTE_DB=1`;
2. creates a uniquely named database;
3. runs the real bootstrap with random role passwords;
4. applies all migrations as `tenentis_migrator`;
5. gives the tests one URL per role; drops the database at the end.

Roles are cluster-wide, so bootstrap resets the `tenentis_*` passwords on that
server. Use a separate throwaway server (compose `postgres-test` on 54330) and
do not run two gates against the same server at once. The gate fails, it does
not skip, when the variable is missing.

## Running through a pooler

```bash
docker compose --profile pgbouncer up -d --wait postgres-test pgbouncer-test
TENENTIS_TEST_POOLER_URL=postgres://127.0.0.1:64330 pnpm test:tenant
```

Runtime roles (app, authz, admin) then connect through the pooler; bootstrap,
migrations and privileged assertions stay direct. The pooler host must be
local or `pgbouncer`. In pooled mode test files run sequentially, because some
tests deliberately poison a server connection and parallel files would share
the pool. Assertions about backend process ids only apply in direct mode.

## PostgreSQL versions

The gate passes on PostgreSQL 14, 15, 16, 17 and 18, locally and in CI.
To repeat locally against another version:

```bash
docker run -d --rm --name pg17 -e POSTGRES_PASSWORD=pw -p 127.0.0.1:5517:5432 postgres:17-alpine
TENENTIS_TEST_DATABASE_ADMIN_URL=postgres://postgres:pw@127.0.0.1:5517/postgres pnpm test:tenant
```

`demo:isolation` requires PostgreSQL 14 or newer.

## Other checks

- `pnpm demo:isolation` prints PASS/FAIL per isolation property (13 properties)
  and exits non-zero if any fails.
- `pnpm assurance gate` tests isolation and writes an evidence report
  ([assurance.md](assurance.md)).
- `scripts/backup-drill.sh` rehearses a local backup and restore.
- `scripts/smoke-api.sh` checks that the image refuses to start without
  configuration, then runs 10 HTTP checks against the compose API.

## CI

`.github/workflows/tenant-security.yml`, on every push and pull request:
`gate` (PG 16: typecheck, lint, unit, gate, demo, assurance
tests and gate), `postgres-versions` (14, 15, 17, 18: gate and assurance tests),
`pgbouncer` (gate and assurance gate through PgBouncer 1.26, transaction mode)
and `docker-quickstart` (clean-runner quickstart, smoke test, gate, demo).

## Rules for tests

- Security tests use real PostgreSQL and the real roles, never mocks or SQLite.
- Never weaken an assertion to make a test pass.
- A change to SQL, roles, policies, the tenant transaction, authorization, the
  HTTP boundary or a module table needs a test for the new behavior.
