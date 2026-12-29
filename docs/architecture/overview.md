# Architecture overview

Tenentis OS is a single TypeScript package (a modular monolith library, not a
set of services) that products embed. It provides the tenant security layer;
products and modules provide business behavior on top.

```mermaid
flowchart TB
  REQ[Request / job] --> AUTHN[PrincipalVerifier adapter<br/>(OIDC access tokens, or dev tokens)]
  AUTHN -->|TrustedPrincipal| AUTHZ[MembershipAuthorizer<br/>pool: tenentis_authz]
  AUTHZ -->|AuthorizedTenantContext| PERM[Permission check<br/>role >= permission.minimumRole]
  PERM --> TX[withTenantTransaction<br/>pool: tenentis_app<br/>BEGIN + set_config(..., true)]
  TX --> MOD[Module operation<br/>receives TenantScope only]
  MOD --> DB[(PostgreSQL<br/>FORCE RLS + composite FKs)]
  MOD --> AUD[recordAuditEvent<br/>same transaction]
  ADMIN[TenantProvisioning<br/>pool: tenentis_admin] --> DB
  MIG[db:migrate<br/>tenentis_migrator] --> DB
```

## Components

| Component | File(s) | Responsibility |
|---|---|---|
| SQL builder | `src/db/sql.ts` | `sql` tagged template; only bind parameters; guard against transaction control, session state, DDL and context changes inside tenant transactions |
| Pools | `src/db/pools.ts` | One pool per database role, URLs only from env, no startup parameters (pooler compatible), `assertPoolRole` startup check, connection and answer time limits |
| Tenant transaction | `src/db/tenant-transaction.ts` | Explicit transaction, transaction-local context, leak detection, rollback, connection destruction on failure |
| Migrations | `src/db/migrate.ts`, `db/migrations` | Ordered SQL files, per-file transaction, checksums, history validation (modified, missing, out-of-order), transaction-scoped advisory lock, migrator-only |
| Bootstrap | `src/db/bootstrap.ts`, `db/bootstrap` | Privileged one-time creation of roles, grants and schema |
| Principal | `src/identity/principal.ts` | `TrustedPrincipal` (issuer + subject), `PrincipalVerifier` adapter contract |
| Verifiers | `src/identity/adapters/` | OIDC access tokens; development tokens; selection from the environment |
| Authorizer | `src/identity/authorizer.ts` | Membership lookup with the authz role; issues `AuthorizedTenantContext` |
| Roles | `src/identity/roles.ts` | Ordered membership roles, permission definitions |
| Context | `src/tenancy/context.ts` | Unforgeable (in-process) authorized context objects |
| Provisioning | `src/tenancy/provisioning.ts` | Tenant lifecycle, subjects, memberships; every action audited |
| Audit | `src/audit/audit.ts` | Append-only tenant events in the caller's transaction |
| Extension fields | `src/extensions/` | Field definitions, validation, safe containment filters |
| Module contract | `src/modules/contract.ts` | `defineModule`, `ModuleRegistry`, `requirePermission` |
| Example module | `src/modules/contacts/` | Reference tenant-scoped resource with notes, custom fields, audit |
| Boundary + HTTP | `src/http/` | Transport-neutral `TenantBoundary`; minimal node:http JSON API |

## Request lifecycle

1. The verifier turns credentials into a `TrustedPrincipal` or the request gets 401.
2. The route supplies `requestedTenantId`. Headers are never consulted.
3. `MembershipAuthorizer` (authz role) requires: subject exists and is active,
   tenant is active, membership is active. Otherwise a uniform 403.
4. The operation's permission is checked against the membership role (403).
   Steps 1 to 4 are `TenantBoundary.authorize()`; the HTTP server reads the
   request body only after it succeeds, then runs `authorize()` again for
   requests with a body, because the upload time is client-controlled.
5. `TenantBoundary.execute()` calls `withTenantTransaction`, which opens a
   transaction on the app pool, verifies the connection carries no leaked context, sets `tenentis.tenant_id`,
   `tenentis.subject_id` and the statement and idle timeouts
   transaction-locally, and runs the handler.
6. RLS binds every row read or written to that tenant; column defaults fill
   `tenant_id` and `created_by`; composite FKs keep references inside the tenant.
7. Audit events are inserted in the same transaction. COMMIT or ROLLBACK
   clears the context automatically.

0.2 added a job worker, member management, erasure, limits and metrics around this core:
[v020/ARCHITECTURE.md](../v020/ARCHITECTURE.md).

## Deliberate non-goals

No web framework, no ORM, no broker, no microservices, no login
pages or sessions, no frontends. Each can be added behind the existing interfaces
when a consumer needs it.

See also: `security.md` (threat model and privilege model),
`multi-tenancy.md` (schema), `modules.md` (extension design).
