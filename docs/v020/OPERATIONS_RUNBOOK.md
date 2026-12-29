# Operations runbook

Commands are written for the [reference deployment](DEPLOYMENT.md). `ops` stands for
`docker compose --profile ops run --rm ops node src/cli/`. Procedures marked *(rehearsed)*
were run on a development machine.

## Is it healthy?

| Question | Look at |
|---|---|
| Does the process live? | `/livez` |
| Can it serve? | `/readyz` on port 9090, which names the database pool that failed |
| Is the database in order? | `ops check.ts` |
| Are tenants isolated? | `pnpm assurance analyze` with a read-only connection to the database |

Alert on: readiness lost, share of `5xx` above 1 %, `waiting` connections above 0 for five
minutes, oldest due job getting older, dead jobs, transaction age, disk space, certificate
expiry, backup older than planned. The metric names are in [OBSERVABILITY](OBSERVABILITY.md).

## Release *(rehearsed)*

1. Back up.
2. `ops migrate.ts --status`, then `--dry-run` on a copy of the data, or at a quiet time.
3. If the version needs a new database role: `ops bootstrap.ts`.
4. `docker compose up -d --wait`. It migrates, then replaces API and worker.
5. `ops check.ts`.

To roll back, start the previous image. Do not undo migrations; see
[DATABASE_RELIABILITY](DATABASE_RELIABILITY.md#release-order).

## Backup

```bash
docker compose exec -T postgres pg_dump -U postgres -Fc tenentis > tenentis-$(date +%F).dump
```

The file contains the data of every tenant. Encrypt it, store it elsewhere, limit who can
read it, and delete it when its retention ends. Restore it regularly
(`scripts/backup-drill.sh` *(rehearsed)*). For a smaller loss window use WAL archiving
(`scripts/recovery-drill.sh` *(rehearsed)*).

## Incidents

**`503 database_unavailable`.** Database down, unreachable, or pool exhausted. Compare
`tenentis_db_pool_connections` with its maximum. If connections wait, look for long
transactions in `pg_stat_activity`. The API recovers by itself.

**`503 try_again` in numbers.** Deadlocks or lock timeouts. Is a migration waiting?

**Everyone gets `401`.** Compare issuer and audience with a token. If signing keys cannot be
fetched the answer is `503 identity_provider_unavailable`.

**Users behind one address get `429`.** Is `TENENTIS_TRUSTED_PROXY_HOPS` right? With 0 behind a
proxy, everybody shares one limit.

**Jobs pile up.** Is a worker running and ready? Do its handlers include that type? Start more
workers. Dead jobs show an error code; fix the cause, then a tenant administrator repeats them.

**Suspected access across tenants.** Treat as a security incident:

1. Suspend the affected tenant: `ops tenant.ts suspend <tenant> --actor <you>`. It works for
   the next transaction.
2. Keep logs and take a backup before you change anything.
3. Run `pnpm assurance analyze` and compare with a snapshot from the last release.
4. Search the request log for `requestedTenantId` and `subjectId`, and the audit trail.
5. Follow your legal duties to notify. This document is not legal advice.

**A person must lose access now.** `ops tenant.ts disable-subject <id> --actor <you>`. It applies
to every tenant from the next transaction on. End the session at the identity provider too.

## Rotation

| Secret | How |
|---|---|
| Role password | Change file and URL, `ops bootstrap.ts`, restart the services that use it. Connections already open keep working, so the change is short but not free of errors |
| Job signing key | New key in front, restart API and worker, remove the old one later ([when](BACKGROUND_JOBS.md#keys-and-data)) |
| Certificates | Replace the files, restart proxy or PostgreSQL |
| A leaked database URL | Rotate that role's password at once, end its sessions with `pg_terminate_backend`, check the logs |

## Offboarding a tenant

See [TENANT_LIFECYCLE](TENANT_LIFECYCLE.md#offboarding).
