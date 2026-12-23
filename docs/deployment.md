# Deployment guidance

**There is no production deployment configuration in this repository and no
deployment has been tested.** `docker-compose.yml` and `docker/Dockerfile` are
for local development and CI. The empty `render.yaml` and `infrastructure/`
placeholders of the original scaffold were deleted.

This page lists what a deployment would still need. It is a checklist, not a
supported procedure.

## Blocking gaps

1. **Authentication with your provider.** `OidcTokenVerifier` is implemented but
   tested only with local issuers. Configure it for the chosen provider and test
   login, rejection and key rotation (see `authentication.md`).
2. **License terms.** The code is proprietary; any deployment by a third party
   needs a written agreement (see `licensing.md`).
3. **Observability.** The server writes one JSON line per request (`onRequest`)
   and passes unexpected errors to `onError`. No metrics, tracing or alerts.
4. **Rate limiting.** None in the application.

## Minimum production practices

- **Credentials.** Four role passwords from a secret manager. The API process
  gets only the app and authz URLs; the migrator URL only in the migration job;
  the superuser only for the one-time bootstrap.
- **Order.** Bootstrap once (privileged, direct), then `db:migrate` as a
  separate step before starting new application versions. Migrations are
  forward-only.
- **PostgreSQL.** Version 14 to 18 (tested). TLS for client connections
  (`sslmode=verify-full` in the URLs). Backups with a tested restore
  (see `backup-and-recovery.md`).
- **Pooler.** If used, PgBouncer in transaction mode with `auth_query` through a
  dedicated lookup role, not the superuser (see `pgbouncer.md`).
- **Network.** The API behind a TLS-terminating proxy; request-rate limits at the
  proxy (none in the app); database not reachable from the internet.
- **Verification.** Run `pnpm test:tenant` and `pnpm assurance gate` against the target PostgreSQL version
  and pooler configuration (a disposable instance of the same setup) before go-live.
- **Process.** Run as a non-root user (the Dockerfile uses `node`), handle
  `SIGTERM` (the dev server closes and drains its pools).

## Not decided

Hosting provider, container orchestration, secret manager, backup tooling,
logging and metrics stack. None of them is assumed by the code.
