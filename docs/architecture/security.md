# Security architecture and privilege model

## Goals

1. A request can only read or change data of a tenant in which its verified
   subject holds an active membership.
2. A bug in application or module code (a forgotten `WHERE tenant_id = ...`, a
   cross-tenant id from the client, a leaked pooled connection) must not expose
   another tenant's data: the database enforces isolation as a second layer.
3. Schema changes, provisioning and runtime access use different credentials.

## Database roles

| Role | Login | Owns | Can | Cannot |
|---|---|---|---|---|
| superuser / operator | yes | cluster | run `db/bootstrap` once | is never configured in an app process |
| `tenentis_migrator` | yes | schema `tenentis` and all objects | DDL via `pnpm db:migrate` | create roles; read tenant rows (FORCE RLS, no owner policy); modify audit |
| `tenentis_app` | yes | nothing | DML on module tables, SELECT own tenant/memberships, append audit — all through RLS | bypass RLS, disable RLS, `SET ROLE`, DDL, GRANT, TRUNCATE, read subjects or `schema_migrations`, change tenants/memberships |
| `tenentis_authz` | yes | nothing | SELECT tenants, subjects, memberships | write anything; read module data |
| `tenentis_admin` | yes | nothing | provision tenants/subjects/memberships; append platform audit | read or write module data; delete core rows |

All four are `NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`,
members of no other role, and re-asserted on every bootstrap run. `CONNECT` on
the database is revoked from `PUBLIC`. Functions are not executable by `PUBLIC`.

`assertPoolRole` checks at startup that each pool connects as the expected role
and that the role has no elevated attributes.

## Tenant context

- Stored in custom settings `tenentis.tenant_id` and `tenentis.subject_id`.
- Set only by `withTenantTransaction`, only via `set_config(name, $1, true)`
  after `BEGIN`. PostgreSQL discards it at `COMMIT`/`ROLLBACK`.
- Read by `tenentis.current_tenant_id()` / `current_subject_id()`: an empty or
  missing value gives `NULL` (policies match nothing: reads empty, writes
  rejected); a malformed value raises `22P02`.
- The same statement sets `statement_timeout` and
  `idle_in_transaction_session_timeout` (30 s) transaction-locally. Bootstrap
  also sets them as per-database role defaults for app, authz and admin. No
  client startup parameters are used, so poolers such as PgBouncer accept the
  connections.
- Before setting context, the transaction checks the pooled connection is
  clean. If it finds leaked session-level context, it clears it on the server
  (`set_config(name, '', false)`), commits that, destroys the client and fails
  the operation. Clearing on the server matters behind PgBouncer, where
  destroying the client does not close the server connection. If the clean-up
  fails it falls back to `ROLLBACK`; the client is destroyed either way.
- If `ROLLBACK` fails the connection is destroyed instead of being returned.
- The `TenantDb` handle rejects statements that could end the transaction,
  change session state or roles, run DDL, or call `set_config`, and stops
  working once the transaction ends.

## Row-Level Security

Every table in schema `tenentis` (except `schema_migrations`) has `ENABLE` and
`FORCE ROW LEVEL SECURITY`. Module tables get one policy via
`tenentis.apply_tenant_isolation()`:

```sql
CREATE POLICY tenant_isolation ON <table> FOR ALL TO tenentis_app
  USING (tenant_id = tenentis.current_tenant_id())
  WITH CHECK (tenant_id = tenentis.current_tenant_id());
```

Core tables have narrower role-specific policies (see migration 0001). The
audit insert policy also requires `actor_subject_id = current_subject_id()`, so
code cannot attribute events to someone else.

## Cross-tenant references

Foreign-key checks run without RLS. A single-column FK `contact_id ->
contacts(id)` would let tenant A attach rows to tenant B's contact. All
tenant-scoped relations therefore use composite keys: `PRIMARY KEY (tenant_id,
id)` and `FOREIGN KEY (tenant_id, contact_id) REFERENCES contacts (tenant_id,
id)`. Tested in `tests/integration/tenant-isolation.test.ts`.

## Request boundary order

`TenantBoundary.authorize()` (verify principal, membership, permission) runs
before the HTTP server reads the request body, and the body is read before
`TenantBoundary.execute()` opens the transaction. Anonymous or foreign callers
get 401/403 without their body being parsed, and slow clients cannot hold a
database connection. Requests with a body are authorized a second time after
the body arrives, so a client cannot trickle an upload across a membership
revocation, role downgrade or tenant suspension and then write with the old
authorization (test in `http-boundary`). Malformed percent-encoding in the path is a 400, not a 500.

## Migrations

`pnpm db:migrate` refuses to run when recorded history does not match the
files: an applied migration modified (checksum) or missing, or a pending file
numbered below the latest applied one. Each file runs in its own transaction
under a transaction-scoped advisory lock.

## Audit

`tenentis.audit_events` is append-only: no role has UPDATE/DELETE grants, and
triggers reject UPDATE, DELETE and TRUNCATE even for the owner or a superuser
(a superuser could still drop the trigger; superusers are outside the threat
model). Events are written in the same transaction as the change.

## Threat model boundaries (honest limits)

- **In scope:** client-controlled tenant ids (headers, body, route), missing or
  malformed context, forgotten filters in module code, cross-tenant ids,
  pooled-connection leakage, rollback paths, misconfigured connection strings,
  attempts by the app role to escalate or bypass RLS.
- **Out of scope / not prevented by the database:** a fully compromised
  application process can run arbitrary SQL as `tenentis_app`, including its
  own `set_config` with any tenant id. RLS then limits it to what that role can
  do in any single tenant, but it does not stop it from choosing a tenant. This
  is inherent to GUC-based RLS; membership authorization in the application is
  the primary control. The text-level statement guard in `TenantDb` is a
  safety net for honest mistakes, not a sandbox.
- Superusers, the migrator credentials and the bootstrap process are trusted.
- Authentication strength depends on the adapter. `OidcTokenVerifier`
  checks signature, algorithm, issuer, audience and expiry, and trusts the
  configured provider completely for `sub`; a bearer token stays usable by
  whoever holds it until it expires (see `../authentication.md`).
  `StaticTokenVerifier` is development-only and refuses `NODE_ENV=production`.

## Verified by

`pnpm test:tenant`, see `tests/integration/`: `tenant-isolation`,
`authorization`, `context-pooling`, `privileges`, `http-boundary`, `oidc`,
`migrations`, `isolation-evidence`. They run against real PostgreSQL with the
real roles, on PostgreSQL 14 to 18 and through PgBouncer in transaction mode
(CI jobs `gate`, `postgres-versions`, `pgbouncer`). `pnpm lint` flags the most
common rule violations in code and migrations.
