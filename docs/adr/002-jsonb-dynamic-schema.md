# ADR 002: Controlled JSONB extension fields

Status: accepted (minimal foundation)

## Decision

Tenant-specific attributes are stored in a `custom_fields jsonb` column on the
module table, governed by tenant-scoped `field_definitions`. Stable, relational
or frequently joined attributes stay typed columns.

- Flat objects of scalars only (enforced by application and by a DB CHECK).
- Allowed types: text, number, boolean, date (YYYY-MM-DD), enum.
- Unknown keys are rejected; size is capped (16 KB per document, 50 fields per entity).
- Queries are containment filters on defined keys only, parameterized,
  backed by a `jsonb_path_ops` GIN index. *Corrected in 0.2.0: under row-level
  security the runtime role can never use that index, so migration `0008` removed
  it. The filter reads all records of the tenant.*
- Definitions are versioned and deprecated rather than deleted.

## Rejected alternatives

- Arbitrary JSON or JSON Schema documents from tenants: too easy to create
  unbounded, unindexable or nested data and to leak query power to clients.
- Entity-attribute-value tables: poor query ergonomics and integrity.
- Per-tenant DDL (ALTER TABLE per custom field): requires DDL privileges at
  runtime, which the app role must never have.

## Consequences

JSONB filters are slower than typed columns at scale; measure before relying on
them for hot paths. Promoting a heavily used custom field to a real column is a
normal migration.
