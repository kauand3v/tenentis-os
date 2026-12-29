# Threat model: tenant isolation

Threats T25 to T47, from the additions of 0.2, are in
[v020/THREAT_MODEL.md](../v020/THREAT_MODEL.md).

Scope: one shared PostgreSQL database, one runtime role, many tenants. This
page lists what can break isolation, what stops it, and which check notices if
the control disappears. The controls themselves are described in
[security.md](security.md); the checks in [../assurance.md](../assurance.md).

## What is protected

| Asset | Loss that matters |
|---|---|
| Rows of a tenant | another tenant reads, changes, deletes or inserts them |
| Membership data | a subject acts in a tenant without an active membership |
| Audit history | events changed, removed or attributed to someone else |
| Tenant existence | another tenant learns which tenants or values exist |

## Who attacks

| Actor | Can do | Trusted? |
|---|---|---|
| Anonymous client | send any request | no |
| Member of tenant A | hold a valid token, name tenant B anywhere in a request | no, outside tenant A |
| Former member | hold a token or a queued job from before revocation | no |
| Someone who can write to the job queue | insert or edit messages | no |
| Developer mistake | forget a filter, write a wrong migration, reuse a connection wrongly | assumed to happen |
| Attacker with code execution in the API process | run any SQL as `tenentis_app` | **not contained, see T14** |
| Superuser, migrator and admin credentials, identity provider, signing keys | everything in their reach | yes, trusted |

## Trust boundaries

1. Client to API: identity is verified, the tenant id is only a selector.
2. API to queue to worker: the message is signed, membership is checked again.
3. Application to pooler to PostgreSQL: context lives in one transaction.
4. Repository to schema: a migration can remove any database control.

## Threats

"Noticed by" names the automated check that fails if the control is removed.
Rows marked **open** have no sufficient control in this repository.

| # | Threat | Control | Noticed by | State |
|---|---|---|---|---|
| T1 | Client names another tenant in route, header or body | membership check before any context exists | `authorization`, `http-boundary`, gate `api` scenarios | covered |
| T2 | Query without a tenant filter | RLS with FORCE on every tenant table | gate `read`, `update`, `delete` scenarios, unfiltered | covered |
| T3 | Insert into, or move a row to, another tenant | `WITH CHECK` | gate `insert`, `update` scenarios | covered |
| T4 | Reference to another tenant's row; foreign keys ignore RLS | composite foreign keys | analyzer `fk-crosses-tenants`, gate `cross-tenant-reference` | covered |
| T5 | Work runs with no context, or a malformed one | the policy matches nothing, or raises | gate `missing-context`, `invalid-context` | covered |
| T6 | Pooled connection keeps the last tenant | transaction-local context, clean check, destroy on doubt | gate `connection-reuse`, direct and through PgBouncer | covered |
| T7 | Runtime role gains power: BYPASSRLS, ownership, role membership, TRUNCATE | least-privilege bootstrap | analyzer role rules, gate `privileged-role` | covered |
| T8 | Path around the table: view, materialized view, `SECURITY DEFINER` function | no view, and no function that runs with its owner's rights | analyzer reports views and callable `SECURITY DEFINER` functions; migration guard reports functions that become one | partly: function bodies are not analyzed |
| T9 | Migration removes or weakens a control | review | migration guard compares catalogs after each migration, plus a text scan | covered for the listed changes |
| T10 | Code reaches the database outside a tenant transaction, or continues after it | `TenantScope` only, handle closes with the transaction | source audit, gate `async` scenarios | partly: TypeScript only, not through `any` |
| T11 | Queued job is forged, edited, or outlives a membership | HMAC envelope, expiry, membership and permission checked at run time | `tenant-job`, gate `background-job` | covered; see T12 |
| T12 | A valid job is delivered twice | durable queue: completion commits with the work. `TenantJobRunner` alone: none, handlers must be idempotent | `job-worker` | covered for the durable queue |
| T13 | Lost database connection stops the process for every tenant | error listener on checked-out clients | `lost-connection` | covered; was a defect until this change |
| T21 | Stalled database or network holds every connection, and requests of all tenants wait | 5 s limit for a connection, 35 s for an answer | `database-failure` | covered; was a defect until this change |
| T22 | A change is reported as saved although it was rolled back | COMMIT must be confirmed by name; no automatic retries | `database-failure` | covered; was a defect until this change |
| T14 | Injection or code execution chooses its own tenant context | parameterized SQL, statement guard | lint; `security-boundary` states the exact limit | **open**: whoever runs free SQL as `tenentis_app` reads and writes any tenant whose id it knows, also a suspended one. It cannot list tenants, reach two in one statement, read identities, or change memberships and audit history |
| T15 | One tenant exhausts connections, CPU or storage | 30 s statement and idle timeouts, rate limits, limit on requests at once, turns between tenants in the job queue | `context-pooling`, `traffic-protection`, `job-worker` | partly: limits count per process, and there are no quotas |
| T16 | Errors reveal other tenants' values | uniform 403 and 404 | `http-boundary` | partly: tenant slugs are globally unique, so a duplicate reveals that a slug exists to whoever provisions tenants |
| T17 | Timing, planner statistics or execution plans reveal other tenants | none | nothing | **open**, not examined |
| T18 | Copies outside PostgreSQL: backups, replicas, caches, search, logs. File upload and storage do not exist in this repository, so their isolation is not tested | backup drill for one local server | `scripts/backup-drill.sh` | **open** for everything except that drill |
| T19 | Token stolen or provider compromised | signature, issuer, audience, expiry | `oidc` against a local issuer | partly: no revocation list; hosted provider not tested |
| T23 | Server deployed with development defaults: tokens from the environment, public address, plain database connection | startup gate; an unset `NODE_ENV` means production | `startup-gate`, `production-startup` | covered, unless someone sets `NODE_ENV=development` there; was a defect until this change |
| T24 | Disk, snapshot or backup is copied | none in the application | nothing | **open**: needs encryption at rest, with operator evidence (`../deployment.md`) |
| T20 | Dependency or CI supply chain | pinned lockfile, two runtime dependencies | nothing | **open** |

## What the assurance tools themselves could get wrong

| Risk | Handling |
|---|---|
| A check passes because it had nothing to check | no test rows gives "not tested" and exit code 3, never "held" |
| A leak detector that cannot detect | a control scenario leaks context on purpose and must be seen |
| A policy shape the analyzer does not understand | reported as unproven, never as safe |
| An exception that hides a real problem | exceptions need an exact id, a reason and an expiry date |
| Attack tool pointed at real data | only this machine, by the host the driver really uses, refuses `NODE_ENV=production`, needs `--synthetic-data`, always rolls back. A local tunnel to a remote server would look local, so never tunnel to real data |
| Evidence read as certification | reports list scenarios and limits, and contain no score |
