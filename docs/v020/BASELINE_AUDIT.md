# v0.2.0 baseline audit

Audited 2026-12-29, before any v0.2.0 change. Base: commit `eb386ef`
(`fix/fail-closed-production-startup`), which is `main` (`0dbf2c7`) plus one
commit. That branch is **not merged**; v0.2.0 is built on top of it. Everything
below was read in the code or measured, not copied from earlier reports.

## Measured baseline

| Check | Result on `eb386ef` |
|---|---|
| `pnpm typecheck`, `pnpm lint` | clean, 0 findings |
| `pnpm test:unit` | 194 of 194 |
| `pnpm test:tenant` (PostgreSQL 16) | 128 of 128 |
| `pnpm test:assurance` | 51 of 51 |
| `pnpm assurance gate` | 111 of 111 scenarios held, 0 blocking findings, 4 low or informational |
| `pnpm audit` | 0 known vulnerabilities in 82 packages |
| GitHub Actions on `eb386ef` | all seven jobs passed |
| Secrets in git history | no key or token patterns; the once-committed `.env` was an empty file |

## Architecture inventory

One TypeScript package, about 5,000 lines in `src/`, run directly by Node 22.
Two runtime dependencies (`pg`, `jose`). No framework, ORM, broker or cache.

| Layer | Files | State |
|---|---|---|
| Roles and schema | `db/bootstrap`, `db/migrations/0001-0003` | implemented, tested |
| Tenant transaction, pools, SQL guard | `src/db` | implemented, tested, direct and through PgBouncer |
| Identity, OIDC, membership check | `src/identity` | implemented; OIDC tested with a local issuer only |
| Provisioning | `src/tenancy/provisioning.ts` | library only; no command, no invitations, no deletion |
| Audit | `src/audit`, triggers in 0001 | implemented; no pagination, filter or retention |
| Extension fields | `src/extensions` | implemented; no schema migration of stored values |
| HTTP | `src/http` | reference server with a fixed route list |
| Jobs | `src/jobs/tenant-job.ts` | signed envelope and runner; no queue, worker or replay protection |
| Assurance | `src/assurance` | implemented, tested against schemas broken on purpose |
| Startup gate | `src/config` | implemented on the unmerged branch |
| Deployment | `docker/`, `docker-compose.yml` | development and CI only |

There are no `TODO` or `FIXME` markers and no duplicated modules. The old
branch `kauandias747474-hue-patch-1` only holds commits that predate the code.

## Confirmed problems

Each was reproduced against the running server or read directly in the code.

| # | Problem | Evidence | Severity |
|---|---|---|---|
| B1 | A member who is revoked while their request waits for a database connection is still served | probe: revoked during the wait, answer was 200. The window is the pool wait, up to 5 s | medium |
| B2 | Raw database errors go to the log, including fields that quote customer data (`detail`, `where`) | probe: `where` contained the submitted JSON | medium |
| B3 | A NUL character or a broken surrogate pair in any text gives 500 instead of 422 | probe: four inputs, four 500s. Any member can fill the error log | medium |
| B4 | No rate limit, connection limit or load shedding. An upload may take 300 s | Node defaults read from the server object | high for a public API |
| B5 | Shutdown waits for open requests without a deadline and gives no signal to a load balancer | `src/cli/serve.ts` | medium |
| B6 | A migration that waits for a lock has no limit; every later query on that table waits behind it | `src/db/migrate.ts` | medium |
| B7 | A checkout with CRLF line endings changes migration checksums, and the runner then refuses to run | no `.gitattributes` | low |
| B8 | An invalid `limit` is silently replaced by 50 | probe: `limit=abc` gave 200 | low |
| B9 | A duplicate tenant slug surfaces as a raw database error | `createTenant` | low |
| B10 | Audit events for role changes and status changes lack the previous value | `grantMembership`, `setSubjectStatus` | low |
| B11 | A write cut off during COMMIT has an unknown outcome, and repeating it can store it twice | documented in `docs/api.md` | medium |

None of them lets one tenant reach another tenant's rows.

## Documented but not implemented

Nothing is presented as implemented that is missing. These gaps are stated in
`docs/production-readiness.md` and were confirmed: metrics, tracing, readiness
check, rate limits, job queue and replay protection, invitations, offboarding
and deletion, pagination, deployment, incident runbook.

## Insufficiently tested

- OIDC with a hosted provider (needs an account; not possible here).
- Upgrade of an existing v0.1.0 database. Every test starts from an empty one.
- Migration behaviour under lock contention.
- Load. The only benchmark is one connection on two tenants.
- Restore was rehearsed by hand and is not part of CI.

## What prevents

**A real pilot:** B1 to B5, no operator command to manage tenants, no way for a
customer to manage its own members, no metrics, no way to delete a tenant's data.

**Production:** all of the above, plus sign-in with the chosen provider, a real
deployment with TLS and secrets, scheduled backups on that deployment, evidence
of encryption at rest, and an independent security review.

## Risks to respect while changing things

- Migrations 0001 to 0003 are applied somewhere. They must not change; new files
  start at 0004.
- Roles are created by the bootstrap, not by migrations. A migration that names
  a new role fails until the bootstrap runs again, so upgrades have an order.
- `tenentis_app` must not gain write access to memberships, and the API process
  must not get the admin credentials. Member management therefore needs its own
  role.
- The library is embedded by other code: exported names and response shapes stay,
  and new options are optional.

## Recommended sequence

1. Fix B1 to B10 with regression tests.
2. Logging, metrics, tracing hooks and readiness, because everything later uses them.
3. Rate limits.
4. New least-privilege roles, then invitations, member management, offboarding.
5. Durable jobs in PostgreSQL. A broker is not justified: the database already
   gives transactional enqueue and one-time completion.
6. Idempotency keys (closes B11), cursors, API description, client.
7. Migration limits and upgrade test, restore checks.
8. Benchmarks, then only the optimizations they justify.
9. Reference deployment, assurance controls, CI, documentation.
