# Module and extension design

A module adds tenant-scoped capability (CRM, billing, documents, assets,
scheduling, ...) without touching the tenancy layer and without being able to
bypass it.

## Contract

```ts
export const invoicesModule = defineModule({
  name: 'invoices',                         // ^[a-z][a-z0-9_]{0,62}$
  version: '0.1.0',
  description: 'Invoices for a product',
  permissions: {
    read:  definePermission('invoices.read',  'viewer'),
    write: definePermission('invoices.write', 'member'),
  },
  extensibleEntityTypes: ['invoice'],       // accepts tenant extension fields
});
```

`defineModule` rejects permission keys that are not prefixed with the module
name; `ModuleRegistry` rejects duplicate modules and permissions.

## Rules

1. **Tables** come in a normal migration following the pattern in
   `multi-tenancy.md` (composite keys, composite FKs,
   `apply_tenant_isolation`, grants to `tenentis_app` only).
2. **Operations** are functions `(scope: TenantScope, input) => Promise<T>`.
   `TenantScope` gives `tenantId`, `subjectId`, `role` and `db`. There is no
   way to pass a tenant id, open a pool or run raw SQL text.
3. **Permissions** are checked with `requirePermission(scope, permission)` in
   each operation (defense in depth on top of the boundary's route check).
4. **Writes** that matter are audited with `recordAuditEvent` in the same
   transaction, using `<module>.<entity>.<verb>` event types.
5. **Extension fields** (if the entity is extensible) live in a
   `custom_fields jsonb NOT NULL DEFAULT '{}'` column with the DB checks
   `tenentis.jsonb_is_flat_object(custom_fields)` and a size limit, validated
   with `validateCustomFields(await listFieldDefinitions(scope, entity), input, mode)`.
6. **Tests**: an integration test proving another tenant cannot read, change,
   delete, insert into, or reference the module's rows.

`src/modules/contacts/` implements all of this and is the template to copy.

## Extension fields (JSONB)

Implemented (minimal safe foundation):

- `field_definitions` per tenant and entity type: `text | number | boolean |
  date | enum`, label, options (`maxLength`, `min`/`max`, `choices`), status
  `active | deprecated`, version.
- Up to 50 fields per entity type; definitions are deprecated, never deleted.
- New fields must start optional, so existing records stay valid.
- Writes reject unknown keys, deprecated keys, wrong types, nested values,
  out-of-range values, and documents over 16 KB. The database independently
  rejects non-object or nested documents and oversized documents.
- Filtering is only by a defined key and a typed scalar, via
  `custom_fields @> $1::jsonb` (which reads all records of the tenant; see `v020/PERFORMANCE.md`). The
  JSON document is a bind parameter; no key or operator reaches SQL text.
- Definitions are tenant-scoped by RLS: one tenant's fields do not exist for
  another tenant.

Not yet implemented: making an existing field required (needs a backfill step),
per-field expression indexes for hot keys, range queries, migration of stored
values when a definition changes type, per-field permissions.
