# Security controls

Each control, where it is, and what notices when it disappears. *Gate* means `pnpm assurance
gate`, with the name of its control. States: **enforced** (a test or the gate fails without it),
**partial**, **operator** (this repository cannot do or check it).

## Tenant isolation

| Control | Where | Noticed by | State |
|---|---|---|---|
| RLS with FORCE on every tenant table | migrations | gate `rls-forced`, `policies-bound`, `attacks` | enforced |
| Context lives in one transaction | `src/db/tenant-transaction.ts` | gate `connection-reuse` | enforced |
| References stay inside the tenant | composite foreign keys | gate `references` | enforced |
| Modules get a scope, never a connection | types, source audit | gate `tenant-transaction` | enforced for TypeScript |
| New tables are classified | `assurance.config.json` | gate `tables-classified` | enforced |

## Identity and access

| Control | Where | Noticed by | State |
|---|---|---|---|
| Token signature, algorithm, issuer, audience, expiry | `oidc-token-verifier.ts` | `oidc`, `oidc-verifier` | enforced; hosted provider not tested |
| Active membership, tenant and subject | `authorizer.ts` and again in the transaction | `authorization`, `hardening` B1 | enforced |
| Minimum role per route | route table | gate `route-access` | enforced |
| Rules for owners and invitations | triggers in 0005 | `member-management` | enforced |
| Development login refused in production | `startup-gate.ts` | gate `production-config` | enforced if `NODE_ENV` is right |

## Database roles

| Role | Used by | Reaches |
|---|---|---|
| `tenentis_app` | API, worker | module tables of one tenant; its own `id` and `status` in `subjects` |
| `tenentis_authz` | API, worker | reads tenants, subjects, memberships |
| `tenentis_members` | API, if member management is on | memberships and invitations of one tenant |
| `tenentis_worker` | worker | the job table of all tenants |
| `tenentis_admin` | operator | tenants, subjects, memberships, audit events; no business data |
| `tenentis_eraser` | operator, for erasure | deletes from one archived tenant after its retention |
| `tenentis_migrator` | migrations | owns the schema; FORCE RLS hides the rows |

None is a superuser, skips RLS or is a member of another. Gate `role-privileges` and
`dangerous-grants`; `pnpm db:check` on a real database.

## Input and output

| Control | Where | Noticed by | State |
|---|---|---|---|
| Parameters only, no SQL from text | `src/db/sql.ts`, lint | `sql`, `security-boundary`, `pnpm lint` | enforced |
| Body size, time and type limits | `src/http/server.ts` | `http-boundary`, `hardening` B4 | enforced |
| Text that PostgreSQL cannot store | `src/text.ts` | `hardening` B3 | enforced |
| Same answer for foreign and unknown | `boundary.ts` | `http-boundary` | enforced |
| Rate limits and overload | `src/limits/` | `rate-limit`, `traffic-protection` | partial: per process |

## Traceability

| Control | Where | Noticed by | State |
|---|---|---|---|
| Every change writes an audit event in the same transaction | modules, `src/tenancy/` | gate `audit-coverage` | enforced, with the limits listed in [ASSURANCE_EXPANSION](ASSURANCE_EXPANSION.md) |
| Audit events cannot be changed or deleted | grants, triggers | `privileges` | enforced; a superuser can drop the trigger |
| Refused access is logged with the reason | `src/http/record.ts` | `request-log` | enforced; nothing collects the logs |
| No secrets or customer data in logs | `logger.ts`, `redact.ts` | `observability`, `hardening` B2 | enforced for this code |

## Change and supply chain

| Control | Where | State |
|---|---|---|
| Migrations compared step by step | gate `migrations` | enforced; five accepted findings wait for a second person |
| Applied migrations cannot change | checksums | enforced |
| Fixed defects keep their test | gate `regression-tests` | enforced |
| Lockfile, two runtime dependencies, install scripts off in the image | `pnpm-lock.yaml`, `deploy/reference/Dockerfile` | partial: `pnpm audit` runs in CI; no signing, no image scan |

## Only the operator can do these

Encryption at rest; TLS in front of the API; secret storage and rotation; backups; collecting logs
and alerting; patching PostgreSQL, Node.js and images; choosing the identity provider and its
session lifetime; an independent review; legal duties. See the
[runbook](OPERATIONS_RUNBOOK.md) and [deployment guidance](../deployment.md).
