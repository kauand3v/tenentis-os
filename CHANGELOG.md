# Changelog

Versions follow `package.json`. A version is raised only when
[its release criteria](docs/v020/RELEASE_READINESS.md) are met.

## Unreleased (proposed as 0.2.0)

How to upgrade: [migration guide](docs/v020/MIGRATION_GUIDE.md).

### Added

- Tenant lifecycle: `pnpm tenant`, invitations and member management over HTTP, erasure of archived
  tenants after a retention period, anonymous subjects. Three new database roles.
- Durable background jobs in PostgreSQL and `pnpm worker`.
- Rate limits per address, person and tenant (per process), overload protection, graceful shutdown.
- JSON log with redaction, Prometheus metrics on a separate port, readiness, OpenTelemetry hooks.
- `Idempotency-Key`, cursor pagination, filters, OpenAPI document, typed client.
- `db:migrate --status` and `--dry-run`, `pnpm db:check`, drills for failover and point-in-time recovery.
- Assurance: a list of 18 controls with PASS, FAIL, INCOMPLETE and NOT APPLICABLE; checks of routes, grants,
  audit coverage, erasure, production settings and regression tests.
- Experimental reference deployment in `deploy/reference/`, and secrets from files.
- `pnpm bench`.

### Changed

- The API refuses more in production: URLs of operator roles, misspelled limits, invalid numbers.
- An invalid `limit` is refused with 422. A deadlock or timeout gives `503 try_again`.
- A migration gives up after waiting 10 s for a lock.
- CI jobs are separated by what a failure means.

### Fixed

- A member whose access ended while their request waited for a connection was still served.
- Database errors in the log could quote customer data.
- NUL and broken Unicode gave 500.
- Shutdown had no deadline. Uploads could take five minutes.
- Checkouts with CRLF changed migration checksums.
- A taken slug and a wrong state change surfaced as raw database errors.
- Audit events of access changes lacked the previous value.
- Statements started in parallel in one transaction relied on a driver feature that `pg` 9 removes.
- Slow queries: contacts by date and by e-mail, and claiming jobs without table statistics.

### Removed

- The GIN index on `contacts.custom_fields`. PostgreSQL could not use it under row-level security.

## 0.1.0

Tenant isolation core, reference API, assurance tools. On the unmerged branch
`fix/fail-closed-production-startup`: a server that refuses to start in production without
OIDC and verified TLS.
