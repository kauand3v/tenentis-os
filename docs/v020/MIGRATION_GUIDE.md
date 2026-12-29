# Upgrade from 0.1

Existing rows are kept, and 0.1 code runs on the 0.2 schema. That allows an upgrade in steps and a way back.

## Steps

1. Back up, and check that you can restore.
2. Add passwords for the new roles to the environment of the bootstrap:
   `TENENTIS_MEMBERS_PASSWORD`, `TENENTIS_WORKER_PASSWORD`, `TENENTIS_ERASER_PASSWORD`. Without one, the
   role exists but cannot log in. For a local `.env`, `pnpm env:init --force` writes a new one
   with new passwords.
3. `pnpm db:bootstrap`. **It has to run before the migration**, which names the new roles.
4. `pnpm db:migrate --status`, then `--dry-run` on a copy, then `pnpm db:migrate`.
5. Start the new code.
6. `pnpm db:check`.

`0005` briefly locks `tenants` and `memberships`. `0008` builds two indexes on `contacts`, which
**blocks writes to that table** while it runs. On a large table, create them first with
`CREATE INDEX CONCURRENTLY` under the same names and definitions; the migration then skips them.

**Way back:** start the old code. Leave the schema.

## What behaves differently

| Change | Who notices |
|---|---|
| Rate limits are on by default (1,200 requests a minute per address and more) | Load tests, clients behind one address. `TENENTIS_RATE_LIMIT_...=off` |
| `503 overloaded` above 200 requests at once, `429` with `Retry-After` | Clients |
| An invalid `limit` is refused with 422; it used to become 50 | Clients that sent one |
| NUL and broken Unicode are refused with 422; they gave 500 | Clients |
| A deadlock or timeout gives `503 try_again`; it gave 500 | Clients |
| Lists also return `page.nextCursor` | Clients that refuse unknown properties |
| Audit events with exactly the same time can come in another order | Clients that relied on it |
| The log has more fields and other lines than requests. Errors are JSON on stdout too | Log processing |
| In production the API refuses to start with the URL of the admin, migrator, eraser or worker role | Deployments that passed all URLs |
| A misspelled `TENENTIS_RATE_LIMIT_...` or an invalid number stops the start | Deployments |
| Joining a tenant that was suspended in between is refused inside the transaction too | Nobody, it closes a gap |

## For code that embeds the library

- All exports of 0.1 remain. New options are optional.
- `withTenantTransaction` checks the membership again. A context for a member who does not exist in
  the database, for example in a test, is refused.
- Statements started in parallel in one transaction now run one after the other in the order
  of the calls. The driver did this before, but has deprecated it.
- A wrong state change of a tenant throws `ConflictError` with code `invalid_transition`
  instead of a database error with code `23514`. A taken slug throws `slug_taken`.
- The GIN index on `custom_fields` is gone. PostgreSQL could not use it under row-level security.
- Own tenant tables from before 0005: call `SELECT tenentis.allow_tenant_erasure('<table>')` in a migration, or erasure
  stops with a message that names the table. `apply_tenant_isolation` does it for new ones.
- `assurance.config.json` has new optional keys, and a finding of medium severity now fails
  the control it belongs to, whatever `failOn` says.
