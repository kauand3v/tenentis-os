# ADR 001: Shared schema with PostgreSQL RLS and transaction-local context

Status: accepted (first vertical slice)

## Context

Tenentis OS must isolate many tenants in one application. Options: database
per tenant, schema per tenant, or shared tables with a `tenant_id` column.

## Decision

- Shared tables with `tenant_id`, protected by `ENABLE` + `FORCE ROW LEVEL
  SECURITY` and policies comparing `tenant_id` with `tenentis.current_tenant_id()`.
- Context is set with `set_config(..., true)` inside an explicit transaction,
  never with session-level `SET`, so pooled connections cannot carry it over.
- RLS is the second layer. The first is membership authorization through a
  separate SELECT-only role before any tenant context exists.
- Composite `(tenant_id, id)` keys and FKs, because FK checks bypass RLS.
- Separate roles for runtime, authorization, provisioning and migration; the
  runtime role owns nothing and has no `BYPASSRLS`.

## Consequences

- One schema to migrate; cheap tenant creation; works with ordinary pooling.
- Every tenant-scoped query must run inside `withTenantTransaction`.
- A compromised app process can still choose a tenant by calling `set_config`
  itself; RLS stops bugs, not an attacker with arbitrary SQL (see
  `docs/architecture/security.md`).
- Per-tenant physical isolation (separate databases) remains possible later
  for tenants that need it.
