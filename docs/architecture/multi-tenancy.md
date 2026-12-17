# Multi-tenancy data model

All objects live in schema `tenentis`, owned by `tenentis_migrator`.

## Migrations

| File | Contents |
|---|---|
| `0001_tenancy_core.sql` | Context accessors `current_tenant_id()` / `current_subject_id()`, `jsonb_is_flat_object()`, `apply_tenant_isolation()`; tables `tenants`, `subjects`, `memberships`, `audit_events`; lifecycle and append-only triggers; grants; RLS policies per role |
| `0002_extension_fields.sql` | `field_definitions` (tenant-scoped, RLS via `apply_tenant_isolation`) |
| `0003_example_contacts_module.sql` | Reference module tables `contacts` and `contact_notes` with composite keys, GIN index on `custom_fields` |

The runner also creates `tenentis.schema_migrations (version, name, checksum, applied_at)`.

## Core tables

**tenants** — `id uuid PK`, `slug` (unique, `^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$`),
`display_name`, `status ∈ {provisioning, active, suspended, archived}`. A trigger
allows only: provisioning→active|archived, active↔suspended, active|suspended→archived.
Archived is terminal. Tenants are never deleted.

**subjects** — identity-provider-independent identity: `(issuer, external_id)`
unique (e.g. OIDC `iss` + `sub`), `status ∈ {active, disabled}`.

**memberships** — `PK (tenant_id, subject_id)`, `role ∈ {owner, admin, member,
viewer}`, `status ∈ {invited, active, suspended, revoked}`. Only `active`
memberships in `active` tenants for `active` subjects authorize anything.

**audit_events** — `tenant_id` (nullable for platform events), `actor_kind ∈
{subject, platform_admin, system}`, `actor_subject_id` / `actor_label`,
dotted `event_type`, `target_type`, `target_id`, `data jsonb` (object, ≤ 8 KB),
`occurred_at` (transaction time), `transaction_id xid8`. Append-only.

## Tenant-scoped table pattern

```sql
CREATE TABLE tenentis.<things> (
  tenant_id  uuid NOT NULL DEFAULT tenentis.current_tenant_id()
             REFERENCES tenentis.tenants (id) ON DELETE RESTRICT,
  id         uuid NOT NULL DEFAULT gen_random_uuid(),
  ...,
  PRIMARY KEY (tenant_id, id)
);
CREATE TABLE tenentis.<thing_children> (
  tenant_id  uuid NOT NULL DEFAULT tenentis.current_tenant_id(),
  id         uuid NOT NULL DEFAULT gen_random_uuid(),
  thing_id   uuid NOT NULL,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, thing_id) REFERENCES tenentis.<things> (tenant_id, id)
);
GRANT SELECT, INSERT, UPDATE, DELETE ON tenentis.<things>, tenentis.<thing_children> TO tenentis_app;
SELECT tenentis.apply_tenant_isolation('tenentis.<things>');
SELECT tenentis.apply_tenant_isolation('tenentis.<thing_children>');
```

`apply_tenant_isolation` refuses tables without a `NOT NULL uuid tenant_id`.
The privileges test asserts that every table with `tenant_id` has FORCE RLS and
an app-role policy bound to `current_tenant_id()`, so a module migration that
forgets the call fails the security gate.
