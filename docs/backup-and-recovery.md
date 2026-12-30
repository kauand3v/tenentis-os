# Backup and recovery

**Status:** the logical backup and restore below, a point-in-time recovery and a
failover to a streaming standby were exercised with local PostgreSQL 16 containers
and very little data. Managed-service backups, encryption, retention, automatic
failover and large volumes were not tested.

## Drill

```bash
set -a; . ./.env; set +a
./scripts/backup-drill.sh
```

It dumps the local development database, restores it under a new name, runs the
bootstrap there, compares row counts per table, compares isolation guarantees
with `pnpm assurance compare`, analyzes the restored policies, and drops the
copy. It also runs `pnpm db:check` on the copy. It refuses non-local servers. It needs `psql`, `pg_dump` and `pg_restore`
of the server's major version or newer. Bootstrap sets the role passwords from
`.env` again.

`./scripts/recovery-drill.sh` starts its own containers, kills a primary while
writing, promotes the standby, and recovers a base backup plus archived WAL to a
moment between two writes. Results: [DATABASE_RELIABILITY](v020/DATABASE_RELIABILITY.md).

## What is specific to this schema

1. **Do not dump as `tenentis_migrator`.** FORCE RLS applies to the owner, so
   `pg_dump` stops with an error. Use a superuser or a dedicated role with
   `BYPASSRLS`. That role can read every tenant: treat its credentials, and the
   dump file, as the most sensitive data you have.
2. **Never use `pg_dump --enable-row-security`** to get past that error. It
   would write a dump without the rows the role cannot see.
3. **Roles are not in the dump.** On a new server the seven `tenentis_*` roles must exist
   before the restore, because policies and grants name them.
4. **Run `pnpm db:bootstrap` after the restore.** Connect rights on the
   database and per-database role timeouts are not in a `pg_dump` file.
5. **Check isolation before traffic returns:** `pnpm assurance analyze` and
   `pnpm db:check` on the restored database, exit code 0.
6. **Use `pg_restore` of the server's major version.** Version 17 and later sets
   `transaction_timeout`, which PostgreSQL 16 and older refuse. The drill removes that line.
7. **Repeat erasures.** A backup brings back tenants that were erased after it was
   made. Compare the erasures since then (`core.tenant.erased` in the damaged
   database, or your own record) and erase them again.

## Recovery order

1. Stop writers. Record the time of the incident.
2. Restore into a **new** database; keep the damaged one.
3. Bootstrap, then `pnpm db:migrate`, which refuses a history that does not
   match the files.
4. `pnpm assurance analyze`, then compare row counts with what you expect.
5. Point the API at the new database and watch the request log.

## Rolling back a release

Migrations are forward-only and there are no down-migrations. Keep each
migration compatible with the previous application version, so that code can be
rolled back without touching the schema, and correct a bad migration with a new
one. A restore loses every write since the backup and is the last resort.

## Restoring one tenant

Not supported by any tool here. Restoring the database to go back in time for
one tenant would also undo the others. Restore into a separate database and
copy that tenant's rows in a reviewed, audited operation.

## Decide before production

Acceptable data loss and downtime, where backups are stored and who can read
them, encryption keys, retention and tenant deletion requests, and how often a
restore is rehearsed on production-sized data.
