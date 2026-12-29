# Deployment guidance

**No hosted deployment has been made or tested.** `deploy/reference/` holds an
experimental single-host reference that was started and checked on a development
machine ([DEPLOYMENT](v020/DEPLOYMENT.md), [runbook](v020/OPERATIONS_RUNBOOK.md)).
`docker-compose.yml` and `docker/Dockerfile` are for local development and CI. The empty `render.yaml` and `infrastructure/`
placeholders of the original scaffold were deleted.

This page lists what a deployment would still need. It is a checklist, not a
supported procedure.

## Blocking gaps

1. **Authentication with your provider.** `OidcTokenVerifier` is implemented but
   tested only with local issuers. Configure it for the chosen provider and test
   login, rejection and key rotation (see `authentication.md`).
2. **License terms.** The code is proprietary; any deployment by a third party
   needs a written agreement (see `licensing.md`).
3. **Monitoring.** The processes provide logs, metrics and health checks, but nothing
   collects them and there are no alerts ([OBSERVABILITY](v020/OBSERVABILITY.md)).
4. **Global rate limits.** The limits in the application count per process
   ([RATE_LIMITING](v020/RATE_LIMITING.md)).

## Minimum production practices

- **Credentials.** One password per role from a secret manager, given as files
  (`TENENTIS_..._FILE`). The API process gets only the app, authz and members URLs; the migrator URL only in the migration job;
  the superuser only for the one-time bootstrap.
- **Order.** Bootstrap once (privileged, direct), then `db:migrate` as a
  separate step before starting new application versions. Migrations are
  forward-only.
- **Mode.** Leave `NODE_ENV` unset or set it to `production`. The server then
  refuses to start without OIDC and verified database TLS
  ([configuration.md](configuration.md#runtime-mode-and-production-requirements)).
  Never set `development` on a deployed server: the gate trusts this value.
- **PostgreSQL.** Version 14 to 18 (tested). `sslmode=verify-full` in every URL. Backups with a tested restore
  (see `backup-and-recovery.md`).
- **Pooler.** If used, PgBouncer in transaction mode with `auth_query` through a
  dedicated lookup role, not the superuser (see `pgbouncer.md`).
- **Network.** The API behind a TLS-terminating proxy; request-rate limits at the
  proxy as well; database not reachable from the internet.
- **Verification.** Run `pnpm test:tenant` and `pnpm assurance gate` against the target PostgreSQL version
  and pooler configuration (a disposable instance of the same setup) before go-live.
- **Process.** Run as a non-root user (the Dockerfile uses `node`), handle
  `SIGTERM` (the server drains requests and closes its pools).

## Encryption: what the server checks, and what you must prove

| Data path | Checked by the server at startup | Your responsibility |
|---|---|---|
| API to PostgreSQL or pooler | yes: certificate chain and host name | the certificate and its renewal |
| Pooler to PostgreSQL | partly: that it is encrypted, for one connection per pool | that the pooler verifies the server certificate (`server_tls_sslmode = verify-full` in PgBouncer) |
| API to the identity provider | yes: https with certificate checks | nothing |
| Clients to the API | **no**: the server speaks plain HTTP | a TLS proxy, and a network where only the proxy reaches the API |
| Data at rest | **no** | everything below |

**Encryption at rest is not verified by Tenentis OS, and TLS says nothing about
it.** PostgreSQL has no built-in storage encryption and cannot report whether
the disk below it is encrypted. It is an infrastructure requirement. Before real
customer data, the operator must record, with date and author:

1. The provider setting or its API output that shows encryption enabled for the
   database volume, by instance and volume id.
2. The same for every copy: replicas, snapshots, backups, archived WAL, exports
   and log storage.
3. The key: who owns it, who can use or delete it, and how it is rotated.
4. A restore of an encrypted backup, which proves that the key is available.
5. Who checks this again, and how often.

None of this evidence exists yet, because there is no deployment.

## Not decided

Hosting provider, container orchestration, secret manager, backup tooling,
logging and metrics stack. None of them is assumed by the code.
