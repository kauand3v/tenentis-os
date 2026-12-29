# Production readiness

**Tenentis OS is not production-ready.** Reviewed 2026-12-23; startup and
encryption rows updated 2026-12-29. "Complete" means
implemented here and covered by tests that run locally and are part of the CI
workflow. It does not mean proven in operation: there is no deployment.

| Area | State | What exists | What is missing |
|---|---|---|---|
| Tenant isolation in PostgreSQL | complete | RLS with FORCE, composite keys, transaction-local context, assurance gate | an independent review |
| Authorization | complete | active membership in an active tenant, four roles, checked again after uploads and when jobs run | custom roles |
| Audit trail | complete for what is written | append-only, same transaction as the change | denied access is only in the request log; retention and export |
| Database migrations | complete | checksums, history check, lock, migration guard | rollback scripts; forward-only by design |
| Database failure | complete for one server | bounded waits, recovery without a restart, no partial writes | failover to a replica was not tested |
| Authentication and OIDC | **partial** | signature, issuer, audience, algorithm and expiry checks, key rotation | test with a hosted provider; early revocation of tokens |
| Production startup gate | complete | refuses to start without OIDC and verified database TLS; unset `NODE_ENV` means production | a process set to `development` by mistake is not detected; the proxy in front of the API is not checked |
| Encryption at rest | **missing** | the evidence an operator must provide is listed in [deployment.md](deployment.md#encryption-what-the-server-checks-and-what-you-must-prove) | a deployment to collect it from; the application cannot verify it |
| Tenant provisioning | **partial** | audited library for tenants, subjects and memberships | operator command or API, invitations, offboarding and data deletion |
| Observability | **partial** | one JSON line per request, errors to stderr | metrics, tracing, alerts; `/healthz` does not check the database |
| Backup and restore | **partial** | documented, logical restore rehearsed locally | point-in-time recovery, schedule, encryption, a restore on real infrastructure |
| Secret management | **partial** | one credential per role, none in the repository, weak defaults refused | secret manager, rotation procedure for database passwords and job keys |
| Background jobs | **partial** | signed envelopes, membership checked at run time | queue, worker process, replay protection |
| Rate limiting and quotas | **missing** | request size and time limits only | limits per subject and tenant |
| Session management | **missing** | the API accepts bearer tokens and keeps no sessions | login, logout and sessions belong to the client application; none is provided |
| Deployment configuration | **missing** | Compose for development | reference deployment, TLS, hardened image, restart policy |
| Security incident handling | **missing** | private reporting path, request ids, tenant suspension | runbook, contacts, log retention, credential revocation drill |
| File upload and storage | **not present** | nothing | needs its own isolation design before it is added |

## Blockers before real customer data

1. Sign-in tested with the chosen hosted identity provider.
2. Rate limits, at the proxy or in the application.
3. A reference deployment with TLS, secrets from a manager, and a restart policy.
4. Scheduled backups with a restore rehearsed on that deployment.
5. Metrics and alerts, at least for errors, 503 and denied access.
6. An incident runbook with named contacts.
7. An independent security review.

For a security incident today, the available controls are: suspend a tenant
(`setTenantStatus`), disable a subject (`setSubjectStatus`), revoke a membership,
and reset the role passwords with `pnpm db:bootstrap`. The first three take
effect on the next request, because authorization reads the database every time.
