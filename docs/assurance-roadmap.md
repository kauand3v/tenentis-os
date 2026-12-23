# Implementation priorities

State of the ten priorities in the assurance brief, and what comes next. Order
follows risk to tenant data first, then what a first customer needs.

| # | Priority | State | Remaining |
|---|---|---|---|
| 1 | Current-state audit | done | none |
| 2 | OIDC/JWT | implemented, local issuers only | test with the chosen hosted provider |
| 3 | Tenant context security | done, including signed background jobs | replay protection, if a consumer needs it |
| 4 | RLS policy analyzer | done | more proven policy shapes, driven by real schemas |
| 5 | Cross-tenant test harness | done | generated test rows for unknown schemas |
| 6 | CI gate | done locally | first run on GitHub |
| 7 | Connection-pool tests | done, direct and PgBouncer transaction mode | other poolers |
| 8 | Migration guard | done | none planned |
| 9 | Observability | one JSON line per request with a request id | metrics, tracing, alert on denied access |
| 10 | Backup and recovery | documented, logical restore rehearsed locally | point-in-time recovery on the chosen host |

## Next, in this order

1. **Run the changed workflow on GitHub.** Nothing else is trustworthy until
   the gate has failed and passed there.
2. **Hosted identity provider test.** Needs the owner's choice of provider.
3. **Rate limits per subject and tenant.** The largest open threat that is not
   inherent to the design (T15).
4. **Metrics and an alert on repeated 403s for foreign tenants**, built on the
   request log.
5. **Row generation for unknown schemas.** Today a customer's schema needs
   hand-written rows for the attack simulator. This is most of the effort of an
   assessment.
6. **Idempotency keys for writes**, so that a client can repeat a write after an
   unknown outcome.
7. **One ORM adapter**, chosen by the first customer.
8. **Deployment reference** with point-in-time recovery, tested end to end.
9. **`pg` 9 preparation.** The driver warns that parallel queries on one client
   will be removed. `TenantDb` must queue them, or callers must stop.

## Not planned

A dashboard, a hosted service, a security score, certification claims, support
for databases other than PostgreSQL.
