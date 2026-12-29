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
| `unit` | `tests/unit/*.test.ts` (15) | 234 | nothing |
| `tenant-security` | `tests/integration/*.test.ts` (22) | 229 | a disposable PostgreSQL 14+ server, `openssl` |
| `assurance` | `tests/assurance/*.test.ts` (5) | 66 | the same server; files run one after another |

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
  configuration, then runs HTTP checks and a background job against the compose API.

- `scripts/recovery-drill.sh` rehearses failover and point-in-time recovery.
- `deploy/reference/smoke.sh` starts the reference deployment and checks it.
- `pnpm bench` measures. It is not in CI, because shared runners give no stable numbers.

## CI

`.github/workflows/tenant-security.yml`, on every push and pull request. The name of a job says
what a failure means:

| Kind | Job | Runs |
|---|---|---|
| Code correctness | `code` | types, lint, unit tests, OpenAPI document up to date |
| Dependencies | `dependencies` | `pnpm audit`. Can fail without a change here |
| Security verification | `gate` | security tests, demo, assurance tests and gate with report on PostgreSQL 16 |
| Database compatibility | `postgres-versions`, `pgbouncer` | the same tests on 14, 15, 17, 18 and through PgBouncer |
| Operational verification | `docker-quickstart` | the documented quickstart, HTTP smoke test, `db:check`, backup drill |
| Operational verification | `recovery`, `reference-deployment` | failover and recovery drill; reference deployment |
| External integration | none | **Not automated.** A hosted identity provider needs an account. Follow [authentication.md](authentication.md) and record the result |

The unit tests run once and not again on every PostgreSQL version. The full security
tests run once per version and not again in the quickstart.

## Rules for tests

- Security tests use real PostgreSQL and the real roles, never mocks or SQLite.
- Never weaken an assertion to make a test pass.
- A change to SQL, roles, policies, the tenant transaction, authorization, the
  HTTP boundary or a module table needs a test for the new behavior.
- Integration files share one database and run at the same time. Create your own tenants, never
  count rows of everybody, and hold `lockJobQueue` while you look at jobs.
