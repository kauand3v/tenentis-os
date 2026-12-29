# Production readiness

**Tenentis OS is not production-ready.** Reviewed 2026-12-29 for
the work on 0.2. "Complete" means
implemented here and covered by tests that run locally and are part of the CI
workflow. It does not mean proven in operation: there is no deployment.

| Area | State | What exists | What is missing |
|---|---|---|---|
| Tenant isolation in PostgreSQL | complete | RLS with FORCE, composite keys, transaction-local context, assurance gate | an independent review |
| Authorization | complete | active membership in an active tenant, four roles, checked again after uploads and when jobs run | custom roles |
| Audit trail | complete for what is written | append-only, same transaction as the change | denied access is only in the request log; retention and export |
| Database migrations | complete | checksums, history check, lock, migration guard | rollback scripts; forward-only by design |
| Database failure | complete for one server | bounded waits, recovery without a restart, no partial writes; one failover rehearsed locally | automatic failover, high availability |
| Authentication and OIDC | **partial** | signature, issuer, audience, algorithm and expiry checks, key rotation | test with a hosted provider; early revocation of tokens |
| Production startup gate | complete | refuses to start without OIDC and verified database TLS; unset `NODE_ENV` means production | a process set to `development` by mistake is not detected; the proxy in front of the API is not checked |
| Encryption at rest | **missing** | the evidence an operator must provide is listed in [deployment.md](deployment.md#encryption-what-the-server-checks-and-what-you-must-prove) | a deployment to collect it from; the application cannot verify it |
| Tenant lifecycle | complete | operator command, invitations, member management, erasure after retention ([details](v020/TENANT_LIFECYCLE.md)) | data export; e-mail delivery; proven operator identity |
| Observability | **partial** | JSON log, metrics, readiness, tracing hooks | a system that collects them, alerts |
| Backup and restore | **partial** | restore, failover and point-in-time recovery rehearsed locally | schedule, encryption, a restore on real infrastructure |
| Secret management | **partial** | one credential per role, read from files, none in the repository, rotation steps in the [runbook](v020/OPERATIONS_RUNBOOK.md#rotation) | secret manager; the rotation was not rehearsed |
| Background jobs | complete | durable queue, worker, retries, membership checked at run time | schedules, priorities |
| Rate limiting and quotas | **partial** | limits per address, subject and tenant, in each process | limits shared by all processes; quotas |
| Session management | **missing** | the API accepts bearer tokens and keeps no sessions | login, logout and sessions belong to the client application; none is provided |
| Deployment configuration | **partial** | experimental reference with TLS, hardened image, secrets from files, checked locally | a real deployment; high availability |
| Security incident handling | **partial** | [runbook](v020/OPERATIONS_RUNBOOK.md), private reporting path, request ids, tenant suspension | named contacts, log retention, a drill |
| File upload and storage | **not present** | nothing | needs its own isolation design before it is added |

## Blockers before real customer data

1. Sign-in tested with the chosen hosted identity provider.
2. A real deployment, starting from the reference, with secrets from a manager.
3. Evidence of encryption at rest there.
4. Scheduled backups with a restore rehearsed on that deployment.
5. Collected logs and metrics, and alerts for errors, 503 and denied access.
6. Named contacts for the incident runbook.
7. An independent security review.

For a security incident today, the available controls are: suspend a tenant
(`pnpm tenant suspend`), disable a subject (`pnpm tenant disable-subject`), revoke a membership,
and reset the role passwords with `pnpm db:bootstrap`. The first three take
effect on the next request, because authorization reads the database every time.
