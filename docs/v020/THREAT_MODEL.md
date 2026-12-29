# Threat model for 0.2

The threats to tenant isolation, T1 to T24, are in
[threat-model.md](../architecture/threat-model.md) and still apply. This page adds what 0.2
brought: more roles, a job queue, invitations, erasure, more endpoints and a deployment
reference. It was written by the author of the code. An independent review is still due.

## New assets

| Asset | Loss that matters |
|---|---|
| Invitation tokens | whoever holds one joins the tenant with its role |
| Job signing keys | with write access to the queue, a job can run as any member |
| Stored answers of idempotency keys | copies of business data for a day |
| Eraser credential | an archived tenant is deleted for good |
| Metrics port | shows traffic of the whole service |

## New trust boundaries

1. API process to member management: a separate role, `tenentis_members`, in the same process.
   It protects against mistakes and SQL injection in module code. It does not
   contain an attacker who runs code in the process, because both credentials are there.
2. Queue to worker: the worker process holds the credentials of three roles and the signing
   keys. It has no port for customers.
3. Proxy to API: the API believes `X-Forwarded-For` only as far as the configured number of proxies.
4. Operator to platform: the name in the audit trail is typed, not proven.

## Threats

| # | Threat | Control | Noticed by | State |
|---|---|---|---|---|
| T25 | Access ends between authorization and use | checked again as the first statement of every tenant transaction | `hardening` B1 | covered; a running transaction may finish |
| T26 | Invitation guessed, reused, or used after revocation | 256-bit random token, stored as a hash, works once, 30 days at most, same answer for every failure | `member-management` | covered |
| T27 | Invitation forwarded to somebody else | none; it is a bearer secret and not bound to an address | nothing | **open by design** |
| T28 | An admin makes themselves owner, or a tenant loses its last owner | database triggers, whatever the application does | `member-management` with raw SQL and concurrent requests | covered |
| T29 | A route forgets its permission check | a route cannot be defined without a permission | gate `route-access` | covered |
| T30 | Job edited, swapped with another, or replayed | signature bound to the row; completion commits with the work | `job-worker`, gate `background-job` | covered inside this database; effects outside happen at least once |
| T31 | Job runs after its author lost access | membership checked again when it runs | `job-worker` | covered |
| T32 | Worker role used to read tenants | it reaches one table and cannot invent, move or complete jobs | `job-worker` with raw SQL | covered; it does see payloads |
| T33 | Payloads hold personal data | signed, not encrypted; removed on completion | nothing | partly: put ids in payloads |
| T34 | Wrong tenant erased, or erased too early | archived state, retention, confirmation by name, database minimum of 7 days | `tenant-lifecycle` with raw SQL | covered |
| T35 | Erasure misses a table | every table with a tenant key is counted again; one that is out of reach stops it | `tenant-lifecycle`, gate `erasure` | covered in this database; backups, logs and exports are not reached |
| T36 | Flood of requests | limits per address, identity and tenant; limit on requests at once | `traffic-protection` | partly: **counted per process**, and a flood that fills the network never reaches this code |
| T37 | A forged address escapes the limit, or puts the blame on another | header ignored unless proxies are declared | `rate-limit`, `traffic-protection` | covered if the number is right |
| T38 | A stranger uses up a tenant's budget, or learns that it is busy | tenant limit only after membership was proven | `traffic-protection` | covered |
| T39 | Logs, metrics or traces carry secrets or customer data | fixed field list, redaction, no ids in labels, no SQL in spans | `observability`, `hardening` B2 | covered for this code; handlers can still log what they like |
| T40 | A write is stored twice after a lost answer | idempotency key in the same transaction | `api-contract` | covered when the client sends a key |
| T41 | A stored answer is given to the wrong person | bound to person, tenant and request; access checked first | `api-contract` | covered |
| T42 | A cursor is changed to read more | its values are parameters and RLS still applies | `api-contract` | covered |
| T43 | A new role or default grant opens tables unnoticed | grant audit, migration guard | gate `dangerous-grants`, `role-privileges` | covered |
| T44 | Secrets visible in container settings | read from files | `secret-files`, deployment smoke test | covered in the reference |
| T45 | A container is taken over and used to go on | not root, read-only, no capabilities, worker and database without a way out | deployment smoke test | partly: the API can reach the internet |
| T46 | The proxy to API hop is read on the host | none, plain HTTP on an internal network | nothing | **open**; use TLS there if they are on different hosts |
| T47 | An operator hides behind another name | none | nothing | **open**; give each operator an own credential if this matters |

## What changed for the older threats

- **T12** (a job delivered twice): closed for the durable queue. `TenantJobRunner` on its own
  still has no replay protection.
- **T15** (one tenant uses everything): partly covered by the limits. There are **no quotas** on
  storage, rows or CPU.
- **T14** (free SQL as the app role chooses its tenant): unchanged and inherent to this design.
- **T17** (timing and statistics), **T19** (hosted provider), **T20** (supply chain) and
  **T24** (encryption at rest) remain open.
